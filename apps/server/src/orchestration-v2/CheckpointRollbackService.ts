import {
  CheckpointId,
  CheckpointScopeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type ProviderInstanceId,
  ProviderThreadId,
  ThreadId,
} from "@t3tools/contracts";
import { latestExecutedRun } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import { resolveDeepestRealPath } from "../workspace/WorkspaceScope.ts";
import {
  isCheckpointRestoreIsolated,
  SHARED_WORKSPACE_RESTORE_MESSAGE,
} from "./CheckpointRestoreSafety.ts";
import { CheckpointServiceV2, OTHER_FOLDER_RESTORE_MESSAGE } from "./CheckpointService.ts";
import { usageLimitOn } from "./DelegatedTaskProgress.ts";
import type { EffectOutboxError } from "./EffectOutbox.ts";
import { EventSinkV2 } from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { planRollback, type RollbackPlan, type RollbackScope } from "./rollbackPlan.ts";
import { RunFinalizationObserver } from "./RunFinalizationService.ts";
import { RuntimePolicyV2 } from "./RuntimePolicy.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { closeUndoneTurnRequests } from "./undoneTurns.ts";

export const ROLLBACK_FAILED_MESSAGE =
  "The provider could not roll back this conversation. Try again; if it keeps failing, check the provider and server logs.";

export const FILES_NOT_RESTORED_MESSAGE =
  "The files could not be restored, so the conversation was not rewound either. Try again, or rewind it and keep the file changes.";

export const ROLLBACK_NOT_BEGUN_MESSAGE =
  "SSHCode restarted before this rewind began. Nothing was changed. Rewind again to go on.";

export const ROLLBACK_INTERRUPTED_MESSAGE =
  "SSHCode restarted during a rewind. Some files may already be restored; the messages are all still here. Check your files, then rewind again.";

export class CheckpointRollbackExecutionError extends Schema.TaggedError<CheckpointRollbackExecutionError>()(
  "CheckpointRollbackExecutionError",
  {
    reason: Schema.Literals([
      "rollback-target-invalid",
      "active-provider-changed",
      "provider-turn-unavailable",
      "unexpected-failure",
      "shared-workspace",
      "files-not-restored",
      "files-of-another-folder",
    ]),
    threadId: ThreadId,
    providerThreadId: ProviderThreadId,
    checkpointId: CheckpointId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "rollback-target-invalid":
        return `Rollback target ${this.checkpointId} for provider thread ${this.providerThreadId} on thread ${this.threadId} is incomplete or invalid.`;
      case "active-provider-changed":
        return `Active provider changed before rollback target ${this.checkpointId} could execute on thread ${this.threadId}.`;
      case "provider-turn-unavailable":
        return `Provider turn for rollback target ${this.checkpointId} is unavailable on provider thread ${this.providerThreadId}.`;
      case "shared-workspace":
        return SHARED_WORKSPACE_RESTORE_MESSAGE;
      case "files-not-restored":
        return FILES_NOT_RESTORED_MESSAGE;
      case "files-of-another-folder":
        return OTHER_FOLDER_RESTORE_MESSAGE;
      case "unexpected-failure":
        return ROLLBACK_FAILED_MESSAGE;
    }
  }
}

const isCheckpointRollbackExecutionError = Schema.is(CheckpointRollbackExecutionError);

/** What the chat says about a rewind that failed for good: fixed words, never a raw error. */
export const rollbackFailureMessage = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause);
  return isCheckpointRollbackExecutionError(error) &&
    (error.reason === "shared-workspace" ||
      error.reason === "files-not-restored" ||
      error.reason === "files-of-another-folder")
    ? error.message
    : ROLLBACK_FAILED_MESSAGE;
};

interface CheckpointRollbackInput {
  /** Names this rewind over its attempts. */
  readonly requestId: string;
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly checkpointId: CheckpointId;
  readonly scopeId: CheckpointScopeId;
  readonly restoreFiles?: boolean;
  /** An earlier attempt restored the files. They are left alone, edits made since included. */
  readonly filesRestored?: boolean;
  /** Stores whether the files are back, for the next attempt or the next start. */
  readonly setFilesRestored?: (restored: boolean) => Effect.Effect<void, EffectOutboxError>;
  readonly willRetry?: boolean;
  /** The account selected at the request, when the last answer came from another one. */
  readonly selectedInstanceId?: ProviderInstanceId;
  readonly asked?: RollbackScope;
}

