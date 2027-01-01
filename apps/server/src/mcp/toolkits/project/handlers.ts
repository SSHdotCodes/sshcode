import { inheritedChatTools } from "@t3tools/shared/agentTools";
import {
  isThreadLinkMutationDenied,
  LINK_PEER_WRITE_DENIED,
} from "../../../orchestration-v2/ThreadLinks.ts";
import {
  MessageId,
  ThreadId,
  OrchestratorMcpFailure,
  ProjectId,
  type SourceControlCloneRepositoryInput,
  type SourceControlCloneRepositoryResult,
} from "@t3tools/contracts";
import { replaceHiddenModel, selectionMayBeHidden } from "@t3tools/shared/listedModels";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as Claims from "../../../orchestration-v2/AttachmentClaims.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import type { GitCloneProgressLine } from "../../../project/gitCloneProgress.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as Repositories from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as AnswerSoon from "../../../utils/answerSoon.ts";
import * as WorkspacePaths from "../../../workspace/WorkspacePaths.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  callerThreadAccess,
  linkOwner,
  newCommandId,
  readCaller,
  refuseRestrictedCaller,
  resolveProjectId,
  LINKED_CREATE_THREAD_DENIED,
  LINKED_THREAD_DENIED,
  unavailable,
  UNKNOWN_PROJECT_MESSAGE,
} from "../../threadAccess.ts";
import { ProjectListToolkit, ProjectToolkit } from "./tools.ts";

const isMissingFolder = Schema.is(WorkspacePaths.WorkspaceRootNotExistsError);
const isNotFolder = Schema.is(WorkspacePaths.WorkspaceRootNotDirectoryError);

function projectFailure(error: Project.ProjectServiceError) {
  if (error._tag === "ProjectOperationError") {
    if (isThreadLinkMutationDenied(error.cause))
      return new OrchestratorMcpFailure({
        code: "capability_denied",
        message: LINK_PEER_WRITE_DENIED,
      });
    if (error.operation === "normalize-workspace") {
      if (isMissingFolder(error.cause))
        return new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The project folder does not exist.",
        });
      if (isNotFolder(error.cause))
        return new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The project path is not a folder.",
        });
    }
    return unavailable();
  }
  const message =
    error._tag === "ProjectNotFoundError"
      ? "The project was not found."
      : error._tag === "ProjectConflictError"
        ? "The workspace is already registered to a project."
        : "The project is not empty; force=true is required to delete it.";
  return new OrchestratorMcpFailure({ code: "invalid_request", message });
}

/**
 * An existing checkout a launch may bind: one of the project's own git
 * worktrees. Without this check a launch could point an agent at any directory
 * on the machine.
 */
const assertProjectWorktree = Effect.fn("mcp.assertProjectWorktree")(function* (
  workspaceRoot: string,
  worktreePath: string,
) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const real = (path: string) => fileSystem.realPath(path).pipe(Effect.orElseSucceed(() => path));
  const worktrees = yield* git.listWorktreePaths(workspaceRoot).pipe(
    Effect.flatMap((paths) => Effect.forEach(paths, real)),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  );
  if (!worktrees.includes(yield* real(worktreePath)))
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        "worktreePath must be one of the project's git worktrees. t3_worktree_list shows them.",
    });
});

const PROJECT_MUTATION_REFUSAL = "A linked chat cannot change registered projects." as const;

const projectListHandler = McpToolAccess.reads(
  (input: { readonly cursor?: number | undefined; readonly limit?: number | undefined }) =>
    Effect.gen(function* () {
      const context = yield* readCaller();
      const projects = yield* Project.ProjectService;
      const access = yield* callerThreadAccess(context.threads, context.caller);
      const snapshot = yield* projects.snapshot.pipe(Effect.mapError(unavailable));
      const rows = snapshot.projects.filter(
        (project) =>
          project.deletedAt === null &&
          (!access.restricted || project.id === context.caller?.projectId),
      );
      const start = input.cursor ?? 0,
        end = start + (input.limit ?? 20);
      return {
        projects: rows.slice(start, end).map(({ id, title, workspaceRoot }) => ({
          id,
          title,
          workspaceRoot,
        })),
        nextCursor: end < rows.length ? end : null,
      };
    }),
);

