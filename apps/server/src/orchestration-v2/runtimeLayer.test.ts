import * as MonitorService from "../monitors/MonitorService.ts";
import { SourceControlProviderKind } from "@t3tools/contracts";
import { limitRecoveryCommand } from "./UsageLimitRecoveryWorker.ts";
import { isThreadLinkMutationDenied } from "./ThreadLinks.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  type ApplicationStoredEvent,
  CheckpointId,
  CheckpointRef,
  CommandId,
  ContextTransferId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  RuntimeRequestId,
  TurnItemId,
  VcsProcessExitError,
  VcsProcessTimeoutError,
  type ModelSelection,
  type OrchestrationV2Run,
  ProjectId,
  type PullRequestDetail,
  type PullRequestComment,
  PullRequestOperationError,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import { hasUnseenCompletion } from "@t3tools/client-runtime/state/chat-order";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as SqlClient from "effect/sql/SqlClient";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ClaudeTimers from "./ClaudeTimers.ts";
import { timerCommand } from "./ClaudeTimerWorker.ts";
import {
  ROLLBACK_FAILED_MESSAGE,
  ROLLBACK_INTERRUPTED_MESSAGE,
  ROLLBACK_NOT_BEGUN_MESSAGE,
} from "./CheckpointRollbackService.ts";
import * as EffectWorker from "./EffectWorker.ts";
import { secretRequestAnswerCommand } from "./secretRequestAnswer.ts";
import { slowProviderStartItem } from "./slowProviderStart.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ProviderRuntimeRecoveryService from "./ProviderRuntimeRecoveryService.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as PullRequestWatchReactor from "./PullRequestWatchReactor.ts";
import { PullRequestProviderError } from "@t3tools/source-control-core/server/PullRequestProvider";
import * as GitHubApi from "@t3tools/source-control-github/server/GitHubApi";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import { directSteerSlot, queuedRunsInDeliveryOrder } from "./QueuedRunOrder.ts";
import { readDeletedWhileAway, shellStreamItemFromThreadShell } from "./ShellStream.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { resolveAutoSettlementAt } from "./ThreadSettlementService.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const layerPlatformTest = Layer.merge(
  NodeServices.layer,
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-orchestration-v2-runtime-layer-",
});

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const alternateInstanceId = ProviderInstanceId.make("codex_alternate");

const layerVcsDriverRegistryTest = VcsDriverRegistry.layer.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provide(layerServerConfig),
  Layer.provide(layerPlatformTest),
);

const layerCheckpointStoreTest = CheckpointStore.layer.pipe(
  Layer.provide(layerVcsDriverRegistryTest),
);
const layerGitWorkflowTest = Layer.mock(GitWorkflow.GitWorkflowService)({
  pruneWorktrees: () => Effect.void,
  createWorktree: () => Effect.succeed({} as never),
});
const layerProjectServiceTest = Layer.mock(ProjectService.ProjectService)({
  getById: () => Effect.succeed(Option.none()),
});

const driver = ProviderDriverKind.make("codex");
const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("sessions are not used by lifecycle tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const providerInstance = {
  instanceId: modelSelection.instanceId,
  driverKind: driver,
  continuationIdentity: {
    driverKind: driver,
    continuationKey: "codex:test",
  },
  displayName: "Codex test",
  enabled: true,
  // No supportedRuntimeModes: every runtime mode runs as stored.
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter,
  textGeneration: {} as ProviderInstance["textGeneration"],
} satisfies ProviderInstance;
const alternateProviderInstance = {
  ...providerInstance,
  instanceId: alternateInstanceId,
  continuationIdentity: {
    driverKind: driver,
    continuationKey: "codex:test:alternate",
  },
  displayName: "Codex alternate test",
  orchestrationAdapter: {
    ...orchestrationAdapter,
    instanceId: alternateInstanceId,
  },
} satisfies ProviderInstance;

const layerTestProviderInstanceRegistry = Layer.succeed(
  ProviderInstanceRegistry.ProviderInstanceRegistry,
  {
    getInstance: (instanceId) =>
      Effect.succeed(
        [providerInstance, alternateProviderInstance].find(
          (instance) => instanceId === instance.instanceId,
        ),
      ),
    listInstances: Effect.succeed([providerInstance, alternateProviderInstance]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.never,
  },
);

/** Seed a project row the way a committed `project.created` event folds into it. */
/** A watched pull request as the host reports it: open, mergeable, with a failing lint check. */
const watchedPullRequestDetail = (input: {
  readonly projectId: ProjectId;
  readonly number: number;
  readonly at: string;
}): PullRequestDetail => ({
  provider: SourceControlProviderKind.make("github"),
  capabilities: {
    diff: true,
    comment: true,
    actions: [],
    mergeMethods: [],
    search: false,
    review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
    reviewers: { request: false, listCandidates: false },
  },
  viewerPermissions: {
    actions: [],
    comment: true,
    resolve: true,
    verdicts: [],
    requestReviewers: false,
  },
  projectId: input.projectId,
  projectTitle: "Watch wake",
  workspaceRoot: "/workspace/watch",
  repository: "pingdotgg/t3code",
  number: input.number,
  title: "Watched pull request",
  body: "",
  url: `https://github.com/pingdotgg/t3code/pull/${input.number}`,
  author: { login: "agent-user", name: null, avatarUrl: null },
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  headBranch: "feature",
  headSha: "abc1234def",
  baseBranch: "main",
  createdAt: input.at,
  updatedAt: input.at,
  mergedAt: null,
  closedAt: null,
  reviewers: [],
  labels: [],
  checks: [{ name: "lint", status: "failure", description: null, url: null }],
  mergeCapabilities: { merge: true, squash: true, rebase: true },
  viewer: "agent-user",
});

const seedProject = (input: {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly defaultModelSelection: ModelSelection | null;
  readonly createdAt: string;
}) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`seed:${input.projectId}`),
      aggregateKind: "project",
      aggregateId: input.projectId,
      occurredAt: input.createdAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: input.projectId,
        title: input.title,
        workspaceRoot: input.workspaceRoot,
        defaultModelSelection: input.defaultModelSelection,
        scripts: [],
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      },
    }),
  );

/** Move a seeded project the way a committed `project.meta-updated` event does. */
const moveProject = (projectId: ProjectId, workspaceRoot: string, updatedAt: string) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`move:${projectId}:${workspaceRoot}`),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: updatedAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.meta-updated",
      payload: { projectId, workspaceRoot, updatedAt },
    }),
  );