export interface CheckpointRollbackServiceV2Shape {
  /**
   * Restores the files first and rewinds the conversation after it: a provider such as Codex
   * drops its turns for good. Every agent that answered an undone message follows. When one the
   * chat goes on with refuses for the last time, the files go back as well.
   */
  readonly execute: (
    input: CheckpointRollbackInput,
  ) => Effect.Effect<void, CheckpointRollbackExecutionError>;
}

export class CheckpointRollbackServiceV2 extends Context.Service<
  CheckpointRollbackServiceV2,
  CheckpointRollbackServiceV2Shape
>()("t3/orchestration-v2/CheckpointRollbackService/CheckpointRollbackServiceV2") {}

export const layer: Layer.Layer<
  CheckpointRollbackServiceV2,
  never,
  | CheckpointServiceV2
  | GitWorkflowService.GitWorkflowService
  | EventSinkV2
  | IdAllocator.IdAllocatorV2
  | ProjectionStoreV2
  | ProviderSessionManagerV2
  | RuntimePolicyV2
  | FileSystem.FileSystem
  | Path.Path
  | ProjectStore.ProjectStoreV2
  | ThreadCommandExecutor.ThreadCommandExecutor
> = Layer.effect(
  CheckpointRollbackServiceV2,
  Effect.gen(function* () {
    const checkpoints = yield* CheckpointServiceV2;
    const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
    const eventSink = yield* EventSinkV2;
    const ids = yield* IdAllocator.IdAllocatorV2;
    const projections = yield* ProjectionStoreV2;
    const sessions = yield* ProviderSessionManagerV2;
    const runtimePolicy = yield* RuntimePolicyV2;
    const fileSystem = yield* FileSystem.FileSystem;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const path = yield* Path.Path;
    const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const observer = yield* RunFinalizationObserver;
    const refreshes = yield* FiberSet.make<void>();

    // Rewinds whose files this process restored, with what puts them back while the provider
    // has yet to follow. A restart forgets it: the files may have been edited since.
    const restoredFiles = new Map<string, Effect.Effect<void>>();

    const execute = Effect.fn("orchestrationV2.checkpointRollback.execute")(function* (
      input: CheckpointRollbackInput,
    ) {
      const projection = yield* projections.getThreadRecords(
        input.threadId,
        [
          "providerThreads",
          "providerSessions",
          "checkpoints",
          "checkpointScopes",
          "runs",
          "attempts",
          "providerTurns",
        ],
        { rollback: { checkpointId: input.checkpointId, phase: "execute" } },
      );
      const providerThread = projection.providerThreads.find(
        (candidate) => candidate.id === input.providerThreadId,
      );
      const checkpoint = projection.checkpoints.find(
        (candidate) => candidate.id === input.checkpointId,
      );
      const scope = projection.checkpointScopes.find((candidate) => candidate.id === input.scopeId);
      if (
        providerThread === undefined ||
        providerThread.providerSessionId === null ||
        checkpoint === undefined ||
        scope === undefined ||
        checkpoint.scopeId !== scope.id ||
        (checkpoint.status !== "ready" && checkpoint.status !== "missing")
      ) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "rollback-target-invalid",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      }
      // The files a turn started with have no turn of their own when the one before was rewound or
      // had no checkpoint. They stand after the last turn before them that the chat still holds.
      const targetOrdinal =
        checkpoint.appRunOrdinal ??
        projection.runs.reduce(
          (last, run) =>
            run.ordinal <= checkpoint.ordinalWithinScope &&
            run.status !== "rolled_back" &&
            run.startedAt !== null
              ? Math.max(last, run.ordinal)
              : last,
          0,
        );
      const plan = planRollback(projection, targetOrdinal, input.asked);
      // An earlier attempt can have saved the rewind already, and with it the agent the chat goes
      // on with now. Only the snapshots are left to delete then.
      const savedAlready =
        plan?.discardedRuns.length === 0 &&
        plan.continuesIn === projection.thread.activeProviderThreadId;
      if (
        (providerThread.id !== projection.thread.activeProviderThreadId && !savedAlready) ||
        projection.thread.modelSelection.instanceId !==
          (input.selectedInstanceId ?? providerThread.providerInstanceId)
      ) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "active-provider-changed",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      }

      // A missing checkpoint means the workspace is not a git repository: there
      // are no files to restore, so the rewind only rolls back the conversation.
      const restoreFiles = checkpoint.status === "ready" && input.restoreFiles !== false;
      const filesRestored = input.filesRestored === true || restoredFiles.has(input.requestId);
      if (plan === undefined) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "provider-turn-unavailable",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      }

      const { worktreePath, branch } = projection.thread;
      if (worktreePath != null && branch != null && !(yield* fileSystem.exists(worktreePath))) {
        const project = yield* projects.get(projection.thread.projectId);
        if (Option.isSome(project)) {
          const cwd = project.value.workspaceRoot;
          const real = (yield* resolveDeepestRealPath(worktreePath, path)) ?? worktreePath;
          // Fails on a drive that is not plugged in, before Git forgets the checkout on it.
          yield* fileSystem.makeDirectory(path.dirname(worktreePath), { recursive: true });
          yield* gitWorkflow.pruneWorktrees({ cwd, only: { path: real, branch } });
          yield* gitWorkflow.createWorktree({
            cwd,
            refName: branch,
            path: worktreePath,
          });
        }
      }

      if (
        restoreFiles &&
        !filesRestored &&
        !(yield* isCheckpointRestoreIsolated(projection.thread, scope, {
          fileSystem,
          projections,
          projects,
          path,
        }))
      ) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "shared-workspace",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      }

      const runsToRollback = plan.discardedRuns;
      // Only the discarded runs' root nodes receive rollback events. A long thread
      // can have tens of thousands of unrelated tool and message nodes.
      const rootIds = runsToRollback.flatMap((run) =>
        run.rootNodeId === null ? [] : [run.rootNodeId],
      );
      const roots =
        rootIds.length === 0
          ? []
          : (yield* projections.getThreadRecords(input.threadId, ["nodes"], { nodeIds: rootIds }))
              .nodes;
      const rootsById = new Map(roots.map((node) => [node.id, node]));
      // Rolled-back turns stay in the audit history, but no longer exist in
      // the provider conversation and must not be counted by a later rewind.
      const rolledBackRunIds = new Set(
        projection.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
      );
      const rolledBackAttemptIds = new Set(
        projection.attempts
          .filter((attempt) => rolledBackRunIds.has(attempt.runId))
          .map((attempt) => attempt.id),
      );
      const undoneRunIds = new Set(runsToRollback.map((run) => run.id));
      const attemptsByRun = Map.groupBy(projection.attempts, (attempt) => attempt.runId);
      // Long chats keep much text in these, so they are read only when one can matter: something
      // came along with an undone message, or an agent went on in another session meanwhile.
      const sessionsOf = ({ providerThread: rewound, kept }: RollbackPlan["rewinds"][number]) =>
        new Set(
          projection.runs.flatMap((run) =>
            run.id === kept?.run.id ||
            (undoneRunIds.has(run.id) && run.providerThreadId === rewound.id)
              ? (attemptsByRun.get(run.id) ?? []).flatMap((attempt) => attempt.nativeThreadId ?? [])
              : [],
          ),
        );
      const { contextHandoffs, contextTransfers } =
        runsToRollback.some((run) => run.contextHandoffId != null) ||
        plan.rewinds.some((each) => sessionsOf(each).size > 1)
          ? yield* projections.getThreadRecords(input.threadId, [
              "contextHandoffs",
              "contextTransfers",
            ])
          : { contextHandoffs: [], contextTransfers: [] };
      /** Opens an agent's session. What it returns takes the undone messages out of it. */
      const openForRewind = Effect.fnUntraced(function* ({
        providerThread: rewound,
        kept,
      }: Pick<RollbackPlan["rewinds"][number], "providerThread" | "kept">) {
        const providerThreadTurns = projection.providerTurns.filter(
          (turn) =>
            turn.providerThreadId === rewound.id &&
            (turn.runAttemptId === null || !rolledBackAttemptIds.has(turn.runAttemptId)),
        );
        // A first prompt stopped before the provider started left no native conversation to rewind.
        // Neither did an undo that leaves the next message to start one from the text.
        const neverStarted =
          rewound.nativeThreadRef?.nativeId == null &&
          (providerThreadTurns.length === 0 || rewound.status === "not_loaded");
        if (rewound.providerSessionId === null) {
          if (neverStarted) return Effect.succeed(rewound);
          return yield* new CheckpointRollbackExecutionError({
            reason: "rollback-target-invalid",
            threadId: input.threadId,
            providerThreadId: rewound.id,
            checkpointId: input.checkpointId,
          });
        }
        const selected = projection.thread.modelSelection;
        const modelSelection =
          selected.instanceId === rewound.providerInstanceId
            ? selected
            : {
                ...(projection.runs.findLast((run) => run.providerThreadId === rewound.id)
                  ?.modelSelection ?? selected),
                instanceId: rewound.providerInstanceId,
              };
        const resolvedRuntimePolicy = yield* runtimePolicy.resolve({
          thread: projection.thread,
          modelSelection,
        });
        const existingSession = projection.providerSessions.find(
          (candidate) => candidate.id === rewound.providerSessionId,
        );
        const session = yield* sessions.open({
          isSubagent: projection.thread.lineage.relationshipToParent === "subagent",
          threadId: input.threadId,
          providerSessionId: rewound.providerSessionId,
          modelSelection,
          runtimePolicy: resolvedRuntimePolicy,
          ...(existingSession === undefined ? {} : { resumeFromSession: existingSession }),
          ...(rewound.nativeThreadRef?.nativeId == null
            ? {}
            : { initialNativeThreadId: rewound.nativeThreadRef.nativeId }),
          ...(rewound.nativeMetadata?.itemIdentityVersion === undefined
            ? {}
            : { initialProviderItemIdentityVersion: rewound.nativeMetadata.itemIdentityVersion }),
        });
        if (runsToRollback.length === 0 || neverStarted) return Effect.succeed(rewound);
        // A session that could not be opened again was replaced by one that got the chat so far
        // as text. What stays from before that is not in it, so there is no turn to go back to:
        // the next message starts another one from the text.
        const restarts = contextHandoffs.flatMap((handoff) =>
          // Only a replaced session gets everything from itself. A switch names other agents too,
          // and a message that never arrived is told again as a delta.
          handoff.strategy === "full_thread_summary" &&
          handoff.toProviderThreadId === rewound.id &&
          handoff.fromProviderThreadIds.length === 1 &&
          handoff.fromProviderThreadIds[0] === rewound.id
            ? runsToRollback.filter((run) => run.id === handoff.targetRunId)
            : [],
        );
        if (
          restarts.length > 0 &&
          session.providerSession.capabilities.threads.rollbackStartsNewSession !== true
        ) {
          // Earlier undone messages were in a session before this one.
          const restartedAt = Math.max(...restarts.map((run) => run.ordinal));
          const sinceRunIds = new Set(
            runsToRollback.filter((run) => run.ordinal >= restartedAt).map((run) => run.id),
          );
          const since = new Set(
            projection.attempts
              .filter((attempt) => sinceRunIds.has(attempt.runId))
              .map((attempt) => attempt.id),
          );
          return session
            .rollbackThread({
              modelSelection,
              runtimePolicy: resolvedRuntimePolicy,
              providerThread: rewound,
              target: { type: "thread_start", checkpointId: checkpoint.id, appRunOrdinal: 0 },
              providerThreadTurns: providerThreadTurns.filter(
                (turn) => turn.runAttemptId !== null && since.has(turn.runAttemptId),
              ),
              dropsInjectedHistory: true,
            })
            .pipe(
              Effect.map((emptied) => ({
                ...emptied.providerThread,
                nativeThreadRef: null,
                nativeConversationHeadRef: null,
                nativeMetadata: null,
                status: "not_loaded" as const,
              })),
            );
        }
        const rollback = session.rollbackThread({
          modelSelection,
          runtimePolicy: resolvedRuntimePolicy,
          providerThread: rewound,
          target:
            kept === undefined
              ? { type: "thread_start", checkpointId: checkpoint.id, appRunOrdinal: 0 }
              : {
                  type: "provider_turn",
                  checkpointId: checkpoint.id,
                  appRunOrdinal: kept.run.ordinal,
                  providerTurn: kept.turn,
                },
          providerThreadTurns,
          // Whatever id it was injected under: a copy of the session holds it too.
          ...(contextHandoffs.some(
            (handoff) =>
              handoff.toProviderThreadId === rewound.id &&
              undoneRunIds.has(handoff.targetRunId) &&
              handoff.delivery?.status === "injected",
          )
            ? { dropsInjectedHistory: true }
            : {}),
        });
        return Effect.map(rollback, (snapshot) => snapshot.providerThread);
      });
      const steps =
        plan.rewinds.length === 0
          ? providerThread.id === projection.thread.activeProviderThreadId
            ? [{ providerThread, kept: undefined, required: true }]
            : []
          : plan.rewinds.toSorted((left, right) => Number(right.required) - Number(left.required));
      // One the chat goes on with that can't be opened fails here, before any file changes.
      const rewinds = yield* Effect.forEach(steps, (step) =>
        step.required
          ? Effect.map(openForRewind(step), (rewind) => ({ step, rewind }))
          : Effect.succeed({ step, rewind: Effect.flatten(openForRewind(step)) }),
      );
      if (restoreFiles && !filesRestored) {
        const putBack = yield* checkpoints.restore({ scope, checkpoint }).pipe(
          Effect.mapError(
            (error) =>
              new CheckpointRollbackExecutionError({
                reason:
                  "cause" in error && error.cause === OTHER_FOLDER_RESTORE_MESSAGE
                    ? "files-of-another-folder"
                    : "files-not-restored",
                threadId: input.threadId,
                providerThreadId: input.providerThreadId,
                checkpointId: input.checkpointId,
                cause: error,
              }),
          ),
        );
        restoredFiles.set(input.requestId, putBack ?? Effect.void);
        yield* input.setFilesRestored?.(true) ?? Effect.void;
      }
      const rewound: Array<OrchestrationV2ProviderThread> = [];
      for (const { step, rewind } of rewinds) {
        const result = yield* Effect.result(rewind);
        if (Result.isFailure(result)) {
          if (step.required) return yield* Effect.fail(result.failure);
          yield* Effect.logWarning("An agent this chat left before still knows undone messages", {
            threadId: input.threadId,
            providerThreadId: step.providerThread.id,
            cause: result.failure,
          });
          continue;
        }
        rewound.push(
          plan.rewinds.length === 0
            ? result.success
            : {
                ...result.success,
                contextUsage: null,
                lastRunOrdinal: step.kept?.run.ordinal ?? null,
              },
        );
      }
      if (restoredFiles.has(input.requestId)) restoredFiles.set(input.requestId, Effect.void);

      // Thread commands write full provider thread rows under this lock. Without
      // it, a message sent during the rollback can plan against the old native
      // session and commit after this, undoing the provider's fork.
      const discarded = yield* threadCommands.withLock(
        input.threadId,
        Effect.gen(function* () {
          // A stopped or failed run can finish capturing while the provider rewinds.
          // Check again under the lock the capture takes to publish its result.
          const current =
            !restoreFiles &&
            runsToRollback.some((run) => run.status !== "completed" && run.checkpointId === null)
              ? (yield* projections.getThreadRecords(input.threadId, ["checkpoints"], {
                  rollback: { checkpointId: input.checkpointId, phase: "execute" },
                })).checkpoints
              : projection.checkpoints;
          const undone = current.filter(
            (candidate) =>
              candidate.scopeId === scope.id &&
              (candidate.appRunOrdinal ?? candidate.ordinalWithinScope) > targetOrdinal,
          );
          const staleCheckpoints = undone.filter((candidate) => candidate.status === "ready");
          const now = yield* DateTime.now;
          const makeEvent = <Event extends OrchestrationV2DomainEvent>(event: Omit<Event, "id">) =>
            Effect.map(
              ids.allocate.event({ threadId: event.threadId }),
              (id) =>
                ({
                  ...event,
                  id,
                }) as Event,
            );
          const events: Array<OrchestrationV2DomainEvent> = [];
          for (const session of rewound) {
            events.push(
              yield* makeEvent({
                type: "provider-thread.updated",
                threadId: input.threadId,
                driver: session.driver,
                providerInstanceId: session.providerInstanceId,
                occurredAt: now,
                payload: { ...session, updatedAt: now },
              }),
            );
          }
          // The chat goes on from the agent whose answer is last now. A message to another one
          // is a switch, which brings that agent up to date.
          if (
            plan.continuesIn !== undefined &&
            plan.continuesIn !== projection.thread.activeProviderThreadId
          ) {
            const { thread } = yield* projections.getThreadRecords(input.threadId, []);
            events.push(
              yield* makeEvent({
                type: "thread.metadata-updated",
                threadId: input.threadId,
                providerInstanceId: thread.providerInstanceId,
                occurredAt: now,
                payload: { ...thread, activeProviderThreadId: plan.continuesIn, updatedAt: now },
              }),
            );
          }
          // What came along with an undone message, a fork's or a merged chat's history, has left
          // the session with it. It goes along with the next message instead.
          // A message admitted while the provider rewound already passed the step that
          // consumes pending transfers. Its start waits behind us in the outbox.
          const starting =
            contextTransfers.length === 0
              ? undefined
              : (yield* projections.getThreadRecords(input.threadId, ["runs"], {
                  activeRunsOnly: true,
                })).runs.find(
                  (run) =>
                    (run.status === "preparing" || run.status === "starting") &&
                    !undoneRunIds.has(run.id),
                );
          let carried = starting?.contextHandoffId;
          for (const transfer of contextTransfers) {
            if (
              (transfer.type !== "fork" && transfer.type !== "merge_back") ||
              transfer.targetThreadId !== input.threadId ||
              transfer.targetRunId === null ||
              !undoneRunIds.has(transfer.targetRunId) ||
              transfer.resolution === null ||
              transfer.resolution.strategy === "native_fork"
            )
              continue;
            const previousId = transfer.resolution.contextHandoffId;
            const previous = contextHandoffs.find((handoff) => handoff.id === previousId);
            if (starting?.providerThreadId != null && previous?.status === "ready") {
              const id = yield* ids.allocate.contextHandoff({
                threadId: input.threadId,
                fromProviderInstanceId:
                  transfer.sourceProviderInstanceId ?? starting.providerInstanceId,
                toProviderInstanceId: starting.providerInstanceId,
              });
              carried ??= id;
              const target = {
                threadId: input.threadId,
                runId: starting.id,
                providerInstanceId: starting.providerInstanceId,
                occurredAt: now,
              };
              events.push(
                yield* makeEvent({
                  ...target,
                  type: "context-handoff.updated",
                  payload: {
                    ...previous,
                    id,
                    targetRunId: starting.id,
                    toProviderThreadId: starting.providerThreadId,
                    delivery: undefined,
                    createdAt: now,
                    updatedAt: now,
                  },
                }),
                yield* makeEvent({
                  ...target,
                  type: "context-transfer.updated",
                  payload: {
                    ...transfer,
                    targetRunId: starting.id,
                    targetProviderInstanceId: starting.providerInstanceId,
                    status: "consumed",
                    resolution: { ...transfer.resolution, contextHandoffId: id },
                    consumedAt: now,
                    updatedAt: now,
                  },
                }),
              );
              continue;
            }
            events.push(
              yield* makeEvent({
                type: "context-transfer.updated",
                threadId: input.threadId,
                occurredAt: now,
                payload: {
                  ...transfer,
                  targetProviderInstanceId: null,
                  targetRunId: null,
                  status: "pending",
                  resolution: null,
                  error: null,
                  consumedAt: null,
                  updatedAt: now,
                },
              }),
            );
          }
          if (starting && carried != null && starting.contextHandoffId === null)
            events.push(
              yield* makeEvent({
                type: "run.updated",
                threadId: input.threadId,
                runId: starting.id,
                providerInstanceId: starting.providerInstanceId,
                occurredAt: now,
                payload: { ...starting, contextHandoffId: carried },
              }),
            );
          for (const staleCheckpoint of staleCheckpoints) {
            events.push(
              yield* makeEvent({
                type: "checkpoint.captured",
                threadId: input.threadId,
                ...(staleCheckpoint.runId === null ? {} : { runId: staleCheckpoint.runId }),
                nodeId: staleCheckpoint.nodeId,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: now,
                payload: { ...staleCheckpoint, status: "stale" },
              }),
            );
          }
          // Messages wait behind a turn that reached a usage limit. Taking that turn back must not
          // send them while the person still edits its message, so they wait to be sent or resumed.
          const limited = latestExecutedRun(projection.runs);
          if (limited?.status === "failed" && undoneRunIds.has(limited.id)) {
            const waiting = yield* projections.getThreadRecords(
              input.threadId,
              ["runs", "turnItems", "providerSessions"],
              {
                activeRunsOnly: true,
                turnItemRunIds: [limited.id],
                turnItemTypes: ["error"],
                turnItemStatuses: ["failed"],
              },
            );
            if (
              waiting.runs.every((run) => run.status === "queued") &&
              usageLimitOn(limited.providerInstanceId, [limited], waiting) !== null
            )
              for (const run of waiting.runs) {
                if (run.queueHeld === true) continue;
                events.push(
                  yield* makeEvent({
                    type: "run.updated",
                    threadId: input.threadId,
                    runId: run.id,
                    providerInstanceId: run.providerInstanceId,
                    occurredAt: now,
                    payload: { ...run, queueHeld: true, queueHoldReason: { kind: "manual" } },
                  }),
                );
              }
          }
          for (const run of runsToRollback) {
            const rootNode = run.rootNodeId === null ? undefined : rootsById.get(run.rootNodeId);
            events.push(
              yield* makeEvent({
                type: "run.updated",
                threadId: input.threadId,
                runId: run.id,
                ...(rootNode === undefined ? {} : { nodeId: rootNode.id }),
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: { ...run, status: "rolled_back", completedAt: now },
              }),
            );
            if (rootNode !== undefined) {
              events.push(
                yield* makeEvent({
                  type: "node.updated",
                  threadId: input.threadId,
                  runId: run.id,
                  nodeId: rootNode.id,
                  providerInstanceId: run.providerInstanceId,
                  occurredAt: now,
                  payload: { ...rootNode, status: "rolled_back", completedAt: now },
                }),
              );
            }
          }
          events.push(
            ...(yield* closeUndoneTurnRequests(projections, {
              threadId: input.threadId,
              runIds: undoneRunIds,
              now,
              eventId: () => ids.allocate.event({ threadId: input.threadId }),
            })),
          );
          yield* eventSink.write({ events });
          // An attempt that ended right after this write left the snapshots of the turns it
          // rewound. Nothing is left to rewind then, and they are deleted here.
          return runsToRollback.length > 0
            ? staleCheckpoints
            : undone.filter(
                (candidate) => candidate.status === "ready" || candidate.status === "stale",
              );
        }),
      );

      // The Git status and the file list on screen still count the undone changes.
      if (restoredFiles.has(input.requestId))
        yield* observer.refresh({ cwd: scope.cwd, threadId: input.threadId }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("workspace refresh after a rewind failed", {
              threadId: input.threadId,
              cause,
            }),
          ),
          FiberSet.run(refreshes),
        );

      // Cleanup may block on the workspace lock held by Git. Publish the rewind
      // first, then finish cleanup before the next turn can take its baseline: a
      // snapshot left behind would stand for the files that turn starts from.
      // A stopped turn may have captured a move before it had an ending checkpoint.
      if (
        discarded.length > 0 ||
        (checkpoint.ordinalWithinScope > 0 && checkpoint.status === "ready")
      ) {
        yield* checkpoints
          .deleteStaleRefs({
            scope,
            keptRef: checkpoint.ref,
            filesKept: !restoreFiles,
            checkpoints: discarded,
          })
          .pipe(
            Effect.catch((cause) =>
              input.willRetry === true
                ? Effect.fail(cause)
                : Effect.logWarning("Could not discard rewound checkpoints", {
                    threadId: input.threadId,
                    cause,
                  }),
            ),
          );
      }
    });

    return CheckpointRollbackServiceV2.of({
      execute: (input) =>
        Effect.gen(function* () {
          // Storage cleanup removes worktrees under the same lease.
          const { thread } = yield* projections.getThreadRecords(input.threadId, []);
          const attempt = execute(input).pipe(
            Effect.onExit((exit) => {
              const interrupted = Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause);
              if (Exit.isFailure(exit) && !interrupted && input.willRetry === true)
                return Effect.void;
              const putBack = restoredFiles.get(input.requestId);
              restoredFiles.delete(input.requestId);
              if (putBack === undefined || interrupted || Exit.isSuccess(exit)) return Effect.void;
              // Noted first: a restart halfway through must not take the files for restored.
              return (input.setFilesRestored?.(false) ?? Effect.void).pipe(
                Effect.ignore({ log: true }),
                Effect.andThen(putBack),
              );
            }),
          );
          yield* thread.worktreePath === null
            ? attempt
            : withWorkspaceLease(path.resolve(thread.worktreePath), attempt);
        }).pipe(
          Effect.mapError((cause) =>
            isCheckpointRollbackExecutionError(cause)
              ? cause
              : new CheckpointRollbackExecutionError({
                  reason: "unexpected-failure",
                  threadId: input.threadId,
                  providerThreadId: input.providerThreadId,
                  checkpointId: input.checkpointId,
                  cause,
                }),
          ),
        ),
    });
  }),
);