export const layerProjectList = McpToolAccess.toLayer(ProjectListToolkit, {
  t3_project_list: projectListHandler,
});

/** Longer than any clone that still moves; the agent sees the progress and may stop waiting. */
const CLONE_TIMEOUT_MS = 30 * 60_000;
const CLONE_STAGES: Record<GitCloneProgressLine["stage"], string> = {
  connecting: "connecting",
  counting: "counting objects",
  receiving: "receiving objects",
  resolving: "resolving deltas",
  checkout: "writing files",
};

/** A large repository outlasts what common MCP clients wait for one call. */
const makeProjectClone = Effect.gen(function* () {
  const progress = new Map<string, string>();
  const cloneSoon = yield* AnswerSoon.make<
    SourceControlCloneRepositoryResult,
    OrchestratorMcpFailure
  >({ keep: () => true, keepFor: "30 minutes" });
  return McpToolAccess.writesEnvironment((input: SourceControlCloneRepositoryInput, check) =>
    Effect.gen(function* () {
      const { caller, threads } = yield* check;
      yield* refuseRestrictedCaller(threads, caller, PROJECT_MUTATION_REFUSAL);
      const repositories = yield* Repositories.SourceControlRepositoryService;
      const { provider, repository, remoteUrl, destinationPath, protocol } = input;
      const key = [provider, repository, remoteUrl, destinationPath, protocol].join("\n");
      return yield* cloneSoon({
        key,
        work: repositories
          .cloneRepository(input, {
            timeoutMs: CLONE_TIMEOUT_MS,
            onProgress: ({ stage, percent }) =>
              Effect.sync(() => {
                progress.set(
                  key,
                  `${CLONE_STAGES[stage]}${percent === null ? "" : `, ${percent}%`}`,
                );
              }),
          })
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({ code: "orchestration_error", message: error.detail }),
            ),
            Effect.ensuring(Effect.sync(() => progress.delete(key))),
          ),
        still: () =>
          Effect.suspend(() =>
            Effect.fail(
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: `Still cloning (${progress.get(key) ?? CLONE_STAGES.connecting}). It goes on; make the same call again to wait for it.`,
              }),
            ),
          ),
      });
    }),
  );
});