const layerTestWithDatabase = Layer.mergeAll(
  RuntimeLayer.layer,
  ClaudeTimers.layer,
  RuntimeLayer.layerEventSink,
  ProjectStore.layer,
  ProjectionStore.layer,
  EffectOutbox.layer,
  ThreadCommandExecutor.layer,
).pipe(
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provide(layerCheckpointStoreTest),
  Layer.provide(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(layerTestProviderInstanceRegistry),
  Layer.provide(layerGitWorkflowTest),
  Layer.provide(layerProjectServiceTest),
  Layer.provide(layerPlatformTest),
);

const layerTest = layerTestWithDatabase.pipe(Layer.provide(SqlitePersistence.layerMemory));

const layerLegacyImportTest = RuntimeLayer.layer.pipe(
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(layerCheckpointStoreTest),
  Layer.provide(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(layerTestProviderInstanceRegistry),
  Layer.provide(layerGitWorkflowTest),
  Layer.provide(layerProjectServiceTest),
  Layer.provide(layerPlatformTest),
);

const layerProjectDeletionTest = Layer.mergeAll(
  RuntimeLayer.layer.pipe(Layer.provide(RuntimeLayer.layerProjectService)),
  RuntimeLayer.layerProjectService,
  RuntimeLayer.layerEventSink,
  ThreadCommandExecutor.layer,
).pipe(
  Layer.provide(
    Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({
      peek: () =>
        Effect.succeed({
          repositoryIdentity: null,
          faviconPath: null,
          repositoryIdentityResolved: false,
        }),
      getAvailable: () =>
        Effect.succeed({
          repositoryIdentity: null,
          faviconPath: null,
          repositoryIdentityResolved: false,
        }),
      invalidate: () => Effect.void,
    }),
  ),
  Layer.provide(
    Layer.mock(WorkspacePaths.WorkspacePaths)({
      normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
    }),
  ),
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(layerCheckpointStoreTest),
  Layer.provide(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(layerTestProviderInstanceRegistry),
  Layer.provide(layerGitWorkflowTest),
  Layer.provide(layerPlatformTest),
);

it.layer(layerProjectDeletionTest)("project deletion during thread commands", (it) => {
  it.effect("waits for an in-flight thread update and unlinks the deleted chat", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const projectId = ProjectId.make("runtime-project-delete-concurrent");
      const threadId = ThreadId.make("runtime-thread-delete-concurrent");
      const updateCommandId = CommandId.make("runtime-thread-delete-concurrent-update");
      const peerProjectId = ProjectId.make("runtime-project-delete-peer");
      const peerThreadId = ThreadId.make("runtime-thread-delete-peer");
      yield* projects.create({
        commandId: CommandId.make("runtime-project-delete-concurrent-create"),
        projectId,
        title: "Concurrent deletion",
        workspaceRoot: "/work/concurrent-deletion",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("runtime-thread-delete-concurrent-create"),
        createdBy: "user",
        creationSource: "web",
        threadId,
        projectId,
        title: "Original title",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });

      yield* projects.create({
        commandId: CommandId.make("runtime-project-delete-peer-create"),
        projectId: peerProjectId,
        title: "Surviving project",
        workspaceRoot: "/work/surviving-project",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("runtime-thread-delete-peer-create"),
        createdBy: "user",
        creationSource: "web",
        threadId: peerThreadId,
        projectId: peerProjectId,
        title: "Surviving peer",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* eventSink.commandThreadLink({
        action: "link",
        commandId: CommandId.make("runtime-thread-delete-link"),
        threadId,
        peerThreadId,
        workspaceThreadId: peerThreadId,
      });

      for (const targetProjectId of [projectId, peerProjectId]) {
        const refused = yield* projects
          .delete({
            commandId: CommandId.make(`mcp-delete-linked:${targetProjectId}`),
            projectId: targetProjectId,
            force: true,
            mcpCallerThreadId: threadId,
          })
          .pipe(Effect.flip);
        assert.isTrue(isThreadLinkMutationDenied(refused));
      }
      assert.isNotNull(yield* orchestrator.getThreadShell(threadId));
      assert.isNotNull(yield* orchestrator.getThreadShell(peerThreadId));

      const updateReady = yield* Deferred.make<void>();
      const releaseUpdate = yield* Deferred.make<void>();
      const deletionQueued = yield* Deferred.make<void>();
      const commitCommand = eventSink.commitCommand;
      const withLock = executor.withLock;
      let threadLockRequests = 0;
      const commitSpy = vi
        .spyOn(eventSink, "commitCommand")
        .mockImplementation((input) =>
          input.commandId === updateCommandId
            ? Deferred.succeed(updateReady, undefined).pipe(
                Effect.andThen(Deferred.await(releaseUpdate)),
                Effect.andThen(commitCommand(input)),
              )
            : commitCommand(input),
        );
      const observeLock: ThreadCommandExecutor.ThreadCommandExecutor["Service"]["withLock"] = (
        key,
        effect,
      ) => {
        if (key !== threadId || ++threadLockRequests !== 2) return withLock(key, effect);
        return Deferred.succeed(deletionQueued, undefined).pipe(
          Effect.andThen(withLock(key, effect)),
        );
      };
      const lockSpy = vi.spyOn(executor, "withLock").mockImplementation(observeLock);
      yield* Effect.gen(function* () {
        const updateFiber = yield* orchestrator
          .dispatch({
            type: "thread.metadata.update",
            commandId: updateCommandId,
            threadId,
            title: "Updated before deletion",
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.raceFirst(
          Deferred.await(updateReady),
          Fiber.join(updateFiber).pipe(
            Effect.andThen(Effect.die("The update completed before reaching its commit barrier.")),
          ),
        );
        const deleteFiber = yield* projects
          .delete({
            commandId: CommandId.make("runtime-project-delete-concurrent-delete"),
            projectId,
            force: true,
          })
          .pipe(Effect.forkChild({ startImmediately: true }));
        yield* Effect.raceFirst(
          Deferred.await(deletionQueued),
          Fiber.join(deleteFiber).pipe(
            Effect.andThen(Effect.die("Project deletion bypassed the in-flight thread command.")),
          ),
        );
        yield* Deferred.succeed(releaseUpdate, undefined);
        yield* Fiber.join(updateFiber);
        const deletedProject = yield* Fiber.join(deleteFiber);
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.isNotNull(deletedProject.deletedAt);
        assert.isNotNull(projection.thread.deletedAt);
        assert.equal(projection.thread.title, "Updated before deletion");
        const surviving = yield* orchestrator.getThreadProjection(peerThreadId);
        assert.isUndefined(surviving.thread.threadLink);
        assert.isTrue(
          surviving.turnItems.some(
            (item) =>
              item.type === "system_notice" &&
              item.message === "Unlinked from “Updated before deletion”",
          ),
        );
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            commitSpy.mockRestore();
            lockSpy.mockRestore();
          }),
        ),
      );
    }),
  );
});

const layerSharedApplicationDataPlaneTest = Layer.mergeAll(
  RuntimeLayer.layer.pipe(Layer.provide(RuntimeLayer.layerProjectService)),
  RuntimeLayer.layerProjectService,
  RuntimeLayer.layerEventSink,
  RuntimeLayer.layerEventInfrastructure,
).pipe(
  Layer.provide(
    Layer.mock(WorkspacePaths.WorkspacePaths)({
      normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
    }),
  ),
  Layer.provide(
    Layer.succeed(ProjectEnrichmentService.ProjectEnrichmentService, {
      peek: () =>
        Effect.succeed({
          repositoryIdentity: null,
          faviconPath: null,
          repositoryIdentityResolved: false,
        }),
      request: () => Effect.void,
      getAvailable: () =>
        Effect.succeed({
          repositoryIdentity: null,
          faviconPath: null,
          repositoryIdentityResolved: false,
        }),
      awaitRepositoryIdentity: () => Effect.succeed(null),
      invalidate: () => Effect.void,
      subscribeChanges: Effect.never,
    }),
  ),
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(layerCheckpointStoreTest),
  Layer.provide(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(layerTestProviderInstanceRegistry),
  Layer.provide(layerGitWorkflowTest),
  Layer.provide(layerPlatformTest),
);

it.layer(layerTest)("OrchestrationV2LayerLive", (it) => {
  it.effect.each(["thread.settle", "thread.archive", "thread.delete", "thread.stop"] as const)(
    "%s clears a saved wake-up even when Claude is no longer running",
    (type) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const timers = yield* ClaudeTimers.ClaudeTimers;
        const threadId = ThreadId.make(`timer-${type}`);
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`create-${threadId}`),
          threadId,
          projectId: ProjectId.make("timer-project"),
          title: "Timer",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const process = timers.session.open({ threadId, resumes: false, nowMs: 0 });
        process.report([{ id: "later", prompt: "Check the build", at: 60_000 }]);
        process.closed();
        yield* orchestrator.dispatch({
          type,
          commandId: CommandId.make(`end-${threadId}`),
          threadId,
        });
        assert.isUndefined(timers.all()[threadId]);
      }),
  );

  it.effect("emits model updates separately from provider switches", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-layer-model-selection-events");

      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-model-selection-events-create"),
        threadId,
        projectId: ProjectId.make("runtime-layer-model-selection-events-project"),
        title: "Model selection events",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });

      const sameInstance = yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("runtime-layer-model-selection-events-update"),
        threadId,
        modelSelection: { ...modelSelection, model: "gpt-5.5" },
      });
      assert.deepEqual(
        sameInstance.storedEvents.map((stored) => stored.event.type),
        ["thread.model-selection-updated"],
      );

      const differentInstance = yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("runtime-layer-model-selection-events-switch"),
        threadId,
        modelSelection: { instanceId: alternateInstanceId, model: "gpt-5.5" },
      });
      assert.deepEqual(
        differentInstance.storedEvents.map((stored) => stored.event.type),
        ["thread.provider-switched"],
      );
    }),
  );

  it.effect("draws a model switch on the first run on the new model, however it starts", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const key = "runtime-layer-model-switch-wakes";
      const threadId = ThreadId.make(key);
      const other = { ...modelSelection, model: "gpt-5.5" };
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${key}:create`),
        threadId,
        projectId: ProjectId.make(`${key}:project`),
        title: "Model switch on wakes",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      const finishLatestRun = Effect.gen(function* () {
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
        const now = yield* DateTime.now;
        yield* sink.write({
          commandId: CommandId.make(`${key}:${run.id}:done`),
          events: [
            {
              id: EventId.make(`${key}:${run.id}:done`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", startedAt: now, completedAt: now },
            },
          ],
        });
      });
      const start = (name: string, wake: boolean, selection?: ModelSelection) =>
        Effect.gen(function* () {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`${key}:${name}`),
            threadId,
            messageId: MessageId.make(name),
            text: name,
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            ...(selection === undefined ? {} : { modelSelection: selection }),
            ...(wake
              ? {
                  notification: {
                    source: { kind: "monitor" },
                    outcome: "updated",
                    summary: name,
                  },
                  createdBy: "agent",
                  creationSource: "server",
                }
              : { createdBy: "user", creationSource: "web" }),
          } as const);
          const projection = yield* orchestrator.getThreadProjection(threadId);
          const run = projection.runs.at(-1)!;
          const item = projection.turnItems.find(
            (candidate) =>
              candidate.runId === run.id &&
              (candidate.type === "notification" || candidate.type === "user_message"),
          );
          yield* finishLatestRun;
          return item?.type === "notification" || item?.type === "user_message"
            ? item.modelSwitch
            : "missing start item";
        });
      const change = (to: ModelSelection) =>
        orchestrator.dispatch({
          type: "thread.model-selection.set",
          commandId: CommandId.make(`${key}:select:${to.model}`),
          threadId,
          modelSelection: to,
        });

      assert.isUndefined(yield* start("typed", false));
      yield* change(other);
      // The first run on the new model is a wake: its notification row carries the divider.
      assert.deepEqual(yield* start("wake", true), { from: modelSelection, to: other });
      assert.isUndefined(yield* start("second-wake", true));
      assert.isUndefined(yield* start("typed-after-wake", false, other));
      // An answered question starts the next change's first run, and the wake after it chains.
      assert.deepEqual(yield* start("async-answer:question", false, modelSelection), {
        from: other,
        to: modelSelection,
      });
      yield* change(modelSelection);
      assert.isUndefined(yield* start("wake-after-answer", true));
      assert.isUndefined(yield* start("typed-after-answer", false, modelSelection));
    }),
  );

  /**
   * A thread with one ready checkpoint and no queued turn start. Every provider
   * rollback on it fails, so each rollback effect retries until it gives up.
   */
  const seedFailingRollbackThread = (name: string) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make(name);
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${name}-create`),
        threadId,
        projectId: ProjectId.make(`${name}-project`),
        title: "Rollback failure",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        // Its own path, so other rollback tests keep an isolated worktree.
        worktreePath: `/tmp/t3-${name}`,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${name}-message`),
        threadId,
        messageId: MessageId.make(`${name}-message`),
        text: "Create the provider thread and checkpoint scope.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const scope = (yield* orchestrator.getThreadProjection(threadId)).checkpointScopes[0]!;
      const now = yield* DateTime.now;
      const checkpointId = CheckpointId.make(`${name}-checkpoint`);
      yield* eventSink.write({
        commandId: CommandId.make(`${name}-seed`),
        events: [
          {
            id: EventId.make(`${name}-checkpoint-event`),
            type: "checkpoint.captured",
            threadId,
            occurredAt: now,
            payload: {
              id: checkpointId,
              threadId,
              scopeId: scope.id,
              runId: null,
              nodeId: scope.nodeId,
              parentCheckpointId: null,
              ordinalWithinScope: 0,
              appRunOrdinal: null,
              ref: CheckpointRef.make(`refs/t3/${name}`),
              status: "ready",
              files: [],
              capturedAt: now,
            },
          },
        ],
      });
      // These tests cover rollback only, so drop the first message's start.
      yield* outbox.cancelUnsettled({
        threadId,
        effectTypes: ["provider-turn.start"],
        reason: "not under test",
      });
      return {
        threadId,
        rollback: (commandId: CommandId) =>
          orchestrator.dispatch({
            type: "checkpoint.rollback",
            commandId,
            threadId,
            checkpointId,
            scopeId: scope.id,
            restoreFiles: false,
          }),
      };
    });

  it.effect("a restart reports a rewind whose files were not back yet instead of running it", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const { threadId, rollback } = yield* seedFailingRollbackThread("runtime-rewind-restart");
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const completedAt = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("runtime-rewind-restart-completed"),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: completedAt,
            payload: { ...run, status: "completed", completedAt },
          },
        ],
      });
      yield* TestClock.adjust("1 minute");
      // Other tests' chats share this database, so the files are asked for on the effect itself.
      const rollbackFiles = (commandId: CommandId) =>
        Effect.gen(function* () {
          yield* rollback(commandId);
          const [effect] = yield* outbox.listByCommandId(commandId);
          assert.equal(effect?.request.type, "provider-thread.rollback");
          if (effect?.request.type !== "provider-thread.rollback") return "";
          yield* outbox.cancelUnsettled({
            threadId,
            effectTypes: ["provider-thread.rollback"],
            reason: "replaced",
          });
          const { restoreFiles: _kept, ...request } = effect.request;
          const id = `${effect.id}:files`;
          yield* outbox.enqueue([{ id, commandId, threadId, request }]);
          return id;
        });
      const statusOf = (effectId: string) =>
        Effect.map(outbox.get(effectId), (effect) => Option.getOrThrow(effect).status);
      const read = Effect.map(orchestrator.getThreadProjection(threadId), (projection) => ({
        failure: projection.thread.rollbackFailure,
        notices: projection.turnItems.filter((item) => item.title === "Rewind interrupted"),
      }));

      // Asked for right before the server ended: nothing was touched.
      const unclaimed = CommandId.make("runtime-rewind-restart-unclaimed");
      const unclaimedEffect = yield* rollbackFiles(unclaimed);
      yield* outbox.reconcileAfterProcessLoss;
      yield* worker.drain();
      assert.equal(yield* statusOf(unclaimedEffect), "succeeded");
      assert.deepEqual(yield* read, {
        failure: { requestId: unclaimed, message: ROLLBACK_NOT_BEGUN_MESSAGE },
        notices: [],
      });

      // Under way: the files may be half restored, and whoever opens the chat later is told.
      const started = CommandId.make("runtime-rewind-restart-started");
      const startedEffect = yield* rollbackFiles(started);
      yield* outbox.claimNext({ workerId: "lost", leaseDurationMs: 60_000 });
      yield* outbox.reconcileAfterProcessLoss;
      yield* worker.drain();
      assert.equal(yield* statusOf(startedEffect), "succeeded");
      const { failure, notices } = yield* read;
      assert.deepEqual(failure, { requestId: started, message: ROLLBACK_INTERRUPTED_MESSAGE });
      assert.equal(notices.length, 1);
      assert.equal(notices[0]?.runId, run.id);
      assert.deepEqual(notices[0]?.completedAt, completedAt);

      // The files were back: only the conversation is left to do, so it goes on.
      const restored = CommandId.make("runtime-rewind-restart-restored");
      const effectId = yield* rollbackFiles(restored);
      yield* outbox.claimNext({ workerId: "lost", leaseDurationMs: 60_000 });
      yield* outbox.setFilesRestored({ effectId, workerId: "lost", restored: true });
      yield* outbox.reconcileAfterProcessLoss;
      const requeued = Option.getOrThrow(yield* outbox.get(effectId));
      assert.equal(requeued.status, "pending");
      assert.deepInclude(requeued.request, { filesRestored: true });
      assert.notProperty(requeued.request, "interrupted");
      yield* outbox.cancelUnsettled({
        threadId,
        effectTypes: ["provider-thread.rollback"],
        reason: "not under test",
      });
    }),
  );

  it.effect("projects a rollback that fails every attempt and clears it on the next one", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const { threadId, rollback } = yield* seedFailingRollbackThread("runtime-rollback-failure");

      const rollbackCommandId = CommandId.make("runtime-rollback-failure-rollback");
      yield* rollback(rollbackCommandId);
      // Retries back off on the clock; advance it until the worker gives up.
      for (let attempt = 0; attempt < 5; attempt++) {
        yield* worker.drain();
        yield* TestClock.adjust("30 seconds");
      }

      const [rollbackEffect] = yield* outbox.listByCommandId(rollbackCommandId);
      assert.equal(rollbackEffect?.status, "failed");
      const failed = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(failed.thread.rollbackFailure, {
        requestId: rollbackCommandId,
        message: ROLLBACK_FAILED_MESSAGE,
      });

      yield* rollback(CommandId.make("runtime-rollback-failure-retry"));
      const retried = yield* orchestrator.getThreadProjection(threadId);
      assert.isNull(retried.thread.rollbackFailure);
    }),
  );

  it.effect("ignores a late failure from a rollback that a newer one superseded", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const { threadId, rollback } = yield* seedFailingRollbackThread(
        "runtime-rollback-superseded",
      );

      const olderCommandId = CommandId.make("runtime-rollback-superseded-older");
      yield* rollback(olderCommandId);
      // Spend every attempt but the last.
      for (let attempt = 0; attempt < 4; attempt++) {
        yield* worker.drain();
        yield* TestClock.adjust("30 seconds");
      }
      const newerCommandId = CommandId.make("runtime-rollback-superseded-newer");
      yield* rollback(newerCommandId);
      // The older rollback's last attempt fails after the newer one started.
      yield* worker.drain();

      const [olderEffect] = yield* outbox.listByCommandId(olderCommandId);
      assert.equal(olderEffect?.status, "failed");
      const superseded = yield* orchestrator.getThreadProjection(threadId);
      assert.isNull(superseded.thread.rollbackFailure);

      for (let attempt = 0; attempt < 5; attempt++) {
        yield* TestClock.adjust("30 seconds");
        yield* worker.drain();
      }
      const [newerEffect] = yield* outbox.listByCommandId(newerCommandId);
      assert.equal(newerEffect?.status, "failed");
      const failed = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(failed.thread.rollbackFailure, {
        requestId: newerCommandId,
        message: ROLLBACK_FAILED_MESSAGE,
      });
    }),
  );

  it.effect("rejects unusable rollback targets before persisting events or effects", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const threadId = ThreadId.make("runtime-rollback-readiness");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-rollback-readiness-create"),
        threadId,
        projectId: ProjectId.make("runtime-rollback-readiness-project"),
        title: "Rollback readiness",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-rollback-readiness-message"),
        threadId,
        messageId: MessageId.make("runtime-rollback-readiness-message"),
        text: "Create the provider thread and checkpoint scope.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const scope = projection.checkpointScopes[0]!;
      const now = yield* DateTime.now;

      for (const status of ["error", "stale", "missing", "ready"] as const) {
        const checkpointId = CheckpointId.make("runtime-rollback-checkpoint");
        const commandId = CommandId.make(`runtime-rollback-${status}`);
        yield* eventSink.write({
          commandId: CommandId.make(`runtime-rollback-${status}-seed`),
          events: [
            {
              id: EventId.make(`runtime-rollback-${status}-event`),
              type: "checkpoint.captured",
              threadId,
              occurredAt: now,
              payload: {
                id: checkpointId,
                threadId,
                scopeId: scope.id,
                runId: null,
                nodeId: scope.nodeId,
                parentCheckpointId: null,
                ordinalWithinScope: 0,
                appRunOrdinal: null,
                ref: CheckpointRef.make(`refs/t3/runtime-rollback-${status}`),
                status,
                files: [],
                capturedAt: now,
              },
            },
          ],
        });
        const previousSequence = yield* orchestrator.getThreadEventSequence(threadId);
        const rollback = orchestrator.dispatch({
          type: "checkpoint.rollback",
          commandId,
          threadId,
          checkpointId,
          scopeId: scope.id,
        });

        if (status === "missing") {
          // No git repository: the rewind is accepted as conversation-only,
          // even though the caller did not ask to skip files.
          const accepted = yield* rollback;
          assert.deepEqual(
            accepted.storedEvents.map((stored) => stored.event.type),
            ["thread.metadata-updated", "checkpoint.rollback-requested"],
          );
          const [effect] = yield* outbox.listByCommandId(commandId);
          assert.equal(effect?.request.type, "provider-thread.rollback");
          assert.equal(
            effect?.request.type === "provider-thread.rollback"
              ? effect.request.restoreFiles
              : null,
            false,
          );
        } else if (status === "ready") {
          const accepted = yield* rollback;
          assert.deepEqual(
            accepted.storedEvents.map((stored) => stored.event.type),
            ["thread.metadata-updated", "checkpoint.rollback-requested"],
          );
          assert.deepEqual(
            (yield* outbox.listByCommandId(commandId)).map((effect) => effect.request.type),
            ["provider-thread.rollback"],
          );
          const path = yield* Path.Path.pipe(Effect.provide(NodeServices.layer));
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("runtime-rollback-ancestor-create"),
            threadId: ThreadId.make("runtime-rollback-ancestor"),
            projectId: ProjectId.make("runtime-rollback-readiness-project"),
            title: "Ancestor workspace owner",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: path.dirname(process.cwd()),
          });
          const overlapCommandId = CommandId.make("runtime-rollback-overlap");
          const overlapSequence = yield* orchestrator.getThreadEventSequence(threadId);
          const overlap = yield* orchestrator
            .dispatch({
              type: "checkpoint.rollback",
              commandId: overlapCommandId,
              threadId,
              checkpointId,
              scopeId: scope.id,
            })
            .pipe(Effect.flip);
          assert.match(String(overlap.cause), /isolated worktree/);
          assert.equal(yield* orchestrator.getThreadEventSequence(threadId), overlapSequence);
          assert.deepEqual(yield* outbox.listByCommandId(overlapCommandId), []);
          yield* orchestrator.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("runtime-rollback-share"),
            threadId,
            worktreePath: null,
            expectedWorktreePath: process.cwd(),
          });
          const sharedCommandId = CommandId.make("runtime-rollback-shared");
          const sequence = yield* orchestrator.getThreadEventSequence(threadId);
          const shared = yield* orchestrator
            .dispatch({
              type: "checkpoint.rollback",
              commandId: sharedCommandId,
              threadId,
              checkpointId,
              scopeId: scope.id,
            })
            .pipe(Effect.flip);
          assert.match(String(shared.cause), /isolated worktree/);
          assert.equal(yield* orchestrator.getThreadEventSequence(threadId), sequence);
          assert.deepEqual(yield* outbox.listByCommandId(sharedCommandId), []);
          const conversationOnly = yield* orchestrator.dispatch({
            type: "checkpoint.rollback",
            commandId: CommandId.make("runtime-rollback-conversation"),
            threadId,
            checkpointId,
            scopeId: scope.id,
            restoreFiles: false,
          });
          assert.deepEqual(
            conversationOnly.storedEvents.map((stored) => stored.event.type),
            ["thread.metadata-updated", "checkpoint.rollback-requested"],
          );
        } else {
          const error = yield* rollback.pipe(Effect.flip);
          assert.instanceOf(error, Orchestrator.OrchestratorDispatchError);
          assert.equal(
            error.cause,
            `Checkpoint ${checkpointId} is ${status} and cannot be restored.`,
          );
          assert.equal(yield* orchestrator.getThreadEventSequence(threadId), previousSequence);
          assert.deepEqual(
            yield* eventSink.readByCommandId({ commandId }).pipe(Stream.runCollect),
            [],
          );
          assert.deepEqual(yield* outbox.listByCommandId(commandId), []);
        }
      }
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect.each([
    {
      name: "active steering",
      supportsActiveSteering: true,
      interruptsTools: false,
      subagentQuestion: false,
      secretAnswer: false,
    },
    {
      name: "queued delivery",
      supportsActiveSteering: false,
      interruptsTools: false,
      subagentQuestion: false,
      secretAnswer: false,
    },
    {
      name: "non-interrupting delivery",
      supportsActiveSteering: true,
      interruptsTools: true,
      subagentQuestion: false,
      secretAnswer: false,
    },
    // A parent keeps working while its subagents run, so a subagent's
    // question has to reach it mid-turn like a monitor update.
    {
      name: "a subagent question steered",
      supportsActiveSteering: true,
      interruptsTools: false,
      subagentQuestion: true,
      secretAnswer: false,
    },
    {
      name: "a subagent question queued",
      supportsActiveSteering: false,
      interruptsTools: false,
      subagentQuestion: true,
      secretAnswer: false,
    },
    // A secret the user saved mid-turn reaches the asking agent as a steer,
    // not as a queued turn after it.
    {
      name: "a secret answer steered",
      supportsActiveSteering: true,
      interruptsTools: false,
      subagentQuestion: false,
      secretAnswer: true,
    },
    {
      name: "a secret answer queued",
      supportsActiveSteering: false,
      interruptsTools: false,
      subagentQuestion: false,
      secretAnswer: true,
    },
    {
      name: "a secret answer queued when steering interrupts tools",
      supportsActiveSteering: true,
      interruptsTools: true,
      subagentQuestion: false,
      secretAnswer: true,
    },
  ])(
    "delivers monitor notifications with $name",
    ({ name, supportsActiveSteering, interruptsTools, subagentQuestion, secretAnswer }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const key = `runtime-monitor-${name.replaceAll(" ", "-")}`;
        const threadId = ThreadId.make(key);
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${key}:create`),
          threadId,
          projectId: ProjectId.make(`${key}:project`),
          title: "Monitor delivery",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        // The first monitor update starts a turn on an idle thread and stays a notification row.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${key}:idle`),
          threadId,
          messageId: MessageId.make(`${key}:idle`),
          text: "Build: compiling",
          notification: {
            source: { kind: "monitor" },
            outcome: "updated",
            summary: "Build: output",
            detail: "compiling",
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        const initial = yield* orchestrator.getThreadProjection(threadId);
        const run = initial.runs[0]!;
        const providerThread = initial.providerThreads[0]!;
        assert.lengthOf(initial.runs, 1);
        assert.isTrue(
          initial.turnItems.some(
            (item) => item.type === "notification" && item.summary === "Build: output",
          ),
        );
        assert.isFalse(initial.turnItems.some((item) => item.type === "user_message"));
        const now = yield* DateTime.now;
        const providerSession = {
          id: providerThread.providerSessionId!,
          driver,
          providerInstanceId: modelSelection.instanceId,
          status: "running" as const,
          cwd: process.cwd(),
          model: modelSelection.model,
          capabilities: {
            ...CodexProviderCapabilitiesV2,
            turns: {
              ...CodexProviderCapabilitiesV2.turns,
              supportsActiveSteering,
              activeSteeringInterruptsTools: interruptsTools,
            },
          },
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };
        const providerTurn = {
          id: ProviderTurnId.make(`${key}:turn`),
          providerThreadId: providerThread.id,
          nodeId: run.rootNodeId!,
          runAttemptId: run.activeAttemptId,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running" as const,
          startedAt: now,
          completedAt: null,
        };
        yield* sink.write({
          commandId: CommandId.make(`${key}:running`),
          events: [
            {
              id: EventId.make(`${key}:run`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "running", startedAt: now },
            },
            {
              id: EventId.make(`${key}:session`),
              type: "provider-session.attached",
              threadId,
              occurredAt: now,
              payload: providerSession,
            },
            {
              id: EventId.make(`${key}:provider-turn`),
              type: "provider-turn.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: providerTurn,
            },
          ],
        });
        const spy = vi
          .spyOn(sessions, "get")
          .mockReturnValue(
            Effect.succeed(
              Option.some({ providerSession } as ProviderAdapter.ProviderAdapterV2SessionRuntime),
            ),
          );
        yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()));
        const steers = supportsActiveSteering && !interruptsTools;
        if (!subagentQuestion && !steers) {
          const noticeId = CommandId.make(`${key}:board`);
          const rejected = yield* orchestrator
            .dispatch({
              type: "message.dispatch",
              commandId: noticeId,
              threadId,
              messageId: MessageId.make(`${key}:board`),
              text: "Board: review a change.",
              attachments: [],
              dispatchMode: { type: "steer_active", targetRunId: run.id },
              steerExistingOnly: true,
              createdBy: "system",
              creationSource: "mcp",
            })
            .pipe(Effect.flip);
          assert.instanceOf(rejected, Orchestrator.OrchestratorDispatchError);
          assert.deepEqual(yield* outbox.listByCommandId(noticeId), []);
          assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 1);
        }
        const commandId = CommandId.make(
          secretAnswer ? `server:secret-request-answer:${key}` : `${key}:update`,
        );
        const messageId = MessageId.make(
          secretAnswer ? `message:secret-request-answer:${key}` : `${key}:update`,
        );
        const answer = {
          type: "message.dispatch" as const,
          commandId,
          threadId,
          messageId,
          text: secretAnswer
            ? 'The user saved "API key". secretRef: secret-ref:fakefakefakefakefakefakefakefake'
            : "Build: ready",
          notification: {
            source: secretAnswer
              ? { kind: "system" as const }
              : subagentQuestion
                ? {
                    kind: "delegated_task" as const,
                    taskIds: [NodeId.make(`${key}:task`)],
                    childThreadId: ThreadId.make(`${key}:child`),
                  }
                : { kind: "monitor" as const },
            outcome: secretAnswer ? ("completed" as const) : ("updated" as const),
            summary: secretAnswer ? 'The user saved "API key".' : "Build: output",
            detail: "ready",
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" as const },
          createdBy: "agent" as const,
          creationSource: "server" as const,
        };
        yield* orchestrator.dispatch(answer);
        // A replay after process loss reuses the stable identity and delivers once.
        if (secretAnswer) yield* orchestrator.dispatch(answer);
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(after.runs, steers ? 1 : 2);
        assert.equal(
          after.messages.find((message) => message.id === messageId)?.notification?.detail,
          "ready",
        );
        assert.isFalse(after.turnItems.some((item) => item.type === "user_message"));
        assert.equal(
          (yield* outbox.listByCommandId(commandId)).some(
            (effect) => effect.request.type === "provider-turn.steer",
          ),
          steers,
        );
        if (secretAnswer) {
          assert.equal(after.messages.filter((message) => message.id === messageId).length, 1);
          assert.equal(
            (yield* outbox.listByCommandId(commandId)).filter(
              (effect) => effect.request.type === "provider-turn.steer",
            ).length,
            steers ? 1 : 0,
          );
        }
        if (steers) {
          assert.isTrue(
            after.turnItems.some((item) => item.type === "notification" && item.detail === "ready"),
          );
        } else {
          const queued = after.runs.at(-1)!;
          assert.equal(queued.status, "queued");
          const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
          yield* sink.write({
            events: [
              {
                id: EventId.make(`${key}:completed`),
                type: "run.updated",
                threadId,
                runId: run.id,
                occurredAt: now,
                payload: { ...run, status: "completed", completedAt: now },
              },
            ],
          });
          yield* orchestrator.streamStoredEventsFrom({ threadId, afterSequence }).pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" &&
                stored.event.payload.id === queued.id &&
                stored.event.payload.status === "starting",
            ),
            Stream.take(1),
            Stream.runDrain,
          );
          const promoted = yield* orchestrator.getThreadProjection(threadId);
          assert.isTrue(
            promoted.turnItems.some(
              (item) => item.type === "notification" && item.detail === "ready",
            ),
          );
          assert.isFalse(promoted.turnItems.some((item) => item.type === "user_message"));
        }
      }),
  );

  it.effect.each([
    { status: "starting", source: "web" },
    { status: "running", source: "web" },
    { status: "starting", source: "mobile" },
    { status: "running", source: "mobile" },
  ] as const)(
    "promotes a steer queued while the run is $status without a live turn from $source",
    ({ status, source }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const key = `steer-when-live-${status}-${source}`;
        const threadId = ThreadId.make(key);
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${key}:create`),
          threadId,
          projectId: ProjectId.make(`${key}:project`),
          title: "Steer when live",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${key}:first`),
          threadId,
          messageId: MessageId.make(`${key}:first`),
          text: "Start",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        const initial = yield* orchestrator.getThreadProjection(threadId);
        const run = initial.runs[0]!;
        const providerThread = initial.providerThreads[0]!;
        const now = yield* DateTime.now;
        const providerSession = {
          id: providerThread.providerSessionId!,
          driver,
          providerInstanceId: modelSelection.instanceId,
          status: "running" as const,
          cwd: process.cwd(),
          model: modelSelection.model,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };
        const sessionSpy = vi
          .spyOn(sessions, "get")
          .mockReturnValue(
            Effect.succeed(
              Option.some({ providerSession } as ProviderAdapter.ProviderAdapterV2SessionRuntime),
            ),
          );
        yield* Effect.addFinalizer(() => Effect.sync(() => sessionSpy.mockRestore()));
        yield* sink.write({
          events: [
            {
              id: EventId.make(`${key}:session`),
              type: "provider-session.attached",
              threadId,
              occurredAt: now,
              payload: providerSession,
            },
            ...(status === "running"
              ? [
                  {
                    id: EventId.make(`${key}:run`),
                    type: "run.updated" as const,
                    threadId,
                    runId: run.id,
                    occurredAt: now,
                    payload: { ...run, status: "running" as const, startedAt: now },
                  },
                ]
              : []),
          ],
        });
        const messageId = MessageId.make(`${key}:follow-up`);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: source,
          commandId: CommandId.make(`${key}:follow-up`),
          threadId,
          messageId,
          text: "Use this exact message.",
          attachments: [],
          deliveryIntent: source === "mobile" ? "auto" : "steer",
          dispatchMode: { type: "start_immediately" },
        });
        const removedMessageId = MessageId.make(`${key}:removed`);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: source,
          commandId: CommandId.make(`${key}:removed`),
          threadId,
          messageId: removedMessageId,
          text: "Remove this.",
          attachments: [],
          deliveryIntent: source === "mobile" ? "auto" : "steer",
          dispatchMode: { type: "start_immediately" },
        });
        const racedMessageId = MessageId.make(`${key}:raced`);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: source,
          commandId: CommandId.make(`${key}:raced`),
          threadId,
          messageId: racedMessageId,
          text: "Only once.",
          attachments: [],
          deliveryIntent: source === "mobile" ? "auto" : "steer",
          dispatchMode: { type: "start_immediately" },
        });
        const before = yield* orchestrator.getThreadProjection(threadId);
        const raced = before.runs.find((candidate) => candidate.userMessageId === racedMessageId)!;
        const removed = before.runs.find(
          (candidate) => candidate.userMessageId === removedMessageId,
        )!;
        yield* orchestrator.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make(`${key}:cancel`),
          threadId,
          runId: removed.id,
        });
        const queued = before.runs.find((candidate) => candidate.userMessageId === messageId)!;
        assert.equal(queued.status, "queued");
        assert.equal(queued.steerWhenLiveRunId, run.id);
        const bystanderId = ThreadId.make(`${key}:bystander`);
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${key}:bystander-create`),
          threadId: bystanderId,
          projectId: ProjectId.make(`${key}:bystander-project`),
          title: "Bystander",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${key}:bystander-first`),
          threadId: bystanderId,
          messageId: MessageId.make(`${key}:bystander-first`),
          text: "Start",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        const bystander = yield* orchestrator.getThreadProjection(bystanderId);
        const bystanderRun = bystander.runs[0]!;
        const projectionSpy = vi.spyOn(projections, "getThreadRecords");
        yield* Effect.addFinalizer(() => Effect.sync(() => projectionSpy.mockRestore()));
        const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
        const providerTurn = {
          id: ProviderTurnId.make(`${key}:turn`),
          providerThreadId: providerThread.id,
          nodeId: run.rootNodeId!,
          runAttemptId: run.activeAttemptId,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running" as const,
          startedAt: now,
          completedAt: null,
        };
        yield* sink.write({
          events: [
            {
              id: EventId.make(`${key}:bystander-turn-event`),
              type: "provider-turn.updated",
              threadId: bystanderId,
              runId: bystanderRun.id,
              occurredAt: now,
              payload: {
                id: ProviderTurnId.make(`${key}:bystander-turn`),
                providerThreadId: bystander.providerThreads[0]!.id,
                nodeId: bystanderRun.rootNodeId!,
                runAttemptId: bystanderRun.activeAttemptId,
                nativeTurnRef: null,
                ordinal: 1,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
            {
              id: EventId.make(`${key}:live-run`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "running", startedAt: now },
            },
            {
              id: EventId.make(`${key}:turn-event`),
              type: "provider-turn.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: providerTurn,
            },
          ],
        });
        const manualId = CommandId.make(`${key}:manual`);
        yield* orchestrator
          .dispatch({
            type: "queued-message.promote-to-steer",
            commandId: manualId,
            threadId,
            queuedRunId: raced.id,
            targetRunId: run.id,
          })
          .pipe(Effect.exit);
        yield* orchestrator.streamStoredEventsFrom({ threadId, afterSequence }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              stored.event.payload.id === queued.id &&
              stored.event.payload.status === "cancelled",
          ),
          Stream.take(1),
          Stream.runDrain,
        );
        yield* orchestrator.streamStoredEventsFrom({ threadId, afterSequence }).pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "run.updated" &&
              stored.event.payload.id === raced.id &&
              stored.event.payload.status === "cancelled",
          ),
          Stream.take(1),
          Stream.runDrain,
        );
        const manualEffects = yield* outbox.listByCommandId(manualId);
        const automaticEffects = yield* outbox.listByCommandId(
          CommandId.make(`command:steer-when-live:${raced.id}`),
        );
        assert.equal(
          [...manualEffects, ...automaticEffects].filter(
            (effect) => effect.request.type === "provider-turn.steer",
          ).length,
          1,
        );
        assert.isTrue(projectionSpy.mock.calls.some(([id]) => id === threadId));
        assert.isFalse(projectionSpy.mock.calls.some(([id]) => id === bystanderId));
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(after.messages.find((message) => message.id === messageId)?.runId, run.id);
        assert.equal(
          after.messages.find((message) => message.id === messageId)?.text,
          "Use this exact message.",
        );
        assert.deepEqual(
          yield* outbox.listByCommandId(CommandId.make(`command:steer-when-live:${removed.id}`)),
          [],
        );
        const effects = yield* outbox.listByCommandId(
          CommandId.make(`command:steer-when-live:${queued.id}`),
        );
        assert.deepEqual(
          effects.map((effect) => effect.request),
          [
            {
              type: "provider-turn.steer",
              providerSessionId: providerSession.id,
              providerThreadId: providerThread.id,
              providerTurnId: providerTurn.id,
              messageId,
              afterRunOrdinal: raced.ordinal,
              modelSelection,
              queuePosition: queued.queuePosition!,
            },
          ],
        );
      }),
  );

  it.effect.each(["starting", "running", "compacting", "stopping"] as const)(
    "accepts a question card answer while the active run is %s",
    (status) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const key = `answer-when-live-${status}`;
        const threadId = ThreadId.make(key);
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${key}:create`),
          threadId,
          projectId: ProjectId.make(`${key}:project`),
          title: "Answer when live",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${key}:first`),
          threadId,
          messageId: MessageId.make(`${key}:first`),
          text: status === "compacting" ? "/compact" : "Start",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        const initial = yield* orchestrator.getThreadProjection(threadId);
        const run = initial.runs[0]!;
        const providerThread = initial.providerThreads[0]!;
        const now = yield* DateTime.now;
        const providerSession = {
          id: providerThread.providerSessionId!,
          driver,
          providerInstanceId: modelSelection.instanceId,
          status: "running" as const,
          cwd: process.cwd(),
          model: modelSelection.model,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };
        const sessionSpy = vi
          .spyOn(sessions, "get")
          .mockReturnValue(
            Effect.succeed(
              Option.some({ providerSession } as ProviderAdapter.ProviderAdapterV2SessionRuntime),
            ),
          );
        yield* Effect.addFinalizer(() => Effect.sync(() => sessionSpy.mockRestore()));
        yield* sink.write({
          events: [
            {
              id: EventId.make(`${key}:session`),
              type: "provider-session.attached",
              threadId,
              occurredAt: now,
              payload: providerSession,
            },
            ...(status === "running" || status === "stopping"
              ? [
                  {
                    id: EventId.make(`${key}:run`),
                    type: "run.updated" as const,
                    threadId,
                    runId: run.id,
                    occurredAt: now,
                    payload: { ...run, status: "running" as const, startedAt: now },
                  },
                ]
              : []),
          ],
        });
        if (status === "stopping") {
          yield* sink.write({
            events: [
              {
                id: EventId.make(`${key}:live`),
                type: "provider-turn.updated",
                threadId,
                runId: run.id,
                nodeId: run.rootNodeId!,
                occurredAt: now,
                payload: {
                  id: ProviderTurnId.make(`${key}:turn`),
                  providerThreadId: providerThread.id,
                  nodeId: run.rootNodeId!,
                  runAttemptId: run.activeAttemptId,
                  nativeTurnRef: null,
                  ordinal: 1,
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                },
              },
            ],
          });
          yield* orchestrator.dispatch({
            type: "thread.stop",
            threadId,
            commandId: CommandId.make(`${key}:stop`),
          });
        }
        // A card the previous run asked just before a restart ended it.
        const requestId = RuntimeRequestId.make(`${key}:request`);
        const nodeId = NodeId.make(`${key}:question`);
        yield* projections.apply({
          id: EventId.make(`${key}:request`),
          type: "runtime-request.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: requestId,
            nodeId,
            providerTurnId: null,
            nativeRequestRef: null,
            kind: "user_input",
            status: "pending",
            responseCapability: { type: "message" },
            createdAt: now,
            resolvedAt: null,
          },
        });
        yield* projections.apply({
          id: EventId.make(`${key}:node`),
          type: "node.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: nodeId,
            threadId,
            runId: null,
            parentNodeId: null,
            rootNodeId: nodeId,
            kind: "user_input_request",
            status: "waiting",
            countsForRun: false,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: requestId,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        });
        yield* projections.apply({
          id: EventId.make(`${key}:item`),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`${key}:item`),
            threadId,
            runId: null,
            nodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "waiting",
            title: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
            type: "user_input_request",
            requestId,
            questions: [
              {
                id: "q1",
                header: "Post",
                question: "Which post?",
                options: [{ label: "Post B", description: "Shorter" }],
                multiSelect: false,
                allowCustomAnswer: true,
              },
            ],
          },
        });
        yield* orchestrator.dispatch({
          type: "runtime-request.respond",
          commandId: CommandId.make(`${key}:respond`),
          threadId,
          requestId,
          answers: { q1: "Post B" },
        });
        const after = yield* orchestrator.getThreadProjection(threadId);
        const answer = after.runs.find(
          (candidate) => candidate.userMessageId === `async-answer:${requestId}`,
        )!;
        assert.equal(answer.status, "queued");
        assert.equal(
          answer.steerWhenLiveRunId,
          status === "compacting" || status === "stopping" ? undefined : run.id,
        );
        assert.equal(
          after.runtimeRequests.find((request) => request.id === requestId)?.status,
          "resolved",
        );
      }),
  );

  it.effect.each(["finish-first", "compaction", "no-steering", "explicit-queue"] as const)(
    "keeps a follow-up queued for %s",
    (scenario) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const key = `steer-when-live-${scenario}`;
        const threadId = ThreadId.make(key);
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${key}:create`),
          threadId,
          projectId: ProjectId.make(`${key}:project`),
          title: "Follow-up queue",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${key}:first`),
          threadId,
          messageId: MessageId.make(`${key}:first`),
          text: scenario === "compaction" ? "/compact" : "Start",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        const initial = yield* orchestrator.getThreadProjection(threadId);
        const run = initial.runs[0]!;
        const now = yield* DateTime.now;
        if (scenario === "no-steering") {
          const providerThread = initial.providerThreads[0]!;
          yield* sink.write({
            events: [
              {
                id: EventId.make(`${key}:session`),
                type: "provider-session.attached",
                threadId,
                occurredAt: now,
                payload: {
                  id: providerThread.providerSessionId!,
                  driver,
                  providerInstanceId: modelSelection.instanceId,
                  status: "running",
                  cwd: process.cwd(),
                  model: modelSelection.model,
                  capabilities: {
                    ...CodexProviderCapabilitiesV2,
                    turns: {
                      ...CodexProviderCapabilitiesV2.turns,
                      supportsActiveSteering: false,
                      supportsSteeringByInterruptRestart: false,
                    },
                  },
                  createdAt: now,
                  updatedAt: now,
                  lastError: null,
                },
              },
            ],
          });
        }
        const messageId = MessageId.make(`${key}:follow-up`);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${key}:follow-up`),
          threadId,
          messageId,
          text: "Follow up",
          attachments: [],
          ...(scenario === "explicit-queue" ? {} : { deliveryIntent: "steer" as const }),
          dispatchMode:
            scenario === "explicit-queue"
              ? { type: "queue_after_active" }
              : { type: "start_immediately" },
        });
        const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.userMessageId === messageId,
        )!;
        assert.equal(queued.status, "queued");
        assert.equal(queued.steerWhenLiveRunId, scenario === "finish-first" ? run.id : undefined);
        if (scenario === "finish-first") {
          const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
          yield* sink.write({
            events: [
              {
                id: EventId.make(`${key}:complete`),
                type: "run.updated",
                threadId,
                runId: run.id,
                occurredAt: now,
                payload: { ...run, status: "completed", completedAt: now },
              },
            ],
          });
          yield* orchestrator.streamStoredEventsFrom({ threadId, afterSequence }).pipe(
            Stream.filter(
              (stored) =>
                stored.event.type === "run.updated" &&
                stored.event.payload.id === queued.id &&
                stored.event.payload.status === "starting",
            ),
            Stream.take(1),
            Stream.runDrain,
          );
          const after = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(
            after.runs.find((candidate) => candidate.id === queued.id)?.status,
            "starting",
          );
          assert.equal(
            after.messages.find((candidate) => candidate.id === messageId)?.runId,
            queued.id,
          );
        }
      }),
  );

  // The mark that a message may join a turn stays on it when it gets a turn of its own.
  it.effect(
    "the queue goes on when a message meant for the last turn is cancelled as it starts",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const key = "cancelled-as-it-starts";
        const threadId = ThreadId.make(key);
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${key}:create`),
          threadId,
          projectId: ProjectId.make(`${key}:project`),
          title: "Queue after a cancelled start",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        const runOf = (name: string) =>
          orchestrator
            .getThreadProjection(threadId)
            .pipe(
              Effect.map(({ runs }) => runs.find((run) => run.userMessageId === `${key}:${name}`)!),
            );
        for (const name of ["first", "joins", "next"])
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${key}:${name}`),
            threadId,
            messageId: MessageId.make(`${key}:${name}`),
            text: name,
            attachments: [],
            ...(name === "joins" ? { deliveryIntent: "steer" as const } : {}),
            dispatchMode:
              name === "next" ? { type: "queue_after_active" } : { type: "start_immediately" },
          });
        const first = yield* runOf("first");
        assert.equal((yield* runOf("joins")).steerWhenLiveRunId, first.id);
        const end = (run: typeof first, status: "completed" | "cancelled") =>
          Effect.flatMap(DateTime.now, (now) =>
            sink.write({
              events: [
                {
                  id: EventId.make(`${key}:${status}`),
                  type: "run.updated",
                  threadId,
                  runId: run.id,
                  occurredAt: now,
                  payload: { ...run, status, completedAt: now },
                },
              ],
            }),
          );
        const starts = (name: string) =>
          orchestrator.streamStoredEventsFrom({ threadId, afterSequence: 0 }).pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "run.updated" &&
                event.payload.userMessageId === `${key}:${name}` &&
                event.payload.status === "starting",
            ),
            Stream.take(1),
            Stream.runDrain,
          );
        yield* end(first, "completed");
        yield* starts("joins");
        const joins = yield* runOf("joins");
        assert.isNull(joins.startedAt);
        yield* end(joins, "cancelled");
        yield* starts("next");
      }),
  );

  it.effect("resolves delivery intent against the active run and starts after it completes", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const threadId = ThreadId.make("runtime-delivery-intent");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-delivery-intent-create"),
        threadId,
        projectId: ProjectId.make("runtime-delivery-intent-project"),
        title: "Delivery intent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-delivery-intent-first"),
        threadId,
        messageId: MessageId.make("runtime-delivery-intent-first"),
        text: "Start work.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const initial = yield* orchestrator.getThreadProjection(threadId);
      const run = initial.runs[0]!;
      const providerThread = initial.providerThreads[0]!;
      const now = yield* DateTime.now;
      const providerSession = {
        id: providerThread.providerSessionId!,
        driver,
        providerInstanceId: modelSelection.instanceId,
        status: "running" as const,
        cwd: process.cwd(),
        model: modelSelection.model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      const providerTurn = {
        id: ProviderTurnId.make("runtime-delivery-intent-turn"),
        providerThreadId: providerThread.id,
        nodeId: run.rootNodeId!,
        runAttemptId: run.activeAttemptId,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running" as const,
        startedAt: now,
        completedAt: null,
      };
      yield* eventSink.write({
        commandId: CommandId.make("runtime-delivery-intent-running"),
        events: [
          {
            id: EventId.make("runtime-delivery-intent-run-event"),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "running", startedAt: now },
          },
          {
            id: EventId.make("runtime-delivery-intent-session-event"),
            type: "provider-session.attached",
            threadId,
            occurredAt: now,
            payload: providerSession,
          },
          {
            id: EventId.make("runtime-delivery-intent-turn-event"),
            type: "provider-turn.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: providerTurn,
          },
        ],
      });
      const sessionSpy = vi
        .spyOn(sessions, "get")
        .mockReturnValue(
          Effect.succeed(
            Option.some({ providerSession } as ProviderAdapter.ProviderAdapterV2SessionRuntime),
          ),
        );
      yield* Effect.addFinalizer(() => Effect.sync(() => sessionSpy.mockRestore()));

      const steerCommandId = CommandId.make("runtime-delivery-intent-auto");
      const steerMessageId = MessageId.make("runtime-delivery-intent-auto");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: steerCommandId,
        threadId,
        messageId: steerMessageId,
        text: "Include this in the active work.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        deliveryIntent: "auto",
      });
      const steered = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(steered.runs, 1);
      assert.equal(
        steered.messages.find((message) => message.id === steerMessageId)?.runId,
        run.id,
      );
      const steerItem = steered.turnItems.find(
        (item) => item.type === "user_message" && item.messageId === steerMessageId,
      )!;
      assert.deepEqual(
        (yield* outbox.listByCommandId(steerCommandId)).map((effect) => effect.request),
        [
          {
            type: "provider-turn.steer",
            providerSessionId: providerSession.id,
            providerThreadId: providerThread.id,
            providerTurnId: providerTurn.id,
            messageId: steerMessageId,
            afterRunOrdinal: run.ordinal,
            modelSelection,
            // Behind what waited when it was sent, before the next message.
            queuePosition: directSteerSlot(run.ordinal, steerItem.ordinal),
          },
        ],
      );

      yield* eventSink.write({
        commandId: CommandId.make("runtime-delivery-intent-completed"),
        events: [
          {
            id: EventId.make("runtime-delivery-intent-run-completed"),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          },
          {
            id: EventId.make("runtime-delivery-intent-turn-completed"),
            type: "provider-turn.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...providerTurn, status: "completed", completedAt: now },
          },
        ],
      });
      const nextCommandId = CommandId.make("runtime-delivery-intent-next");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "mobile",
        commandId: nextCommandId,
        threadId,
        messageId: MessageId.make("runtime-delivery-intent-next"),
        text: "The previous run finished before this arrived.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        deliveryIntent: "auto",
      });
      const restarted = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        restarted.runs.map((candidate) => candidate.status),
        ["completed", "starting"],
      );
      assert.deepEqual(
        (yield* outbox.listByCommandId(nextCommandId)).map((effect) => effect.request.type),
        ["provider-turn.start"],
      );
    }),
  );

  it.effect.each([false, true])(
    "commits an async answer once (attachment only: %s)",
    (attachmentOnly) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const prefix = attachmentOnly ? "runtime-async-question-image" : "runtime-async-question";
        const threadId = ThreadId.make(`${prefix}`);
        const requestId = RuntimeRequestId.make(`${prefix}-request`);
        const nodeId = NodeId.make(`${prefix}-node`);
        const itemId = TurnItemId.make(`${prefix}-item`);
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`${prefix}-create`),
          createdBy: "user",
          creationSource: "web",
          threadId,
          projectId: ProjectId.make(`${prefix}-project`),
          title: "Async question",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        yield* eventSink.write({
          commandId: CommandId.make(`${prefix}-seed`),
          events: [
            {
              id: EventId.make(`${prefix}-node-event`),
              type: "node.updated",
              threadId,
              nodeId,
              occurredAt: now,
              payload: {
                id: nodeId,
                threadId,
                runId: null,
                parentNodeId: null,
                rootNodeId: nodeId,
                kind: "user_input_request",
                status: "waiting",
                countsForRun: false,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                runtimeRequestId: requestId,
                checkpointScopeId: null,
                startedAt: now,
                completedAt: null,
              },
            },
            {
              id: EventId.make(`${prefix}-request-event`),
              type: "runtime-request.updated",
              threadId,
              nodeId,
              occurredAt: now,
              payload: {
                id: requestId,
                nodeId,
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "user_input",
                status: "pending",
                responseCapability: { type: "message" },
                createdAt: now,
                resolvedAt: null,
              },
            },
            {
              id: EventId.make(`${prefix}-item-event`),
              type: "turn-item.updated",
              threadId,
              nodeId,
              occurredAt: now,
              payload: {
                id: itemId,
                type: "user_input_request",
                threadId,
                runId: null,
                nodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 0,
                status: "waiting",
                title: null,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
                requestId,
                responseMode: "message",
                questions: [
                  { id: "color", header: "Color", question: "Which color?", options: [] },
                ],
              },
            },
          ],
        });
        const invalid = yield* orchestrator
          .dispatch({
            type: "runtime-request.respond",
            commandId: CommandId.make(`${prefix}-blank`),
            threadId,
            requestId,
            answers: { color: " " },
          })
          .pipe(Effect.result);
        assert.equal(invalid._tag, "Failure");
        const unanswered = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(unanswered.runtimeRequests[0]?.status, "pending");
        assert.deepEqual(unanswered.messages, []);

        const screenshot = {
          type: "image" as const,
          id: `${prefix}-00000000-0000-4000-8000-000000000001`,
          name: "screen.png",
          mimeType: "image/png",
          sizeBytes: 3,
        };
        const command = {
          type: "runtime-request.respond" as const,
          commandId: CommandId.make(`${prefix}-answer`),
          threadId,
          requestId,
          answers: { color: attachmentOnly ? "" : "  Blue  " },
          ...(attachmentOnly ? { attachmentsByQuestionId: { color: [screenshot] } } : {}),
        };
        const accepted = yield* orchestrator.dispatch(command);
        const repeated = yield* orchestrator.dispatch(command);
        assert.equal(repeated.sequence, accepted.sequence);
        const answered = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(answered.runtimeRequests[0]?.status, "resolved");
        assert.deepEqual(answered.runtimeRequests[0]?.answers, command.answers);
        assert.equal(answered.nodes.find((node) => node.id === nodeId)?.status, "completed");
        assert.equal(answered.turnItems.find((item) => item.id === itemId)?.status, "completed");
        const answeredItem = answered.turnItems.find((item) => item.id === itemId);
        assert.equal(answeredItem?.type, "user_input_request");
        if (answeredItem?.type === "user_input_request") {
          assert.deepEqual(answeredItem.questionAnswer, {
            requestId,
            answers: command.answers,
            attachmentsByQuestionId: command.attachmentsByQuestionId ?? {},
            questionTextById: { color: "Which color?" },
          });
        }
        assert.equal(answered.messages.length, 1);
        assert.equal(
          answered.messages[0]?.text,
          attachmentOnly ? "Which color?" : "Which color?\nBlue",
        );
        assert.deepEqual(answered.messages[0]?.attachments, attachmentOnly ? [screenshot] : []);
        assert.equal(answered.messages[0]?.role, "user");
        assert.equal(answered.runs.length, 1);

        const duplicate = yield* orchestrator
          .dispatch({
            ...command,
            commandId: CommandId.make(`${prefix}-duplicate`),
          })
          .pipe(Effect.result);
        assert.equal(duplicate._tag, "Failure");
        assert.equal((yield* orchestrator.getThreadProjection(threadId)).messages.length, 1);
      }),
  );

  it.effect("dismisses message-capable questions directly and while settling", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;

      const seedQuestion = Effect.fn("runtimeLayerTest.seedQuestion")(function* (name: string) {
        const threadId = ThreadId.make(`${name}-thread`);
        const requestId = RuntimeRequestId.make(`${name}-request`);
        const nodeId = NodeId.make(`${name}-node`);
        const itemId = TurnItemId.make(`${name}-item`);
        const now = yield* DateTime.now;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`${name}-create`),
          createdBy: "user",
          creationSource: "web",
          threadId,
          projectId: ProjectId.make(`${name}-project`),
          title: "Dismissible question",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        yield* eventSink.write({
          commandId: CommandId.make(`${name}-seed`),
          events: [
            {
              id: EventId.make(`${name}-node-event`),
              type: "node.updated",
              threadId,
              nodeId,
              occurredAt: now,
              payload: {
                id: nodeId,
                threadId,
                runId: null,
                parentNodeId: null,
                rootNodeId: nodeId,
                kind: "user_input_request",
                status: "waiting",
                countsForRun: false,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                runtimeRequestId: requestId,
                checkpointScopeId: null,
                startedAt: now,
                completedAt: null,
              },
            },
            {
              id: EventId.make(`${name}-request-event`),
              type: "runtime-request.updated",
              threadId,
              nodeId,
              occurredAt: now,
              payload: {
                id: requestId,
                nodeId,
                providerTurnId: null,
                nativeRequestRef: null,
                kind: "user_input",
                status: "pending",
                responseCapability: { type: "message" },
                createdAt: now,
                resolvedAt: null,
              },
            },
            {
              id: EventId.make(`${name}-item-event`),
              type: "turn-item.updated",
              threadId,
              nodeId,
              occurredAt: now,
              payload: {
                id: itemId,
                type: "user_input_request",
                threadId,
                runId: null,
                nodeId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 0,
                status: "waiting",
                title: null,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
                requestId,
                responseMode: "message",
                questions: [{ id: "choice", header: "Choice", question: "Continue?", options: [] }],
              },
            },
          ],
        });
        return { threadId, requestId, nodeId, itemId };
      });

      const dismissed = yield* seedQuestion("runtime-dismiss-question");
      yield* orchestrator.dispatch({
        type: "thread.user-input.dismiss",
        commandId: CommandId.make("runtime-dismiss-question-command"),
        threadId: dismissed.threadId,
        requestId: dismissed.requestId,
      });
      const dismissedProjection = yield* orchestrator.getThreadProjection(dismissed.threadId);
      assert.equal(dismissedProjection.runtimeRequests[0]?.status, "resolved");
      assert.equal(dismissedProjection.runtimeRequests[0]?.decision, "cancel");
      assert.equal(
        dismissedProjection.nodes.find((node) => node.id === dismissed.nodeId)?.status,
        "cancelled",
      );
      assert.equal(
        dismissedProjection.turnItems.find((item) => item.id === dismissed.itemId)?.status,
        "cancelled",
      );
      assert.lengthOf(dismissedProjection.messages, 0);

      const settled = yield* seedQuestion("runtime-settle-question");
      const snapshotAt = (yield* orchestrator.getThreadProjection(settled.threadId)).thread
        .updatedAt;
      const automatic = yield* orchestrator
        .dispatch({
          type: "thread.auto-settle",
          commandId: CommandId.make("runtime-settle-question-automatic"),
          threadId: settled.threadId,
          snapshotAt,
        })
        .pipe(Effect.result);
      assert.equal(automatic._tag, "Failure");
      assert.equal(
        (yield* orchestrator.getThreadProjection(settled.threadId)).runtimeRequests[0]?.status,
        "pending",
      );
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("runtime-settle-question-command"),
        threadId: settled.threadId,
      });
      const settledProjection = yield* orchestrator.getThreadProjection(settled.threadId);
      assert.equal(settledProjection.thread.settledOverride, "settled");
      assert.equal(settledProjection.runtimeRequests[0]?.status, "resolved");
      assert.equal(settledProjection.runtimeRequests[0]?.decision, "cancel");
      assert.equal(
        settledProjection.nodes.find((node) => node.id === settled.nodeId)?.status,
        "cancelled",
      );
      assert.equal(
        settledProjection.turnItems.find((item) => item.id === settled.itemId)?.status,
        "cancelled",
      );
    }),
  );

  it.effect("merges an explicit provider-finished run while checkpoint capture is pending", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("runtime-layer-waiting-merge-project");
      const targetThreadId = ThreadId.make("runtime-layer-waiting-merge-target");
      const sourceThreadId = ThreadId.make("runtime-layer-waiting-merge-source");
      const baseRunId = RunId.make("runtime-layer-waiting-merge-base-run");
      const sourceRunId = RunId.make("runtime-layer-waiting-merge-source-run");
      const sourceProviderThreadId = ProviderThreadId.make(
        "runtime-layer-waiting-merge-provider-thread",
      );
      const forkTransferId = ContextTransferId.make("runtime-layer-waiting-merge-fork-transfer");

      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-waiting-merge-create-target"),
        threadId: targetThreadId,
        projectId,
        title: "Waiting merge target",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const target = yield* orchestrator.getThreadProjection(targetThreadId);

      yield* eventSink.write({
        commandId: CommandId.make("runtime-layer-waiting-merge-seed"),
        events: [
          {
            id: EventId.make("runtime-layer-waiting-merge-source-thread-event"),
            type: "thread.created",
            threadId: sourceThreadId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              ...target.thread,
              id: sourceThreadId,
              title: "Waiting merge source",
              activeProviderThreadId: null,
              lineage: {
                parentThreadId: targetThreadId,
                relationshipToParent: "fork",
                rootThreadId: targetThreadId,
              },
              forkedFrom: {
                type: "run",
                threadId: targetThreadId,
                runId: baseRunId,
              },
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make("runtime-layer-waiting-merge-fork-transfer-event"),
            type: "context-transfer.created",
            threadId: sourceThreadId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              id: forkTransferId,
              type: "fork",
              sourceThreadId: targetThreadId,
              targetThreadId: sourceThreadId,
              sourcePoint: { threadId: targetThreadId, runId: baseRunId },
              basePoint: null,
              sourceProviderInstanceId: modelSelection.instanceId,
              targetProviderInstanceId: modelSelection.instanceId,
              targetRunId: null,
              status: "consumed",
              resolution: null,
              createdBy: "user",
              error: null,
              createdAt: now,
              updatedAt: now,
              consumedAt: now,
            },
          },
          {
            id: EventId.make("runtime-layer-waiting-merge-provider-thread-event"),
            type: "provider-thread.updated",
            threadId: sourceThreadId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              id: sourceProviderThreadId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              providerSessionId: null,
              appThreadId: sourceThreadId,
              ownerNodeId: null,
              nativeThreadRef: {
                driver,
                nativeId: "native-waiting-merge-source",
                strength: "strong",
              },
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: 1,
              lastRunOrdinal: 1,
              handoffIds: [],
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make("runtime-layer-waiting-merge-source-run-event"),
            type: "run.created",
            threadId: sourceThreadId,
            runId: sourceRunId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              id: sourceRunId,
              threadId: sourceThreadId,
              ordinal: 1,
              providerInstanceId: modelSelection.instanceId,
              modelSelection,
              providerThreadId: sourceProviderThreadId,
              userMessageId: MessageId.make("runtime-layer-waiting-merge-message"),
              rootNodeId: null,
              activeAttemptId: null,
              status: "waiting",
              queuePosition: null,
              requestedAt: now,
              startedAt: now,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ],
      });

      yield* orchestrator.dispatch({
        type: "thread.merge_back",
        createdBy: "user",
        creationSource: "mobile",
        commandId: CommandId.make("runtime-layer-waiting-merge"),
        sourceThreadId,
        targetThreadId,
        sourcePoint: { type: "run", runId: sourceRunId },
        createdAt: now,
      });

      const mergedTarget = yield* orchestrator.getThreadProjection(targetThreadId);
      const transfer = mergedTarget.contextTransfers.find(
        (candidate) => candidate.type === "merge_back",
      );
      assert.isDefined(transfer);
      assert.equal(transfer.status, "pending");
      assert.equal(transfer.sourceThreadId, sourceThreadId);
      assert.equal(transfer.targetThreadId, targetThreadId);
      assert.equal(transfer.sourcePoint.runId, sourceRunId);
      assert.isUndefined(transfer.sourcePoint.checkpointId);
      assert.equal(transfer.sourcePoint.providerThreadRef?.nativeId, "native-waiting-merge-source");
      assert.equal(transfer.basePoint?.runId, baseRunId);
      assert.isNull(transfer.error);
    }),
  );
});

it.layer(layerLegacyImportTest)("OrchestrationV2 legacy import", (it) => {
  it.effect("hydrates imported transcripts before commands and propagates hydration failures", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const metadataThreadId = ThreadId.make("runtime-layer-legacy-metadata-thread");
      const failureThreadId = ThreadId.make("runtime-layer-legacy-failure-thread");
      const projectId = ProjectId.make("runtime-layer-legacy-project");

      yield* sql`
        INSERT INTO projection_projects (
          project_id,
          title,
          workspace_root,
          default_model_selection_json,
          scripts_json,
          created_at,
          updated_at,
          deleted_at
        ) VALUES (
          ${projectId},
          'Legacy project',
          '/tmp/runtime-layer-legacy-project',
          '{"instanceId":"codex","model":"gpt-5.4"}',
          '[]',
          '2026-01-01T00:00:00.000Z',
          '2026-01-04T00:00:00.000Z',
          NULL
        )
      `;
      yield* sql`
        INSERT INTO projection_threads (
          thread_id,
          project_id,
          title,
          model_selection_json,
          runtime_mode,
          interaction_mode,
          branch,
          worktree_path,
          latest_turn_id,
          created_at,
          updated_at,
          archived_at,
          settled_override,
          settled_at,
          deleted_at
        ) VALUES
          (
            ${metadataThreadId},
            ${projectId},
            'Legacy metadata title',
            '{"instanceId":"codex","model":"gpt-5.4"}',
            'full-access',
            'default',
            'main',
            '/tmp/runtime-layer-legacy-project',
            NULL,
            '2026-01-01T00:00:00.000Z',
            '2026-01-04T00:00:00.000Z',
            NULL,
            NULL,
            NULL,
            NULL
          ),
          (
            ${failureThreadId},
            ${projectId},
            'Legacy failure title',
            '{"instanceId":"codex","model":"gpt-5.4"}',
            'full-access',
            'default',
            'main',
            '/tmp/runtime-layer-legacy-project',
            NULL,
            '2026-01-01T00:00:00.000Z',
            '2026-01-04T00:00:00.000Z',
            NULL,
            NULL,
            NULL,
            NULL
          )
      `;
      yield* sql`
        INSERT INTO projection_thread_messages (
          message_id,
          thread_id,
          turn_id,
          role,
          text,
          attachments_json,
          is_streaming,
          created_at,
          updated_at
        ) VALUES
          (
            'message:runtime-layer-legacy:1',
            ${metadataThreadId},
            NULL,
            'user',
            'First imported question',
            '[]',
            0,
            '2026-01-01T01:00:00.000Z',
            '2026-01-01T01:00:00.000Z'
          ),
          (
            'message:runtime-layer-legacy:2',
            ${metadataThreadId},
            NULL,
            'assistant',
            'First imported answer',
            '[]',
            0,
            '2026-01-02T01:00:00.000Z',
            '2026-01-02T01:00:00.000Z'
          ),
          (
            'message:runtime-layer-legacy:3',
            ${metadataThreadId},
            NULL,
            'user',
            'Latest imported question',
            '[]',
            0,
            '2026-01-03T01:00:00.000Z',
            '2026-01-03T01:00:00.000Z'
          ),
          (
            'message:runtime-layer-legacy:failure',
            ${failureThreadId},
            NULL,
            'user',
            'Imported context must load before archive',
            '[]',
            0,
            '2026-01-03T01:00:00.000Z',
            '2026-01-03T01:00:00.000Z'
          )
      `;

      yield* importer.reconcileShells;
      assert.isTrue((yield* maintenance.verify).valid);

      yield* threadManagement.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("runtime-layer-legacy-metadata-update"),
        threadId: metadataThreadId,
        title: "Updated after import",
      });
      const updatedProjection = yield* threadManagement.getThreadProjection(metadataThreadId);
      assert.equal(updatedProjection.thread.title, "Updated after import");
      assert.deepEqual(
        updatedProjection.messages.map((message) => message.text),
        ["First imported question", "First imported answer", "Latest imported question"],
      );

      yield* sql`
        ALTER TABLE projection_thread_messages
        RENAME TO projection_thread_messages_unavailable
      `;
      const { projectionFailure, hydrationFailure } = yield* Effect.all({
        projectionFailure: threadManagement.getThreadProjection(failureThreadId).pipe(Effect.flip),
        hydrationFailure: threadManagement
          .dispatch({
            type: "thread.archive",
            commandId: CommandId.make("runtime-layer-legacy-failed-archive"),
            threadId: failureThreadId,
          })
          .pipe(Effect.flip),
      }).pipe(
        Effect.ensuring(
          sql`
            ALTER TABLE projection_thread_messages_unavailable
            RENAME TO projection_thread_messages
          `.pipe(Effect.orDie),
        ),
      );
      assert.instanceOf(projectionFailure, Orchestrator.OrchestratorProjectionError);
      assert.instanceOf(projectionFailure.cause, LegacyV1ThreadImporter.LegacyV1ThreadImportError);
      assert.instanceOf(hydrationFailure, Orchestrator.OrchestratorDispatchError);
      assert.instanceOf(hydrationFailure.cause, LegacyV1ThreadImporter.LegacyV1ThreadImportError);

      const projectionAfterFailure = yield* orchestrator.getThreadProjection(failureThreadId);
      assert.isNull(projectionAfterFailure.thread.archivedAt);

      yield* threadManagement.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("runtime-layer-legacy-retried-archive"),
        threadId: failureThreadId,
      });
      const projectionAfterRetry = yield* threadManagement.getThreadProjection(failureThreadId);
      assert.isNotNull(projectionAfterRetry.thread.archivedAt);
    }),
  );
});

it.layer(layerTest)("OrchestrationV2LayerLive lifecycle", (it) => {
  it.effect("stores pinned messages and reads them back from the database", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-layer-pins-thread");
      const projectId = ProjectId.make("runtime-layer-pins-project");
      yield* seedProject({
        projectId,
        title: "Pins project",
        workspaceRoot: "/workspace/pins",
        defaultModelSelection: null,
        createdAt: "2026-11-24T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-pins-create"),
        threadId,
        projectId,
        title: "Pins thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const messageId = MessageId.make("runtime-layer-pins-message");
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("runtime-layer-pins-pin"),
        threadId,
        messagePin: { messageId, pinned: true, preview: "The plan" },
      });
      // Read through the stored JSON: the shell list decodes every thread row.
      const shell = (yield* orchestrator.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      );
      assert.deepEqual(
        shell?.pinnedMessages?.map((pin) => [pin.messageId, pin.preview]),
        [[messageId, "The plan"]],
      );
      assert.isTrue(DateTime.isDateTime(shell?.pinnedMessages?.[0]?.pinnedAt));
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("runtime-layer-pins-unpin"),
        threadId,
        messagePin: { messageId, pinned: false },
      });
      const unpinned = (yield* orchestrator.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      );
      assert.isUndefined(unpinned?.pinnedMessages);
    }),
  );

  it.effect("keeps a chat muted through archiving until it is unmuted", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-layer-mute-thread");
      const projectId = ProjectId.make("runtime-layer-mute-project");
      yield* seedProject({
        projectId,
        title: "Mute project",
        workspaceRoot: "/workspace/mute",
        defaultModelSelection: null,
        createdAt: "2026-12-24T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-mute-create"),
        threadId,
        projectId,
        title: "Mute thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      // Read through the stored JSON, as after a restart.
      const listed = Effect.map(orchestrator.getShellSnapshot(), (snapshot) =>
        [...snapshot.threads, ...snapshot.archivedThreads].find(({ id }) => id === threadId),
      );
      const setMuted = (notificationsMuted: boolean) =>
        orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`runtime-layer-mute-${notificationsMuted}`),
          threadId,
          notificationsMuted,
        });
      const before = yield* listed;
      assert.isUndefined(before?.notificationsMuted);
      yield* setMuted(true);
      const muted = yield* listed;
      assert.isTrue(muted?.notificationsMuted);
      assert.isTrue((yield* orchestrator.getThreadShell(threadId))?.notificationsMuted);
      // Muting is no activity: the chat neither moves in the list nor turns unread.
      assert.deepEqual(muted, { ...before!, notificationsMuted: true });

      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("runtime-layer-mute-archive"),
        threadId,
      });
      const archived = yield* listed;
      assert.isNotNull(archived?.archivedAt);
      assert.isTrue(archived?.notificationsMuted);
      yield* orchestrator.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("runtime-layer-mute-unarchive"),
        threadId,
      });
      assert.isTrue((yield* listed)?.notificationsMuted);

      yield* setMuted(false);
      assert.isUndefined((yield* listed)?.notificationsMuted);
      assert.isUndefined((yield* orchestrator.getThreadShell(threadId))?.notificationsMuted);
    }),
  );

  it.effect("applies lifecycle commands idempotently and emits archive/removal shell deltas", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-layer-lifecycle-thread");
      const projectId = ProjectId.make("runtime-layer-lifecycle-project");
      const project = {
        projectId,
        title: "Lifecycle project",
        workspaceRoot: "/workspace/project",
        defaultModelSelection: null,
        createdAt: "2026-09-07T00:00:00.000Z",
      } as const;
      yield* seedProject(project);
      const create = {
        type: "thread.create" as const,
        createdBy: "user" as const,
        creationSource: "web" as const,
        commandId: CommandId.make("runtime-layer-lifecycle-create"),
        threadId,
        projectId,
        title: "Lifecycle thread",
        modelSelection,
        runtimeMode: "full-access" as const,
        interactionMode: "default" as const,
        branch: null,
        worktreePath: null,
      };

      const firstCreate = yield* orchestrator.dispatch(create);
      const retriedCreate = yield* orchestrator.dispatch(create);
      assert.equal(retriedCreate.sequence, firstCreate.sequence);
      assert.lengthOf(retriedCreate.storedEvents, 1);

      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("runtime-layer-lifecycle-metadata"),
        threadId,
        title: "Renamed lifecycle thread",
        branch: "feature/v2",
        worktreePath: "/tmp/t3-v2-worktree",
      });
      const staleWorkspaceUpdate = yield* orchestrator
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("runtime-layer-lifecycle-stale-workspace"),
          threadId,
          branch: "feature/stale",
          worktreePath: "/tmp/stale-worktree",
          expectedWorktreePath: null,
        })
        .pipe(Effect.flip);
      assert.instanceOf(staleWorkspaceUpdate, Orchestrator.OrchestratorDispatchError);
      const projectionAfterStaleWorkspaceUpdate = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(projectionAfterStaleWorkspaceUpdate.thread.branch, "feature/v2");
      assert.equal(projectionAfterStaleWorkspaceUpdate.thread.worktreePath, "/tmp/t3-v2-worktree");
      const pullRequestSnapshot = yield* orchestrator.getShellSnapshot();
      const pullRequest = {
        projectId,
        repository: "owner/repository",
        number: 24,
        url: "https://github.com/owner/repository/pull/24",
      };
      yield* moveProject(projectId, "/workspace/moved", "2026-09-07T00:01:00.000Z");
      const staleProjectWorkspace = yield* orchestrator
        .dispatch({
          type: "thread.pull-request.sync",
          commandId: CommandId.make("runtime-layer-lifecycle-pr-sync-stale-project-workspace"),
          threadId,
          projectId,
          snapshotSequence: pullRequestSnapshot.snapshotSequence,
          expected: {
            workspaceRoot: "/workspace/project",
            branch: "feature/v2",
            worktreePath: "/tmp/t3-v2-worktree",
            linkedPullRequest: null,
            branchPullRequest: null,
          },
          branchPullRequest: pullRequest,
        })
        .pipe(Effect.flip);
      assert.instanceOf(staleProjectWorkspace, Orchestrator.OrchestratorDispatchError);
      yield* moveProject(projectId, project.workspaceRoot, "2026-09-07T00:02:00.000Z");
      // Something else happening in the chat during the lookup must not lose what it found.
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("runtime-layer-lifecycle-rename-during-pr-sync"),
        threadId,
        title: "Renamed lifecycle thread",
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.sync",
        commandId: CommandId.make("runtime-layer-lifecycle-pr-sync"),
        threadId,
        projectId,
        snapshotSequence: pullRequestSnapshot.snapshotSequence,
        expected: {
          workspaceRoot: "/workspace/project",
          branch: "feature/v2",
          worktreePath: "/tmp/t3-v2-worktree",
          linkedPullRequest: null,
          branchPullRequest: null,
        },
        branchPullRequest: pullRequest,
      });
      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(threadId)).thread.branchPullRequest,
        pullRequest,
      );
      const stalePullRequestSync = yield* orchestrator
        .dispatch({
          type: "thread.pull-request.sync",
          commandId: CommandId.make("runtime-layer-lifecycle-pr-sync-stale"),
          threadId,
          projectId,
          snapshotSequence: pullRequestSnapshot.snapshotSequence,
          expected: {
            workspaceRoot: "/workspace/project",
            branch: "feature/v2",
            worktreePath: "/tmp/t3-v2-worktree",
            linkedPullRequest: null,
            branchPullRequest: null,
          },
          branchPullRequest: null,
        })
        .pipe(Effect.flip);
      assert.instanceOf(stalePullRequestSync, Orchestrator.OrchestratorDispatchError);
      const staleReplacement = yield* orchestrator
        .dispatch({
          type: "thread.pull-request.sync",
          commandId: CommandId.make("runtime-layer-lifecycle-pr-sync-stale-replacement"),
          threadId,
          projectId,
          snapshotSequence: pullRequestSnapshot.snapshotSequence,
          expected: {
            workspaceRoot: "/workspace/project",
            branch: "feature/v2",
            worktreePath: "/tmp/t3-v2-worktree",
            linkedPullRequest: null,
            branchPullRequest: pullRequest,
          },
          branchPullRequest: pullRequest,
          linkedPullRequest: pullRequest,
        })
        .pipe(Effect.flip);
      assert.instanceOf(staleReplacement, Orchestrator.OrchestratorDispatchError);
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("runtime-layer-lifecycle-runtime"),
        threadId,
        runtimeMode: "approval-required",
      });
      yield* orchestrator.dispatch({
        type: "thread.interaction-mode.set",
        commandId: CommandId.make("runtime-layer-lifecycle-interaction"),
        threadId,
        interactionMode: "plan",
      });
      yield* orchestrator.dispatch({
        type: "thread.model-selection.set",
        commandId: CommandId.make("runtime-layer-lifecycle-model"),
        threadId,
        modelSelection: { ...modelSelection, model: "gpt-5.5" },
      });
      yield* orchestrator.dispatch({
        type: "thread.active.reorder",
        commandId: CommandId.make("runtime-layer-lifecycle-active-order"),
        threadId,
        orderKey: "a0",
      });
      assert.equal((yield* orchestrator.getThreadProjection(threadId)).thread.activeOrderKey, "a0");

      // Undo restores the original automatic ordering through the same command.
      yield* orchestrator.dispatch({
        type: "thread.active.reorder",
        commandId: CommandId.make("runtime-layer-active-order-undo"),
        threadId,
        orderKey: null,
      });
      assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.activeOrderKey);

      yield* orchestrator.dispatch({
        type: "thread.pin",
        commandId: CommandId.make("runtime-layer-pin-for-order-undo"),
        threadId,
        orderKey: "m",
      });
      yield* orchestrator.dispatch({
        type: "thread.pin.reorder",
        commandId: CommandId.make("runtime-layer-pin-order-undo"),
        threadId,
        orderKey: null,
      });
      assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.pinOrderKey);
      yield* orchestrator.dispatch({
        type: "thread.unpin",
        commandId: CommandId.make("runtime-layer-unpin-after-order-undo"),
        threadId,
      });

      // Automatic settlement (#8600): a stale snapshot loses to any change
      // made after it, and a fresh one settles like a user settle would.
      const preAutoProjection = yield* orchestrator.getThreadProjection(threadId);
      const staleAutoSettle = yield* orchestrator
        .dispatch({
          type: "thread.auto-settle",
          commandId: CommandId.make("runtime-layer-lifecycle-auto-settle-stale"),
          threadId,
          snapshotAt: DateTime.makeUnsafe(
            DateTime.toEpochMillis(preAutoProjection.thread.updatedAt) - 1,
          ),
        })
        .pipe(Effect.flip);
      assert.instanceOf(staleAutoSettle, Orchestrator.OrchestratorDispatchError);
      yield* orchestrator.dispatch({
        type: "thread.auto-settle",
        commandId: CommandId.make("runtime-layer-lifecycle-auto-settle"),
        threadId,
        snapshotAt: preAutoProjection.thread.updatedAt,
      });
      const autoSettledProjection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(autoSettledProjection.thread.settledOverride, "settled");
      assert.isNull(autoSettledProjection.thread.activeOrderKey);
      yield* orchestrator.dispatch({
        type: "thread.unsettle",
        commandId: CommandId.make("runtime-layer-lifecycle-auto-unsettle"),
        threadId,
        reason: "user",
      });
      // An explicit un-settle outranks the sweep even with a fresh snapshot.
      const postUnsettleProjection = yield* orchestrator.getThreadProjection(threadId);
      const overriddenAutoSettle = yield* orchestrator
        .dispatch({
          type: "thread.auto-settle",
          commandId: CommandId.make("runtime-layer-lifecycle-auto-settle-overridden"),
          threadId,
          snapshotAt: postUnsettleProjection.thread.updatedAt,
        })
        .pipe(Effect.flip);
      assert.instanceOf(overriddenAutoSettle, Orchestrator.OrchestratorDispatchError);

      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("runtime-layer-lifecycle-settle"),
        threadId,
      });
      const settledProjection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(settledProjection.thread.settledOverride, "settled");
      assert.isNotNull(settledProjection.thread.settledAt);

      yield* orchestrator.dispatch({
        type: "thread.unsettle",
        commandId: CommandId.make("runtime-layer-lifecycle-unsettle"),
        threadId,
        reason: "user",
      });
      const activeProjection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(activeProjection.thread.settledOverride, "active");
      assert.isNull(activeProjection.thread.settledAt);
      assert.isNotNull(activeProjection.thread.unsettledAt);
      const activeShell = (yield* orchestrator.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      );
      assert.deepEqual(activeShell?.unsettledAt, activeProjection.thread.unsettledAt);

      // Undo of a settle names the time from before it, so the chat is not back "now".
      for (const [index, unsettledAt] of [
        activeProjection.thread.unsettledAt ?? null,
        null,
      ].entries()) {
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make(`runtime-layer-lifecycle-settle-undone-${index}`),
          threadId,
        });
        yield* orchestrator.dispatch({
          type: "thread.unsettle",
          commandId: CommandId.make(`runtime-layer-lifecycle-undo-settle-${index}`),
          threadId,
          reason: "user",
          unsettledAt,
        });
        const undone = (yield* orchestrator.getThreadProjection(threadId)).thread;
        assert.equal(undone.settledOverride, "active");
        assert.deepEqual(undone.unsettledAt, unsettledAt);
      }

      const archive = yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("runtime-layer-lifecycle-archive"),
        threadId,
      });
      const archivedShell = yield* orchestrator.getShellSnapshot();
      assert.notInclude(
        archivedShell.threads.map((thread) => thread.id),
        threadId,
      );
      assert.include(
        archivedShell.archivedThreads.map((thread) => thread.id),
        threadId,
      );
      const activeOnlyShell = yield* orchestrator.getShellSnapshot({ location: "active" });
      assert.notInclude(
        activeOnlyShell.threads.map((thread) => thread.id),
        threadId,
      );
      assert.lengthOf(activeOnlyShell.archivedThreads, 0);
      const archiveOnlyShell = yield* orchestrator.getShellSnapshot({ location: "archive" });
      assert.lengthOf(archiveOnlyShell.threads, 0);
      assert.include(
        archiveOnlyShell.archivedThreads.map((thread) => thread.id),
        threadId,
      );
      assert.deepEqual(
        shellStreamItemFromThreadShell({
          stored: archive.storedEvents[0]!,
          shell: yield* orchestrator.getThreadShell(threadId),
        }),
        {
          kind: "thread.removed",
          sequence: archive.sequence,
          location: "active",
          threadId,
        },
      );

      const remove = yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("runtime-layer-lifecycle-delete"),
        threadId,
      });
      const deletedShell = yield* orchestrator.getShellSnapshot();
      assert.notInclude(
        deletedShell.threads.map((thread) => thread.id),
        threadId,
      );
      assert.notInclude(
        deletedShell.archivedThreads.map((thread) => thread.id),
        threadId,
      );
      assert.deepEqual(
        shellStreamItemFromThreadShell({
          stored: remove.storedEvents[0]!,
          shell: yield* orchestrator.getThreadShell(threadId),
        }),
        {
          kind: "thread.removed",
          sequence: remove.sequence,
          location: "active",
          threadId,
          deleted: true,
        },
      );

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(projection.thread.title, "Renamed lifecycle thread");
      assert.equal(projection.thread.branch, "feature/v2");
      assert.equal(projection.thread.worktreePath, "/tmp/t3-v2-worktree");
      assert.equal(projection.thread.runtimeMode, "approval-required");
      assert.equal(projection.thread.interactionMode, "plan");
      assert.equal(projection.thread.modelSelection.model, "gpt-5.5");
      assert.isNotNull(projection.thread.archivedAt);
      assert.isNotNull(projection.thread.deletedAt);
    }),
  );

  it.effect("persists linked pull requests through projection rebuilds and unlinking", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const threadId = ThreadId.make("runtime-layer-linked-pull-request-thread");
      const linkedPullRequest = {
        projectId: ProjectId.make("runtime-layer-linked-pull-request-project"),
        repository: "pingdotgg/t3code",
        number: 8160,
        url: "https://github.com/pingdotgg/t3code/pull/8160",
      } as const;

      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-linked-pull-request-create"),
        threadId,
        projectId: linkedPullRequest.projectId,
        title: "Linked pull request thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("runtime-layer-linked-pull-request-link"),
        threadId,
        linkedPullRequest,
      });

      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(threadId)).thread.linkedPullRequest,
        linkedPullRequest,
      );
      const linkedShell = yield* orchestrator.getThreadShell(threadId);
      assert.isNotNull(linkedShell);
      assert.deepEqual(linkedShell.linkedPullRequest, linkedPullRequest);

      const rebuilt = yield* maintenance.rebuild;
      assert.isTrue(rebuilt.valid);
      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(threadId)).thread.linkedPullRequest,
        linkedPullRequest,
      );

      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("runtime-layer-linked-pull-request-unlink"),
        threadId,
        linkedPullRequest: null,
      });
      assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.linkedPullRequest);
      const unlinkedShell = yield* orchestrator.getThreadShell(threadId);
      assert.isNotNull(unlinkedShell);
      assert.isNull(unlinkedShell.linkedPullRequest);
    }),
  );

  it.effect("keeps the branch pull request when linking another pull request", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const threadId = ThreadId.make("branch-pr-link");
      const projectId = ProjectId.make("branch-pr-project");
      yield* seedProject({
        projectId,
        title: "PR links",
        workspaceRoot: "/workspace/pr-links",
        defaultModelSelection: null,
        createdAt: "2026-09-17T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("branch-pr-create"),
        threadId,
        projectId,
        title: "PR links",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "feature/pr-links",
        worktreePath: null,
      });
      const snapshot = yield* orchestrator.getShellSnapshot();
      yield* orchestrator.dispatch({
        type: "thread.pull-request.sync",
        commandId: CommandId.make("branch-pr-discover"),
        threadId,
        projectId,
        snapshotSequence: snapshot.snapshotSequence,
        expected: {
          workspaceRoot: "/workspace/pr-links",
          branch: "feature/pr-links",
          worktreePath: null,
          linkedPullRequest: null,
          branchPullRequest: null,
        },
        branchPullRequest: {
          projectId,
          repository: "pingdotgg/t3code",
          number: 1,
          url: "https://github.com/pingdotgg/t3code/pull/1",
        },
      });
      for (const [index, number] of [2, 2, 1, 3].entries()) {
        yield* orchestrator.dispatch({
          type: "thread.pull-request.link",
          commandId: CommandId.make(`branch-pr-link-${index}`),
          threadId,
          host: "GitHub.com",
          repository: "Pingdotgg/T3code",
          number,
          url: `https://github.com/pingdotgg/t3code/pull/${number}`,
          source: "manual",
        });
        assert.deepEqual(
          (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.map((link) => link.number),
          number === 3 ? [1, 2, 3] : [1, 2],
        );
      }
      yield* orchestrator.dispatch({
        type: "thread.pull-request.unlink",
        commandId: CommandId.make("branch-pr-unlink"),
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 1,
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.link",
        commandId: CommandId.make("branch-pr-link-after-unlink"),
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 4,
        url: "https://github.com/pingdotgg/t3code/pull/4",
        source: "manual",
      });
      assert.isTrue((yield* maintenance.rebuild).valid);
      assert.deepEqual(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.map((link) => link.number),
        [2, 3, 4],
      );
    }),
  );

  it.effect("retains multiple pull requests and dismissed stack members through rebuilds", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const threadId = ThreadId.make("runtime-multiple-pull-requests");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("multi-pr-create"),
        threadId,
        projectId: ProjectId.make("multi-pr-project"),
        title: "Stack",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const key = { host: "GitHub.com", repository: "Pingdotgg/T3code" };
      for (const number of [1, 2]) {
        yield* orchestrator.dispatch({
          type: "thread.pull-request.link",
          commandId: CommandId.make(`multi-pr-link-${number}`),
          threadId,
          ...key,
          number,
          url: `https://github.com/pingdotgg/t3code/pull/${number}`,
          source: number === 1 ? "manual" : "stack",
        });
      }
      const linked = yield* orchestrator.getThreadShell(threadId);
      assert.deepEqual(
        linked?.pullRequests?.map(({ host, repository, number }) => ({ host, repository, number })),
        [1, 2].map((number) => ({ host: "github.com", repository: "pingdotgg/t3code", number })),
      );
      yield* orchestrator.dispatch({
        type: "thread.pull-request.unlink",
        commandId: CommandId.make("multi-pr-dismiss"),
        threadId,
        ...key,
        number: 2,
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.unlink",
        commandId: CommandId.make("multi-pr-unlink"),
        threadId,
        ...key,
        number: 1,
      });
      assert.deepEqual(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.map(({ number, source }) => ({
          number,
          source,
        })),
        [{ number: 2, source: "stack-dismissed" }],
      );
      yield* orchestrator.dispatch({
        type: "thread.pull-request.link",
        commandId: CommandId.make("multi-pr-rediscover"),
        threadId,
        ...key,
        number: 2,
        url: "https://github.com/pingdotgg/t3code/pull/2",
        source: "stack",
      });
      assert.equal(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.source,
        "stack-dismissed",
      );
      assert.isTrue((yield* maintenance.rebuild).valid);
      assert.equal(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.source,
        "stack-dismissed",
      );
      yield* orchestrator.dispatch({
        type: "thread.pull-request.link",
        commandId: CommandId.make("multi-pr-restore"),
        threadId,
        ...key,
        number: 2,
        url: "https://github.com/pingdotgg/t3code/pull/2",
        source: "manual",
      });
      assert.equal(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.source,
        "manual",
      );
    }),
  );

  it.effect("starts, records, and stops a pull request watch", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const threadId = ThreadId.make("runtime-pull-request-watch");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-create"),
        threadId,
        projectId: ProjectId.make("pr-watch-project"),
        title: "Watch",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const key = { host: "github.com", repository: "pingdotgg/t3code", number: 7 };
      const url = "https://github.com/pingdotgg/t3code/pull/7";
      const watchOf = Effect.map(
        orchestrator.getThreadShell(threadId),
        (thread) => thread?.pullRequests?.[0]?.watch,
      );

      // Watching an unlinked pull request links it in the same command.
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-start"),
        threadId,
        ...key,
        watching: true,
        link: { url, source: "agent" },
      });
      assert.equal(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.source,
        "agent",
      );
      const started = yield* watchOf;
      assert.isDefined(started);
      if (started === undefined) return;

      // A legacy client re-linking the same pull request keeps its watch.
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("pr-watch-legacy-relink"),
        threadId,
        linkedPullRequest: { projectId: ProjectId.make("pr-watch-project"), ...key, url },
      });
      assert.deepEqual(yield* watchOf, started);

      const recorded = { ...started, headSha: "abc123", failedChecks: ["lint"], wakes: 1 };
      yield* orchestrator.dispatch({
        type: "thread.pull-request-watch.sync",
        commandId: CommandId.make("pr-watch-record"),
        threadId,
        ...key,
        startedAt: started.startedAt,
        watch: recorded,
      });
      assert.deepEqual(yield* watchOf, recorded);
      assert.isTrue((yield* maintenance.rebuild).valid);
      assert.deepEqual(yield* watchOf, recorded);

      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-stop"),
        threadId,
        ...key,
        watching: false,
      });
      // A wake read before the stop must neither wake the agent nor bring the watch back.
      const late = yield* orchestrator
        .dispatch({
          type: "thread.pull-request-watch.sync",
          commandId: CommandId.make("pr-watch-late-record"),
          threadId,
          ...key,
          startedAt: started.startedAt,
          watch: { ...recorded, wakes: 2 },
          wake: {
            messageId: MessageId.make("pr-watch-late-wake"),
            text: "Update",
            notification: { source: { kind: "monitor" }, outcome: "updated", summary: "#7" },
          },
        })
        .pipe(Effect.flip);
      assert.equal(late._tag, "OrchestratorDispatchError");
      assert.isUndefined(yield* watchOf);
      const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
      assert.deepEqual(messages, []);

      // Undoing a settle goes on with the watch it ended, so nothing is reported again.
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-resume"),
        threadId,
        ...key,
        watching: true,
        resume: recorded,
      });
      assert.deepEqual(yield* watchOf, recorded);
    }),
  );

  it.effect.each(["manual", "automatic"])("settling ends every pull request watch: %s", (mode) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const threadId = ThreadId.make(`pr-watch-settle-${mode}`);
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`pr-watch-settle-create-${mode}`),
        threadId,
        projectId: ProjectId.make("pr-watch-settle-project"),
        title: "Settle watched PRs",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const key = { host: "github.com", repository: "pingdotgg/t3code" };
      for (const number of [7, 8]) {
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`pr-watch-settle-start-${mode}-${number}`),
          threadId,
          ...key,
          number,
          watching: true,
          link: { url: `https://github.com/pingdotgg/t3code/pull/${number}`, source: "agent" },
        });
      }
      const before = yield* orchestrator.getThreadShell(threadId);
      const started = before?.pullRequests?.[0]?.watch;
      assert.isDefined(started);
      if (started === undefined || before === null) return;
      yield* orchestrator.dispatch({
        ...(mode === "manual"
          ? { type: "thread.settle" as const }
          : { type: "thread.auto-settle" as const, snapshotAt: before.updatedAt }),
        commandId: CommandId.make(`pr-watch-settle-${mode}`),
        threadId,
      });
      const expected = before.pullRequests?.map(({ watch: _watch, ...link }) => link);
      assert.deepEqual((yield* orchestrator.getThreadShell(threadId))?.pullRequests, expected);
      assert.isTrue((yield* maintenance.rebuild).valid);
      assert.deepEqual((yield* orchestrator.getThreadShell(threadId))?.pullRequests, expected);

      for (const wake of [
        undefined,
        {
          messageId: MessageId.make(`pr-watch-settle-late-wake-${mode}`),
          text: "Update",
          notification: {
            source: { kind: "monitor" as const },
            outcome: "updated" as const,
            summary: "#7",
          },
        },
      ]) {
        const late = yield* orchestrator
          .dispatch({
            type: "thread.pull-request-watch.sync",
            commandId: CommandId.make(`pr-watch-settle-late-${mode}-${wake !== undefined}`),
            threadId,
            ...key,
            number: 7,
            startedAt: started.startedAt,
            watch: { ...started, headSha: "late", wakes: 1 },
            ...(wake === undefined ? {} : { wake }),
          })
          .pipe(Effect.flip);
        assert.equal(late._tag, "OrchestratorDispatchError");
      }
      const restart = {
        type: "thread.pull-request.watch" as const,
        threadId,
        ...key,
        number: 7,
        watching: true,
      };
      const blocked = yield* orchestrator
        .dispatch({
          ...restart,
          commandId: CommandId.make(`pr-watch-settle-blocked-${mode}`),
        })
        .pipe(Effect.flip);
      assert.equal(blocked._tag, "OrchestratorDispatchError");
      assert.deepEqual((yield* orchestrator.getThreadRecords(threadId, ["messages"])).messages, []);
      yield* orchestrator.dispatch({
        type: "thread.unsettle",
        commandId: CommandId.make(`pr-watch-settle-unsettle-${mode}`),
        threadId,
        reason: "user",
      });
      yield* orchestrator.dispatch({
        ...restart,
        commandId: CommandId.make(`pr-watch-settle-restart-${mode}`),
      });
      assert.isDefined((yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch);
    }),
  );

  it.effect("archiving ends watches, and an archived thread cannot start one", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-pull-request-watch-archive");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-archive-create"),
        threadId,
        projectId: ProjectId.make("pr-watch-archive-project"),
        title: "Archive watched PR",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const watch = {
        type: "thread.pull-request.watch" as const,
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 7,
        watching: true,
        link: { url: "https://github.com/pingdotgg/t3code/pull/7", source: "agent" as const },
      };
      const watched = Effect.map(
        orchestrator.getThreadShell(threadId),
        (thread) => thread?.pullRequests?.[0]?.watch !== undefined,
      );
      yield* orchestrator.dispatch({
        ...watch,
        commandId: CommandId.make("pr-watch-archive-start"),
      });
      assert.isTrue(yield* watched);

      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("pr-watch-archive"),
        threadId,
      });
      assert.isFalse(yield* watched);
      const refused = yield* orchestrator
        .dispatch({ ...watch, commandId: CommandId.make("pr-watch-archive-restart") })
        .pipe(Effect.flip);
      assert.equal(refused._tag, "OrchestratorDispatchError");

      yield* orchestrator.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("pr-watch-unarchive"),
        threadId,
      });
      assert.isFalse(yield* watched);
    }),
  );

  it.effect("ends a watch it cannot read, and tells the agent", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-pull-request-watch-unreadable");
      const projectId = ProjectId.make("pr-watch-unreadable-project");
      yield* seedProject({
        projectId,
        title: "Watch unreadable",
        workspaceRoot: "/workspace/watch-unreadable",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-unreadable-create"),
        threadId,
        projectId,
        title: "Watch unreadable",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-unreadable-start"),
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 8,
        watching: true,
        link: { url: "https://github.com/pingdotgg/t3code/pull/8", source: "agent" },
      });
      const reactor = yield* PullRequestWatchReactor.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            Layer.mock(PullRequestService.PullRequestService)({
              invalidate: () => Effect.void,
              detail: () => Effect.die("host unreachable"),
              activity: () => Effect.die("host unreachable"),
            }),
          ),
        ),
      );
      for (let pass = 0; pass < 15; pass += 1) yield* reactor.sweep;

      const thread = yield* orchestrator.getThreadShell(threadId);
      assert.isUndefined(thread?.pullRequests?.[0]?.watch);
      const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
      assert.deepEqual(
        messages.flatMap((message) => message.notification?.summary ?? []),
        ["#8: stopped watching, could not read it"],
      );
    }),
  );

  it.effect("keeps watching a pull request while this computer is offline", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-pull-request-watch-offline");
      const projectId = ProjectId.make("pr-watch-offline-project");
      yield* seedProject({
        projectId,
        title: "Watch offline",
        workspaceRoot: "/workspace/watch-offline",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-offline-create"),
        threadId,
        projectId,
        title: "Watch offline",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-offline-start"),
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 9,
        watching: true,
        link: { url: "https://github.com/pingdotgg/t3code/pull/9", source: "agent" },
      });
      // The layers a request to GitHub that never left this computer comes back through.
      const offline = new PullRequestOperationError({
        operation: "detail",
        detail: "Could not reach GitHub at github.com.",
        cause: new PullRequestProviderError({
          provider: SourceControlProviderKind.make("github"),
          operation: "detail",
          reason: "failed",
          detail: "Could not reach GitHub at github.com.",
          cause: new GitHubApi.GitHubApiRequestError({
            host: "github.com",
            operation: "detail",
            cause: new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({
                request: HttpClientRequest.get("https://api.github.com/graphql"),
                cause: new Error("getaddrinfo ENOTFOUND api.github.com"),
              }),
            }),
          }),
        }),
      });
      const cli = { operation: "execute", command: "glab", cwd: "/repo" };
      const failures = [
        new VcsProcessTimeoutError({ ...cli, timeoutMs: 30_000 }),
        new VcsProcessExitError({ ...cli, exitCode: 1, detail: "Failed", unanswered: true }),
      ].map(
        (cause) =>
          new PullRequestOperationError({
            operation: "detail",
            detail: "Read failed",
            cause: new PullRequestProviderError({
              provider: SourceControlProviderKind.make("gitlab"),
              operation: "detail",
              reason: "failed",
              detail: "Read failed",
              cause,
            }),
          }),
      );
      let failure = offline;
      const reactor = yield* PullRequestWatchReactor.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            Layer.mock(PullRequestService.PullRequestService)({
              watchFingerprint: () => Effect.fail(failure),
              invalidate: () => Effect.void,
              detail: () => Effect.fail(failure),
              activity: () => Effect.fail(failure),
            }),
          ),
        ),
      );
      const watched = orchestrator
        .getThreadShell(threadId)
        .pipe(Effect.map((thread) => thread?.pullRequests?.[0]?.watch !== undefined));

      for (const error of failures) {
        failure = error;
        for (let pass = 0; pass < 8; pass += 1) yield* reactor.sweep;
        assert.isTrue(yield* watched);
      }
      failure = offline;
      // Two hours.
      for (let pass = 0; pass < 60; pass += 1) yield* reactor.sweep;
      assert.isTrue(yield* watched);
      const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
      assert.lengthOf(messages, 0);

      // A host that is gone for good still ends the watch, after a day.
      for (let pass = 60 + 8 * failures.length; pass < 725; pass += 1) yield* reactor.sweep;
      assert.isFalse(yield* watched);
    }),
  );

  it.effect(
    "reads a watched pull request once a pass, waits out rate limits, and skips quiet passes",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projectId = ProjectId.make("pr-watch-shared-project");
        yield* seedProject({
          projectId,
          title: "Watch shared",
          workspaceRoot: "/workspace/watch-shared",
          defaultModelSelection: null,
          createdAt: "2026-10-01T00:00:00.000Z",
        });
        const threadIds = ["one", "two"].map((name) =>
          ThreadId.make(`runtime-pull-request-watch-shared-${name}`),
        );
        const watchFrom = (threadId: ThreadId) =>
          Effect.gen(function* () {
            yield* orchestrator.dispatch({
              type: "thread.create",
              createdBy: "user",
              creationSource: "web",
              commandId: CommandId.make(`create:${threadId}`),
              threadId,
              projectId,
              title: "Watch shared",
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
            });
            yield* orchestrator.dispatch({
              type: "thread.pull-request.watch",
              commandId: CommandId.make(`watch:${threadId}`),
              threadId,
              host: "github.com",
              repository: "pingdotgg/t3code",
              number: 9,
              watching: true,
              link: { url: "https://github.com/pingdotgg/t3code/pull/9", source: "agent" },
            });
          });
        for (const threadId of threadIds) yield* watchFrom(threadId);
        const rateLimited = new PullRequestOperationError({
          operation: "getChangeRequest",
          detail: "github requests are paused until the rate limit resets",
          cause: new PullRequestProviderError({
            provider: SourceControlProviderKind.make("github"),
            operation: "getChangeRequest",
            reason: "rate-limited",
            detail: "paused",
          }),
        });
        let host: "rate-limited" | "open" | "closed" = "rate-limited";
        let reads = 0;
        const reactor = yield* PullRequestWatchReactor.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              Layer.mock(PullRequestService.PullRequestService)({
                invalidate: () => Effect.void,
                detail: () =>
                  Effect.suspend(() => {
                    reads += 1;
                    return host === "rate-limited"
                      ? Effect.fail(rateLimited)
                      : Effect.succeed({
                          ...watchedPullRequestDetail({
                            projectId,
                            number: 9,
                            at: "2026-10-02T12:00:00.000Z",
                          }),
                          state: host,
                          checks: [
                            { name: "lint", status: "success", description: null, url: null },
                          ],
                        });
                  }),
                activity: () =>
                  host === "rate-limited"
                    ? Effect.fail(rateLimited)
                    : Effect.succeed({
                        comments: [],
                        commentCount: 0,
                        commentsTruncated: false,
                        reviewThreads: [],
                        commits: [],
                      }),
              }),
            ),
          ),
        );
        const summaries = (threadId: ThreadId) =>
          Effect.map(orchestrator.getThreadRecords(threadId, ["messages"]), ({ messages }) =>
            messages.flatMap((message) => message.notification?.summary ?? []),
          );
        const watching = (threadId: ThreadId) =>
          Effect.map(
            orchestrator.getThreadShell(threadId),
            (thread) => thread?.pullRequests?.[0]?.watch !== undefined,
          );

        // However long the host stays rate limited, the watch waits instead of giving up, and
        // both threads share one read a pass.
        for (let pass = 0; pass < 20; pass += 1) yield* reactor.sweep;
        assert.equal(reads, 20);
        for (const threadId of threadIds) {
          assert.isTrue(yield* watching(threadId));
          assert.deepEqual(yield* summaries(threadId), []);
        }

        host = "open";
        yield* reactor.sweep;
        assert.equal(reads, 21);
        for (const threadId of threadIds) {
          assert.deepEqual(yield* summaries(threadId), ["#9: checks passed"]);
        }

        // Nothing in flight and nothing moved, so the next pass spends no request.
        yield* reactor.sweep;
        assert.equal(reads, 21);

        // A new watch on the quiet pull request takes its first look on the next pass.
        const late = ThreadId.make("runtime-pull-request-watch-shared-late");
        yield* watchFrom(late);
        yield* reactor.sweep;
        assert.equal(reads, 22);
        assert.deepEqual(yield* summaries(late), ["#9: checks passed"]);
        for (const threadId of threadIds) {
          assert.deepEqual(yield* summaries(threadId), ["#9: checks passed"]);
        }
        threadIds.push(late);

        // The quiet reread finds the pull request closed, ends both watches, and says so.
        host = "closed";
        yield* TestClock.adjust("10 minutes");
        yield* reactor.sweep;
        assert.equal(reads, 23);
        for (const threadId of threadIds) {
          assert.isFalse(yield* watching(threadId));
          assert.deepEqual(yield* summaries(threadId), [
            "#9: checks passed",
            "#9: closed, stopped watching",
          ]);
        }
      }),
  );

  it.effect("reports how long an ended watch was quiet", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-pull-request-watch-ended");
      const projectId = ProjectId.make("pr-watch-ended-project");
      yield* seedProject({
        projectId,
        title: "Watch ended",
        workspaceRoot: "/workspace/watch-ended",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-ended-create"),
        threadId,
        projectId,
        title: "Watch ended",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const key = { host: "github.com", repository: "pingdotgg/t3code", number: 11 };
      const watching = (on: boolean, id: string) =>
        orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`pr-watch-ended-${id}`),
          threadId,
          ...key,
          watching: on,
          link: { url: "https://github.com/pingdotgg/t3code/pull/11", source: "agent" },
        });
      yield* watching(true, "start");

      let headSha = "aaaaaaa";
      const ended: Array<unknown> = [];
      const capture = Logger.make(({ message }) => {
        const [text, fields] = Array.isArray(message) ? message : [message];
        if (text === "pull request watch ended") ended.push(fields);
      });
      const reactor = yield* PullRequestWatchReactor.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            Layer.mock(PullRequestService.PullRequestService)({
              invalidate: () => Effect.void,
              detail: () =>
                Effect.sync(() => ({
                  ...watchedPullRequestDetail({ projectId, number: key.number, at: "2026-10-02" }),
                  headSha,
                  checks: [],
                })),
              activity: () =>
                Effect.succeed({
                  comments: [],
                  commentCount: 0,
                  commentsTruncated: false,
                  reviewThreads: [],
                  commits: [],
                }),
            }),
          ),
        ),
      );
      const sweep = reactor.sweep.pipe(Effect.provide(Logger.layer([capture])));

      // The first read learns the head. A push 6 hours later, then 2 quiet hours.
      yield* sweep;
      yield* TestClock.adjust("6 hours");
      headSha = "bbbbbbb";
      yield* sweep;
      yield* TestClock.adjust("2 hours");
      yield* sweep;
      yield* watching(false, "stop");
      // The end is reported once.
      yield* sweep;
      yield* sweep;

      assert.deepEqual(ended, [
        {
          threadId,
          pullRequest: "github.com/pingdotgg/t3code#11",
          reason: "stopped",
          minutes: 480,
          quietMinutes: 120,
          longestQuietMinutes: 360,
          wakes: 0,
          reads: 3,
          partial: false,
        },
      ]);
    }),
  );

  it.effect("with a host fingerprint, a watch reads only what moved", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projectId = ProjectId.make("pr-watch-fingerprint-project");
      const threadId = ThreadId.make("runtime-pull-request-watch-fingerprint");
      yield* seedProject({
        projectId,
        title: "Watch fingerprint",
        workspaceRoot: "/workspace/watch-fingerprint",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-fingerprint-create"),
        threadId,
        projectId,
        title: "Watch fingerprint",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-fingerprint-start"),
        threadId,
        host: "github.com",
        repository: "pingdotgg/t3code",
        number: 11,
        watching: true,
        link: { url: "https://github.com/pingdotgg/t3code/pull/11", source: "agent" },
      });

      let fingerprint: { status: string; remarks: string } | "rate-limited" = {
        status: "OPEN pending",
        remarks: "0",
      };
      type CheckStatus = "pending" | "success" | "failure";
      // What the host says now, and what a read answers: a read right after a cache fill can
      // still answer from before a change until the cache is invalidated.
      let checks: { lint: CheckStatus; test: CheckStatus } = { lint: "pending", test: "pending" };
      let cachedChecks: typeof checks | null = null;
      let comments: Array<PullRequestComment> = [];
      let detailReads = 0;
      let activityReads = 0;
      const reactor = yield* PullRequestWatchReactor.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            Layer.mock(PullRequestService.PullRequestService)({
              watchFingerprint: () =>
                Effect.suspend(() =>
                  fingerprint === "rate-limited"
                    ? Effect.fail(
                        new PullRequestOperationError({
                          operation: "watchFingerprint",
                          detail: "paused",
                          cause: new PullRequestProviderError({
                            provider: SourceControlProviderKind.make("github"),
                            operation: "getChangeRequestWatchFingerprint",
                            reason: "rate-limited",
                            detail: "paused",
                          }),
                        }),
                      )
                    : Effect.succeed(fingerprint),
                ),
              invalidate: () =>
                Effect.sync(() => {
                  cachedChecks = null;
                }),
              detail: () =>
                Effect.sync(() => {
                  detailReads += 1;
                  const answer = cachedChecks ?? checks;
                  cachedChecks = null;
                  return {
                    ...watchedPullRequestDetail({
                      projectId,
                      number: 11,
                      at: "2026-10-02T12:00:00.000Z",
                    }),
                    checks: Object.entries(answer).map(([name, status]) => ({
                      name,
                      status,
                      description: null,
                      url: null,
                    })),
                  };
                }),
              activity: () =>
                Effect.sync(() => {
                  activityReads += 1;
                  return {
                    comments,
                    commentCount: comments.length,
                    commentsTruncated: false,
                    reviewThreads: [],
                    commits: [],
                  };
                }),
            }),
          ),
        ),
      );
      const reads = () => ({ detail: detailReads, activity: activityReads });
      const summaries = Effect.map(
        orchestrator.getThreadRecords(threadId, ["messages"]),
        ({ messages }) => messages.flatMap((message) => message.notification?.summary ?? []),
      );

      // The first look reads everything.
      yield* reactor.sweep;
      assert.deepEqual(reads(), { detail: 1, activity: 1 });

      // While checks run, the cheap detail is read every pass: check counts by state cannot
      // tell which check finished, so a failure can arrive with the fingerprint unchanged.
      checks = { lint: "failure", test: "pending" };
      yield* reactor.sweep;
      assert.deepEqual(reads(), { detail: 2, activity: 1 });
      assert.deepEqual(yield* summaries, ["#11: checks failed"]);

      // When the fingerprint moves, a cached answer from before the move is not trusted.
      yield* TestClock.adjust("1 millis");
      cachedChecks = checks;
      checks = { lint: "failure", test: "success" };
      fingerprint = { status: "OPEN settled", remarks: "0" };
      yield* reactor.sweep;
      assert.deepEqual(reads(), { detail: 3, activity: 1 });

      // Nothing in flight and nothing moved, so the passes read nothing.
      for (let pass = 0; pass < 5; pass += 1) yield* reactor.sweep;
      assert.deepEqual(reads(), { detail: 3, activity: 1 });

      // A new comment moves the remarks, which take the activity read too.
      yield* TestClock.adjust("1 millis");
      comments = [
        {
          id: "comment-1",
          kind: "issue-comment",
          author: { login: "reviewer", name: null, avatarUrl: null },
          body: "Please rename this.",
          createdAt: "2999-01-01T00:00:00.000Z",
          url: null,
          path: null,
          reviewState: null,
        },
      ];
      fingerprint = { status: "OPEN settled", remarks: "1" };
      yield* reactor.sweep;
      assert.deepEqual(reads(), { detail: 4, activity: 2 });
      assert.deepEqual(yield* summaries, ["#11: checks failed", "#11: new comments"]);

      // While the host is rate limited, a pass reads nothing and the watch stays on.
      fingerprint = "rate-limited";
      yield* reactor.sweep;
      assert.deepEqual(reads(), { detail: 4, activity: 2 });
      assert.isDefined((yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch);

      // Edits inside review threads leave no trace in the fingerprint, so the activity is read
      // again after half an hour regardless.
      fingerprint = { status: "OPEN settled", remarks: "1" };
      yield* TestClock.adjust("30 minutes");
      yield* reactor.sweep;
      assert.deepEqual(reads(), { detail: 5, activity: 3 });
      assert.deepEqual(yield* summaries, ["#11: checks failed", "#11: new comments"]);
    }),
  );

  it.effect("invalidates cached pull request reads even on hosts without a watch fingerprint", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-pull-request-watch-no-fingerprint-cache");
      const projectId = ProjectId.make("pr-watch-no-fingerprint-cache-project");
      yield* seedProject({
        projectId,
        title: "Watch no fingerprint cache",
        workspaceRoot: "/workspace/watch-no-fingerprint-cache",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("pr-watch-no-fp-create"),
        threadId,
        projectId,
        title: "Watch no fingerprint cache",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const key = { host: "gitlab.example", repository: "org/repo", number: 12 };
      const linkSnapshot = (updatedAt: string) => ({
        state: "open" as const,
        title: "MR 12",
        headBranch: "feature",
        baseBranch: "main",
        isDraft: false,
        updatedAt,
        syncedAt: updatedAt,
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("pr-watch-no-fp-start"),
        threadId,
        ...key,
        watching: true,
        link: {
          url: "https://gitlab.example/org/repo/-/merge_requests/12",
          source: "agent",
        },
      });

      let comments: Array<PullRequestComment> = [];
      let cachedComments: Array<PullRequestComment> | null = null;
      const reactor = yield* PullRequestWatchReactor.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            Layer.mock(PullRequestService.PullRequestService)({
              watchFingerprint: () => Effect.succeed(null),
              invalidate: () =>
                Effect.sync(() => {
                  cachedComments = null;
                }),
              detail: () =>
                Effect.succeed({
                  ...watchedPullRequestDetail({
                    projectId,
                    number: key.number,
                    at: "2026-10-02T12:00:00.000Z",
                  }),
                  checks: [{ name: "lint", status: "success", description: null, url: null }],
                }),
              activity: () =>
                Effect.sync(() => {
                  const current = cachedComments ?? comments;
                  return {
                    comments: current,
                    commentCount: current.length,
                    commentsTruncated: false,
                    reviewThreads: [],
                    commits: [],
                  };
                }),
            }),
          ),
        ),
      );

      // Initial pass records the baseline with no comments.
      yield* reactor.sweep;
      const summaries = Effect.map(
        orchestrator.getThreadRecords(threadId, ["messages"]),
        ({ messages }) => messages.flatMap((message) => message.notification?.summary ?? []),
      );
      assert.deepEqual(yield* summaries, ["#12: checks passed"]);

      // A user viewed the PR so activity is cached; then a reviewer comments and sync advances
      // the link snapshot. The watch must invalidate the cache instead of recording the stale
      // cached activity against the new snapshot.
      yield* TestClock.adjust("1 millis");
      cachedComments = comments;
      comments = [
        {
          id: "comment-new",
          kind: "issue-comment",
          author: { login: "reviewer", name: null, avatarUrl: null },
          body: "Please fix this edge case.",
          createdAt: "2999-01-01T00:00:00.000Z",
          url: null,
          path: null,
          reviewState: null,
        },
      ];
      yield* orchestrator.dispatch({
        type: "thread.pull-request-link.sync",
        commandId: CommandId.make("pr-watch-no-fp-sync"),
        threadId,
        ...key,
        snapshot: linkSnapshot("2026-10-02T12:01:00.000Z"),
        stack: null,
      });

      yield* reactor.sweep;
      assert.deepEqual(yield* summaries, ["#12: checks passed", "#12: new comments"]);
    }),
  );

  it.effect.each([
    "single page",
    "paginated",
    "page failure",
    "rate limit",
    "rate limit then new remark",
    "repeated cursor",
    "missing comments",
    "thread list truncated",
  ])("wakes a watched thread once: %s", (mode) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make(`runtime-pull-request-watch-wake-${mode}`);
      const projectId = ProjectId.make(`pr-watch-wake-project-${mode}`);
      yield* seedProject({
        projectId,
        title: "Watch wake",
        workspaceRoot: "/workspace/watch",
        defaultModelSelection: null,
        createdAt: "2026-10-01T00:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`pr-watch-wake-create-${mode}`),
        threadId,
        projectId,
        title: "Watch wake",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const key = { host: "github.com", repository: "pingdotgg/t3code", number: 7 };
      const url = "https://github.com/pingdotgg/t3code/pull/7";
      yield* orchestrator.dispatch({
        type: "thread.pull-request.link",
        commandId: CommandId.make(`pr-watch-wake-link-${mode}`),
        threadId,
        ...key,
        url,
        source: "agent",
      });
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`pr-watch-wake-start-${mode}`),
        threadId,
        ...key,
        watching: true,
      });

      const at = "2026-10-02T12:00:00.000Z";
      const detail = watchedPullRequestDetail({ projectId, number: key.number, at });
      const initialWatch = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
      assert.isDefined(initialWatch);
      const remark: PullRequestComment = {
        id: "review-1",
        kind: "review-comment",
        author: { login: "reviewer", name: null, avatarUrl: null },
        body: "One more thing.",
        createdAt: "2999-01-01T00:00:03.000Z",
        url: null,
        path: "src/index.ts",
        reviewState: null,
      };
      const firstTen = Array.from({ length: 10 }, (_, index) => ({
        ...remark,
        id: `old-${index}`,
        createdAt: "1900-01-01T00:00:00.000Z",
      }));
      const eleventh = {
        ...remark,
        id: "reply-11",
        body: "Eleventh reply.",
        createdAt: "2999-01-01T00:00:01.000Z",
      };
      let twelfth: PullRequestComment = {
        ...remark,
        id: "reply-12",
        body: "Twelfth reply.",
        createdAt: "2999-01-01T00:00:02.000Z",
      };
      const incomplete = mode !== "single page" && mode !== "paginated";
      let recovering = false;
      const rateLimited = mode.startsWith("rate limit");
      let pagesRead = 0;
      let activityReads = 0;
      const reactor = yield* PullRequestWatchReactor.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            Layer.mock(PullRequestService.PullRequestService)({
              watchFingerprint: () =>
                Effect.succeed(
                  rateLimited
                    ? {
                        status: "open",
                        remarks:
                          recovering && mode === "rate limit then new remark"
                            ? "changed"
                            : "original",
                      }
                    : null,
                ),
              invalidate: () => Effect.void,
              detail: () => Effect.succeed(detail),
              activity: (input) => {
                if (input.projectId === projectId) activityReads++;
                return Effect.succeed({
                  comments:
                    mode === "single page"
                      ? [remark]
                      : [...firstTen, { ...remark, kind: "issue-comment" }],
                  commentCount: mode === "single page" ? 1 : 13,
                  commentsTruncated: mode !== "single page",
                  reviewThreadsTruncated: mode === "thread list truncated" && !recovering,
                  reviewThreads:
                    mode === "single page"
                      ? []
                      : [
                          {
                            id: "review-thread",
                            path: "src/index.ts",
                            line: 1,
                            side: "right",
                            isResolved: false,
                            isOutdated: false,
                            comments: firstTen,
                            commentCount: 12,
                            nextCommentsCursor: "after-10",
                          },
                        ],
                  commits: [],
                });
              },
              threadComments: (input) => {
                if (input.projectId === projectId) pagesRead += 1;
                assert.equal(input.threadId, "review-thread");
                if (input.cursor === "after-10") {
                  return Effect.succeed({ comments: [eleventh], nextCursor: "after-11" });
                }
                assert.equal(input.cursor, "after-11");
                if (!recovering && rateLimited)
                  return Effect.fail(
                    new PullRequestOperationError({
                      operation: "threadComments",
                      detail: "Paused",
                      cause: new PullRequestProviderError({
                        provider: SourceControlProviderKind.make("github"),
                        operation: "getReviewThreadComments",
                        reason: "rate-limited",
                        detail: "Paused",
                      }),
                    }),
                  );
                if (!recovering && mode === "page failure") {
                  return Effect.fail(
                    new PullRequestOperationError({
                      operation: "threadComments",
                      detail: "Page unavailable",
                    }),
                  );
                }
                if (!recovering && mode === "repeated cursor") {
                  return Effect.succeed({ comments: [eleventh], nextCursor: "after-11" });
                }
                if (!recovering && mode === "missing comments") {
                  return Effect.succeed({ comments: [], nextCursor: null });
                }
                // Overlapping pages must not report the same reply twice.
                return Effect.succeed({ comments: [eleventh, twelfth], nextCursor: null });
              },
            }),
          ),
        ),
      );
      if (incomplete) {
        yield* reactor.sweep;
        const held = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
        assert.equal(held?.remarksThrough, initialWatch?.remarksThrough);
        assert.deepEqual(held?.remarkIds, initialWatch?.remarkIds);
        assert.deepEqual(held?.failedChecks, ["lint"]);
        const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
        assert.deepEqual(
          messages.map((message) => message.notification?.summary),
          ["#7: checks failed"],
        );
        // The earlier page has a new reply. Leave the watermark alone until every page arrives.
        const firstRead = pagesRead;
        yield* TestClock.adjust("2 minutes");
        yield* reactor.sweep;
        assert.equal(activityReads, 1);
        assert.equal(pagesRead, firstRead);
        recovering = true;
        if (mode !== "rate limit then new remark") {
          yield* TestClock.adjust(rateLimited ? "28 minutes" : "8 minutes");
        }
      }
      yield* reactor.sweep;
      // A quiet watch does not read the activity or page through replies on every sweep.
      const pagesBefore = pagesRead;
      yield* reactor.sweep;
      assert.equal(pagesRead, pagesBefore);

      const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
      assert.deepEqual(
        messages.flatMap((message) =>
          message.notification === undefined ? [] : [message.notification.summary],
        ),
        incomplete
          ? ["#7: checks failed", "#7: new comments"]
          : ["#7: checks failed, new comments"],
      );
      if (mode !== "single page") {
        const wake = messages.at(-1);
        assert.include(wake?.text ?? "", "3 new comments");
        assert.include(wake?.text ?? "", "Eleventh reply.");
        assert.include(wake?.text ?? "", "Twelfth reply.");
      }
      const watch = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
      assert.equal(watch?.remarksThrough, remark.createdAt);
      assert.deepEqual(watch?.remarkIds, [remark.id]);
      assert.deepEqual(
        { headSha: watch?.headSha, failedChecks: watch?.failedChecks, wakes: watch?.wakes },
        { headSha: "abc1234def", failedChecks: ["lint"], wakes: incomplete ? 1 : 0 },
      );
      if (mode === "paginated") {
        // Same thread, cursor and count. Only the text and edit time of a late reply change.
        twelfth = { ...twelfth, body: "Revised reply.", editedAt: "2999-01-01T00:00:04.000Z" };
        yield* TestClock.adjust("30 minutes");
        yield* reactor.sweep;
        yield* TestClock.adjust("30 minutes");
        yield* reactor.sweep;
        const updated = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
        const edits = updated.messages.filter((message) => message.text.includes("Revised reply."));
        assert.lengthOf(edits, 1);
        assert.notInclude(edits[0]!.text, "Eleventh reply.");
        const latest = (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch;
        assert.equal(latest?.remarksThrough, twelfth.editedAt);
        assert.deepEqual(latest?.remarkIds, [twelfth.id]);
      }
    }),
  );

  it.effect("persists rejected command receipts across retries", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const command = {
        type: "thread.archive" as const,
        commandId: CommandId.make("runtime-layer-rejected-command"),
        threadId: ThreadId.make("runtime-layer-missing-thread"),
      };

      const first = yield* orchestrator.dispatch(command).pipe(Effect.flip);
      const retry = yield* orchestrator.dispatch(command).pipe(Effect.flip);

      assert.equal(first._tag, "OrchestratorProjectionError");
      assert.equal(retry._tag, "OrchestratorCommandPreviouslyRejectedError");
    }),
  );

  it.effect("does not apply a rejected settle when its thread is created before retry", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-layer-created-after-rejection");
      const command = {
        type: "thread.settle" as const,
        commandId: CommandId.make("runtime-layer-early-settle"),
        threadId,
      };
      const first = yield* orchestrator.dispatch(command).pipe(Effect.flip);
      assert.equal(first._tag, "OrchestratorProjectionError");

      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-create-after-rejection"),
        threadId,
        projectId: ProjectId.make("runtime-layer-rejection-project"),
        title: threadId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const retry = yield* orchestrator.dispatch(command).pipe(Effect.result);
      assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.settledOverride);
      assert.ok(retry._tag === "Failure");
      assert.equal(retry.failure._tag, "OrchestratorCommandPreviouslyRejectedError");
    }),
  );

  it.effect(
    "admits restart continuations once, also while snoozed, and rejects them after settling",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make("runtime-layer-restart-continuation");
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("restart-create"),
          threadId,
          projectId: ProjectId.make("restart-project"),
          title: "Restart",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: "/tmp/runtime-layer-restart",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("restart-user-message"),
          threadId,
          messageId: MessageId.make("restart-user-message"),
          text: "Original work",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
        });
        const original = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const now = yield* DateTime.now;
        const workStartedAt = DateTime.subtract(now, { hours: 4 });
        yield* eventSink.commitCommand({
          commandId: CommandId.make("restart-cancel"),
          threadId,
          commandType: "provider-runtime.reconcile",
          acceptedAt: now,
          events: [
            {
              id: EventId.make("restart-cancel-event"),
              type: "run.updated",
              threadId,
              runId: original.id,
              occurredAt: now,
              payload: { ...original, status: "cancelled", workStartedAt, completedAt: now },
            },
          ],
          effects: [],
        });
        const command = {
          type: "message.dispatch" as const,
          createdBy: "agent" as const,
          creationSource: "server" as const,
          commandId: CommandId.make("restart-automatic-message"),
          threadId,
          messageId: MessageId.make("restart-automatic-message"),
          text: "Continue where you left off.",
          notification: {
            source: { kind: "system" as const },
            outcome: "updated" as const,
            summary: "SSHCode restarted and resumed this turn",
            detail: "Continue where you left off.",
          },
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" as const },
          restartContinuationOfRunId: original.id,
        };
        // Settling commits after the recovery worker selected the source run.
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("restart-settle"),
          threadId,
        });
        yield* orchestrator.dispatch({
          ...command,
          commandId: CommandId.make("restart-settled-delivery"),
          messageId: MessageId.make("restart-settled-delivery"),
        });
        const settled = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(settled.runs, 1);
        assert.equal(settled.thread.settledOverride, "settled");
        yield* orchestrator.dispatch({
          type: "thread.unsettle",
          commandId: CommandId.make("restart-unsettle"),
          reason: "user",
          threadId,
        });
        // Snooze only moves a chat down and mutes it: the continuation runs and the chat stays snoozed.
        yield* orchestrator.dispatch({
          type: "thread.snooze",
          commandId: CommandId.make("restart-snooze"),
          threadId,
          snoozedUntil: DateTime.formatIso(DateTime.add(now, { minutes: 10 })),
        });
        yield* orchestrator.dispatch(command);
        yield* orchestrator.dispatch(command);
        const admitted = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(admitted.runs, 2);
        assert.equal(admitted.runs[1]?.restartContinuationOfRunId, original.id);
        assert.deepEqual(admitted.runs[1]?.workStartedAt, workStartedAt);
        assert.isNotNull(admitted.thread.snoozedUntil);
        // The timeline shows a work log row; the prompt stays in its detail.
        const continuationItems = admitted.turnItems.filter(
          (item) => item.runId === admitted.runs[1]?.id,
        );
        assert.isFalse(continuationItems.some((item) => item.type === "user_message"));
        assert.deepInclude(
          continuationItems.flatMap((item) =>
            item.type === "notification" ? [[item.summary, item.detail]] : [],
          ),
          ["SSHCode restarted and resumed this turn", "Continue where you left off."],
        );
        // A differently identified stale delivery still must not create another run.
        yield* orchestrator.dispatch({
          ...command,
          commandId: CommandId.make("restart-stale-race"),
          messageId: MessageId.make("restart-stale-race"),
        });
        const raced = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(raced.runs, 2);
        assert.isFalse(raced.messages.some((message) => message.id === "restart-stale-race"));
      }),
  );

  it.effect.each([
    ["failed", "shell", false],
    ["completed", "shell", false],
    ["waiting", "shell", false],
    ["cancelled", "shell", false],
    // A settled run lost work it was waiting on, so nothing else wakes it.
    ["failed", "monitor", false],
    ["completed", "monitor", true],
    ["waiting", "monitor", true],
    ["cancelled", "monitor", true],
  ] as const)(
    "admits a restart continuation of a %s run that lost a %s: %s",
    ([status, kind, admitted]) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make(`runtime-layer-restart-${status}-${kind}-source`);
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`restart-${status}-${kind}-create`),
          threadId,
          projectId: ProjectId.make("restart-project"),
          title: "Restart",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: "/tmp/runtime-layer-restart-failed",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`restart-${status}-${kind}-user-message`),
          threadId,
          messageId: MessageId.make(`restart-${status}-${kind}-user-message`),
          text: "Original work",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
        });
        const original = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const now = yield* DateTime.now;
        yield* eventSink.commitCommand({
          commandId: CommandId.make(`restart-${status}-${kind}-reconcile`),
          threadId,
          commandType: "provider-runtime.reconcile",
          acceptedAt: now,
          events: [
            {
              id: EventId.make(`restart-${status}-${kind}-run`),
              type: "run.updated",
              threadId,
              runId: original.id,
              occurredAt: now,
              payload: { ...original, status, completedAt: now },
            },
            {
              id: EventId.make(`restart-${status}-${kind}-work`),
              type: "run.background-work-cancelled",
              threadId,
              runId: original.id,
              occurredAt: now,
              payload: {
                runId: original.id,
                restartCancelledBackgroundWork: [{ kind, label: "sleep 25" }],
              },
            },
          ],
          effects: [],
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "server",
          commandId: CommandId.make(`restart-${status}-${kind}-continuation`),
          threadId,
          messageId: MessageId.make(`restart-${status}-${kind}-continuation`),
          text: "Note: the SSHCode server restarted.",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
          restartContinuationOfRunId: original.id,
        });
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(projection.runs[0]?.status, status);
        assert.deepEqual(
          projection.runs.slice(1).map((run) => run.restartContinuationOfRunId),
          admitted ? [original.id] : [],
        );
      }),
  );

  // Settling detaches the provider session, which ends work running inside it.
  it.effect.each([
    { name: "a native subagent", work: "subagent" as const, settles: false },
    {
      name: "a background command marked awaited",
      work: "awaited-command" as const,
      settles: false,
    },
    { name: "an unmarked background command", work: "command" as const, settles: true },
    { name: "a task delegated to another thread", work: "delegated" as const, settles: true },
  ])("checks for $name before closing a completed turn", ({ work, settles }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make(`runtime-layer-settle-background-${work}`);

      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId: ProjectId.make(`${threadId}:project`),
        title: "Settle with background work",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: `/tmp/${threadId}`,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:message`),
        threadId,
        messageId: MessageId.make(`${threadId}:message`),
        text: "Start the work in the background.",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      const before = yield* orchestrator.getThreadProjection(threadId);
      const run = before.runs[0];
      const providerThread = before.providerThreads[0];
      if (run === undefined || providerThread === undefined) {
        return yield* Effect.die(new Error("Run or provider thread missing."));
      }
      const now = yield* DateTime.now;
      const subagentItem = (origin: "provider_native" | "app_owned") => ({
        id: EventId.make(`${threadId}:subagent`),
        type: "turn-item.updated" as const,
        threadId,
        runId: run.id,
        ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
        providerInstanceId: run.providerInstanceId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make(`${threadId}:subagent`),
          type: "subagent" as const,
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          providerThreadId: providerThread.id,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 2,
          status: "running" as const,
          title: "Review",
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          subagentId: NodeId.make(`${threadId}:subagent`),
          origin,
          driver: providerThread.driver,
          providerInstanceId: providerThread.providerInstanceId,
          childThreadId: origin === "app_owned" ? ThreadId.make(`${threadId}:child`) : null,
          prompt: "Review the change",
          result: null,
        },
      });
      const roster = (awaited: boolean) => ({
        id: EventId.make(`${threadId}:roster`),
        type: "provider-thread.updated" as const,
        threadId,
        occurredAt: now,
        payload: {
          ...providerThread,
          updatedAt: now,
          pendingBackgroundTasks: [
            {
              taskId: "background-command",
              kind: "command" as const,
              ...(awaited ? { wakesAgent: true as const } : {}),
            },
          ],
        },
      });
      yield* eventSink.write({
        events: [
          work === "subagent"
            ? subagentItem("provider_native")
            : work === "delegated"
              ? subagentItem("app_owned")
              : roster(work === "awaited-command"),
          {
            id: EventId.make(`${threadId}:completed`),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });

      const settle = orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make(`${threadId}:settle`),
        threadId,
      });
      if (settles) {
        yield* settle;
        const projection = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(projection.thread.settledOverride, "settled");
        return;
      }
      const error = yield* settle.pipe(Effect.flip);
      assert.equal(error._tag, "OrchestratorDispatchError");
      assert.equal(error.cause, `Thread ${threadId} has background work. Wait or press Stop.`);
      if (work === "awaited-command") {
        // The agent can ask before the turn finishes or once the chat looks idle.
        for (const request of [{ afterRunId: run.id }, { creationSource: "mcp" as const }]) {
          const archive = yield* orchestrator
            .dispatch({
              ...request,
              type: "thread.archive",
              threadId,
              commandId: CommandId.make(
                `${threadId}:archive:${"afterRunId" in request ? "after" : "now"}`,
              ),
            })
            .pipe(Effect.flip);
          assert.include(String(archive.cause), "has more work");
        }
        assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.archivedAt);
      }
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.isNull(projection.thread.settledOverride);
    }),
  );

  it.effect("settling a snoozed chat ends its snooze", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-layer-settle-snoozed");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("settle-snoozed-create"),
        threadId,
        projectId: ProjectId.make("settle-snoozed-project"),
        title: "Snoozed, then settled",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: "/tmp/runtime-layer-settle-snoozed",
      });
      yield* orchestrator.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make("settle-snoozed-snooze"),
        threadId,
        snoozedUntil: "2099-07-25T09:00:00.000Z",
      });
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("settle-snoozed-settle"),
        threadId,
      });
      const { thread } = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(thread.settledOverride, "settled");
      assert.isNull(thread.snoozedUntil);
      assert.isNull(thread.snoozedAt);
    }),
  );

  it.effect("rejects settling a thread while a run is active", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-layer-active-settle-thread");

      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-active-settle-create"),
        threadId,
        projectId: ProjectId.make("runtime-layer-active-settle-project"),
        title: "Active settle",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: "/tmp/runtime-layer-active-settle",
      });
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("runtime-layer-active-settle-initial"),
        threadId,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-active-settle-message"),
        threadId,
        messageId: MessageId.make("runtime-layer-active-settle-message"),
        text: "Keep this run active.",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });

      const nonEmptyClaim = yield* orchestrator
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("runtime-layer-active-settle-empty-claim"),
          threadId,
          worktreePath: "/tmp/reassigned-after-message",
          expectedEmpty: true,
        })
        .pipe(Effect.flip);
      assert.instanceOf(nonEmptyClaim, Orchestrator.OrchestratorDispatchError);

      const error = yield* orchestrator
        .dispatch({
          type: "thread.settle",
          commandId: CommandId.make("runtime-layer-active-settle"),
          threadId,
        })
        .pipe(Effect.flip);

      assert.equal(error._tag, "OrchestratorDispatchError");
      assert.equal(error.cause, `Thread ${threadId} is still running. Stop it before settling.`);
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(projection.runs[0]?.status, "starting");
      assert.isNull(projection.thread.settledOverride);
      assert.isNull(projection.thread.settledAt);
      assert.isNotNull(projection.thread.unsettledAt);
    }),
  );

  it.effect("settles a thread its own agent settled once the turn completes", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const projectId = ProjectId.make("runtime-layer-settle-after-run-project");
      const threadId = ThreadId.make("runtime-layer-settle-after-run-thread");

      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-settle-after-run-create"),
        threadId,
        projectId,
        title: "Settle after run",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: "/tmp/runtime-layer-settle-after-run",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-settle-after-run-message"),
        threadId,
        messageId: MessageId.make("runtime-layer-settle-after-run-message"),
        text: "Fix it and then settle this thread.",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0];
      if (run === undefined) return yield* Effect.die(new Error("Run missing."));

      const settled = yield* orchestrator
        .streamStoredEventsFrom({ threadId, afterSequence: 0, eventType: "thread.settled" })
        .pipe(Stream.runHead, Effect.forkChild);
      const result = yield* threadManagement.settleThread({
        threadId,
        commandId: CommandId.make("runtime-layer-settle-after-run-settle"),
        byOwnAgent: true,
      });
      assert.deepEqual(result, { settlesWhenTurnEnds: true });
      assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.settledOverride);
      const now = yield* DateTime.now;
      yield* eventSink.write({
        commandId: CommandId.make("runtime-layer-settle-after-run-completed"),
        events: [
          {
            id: EventId.make("runtime-layer-settle-after-run-completed"),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });
      yield* Fiber.join(settled);

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(projection.thread.settledOverride, "settled");
    }),
  );

  it.effect("keeps a thread its own agent settled while an automatic follow-up waits", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const prefix = "runtime-layer-self-settle-follow-up";
      const projectId = ProjectId.make(`${prefix}-project`);
      const threadId = ThreadId.make(`${prefix}-thread`);
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${prefix}-create`),
        threadId,
        projectId,
        title: "Settle after run",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: `/tmp/${prefix}`,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${prefix}-message`),
        threadId,
        messageId: MessageId.make(`${prefix}-message`),
        text: "Fix it and then settle this thread.",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0];
      if (run === undefined) return yield* Effect.die(new Error("Run missing."));
      yield* threadManagement.settleThread({
        threadId,
        commandId: CommandId.make(`${prefix}-settle`),
        byOwnAgent: true,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "system",
        creationSource: "mcp",
        commandId: CommandId.make(`${prefix}-check-failed`),
        threadId,
        messageId: MessageId.make(`${prefix}-check-failed`),
        text: "A pull request check failed.",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "queue_after_active" },
      });
      const now = yield* DateTime.now;
      yield* eventSink.write({
        commandId: CommandId.make(`${prefix}-completed`),
        events: [
          {
            id: EventId.make(`${prefix}-completed`),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });
      // The deferred settle refuses, and the same command says why.
      const refused = yield* orchestrator
        .dispatch({
          type: "thread.settle",
          commandId: CommandId.make(`${prefix}-guarded`),
          threadId,
          afterRunId: run.id,
        })
        .pipe(Effect.flip);
      assert.include(String(refused.cause), "follow-up");
      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.isNull(projection.thread.settledOverride);
      assert.notInclude(
        projection.runs.map((candidate) => candidate.status),
        "cancelled",
      );
    }),
  );

  it.effect.each([
    { followUp: false, retried: false },
    { followUp: true, retried: false },
    { followUp: false, retried: true },
  ])(
    "archives a thread its own agent archived once the turn completes (follow-up: $followUp, retried: $retried)",
    ({ followUp, retried }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadManagement = yield* ThreadManagementService.ThreadManagementService;
        const prefix = `runtime-layer-self-archive-${followUp}-${retried}`;
        const projectId = ProjectId.make(`${prefix}-project`);
        const threadId = ThreadId.make(`${prefix}-thread`);
        const send = (
          name: string,
          text: string,
          type: "start_immediately" | "queue_after_active",
        ) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${prefix}-${name}`),
            threadId,
            messageId: MessageId.make(`${prefix}-${name}`),
            text,
            attachments: [],
            modelSelection,
            dispatchMode: { type },
          });

        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${prefix}-create`),
          threadId,
          projectId,
          title: "Archive after run",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: `/tmp/${prefix}`,
        });
        yield* send("message", "Fix it and then archive this thread.", "start_immediately");
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0];
        if (run === undefined) return yield* Effect.die(new Error("Run missing."));

        const result = yield* threadManagement.archiveThread({
          threadId,
          commandId: CommandId.make(`${prefix}-archive`),
        });
        assert.deepEqual(result, { archivesWhenTurnEnds: true });
        assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.archivedAt);

        const now = yield* DateTime.now;
        // A dropped connection ends the turn, and its retry is a run of its own.
        const last = retried
          ? {
              ...run,
              id: RunId.make(`${prefix}-retry`),
              ordinal: 2,
              providerRetryContinuationOfRunId: run.id,
            }
          : run;
        if (retried) {
          const failed = (status: "scheduled" | "started") => ({
            id: EventId.make(`${prefix}-${status}`),
            type: "run.updated" as const,
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              ...run,
              status: "failed" as const,
              startedAt: now,
              completedAt: now,
              automaticProviderRetry: { attempt: 1, status, scheduledAt: null },
            },
          });
          yield* eventSink.write({
            commandId: CommandId.make(`${prefix}-failed`),
            events: [failed("scheduled")],
          });
          yield* eventSink.write({
            commandId: CommandId.make(`${prefix}-retried`),
            events: [
              failed("started"),
              {
                id: EventId.make(`${prefix}-retry`),
                type: "run.created",
                threadId,
                runId: last.id,
                occurredAt: now,
                payload: last,
              },
            ],
          });
        }
        const complete = eventSink.write({
          commandId: CommandId.make(`${prefix}-completed`),
          events: [
            {
              id: EventId.make(`${prefix}-completed`),
              type: "run.updated",
              threadId,
              runId: last.id,
              occurredAt: now,
              payload: { ...last, status: "completed", startedAt: now, completedAt: now },
            },
          ],
        });
        if (followUp) {
          // A message that waits when the turn ends must not be cancelled by the archive.
          yield* send("follow-up", "One more thing.", "queue_after_active");
          yield* complete;
          const refused = yield* orchestrator
            .dispatch({
              type: "thread.archive",
              commandId: CommandId.make(`${prefix}-guarded`),
              threadId,
              afterRunId: run.id,
            })
            .pipe(Effect.flip);
          assert.include(String(refused.cause), "has more work");
          const projection = yield* orchestrator.getThreadProjection(threadId);
          assert.isNull(projection.thread.archivedAt);
          assert.deepEqual(
            projection.runs.map((candidate) => candidate.status).filter((s) => s === "cancelled"),
            [],
          );
        } else {
          const archived = yield* orchestrator
            .streamStoredEventsFrom({ threadId, afterSequence: 0, eventType: "thread.archived" })
            .pipe(Stream.runHead, Effect.forkChild);
          yield* complete;
          yield* Fiber.join(archived);
          assert.isNotNull((yield* orchestrator.getThreadProjection(threadId)).thread.archivedAt);
        }
      }),
  );

  it.effect.each([
    { action: "archive", open: "secret card" },
    { action: "settle", open: "secret card" },
    { action: "settle", open: "question" },
  ] as const)(
    "a $open the user has not seen keeps a chat whose own agent asked to $action it",
    ({ action, open }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const prefix = `runtime-layer-self-${action}-${open.replace(" ", "-")}`;
        const threadId = ThreadId.make(`${prefix}-thread`);
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${prefix}-create`),
          threadId,
          projectId: ProjectId.make(`${prefix}-project`),
          title: "Close after run",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: `/tmp/${prefix}`,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${prefix}-message`),
          threadId,
          messageId: MessageId.make(`${prefix}-message`),
          text: "Deploy it, then close this chat.",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
        });
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const now = yield* DateTime.now;
        if (open === "secret card") {
          yield* orchestrator.dispatch({
            type: "secret_request.record",
            commandId: CommandId.make(`${prefix}-ask`),
            threadId,
            runId: run.id,
            nodeId: run.rootNodeId!,
            turnItemId: TurnItemId.make(`turn-item:secret-request:${prefix}`),
            label: "Deploy token",
            reason: "To deploy.",
            secretStatus: "pending",
          });
        }
        yield* eventSink.write({
          commandId: CommandId.make(`${prefix}-completed`),
          events: [
            ...(open === "question"
              ? [
                  {
                    id: EventId.make(`${prefix}-ask`),
                    type: "runtime-request.updated" as const,
                    threadId,
                    runId: run.id,
                    nodeId: run.rootNodeId!,
                    occurredAt: now,
                    payload: {
                      id: RuntimeRequestId.make(`${prefix}-request`),
                      nodeId: run.rootNodeId!,
                      providerTurnId: null,
                      nativeRequestRef: null,
                      kind: "user_input" as const,
                      status: "pending" as const,
                      responseCapability: { type: "message" as const },
                      createdAt: now,
                      resolvedAt: null,
                    },
                  },
                ]
              : []),
            {
              id: EventId.make(`${prefix}-completed`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", startedAt: now, completedAt: now },
            },
          ],
        });

        const refused = yield* orchestrator
          .dispatch({
            type: `thread.${action}`,
            commandId: CommandId.make(`${prefix}-guarded`),
            threadId,
            afterRunId: run.id,
          })
          .pipe(Effect.exit);

        assert.equal(refused._tag, "Failure");
        const shell = yield* orchestrator.getThreadShell(threadId);
        assert.isNull(shell?.archivedAt);
        assert.isNull(shell?.settledOverride);
        assert.equal(shell?.pendingRuntimeRequest?.kind, "user_input");
      }),
  );

  it.effect("settles past held automatic messages but preserves a held user queue", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("runtime-layer-settle-automatic-queued");

      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("settle-automatic-create"),
        threadId,
        projectId: ProjectId.make("settle-automatic-project"),
        title: "Settle automatic queued",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: "/tmp/runtime-layer-settle-automatic",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("settle-automatic-active"),
        threadId,
        messageId: MessageId.make("settle-automatic-active"),
        text: "Active",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      const queueMessage = (id: string, sender: "notification" | "agent" | "scheduled" | "user") =>
        orchestrator.dispatch({
          type: "message.dispatch",
          ...(
            {
              notification: {
                createdBy: "agent",
                creationSource: "provider",
                notification: {
                  source: { kind: "background_task" },
                  outcome: "updated",
                  summary: "Background activity updated",
                },
              },
              agent: {
                createdBy: "agent",
                creationSource: "mcp",
                senderThreadId: ThreadId.make("settle-automatic-sender"),
              },
              scheduled: {
                createdBy: "user",
                creationSource: "web",
                scheduledTaskId: ScheduledTaskId.make("settle-automatic-schedule"),
              },
              user: { createdBy: "user", creationSource: "web" },
            } as const
          )[sender],
          commandId: CommandId.make(id),
          threadId,
          messageId: MessageId.make(id),
          text: id,
          attachments: [],
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
        });
      yield* queueMessage("settle-automatic-notification", "notification");
      yield* queueMessage("settle-automatic-agent", "agent");
      yield* queueMessage("settle-automatic-scheduled", "scheduled");

      // Simulate a restart: the active run ends and recovery holds the queue.
      const holdQueueAfterRestart = (commandId: string) =>
        Effect.gen(function* () {
          const projection = yield* orchestrator.getThreadProjection(threadId);
          const now = yield* DateTime.now;
          yield* eventSink.commitCommand({
            commandId: CommandId.make(commandId),
            threadId,
            commandType: "provider-runtime.reconcile",
            acceptedAt: now,
            events: projection.runs
              .filter((run) => run.status === "starting" || run.status === "queued")
              .map((run) => ({
                id: EventId.make(`${commandId}:${run.id}`),
                type: "run.updated" as const,
                threadId,
                runId: run.id,
                occurredAt: now,
                payload:
                  run.status === "queued"
                    ? { ...run, queueHeld: true }
                    : { ...run, status: "cancelled" as const, completedAt: now },
              })),
            effects: [],
          });
        });
      yield* holdQueueAfterRestart("settle-automatic-restart");

      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("settle-automatic-settle"),
        threadId,
      });
      const settled = yield* orchestrator.getThreadProjection(threadId);
      assert.isNotNull(settled.thread.settledAt);
      assert.isTrue(settled.runs.every((run) => run.status === "cancelled"));

      // A held message the user typed still blocks settling.
      yield* orchestrator.dispatch({
        type: "thread.unsettle",
        commandId: CommandId.make("settle-automatic-unsettle"),
        threadId,
        reason: "user",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("settle-automatic-active-2"),
        threadId,
        messageId: MessageId.make("settle-automatic-active-2"),
        text: "Active again",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* queueMessage("settle-automatic-user-queued", "user");
      yield* queueMessage("settle-automatic-agent-queued-2", "agent");
      yield* holdQueueAfterRestart("settle-automatic-restart-2");
      const error = yield* orchestrator
        .dispatch({
          type: "thread.settle",
          commandId: CommandId.make("settle-automatic-settle-2"),
          threadId,
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "OrchestratorDispatchError");
      assert.equal(
        error.cause,
        `Thread ${threadId} has a queued message. Send it or remove it from the queue before settling.`,
      );
      const blocked = yield* orchestrator.getThreadProjection(threadId);
      assert.isNull(blocked.thread.settledAt);
      assert.deepEqual(
        blocked.runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
        ["settle-automatic-user-queued", "settle-automatic-agent-queued-2"],
      );
    }),
  );

  it.effect.each([false, true])(
    "starts the queue before a send that arrives as the active run ends (worktree failed: %s)",
    (worktreeFailed) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
        const threadId = ThreadId.make(`runtime-layer-send-after-run-end-${worktreeFailed}`);
        const messageId = (key: string) => MessageId.make(`${threadId}:${key}`);
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make(`${threadId}:project`),
          title: "Send after run end",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        const dispatch = (key: string, start: boolean) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "agent",
            creationSource: "server",
            commandId: CommandId.make(`${threadId}:message:${key}`),
            threadId,
            messageId: messageId(key),
            text: key,
            attachments: [],
            modelSelection,
            dispatchMode: { type: start ? "start_immediately" : "queue_after_active" },
          });
        const runFor = (key: string) =>
          Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) => {
            const run = runs.find((candidate) => candidate.userMessageId === messageId(key));
            assert.isDefined(run);
            return run;
          });
        yield* dispatch("active", true);
        yield* dispatch("queued", false);
        const active = yield* runFor("active");
        assert.equal((yield* runFor("queued")).status, "queued");

        // Hold the run-end handler before it takes the thread lock, as a busy handler stream
        // does, then let it run once and signal when its queue release has finished.
        const handlerHeld = yield* Deferred.make<void>();
        const releaseHandler = yield* Deferred.make<void>();
        const releaseAttempted = yield* Deferred.make<void>();
        let lockCalls = 0;
        let armed = false;
        const withLock = executor.withLock;
        const observeLock: ThreadCommandExecutor.ThreadCommandExecutor["Service"]["withLock"] = (
          key,
          effect,
        ) => {
          if (key !== threadId || !armed) return withLock(key, effect);
          lockCalls += 1;
          if (lockCalls === 1) {
            return Deferred.succeed(handlerHeld, undefined).pipe(
              Effect.andThen(Deferred.await(releaseHandler)),
              Effect.andThen(withLock(key, effect)),
            );
          }
          if (lockCalls === 3) {
            return withLock(key, effect).pipe(
              Effect.ensuring(Deferred.succeed(releaseAttempted, undefined)),
            );
          }
          return withLock(key, effect);
        };
        const lockSpy = vi.spyOn(executor, "withLock").mockImplementation(observeLock);
        yield* Effect.gen(function* () {
          armed = true;
          const now = yield* DateTime.now;
          const { thread } = yield* orchestrator.getThreadProjection(threadId);
          yield* eventSink.write({
            events: [
              // A failed worktree setup leaves the thread without its worktree.
              ...(worktreeFailed
                ? [
                    {
                      id: EventId.make(`${threadId}:worktree-missing`),
                      type: "thread.metadata-updated" as const,
                      threadId,
                      occurredAt: now,
                      payload: { ...thread, worktreePath: null },
                    },
                  ]
                : []),
              {
                id: EventId.make(`${threadId}:active:completed`),
                type: "run.updated",
                threadId,
                runId: active.id,
                ...(active.rootNodeId === null ? {} : { nodeId: active.rootNodeId }),
                providerInstanceId: active.providerInstanceId,
                occurredAt: now,
                payload: worktreeFailed
                  ? {
                      ...active,
                      status: "failed",
                      workspacePreparation: { type: "worktree", baseRef: "main" },
                      startedAt: now,
                      completedAt: now,
                    }
                  : { ...active, status: "completed", startedAt: now, completedAt: now },
              },
            ],
          });
          yield* Deferred.await(handlerHeld);
          yield* dispatch("newer", !worktreeFailed);
          // The thread is idle but has a queue, so the newer send waits behind it.
          assert.equal((yield* runFor("newer")).status, "queued");

          yield* Deferred.succeed(releaseHandler, undefined);
          yield* Deferred.await(releaseAttempted);
          const queued = yield* runFor("queued");
          if (worktreeFailed) {
            // Without a worktree the queue stays held instead of running in the project checkout.
            assert.equal(queued.status, "queued");
            assert.isTrue(queued.queueHeld);
          } else {
            assert.notEqual(queued.status, "queued");
          }
        }).pipe(Effect.ensuring(Effect.sync(() => lockSpy.mockRestore())));
      }),
  );

  // regression: #37412 one thread's busy lock held up every other thread's run-end reaction
  it.effect("starts an idle thread's queued run while another thread's lock is busy", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const now = yield* DateTime.now;
      const startRun = Effect.fnUntraced(function* (threadId: ThreadId) {
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make("runtime-run-end-isolation-project"),
          title: threadId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:first`),
          threadId,
          messageId: MessageId.make(`${threadId}:first`),
          text: "Start work.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        yield* eventSink.write({
          commandId: CommandId.make(`${threadId}:running`),
          events: [
            {
              id: EventId.make(`${threadId}:running-event`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "running", startedAt: now },
            },
          ],
        });
        return run;
      });
      const endRun = (run: OrchestrationV2Run) =>
        eventSink.write({
          commandId: CommandId.make(`${run.threadId}:completed`),
          events: [
            {
              id: EventId.make(`${run.threadId}:completed-event`),
              type: "run.updated",
              threadId: run.threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", startedAt: now, completedAt: now },
            },
          ],
        });
      const busyThreadId = ThreadId.make("runtime-run-end-isolation-busy");
      const idleThreadId = ThreadId.make("runtime-run-end-isolation-idle");
      const busyRun = yield* startRun(busyThreadId);
      const idleRun = yield* startRun(idleThreadId);
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${idleThreadId}:queue`),
        threadId: idleThreadId,
        messageId: MessageId.make(`${idleThreadId}:queued`),
        text: "Run this after the current turn.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
      const queuedRun = (yield* orchestrator.getThreadProjection(idleThreadId)).runs.find(
        (run) => run.status === "queued",
      );
      assert.isDefined(queuedRun);

      const order: string[] = [];
      const queuedRunStarted = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === queuedRun.id &&
            event.payload.status !== "queued",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.andThen(Effect.sync(() => order.push("idle thread's queued run started"))),
        Effect.forkScoped,
      );
      // Stands in for a long send or delegated bookkeeping holding the busy thread's lock.
      const lockHeld = yield* Deferred.make<void>();
      const busyLock = yield* executor
        .withLock(
          busyThreadId,
          Deferred.succeed(lockHeld, undefined).pipe(
            Effect.andThen(Effect.sleep("1 minute")),
            Effect.andThen(Effect.sync(() => order.push("busy thread's lock released"))),
          ),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(lockHeld);

      yield* endRun(busyRun);
      yield* endRun(idleRun);
      yield* TestClock.adjust("1 minute");
      yield* Fiber.join(busyLock);
      yield* Fiber.join(queuedRunStarted);

      assert.deepEqual(order, ["idle thread's queued run started", "busy thread's lock released"]);
    }),
  );

  it.effect("cancels queued work when a thread is archived", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-layer-archive-queued-thread");

      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-archive-queued-create"),
        threadId,
        projectId: ProjectId.make("runtime-layer-archive-queued-project"),
        title: "Archive queued work",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: "/tmp/runtime-layer-archive-queued",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-archive-queued-active-message"),
        threadId,
        messageId: MessageId.make("runtime-layer-archive-queued-active-message"),
        text: "Keep the provider occupied.",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-archive-queued-next-message"),
        threadId,
        messageId: MessageId.make("runtime-layer-archive-queued-next-message"),
        text: "Do not run this after archive.",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "queue_after_active" },
      });

      const beforeArchive = yield* orchestrator.getThreadProjection(threadId);
      const activeRun = beforeArchive.runs.find((run) => run.status === "starting");
      const queuedRun = beforeArchive.runs.find((run) => run.status === "queued");
      assert.isDefined(activeRun);
      assert.isDefined(queuedRun);

      // A chat that looked idle to another agent can start before its archive is dispatched.
      const racingArchive = {
        type: "thread.archive",
        creationSource: "mcp",
        commandId: CommandId.make("runtime-layer-archive-racing-agent"),
        threadId,
      } as const;
      const refused = yield* orchestrator.dispatch(racingArchive).pipe(Effect.flip);
      assert.include(String(refused.cause), "has more work");
      assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.archivedAt);

      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("runtime-layer-archive-queued-archive"),
        threadId,
      });

      const archived = yield* orchestrator.getThreadProjection(threadId);
      assert.isNotNull(archived.thread.archivedAt);
      assert.equal(archived.runs.find((run) => run.id === queuedRun.id)?.status, "cancelled");
      assert.equal(
        archived.attempts.find((attempt) => attempt.runId === queuedRun.id)?.status,
        "cancelled",
      );
      assert.equal(archived.nodes.find((node) => node.runId === queuedRun.id)?.status, "cancelled");
      assert.equal(yield* orchestrator.resumeQueuedRuns, 0);

      const promoteError = yield* orchestrator
        .dispatch({
          type: "queued-message.promote-to-steer",
          commandId: CommandId.make("runtime-layer-archive-queued-promote"),
          threadId,
          queuedRunId: queuedRun.id,
          targetRunId: activeRun.id,
        })
        .pipe(Effect.flip);
      assert.equal(promoteError._tag, "OrchestratorDispatchError");

      const afterPromotion = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(afterPromotion.runs.find((run) => run.id === queuedRun.id)?.status, "cancelled");
    }),
  );

  it.effect(
    "unarchiving brings back the messages that waited for the user, held and in order",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("unarchive-queued-thread");
        const send = (
          id: string,
          text: string,
          type: "start_immediately" | "queue_after_active",
          sender: object = {},
        ) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`unarchive-queued-${id}`),
            threadId,
            messageId: MessageId.make(`unarchive-queued-${id}`),
            text,
            attachments: [],
            modelSelection,
            dispatchMode: { type },
            ...sender,
          });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("unarchive-queued-create"),
          threadId,
          projectId: ProjectId.make("unarchive-queued-project"),
          title: "Unarchive queued work",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: "/tmp/unarchive-queued",
        });
        yield* send("active", "Keep the provider occupied.", "start_immediately");
        yield* send("first", "First.", "queue_after_active");
        yield* send("removed", "Removed by the user.", "queue_after_active");
        yield* send("agent", "From another chat.", "queue_after_active", {
          createdBy: "agent",
          creationSource: "mcp",
          senderThreadId: ThreadId.make("unarchive-queued-sender"),
        });
        yield* send("second", "Second.", "queue_after_active");
        const queue = orchestrator.getThreadProjection(threadId).pipe(
          Effect.map((projection) => ({
            projection,
            texts: queuedRunsInDeliveryOrder(projection).map(
              (run) => projection.messages.find(({ id }) => id === run.userMessageId)?.text,
            ),
            run: (id: string) =>
              projection.runs.find(
                ({ userMessageId }) => userMessageId === `unarchive-queued-${id}`,
              )!,
          })),
        );
        const before = yield* queue;
        yield* orchestrator.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make("unarchive-queued-remove"),
          threadId,
          runId: before.run("removed").id,
        });
        yield* orchestrator.dispatch({
          type: "queued-run.reorder",
          commandId: CommandId.make("unarchive-queued-reorder"),
          threadId,
          runId: before.run("second").id,
          beforeRunId: before.run("first").id,
        });
        assert.deepEqual((yield* queue).texts, ["Second.", "First.", "From another chat."]);

        // First in the same millisecond as Remove, twice later, then after a clock correction.
        for (const round of [0, 1, 2, 3]) {
          if (round === 1 || round === 2) yield* TestClock.adjust("1 second");
          if (round === 3)
            yield* TestClock.setTime(DateTime.toEpochMillis(yield* DateTime.now) - 60_000);
          yield* orchestrator.dispatch({
            type: "thread.archive",
            commandId: CommandId.make(`unarchive-queued-archive-${round}`),
            threadId,
          });
          assert.deepEqual((yield* queue).texts, []);
          yield* orchestrator.dispatch({
            type: "thread.unarchive",
            commandId: CommandId.make(`unarchive-queued-unarchive-${round}`),
            threadId,
          });

          const { projection, texts, run } = yield* queue;
          assert.deepEqual(texts, ["Second.", "First."]);
          for (const id of ["second", "first"]) {
            const { id: runId, queueHeld, queueHoldReason, completedAt } = run(id);
            // They wait for the user: nothing sends them by itself.
            assert.deepInclude(
              { queueHeld, queueHoldReason, completedAt },
              { queueHeld: true, queueHoldReason: { kind: "manual" }, completedAt: null },
            );
            assert.equal(
              projection.attempts.find((attempt) => attempt.runId === runId)?.status,
              "pending",
            );
            assert.equal(projection.nodes.find((node) => node.runId === runId)?.status, "pending");
          }
          assert.equal(run("removed").status, "cancelled");
          assert.equal(run("agent").status, "cancelled");
          assert.equal(yield* orchestrator.resumeQueuedRuns, 0);
        }
      }),
  );

  it.effect.each([false, true])(
    "promotes only one queued run after each terminal run (notification: %s)",
    (automatic) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make(`runtime-layer-serialized-queue-thread-${automatic}`);

        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`runtime-layer-serialized-queue-create-${automatic}`),
          threadId,
          projectId: ProjectId.make(`runtime-layer-serialized-queue-project-${automatic}`),
          title: "Serialized queue",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`runtime-layer-serialized-queue-active-${automatic}`),
          threadId,
          messageId: MessageId.make(`runtime-layer-serialized-queue-active-${automatic}`),
          text: "Active",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: automatic ? "agent" : "user",
          creationSource: automatic ? "provider" : "web",
          ...(automatic
            ? {
                notification: {
                  source: { kind: "monitor" as const },
                  outcome: "updated" as const,
                  summary: "Monitor updated",
                  detail: "Build is green",
                },
              }
            : {}),
          commandId: CommandId.make(`runtime-layer-serialized-queue-first-${automatic}`),
          threadId,
          messageId: MessageId.make(`runtime-layer-serialized-queue-first-${automatic}`),
          text: "First queued",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`runtime-layer-serialized-queue-second-${automatic}`),
          threadId,
          messageId: MessageId.make(`runtime-layer-serialized-queue-second-${automatic}`),
          text: "Second queued",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
        });

        const before = yield* orchestrator.getThreadProjection(threadId);
        const activeRun = before.runs.find((run) => run.status === "starting");
        const queuedRuns = before.runs
          .filter((run) => run.status === "queued")
          .toSorted((left, right) => left.ordinal - right.ordinal);
        const firstQueuedRun = queuedRuns[0];
        const secondQueuedRun = queuedRuns[1];
        assert.isDefined(activeRun);
        assert.isDefined(firstQueuedRun);
        assert.isDefined(secondQueuedRun);
        assert.isFalse(
          before.turnItems.some(
            (item) =>
              item.type === "user_message" &&
              (item.messageId === firstQueuedRun.userMessageId ||
                item.messageId === secondQueuedRun.userMessageId),
          ),
          "queued messages must not exist as turn items before dispatch",
        );

        const promotedRunIds = yield* Queue.unbounded<RunId>();
        const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
        yield* eventSink.stream({ threadId, afterSequence }).pipe(
          Stream.runForEach((stored) =>
            stored.event.type === "run.updated" && stored.event.payload.status === "starting"
              ? Queue.offer(promotedRunIds, stored.event.payload.id)
              : Effect.void,
          ),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        const activeCompletedAt = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`runtime-layer-serialized-queue-active-completed-${automatic}`),
              type: "run.updated",
              threadId,
              runId: activeRun.id,
              ...(activeRun.rootNodeId === null ? {} : { nodeId: activeRun.rootNodeId }),
              providerInstanceId: activeRun.providerInstanceId,
              occurredAt: activeCompletedAt,
              payload: {
                ...activeRun,
                status: "completed",
                completedAt: activeCompletedAt,
              },
            },
          ],
        });

        assert.equal(yield* Queue.take(promotedRunIds), firstQueuedRun.id);
        const afterFirstPromotion = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          afterFirstPromotion.runs.find((run) => run.id === firstQueuedRun.id)?.status,
          "starting",
        );
        assert.equal(
          afterFirstPromotion.runs.find((run) => run.id === secondQueuedRun.id)?.status,
          "queued",
        );
        const promotedMessageItem = afterFirstPromotion.turnItems.find(
          (item) =>
            item.runId === firstQueuedRun.id &&
            (item.type === "user_message" || item.type === "notification"),
        );
        assert.isDefined(promotedMessageItem);
        if (automatic) {
          assert.equal(promotedMessageItem.type, "notification");
          assert.equal(
            afterFirstPromotion.messages.find(
              (message) => message.id === firstQueuedRun.userMessageId,
            )?.text,
            "First queued",
          );
          assert.equal(
            afterFirstPromotion.messages.find(
              (message) => message.id === firstQueuedRun.userMessageId,
            )?.notification?.summary,
            "Monitor updated",
          );
          assert.isFalse(
            afterFirstPromotion.turnItems.some(
              (item) =>
                item.type === "user_message" && item.messageId === firstQueuedRun.userMessageId,
            ),
          );
        } else {
          assert.equal(promotedMessageItem.type, "user_message");
        }
        assert.isTrue(
          promotedMessageItem.startedAt !== null &&
            DateTime.toEpochMillis(promotedMessageItem.startedAt) >=
              DateTime.toEpochMillis(activeCompletedAt),
        );

        const promotedFirst = afterFirstPromotion.runs.find((run) => run.id === firstQueuedRun.id);
        assert.isDefined(promotedFirst);
        const firstCompletedAt = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`runtime-layer-serialized-queue-first-completed-${automatic}`),
              type: "run.updated",
              threadId,
              runId: promotedFirst.id,
              ...(promotedFirst.rootNodeId === null ? {} : { nodeId: promotedFirst.rootNodeId }),
              providerInstanceId: promotedFirst.providerInstanceId,
              occurredAt: firstCompletedAt,
              payload: {
                ...promotedFirst,
                status: "completed",
                completedAt: firstCompletedAt,
              },
            },
          ],
        });

        assert.equal(yield* Queue.take(promotedRunIds), secondQueuedRun.id);
        const afterSecondPromotion = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          afterSecondPromotion.runs.find((run) => run.id === firstQueuedRun.id)?.status,
          "completed",
        );
        assert.equal(
          afterSecondPromotion.runs.find((run) => run.id === secondQueuedRun.id)?.status,
          "starting",
        );
      }),
  );

  it.effect("rejects moving a queued message ahead of a queued wake notification", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("queue-reorder-ahead-of-wake");
      const messageId = (key: string) => MessageId.make(`${threadId}:${key}`);
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId: ProjectId.make(`${threadId}:project`),
        title: "Reorder ahead of a wake",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      for (const key of ["active", "wake", "queued"]) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${threadId}:message:${key}`),
          threadId,
          messageId: messageId(key),
          text: key,
          attachments: [],
          modelSelection,
          dispatchMode: { type: key === "active" ? "start_immediately" : "queue_after_active" },
          ...(key === "wake"
            ? {
                createdBy: "agent" as const,
                creationSource: "provider" as const,
                notification: {
                  source: { kind: "background_task" as const },
                  outcome: "updated" as const,
                  summary: "Background activity updated",
                },
              }
            : { createdBy: "user" as const, creationSource: "web" as const }),
        });
      }
      const before = yield* orchestrator.getThreadProjection(threadId);
      const runFor = (key: string) =>
        before.runs.find((run) => run.userMessageId === messageId(key))!;
      const rejected = yield* orchestrator
        .dispatch({
          type: "queued-run.reorder",
          commandId: CommandId.make(`${threadId}:reorder`),
          threadId,
          runId: runFor("queued").id,
          beforeRunId: runFor("wake").id,
        })
        .pipe(Effect.flip);
      assert.equal(
        rejected.cause,
        "Queued messages cannot be reordered ahead of automatic completion delivery.",
      );
      assert.deepEqual((yield* orchestrator.getThreadProjection(threadId)).runs, before.runs);
    }),
  );

  it.effect.each(["cancelled", "failed"] as const)(
    "keeps the work clock for Continue after a %s run but starts fresh for the same typed text",
    (status) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make(`work-clock:${status}`);
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make("work-clock-project"),
          title: "Work clock",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        const send = (key: string, continueWorkOfRunId?: RunId) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`${threadId}:${key}`),
            threadId,
            messageId: MessageId.make(`${threadId}:${key}`),
            text: "Continue where you left off.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "mobile",
            ...(continueWorkOfRunId === undefined ? {} : { continueWorkOfRunId }),
          });
        const now = yield* DateTime.now;
        const workStartedAt = DateTime.subtract(now, { hours: 10 });
        const latest = () =>
          Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) => runs.at(-1)!);
        const stop = (run: OrchestrationV2Run) =>
          eventSink.write({
            events: [
              {
                id: EventId.make(`${run.id}:cut`),
                type: "run.updated",
                threadId,
                runId: run.id,
                occurredAt: now,
                payload: { ...run, status, startedAt: now, workStartedAt, completedAt: now },
              },
            ],
          });
        yield* send("first");
        const source = yield* latest();
        yield* stop(source);
        yield* send("continue", source.id);
        const resumed = yield* latest();
        assert.deepEqual(resumed.workStartedAt, workStartedAt);
        yield* stop(resumed);
        yield* send("plain");
        const plain = yield* latest();
        assert.isUndefined(plain.workStartedAt);
        yield* stop(plain);
        yield* send("stale", source.id);
        assert.isUndefined((yield* latest()).workStartedAt);
      }),
  );

  it.effect(
    "refuses a second Try again while a turn is active or after the failed turn was undone",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make("runtime-layer-continue-guard-thread");
        const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make("continue-guard-project"),
          title: "Continue guard",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        const dispatchContinue = (key: string, continueWorkOfRunId?: RunId) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`${threadId}:${key}`),
            threadId,
            messageId: MessageId.make(`${threadId}:${key}`),
            text: "Continue.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            deliveryIntent: "auto",
            createdBy: "user",
            creationSource: "web",
            ...(continueWorkOfRunId === undefined ? {} : { continueWorkOfRunId }),
          });
        const now = yield* DateTime.now;
        const setStatus = (run: OrchestrationV2Run, status: OrchestrationV2Run["status"]) =>
          eventSink.write({
            events: [
              {
                id: EventId.make(`${run.id}:${status}`),
                type: "run.updated",
                threadId,
                runId: run.id,
                occurredAt: now,
                payload: { ...run, status, startedAt: now, completedAt: now },
              },
            ],
          });

        yield* dispatchContinue("first");
        const failed = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
        yield* setStatus(failed, "failed");

        // Window 1 starts the continuation; Window 2 pressing Try again for the same failed run
        // must be refused instead of steering or queueing a duplicate "Continue.".
        yield* dispatchContinue("window-1", failed.id);
        const duplicate = yield* dispatchContinue("window-2", failed.id).pipe(Effect.result);
        assert.equal(duplicate._tag, "Failure");
        const afterDuplicate = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(afterDuplicate.runs.length, 2);

        // Once the active continuation finishes and the failed turn is undone (rolled_back),
        // a stale Try again for that undone run must also be refused.
        yield* setStatus(afterDuplicate.runs.at(-1)!, "completed");
        yield* setStatus(failed, "rolled_back");
        const afterUndo = yield* dispatchContinue("stale-after-undo", failed.id).pipe(
          Effect.result,
        );
        assert.equal(afterUndo._tag, "Failure");
      }),
  );

  it.effect("starts the work clock again when you answer a secret card hours later", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("runtime-layer-secret-answer-clock");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId: ProjectId.make("runtime-layer-secret-answer-clock-project"),
        title: "Secret answer clock",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${threadId}:prompt`),
        threadId,
        messageId: MessageId.make(`${threadId}:prompt`),
        text: "Upload the preview.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const latest = () =>
        Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) => runs.at(-1)!);
      const asked = yield* latest();
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`${asked.id}:asked`),
            type: "run.updated",
            threadId,
            runId: asked.id,
            occurredAt: now,
            payload: { ...asked, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });
      yield* TestClock.adjust("3 hours");
      yield* orchestrator.dispatch(
        secretRequestAnswerCommand(threadId, {
          type: "secret-request.answered",
          turnItemId: TurnItemId.make(`${threadId}:card`),
          text: 'The user saved "Deploy key".',
        }),
      );
      const answered = yield* latest();
      assert.notEqual(answered.id, asked.id);
      assert.isUndefined(answered.workStartedAt);
    }),
  );

  it.effect("starts a wake's work clock from the run that ran before it", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("runtime-layer-wake-work-start-thread");
      const messageId = (key: string) => MessageId.make(`runtime-layer-wake-work-start-${key}`);

      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-wake-work-start-create"),
        threadId,
        projectId: ProjectId.make("runtime-layer-wake-work-start-project"),
        title: "Wake work start",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      const dispatch = (key: string, wake: boolean) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: wake ? "agent" : "user",
          creationSource: wake ? "provider" : "web",
          ...(wake
            ? {
                notification: {
                  source: { kind: "background_task" as const },
                  outcome: "updated" as const,
                  summary: "Background activity updated",
                },
              }
            : {}),
          commandId: CommandId.make(`runtime-layer-wake-work-start-${key}`),
          threadId,
          messageId: messageId(key),
          text: key,
          attachments: [],
          modelSelection,
          dispatchMode:
            key === "prompt" ? { type: "start_immediately" } : { type: "queue_after_active" },
        });
      const runFor = (key: string) =>
        Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) => {
          const run = runs.find((candidate) => candidate.userMessageId === messageId(key));
          assert.isDefined(run);
          return run;
        });
      yield* dispatch("prompt", false);
      yield* dispatch("queued", false);
      yield* dispatch("early-wake", true);
      // The early wake wins a tie on request time. Reordering the prompt
      // must not let the later wake jump ahead of it too.
      yield* orchestrator.dispatch({
        type: "queued-run.reorder",
        commandId: CommandId.make("runtime-layer-wake-work-start-reorder"),
        threadId,
        runId: (yield* runFor("queued")).id,
        beforeRunId: null,
      });
      yield* TestClock.adjust("1 second");
      yield* dispatch("late-wake", true);
      // A queued wake has no clock yet: what runs before it is still unknown.
      assert.isUndefined((yield* runFor("early-wake")).workStartedAt);

      const startedRunIds = yield* Queue.unbounded<RunId>();
      const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
      yield* eventSink.stream({ threadId, afterSequence }).pipe(
        Stream.runForEach((stored) =>
          stored.event.type === "run.updated" && stored.event.payload.status === "starting"
            ? Queue.offer(startedRunIds, stored.event.payload.id)
            : Effect.void,
        ),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;

      const now = yield* DateTime.now;
      // Runs start and settle the way the provider would report them.
      const settle = (key: string, startedAt: DateTime.Utc) =>
        Effect.gen(function* () {
          const run = yield* runFor(key);
          yield* eventSink.write({
            events: [
              {
                id: EventId.make(`runtime-layer-wake-work-start-${key}-completed`),
                type: "run.updated",
                threadId,
                runId: run.id,
                ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
                providerInstanceId: run.providerInstanceId,
                occurredAt: startedAt,
                payload: { ...run, status: "completed", startedAt, completedAt: startedAt },
              },
            ],
          });
        });
      const millis = (value: DateTime.Utc | undefined) =>
        value === undefined ? undefined : DateTime.toEpochMillis(value);

      yield* settle("prompt", now);
      assert.equal(yield* Queue.take(startedRunIds), (yield* runFor("early-wake")).id);
      assert.equal(millis((yield* runFor("early-wake")).workStartedAt), millis(now));

      yield* settle("early-wake", DateTime.add(now, { seconds: 1 }));
      assert.equal(yield* Queue.take(startedRunIds), (yield* runFor("queued")).id);
      assert.isUndefined((yield* runFor("queued")).workStartedAt);

      // The queued prompt starts long after it was requested; the wake after it
      // counts from that start, not from the request.
      const queuedStartedAt = DateTime.add(now, { minutes: 10 });
      yield* settle("queued", queuedStartedAt);
      assert.equal(yield* Queue.take(startedRunIds), (yield* runFor("late-wake")).id);
      assert.equal(millis((yield* runFor("late-wake")).workStartedAt), millis(queuedStartedAt));

      // Runs sort in the order they started, including after a wake that ran ahead.
      const ordinals = yield* Effect.forEach(
        ["prompt", "early-wake", "queued", "late-wake"],
        (key) => Effect.map(runFor(key), (run) => run.ordinal),
      );
      assert.deepEqual(
        ordinals,
        ordinals.toSorted((left, right) => left - right),
      );
    }),
  );

  it.effect.each(["usage_limit", "provider_error"] as const)(
    "handles a queued message after a %s failure",
    (failureClass) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make(`runtime-layer-failed-queue-${failureClass}`);

        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make(`${threadId}:project`),
          title: "Failed queue",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        for (const index of [0, 1]) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${threadId}:message:${index}`),
            threadId,
            messageId: MessageId.make(`${threadId}:message:${index}`),
            text: index === 0 ? "Active" : "Queued",
            attachments: [],
            modelSelection,
            dispatchMode: { type: index === 0 ? "start_immediately" : "queue_after_active" },
          });
        }

        const before = yield* orchestrator.getThreadProjection(threadId);
        const activeRun = before.runs.find((run) => run.status === "starting");
        const queuedRun = before.runs.find((run) => run.status === "queued");
        assert.isDefined(activeRun);
        assert.isDefined(queuedRun);
        assert.isNotNull(activeRun.rootNodeId);

        const promotedRunIds = yield* Queue.unbounded<RunId>();
        const heldRunIds = yield* Queue.unbounded<RunId>();
        const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
        yield* eventSink.stream({ threadId, afterSequence }).pipe(
          Stream.runForEach((stored) =>
            stored.event.type !== "run.updated"
              ? Effect.void
              : stored.event.payload.status === "starting"
                ? Queue.offer(promotedRunIds, stored.event.payload.id)
                : stored.event.payload.queueHeld === true
                  ? Queue.offer(heldRunIds, stored.event.payload.id)
                  : Effect.void,
          ),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`${threadId}:error`),
              type: "turn-item.updated",
              threadId,
              runId: activeRun.id,
              nodeId: activeRun.rootNodeId,
              providerInstanceId: activeRun.providerInstanceId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(`${threadId}:error`),
                type: "error",
                threadId,
                runId: activeRun.id,
                nodeId: activeRun.rootNodeId,
                providerThreadId: activeRun.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                status: "failed",
                title: "Provider failure",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                failure: {
                  class: failureClass,
                  message: "Provider failed.",
                  code: "provider_failed",
                  retryable: null,
                  ...(failureClass === "usage_limit"
                    ? { resetAt: DateTime.formatIso(DateTime.add(now, { hours: 1 })) }
                    : {}),
                },
              },
            },
            {
              id: EventId.make(`${threadId}:failed`),
              type: "run.updated",
              threadId,
              runId: activeRun.id,
              nodeId: activeRun.rootNodeId,
              providerInstanceId: activeRun.providerInstanceId,
              occurredAt: now,
              payload: { ...activeRun, status: "failed", completedAt: now },
            },
          ],
        });

        if (failureClass === "provider_error") {
          assert.equal(yield* Queue.take(heldRunIds), queuedRun.id);
          const held = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(held.runs.find((run) => run.id === queuedRun.id)?.status, "queued");
          yield* orchestrator.dispatch({
            type: "queue.resume",
            commandId: CommandId.make(`${threadId}:resume`),
            threadId,
          });
          assert.equal(yield* Queue.take(promotedRunIds), queuedRun.id);
          return;
        }
        yield* orchestrator.resumeQueuedRuns;
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(after.runs.find((run) => run.id === queuedRun.id)?.status, "queued");
        assert.isFalse(after.turnItems.some((item) => item.runId === queuedRun.id));
        const shell = (yield* orchestrator.getShellSnapshot()).threads.find(
          (thread) => thread.id === threadId,
        );
        assert.equal(shell?.latestRunId, activeRun.id);
        assert.equal(shell?.status, "failed");
        assert.equal(shell?.lastErrorClass, "usage_limit");
      }),
  );

  it.effect("marks a legacy pending queued user message completed when its run starts", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("runtime-layer-legacy-pending-queued-message");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId: ProjectId.make(`${threadId}:project`),
        title: "Legacy pending queued message",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      for (const [index, text] of ["Active", "Queued"].entries()) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:message:${index}`),
          threadId,
          messageId: MessageId.make(`${threadId}:message:${index}`),
          text,
          attachments: [],
          modelSelection,
          dispatchMode: { type: index === 0 ? "start_immediately" : "queue_after_active" },
        });
      }
      const before = yield* orchestrator.getThreadProjection(threadId);
      const activeRun = before.runs[0]!;
      const queuedRun = before.runs[1]!;
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`${threadId}:legacy-pending-user-item`),
            type: "turn-item.updated",
            threadId,
            runId: queuedRun.id,
            nodeId: queuedRun.rootNodeId ?? undefined,
            providerInstanceId: queuedRun.providerInstanceId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make(`${threadId}:legacy-pending-user-item`),
              threadId,
              runId: queuedRun.id,
              nodeId: queuedRun.rootNodeId,
              providerThreadId: queuedRun.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 41,
              status: "pending",
              title: null,
              startedAt: null,
              completedAt: null,
              updatedAt: now,
              type: "user_message",
              messageId: queuedRun.userMessageId,
              inputIntent: "queued_turn",
              text: "Queued",
              attachments: [],
              createdBy: "user",
              creationSource: "web",
            },
          },
          {
            id: EventId.make(`${threadId}:active-completed`),
            type: "run.updated",
            threadId,
            runId: activeRun.id,
            nodeId: activeRun.rootNodeId ?? undefined,
            providerInstanceId: activeRun.providerInstanceId,
            occurredAt: now,
            payload: { ...activeRun, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make(`${threadId}:resume`),
        threadId,
      });

      const after = yield* orchestrator.getThreadProjection(threadId);
      const queuedItem = after.turnItems.find(
        (item) => item.type === "user_message" && item.messageId === queuedRun.userMessageId,
      );
      assert.equal(queuedItem?.status, "completed");
      assert.isNotNull(queuedItem?.startedAt);
      assert.isNotNull(queuedItem?.completedAt);
    }),
  );

  it.effect.each([false, true] as const)(
    "terminalizes a legacy pending user item when its queued run is cancelled (retain: %s)",
    (retainMessage) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make(
          `runtime-layer-legacy-cancelled-queued-message:${retainMessage}`,
        );
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make(`${threadId}:project`),
          title: "Legacy cancelled queued message",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        for (const [index, text] of ["Active", "Queued"].entries()) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${threadId}:message:${index}`),
            threadId,
            messageId: MessageId.make(`${threadId}:message:${index}`),
            text,
            attachments: [],
            modelSelection,
            dispatchMode: { type: index === 0 ? "start_immediately" : "queue_after_active" },
          });
        }
        const before = yield* orchestrator.getThreadProjection(threadId);
        const queuedRun = before.runs[1]!;
        const now = yield* DateTime.now;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`${threadId}:legacy-pending-user-item`),
              type: "turn-item.updated",
              threadId,
              runId: queuedRun.id,
              nodeId: queuedRun.rootNodeId ?? undefined,
              providerInstanceId: queuedRun.providerInstanceId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(`${threadId}:legacy-pending-user-item`),
                threadId,
                runId: queuedRun.id,
                nodeId: queuedRun.rootNodeId,
                providerThreadId: queuedRun.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 41,
                status: "pending",
                title: null,
                startedAt: null,
                completedAt: null,
                updatedAt: now,
                type: "user_message",
                messageId: queuedRun.userMessageId,
                inputIntent: "queued_turn",
                text: "Queued",
                attachments: [],
                createdBy: "user",
                creationSource: "web",
              },
            },
          ],
        });
        yield* orchestrator.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make(`${threadId}:cancel`),
          threadId,
          runId: queuedRun.id,
          ...(retainMessage ? { retainMessage: true as const } : {}),
        });

        const after = yield* orchestrator.getThreadProjection(threadId);
        const queuedItem = after.turnItems.find(
          (item) => item.type === "user_message" && item.messageId === queuedRun.userMessageId,
        );
        assert.equal(queuedItem?.status, retainMessage ? "completed" : "cancelled");
        assert.isNotNull(queuedItem?.completedAt);
        assert.equal(
          after.visibleTurnItems.some((row) => row.item.id === queuedItem?.id),
          retainMessage,
        );
      }),
  );

  it.effect("keeps the queue after a user interrupts the active run", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-layer-interrupted-queue");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId: ProjectId.make(`${threadId}:project`),
        title: "Interrupted queue",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      for (const [index, text] of ["Active", "Queued"].entries()) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:message:${index}`),
          threadId,
          messageId: MessageId.make(`${threadId}:message:${index}`),
          text,
          attachments: [],
          modelSelection,
          dispatchMode: { type: index === 0 ? "start_immediately" : "queue_after_active" },
        });
      }
      const before = yield* orchestrator.getThreadProjection(threadId);
      const activeRun = before.runs[0]!;
      const queuedRun = before.runs[1]!;
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make(`${threadId}:interrupt`),
        threadId,
        runId: activeRun.id,
        holdQueue: true,
      });

      yield* orchestrator.resumeQueuedRuns;
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(after.runs.find((run) => run.id === activeRun.id)?.status, "interrupted");
      assert.equal(after.runs.find((run) => run.id === queuedRun.id)?.status, "queued");
      assert.isTrue(after.runs.find((run) => run.id === queuedRun.id)?.queueHeld);
      assert.isFalse(after.turnItems.some((item) => item.runId === queuedRun.id));
    }),
  );

  it.effect("places held queued messages after a continuation that started first", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("runtime-layer-continuation-before-queue");
      const messageId = (key: string) => MessageId.make(`${threadId}:${key}`);
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${threadId}:create`),
        threadId,
        projectId: ProjectId.make(`${threadId}:project`),
        title: "Continuation before queue",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
      });
      const dispatch = (key: string, start: boolean) =>
        orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:message:${key}`),
          threadId,
          messageId: messageId(key),
          text: key,
          attachments: [],
          modelSelection,
          dispatchMode: { type: start ? "start_immediately" : "queue_after_active" },
        });
      const runFor = (key: string) =>
        Effect.map(orchestrator.getThreadProjection(threadId), ({ runs }) => {
          const run = runs.find((candidate) => candidate.userMessageId === messageId(key));
          assert.isDefined(run);
          return run;
        });
      yield* dispatch("active", true);
      yield* dispatch("first-queued", false);
      yield* dispatch("second-queued", false);
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make(`${threadId}:interrupt`),
        threadId,
        runId: (yield* runFor("active")).id,
        holdQueue: true,
      });
      // The continuation starts while the older messages wait in the held queue.
      yield* dispatch("continue", true);
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make(`${threadId}:resume`),
        threadId,
      });

      const startedRunIds = yield* Queue.unbounded<RunId>();
      const afterSequence = yield* orchestrator.getThreadEventSequence(threadId);
      yield* eventSink.stream({ threadId, afterSequence }).pipe(
        Stream.runForEach((stored) =>
          stored.event.type === "run.updated" && stored.event.payload.status === "starting"
            ? Queue.offer(startedRunIds, stored.event.payload.id)
            : Effect.void,
        ),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;
      const complete = (key: string) =>
        Effect.gen(function* () {
          const run = yield* runFor(key);
          const now = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              {
                id: EventId.make(`${threadId}:${key}:completed`),
                type: "run.updated",
                threadId,
                runId: run.id,
                ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: { ...run, status: "completed", startedAt: now, completedAt: now },
              },
            ],
          });
        });

      yield* complete("continue");
      assert.equal(yield* Queue.take(startedRunIds), (yield* runFor("first-queued")).id);
      yield* complete("first-queued");
      assert.equal(yield* Queue.take(startedRunIds), (yield* runFor("second-queued")).id);

      const keys = ["active", "continue", "first-queued", "second-queued"];
      const runs = yield* Effect.forEach(keys, runFor);
      const ordinals = runs.map((run) => run.ordinal);
      assert.deepEqual(
        ordinals,
        ordinals.toSorted((left, right) => left - right),
      );
      const { turnItems } = yield* orchestrator.getThreadProjection(threadId);
      const userItems = turnItems.filter((item) => item.type === "user_message");
      assert.deepEqual(
        userItems.map((item) => item.messageId),
        keys.map(messageId),
      );
    }),
  );

  it.effect.each(["startup", "shutdown"] as const)(
    "preserves and holds queued messages across %s until explicitly resumed",
    (trigger) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const recovery = yield* ProviderRuntimeRecoveryService.ProviderRuntimeRecoveryService;
        const threadId = ThreadId.make(`queue-hold-${trigger}`);
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make(`${threadId}:project`),
          title: "Recover queue",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        for (const [index, text] of ["Active", "First queued", "Second queued"].entries()) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${threadId}:message:${index}`),
            threadId,
            messageId: MessageId.make(`${threadId}:message:${index}`),
            text,
            attachments: [],
            modelSelection,
            dispatchMode: { type: index === 0 ? "start_immediately" : "queue_after_active" },
          });
        }
        const before = yield* orchestrator.getThreadProjection(threadId);
        const queued = before.runs.filter((run) => run.status === "queued");
        assert.equal(queued.length, 2);
        yield* recovery.reconcile(trigger);
        // A second boot must preserve the hold, even when only queued work remains.
        yield* recovery.reconcile("startup");
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        assert.isTrue((yield* maintenance.rebuild).valid);
        // Other threads' queued server wakes may resume; this user's messages stay held.
        yield* orchestrator.resumeQueuedRuns;
        const held = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          held.runs.map((run) => run.status),
          ["cancelled", "queued", "queued"],
        );
        for (const run of queued) {
          assert.deepEqual(
            held.runs.find((row) => row.id === run.id),
            {
              ...run,
              queueHeld: true,
              // The turn ahead never reached its provider, so it starts over either way.
              queueHoldReason: {
                kind: "restart",
                sourceRunId: before.runs[0]!.id,
                worktreePath: process.cwd(),
                requiresWorktree: false,
              },
            },
          );
          assert.deepEqual(
            held.messages.find((row) => row.id === run.userMessageId),
            before.messages.find((row) => row.id === run.userMessageId),
          );
          assert.equal(
            held.attempts.find((row) => row.id === run.activeAttemptId)?.status,
            "pending",
          );
          assert.equal(held.nodes.find((row) => row.id === run.rootNodeId)?.status, "pending");
        }
        // Editing and reordering are allowed without releasing the hold.
        const first = queued[0]!;
        const second = queued[1]!;
        yield* orchestrator.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make(`${threadId}:edit`),
          threadId,
          runId: second.id,
          text: "Edited second message",
        });
        yield* orchestrator.dispatch({
          type: "queued-run.reorder",
          commandId: CommandId.make(`${threadId}:reorder`),
          threadId,
          runId: second.id,
          beforeRunId: first.id,
        });
        yield* orchestrator.resumeQueuedRuns;
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(threadId)).runs
            .filter((run) => run.id === first.id || run.id === second.id)
            .map((run) => [run.status, run.queueHeld]),
          [
            ["queued", true],
            ["queued", true],
          ],
        );
        // The turn ahead goes on first, so the queue moves once its continuation is settled.
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* outbox.cancelUnsettled({
          threadId,
          effectTypes: ["provider-runtime.continue"],
          reason: "Declined.",
        });
        const resume = {
          type: "queue.resume" as const,
          commandId: CommandId.make(`${threadId}:resume`),
          threadId,
        };
        yield* orchestrator.dispatch(resume);
        yield* orchestrator.dispatch(resume);
        const resumed = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(resumed.runs.find((run) => run.id === second.id)?.status, "starting");
        assert.equal(resumed.runs.find((run) => run.id === first.id)?.status, "queued");
        assert.isFalse(resumed.runs.some((run) => run.status === "queued" && run.queueHeld));
        assert.equal(
          resumed.messages.find((row) => row.id === second.userMessageId)?.text,
          "Edited second message",
        );
        assert.equal(resumed.runs.length, 3, "resume retries must not duplicate messages or runs");
      }),
  );

  it.effect("keeps the queue's order and one whole text when two devices edit at once", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const key = "runtime-layer-two-devices";
      const threadId = ThreadId.make(`${key}-thread`);
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make(`${key}-create`),
        threadId,
        projectId: ProjectId.make(`${key}-project`),
        title: "Edit from two devices",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: `/tmp/${key}`,
      });
      for (const text of ["active", "first", "second", "third"]) {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${key}-${text}`),
          threadId,
          messageId: MessageId.make(`${key}-${text}`),
          text,
          attachments: [],
          modelSelection,
          dispatchMode: { type: text === "active" ? "start_immediately" : "queue_after_active" },
        });
      }
      const texts = Effect.map(orchestrator.getThreadProjection(threadId), (projection) =>
        queuedRunsInDeliveryOrder(projection).map(
          (run) => projection.messages.find((message) => message.id === run.userMessageId)!.text,
        ),
      );
      assert.deepEqual(yield* texts, ["first", "second", "third"]);
      const [first, second, third] = queuedRunsInDeliveryOrder(
        yield* orchestrator.getThreadProjection(threadId),
      );
      const edit = (runId: RunId, text: string) =>
        orchestrator.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make(`${key}-edit-${text}`),
          threadId,
          runId,
          text,
        });

      yield* Effect.all(
        [
          edit(first!.id, "first from the Mac"),
          edit(first!.id, "first from the phone"),
          edit(second!.id, "second from the phone"),
        ],
        { concurrency: "unbounded" },
      );
      const [edited, ...others] = yield* texts;
      assert.include(["first from the Mac", "first from the phone"], edited);
      assert.deepEqual(others, ["second from the phone", "third"]);

      // One device moves the message the other one is saving.
      yield* Effect.all(
        [
          edit(third!.id, "third from the Mac"),
          orchestrator.dispatch({
            type: "queued-run.reorder",
            commandId: CommandId.make(`${key}-move`),
            threadId,
            runId: third!.id,
            beforeRunId: first!.id,
          }),
          edit(first!.id, "first, saved last"),
        ],
        { concurrency: "unbounded" },
      );
      assert.deepEqual(yield* texts, [
        "third from the Mac",
        "first, saved last",
        "second from the phone",
      ]);
    }),
  );

  it.effect("edits and removes queued runs", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-layer-queued-edit-thread");

      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-queued-edit-create"),
        threadId,
        projectId: ProjectId.make("runtime-layer-queued-edit-project"),
        title: "Edit queued work",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: "/tmp/runtime-layer-queued-edit",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-queued-edit-active-message"),
        threadId,
        messageId: MessageId.make("runtime-layer-queued-edit-active-message"),
        text: "Keep the provider occupied.",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-queued-edit-queued-message"),
        threadId,
        messageId: MessageId.make("runtime-layer-queued-edit-queued-message"),
        text: "Original queued text.",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "queue_after_active" },
      });

      const before = yield* orchestrator.getThreadProjection(threadId);
      const queuedRun = before.runs.find((run) => run.status === "queued");
      assert.isDefined(queuedRun);

      yield* orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("runtime-layer-queued-edit-edit"),
        threadId,
        runId: queuedRun.id,
        text: "Updated queued text.",
      });

      const afterEdit = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        afterEdit.messages.find((message) => message.id === queuedRun.userMessageId)?.text,
        "Updated queued text.",
      );
      const editedItem = afterEdit.turnItems.find(
        (item) => item.type === "user_message" && item.messageId === queuedRun.userMessageId,
      );
      assert.isUndefined(editedItem, "editing queue state must not create a timeline turn item");

      yield* orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("runtime-layer-queued-edit-attachments"),
        threadId,
        runId: queuedRun.id,
        text: "Updated queued text with an attachment.",
        attachments: [
          {
            type: "image",
            id: "runtime-layer-queued-edit-attachment",
            name: "screenshot.png",
            mimeType: "image/png",
            sizeBytes: 128,
          },
        ],
      });
      const afterAttachmentEdit = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        afterAttachmentEdit.messages
          .find((message) => message.id === queuedRun.userMessageId)
          ?.attachments.map((attachment) => attachment.id),
        ["runtime-layer-queued-edit-attachment"],
      );

      yield* orchestrator.dispatch({
        type: "queued-run.edit",
        commandId: CommandId.make("runtime-layer-queued-edit-text-only"),
        threadId,
        runId: queuedRun.id,
        text: "Text-only edit keeps attachments.",
      });
      const afterTextOnlyEdit = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        afterTextOnlyEdit.messages
          .find((message) => message.id === queuedRun.userMessageId)
          ?.attachments.map((attachment) => attachment.id),
        ["runtime-layer-queued-edit-attachment"],
        "an edit without attachments must leave the stored attachments untouched",
      );

      const emptyEditError = yield* orchestrator
        .dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make("runtime-layer-queued-edit-empty"),
          threadId,
          runId: queuedRun.id,
          text: "   ",
        })
        .pipe(Effect.flip);
      assert.equal(emptyEditError._tag, "OrchestratorCommandRejectedError");

      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("runtime-layer-queued-edit-cancel"),
        threadId,
        runId: queuedRun.id,
      });

      const afterCancel = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(afterCancel.runs.find((run) => run.id === queuedRun.id)?.status, "cancelled");
      assert.equal(
        afterCancel.attempts.find((attempt) => attempt.runId === queuedRun.id)?.status,
        "cancelled",
      );
      assert.equal(
        afterCancel.nodes.find((node) => node.runId === queuedRun.id)?.status,
        "cancelled",
      );
      assert.isFalse(
        afterCancel.visibleTurnItems.some(
          (row) => row.item.type === "user_message" && row.item.runId === queuedRun.id,
        ),
        "removed queued message must not surface as a transcript row",
      );
      assert.equal(yield* orchestrator.resumeQueuedRuns, 0);

      const cancelAgainError = yield* orchestrator
        .dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make("runtime-layer-queued-edit-cancel-again"),
          threadId,
          runId: queuedRun.id,
        })
        .pipe(Effect.flip);
      assert.equal(cancelAgainError._tag, "OrchestratorDispatchError");
    }),
  );
});

it.layer(layerSharedApplicationDataPlaneTest)("pending provider interruption", (it) => {
  it.effect("interrupts a pending provider start without launching provider work", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const effectWorker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const projectId = ProjectId.make("runtime-layer-pending-interrupt-project");
      const threadId = ThreadId.make("runtime-layer-pending-interrupt-thread");

      yield* projects.create({
        commandId: CommandId.make("runtime-layer-pending-interrupt-project-create"),
        projectId,
        title: "Pending interrupt project",
        workspaceRoot: "/tmp/runtime-layer-pending-interrupt-project",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-pending-interrupt-create"),
        threadId,
        projectId,
        title: "Pending interrupt",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-pending-interrupt-message"),
        threadId,
        messageId: MessageId.make("runtime-layer-pending-interrupt-message"),
        text: "Do not reach the provider.",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });

      const starting = yield* orchestrator.getThreadProjection(threadId);
      const run = starting.runs[0];
      assert.isDefined(run);
      assert.equal(run.status, "starting");

      const interrupt = yield* threadManagement.interruptThread({
        projectId,
        commandId: CommandId.make("runtime-layer-pending-interrupt-command"),
        threadId,
        runId: run.id,
        reason: "Cancelled before provider start",
      });
      assert.equal(interrupt.type, "interrupt_requested");

      const interrupted = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(interrupted.runs[0]?.status, "interrupted");
      assert.equal(interrupted.attempts[0]?.status, "interrupted");
      assert.equal(
        interrupted.nodes.find((node) => node.kind === "root_turn")?.status,
        "interrupted",
      );
      assert.deepEqual(
        interrupted.turnItems.filter((item) => item.runId === run.id).map((item) => item.type),
        ["user_message", "run_interrupt_request", "run_interrupt_result"],
      );
      assert.deepEqual(interrupted.providerTurns, []);
      // Only the rollback-point capture remains; no provider turn starts.
      yield* effectWorker.drain();
      assert.deepEqual((yield* orchestrator.getThreadProjection(threadId)).providerTurns, []);
    }),
  );

  it.effect("Stop ends the row about a program that is still starting", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const projectId = ProjectId.make("runtime-layer-slow-start-project");
      const threadId = ThreadId.make("runtime-layer-slow-start-thread");
      yield* projects.create({
        commandId: CommandId.make("runtime-layer-slow-start-project-create"),
        projectId,
        title: "Slow start project",
        workspaceRoot: "/tmp/runtime-layer-slow-start-project",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-slow-start-create"),
        threadId,
        projectId,
        title: "Slow start",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-slow-start-message"),
        threadId,
        messageId: MessageId.make("runtime-layer-slow-start-message"),
        text: "Stopped while the program starts.",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      const row = slowProviderStartItem({
        run,
        rootNodeId: run.rootNodeId!,
        ordinal: 1_000_002,
        startedAt: now,
        now,
      });
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("runtime-layer-slow-start-row"),
            type: "turn-item.updated",
            threadId,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: row,
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("runtime-layer-slow-start-stop"),
        threadId,
        runId: run.id,
      });
      const { runs, turnItems } = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(runs[0]?.status, "interrupted");
      assert.equal(turnItems.find((item) => item.id === row.id)?.status, "interrupted");
    }),
  );

  it.effect("a first prompt stopped before provider start keeps a thread-start checkpoint", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadManagement = yield* ThreadManagementService.ThreadManagementService;
      const effectWorker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const projectId = ProjectId.make("runtime-layer-unsent-edit-project");
      const threadId = ThreadId.make("runtime-layer-unsent-edit-thread");

      yield* projects.create({
        commandId: CommandId.make("runtime-layer-unsent-edit-project-create"),
        projectId,
        title: "Unsent edit project",
        workspaceRoot: "/tmp/runtime-layer-unsent-edit-project",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-unsent-edit-create"),
        threadId,
        projectId,
        title: "Unsent edit",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-unsent-edit-message"),
        threadId,
        messageId: MessageId.make("runtime-layer-unsent-edit-message"),
        text: "Stopped while the provider was starting.",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      assert.equal(run.status, "starting");

      yield* threadManagement.interruptThread({
        projectId,
        commandId: CommandId.make("runtime-layer-unsent-edit-interrupt"),
        threadId,
        runId: run.id,
      });
      yield* effectWorker.drain();

      // The web offers "Edit from here" on the first prompt only when this baseline exists.
      const { checkpoints } = yield* orchestrator.getThreadProjection(threadId);
      const baseline = checkpoints.find(
        (checkpoint) => checkpoint.ordinalWithinScope === 0 && checkpoint.appRunOrdinal === null,
      );
      assert.isDefined(baseline);

      // The provider never started, so it has no conversation to rewind.
      const rollbackThread = vi.fn(() => Effect.die("no provider conversation to roll back"));
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const sessionSpy = vi.spyOn(sessions, "open").mockReturnValue(
        Effect.succeed({
          rollbackThread,
        } as unknown as ProviderAdapter.ProviderAdapterV2SessionRuntime),
      );
      yield* Effect.addFinalizer(() => Effect.sync(() => sessionSpy.mockRestore()));
      yield* orchestrator.dispatch({
        type: "checkpoint.rollback",
        commandId: CommandId.make("runtime-layer-unsent-edit-rewind"),
        threadId,
        checkpointId: baseline.id,
        scopeId: baseline.scopeId,
        restoreFiles: false,
      });
      yield* effectWorker.drain();
      const rewound = yield* orchestrator.getThreadProjection(threadId);
      assert.isNull(rewound.thread.rollbackFailure);
      assert.equal(rewound.runs[0]?.status, "rolled_back");
      assert.equal(rollbackThread.mock.calls.length, 0);
    }),
  );
});

it.layer(layerTest)("snooze queued runs", (it) => {
  it.effect.each(["notification", "delegated-completion", "user"] as const)(
    "snoozes a chat with a held %s run without touching the queue",
    (kind) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make(`snooze-queued:${kind}`);
        const snoozedUntil = "2099-07-25T09:00:00.000Z";
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${threadId}`),
          threadId,
          projectId: ProjectId.make("snooze-queued-project"),
          title: "Snooze with held queued work",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: "/tmp/snooze-queued",
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`active:${threadId}`),
          threadId,
          messageId: MessageId.make(`active:${threadId}`),
          text: "Active run",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const activeRun = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        const now = yield* DateTime.now;
        if (kind === "delegated-completion") {
          yield* eventSink.write({
            events: [
              {
                id: EventId.make(`completion:${threadId}`),
                type: "run.updated",
                threadId,
                runId: activeRun.id,
                occurredAt: now,
                payload: {
                  ...activeRun,
                  delegatedCompletion: {
                    disposition: "open",
                    nextGeneration: 2,
                    delivery: {
                      messageId: MessageId.make(`queued:${threadId}`),
                      generation: 1,
                      taskIds: [NodeId.make("snooze-queued-task")],
                    },
                  },
                },
              },
            ],
          });
        }
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`queued:${threadId}`),
          threadId,
          messageId: MessageId.make(`queued:${threadId}`),
          text: "Queued work",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
          createdBy: kind === "user" ? "user" : "agent",
          creationSource: kind === "user" ? "web" : "server",
          ...(kind === "notification"
            ? {
                notification: {
                  source: { kind: "background_task" as const },
                  outcome: "updated" as const,
                  summary: "Background activity updated",
                },
              }
            : kind === "delegated-completion"
              ? {
                  delegatedCompletion: {
                    parentRunId: activeRun.id,
                    generation: 1,
                    taskIds: [NodeId.make("snooze-queued-task")],
                  },
                }
              : {}),
        });
        // Recovery holds the queue while the thread's active run ends.
        const beforeRecovery = yield* orchestrator.getThreadProjection(threadId);
        yield* eventSink.commitCommand({
          commandId: CommandId.make(`recovery:${threadId}`),
          threadId,
          commandType: "provider-runtime.reconcile",
          acceptedAt: now,
          events: beforeRecovery.runs.map((run) => ({
            id: EventId.make(`recovery:${run.id}`),
            type: "run.updated" as const,
            threadId,
            runId: run.id,
            occurredAt: now,
            payload:
              run.status === "queued"
                ? { ...run, queueHeld: true }
                : { ...run, status: "completed" as const, completedAt: now },
          })),
          effects: [],
        });
        const beforeSnooze = yield* orchestrator.getThreadProjection(threadId);
        assert.isTrue(beforeSnooze.runs.some((run) => run.status === "queued" && run.queueHeld));
        const snooze = orchestrator.dispatch({
          type: "thread.snooze",
          commandId: CommandId.make(`snooze:${threadId}`),
          threadId,
          snoozedUntil,
        });
        // Snooze only moves a chat down and mutes it, so queued work never blocks it.
        yield* snooze;
        const snoozed = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(DateTime.formatIso(snoozed.thread.snoozedUntil!), snoozedUntil);
        assert.deepEqual(snoozed.runs, beforeSnooze.runs);
        yield* orchestrator.dispatch({
          type: "thread.unsnooze",
          commandId: CommandId.make(`unsnooze:${threadId}`),
          threadId,
          reason: "user",
        });
        const awake = yield* orchestrator.getThreadProjection(threadId);
        assert.isNull(awake.thread.snoozedUntil);
        assert.deepEqual(awake.runs, beforeSnooze.runs);
      }),
  );

  it.effect.each(["scheduled-task", "user"] as const)(
    "a %s message on a snoozed thread keeps the snooze only when automatic",
    (kind) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make(`snooze-wake:${kind}`);
        const snoozedUntil = "2099-07-25T09:00:00.000Z";
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${threadId}`),
          threadId,
          projectId: ProjectId.make("snooze-wake-project"),
          title: "Snoozed long-running thread",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: "/tmp/snooze-wake",
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "thread.snooze",
          commandId: CommandId.make(`snooze:${threadId}`),
          threadId,
          snoozedUntil,
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`wake:${threadId}`),
          threadId,
          messageId: MessageId.make(`wake:${threadId}`),
          text: "Continue",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
          ...(kind === "scheduled-task"
            ? { scheduledTaskId: ScheduledTaskId.make(`scheduled-task:${threadId}`) }
            : {}),
        });
        const thread = (yield* orchestrator.getThreadProjection(threadId)).thread;
        if (kind === "user") {
          assert.isNull(thread.snoozedUntil);
        } else {
          assert.isNotNull(thread.snoozedUntil);
          assert.equal(DateTime.formatIso(thread.snoozedUntil!), snoozedUntil);
        }
      }),
  );
});

it.layer(layerSharedApplicationDataPlaneTest)("snooze projection", (it) => {
  it.effect("carries snooze, settle and title state through the V2 shell projection", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projectId = ProjectId.make("runtime-layer-snoozed-project");
      const threadId = ThreadId.make("runtime-layer-snoozed-thread");
      const snoozedUntil = "2099-07-25T09:00:00.000Z";

      yield* projects.create({
        commandId: CommandId.make("runtime-layer-snoozed-project-create"),
        projectId,
        title: "Snoozed shell projection",
        workspaceRoot: "/tmp/runtime-layer-snoozed-project",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-snoozed-thread-create"),
        threadId,
        projectId,
        title: "New thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make("runtime-layer-snoozed-thread-snooze"),
        threadId,
        snoozedUntil,
      });

      const firstProjection = yield* orchestrator.getThreadProjection(threadId);
      const firstSnoozedAt = firstProjection.thread.snoozedAt;
      const firstUpdatedAt = firstProjection.thread.updatedAt;
      assert.isNotNull(firstSnoozedAt);

      yield* orchestrator.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make("runtime-layer-snoozed-thread-snooze-again"),
        threadId,
        snoozedUntil,
      });

      const shell = yield* orchestrator.getShellSnapshot();
      const thread = shell.threads.find((candidate) => candidate.id === threadId);
      assert.isDefined(thread);
      assert.equal(DateTime.formatIso(thread.snoozedUntil!), snoozedUntil);
      assert.deepEqual(thread.snoozedAt, firstSnoozedAt);
      assert.deepEqual(thread.updatedAt, firstUpdatedAt);

      yield* orchestrator.dispatch({
        type: "thread.unsnooze",
        commandId: CommandId.make("runtime-layer-snoozed-thread-wake"),
        threadId,
        reason: "user",
      });
      const projections = yield* ProjectionStore.ProjectionStoreV2.pipe(
        Effect.provide(ProjectionStore.layer),
      );
      const [candidate] = yield* projections.getSettlementCandidates(threadId);
      assert.deepEqual(candidate?.lastSnoozeWakeAt, yield* DateTime.now);
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("runtime-layer-snoozed-thread-settle"),
        threadId,
      });
      yield* orchestrator.dispatch({
        type: "thread.snooze",
        commandId: CommandId.make("runtime-layer-snoozed-thread-snooze-after-wake"),
        threadId,
        snoozedUntil,
      });

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-snoozed-message"),
        threadId,
        messageId: MessageId.make("runtime-layer-snoozed-message"),
        text: "Wake this thread.",
        titleSeed: "Woken thread",
        attachments: [],
        modelSelection,
        dispatchMode: { type: "start_immediately" },
      });

      const awakened = yield* orchestrator.getThreadProjection(threadId);
      assert.isNull(awakened.thread.snoozedUntil);
      assert.isNull(awakened.thread.snoozedAt);
      assert.isNull(awakened.thread.settledOverride);
      assert.isNull(awakened.thread.settledAt);
      assert.equal(awakened.thread.title, "Woken thread");
      assert.equal(
        awakened.thread.titleRegeneration?.requestId,
        CommandId.make("runtime-layer-snoozed-message"),
      );
    }),
  );

  it.effect("a chat taken out of the archive is not settled for the weeks it lay there", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("runtime-layer-unarchive-settle");
      const projectId = ProjectId.make("runtime-layer-unarchive-settle-project");
      yield* projects.create({
        commandId: CommandId.make("runtime-layer-unarchive-settle-project-create"),
        projectId,
        title: "Unarchive project",
        workspaceRoot: "/tmp/runtime-layer-unarchive-settle-project",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-unarchive-settle-create"),
        threadId,
        projectId,
        title: "An old chat",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("runtime-layer-unarchive-settle-archive"),
        threadId,
      });
      yield* TestClock.adjust("30 days");
      yield* orchestrator.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("runtime-layer-unarchive-settle-unarchive"),
        threadId,
      });
      const projections = yield* ProjectionStore.ProjectionStoreV2.pipe(
        Effect.provide(ProjectionStore.layer),
      );
      const [candidate] = yield* projections.getSettlementCandidates(threadId);
      assert.isDefined(candidate);
      const settlesAfter = (days: number) =>
        Effect.map(DateTime.now, (now) =>
          resolveAutoSettlementAt({
            // Its last turn is as old as the archive.
            thread: { ...candidate, latestRunCompletedAt: candidate.createdAt },
            pullRequest: null,
            nowMs: DateTime.toEpochMillis(now) + days * 24 * 60 * 60 * 1_000,
            autoSettleAfterDays: 3,
            autoSettleOnMerge: true,
          }),
        );
      assert.isNull(yield* settlesAfter(0));
      assert.isNull(yield* settlesAfter(2));
      assert.isNotNull(yield* settlesAfter(4));
      // It comes back to where it was: only the settling clock starts again.
      assert.isNull((yield* orchestrator.getThreadShell(threadId))?.unsettledAt ?? null);
    }),
  );
});

it.layer(layerSharedApplicationDataPlaneTest)("visited projection", (it) => {
  it.effect("a new chat counts as seen up to its start, so an answer nobody opened is unread", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projectId = ProjectId.make("runtime-layer-unopened-project");
      yield* projects.create({
        commandId: CommandId.make("runtime-layer-unopened-project-create"),
        projectId,
        title: "Unopened chats",
        workspaceRoot: "/tmp/runtime-layer-unopened-project",
      });
      const create = (
        name: string,
        creationSource: "web" | "mcp" | "server",
        remoteParent?: { environmentId: EnvironmentId; threadId: ThreadId },
      ) =>
        Effect.gen(function* () {
          const threadId = ThreadId.make(`runtime-layer-unopened-${name}`);
          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource,
            commandId: CommandId.make(`runtime-layer-unopened-${name}-create`),
            threadId,
            projectId,
            title: name,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            ...(remoteParent === undefined ? {} : { remoteParent }),
          });
          const shell = yield* orchestrator.getThreadShell(threadId);
          assert.isNotNull(shell);
          return shell!;
        });
      const chat = yield* create("background", "web");
      const seenAt = DateTime.formatIso(chat.lastVisitedAt!);
      assert.equal(seenAt, DateTime.formatIso(chat.createdAt));
      const answered = (completedAt: string) =>
        hasUnseenCompletion({
          latestRun: { status: "completed", completedAt },
          lastVisitedAt: seenAt,
        });
      assert.isTrue(answered(DateTime.formatIso(DateTime.add(chat.createdAt, { seconds: 5 }))));

      assert.isNotNull((yield* create("agent", "mcp")).lastVisitedAt);

      // A repeating schedule would fill the list, and a subagent reports to its lead.
      assert.isNull((yield* create("schedule", "server")).lastVisitedAt);
      const lead = {
        environmentId: EnvironmentId.make("elsewhere"),
        threadId: ThreadId.make("lead"),
      };
      assert.isNull((yield* create("subagent", "mcp", lead)).lastVisitedAt);
    }),
  );

  it.effect("carries the visited watermark through the V2 shell projection", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projectId = ProjectId.make("runtime-layer-visited-project");
      const threadId = ThreadId.make("runtime-layer-visited-thread");
      const visitedAt = "2026-07-24T01:00:00.000Z";

      yield* projects.create({
        commandId: CommandId.make("runtime-layer-visited-project-create"),
        projectId,
        title: "Visited shell projection",
        workspaceRoot: "/tmp/runtime-layer-visited-project",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-visited-thread-create"),
        threadId,
        projectId,
        title: "Visited thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const created = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(created.thread.lastVisitedAt, created.thread.createdAt);
      const createdUpdatedAt = created.thread.updatedAt;

      yield* TestClock.adjust("1 second");
      yield* orchestrator.dispatch({
        type: "thread.visit",
        commandId: CommandId.make("runtime-layer-visited-thread-visit"),
        threadId,
        visitedAt,
      });
      const visited = yield* orchestrator.getThreadProjection(threadId);
      assert.isNotNull(visited.thread.lastVisitedAt);
      assert.equal(DateTime.formatIso(visited.thread.lastVisitedAt!), visitedAt);
      // Visiting records read state, not activity: updatedAt must not move.
      assert.deepEqual(visited.thread.updatedAt, createdUpdatedAt);

      // Monotonic: an older watermark (a replay or a stale device) cannot
      // rewind the marker.
      yield* orchestrator.dispatch({
        type: "thread.visit",
        commandId: CommandId.make("runtime-layer-visited-thread-visit-stale"),
        threadId,
        visitedAt: "2026-07-24T00:30:00.000Z",
      });
      const afterStaleVisit = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(DateTime.formatIso(afterStaleVisit.thread.lastVisitedAt!), visitedAt);

      const shell = yield* orchestrator.getShellSnapshot();
      const thread = shell.threads.find((candidate) => candidate.id === threadId);
      assert.isDefined(thread);
      assert.equal(DateTime.formatIso(thread!.lastVisitedAt!), visitedAt);
      assert.deepEqual(thread!.updatedAt, createdUpdatedAt);

      // No completed run yet → nothing to mark unread against.
      const markUnread = yield* orchestrator
        .dispatch({
          type: "thread.mark-unread",
          commandId: CommandId.make("runtime-layer-visited-thread-mark-unread"),
          threadId,
        })
        .pipe(Effect.flip);
      assert.instanceOf(markUnread, Orchestrator.OrchestratorDispatchError);

      // A read receipt must not decode any transcript, including inherited or
      // unreadable historical rows. It only advances the thread's watermark.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items (
        turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
      ) VALUES (
        'item:visited:unreadable-history', ${threadId}, 1, 'dynamic_tool', 'completed',
        ${visitedAt}, '{broken'
      )`;
      const nextVisitedAt = "2026-07-24T02:00:00.000Z";
      yield* orchestrator.dispatch({
        type: "thread.visit",
        commandId: CommandId.make("runtime-layer-visited-without-history"),
        threadId,
        visitedAt: nextVisitedAt,
      });
      const [watermark] = yield* sql<{ readonly visited_at: string; readonly updated_at: string }>`
        SELECT json_extract(payload_json, '$.lastVisitedAt') AS visited_at, updated_at
        FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
      `;
      assert.equal(watermark!.visited_at, nextVisitedAt);
      assert.equal(watermark!.updated_at, DateTime.formatIso(createdUpdatedAt));
      const invalidVisit = yield* orchestrator
        .dispatch({
          type: "thread.visit",
          commandId: CommandId.make("runtime-layer-visited-invalid-timestamp"),
          threadId,
          visitedAt: "invalid-timestamp",
        })
        .pipe(Effect.flip);
      assert.instanceOf(invalidVisit, Orchestrator.OrchestratorDispatchError);
    }),
  );
});

