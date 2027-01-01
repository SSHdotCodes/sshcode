import {
  CommandId,
  MessageId,
  type ProjectId,
  WorktreeMcpFailure,
  type WorktreeMcpContinuationStatus,
  type WorktreeMcpHandoffInput,
  type WorktreeMcpHandoffResult,
  type WorktreeMcpSetupScriptStatus,
  type WorktreeMcpStatusResult,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AnswerSoon from "../utils/answerSoon.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import type { McpInvocationScope, McpThreadInvocationScope } from "./McpInvocationContext.ts";

export class WorktreeMcpService extends Context.Service<
  WorktreeMcpService,
  {
    readonly handoff: (
      scope: McpInvocationScope,
      input: WorktreeMcpHandoffInput,
    ) => Effect.Effect<WorktreeMcpHandoffResult, WorktreeMcpFailure>;
    readonly status: (
      scope: McpInvocationScope,
    ) => Effect.Effect<WorktreeMcpStatusResult, WorktreeMcpFailure>;
  }
>()("t3/mcp/WorktreeMcpService") {}

function failure(code: WorktreeMcpFailure["code"], message: string): WorktreeMcpFailure {
  return new WorktreeMcpFailure({ code, message });
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    return String((error as { message: unknown }).message);
  }
  return String(error);
}

const asOperationFailed = (prefix: string) =>
  Effect.mapError((error: unknown) =>
    failure("operation_failed", `${prefix}: ${errorMessage(error)}`),
  );