export const layer = McpToolAccess.toLayer(
  ProjectToolkit,
  Effect.gen(function* () {
    const t3_project_clone = yield* makeProjectClone;
    return {
      t3_thread_launch: McpToolAccess.startsThreads(
        (input) => input,
        (input, { runtimeMode, interactionMode }) =>
          Effect.gen(function* () {
            const context = yield* readCaller();
            const { caller } = context;
            yield* refuseRestrictedCaller(context.threads, caller, LINKED_CREATE_THREAD_DENIED);
            const commandId = yield* newCommandId();
            const threadId = ThreadId.make(commandId);
            const messageId = MessageId.make(commandId);
            const attachments = input.attachments ?? [];
            if (attachments.some((attachment) => !Claims.attachmentIsPendingUpload(attachment)))
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "A new thread accepts only pending attachment uploads.",
              });
            if (
              input.scratch === true &&
              (input.projectId !== undefined || input.workspaceStrategy !== undefined)
            )
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message:
                  "scratch:true picks its own project and folder; omit projectId and workspaceStrategy.",
              });
            const useScratch =
              input.scratch === true || (caller === undefined && input.projectId === undefined);
            if (
              useScratch &&
              input.workspaceStrategy !== undefined &&
              input.workspaceStrategy.type !== "root"
            )
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "Pass projectId from t3_project_list when using workspaceStrategy.",
              });
            const projectId = useScratch
              ? (yield* ManagedProjectFolders.ManagedProjectFolders.pipe(
                  Effect.flatMap((folders) => folders.ensureScratchProject),
                  Effect.mapError(
                    (error) =>
                      new OrchestratorMcpFailure({
                        code: "orchestration_error",
                        message: error.message,
                      }),
                  ),
                )).projectId
              : yield* resolveProjectId(context, input.projectId);
            const readProject = Project.ProjectService.pipe(
              Effect.flatMap((projects) => projects.getById(projectId)),
              Effect.mapError(unavailable),
              Effect.map(Option.getOrUndefined),
            );
            const explicitProject = input.projectId !== undefined ? yield* readProject : undefined;
            if (input.projectId !== undefined && explicitProject === undefined)
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: UNKNOWN_PROJECT_MESSAGE,
              });
            if (input.workspaceStrategy?.type === "existing_worktree") {
              const project = explicitProject ?? (yield* readProject);
              if (project === undefined)
                return yield* new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: UNKNOWN_PROJECT_MESSAGE,
                });
              yield* assertProjectWorktree(
                project.workspaceRoot,
                input.workspaceStrategy.worktreePath,
              );
            }
            // A launch is accepted before its worktree is provisioned, so a base
            // ref that cannot resolve is refused while the agent can still act on it.
            const strategy = input.workspaceStrategy;
            if (strategy?.type === "worktree")
              yield* ThreadLaunch.ThreadLaunchService.pipe(
                Effect.flatMap((launches) =>
                  launches.checkWorktreeBase({ projectId, workspaceStrategy: strategy }),
                ),
                Effect.mapError(
                  (error) =>
                    new OrchestratorMcpFailure({
                      code: "invalid_request",
                      message: `${error.message} No thread was created. Pass a branch, tag, or commit that exists there${
                        strategy.startFromOrigin === true
                          ? "; the project has no origin remote to fetch it from."
                          : ", or set startFromOrigin:true if it exists only on origin."
                      }`,
                    }),
                ),
              );
            let modelSelection = input.modelSelection ?? caller?.modelSelection;
            if (modelSelection === undefined) {
              const project = explicitProject ?? (yield* readProject);
              if (project !== undefined) {
                const settings = yield* ServerSettings.ServerSettingsService.pipe(
                  Effect.flatMap((service) => service.getSettings),
                  Effect.mapError(unavailable),
                );
                const configured = resolveProjectSettings(settings, project.id, project).settings
                  .defaultModelSelection;
                if (configured !== null && selectionMayBeHidden(settings, configured)) {
                  const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
                  const providers = Option.isSome(registry)
                    ? yield* registry.value.getProviders
                    : [];
                  modelSelection =
                    replaceHiddenModel({ settings, providers }, project.id, configured) ??
                    undefined;
                } else {
                  modelSelection = configured ?? undefined;
                }
              }
            }
            if (modelSelection === undefined)
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message:
                  "Pass modelSelection: the project has no default model. orchestrator_capabilities lists providers and models.",
              });
            const result = yield* ThreadMessageIntake.launchThread({
              commandId,
              threadId,
              projectId,
              title: input.title,
              modelSelection,
              runtimeMode,
              interactionMode,

              ...inheritedChatTools(caller?.toolOverrides, caller?.projectId === projectId),
              workspaceStrategy: input.workspaceStrategy ?? { type: "root" },
              ...(input.message === undefined && attachments.length === 0
                ? {}
                : {
                    initialMessage: {
                      messageId,
                      ...(caller === undefined ? {} : { senderThreadId: caller.id }),
                      text: input.message ?? "",
                      attachments,
                    },
                  }),
              createdBy: "agent",
              creationSource: "mcp",
            }).pipe(
              Effect.mapError((error) => {
                if (error._tag === "AttachmentClaimError") {
                  return new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: error.message,
                  });
                }
                if (error._tag === "ThreadManagementProviderInstanceDisabledError") {
                  return new OrchestratorMcpFailure({
                    code: "invalid_request",
                    message: error.message,
                  });
                }
                return unavailable();
              }),
            );
            const thread = result.projection.thread;
            const run = result.projection.runs.find((run) => run.userMessageId === messageId);
            return {
              threadId: thread.id,
              projectId: thread.projectId,
              modelSelection: thread.modelSelection,
              runId: run?.id ?? null,
              status: run?.status ?? null,
            };
          }),
      ),
      t3_project_list: projectListHandler,
      t3_project_read: McpToolAccess.reads((input) =>
        Effect.gen(function* () {
          const context = yield* readCaller();
          const access = yield* callerThreadAccess(context.threads, context.caller);
          if (access.restricted && input.projectId !== context.caller?.projectId) {
            return yield* new OrchestratorMcpFailure({
              code: "capability_denied",
              message: LINKED_THREAD_DENIED,
            });
          }
          const projects = yield* Project.ProjectService;
          const result = yield* projects
            .getById(input.projectId)
            .pipe(Effect.mapError(unavailable));
          if (Option.isNone(result))
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "The project was not found.",
            });
          return result.value;
        }),
      ),
      t3_project_create: McpToolAccess.writesEnvironment((params, check) =>
        Effect.gen(function* () {
          const { workspaceRoot, clientRequestId, ...input } = params;
          const { caller, threads, scope } = yield* check;
          yield* refuseRestrictedCaller(threads, caller, PROJECT_MUTATION_REFUSAL);
          const projects = yield* Project.ProjectService;
          if (workspaceRoot === undefined) {
            // Project creation records no model default (only an update does), so
            // reject what this mode would otherwise drop silently.
            if (
              input.scripts !== undefined ||
              input.createWorkspaceRootIfMissing !== undefined ||
              input.defaultModelSelection !== undefined
            )
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message:
                  "For a new folder, set scripts or defaultModelSelection afterwards with t3_project_update.",
              });
            const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
            const created = yield* folders
              .createNamedProject({
                name: input.title,
                ...(clientRequestId === undefined
                  ? {}
                  : { clientRequestId: `mcp:${scope.requestNamespace}:${clientRequestId}` }),
              })
              .pipe(
                Effect.mapError(
                  (error) =>
                    new OrchestratorMcpFailure({
                      code: "orchestration_error",
                      message: error.message,
                    }),
                ),
              );
            const unreadable = () =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: `Created ${created.projectId}. Could not read it. Check t3_project_list.`,
              });
            const project = yield* projects
              .getById(created.projectId)
              .pipe(Effect.mapError(unreadable), Effect.map(Option.getOrNull));
            if (project === null) return yield* unreadable();
            return {
              ...project,
              ...(created.commitError === undefined ? {} : { commitError: created.commitError }),
            };
          }
          const commandId = yield* newCommandId();
          const { defaultModelSelection, ...project } = input;
          const projectId = ProjectId.make(commandId);
          const created = yield* projects
            .create({ ...project, workspaceRoot, commandId, projectId })
            .pipe(Effect.mapError(projectFailure));
          if (defaultModelSelection == null) return created;
          // Creating a project records no model, as apps send one nobody chose. An agent chose this.
          return yield* projects
            .update({ projectId, defaultModelSelection, commandId: yield* newCommandId() })
            .pipe(
              Effect.mapError((error) => {
                const mapped = projectFailure(error);
                return new OrchestratorMcpFailure({
                  code: mapped.code,
                  message:
                    mapped.code === "orchestration_error"
                      ? `Created ${projectId}. Check the default model with t3_project_read.`
                      : `Created ${projectId}, but defaultModelSelection was not set: ${mapped.message} Check the default model with t3_project_read.`,
                });
              }),
            );
        }),
      ),
      t3_project_update: McpToolAccess.writesEnvironment((input, check) =>
        Effect.gen(function* () {
          const { caller, threads } = yield* check;
          yield* refuseRestrictedCaller(threads, caller, PROJECT_MUTATION_REFUSAL);
          const projects = yield* Project.ProjectService;
          return yield* projects
            .update({ ...input, commandId: yield* newCommandId() })
            .pipe(Effect.mapError(projectFailure));
        }),
      ),
      t3_project_delete: McpToolAccess.writesEnvironment((input, check) =>
        Effect.gen(function* () {
          const { caller, threads } = yield* check;
          yield* refuseRestrictedCaller(threads, caller, PROJECT_MUTATION_REFUSAL);
          const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
          if (yield* folders.isScratchProject(input.projectId))
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                '"No project" is the built-in scratch project and cannot be deleted through MCP.',
            });
          const projects = yield* Project.ProjectService;
          // A linked chat's subagent deletes as that chat for the link's limits.
          const actor = (yield* linkOwner(threads, caller)) ?? caller;
          return yield* projects
            .delete({
              ...input,
              commandId: yield* newCommandId(),
              ...(actor === undefined ? {} : { mcpCallerThreadId: actor.id }),
            })
            .pipe(Effect.mapError(projectFailure));
        }),
      ),
      t3_project_clone,
    };
  }),
);