it.layer(Layer.fresh(layerSharedApplicationDataPlaneTest))("compact PR events", (it) => {
  it.effect("persists only the changed PR link and replays it without losing other links", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("compact-pr-sync");
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("compact-pr-create"),
        threadId,
        projectId: ProjectId.make("compact-pr-project"),
        title: "PR sync",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const key = { host: "github.com", repository: "pingdotgg/t3code" };
      for (const number of [1, 2, 3]) {
        yield* orchestrator.dispatch({
          type: "thread.pull-request.link",
          commandId: CommandId.make(`compact-pr-link-${number}`),
          threadId,
          ...key,
          number,
          url: `https://github.com/pingdotgg/t3code/pull/${number}`,
          source: "manual",
        });
      }
      const before = yield* orchestrator.getThreadShell(threadId);
      yield* orchestrator.dispatch({
        type: "thread.pull-request-link.sync",
        commandId: CommandId.make("compact-pr-sync"),
        threadId,
        ...key,
        number: 2,
        snapshot: {
          state: "open",
          title: "Updated PR",
          headBranch: "feature/pr",
          baseBranch: "main",
          isDraft: false,
          updatedAt: null,
          syncedAt: "2026-10-13T12:00:00.000Z",
        },
        stack: {
          kind: "native",
          id: "updated",
          number: 2,
          url: "https://github.com/pingdotgg/t3code/pull/2",
          base: "main",
          layers: [],
        },
      });
      const rows = yield* sql<{ event_type: string; payload_json: string }>`
        SELECT event_type, payload_json FROM orchestration_events
        WHERE command_id = ${"compact-pr-sync"}
      `;
      assert.equal(rows.length, 1);
      assert.equal(rows[0]?.event_type, "thread.pull-request-link-updated");
      const payload = JSON.parse(rows[0]!.payload_json);
      assert.equal(payload.number, 2);
      assert.isUndefined(payload.pullRequests);
      const after = yield* orchestrator.getThreadShell(threadId);
      assert.equal(after?.pullRequests?.length, 3);
      assert.deepEqual(after?.pullRequests?.[0], before?.pullRequests?.[0]);
      assert.deepEqual(after?.pullRequests?.[2], before?.pullRequests?.[2]);
      assert.equal(after?.pullRequests?.[1]?.stack?.id, "updated");
      assert.isTrue((yield* maintenance.rebuild).valid);
      assert.deepEqual(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests,
        after?.pullRequests,
      );
      yield* maintenance.compactEventStore;
      assert.isTrue((yield* maintenance.rebuild).valid);
      assert.deepEqual(
        (yield* orchestrator.getThreadShell(threadId))?.pullRequests,
        after?.pullRequests,
      );
    }),
  );
});