const make = Effect.gen(function* () {
  const crypto = yield* Crypto.Crypto;
  const path = yield* Path.Path;
  const fileSystem = yield* Effect.serviceOption(FileSystem.FileSystem);
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const setupScriptRunner = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
  const vcsStatusBroadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;

  const canonicalPath = (target: string) => {
    const resolved = path.resolve(target);
    return Option.isNone(fileSystem)
      ? Effect.succeed(resolved)
      : fileSystem.value.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
  };
  const sameCheckout = (left: string, right: string) =>
    Effect.all([canonicalPath(left), canonicalPath(right)]).pipe(Effect.map(([a, b]) => a === b));

  // Serializes handoffs per thread: two concurrent calls could otherwise both
  // pass the worktreePath === null check and each create a worktree, leaving
  // one untracked on disk.
  const handoffThreadsInFlight = new Set<string>();

  // Worktree tools act on the calling thread's own checkout binding.
  const requireThreadScope = (scope: McpInvocationScope) =>
    scope.thread === undefined
      ? Effect.fail(
          failure(
            "thread_credential_required",
            "Worktree handoff and status act as the calling SSHCode thread, so they need an agent running inside SSHCode.",
          ),
        )
      : Effect.succeed(scope as McpThreadInvocationScope);

  const requireCapability = (scope: McpInvocationScope) =>
    scope.capabilities.has("worktree")
      ? Effect.void
      : Effect.fail(
          failure("capability_denied", "This MCP credential does not grant worktree capabilities."),
        );

  const loadThread = (scope: McpThreadInvocationScope) =>
    threadManagement.getThreadRecords(scope.thread.threadId, []).pipe(
      Effect.mapError((error) =>
        error._tag === "OrchestratorProjectionError"
          ? failure("thread_not_found", `Thread '${scope.thread.threadId}' was not found.`)
          : failure(
              "operation_failed",
              `Unable to read thread ${scope.thread.threadId}: ${errorMessage(error)}`,
            ),
      ),
      Effect.filterOrFail(
        (projection) => projection.thread.deletedAt === null,
        () => failure("thread_not_found", `Thread '${scope.thread.threadId}' was not found.`),
      ),
    );

  const loadProject = (scope: McpThreadInvocationScope, projectId: ProjectId) =>
    projects.getById(projectId).pipe(
      asOperationFailed(`Unable to read project ${projectId}`),
      Effect.flatMap(
        Option.match({
          onNone: () =>
            Effect.fail(
              failure(
                "project_not_found",
                `Project '${projectId}' was not found for thread '${scope.thread.threadId}'.`,
              ),
            ),
          onSome: Effect.succeed,
        }),
      ),
    );

  const readDefaultStartFromOrigin = (projectId: ProjectId) =>
    serverSettings.getSettings.pipe(
      Effect.map(
        (settings) =>
          resolveProjectSettings(settings, projectId).settings.newWorktreesStartFromOrigin,
      ),
      asOperationFailed("Unable to read server settings"),
    );

  const handoffIds = (scope: McpThreadInvocationScope) =>
    crypto.randomUUIDv4().pipe(
      Effect.map((uuid) => {
        const part = (kind: string, operation: string) =>
          [kind, "mcp", encodeURIComponent(scope.thread.providerSessionId), operation, uuid].join(
            ":",
          );
        return {
          commandId: CommandId.make(part("command", "worktree-handoff")),
          continuationCommandId: CommandId.make(part("command", "worktree-continuation")),
          continuationMessageId: MessageId.make(part("message", "worktree-continuation")),
        };
      }),
      Effect.orDie,
    );

  const performHandoff = Effect.fn("WorktreeMcpService.performHandoff")(function* (
    scope: McpThreadInvocationScope,
    input: WorktreeMcpHandoffInput,
  ) {
    const alreadyInWorktree = (worktreePath: string) =>
      failure(
        "already_in_worktree",
        `Thread '${scope.thread.threadId}' is already attached to worktree '${worktreePath}'.`,
      );

    const projection = yield* loadThread(scope);
    if (
      projection.thread.runtimeMode !== "full-access" ||
      projection.thread.interactionMode !== "default"
    ) {
      return yield* failure(
        "capability_denied",
        "t3_worktree_handoff needs a live full-access/default calling thread.",
      );
    }
    if (projection.thread.worktreePath !== null) {
      return yield* alreadyInWorktree(projection.thread.worktreePath);
    }
    // An archived thread would accept the binding but refuse the continuation
    // message (and any other follow-up), so reject the handoff outright.
    if (projection.thread.archivedAt !== null) {
      return yield* failure(
        "invalid_request",
        `Thread '${scope.thread.threadId}' is archived and cannot be handed off to a worktree.`,
      );
    }

    const project = yield* loadProject(scope, projection.thread.projectId);
    const projectCwd = project.workspaceRoot;

    if (input.path !== undefined && !path.isAbsolute(input.path)) {
      return yield* failure(
        "invalid_request",
        `path must be an absolute filesystem path, got '${input.path}'. A relative path would be created relative to the project workspace but stored verbatim as the thread's worktree binding.`,
      );
    }

    // The repo check runs regardless of whether baseRef was supplied, so a
    // non-repository workspace fails with an actionable error instead of an
    // opaque git failure further down.
    const localStatus = yield* gitWorkflow
      .localStatus({ cwd: projectCwd })
      .pipe(asOperationFailed("Unable to read git status"));
    if (!localStatus.isRepo) {
      return yield* failure(
        "invalid_request",
        `Project workspace '${projectCwd}' is not a git repository.`,
      );
    }

    // Fail fast with an actionable message when the branch already exists:
    // the git driver deliberately keeps stderr out of its errors, so letting
    // `git worktree add` fail would surface only an opaque failure. The
    // existence check uses the complete local branch list (exact match); the
    // paginated substring search only enriches the message with the checkout
    // location when available.
    const assertBranchAvailable = Effect.gen(function* () {
      const localBranchNames = yield* gitWorkflow
        .listLocalBranchNames(projectCwd)
        .pipe(asOperationFailed("Unable to list branches"));
      if (!localBranchNames.includes(input.branch)) return;
      const existingRef = yield* gitWorkflow
        .listRefs({ cwd: projectCwd, query: input.branch, refKind: "local" })
        .pipe(
          Effect.map((result) =>
            result.refs.find((ref) => ref.name === input.branch && ref.isRemote !== true),
          ),
          Effect.orElseSucceed(() => undefined),
        );
      const checkoutPath = existingRef?.worktreePath ?? null;
      return yield* failure(
        "invalid_request",
        `Branch '${input.branch}' already exists${
          checkoutPath === null ? "" : ` and is checked out at '${checkoutPath}'`
        }. Choose a different branch name, or delete the existing branch${
          checkoutPath === null ? "" : " and its worktree"
        } first.`,
      );
    });
    yield* assertBranchAvailable;

    let baseRef = input.baseRef;
    if (baseRef === undefined) {
      if (localStatus.refName === null) {
        return yield* failure(
          "invalid_request",
          "Could not determine the current branch of the project workspace (detached HEAD?). Pass baseRef explicitly.",
        );
      }
      baseRef = localStatus.refName;
    }

    // The setting is only a wish: without the branch on origin, the local branch is the base, as
    // in the window. An agent that names origin itself hears that it is not there.
    const fallsBackToLocal = input.startFromOrigin === undefined;
    let startFromOrigin =
      input.startFromOrigin ?? (yield* readDefaultStartFromOrigin(projection.thread.projectId));
    if (startFromOrigin && fallsBackToLocal) {
      startFromOrigin = yield* gitWorkflow
        .remoteExists({ cwd: projectCwd, remoteName: "origin" })
        .pipe(asOperationFailed("Unable to read the project's remotes"));
    }

    let worktreeBaseRef = baseRef;
    if (startFromOrigin) {
      yield* gitWorkflow
        .fetchRemote({ cwd: projectCwd, remoteName: "origin", refName: baseRef })
        .pipe(asOperationFailed("Unable to fetch origin"));
      const remoteBase = gitWorkflow
        .resolveRemoteTrackingCommit({
          cwd: projectCwd,
          refName: baseRef,
          fallbackRemoteName: "origin",
        })
        .pipe(asOperationFailed(`Unable to resolve the remote-tracking commit of '${baseRef}'`));
      const resolvedRemoteBase = yield* fallsBackToLocal
        ? remoteBase.pipe(Effect.orElseSucceed(() => null))
        : remoteBase;
      if (resolvedRemoteBase === null) startFromOrigin = false;
      else worktreeBaseRef = resolvedRemoteBase.commitSha;
      // Network fetch may take seconds; re-check before creating so a branch created meanwhile is
      // never treated as ours to delete.
      yield* assertBranchAvailable;
    }

    const ids = yield* handoffIds(scope);

    // uninterruptibleMask: only the potentially slow worktree creation itself
    // stays interruptible (restore). From the moment it succeeds, through the
    // binding, continuation queue, setup script launch, and result
    // construction, there is no interruptible gap: a client cancel can
    // therefore neither orphan the created worktree before the rollback is
    // armed, nor skip setting up a worktree the thread was just bound to
    // (once the binding commits, the scheduled session detach can sever this
    // request's connection and interrupt the fiber).
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        // Keep the original refusal, including when a second failure leaves work behind.
        let checkCleanup: string | undefined;
        const reportCleanup = (error: WorktreeMcpFailure) =>
          checkCleanup === undefined
            ? error
            : failure(error.code, `${error.message} Cleanup failed. Check ${checkCleanup}.`);
        const cleanupFailed = (target: string) => () =>
          Effect.sync(() => {
            checkCleanup = target;
          });

        // Git makes the branch first, and stops there when the path is taken or a cancel cuts the
        // checkout. The branch was not there before, so one without a commit of its own is ours.
        const dropUnusedBranch = (refName: string) =>
          Effect.gen(function* () {
            const tip = yield* gitWorkflow.resolveCommit({
              cwd: projectCwd,
              revision: `refs/heads/${refName}`,
            });
            const start = yield* gitWorkflow.resolveCommit({
              cwd: projectCwd,
              revision: worktreeBaseRef,
            });
            if (tip.commitSha !== start.commitSha) return;
            yield* gitWorkflow
              .deleteLocalBranch({
                cwd: projectCwd,
                refName,
                force: true,
              })
              .pipe(Effect.onError(cleanupFailed(`branch ${refName}`)));
          }).pipe(Effect.ignoreCause);

        // Removing the worktree must succeed before deleting its freshly created branch;
        // otherwise the branch may still be checked out there.
        const removeCreated = (created: { readonly path: string; readonly refName: string }) =>
          gitWorkflow
            .removeWorktree({ cwd: projectCwd, path: created.path, force: true })
            .pipe(
              Effect.onError(cleanupFailed(created.path)),
              Effect.andThen(Effect.suspend(() => dropUnusedBranch(created.refName))),
              Effect.ignoreCause({ log: true }),
            );

        // The folder can be there although its creation fails, as when a cancel comes
        // while the project's post-checkout hook runs or its submodules are fetched.
        let claimedPath: string | undefined;
        let branchAlreadyExisted = false;
        const worktree = yield* restore(
          gitWorkflow
            .createWorktree(
              {
                cwd: projectCwd,
                refName: worktreeBaseRef,
                newRefName: input.branch,
                baseRefName: baseRef,
                path: input.path ?? null,
              },
              {
                progress: {
                  onWorktreeClaimed: (claimed) =>
                    Effect.sync(() => {
                      claimedPath = claimed;
                    }),
                },
              },
            )
            .pipe(
              Effect.tapError((error) =>
                Effect.sync(() => {
                  const message = errorMessage(error);
                  if (/a branch named .* already exists/i.test(message)) {
                    branchAlreadyExisted = true;
                  }
                }),
              ),
              asOperationFailed("Unable to create the worktree"),
            ),
        ).pipe(
          Effect.onError(() =>
            claimedPath === undefined
              ? branchAlreadyExisted
                ? Effect.void
                : dropUnusedBranch(input.branch)
              : removeCreated({ path: claimedPath, refName: input.branch }),
          ),
          Effect.mapError(reportCleanup),
        );
        const worktreePath = worktree.worktree.path;

        // Shared shape for "the handoff already succeeded, so report the failure
        // in the result instead of failing the call" (continuation, setup script).
        const reportFailed = (logMessage: string) =>
          Effect.catchCause((cause: Cause.Cause<unknown>) => {
            const detail = errorMessage(Cause.squash(cause));
            return Effect.logWarning(logMessage, {
              threadId: scope.thread.threadId,
              worktreePath,
              detail,
            }).pipe(Effect.as({ status: "failed", detail } as const));
          });

        // suspend: build the rollback only if cleanup actually runs.
        const removeCreatedWorktree = Effect.suspend(() => removeCreated(worktree.worktree));

        let keepCheckout = false;
        const recheckAndBind = Effect.gen(function* () {
          // The projection was read before the potentially slow git work
          // above; a concurrent binding (for example from the UI) could have
          // attached the thread in the meantime. Re-check before committing so
          // the race cannot leave a second, untracked worktree.
          const recheck = yield* loadThread(scope);
          if (recheck.thread.worktreePath !== null) {
            keepCheckout = yield* sameCheckout(recheck.thread.worktreePath, worktreePath);
            return yield* alreadyInWorktree(recheck.thread.worktreePath);
          }
          // Mirror the up-front archived check: the thread may have been
          // archived during the slow git work, and an archived thread must
          // not be bound to a fresh worktree it can never use.
          if (recheck.thread.archivedAt !== null) {
            return yield* failure(
              "invalid_request",
              `Thread '${scope.thread.threadId}' was archived during handoff.`,
            );
          }
          if (
            recheck.thread.runtimeMode !== "full-access" ||
            recheck.thread.interactionMode !== "default"
          ) {
            return yield* failure(
              "capability_denied",
              "t3_worktree_handoff needs a live full-access/default calling thread.",
            );
          }
          yield* threadManagement
            .dispatch({
              type: "thread.metadata.update",
              commandId: ids.commandId,
              threadId: scope.thread.threadId,
              branch: worktree.worktree.refName,
              worktreePath,
              expectedWorktreePath: null,
            })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.gen(function* () {
                  if (Cause.hasInterruptsOnly(cause))
                    return yield* Effect.failCause(cause as Cause.Cause<never>);

                  // A lost reply or a concurrent binding can leave the thread using our checkout.
                  // Roll back only if we can still establish that it is unused.
                  keepCheckout = true;
                  const current = yield* threadManagement
                    .getThreadRecords(scope.thread.threadId, [])
                    .pipe(
                      Effect.mapError(() =>
                        failure(
                          "operation_failed",
                          `Handoff unconfirmed. Kept ${worktreePath}. Check t3_worktree_status.`,
                        ),
                      ),
                    );
                  const bound = current.thread.worktreePath;
                  const accepted = yield* threadManagement.hasReceipt(ids.commandId, {
                    acceptedOnly: true,
                  });
                  if (bound !== null && (yield* sameCheckout(bound, worktreePath))) {
                    if (accepted && current.thread.deletedAt === null) return;
                    return yield* alreadyInWorktree(bound);
                  }
                  if (accepted)
                    return yield* failure(
                      "operation_failed",
                      `Handoff recorded, then changed. Kept ${worktreePath}. Check t3_worktree_status.`,
                    );
                  keepCheckout = false;
                  if (current.thread.deletedAt !== null) {
                    return yield* failure(
                      "thread_not_found",
                      `Thread '${scope.thread.threadId}' was not found.`,
                    );
                  }
                  return yield* failure(
                    "operation_failed",
                    `Unable to re-point the thread at the worktree: ${errorMessage(Cause.squash(cause))}`,
                  );
                }),
              ),
            );
        }).pipe(
          Effect.onError((cause) =>
            keepCheckout || Cause.hasInterruptsOnly(cause) ? Effect.void : removeCreatedWorktree,
          ),
          Effect.mapError(reportCleanup),
        );

        // Queue the continuation right after the binding commits: the detach
        // that the metadata update schedules will terminate the calling
        // session, and a durably queued message is what guarantees the thread
        // re-launches inside the worktree. When the dying run reaches a
        // terminal state the orchestrator promotes the queued run, which
        // derives its cwd from the updated projection.
        // suspend: build the send effect only when the binding has succeeded,
        // so a failed dispatch never even constructs the continuation call.
        const queueContinuation: Effect.Effect<WorktreeMcpContinuationStatus, WorktreeMcpFailure> =
          Effect.suspend(() =>
            input.continuationPrompt === undefined
              ? Effect.succeed<WorktreeMcpContinuationStatus>({ status: "skipped" })
              : threadManagement
                  .sendToThread({
                    projectId: projection.thread.projectId,
                    commandId: ids.continuationCommandId,
                    threadId: scope.thread.threadId,
                    messageId: ids.continuationMessageId,
                    text: input.continuationPrompt,
                    attachments: [],
                    mode: "queue",
                    createdBy: "agent",
                    creationSource: "mcp",
                  })
                  .pipe(
                    Effect.map((sendResult): WorktreeMcpContinuationStatus => ({
                      status: "scheduled",
                      delivery: sendResult.delivery,
                    })),
                    // catchCause via reportFailed: the binding is already recorded,
                    // so a failed continuation must be reported, not fail the handoff.
                    reportFailed("worktree handoff continuation failed to queue"),
                  ),
          );

        const continuation = yield* recheckAndBind.pipe(Effect.andThen(queueContinuation));

        yield* vcsStatusBroadcaster
          .refreshStatus(worktreePath)
          .pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach);

        let setupScript: WorktreeMcpSetupScriptStatus = { status: "skipped" };
        if (input.runSetupScript ?? true) {
          setupScript = yield* setupScriptRunner
            .runForThread({
              threadId: scope.thread.threadId,
              projectId: projection.thread.projectId,
              projectCwd,
              worktreePath,
              useWorktreeProjectFile: true,
              project: {
                id: project.id,
                workspaceRoot: project.workspaceRoot,
                scripts: project.scripts,
              },
            })
            .pipe(
              Effect.map((result): WorktreeMcpSetupScriptStatus =>
                result.status === "started"
                  ? {
                      status: "started",
                      scriptName: result.scriptName,
                      terminalId: result.terminalId,
                    }
                  : result.status === "differs"
                    ? {
                        status: "failed",
                        detail: result.otherRepository
                          ? "Did not run: this branch holds a pull request from another repository."
                          : "Did not run: this branch's t3.json has another setup command than the project's own.",
                      }
                    : { status: "no-script" },
              ),
              // catchCause via reportFailed: the thread is already re-pointed at the
              // worktree, so even a defect in the setup runner must not fail the handoff.
              reportFailed("worktree handoff setup script failed"),
            );
        }

        const result: WorktreeMcpHandoffResult = {
          worktreePath,
          branch: worktree.worktree.refName,
          baseRef,
          startedFromOrigin: startFromOrigin,
          setupScript,
          continuation,
          note:
            continuation.status === "scheduled"
              ? "Handoff recorded. Changing the workspace detaches this provider session, so the current turn ends shortly after this call; the queued continuation prompt then starts the next turn inside the worktree with the conversation preserved. The worktree is not removed automatically when the thread is deleted."
              : "Handoff recorded. Changing the workspace detaches this provider session, so the current turn ends shortly after this call; the conversation continues inside the worktree when the thread receives its next message. Pass continuationPrompt to resume automatically. The worktree is not removed automatically when the thread is deleted.",
        };
        return result;
      }),
    );
  });

  const handOffAlone = (scope: McpThreadInvocationScope, input: WorktreeMcpHandoffInput) =>
    // uninterruptibleMask: the guard acquisition and the registration of the
    // releasing finalizer happen with no interruptible gap in between. An
    // interrupt landing between a bare add() and the start of an ensured
    // effect would otherwise leak the guard entry and block every future
    // handoff for this thread until restart.
    Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        if (handoffThreadsInFlight.has(scope.thread.threadId)) {
          return Effect.fail(
            failure(
              "handoff_in_progress",
              `A worktree handoff is already in progress for thread '${scope.thread.threadId}'.`,
            ),
          );
        }
        handoffThreadsInFlight.add(scope.thread.threadId);
        return restore(performHandoff(scope, input)).pipe(
          Effect.ensuring(Effect.sync(() => handoffThreadsInFlight.delete(scope.thread.threadId))),
        );
      }),
    );

  /** Fetching and checking out a large repository outlasts what MCP clients wait for one call. */
  const handoffSoon = yield* AnswerSoon.make<WorktreeMcpHandoffResult, WorktreeMcpFailure>({
    keep: () => true,
    keepFor: "30 minutes",
  });

  const handoff: WorktreeMcpService["Service"]["handoff"] = Effect.fn("WorktreeMcpService.handoff")(
    function* (callerScope, input) {
      yield* requireCapability(callerScope);
      const scope = yield* requireThreadScope(callerScope);
      const { branch, baseRef, startFromOrigin, path, continuationPrompt } = input;
      return yield* handoffSoon({
        key: [
          scope.thread.threadId,
          branch,
          baseRef,
          startFromOrigin,
          path,
          continuationPrompt,
        ].join("\n"),
        work: handOffAlone(scope, input),
        still: () =>
          Effect.fail(
            failure(
              "handoff_in_progress",
              "The worktree is still being created. It goes on; make the same call again to wait for it.",
            ),
          ),
      });
    },
  );

  const status: WorktreeMcpService["Service"]["status"] = Effect.fn("WorktreeMcpService.status")(
    function* (callerScope) {
      yield* requireCapability(callerScope);
      const scope = yield* requireThreadScope(callerScope);
      const projection = yield* loadThread(scope);
      const project = yield* loadProject(scope, projection.thread.projectId);

      const defaultStartFromOrigin = yield* readDefaultStartFromOrigin(projection.thread.projectId);

      const result: WorktreeMcpStatusResult = {
        attached: projection.thread.worktreePath !== null,
        worktreePath: projection.thread.worktreePath,
        branch: projection.thread.branch,
        projectWorkspaceRoot: project.workspaceRoot,
        defaultStartFromOrigin,
      };
      return result;
    },
  );

  return WorktreeMcpService.of({ handoff, status });
});

export const layer: Layer.Layer<
  WorktreeMcpService,
  never,
  | Crypto.Crypto
  | Path.Path
  | ThreadManagementService.ThreadManagementService
  | ProjectService.ProjectService
  | ServerSettings.ServerSettingsService
  | GitWorkflowService.GitWorkflowService
  | ProjectSetupScriptRunner.ProjectSetupScriptRunner
  | VcsStatusBroadcaster.VcsStatusBroadcaster
> = Layer.effect(WorktreeMcpService, make);