it.layer(layerSharedApplicationDataPlaneTest)("chats deleted while a client was away", (it) => {
  it.effect("names a deleted chat to a client whose list is older, never an archived one", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      const id = (name: string) => ThreadId.make(`runtime-deleted-while-away:${name}`);
      for (const name of ["kept", "archived", "deleted"]) {
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${id(name)}:create`),
          threadId: id(name),
          projectId: ProjectId.make("runtime-deleted-while-away"),
          title: name,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
      }
      const { sequence: archived } = yield* orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make(`${id("archived")}:archive`),
        threadId: id("archived"),
      });
      const { sequence: deleted } = yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make(`${id("deleted")}:delete`),
        threadId: id("deleted"),
      });
      const deletedAfter = (afterSequence: number) =>
        readDeletedWhileAway({ sql, afterSequence, throughSequence: deleted }).pipe(
          Effect.map((items) => items.map((item) => "threadId" in item && item.threadId)),
        );
      assert.deepEqual(yield* deletedAfter(0), [id("deleted")]);
      assert.deepEqual(yield* deletedAfter(archived), [id("deleted")]);
      assert.deepEqual(yield* deletedAfter(deleted), []);
    }),
  );
});

it.layer(layerSharedApplicationDataPlaneTest)("shared application data plane", (it) => {
  it.effect("orders retained project transactions and V2 thread transactions in one source", () =>
    Effect.gen(function* () {
      const projects = yield* ProjectService.ProjectService;
      const applicationEvents = yield* OrchestrationEventStore.OrchestrationEventStore;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("runtime-layer-shared-project");
      const threadId = ThreadId.make("runtime-layer-shared-thread");
      const projectInput = {
        commandId: CommandId.make("runtime-layer-shared-project-create"),
        projectId,
        title: "Shared application source",
        workspaceRoot: "/tmp/runtime-layer-shared-project",
      };

      const created = yield* projects.create(projectInput);
      const retried = yield* projects.create(projectInput);
      assert.deepEqual(retried, created);

      const delivered = yield* Queue.unbounded<ApplicationStoredEvent>();
      yield* applicationEvents.streamApplicationEvents().pipe(
        Stream.take(2),
        Stream.runForEach((event) => Queue.offer(delivered, event)),
        Effect.forkScoped,
      );

      const projectEvent = yield* Queue.take(delivered);
      assert.isTrue("aggregateKind" in projectEvent && projectEvent.aggregateId === projectId);

      const threadResult = yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("runtime-layer-shared-thread-create"),
        threadId,
        projectId,
        title: "Shared thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });
      const threadEvent = yield* Queue.take(delivered);

      assert.equal(threadEvent.sequence, threadResult.sequence);
      assert.isAbove(threadEvent.sequence, projectEvent.sequence);
      assert.isTrue("aggregateKind" in projectEvent);
      assert.isTrue("event" in threadEvent);
      assert.equal((yield* projects.getById(projectId))._tag, "Some");

      const retainedReceipts = yield* sql<{
        readonly aggregate_kind: string;
        readonly aggregate_id: string;
      }>`
        SELECT aggregate_kind, aggregate_id
        FROM orchestration_command_receipts
        ORDER BY result_sequence ASC
      `;
      assert.deepEqual(retainedReceipts, [
        { aggregate_kind: "project", aggregate_id: projectId },
        { aggregate_kind: "thread", aggregate_id: threadId },
      ]);

      const retiredWrites = yield* sql<{ readonly count: number }>`
        SELECT
          (SELECT COUNT(*) FROM orchestration_v2_events) +
          (SELECT COUNT(*) FROM orchestration_v2_command_receipts) AS count
      `;
      assert.equal(retiredWrites[0]?.count, 0);
    }),
  );
});

it.layer(layerTest)("usage-limit recovery", (it) => {
  it.effect.each(["interrupted", "usage_limit"] as const)(
    "manually resumes an %s run ahead of its queued message only once",
    (reason) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const events = yield* EventSink.EventSinkV2;
        const threadId = ThreadId.make(`manual-resume:${reason}`);
        const projectId = ProjectId.make(`manual-resume:project:${reason}`);
        const now = yield* DateTime.now;
        const workStartedAt = DateTime.subtract(now, { hours: 5 });
        const createdAt = DateTime.formatIso(now);
        yield* seedProject({
          projectId,
          title: "Resume project",
          workspaceRoot: process.cwd(),
          defaultModelSelection: modelSelection,
          createdAt,
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`manual-resume:create:${reason}`),
          threadId,
          projectId,
          title: "Interrupted thread",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`manual-resume:start:${reason}`),
          threadId,
          messageId: MessageId.make(`manual-resume:start:${reason}`),
          text: "Start work.",
          attachments: [],
          dispatchMode: { type: "defer_start" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`manual-resume:queue:${reason}`),
          threadId,
          messageId: MessageId.make(`manual-resume:queue:${reason}`),
          text: "Follow up.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
        const [source, queued] = (yield* orchestrator.getThreadProjection(threadId)).runs as [
          OrchestrationV2Run,
          OrchestrationV2Run,
        ];
        // A user stop holds the queue as the run ends (thread.turn.interrupt with
        // holdQueue). Without the hold, the terminal-run worker may start the
        // queued run before the resume below, depending on fiber scheduling.
        yield* events.write({
          events: [
            {
              id: EventId.make(`manual-resume:hold:${reason}`),
              type: "run.updated",
              threadId,
              occurredAt: now,
              payload: { ...queued, queueHeld: true },
            },
            {
              id: EventId.make(`manual-resume:stop:${reason}`),
              type: "run.updated",
              threadId,
              occurredAt: now,
              payload: {
                ...source,
                status: reason === "interrupted" ? "interrupted" : "failed",
                startedAt: DateTime.subtract(now, { minutes: 2 }),
                workStartedAt,
                completedAt: now,
              },
            },
          ],
        });
        let scheduledResume: ReturnType<typeof limitRecoveryCommand> = null;
        if (reason === "usage_limit") {
          const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 1 }));
          yield* events.write({
            events: [
              {
                id: EventId.make(`manual-resume:error:${reason}`),
                type: "turn-item.updated",
                threadId,
                occurredAt: now,
                payload: {
                  id: TurnItemId.make(`manual-resume:error:${reason}`),
                  type: "error",
                  threadId,
                  runId: source.id,
                  nodeId: source.rootNodeId,
                  providerThreadId: null,
                  providerTurnId: null,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 2,
                  status: "failed",
                  title: "Usage limit reached",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                  failure: {
                    class: "usage_limit",
                    message: "Plan limit reached.",
                    code: "usageLimitExceeded",
                    retryable: null,
                    resetAt,
                  },
                },
              },
            ],
          });
          const shell = (yield* orchestrator.getShellSnapshot()).threads.find(
            (thread) => thread.id === threadId,
          )!;
          yield* orchestrator.dispatch(
            limitRecoveryCommand(shell, true, DateTime.toEpochMillis(now))!,
          );
          const armed = (yield* orchestrator.getShellSnapshot()).threads.find(
            (thread) => thread.id === threadId,
          )!;
          scheduledResume = limitRecoveryCommand(armed, true, Date.parse(resetAt));
          assert.isNotNull(scheduledResume);
        }
        const resume = (suffix: string) => ({
          type: "message.dispatch" as const,
          commandId: CommandId.make(`manual-resume:${suffix}:${reason}`),
          threadId,
          messageId: MessageId.make(`manual-resume:${suffix}:${reason}`),
          manualContinuationOfRunId: source.id,
          text: "Continue where you left off.",
          attachments: [],
          dispatchMode: { type: "start_immediately" as const },
          createdBy: "user" as const,
          creationSource: "web" as const,
        });
        yield* orchestrator.dispatch(resume("first"));
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(after.runs, 3);
        assert.equal(after.runs[1]?.status, "queued");
        assert.equal(after.runs[2]?.status, "starting");
        assert.deepEqual(after.runs[2]?.workStartedAt, workStartedAt);
        const shell = (yield* orchestrator.getShellSnapshot()).threads.find(
          (t) => t.id === threadId,
        );
        assert.deepEqual(shell?.activityRunStartedAt, workStartedAt);
        assert.equal(
          (yield* orchestrator.dispatch(resume("second")).pipe(Effect.exit))._tag,
          "Failure",
        );
        if (scheduledResume !== null) {
          yield* TestClock.adjust("1 minute");
          yield* orchestrator.dispatch(scheduledResume);
        }
        assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 3);
      }),
  );

  it.effect.each([
    "resume",
    "queued-resume",
    "cancel",
    "rearm",
    "snooze-race",
    "new-message",
    "archive",
    "unarchive-recent",
    "unarchive-old",
    "unarchive-before-armed",
    "unarchive-after-sleep",
    "unarchive-previous-request",
    "settle",
    "replacement",
    "manual-snooze",
    "manual-snooze-after-recovery",
    "invalid-snooze",
    "a sleep past the reset",
    "snooze-only",
    "snooze-resume",
    "settled",
    "cancel-resume-keep-snooze",
    "wake-preserve-resume",
    "independent-patches",
    "expired-snooze",
    "wake",
  ] as const)("guards a scheduled usage-limit continuation against %s", (scenario) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const events = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make(`recovery:${scenario}`);
      const projectId = ProjectId.make(`recovery:project:${scenario}`);
      yield* seedProject({
        projectId,
        title: "Recovery project",
        workspaceRoot: process.cwd(),
        defaultModelSelection: modelSelection,
        createdAt: DateTime.formatIso(yield* DateTime.now),
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`recovery:create:${scenario}`),
        threadId,
        projectId,
        title: "Limited thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`recovery:message:${scenario}`),
        threadId,
        messageId: MessageId.make(`recovery:message:${scenario}`),
        text: "Work on this.",
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "user",
        creationSource: "web",
      });
      if (scenario === "queued-resume") {
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`recovery:queued:${scenario}`),
          threadId,
          messageId: MessageId.make(`recovery:queued:${scenario}`),
          text: "Run after recovery.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });
      }
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const run = projection.runs[0]!;
      const now = yield* DateTime.now;
      const workStartedAt = DateTime.subtract(now, { hours: 5 });
      const resetAt =
        scenario === "invalid-snooze"
          ? "not-a-date"
          : DateTime.formatIso(DateTime.add(now, { minutes: 1 })).replace(
              "Z",
              scenario === "wake" ? "+00:00" : "Z",
            );
      yield* events.write({
        commandId: CommandId.make(`recovery:failure:${scenario}`),
        events: [
          {
            id: EventId.make(`recovery:run:${scenario}`),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: {
              ...run,
              ...(scenario === "unarchive-before-armed" || scenario === "unarchive-previous-request"
                ? { autoResumeAtLimit: true as const }
                : {}),
              status: "failed",
              startedAt: DateTime.subtract(now, { minutes: 2 }),
              workStartedAt,
              completedAt: now,
            },
          },
          {
            id: EventId.make(`recovery:error:${scenario}`),
            type: "turn-item.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make(`recovery:error:${scenario}`),
              type: "error",
              threadId,
              runId: run.id,
              nodeId: run.rootNodeId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 2,
              status: "failed",
              title: "Usage limit reached",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              failure: {
                class: "usage_limit",
                message: "Plan limit reached.",
                code: "usageLimitExceeded",
                retryable: null,
                resetAt,
              },
            },
          },
        ],
      });
      if (scenario === "queued-resume") {
        const queuedRun = projection.runs[1]!;
        yield* events.write({
          events: [
            {
              id: EventId.make("recovery:held:queued-resume"),
              type: "run.updated",
              threadId,
              runId: queuedRun.id,
              occurredAt: now,
              payload: { ...queuedRun, queueHeld: true },
            },
          ],
        });
        const resumeHeldQueue = yield* orchestrator
          .dispatch({
            type: "queue.resume",
            commandId: CommandId.make("recovery:resume-held:queued-resume"),
            threadId,
          })
          .pipe(Effect.exit);
        assert.equal(resumeHeldQueue._tag, "Failure");
        assert.isTrue((yield* orchestrator.getThreadProjection(threadId)).runs[1]?.queueHeld);
      }
      const shell = (yield* orchestrator.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      )!;
      assert.isNull(limitRecoveryCommand(shell, false, DateTime.toEpochMillis(now)));
      if (scenario.startsWith("unarchive-")) {
        const recent = scenario === "unarchive-recent";
        if (scenario === "unarchive-previous-request") {
          yield* events.write({
            events: [
              {
                id: EventId.make("recovery:previous-request"),
                type: "thread.metadata-updated",
                threadId,
                occurredAt: now,
                payload: {
                  ...projection.thread,
                  limitRecovery: {
                    runId: RunId.make("recovery:previous-run"),
                    resetAt: DateTime.formatIso(now),
                    autoResume: false,
                  },
                },
              },
            ],
          });
        } else if (recent || scenario === "unarchive-old") {
          yield* orchestrator.dispatch(
            limitRecoveryCommand(shell, true, DateTime.toEpochMillis(now))!,
          );
        }
        yield* orchestrator.dispatch({
          type: "thread.archive",
          commandId: CommandId.make(`recovery:archive:${scenario}`),
          threadId,
        });
        yield* TestClock.adjust(recent ? "24 hours" : "3 days");
        yield* orchestrator.dispatch({
          type: "thread.unarchive",
          commandId: CommandId.make(`recovery:restore:${scenario}`),
          threadId,
        });
        const restored = yield* DateTime.now;
        const reopened = (yield* orchestrator.getShellSnapshot()).threads.find(
          (entry) => entry.id === threadId,
        )!;
        const latest = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
        const recovery = limitRecoveryCommand(
          { ...reopened, ...(latest.autoResumeAtLimit ? { autoResumeAtLimit: true } : {}) },
          true,
          DateTime.toEpochMillis(restored),
          false,
          // The worker last checked just before the failure and the computer then slept.
          scenario === "unarchive-after-sleep" ? DateTime.toEpochMillis(now) - 1 : undefined,
        );
        assert.equal(recovery !== null, recent);
        if (recovery) yield* orchestrator.dispatch(recovery);
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.isNull(after.thread.archivedAt);
        assert.deepEqual(after.thread.lastSnoozeWakeAt, restored);
        assert.lengthOf(after.runs, recent ? 2 : 1);
        return;
      }
      if (scenario === "invalid-snooze") {
        const result = yield* orchestrator
          .dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("recovery:invalid-snooze"),
            threadId,
            limitRecovery: { runId: run.id, resetAt, snooze: true },
          })
          .pipe(Effect.exit);
        assert.equal(result._tag, "Failure");
        const current = yield* orchestrator.getThreadProjection(threadId);
        assert.isNull(current.thread.limitRecovery ?? null);
        assert.isNull(current.thread.snoozedUntil);
        return;
      }
      if (scenario === "a sleep past the reset") {
        yield* TestClock.adjust("2 minutes");
        const awake = DateTime.toEpochMillis(yield* DateTime.now);
        assert.isNull(limitRecoveryCommand(shell, true, awake));
        const stoppedAt = DateTime.toEpochMillis(now);
        yield* orchestrator.dispatch(
          limitRecoveryCommand(shell, true, awake, false, stoppedAt - 1_000)!,
        );
        const late = (yield* orchestrator.getShellSnapshot()).threads.find(
          (thread) => thread.id === threadId,
        )!;
        yield* orchestrator.dispatch(limitRecoveryCommand(late, true, awake)!);
        assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 2);
        return;
      }
      if (scenario === "settled") {
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("recovery:arm-before-settle:settled"),
          threadId,
          limitRecovery: { runId: run.id, resetAt, autoResume: true, snooze: true },
        });
        // A sweep can race an explicit resume even when both writes share the same timestamp.
        const armed = (yield* orchestrator.getThreadProjection(threadId)).thread;
        const automatic = yield* orchestrator
          .dispatch({
            type: "thread.auto-settle",
            commandId: CommandId.make("recovery:automatic-settle"),
            threadId,
            snapshotAt: armed.updatedAt,
          })
          .pipe(Effect.result);
        assert.equal(automatic._tag, "Failure");
        assert.isTrue(
          (yield* orchestrator.getThreadProjection(threadId)).thread.limitRecovery?.autoResume,
        );
        // Explicit settlement still cancels the resume.
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make("recovery:settle:settled"),
          threadId,
        });
        const error = yield* orchestrator
          .dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("recovery:arm:settled"),
            threadId,
            limitRecovery: { runId: run.id, resetAt, autoResume: true },
          })
          .pipe(Effect.flip);
        assert(error._tag === "OrchestratorDispatchError");
        assert.equal(error.cause, "The thread is settled. Un-settle it to resume at the reset.");
        assert.deepInclude(
          (yield* orchestrator.getThreadProjection(threadId)).thread.limitRecovery,
          {
            runId: run.id,
            autoResume: false,
            snooze: false,
          },
        );
        return;
      }
      const snooze = [
        "snooze-only",
        "manual-snooze-after-recovery",
        "snooze-resume",
        "wake",
        "cancel-resume-keep-snooze",
        "wake-preserve-resume",
      ].includes(scenario);
      const autoResume = scenario !== "snooze-only" && scenario !== "wake";
      const arm = limitRecoveryCommand(shell, autoResume, DateTime.toEpochMillis(now), snooze);
      assert.isNotNull(arm);
      yield* orchestrator.dispatch(arm!);
      let armedShell = (yield* orchestrator.getShellSnapshot()).threads.find(
        (thread) => thread.id === threadId,
      )!;
      assert.deepEqual(armedShell.limitRecovery, {
        runId: run.id,
        resetAt,
        autoResume,
        snooze,
        requestId: arm!.commandId,
      });
      if (snooze)
        assert.equal(DateTime.toEpochMillis(armedShell.snoozedUntil!), Date.parse(resetAt));
      if (scenario === "cancel-resume-keep-snooze" || scenario === "wake-preserve-resume") {
        yield* TestClock.adjust("10 seconds");
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`recovery:independent-choice:${scenario}`),
          threadId,
          limitRecovery: {
            runId: run.id,
            resetAt,
            autoResume: scenario === "wake-preserve-resume",
            snooze: scenario === "cancel-resume-keep-snooze",
          },
        });
        armedShell = (yield* orchestrator.getShellSnapshot()).threads.find(
          (thread) => thread.id === threadId,
        )!;
        if (scenario === "cancel-resume-keep-snooze") {
          assert.equal(DateTime.toEpochMillis(armedShell.snoozedUntil!), Date.parse(resetAt));
          // Failed runtime timestamps advance with metadata. Acknowledging the
          // same failed run must not turn cancellation into an early wake.
          assert.equal(
            DateTime.toEpochMillis(armedShell.snoozedAt!),
            DateTime.toEpochMillis(armedShell.updatedAt),
          );
          assert.isFalse(armedShell.limitRecovery!.autoResume);
        } else {
          assert.isNull(armedShell.snoozedUntil);
          assert.isNull(armedShell.snoozedAt);
          assert.isTrue(armedShell.limitRecovery!.autoResume);
        }
      }
      if (scenario === "independent-patches") {
        yield* TestClock.adjust("10 seconds");
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("recovery:patch-snooze"),
          threadId,
          limitRecovery: { runId: run.id, resetAt, snooze: true },
        });
        let current = yield* orchestrator.getThreadProjection(threadId);
        assert.isTrue(current.thread.limitRecovery!.autoResume);
        assert.isTrue(current.thread.limitRecovery!.snooze);
        // This is also the payload an older auto-resume-only client sends.
        yield* TestClock.adjust("10 seconds");
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("recovery:patch-cancel-resume"),
          threadId,
          limitRecovery: { runId: run.id, resetAt, autoResume: false },
        });
        current = yield* orchestrator.getThreadProjection(threadId);
        assert.isFalse(current.thread.limitRecovery!.autoResume);
        assert.isTrue(current.thread.limitRecovery!.snooze);
        assert.equal(DateTime.toEpochMillis(current.thread.snoozedUntil!), Date.parse(resetAt));
        assert.equal(
          DateTime.toEpochMillis(current.thread.snoozedAt!),
          DateTime.toEpochMillis(current.thread.updatedAt),
        );
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("recovery:patch-resume"),
          threadId,
          limitRecovery: { runId: run.id, resetAt, autoResume: true },
        });
        armedShell = (yield* orchestrator.getShellSnapshot()).threads.find(
          (thread) => thread.id === threadId,
        )!;
        assert.isTrue(armedShell.limitRecovery!.autoResume);
        assert.isTrue(armedShell.limitRecovery!.snooze);
      }
      if (scenario === "manual-snooze" || scenario === "manual-snooze-after-recovery") {
        yield* orchestrator.dispatch({
          type: "thread.snooze",
          commandId: CommandId.make(`recovery:manual-snooze:${scenario}`),
          threadId,
          snoozedUntil: resetAt,
        });
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`recovery:manual-cancel:${scenario}`),
          threadId,
          limitRecovery: { runId: run.id, resetAt, autoResume: false, snooze: false },
        });
        assert.equal(
          DateTime.toEpochMillis(
            (yield* orchestrator.getThreadProjection(threadId)).thread.snoozedUntil!,
          ),
          Date.parse(resetAt),
        );
        yield* orchestrator.dispatch({
          type: "thread.unsnooze",
          commandId: CommandId.make(`recovery:manual-wake:${scenario}`),
          threadId,
          reason: "user",
        });
        assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.snoozedUntil);
      }
      if (scenario === "wake") {
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`recovery:wake:${scenario}`),
          threadId,
          limitRecovery: { runId: run.id, resetAt, autoResume: false, snooze: false },
        });
        assert.isNull((yield* orchestrator.getThreadProjection(threadId)).thread.snoozedUntil);
      }
      assert.isNull(limitRecoveryCommand(armedShell, autoResume, DateTime.toEpochMillis(now)));
      // Turned on while the chat waits: what the setting left off is put on.
      if (scenario === "snooze-only")
        assert.isTrue(
          (
            limitRecoveryCommand(armedShell, true, DateTime.toEpochMillis(now)) as {
              limitRecovery?: { autoResume?: boolean };
            }
          ).limitRecovery?.autoResume,
        );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`recovery:early:${scenario}`),
        messageId: MessageId.make(`recovery:early:${scenario}`),
        threadId,
        usageLimitContinuationOfRunId: run.id,
        text: "Continue where you left off.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "server",
      });
      assert.lengthOf(
        (yield* orchestrator.getThreadProjection(threadId)).runs,
        scenario === "queued-resume" ? 2 : 1,
      );
      yield* TestClock.adjust("1 minute");
      const resume = limitRecoveryCommand(
        armedShell,
        true,
        DateTime.toEpochMillis(yield* DateTime.now),
      );
      if (autoResume && scenario !== "cancel-resume-keep-snooze") assert.isNotNull(resume);
      else assert.isNull(resume);
      if (scenario === "snooze-race") {
        const wakeAt = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 1 }));
        yield* orchestrator.dispatch({
          type: "thread.snooze",
          commandId: CommandId.make("recovery:raced-snooze"),
          threadId,
          snoozedUntil: wakeAt,
        });
        // Snooze only moves a chat down and mutes it: the resume runs once and the snooze stays.
        yield* orchestrator.dispatch(resume!);
        yield* orchestrator.dispatch(resume!);
        const resumed = yield* orchestrator.getThreadProjection(threadId);
        assert.lengthOf(resumed.runs, 2);
        assert.isNotNull(resumed.thread.snoozedUntil);
      }
      if (scenario === "expired-snooze") {
        const staleSnooze = yield* orchestrator
          .dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make("recovery:expired-snooze"),
            threadId,
            limitRecovery: { runId: run.id, resetAt, snooze: true },
          })
          .pipe(Effect.exit);
        assert.equal(staleSnooze._tag, "Failure");
        const current = yield* orchestrator.getThreadProjection(threadId);
        assert.isNull(current.thread.snoozedUntil);
        assert.isFalse(current.thread.limitRecovery!.snooze);
        assert.isTrue(current.thread.limitRecovery!.autoResume);
      }

      if (scenario === "cancel" || scenario === "rearm")
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`recovery:cancel:${scenario}`),
          threadId,
          limitRecovery: { runId: run.id, resetAt, autoResume: false },
        });
      if (scenario === "archive")
        yield* orchestrator.dispatch({
          type: "thread.archive",
          commandId: CommandId.make(`recovery:archive:${scenario}`),
          threadId,
        });
      if (scenario === "new-message")
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`recovery:new-message:${scenario}`),
          threadId,
          messageId: MessageId.make(`recovery:new-message:${scenario}`),
          text: "I will continue manually.",
          attachments: [],
          dispatchMode: { type: "defer_start" },
          createdBy: "user",
          creationSource: "web",
        });
      if (scenario === "settle")
        yield* orchestrator.dispatch({
          type: "thread.settle",
          commandId: CommandId.make(`recovery:settle:${scenario}`),
          threadId,
        });
      if (scenario === "replacement") {
        const current = yield* orchestrator.getThreadProjection(threadId);
        const error = current.turnItems.find((item) => item.type === "error")!;
        if (error.type !== "error") throw new Error("Expected provider error");
        yield* events.write({
          commandId: CommandId.make(`recovery:replacement:${scenario}`),
          events: [
            {
              id: EventId.make(`recovery:replacement:${scenario}`),
              type: "turn-item.updated",
              threadId,
              occurredAt: yield* DateTime.now,
              payload: {
                ...error,
                failure: {
                  ...error.failure,
                  class: "provider_error",
                  message: "A replacement failure.",
                },
              },
            },
          ],
        });
      }
      if (scenario === "rearm") {
        yield* orchestrator.dispatch(resume!);
        yield* orchestrator.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`recovery:rearm:${scenario}`),
          threadId,
          limitRecovery: { runId: run.id, resetAt, autoResume: true },
        });
        yield* orchestrator.dispatch(resume!);
        assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 1);
        const rearmedShell = (yield* orchestrator.getShellSnapshot()).threads.find(
          (thread) => thread.id === threadId,
        )!;
        const freshResume = limitRecoveryCommand(
          rearmedShell,
          true,
          DateTime.toEpochMillis(yield* DateTime.now),
        );
        assert.isNotNull(freshResume);
        assert.notEqual(freshResume!.commandId, resume!.commandId);
        yield* orchestrator.dispatch(freshResume!);
        yield* orchestrator.dispatch(freshResume!);
        assert.lengthOf((yield* orchestrator.getThreadProjection(threadId)).runs, 2);
      }
      const before = yield* orchestrator.getThreadProjection(threadId);
      if (resume !== null) {
        yield* orchestrator.dispatch(resume);
        yield* orchestrator.dispatch(resume);
      }
      const after = yield* orchestrator.getThreadProjection(threadId);
      if (scenario === "resume" || scenario === "queued-resume")
        assert.deepEqual(after.runs.at(-1)?.workStartedAt, workStartedAt);
      if (scenario === "new-message") assert.isUndefined(after.runs[1]!.workStartedAt);
      assert.lengthOf(
        after.runs,
        before.runs.length +
          (scenario === "resume" ||
          scenario === "queued-resume" ||
          scenario === "snooze-resume" ||
          scenario === "wake-preserve-resume" ||
          scenario === "independent-patches" ||
          scenario === "expired-snooze"
            ? 1
            : 0),
      );
      assert.lengthOf(
        after.messages,
        before.messages.length +
          (scenario === "resume" ||
          scenario === "queued-resume" ||
          scenario === "snooze-resume" ||
          scenario === "wake-preserve-resume" ||
          scenario === "independent-patches" ||
          scenario === "expired-snooze"
            ? 1
            : 0),
      );
      if (scenario === "queued-resume") {
        const held = after.runs[1]!;
        assert.equal(held.status, "queued");
        assert.isTrue(held.queueHeld);
        const continuation = after.runs[2]!;
        const completedAt = yield* DateTime.now;
        yield* events.write({
          events: [
            {
              id: EventId.make("recovery:continuation-completed:queued-resume"),
              type: "run.updated",
              threadId,
              runId: continuation.id,
              occurredAt: completedAt,
              payload: { ...continuation, status: "completed", completedAt },
            },
          ],
        });
        yield* orchestrator.dispatch({
          type: "queue.resume",
          commandId: CommandId.make("recovery:resume-held-after-limit:queued-resume"),
          threadId,
        });
        const resumed = yield* orchestrator.getThreadProjection(threadId);
        // The held message ran after the continuation, so it now sorts after it.
        assert.deepEqual(
          resumed.runs.map((run) => run.id),
          [run.id, continuation.id, held.id],
        );
        assert.equal(resumed.runs[2]?.status, "starting");
        assert.isFalse(resumed.runs[2]?.queueHeld);
      }
    }),
  );
});

const queueResumeDisabledInstanceProjectId = ProjectId.make(
  "project:queue-resume-disabled-instance",
);

const layerQueueResumeDisabledInstanceTest = Layer.mergeAll(
  RuntimeLayer.layer,
  RuntimeLayer.layerEventSink,
  ProjectStore.layer,
  ProjectionStore.layer,
  EffectOutbox.layer,
  ThreadCommandExecutor.layer,
).pipe(
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(layerCheckpointStoreTest),
  Layer.provide(layerServerConfig),
  Layer.provide(
    ServerSettings.layerTest({
      providerInstances: {
        [alternateInstanceId]: { driver: "codex", enabled: true },
      },
      projectSettingsOverrides: {
        [queueResumeDisabledInstanceProjectId]: {
          providerInstances: { [alternateInstanceId]: { enabled: false } },
        },
      },
    }),
  ),
  Layer.provide(layerTestProviderInstanceRegistry),
  Layer.provide(layerGitWorkflowTest),
  Layer.provide(layerProjectServiceTest),
  Layer.provide(layerPlatformTest),
);

it.layer(layerQueueResumeDisabledInstanceTest)(
  "queue.resume on a project-disabled instance",
  (it) => {
    it.effect(
      "holds a queued run instead of starting it on an instance the project turned off",
      () =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const events = yield* EventSink.EventSinkV2;
          const threadId = ThreadId.make("queue-resume-disabled-instance-thread");
          const queuedModelSelection = {
            instanceId: alternateInstanceId,
            model: "gpt-5.5",
          } satisfies ModelSelection;

          yield* orchestrator.dispatch({
            type: "thread.create",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${threadId}:create`),
            threadId,
            projectId: queueResumeDisabledInstanceProjectId,
            title: "Queue resume disabled instance",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${threadId}:message:active`),
            threadId,
            messageId: MessageId.make(`${threadId}:message:active`),
            text: "Active",
            attachments: [],
            dispatchMode: { type: "defer_start" },
          });
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`${threadId}:message:queued`),
            threadId,
            messageId: MessageId.make(`${threadId}:message:queued`),
            text: "Queued",
            attachments: [],
            modelSelection: queuedModelSelection,
            dispatchMode: { type: "queue_after_active" },
          });

          const before = yield* orchestrator.getThreadProjection(threadId);
          const activeRun = before.runs.find((run) => run.status !== "queued")!;
          const queuedRun = before.runs.find((run) => run.status === "queued")!;
          const now = yield* DateTime.now;
          // A raw event ends the active run without going through dispatch,
          // so nothing has yet tried to advance the queue onto the disabled
          // instance.
          yield* events.write({
            events: [
              {
                id: EventId.make(`${threadId}:active-completed`),
                type: "run.updated",
                threadId,
                runId: activeRun.id,
                occurredAt: now,
                payload: { ...activeRun, status: "completed", completedAt: now },
              },
            ],
          });

          yield* orchestrator.dispatch({
            type: "queue.resume",
            commandId: CommandId.make(`${threadId}:resume`),
            threadId,
          });

          const resumed = yield* orchestrator.getThreadProjection(threadId);
          const resumedQueuedRun = resumed.runs.find((run) => run.id === queuedRun.id);
          assert.equal(
            resumedQueuedRun?.status,
            "queued",
            "a disabled instance must not start the queued run",
          );
          assert.isTrue(
            resumedQueuedRun?.queueHeld,
            "a refused resume re-holds the queue instead of leaving it looking resumable",
          );
        }),
    );
  },
);

it.live(
  "an acknowledged monitor stop cannot stop a later job after the orchestrator restarts",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("monitor-stop-restart");
      const stop = {
        type: "thread.stop" as const,
        threadId,
        commandId: CommandId.make("stop-before-restart"),
      };
      const runtime = layerTestWithDatabase.pipe(
        Layer.provideMerge(
          MonitorService.layer.pipe(
            Layer.provide(layerServerConfig),
            Layer.provide(NodeServices.layer),
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const engine = yield* Orchestrator.OrchestratorV2;
        yield* engine.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("monitor-stop-restart-create"),
          threadId,
          projectId: ProjectId.make("monitor-stop-restart-project"),
          title: "Monitor",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        const monitors = yield* MonitorService.MonitorService;
        yield* monitors.start({
          threadId,
          command: "sleep 60",
          description: "Started before stop",
          cwd: process.cwd(),
          requestNamespace: "test",
        });
        yield* engine.dispatch(stop);
        assert.isEmpty(yield* monitors.list(threadId));
      }).pipe(Effect.provide(runtime));
      yield* Effect.gen(function* () {
        const engine = yield* Orchestrator.OrchestratorV2;
        const monitors = yield* MonitorService.MonitorService;
        const { monitorId } = yield* monitors.start({
          threadId,
          command: "sleep 60",
          description: "Started after restart",
          cwd: process.cwd(),
          requestNamespace: "test",
        });
        yield* engine.dispatch(stop);
        assert.deepEqual(
          (yield* monitors.list(threadId)).map((entry) => entry.monitorId),
          [monitorId],
        );
        yield* monitors.stopThread(threadId);
      }).pipe(Effect.provide(runtime));
    }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.layer(
  Layer.fresh(
    layerTest.pipe(
      Layer.provideMerge(
        MonitorService.layer.pipe(
          Layer.provide(layerServerConfig),
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
  ),
  { excludeTestServices: true },
)("app-owned monitor lifecycle", (it) => {
  it.effect.each([false, true])(
    "Stop reply keeps monitors (durable=%s) and wakes deliverable; Stop everything ends them",
    (durable) =>
      Effect.gen(function* () {
        const engine = yield* Orchestrator.OrchestratorV2;
        const monitors = yield* MonitorService.MonitorService;
        const threadId = ThreadId.make(`runtime-monitor-stop-reply:${durable}`);
        yield* engine.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make("monitor-lifecycle-project"),
          title: "Monitor",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        yield* engine.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:work`),
          threadId,
          messageId: MessageId.make(`${threadId}:work`),
          text: "Work",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        const { monitorId } = yield* monitors.start({
          threadId,
          command: "sleep 60",
          durable,
          description: "Waiting",
          cwd: process.cwd(),
          requestNamespace: "test",
        });
        const messageId = MessageId.make(`message:monitor:0:${monitorId}:1`);
        yield* engine.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "server",
          commandId: CommandId.make(`${threadId}:output`),
          threadId,
          messageId,
          text: "Update",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          notification: {
            source: { kind: "monitor" },
            outcome: "updated",
            summary: "Waiting: output",
          },
        });
        const run = (yield* engine.getThreadProjection(threadId)).runs[0]!;
        yield* engine.dispatch({
          type: "run.interrupt",
          commandId: CommandId.make(`${threadId}:reply`),
          threadId,
          runId: run.id,
          keepHelpers: true,
          holdQueue: true,
        });
        assert.lengthOf(yield* monitors.list(threadId), 1);
        assert.isTrue(monitors.canDeliver({ threadId, generation: 0 }));
        const wake = (yield* engine.getThreadProjection(threadId)).runs.find(
          (row) => row.userMessageId === messageId,
        )!;
        assert.notEqual(wake.status, "cancelled");
        assert.isFalse(wake.queueHeld === true);
        yield* engine.dispatch({
          type: "thread.stop",
          commandId: CommandId.make(`${threadId}:all`),
          threadId,
        });
        assert.deepEqual(yield* monitors.list(threadId), []);
        assert.isFalse(monitors.canDeliver({ threadId, generation: 0 }));
        yield* monitors.events.pipe(Stream.take(1), Stream.runDrain);
      }),
  );

  it.effect(
    "cancels queued monitor wakes on Stop and does not stop new monitors on receipt replay",
    () =>
      Effect.gen(function* () {
        const engine = yield* Orchestrator.OrchestratorV2;
        const monitors = yield* MonitorService.MonitorService;
        const threadId = ThreadId.make("runtime-monitor-queued-stop");
        yield* engine.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make("monitor-lifecycle-project"),
          title: "Monitor",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        yield* engine.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${threadId}:work`),
          threadId,
          messageId: MessageId.make(`${threadId}:work`),
          text: "Work",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const { monitorId } = yield* monitors.start({
          threadId,
          command: "sleep 60",
          description: "Waiting",
          cwd: process.cwd(),
          requestNamespace: "test",
        });
        const messageId = MessageId.make(`message:monitor:0:${monitorId}:1`);
        yield* engine.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${threadId}:output`),
          threadId,
          messageId,
          text: "Update",
          notification: {
            source: { kind: "monitor" },
            outcome: "updated",
            summary: "Waiting: output",
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        const stop = {
          type: "thread.stop" as const,
          threadId,
          commandId: CommandId.make(`${threadId}:stop`),
        };
        yield* engine.dispatch(stop);
        const after = yield* engine.getThreadProjection(threadId);
        assert.equal(
          after.runs.find((run) => run.userMessageId === messageId)?.status,
          "cancelled",
        );
        yield* monitors.start({
          threadId,
          command: "sleep 60",
          description: "New monitor",
          cwd: process.cwd(),
          requestNamespace: "test",
        });
        yield* engine.dispatch(stop);
        assert.lengthOf(yield* monitors.list(threadId), 1);
        yield* monitors.stopThread(threadId);
        yield* monitors.events.pipe(Stream.take(2), Stream.runDrain);
      }),
  );

  it.effect.each(["thread.stop", "thread.archive", "thread.delete"] as const)(
    "ends monitors after $",
    (type) =>
      Effect.gen(function* () {
        const engine = yield* Orchestrator.OrchestratorV2;
        const monitors = yield* MonitorService.MonitorService;
        const threadId = ThreadId.make(`runtime-monitor-lifecycle:${type}`);
        yield* engine.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make("monitor-lifecycle-project"),
          title: "Monitor",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
        });
        const { monitorId } = yield* monitors.start({
          threadId,
          command: "sleep 60",
          description: "Waiting",
          cwd: process.cwd(),
          requestNamespace: "test",
        });
        // Stop is an accepted no-op in the durable model when there are no runs or PR watches.
        yield* engine.dispatch({ type, threadId, commandId: CommandId.make(`${threadId}:end`) });
        assert.deepEqual(yield* monitors.list(threadId), []);
        const [event] = yield* monitors.events.pipe(Stream.take(1), Stream.runCollect);
        assert.isDefined(event);
        assert.isFalse(monitors.canDeliver(event!));
        // A notification already queued for dispatch cannot undo the user's Stop.
        yield* engine.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${threadId}:late`),
          threadId,
          messageId: MessageId.make(`message:monitor:0:${monitorId}:1`),
          text: "Late output",
          notification: {
            source: { kind: "monitor" },
            outcome: "updated",
            summary: "Waiting: output",
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        assert.isFalse(
          (yield* engine.getThreadProjection(threadId)).messages.some(
            (message) => message.text === "Late output",
          ),
        );
      }),
  );
});

it.layer(layerTest)("thread deletion cascade", (it) => {
  it.effect(
    "deleting a thread deletes its finished and running local subagent threads at every depth",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const projectId = ProjectId.make("project:runtime-delete-cascade");
        const createThread = (threadId: ThreadId, title: string) =>
          orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`runtime-delete-cascade:create:${threadId}`),
            threadId,
            projectId,
            title,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
        const send = (threadId: ThreadId, text: string) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`runtime-delete-cascade:send:${threadId}:${text}`),
            threadId,
            messageId: MessageId.make(`runtime-delete-cascade:message:${threadId}:${text}`),
            text,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
        const delegate = (parentThreadId: ThreadId, task: string) =>
          Effect.gen(function* () {
            const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(
              -1,
            )!;
            yield* orchestrator.dispatch({
              type: "delegated_task.request",
              commandId: CommandId.make(`runtime-delete-cascade:delegate:${task}`),
              parentThreadId,
              parentRunId: parentRun.id,
              parentNodeId: parentRun.rootNodeId!,
              task,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              completionWake: "always",
              createdBy: "agent",
              creationSource: "mcp",
            });
            return (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
              (candidate) => candidate.prompt === task,
            )!.childThreadId!;
          });
        const completeLatestRun = (threadId: ThreadId, label: string) =>
          Effect.gen(function* () {
            const run = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
            const now = yield* DateTime.now;
            yield* projections.apply({
              id: EventId.make(`event:runtime-delete-cascade:${label}:run-completed`),
              type: "run.updated",
              threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now },
            });
          });
        const completeSubagent = (
          parentThreadId: ThreadId,
          childThreadId: ThreadId,
          label: string,
        ) =>
          Effect.gen(function* () {
            const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
              (candidate) => candidate.childThreadId === childThreadId,
            )!;
            const now = yield* DateTime.now;
            yield* projections.apply({
              id: EventId.make(`event:runtime-delete-cascade:${label}:subagent-completed`),
              type: "subagent.updated",
              threadId: parentThreadId,
              occurredAt: now,
              payload: {
                ...task,
                status: "completed",
                result: `${label} result`,
                completedAt: now,
                updatedAt: now,
              },
            });
          });

        yield* seedProject({
          projectId,
          title: "Delete cascade",
          workspaceRoot: "/work/runtime-delete-cascade",
          defaultModelSelection: null,
          createdAt: "2026-01-01T00:00:00.000Z",
        });
        const parentThreadId = ThreadId.make("thread:runtime-delete-cascade-parent");
        yield* createThread(parentThreadId, "Lead");
        yield* send(parentThreadId, "lead work");
        yield* completeLatestRun(parentThreadId, "fork-source");
        const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;

        const forkThreadId = ThreadId.make("thread:runtime-delete-cascade-fork");
        yield* orchestrator.dispatch({
          type: "thread.fork",
          commandId: CommandId.make("runtime-delete-cascade:fork"),
          sourceThreadId: parentThreadId,
          targetThreadId: forkThreadId,
          sourcePoint: { type: "run", runId: parentRun.id },
          createdBy: "user",
          creationSource: "web",
        });
        const mentioningThreadId = ThreadId.make("thread:runtime-delete-cascade-mentioned");
        yield* createThread(mentioningThreadId, "Mentioning chat");
        yield* send(mentioningThreadId, `This chat only mentions ${parentThreadId}.`);

        yield* send(parentThreadId, "delegate work");
        const firstChildThreadId = yield* delegate(parentThreadId, "first finished child");
        const secondChildThreadId = yield* delegate(parentThreadId, "running child");
        const grandchildThreadId = yield* delegate(firstChildThreadId, "finished grandchild");
        yield* completeSubagent(parentThreadId, firstChildThreadId, "first-child");
        yield* completeLatestRun(firstChildThreadId, "first-child");
        yield* completeSubagent(firstChildThreadId, grandchildThreadId, "grandchild");
        yield* completeLatestRun(grandchildThreadId, "grandchild");
        assert.equal(
          (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
            (task) => task.childThreadId === secondChildThreadId,
          )?.status,
          "running",
        );

        for (const threadId of [
          parentThreadId,
          forkThreadId,
          mentioningThreadId,
          firstChildThreadId,
          secondChildThreadId,
          grandchildThreadId,
        ]) {
          yield* outbox.cancelUnsettled({
            threadId,
            effectTypes: ["provider-turn.start"],
            reason: "Provider startup is not under test.",
          });
        }
        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("runtime-delete-cascade:delete-parent"),
          threadId: parentThreadId,
        });
        yield* worker.drain();

        for (const threadId of [
          parentThreadId,
          firstChildThreadId,
          secondChildThreadId,
          grandchildThreadId,
        ]) {
          assert.isNotNull((yield* orchestrator.getThreadShell(threadId))?.deletedAt);
        }
        for (const threadId of [forkThreadId, mentioningThreadId]) {
          assert.isNull((yield* orchestrator.getThreadShell(threadId))?.deletedAt);
        }
        const snapshot = yield* orchestrator.getShellSnapshot();
        const visibleThreadIds = new Set(
          [...snapshot.threads, ...snapshot.archivedThreads].map((thread) => thread.id),
        );
        for (const threadId of [
          parentThreadId,
          firstChildThreadId,
          secondChildThreadId,
          grandchildThreadId,
        ]) {
          assert.isFalse(visibleThreadIds.has(threadId));
        }
        assert.isTrue(visibleThreadIds.has(forkThreadId));
        assert.isTrue(visibleThreadIds.has(mentioningThreadId));
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(secondChildThreadId)).runs.map(
            (run) => run.status,
          ),
          ["interrupted"],
        );
      }),
  );

  it.effect(
    "declining a restart continuation starts a reoffered wake that queued behind a newer user turn",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("runtime-reoffered-wake-queued");
        const taskId = NodeId.make("task:reoffered-wake");
        const wake1Id = MessageId.make("message:reoffered-wake:1");
        const wake2Id = MessageId.make("message:reoffered-wake:2");

        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`${threadId}:create`),
          threadId,
          projectId: ProjectId.make("project-reoffered-wake"),
          title: "Reoffered wake queued",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
          createdBy: "user",
          creationSource: "web",
        });

        // Run 0: original lead turn that spawned taskId, now completed.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${threadId}:send0`),
          threadId,
          messageId: MessageId.make(`${threadId}:msg0`),
          text: "Spawn task",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const run0 = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`${threadId}:run0-done`),
              type: "run.updated",
              threadId,
              runId: run0.id,
              providerInstanceId: run0.providerInstanceId,
              occurredAt: now,
              payload: {
                ...run0,
                status: "completed",
                startedAt: now,
                completedAt: now,
                delegatedCompletion: {
                  disposition: "open",
                  nextGeneration: 2,
                  delivery: {
                    generation: 1,
                    messageId: wake1Id,
                    taskIds: [taskId],
                  },
                },
              },
            },
          ],
        });

        // Run 1: wake1 started and reached its provider, then a restart cut it and queued continuation.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${threadId}:wake1`),
          threadId,
          messageId: wake1Id,
          text: "Task result 1",
          attachments: [],
          delegatedCompletion: {
            parentRunId: run0.id,
            generation: 1,
            taskIds: [taskId],
          },
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        const afterWake1 = yield* orchestrator.getThreadProjection(threadId);
        const run1 = afterWake1.runs.find((r) => r.userMessageId === wake1Id)!;
        const providerThread = afterWake1.providerThreads[0]!;
        yield* eventSink.writeWithEffects({
          commandId: CommandId.make(`${threadId}:restart-cut-run1`),
          events: [
            {
              id: EventId.make(`${threadId}:run1-turn`),
              type: "provider-turn.updated",
              threadId,
              runId: run1.id,
              nodeId: run1.rootNodeId!,
              providerInstanceId: run1.providerInstanceId,
              occurredAt: now,
              payload: {
                id: ProviderTurnId.make(`${threadId}:turn1`),
                providerThreadId: providerThread.id,
                runAttemptId: run1.activeAttemptId!,
                nodeId: run1.rootNodeId!,
                nativeTurnRef: null,
                ordinal: 1,
                status: "cancelled",
                startedAt: now,
                completedAt: now,
              },
            },
            {
              id: EventId.make(`${threadId}:run1-cut`),
              type: "run.updated",
              threadId,
              runId: run1.id,
              providerInstanceId: run1.providerInstanceId,
              occurredAt: now,
              payload: { ...run1, status: "cancelled", startedAt: now, completedAt: now },
            },
            // Reoffer the unread result as wake2 on run0.
            {
              id: EventId.make(`${threadId}:run0-reoffer`),
              type: "run.updated",
              threadId,
              runId: run0.id,
              providerInstanceId: run0.providerInstanceId,
              occurredAt: now,
              payload: {
                ...run0,
                status: "completed",
                startedAt: now,
                completedAt: now,
                delegatedCompletion: {
                  disposition: "open",
                  nextGeneration: 3,
                  delivery: {
                    generation: 2,
                    messageId: wake2Id,
                    taskIds: [taskId],
                  },
                },
              },
            },
          ],
          effects: [
            {
              id: `effect:restart-continuation:${run1.id}`,
              commandId: CommandId.make(`${threadId}:restart-cut-run1`),
              threadId,
              request: { type: "provider-runtime.continue", sourceRunId: run1.id },
            },
          ],
        });

        // User sends a new message before the continuation runs -> starts immediately as Run 2.
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${threadId}:send2`),
          threadId,
          messageId: MessageId.make(`${threadId}:msg2`),
          text: "User message while continuation pending",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const run2 = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (r) => r.userMessageId === MessageId.make(`${threadId}:msg2`),
        )!;
        assert.equal(run2.status, "starting");

        // Reoffered wake2 arrives while Run 2 is active -> queues as Run 3 (without restartContinuationOfRunId).
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`${threadId}:wake2`),
          threadId,
          messageId: wake2Id,
          text: "Task result 2",
          attachments: [],
          delegatedCompletion: {
            parentRunId: run0.id,
            generation: 2,
            taskIds: [taskId],
          },
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        const run3Before = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (r) => r.userMessageId === wake2Id,
        )!;
        assert.equal(run3Before.status, "queued");

        // Run 2 completes; startNextQueuedRun is held back while effect:restart-continuation:run1 is pending.
        yield* eventSink.write({
          events: [
            {
              id: EventId.make(`${threadId}:run2-done`),
              type: "run.updated",
              threadId,
              runId: run2.id,
              providerInstanceId: run2.providerInstanceId,
              occurredAt: now,
              payload: { ...run2, status: "completed", startedAt: now, completedAt: now },
            },
          ],
        });

        // The continuation effect runs, declines, and calls recoverDelegatedTask(..., "restart").
        yield* orchestrator.recoverDelegatedTask(threadId, run1.id, "restart");
        yield* outbox.cancelUnsettled({
          threadId,
          effectTypes: ["provider-runtime.continue"],
          reason: "Declined.",
        });

        const run3After = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (r) => r.id === run3Before.id,
        )!;
        assert.equal(
          run3After.status,
          "starting",
          "queued reoffered wake must not stay stranded after continuation declines",
        );
      }),
  );
});
