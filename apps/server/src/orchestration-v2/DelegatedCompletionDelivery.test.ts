import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  delegatedCompletionWakeDetail,
  readDelegatedFailureHandoff,
  resultsForNextTurn,
} from "./NotificationMailbox.ts";
import { taskReference } from "./taskReference.ts";
import { vi } from "vite-plus/test";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  NonNegativeInt,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as MonitorService from "../monitors/MonitorService.ts";
import * as Queue from "effect/Queue";
import * as Fiber from "effect/Fiber";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as DelegatedTaskReconcileWorker from "./DelegatedTaskReconcileWorker.ts";
import * as DelegatedTaskQuestionReactor from "./DelegatedTaskQuestionReactor.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { closeUndoneTurnRequests } from "./undoneTurns.ts";
import { limitRecoveryCommand } from "./UsageLimitRecoveryWorker.ts";
import { continueRestartedRun } from "./RestartContinuation.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProviderTurnStartServiceTestkit from "./ProviderTurnStartService.testkit.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";

const layerPlatformTest = Layer.merge(
  NodeServices.layer,
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);

const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-orchestration-v2-delegated-completion-",
});

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const layerVcsDriverRegistryTest = VcsDriverRegistry.layer.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provide(layerServerConfig),
  Layer.provide(layerPlatformTest),
);

const layerCheckpointStoreTest = CheckpointStore.layer.pipe(
  Layer.provide(layerVcsDriverRegistryTest),
);

const driver = ProviderDriverKind.make("codex");
const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("sessions are not used by delegated completion tests"),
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

const layerTestProviderInstanceRegistry = Layer.succeed(
  ProviderInstanceRegistry.ProviderInstanceRegistry,
  {
    getInstance: (instanceId) =>
      Effect.succeed(instanceId === providerInstance.instanceId ? providerInstance : undefined),
    listInstances: Effect.succeed([providerInstance]),
    listUnavailable: Effect.succeed([]),
    streamChanges: Stream.empty,
    subscribeChanges: Effect.never,
  },
);

const layerTestWithDatabase = Layer.mergeAll(RuntimeLayer.layer, RuntimeLayer.layerEventSink).pipe(
  Layer.provideMerge(RuntimeLayer.layerProjectService),
  Layer.provide(
    Layer.mock(WorkspacePaths.WorkspacePaths)({
      normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
    }),
  ),
  Layer.provide(ProviderTurnStartServiceTestkit.layer),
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
  Layer.provide(layerCheckpointStoreTest),
  Layer.provide(layerServerConfig),
  Layer.provide(layerTestProviderInstanceRegistry),
  Layer.provide(layerPlatformTest),
);

const layerTest = layerTestWithDatabase.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(ServerSettings.layerTest()),
);

const seedParentWithTerminalTask = (input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly runId: RunId;
  readonly rootNodeId: NodeId;
  readonly taskId: NodeId;
  readonly deliveryState: "pending" | "delivered" | "claimed" | "acknowledged" | "disposed";
  readonly completionWake?: "always" | "settled_only";
  readonly deliveryTaskIds?: ReadonlyArray<NodeId>;
  readonly now: DateTime.Utc;
}) =>
  Effect.gen(function* () {
    const projects = yield* ProjectService.ProjectService;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const providerThreadId = ProviderThreadId.make(
      `provider-thread:${String(input.threadId).replace("thread:", "")}`,
    );

    yield* projects.create({
      commandId: CommandId.make(`command:seed-project:${input.threadId}`),
      projectId: input.projectId,
      title: "Delegated completion delivery",
      workspaceRoot: `/workspace/${input.projectId}`,
    });

    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`command:seed-create:${input.threadId}`),
      threadId: input.threadId,
      projectId: input.projectId,
      title: "Delegated completion delivery",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });

    yield* eventSink.write({
      commandId: CommandId.make(`command:seed-projection:${input.threadId}`),
      events: [
        {
          id: EventId.make(`event:seed-provider-thread:${input.threadId}`),
          type: "provider-thread.updated",
          threadId: input.threadId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: providerThreadId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerSessionId: null,
            appThreadId: input.threadId,
            ownerNodeId: input.rootNodeId,
            nativeThreadRef: {
              driver,
              nativeId: `native:${input.threadId}`,
              strength: "strong",
            },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: input.now,
            updatedAt: input.now,
          },
        },
        {
          id: EventId.make(`event:seed-run:${input.threadId}`),
          type: "run.updated",
          threadId: input.threadId,
          runId: input.runId,
          nodeId: input.rootNodeId,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: input.runId,
            threadId: input.threadId,
            ordinal: 1,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            providerThreadId,
            userMessageId: MessageId.make(`message:seed-user:${input.threadId}`),
            rootNodeId: input.rootNodeId,
            activeAttemptId: null,
            status: "running",
            requestedAt: input.now,
            startedAt: input.now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
            delegatedCompletion: {
              disposition: "open",
              nextGeneration: 2,
              delivery:
                input.deliveryTaskIds === undefined
                  ? null
                  : {
                      generation: 1,
                      messageId: MessageId.make(`message:delegated-delivery:${input.threadId}`),
                      taskIds: input.deliveryTaskIds,
                    },
            },
          },
        },
        {
          id: EventId.make(`event:seed-task:${input.threadId}`),
          type: "subagent.updated",
          threadId: input.threadId,
          runId: input.runId,
          nodeId: input.taskId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: input.taskId,
            threadId: input.threadId,
            runId: input.runId,
            parentNodeId: input.rootNodeId,
            origin: "app_owned",
            createdBy: "agent",
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerThreadId: null,
            childThreadId: null,
            nativeTaskRef: null,
            prompt: "Inspect the delivered ownership edge.",
            title: null,
            model: null,
            completionWake: input.completionWake ?? "settled_only",
            completionDelivery: {
              state: input.deliveryState,
              observedByRunId: input.deliveryState === "acknowledged" ? input.runId : null,
            },
            status: "completed",
            result: "child finished",
            startedAt: input.now,
            completedAt: input.now,
            updatedAt: input.now,
          },
        },
      ],
    });
  });

it.effect("acknowledges one result despite an unreadable unrelated task and turn", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("lead");
    const runId = RunId.make("working");
    const taskId = NodeId.make("reported");
    yield* seedParentWithTerminalTask({
      threadId,
      projectId: ProjectId.make("project"),
      runId,
      rootNodeId: NodeId.make("root"),
      taskId,
      deliveryState: "delivered",
      now: yield* DateTime.now,
    });
    yield* sql`INSERT INTO orchestration_v2_projection_runs
      (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
      SELECT 'old', thread_id, 0, provider, 'completed', requested_at, '{}'
      FROM orchestration_v2_projection_runs WHERE run_id = ${runId}`;
    yield* sql`INSERT INTO orchestration_v2_projection_subagents
      (subagent_id, thread_id, run_id, parent_node_id, provider, origin, status, updated_at, payload_json)
      SELECT 'other', thread_id, 'old', parent_node_id, provider, origin, status, updated_at, '{}'
      FROM orchestration_v2_projection_subagents WHERE subagent_id = ${taskId}`;
    const result = yield* orchestrator.dispatch({
      type: "delegated_task.completion-delivery.acknowledge",
      commandId: CommandId.make("read-one-result"),
      parentThreadId: threadId,
      taskId,
      observedByRunId: runId,
    });
    const update = result.storedEvents[0]?.event;
    assert.equal(update?.type, "subagent.updated");
    if (update?.type === "subagent.updated") {
      assert.equal(update.payload.id, taskId);
      assert.equal(update.payload.completionDelivery?.state, "acknowledged");
    }
  }).pipe(Effect.provide(layerTest)),
);

it.layer(layerTest)("delegated completion delivery repairs", (it) => {
  const resumeCases = [
    "manual",
    "reset",
    "cancelled",
    "cancelled-after-arm",
    "queued",
    "queued-manual",
    "off-owner",
    "off-resume",
    "queued-off",
    "elapsed",
  ] as const;
  it.effect.each(resumeCases)(
    "keeps one visible result for a limited lead until it resumes (%s)",
    (resume) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const autoResume =
          resume !== "off-owner" && resume !== "off-resume" && resume !== "queued-off";
        const settings = yield* ServerSettings.ServerSettingsService;
        yield* settings.updateSettings({ autoResumeLimitedThreads: autoResume });
        const queued = resume.startsWith("queued");
        const now = yield* DateTime.now;
        const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 10 }));
        const threadId = ThreadId.make(`limited-lead-${resume}`);
        const runId = RunId.make(`limited-run-${resume}`);
        const taskId = NodeId.make(`limited-task-${resume}`);
        const rootNodeId = NodeId.make(`limited-root-${resume}`);
        const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);
        yield* seedParentWithTerminalTask({
          threadId,
          runId,
          taskId,
          rootNodeId,
          projectId: ProjectId.make(`limited-project-${resume}`),
          now,
          deliveryState: "claimed",
          completionWake: "always",
          deliveryTaskIds: [taskId],
        });
        const read = () => orchestrator.getThreadProjection(threadId);
        const dispatch = () =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`limited-delivery-${resume}`),
            threadId,
            messageId,
            text: "Child finished",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
            delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [taskId] },
          });
        if (queued) yield* dispatch();
        const parent = (yield* read()).runs[0]!;
        yield* sink.write({
          commandId: CommandId.make(`hit-quota-${resume}`),
          events: [
            {
              id: EventId.make(`limit-error-${resume}`),
              type: "turn-item.updated",
              threadId,
              runId,
              nodeId: rootNodeId,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(`limit-error-${resume}`),
                type: "error",
                threadId,
                runId,
                nodeId: rootNodeId,
                providerThreadId: parent.providerThreadId,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "failed",
                title: null,
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                failure: {
                  ...(resume.endsWith("manual") ? {} : { resetAt }),
                  class: "usage_limit",
                  message: "Limited",
                  code: null,
                  retryable: false,
                },
              },
            },
            {
              id: EventId.make(`limit-failure-${resume}`),
              type: "run.updated",
              threadId,
              runId,
              occurredAt: now,
              payload: { ...parent, status: "failed", completedAt: now },
            },
          ],
        });
        if (resume === "elapsed") yield* TestClock.adjust("11 minutes");
        if (queued) yield* orchestrator.resumeQueuedRuns;
        const cancel = () =>
          orchestrator.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make(`no-auto-resume-${resume}`),
            threadId,
            limitRecovery: { runId, resetAt, autoResume: false },
          });
        if (resume === "cancelled") yield* cancel();
        for (let i = 0; i < 2; i++) {
          if (!queued) yield* dispatch();
          yield* orchestrator.recoverDelegatedTasks;
        }
        const waiting = yield* read();
        if (resume === "elapsed") {
          assert.equal(waiting.runs[1]?.userMessageId, messageId);
          assert.equal(waiting.runs[1]?.status, "starting");
          return;
        }
        if (queued) {
          assert.equal(waiting.runs[1]?.status, "queued");
          assert.equal(waiting.thread.limitRecovery?.autoResume ?? false, resume === "queued");
          assert.lengthOf(
            waiting.turnItems.filter(
              (item) => item.type === "notification" && item.source.kind === "delegated_task",
            ),
            1,
          );
          return;
        }
        assert.lengthOf(waiting.runs, 1);
        assert.equal(waiting.thread.providerInstanceId, modelSelection.instanceId);
        assert.lengthOf(
          waiting.turnItems.filter(
            (item) => item.type === "notification" && item.source.kind === "delegated_task",
          ),
          1,
        );
        assert.isNull(waiting.runs[0]?.delegatedCompletion?.delivery);
        assert.deepEqual(
          resultsForNextTurn(waiting).map((t) => t.result),
          ["child finished"],
        );
        const shell = ProjectionStore.threadShellFromProjection(waiting);
        if (!autoResume) assert.isFalse(shell.limitRecovery?.autoResume ?? false);
        assert.isNull(limitRecoveryCommand(shell, autoResume, DateTime.toEpochMillis(now)));
        const due = limitRecoveryCommand(shell, autoResume, Date.parse(resetAt));
        if (resume === "cancelled-after-arm") {
          assert.equal(due?.type, "message.dispatch");
          if (due?.type !== "message.dispatch") return;
          yield* cancel();
          // Recreate the server services over the same SQLite data and run startup recovery.
          yield* Effect.gen(function* () {
            const restarted = yield* Orchestrator.OrchestratorV2;
            yield* restarted.recoverDelegatedTasks;
            yield* restarted.resumeQueuedRuns;
            const restored = ProjectionStore.threadShellFromProjection(
              yield* restarted.getThreadProjection(threadId),
            );
            assert.isFalse(restored.limitRecovery?.autoResume);
            assert.isNull(limitRecoveryCommand(restored, true, DateTime.toEpochMillis(now)));
            yield* TestClock.adjust("10 minutes");
            assert.isNull(limitRecoveryCommand(restored, true, Date.parse(resetAt)));
            yield* restarted.dispatch(due);
            const stopped = yield* restarted.getThreadProjection(threadId);
            assert.lengthOf(stopped.runs, 1);
            assert.deepEqual(
              resultsForNextTurn(stopped).map((t) => t.id),
              [taskId],
            );
          }).pipe(Effect.provide(Layer.fresh(layerTestWithDatabase)));
          return;
        }
        if (resume === "reset") {
          assert.equal(due?.type, "message.dispatch");
          if (due?.type !== "message.dispatch") return;
          yield* TestClock.adjust("10 minutes");
          yield* orchestrator.dispatch(due);
          yield* orchestrator.dispatch(due);
          const resumed = yield* read();
          assert.lengthOf(resumed.runs, 2);
          assert.equal(resumed.runs[1]?.providerInstanceId, modelSelection.instanceId);
          assert.deepEqual(
            resultsForNextTurn(resumed).map((t) => t.id),
            [taskId],
          );
          return;
        }
        assert.isNull(due);
        yield* TestClock.adjust("10 minutes");
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`resumed-lead-${resume}`),
          threadId,
          messageId: MessageId.make(`resumed-lead-${resume}`),
          ...(resume === "off-resume" ? { manualContinuationOfRunId: runId } : {}),
          text: "Continue",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const resumed = yield* read();
        assert.lengthOf(resumed.runs, 2);
        assert.deepEqual(
          resultsForNextTurn(resumed).map((t) => t.id),
          [taskId],
        );
        const next = resumed.runs[1]!;
        const completedAt = yield* DateTime.now;
        yield* sink.write({
          commandId: CommandId.make(`consume-quota-result-${resume}`),
          events: [
            {
              id: EventId.make(`consume-quota-result-${resume}`),
              type: "run.updated",
              threadId,
              runId: next.id,
              occurredAt: completedAt,
              payload: { ...next, status: "completed", completedAt, carriedTaskIds: [taskId] },
            },
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;
        assert.isEmpty(resultsForNextTurn(yield* read()));
      }),
  );

  it.effect("acceptance acknowledges its results and batches pending siblings", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("mailbox-batch");
      const runId = RunId.make("mailbox-parent");
      const taskId = NodeId.make("mailbox-first");
      const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);
      yield* seedParentWithTerminalTask({
        threadId,
        runId,
        projectId: ProjectId.make("mailbox-project"),
        rootNodeId: NodeId.make("mailbox-root"),
        taskId,
        deliveryState: "claimed",
        completionWake: "always",
        deliveryTaskIds: [taskId],
        now,
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const task = projection.subagents[0]!;
      const pendingIds = [NodeId.make("mailbox-second"), NodeId.make("mailbox-third")];
      yield* sink.write({
        events: [
          {
            id: EventId.make("mailbox-message"),
            type: "message.updated",
            threadId,
            runId,
            occurredAt: now,
            payload: {
              id: messageId,
              threadId,
              runId,
              nodeId: task.parentNodeId,
              role: "user",
              text: "Background task finished",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "server",
              createdAt: now,
              updatedAt: now,
              delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [taskId] },
            },
          },
          ...pendingIds.map((id) => ({
            id: EventId.make(`event:${id}`),
            type: "subagent.updated" as const,
            threadId,
            runId,
            nodeId: id,
            occurredAt: now,
            payload: {
              ...task,
              id,
              completionDelivery: { state: "pending" as const, observedByRunId: null },
            },
          })),
        ],
      });
      yield* orchestrator.dispatch({
        type: "notification.delivery.accept",
        commandId: CommandId.make("accept-first"),
        threadId,
        messageId,
      });
      const accepted = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        accepted.subagents.find((row) => row.id === taskId)?.completionDelivery?.state,
        "acknowledged",
      );
      const cohort = accepted.runs.find((row) => row.id === runId)?.delegatedCompletion;
      assert.deepEqual(cohort?.delivery?.taskIds, pendingIds);
      assert.equal(cohort?.delivery?.generation, 2);
      for (const id of pendingIds) {
        assert.deepEqual(accepted.subagents.find((row) => row.id === id)?.completionDelivery, {
          state: "claimed",
          observedByRunId: null,
        });
      }
      yield* orchestrator.dispatch({
        type: "notification.delivery.accept",
        commandId: CommandId.make("repeat-old-acceptance"),
        threadId,
        messageId,
      });
      const duplicate = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(duplicate.runs.find((row) => row.id === runId)?.delegatedCompletion, cohort);
    }),
  );

  it.effect("a wake for some of a turn's results says how many that turn started", () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("mailbox-total");
      const runId = RunId.make("mailbox-total-parent");
      const [first, second, third] = ["first", "second", "third"].map((name) =>
        NodeId.make(`mailbox-total-${name}`),
      ) as [NodeId, NodeId, NodeId];
      yield* seedParentWithTerminalTask({
        threadId,
        runId,
        projectId: ProjectId.make("mailbox-total-project"),
        rootNodeId: NodeId.make("mailbox-total-root"),
        taskId: first,
        deliveryState: "claimed",
        deliveryTaskIds: [first, second],
        now,
      });
      const task = (yield* store.getThreadRecords(threadId, ["subagents"])).subagents[0]!;
      yield* sink.write({
        events: [second, third].map((id) => ({
          id: EventId.make(`event:${id}`),
          type: "subagent.updated" as const,
          threadId,
          runId,
          nodeId: id,
          occurredAt: now,
          payload: {
            ...task,
            id,
            ...(id === third
              ? { status: "running" as const, result: null, completedAt: null }
              : {}),
          },
        })),
      });
      const told = yield* store.getMessageDispatchProjection(threadId, {
        needsRunHistory: false,
        resultDeliveryOf: runId,
      });
      assert.sameMembers(
        told.subagents.map((row) => row.id),
        [first, second, third],
      );
    }).pipe(Effect.provide(ProjectionStore.layer)),
  );

  it.effect("acceptance batches a settled_only sibling once its spawning run ended", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("mailbox-mixed");
      const runId = RunId.make("mailbox-mixed-parent");
      const taskId = NodeId.make("mailbox-mixed-always");
      const siblingId = NodeId.make("mailbox-mixed-settled-only");
      const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);
      yield* seedParentWithTerminalTask({
        threadId,
        runId,
        projectId: ProjectId.make("mailbox-mixed-project"),
        rootNodeId: NodeId.make("mailbox-mixed-root"),
        taskId,
        deliveryState: "claimed",
        completionWake: "always",
        deliveryTaskIds: [taskId],
        now,
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const task = projection.subagents[0]!;
      const spawningRun = projection.runs.find((row) => row.id === runId)!;
      // A restart cut the spawning run; its continuation is the live run now.
      yield* sink.write({
        events: [
          {
            ...runEvent({ threadId, runId, ordinal: 1, status: "cancelled", now }),
            payload: { ...spawningRun, status: "cancelled" as const, completedAt: now },
          },
          runEvent({
            threadId,
            runId: RunId.make("mailbox-mixed-continuation"),
            ordinal: 2,
            status: "running",
            now,
          }),
          {
            id: EventId.make("mailbox-mixed-message"),
            type: "message.updated",
            threadId,
            runId,
            occurredAt: now,
            payload: {
              id: messageId,
              threadId,
              runId,
              nodeId: task.parentNodeId,
              role: "user",
              text: "Background task finished",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "server",
              createdAt: now,
              updatedAt: now,
              delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [taskId] },
            },
          },
          {
            id: EventId.make(`event:${siblingId}`),
            type: "subagent.updated" as const,
            threadId,
            runId,
            nodeId: siblingId,
            occurredAt: now,
            payload: {
              ...task,
              id: siblingId,
              completionWake: "settled_only" as const,
              completionDelivery: { state: "pending" as const, observedByRunId: null },
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "notification.delivery.accept",
        commandId: CommandId.make("accept-mixed"),
        threadId,
        messageId,
      });
      const accepted = yield* orchestrator.getThreadProjection(threadId);
      const cohort = accepted.runs.find((row) => row.id === runId)?.delegatedCompletion;
      assert.deepEqual(cohort?.delivery?.taskIds, [siblingId]);
      assert.equal(
        accepted.subagents.find((row) => row.id === siblingId)?.completionDelivery?.state,
        "claimed",
      );
    }),
  );

  it.effect.each(["completed", "failed", "cancelled", "interrupted"] as const)(
    "batches %s completion text and metadata from the same live cohort",
    (status) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make(`thread:delegated-delivery-live-cohort-${status}`);
        const projectId = ProjectId.make(`project:delegated-delivery-live-cohort-${status}`);
        const runId = RunId.make(`run:delegated-delivery-live-cohort-${status}`);
        const rootNodeId = NodeId.make(`node:delegated-delivery-live-cohort-root-${status}`);
        const firstTaskId = NodeId.make(`node:delegated-delivery-live-cohort-first-${status}`);
        const secondTaskId = NodeId.make(`node:delegated-delivery-live-cohort-second-${status}`);
        const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);

        yield* seedParentWithTerminalTask({
          threadId,
          projectId,
          runId,
          rootNodeId,
          taskId: firstTaskId,
          deliveryState: "claimed",
          completionWake: "always",
          deliveryTaskIds: [firstTaskId, secondTaskId],
          now,
        });

        const sink = yield* EventSink.EventSinkV2;
        const task = (yield* orchestrator.getThreadProjection(threadId)).subagents[0]!;
        yield* sink.write({
          events: [firstTaskId, secondTaskId].map((id) => ({
            id: EventId.make(`event:cohort:${id}`),
            type: "subagent.updated" as const,
            threadId,
            runId,
            nodeId: id,
            occurredAt: now,
            payload: {
              ...task,
              id,
              status,
              model: "gpt-5.4",
              result: `Result for ${taskReference(id)}`,
            },
          })),
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`command:delegated-delivery-live-cohort-${status}`),
          threadId,
          messageId,
          text: `Delegated task ${firstTaskId} reached a terminal state.`,
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
          delegatedCompletion: {
            parentRunId: runId,
            generation: 1,
            taskIds: [firstTaskId],
          },
        });

        const projection = yield* orchestrator.getThreadProjection(threadId);
        const message = projection.messages.find((candidate) => candidate.id === messageId);
        assert.deepEqual(message?.delegatedCompletion?.taskIds, [firstTaskId, secondTaskId]);
        assert.include(message?.text ?? "", taskReference(firstTaskId));
        assert.include(message?.text ?? "", taskReference(secondTaskId));
        assert.notInclude(message?.text ?? "", String(firstTaskId));
        assert.include(
          message?.text ?? "",
          `(${taskReference(firstTaskId)}) ${status === "failed" ? "FAILED" : status} (codex/gpt-5.4)`,
        );
        assert.include(message?.text ?? "", `Result for ${taskReference(firstTaskId)}`);
        assert.include(message?.text ?? "", `Result for ${taskReference(secondTaskId)}`);
        assert.notInclude(message?.text ?? "", "task_status");
        assert.lengthOf(
          projection.messages.filter((row) => row.delegatedCompletion !== undefined),
          1,
        );
      }),
  );

  it.effect("renders the latest stored result when a queued completion is dispatched", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:completion-latest-result");
      const runId = RunId.make("run:completion-latest-result");
      const taskId = NodeId.make("node:completion-latest-result");
      const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);
      yield* seedParentWithTerminalTask({
        threadId,
        runId,
        projectId: ProjectId.make("project:completion-latest-result"),
        rootNodeId: NodeId.make("node:completion-latest-result-root"),
        taskId,
        deliveryState: "claimed",
        completionWake: "always",
        deliveryTaskIds: [taskId],
        now,
      });
      const task = (yield* orchestrator.getThreadProjection(threadId)).subagents[0]!;
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:completion-latest-result"),
            type: "subagent.updated" as const,
            threadId,
            runId,
            nodeId: taskId,
            occurredAt: now,
            payload: {
              ...task,
              result: "LATEST RESULT: the corrected final summary is ready to merge.",
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:completion-latest-result"),
        threadId,
        messageId,
        text: "Old wake",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
        delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [taskId] },
      });
      const message = (yield* orchestrator.getThreadProjection(threadId)).messages.find(
        (row) => row.id === messageId,
      );
      assert.include(message?.text ?? "", `(${taskReference(taskId)}) completed (`);
      assert.include(
        message?.text ?? "",
        "LATEST RESULT: the corrected final summary is ready to merge.",
      );
      assert.notInclude(message?.text ?? "", "child finished");
    }),
  );

  it.effect.each(["x", "🙂"])("caps each %s result at 6 KiB without splitting UTF-8", (character) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make(`thread:completion-cap-${character.length}`);
      const runId = RunId.make(`run:completion-cap-${character.length}`);
      const firstId = NodeId.make(`node:completion-cap-first-${character.length}`);
      const secondId = NodeId.make(`node:completion-cap-second-${character.length}`);
      const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);
      yield* seedParentWithTerminalTask({
        threadId,
        runId,
        projectId: ProjectId.make(`project:completion-cap-${character.length}`),
        rootNodeId: NodeId.make(`node:completion-cap-root-${character.length}`),
        taskId: firstId,
        deliveryState: "claimed",
        completionWake: "always",
        deliveryTaskIds: [firstId, secondId],
        now,
      });
      const task = (yield* orchestrator.getThreadProjection(threadId)).subagents[0]!;
      const full = `Result head: ${character.repeat(17_000)} END`;
      yield* sink.write({
        events: [firstId, secondId].map((id) => ({
          id: EventId.make(`event:cap:${id}`),
          type: "subagent.updated" as const,
          threadId,
          runId,
          nodeId: id,
          occurredAt: now,
          payload: {
            ...task,
            id,
            model: "gpt-5.4",
            result: full,
          },
        })),
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:completion-cap-${character.length}`),
        threadId,
        messageId,
        text: "Old wake",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
        delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [firstId, secondId] },
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const text = projection.messages.find((row) => row.id === messageId)!.text;
      assert.isAtMost(Buffer.byteLength(text, "utf8"), 24 * 1024);
      const results = text.split("\n\n");
      assert.lengthOf(results, 2);
      const perResultBudget = (24 * 1024 - 2) / 2;
      for (const [index, result] of results.entries()) {
        assert.isAtMost(Buffer.byteLength(result, "utf8"), perResultBudget);
        assert.isAbove(Buffer.byteLength(result, "utf8"), perResultBudget - 8);
        assert.include(result, "Result head:");
        assert.notInclude(result, " END");
        assert.notInclude(result, "�");
        const reference = taskReference([firstId, secondId][index]!);
        const continuation = result.split("\n", 1)[0];
        const shown = result.slice(result.indexOf("Result head:"));
        const omitted = Buffer.byteLength(full) - Buffer.byteLength(shown);
        assert.equal(
          continuation,
          `… ${omitted} report bytes omitted. Continue with task_status({taskId:"${reference}",summaryOffset:${shown.length}}).`,
        );
        assert.equal(shown + full.slice(shown.length), full);
      }
    }),
  );

  it.effect("does not re-offer when wake-policy upgrades after delivered ownership settled", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:delegated-delivery-a1");
      const projectId = ProjectId.make("project:delegated-delivery-a1");
      const runId = RunId.make("run:delegated-delivery-a1");
      const rootNodeId = NodeId.make("node:delegated-delivery-a1-root");
      const taskId = NodeId.make("node:delegated-delivery-a1-task");

      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId,
        deliveryState: "delivered",
        completionWake: "settled_only",
        now,
      });

      const upgrade = yield* orchestrator.dispatch({
        type: "delegated_task.wake-policy",
        commandId: CommandId.make("command:delegated-delivery-a1:wake-policy"),
        parentThreadId: threadId,
        taskId,
        completionWake: "always",
      });

      const projection = yield* orchestrator.getThreadProjection(threadId);
      const task = projection.subagents.find((candidate) => candidate.id === taskId);
      const parentRun = projection.runs.find((candidate) => candidate.id === runId);

      assert.equal(task?.completionWake, "always");
      assert.deepEqual(task?.completionDelivery, {
        state: "delivered",
        observedByRunId: null,
      });
      assert.deepEqual(parentRun?.delegatedCompletion, {
        disposition: "open",
        nextGeneration: 2,
        delivery: null,
      });
      assert.isFalse(
        upgrade.storedEvents.some(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === taskId &&
            stored.event.payload.completionDelivery?.state === "claimed",
        ),
      );
      assert.isFalse(
        upgrade.storedEvents.some(
          (stored) =>
            stored.event.type === "run.updated" &&
            stored.event.payload.id === runId &&
            stored.event.payload.delegatedCompletion?.delivery !== null &&
            stored.event.payload.delegatedCompletion?.delivery !== undefined,
        ),
      );
    }),
  );

  it.effect.each([
    "completed",
    "failed",
    "cancelled",
    "interrupted",
    "rolled_back",
    "running",
  ] as const)("resolves an observed task steered into a %s run", (status) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make(`observed-delivery-${status}`);
      const runId = RunId.make(`observed-parent-${status}`);
      const taskId = NodeId.make(`observed-task-${status}`);
      const deliveryRunId = RunId.make(`observed-wake-${status}`);
      const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);
      yield* seedParentWithTerminalTask({
        threadId,
        runId,
        projectId: ProjectId.make(`observed-project-${status}`),
        rootNodeId: NodeId.make(`observed-root-${status}`),
        taskId,
        deliveryState: "claimed",
        deliveryTaskIds: [taskId],
        now,
      });
      // A steer is not the run's original input, so terminal-run finalization
      // does not settle this delivery through getRunMessage.
      yield* sink.write({
        commandId: reconcileCommandId(`observed-delivery-${status}`),
        events: [
          runEvent({
            threadId,
            runId: deliveryRunId,
            ordinal: 2,
            status,
            now,
          }),
          {
            id: EventId.make(`observed-message-${status}`),
            type: "message.updated",
            threadId,
            runId: deliveryRunId,
            occurredAt: now,
            payload: {
              id: messageId,
              threadId,
              runId: deliveryRunId,
              nodeId: null,
              role: "user",
              text: "Background task finished",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "server",
              createdAt: now,
              updatedAt: now,
              delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [taskId] },
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "delegated_task.completion-delivery.acknowledge",
        commandId: CommandId.make(`observe-delivery-${status}`),
        parentThreadId: threadId,
        taskId,
        observedByRunId: runId,
      });
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        after.subagents.find((task) => task.id === taskId)?.completionDelivery?.state,
        "acknowledged",
      );
      const delivery = after.runs.find((run) => run.id === runId)?.delegatedCompletion?.delivery;
      if (status === "running") {
        // Keep the in-flight generation until its provider accepts or settles it.
        assert.deepEqual(delivery?.taskIds, []);
      } else {
        assert.isNull(delivery);
      }
    }),
  );

  it.effect.each([
    "its last task is read",
    "both tasks of a merged report are read",
    // It would set the agent to work on a subagent it has forgotten.
    "the turn that started its task is undone",
  ] as const)("cancels a queued wake with its root and attempt once %s", (cause) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const name = cause.replaceAll(" ", "-");
      const threadId = ThreadId.make(`observed-delivery-${name}`);
      const runId = RunId.make(`observed-parent-${name}`);
      const taskId = NodeId.make(`observed-task-${name}`);
      const wakeRunId = RunId.make(`observed-wake-${name}`);
      const wakeRootId = NodeId.make(`observed-wake-root-${name}`);
      const wakeAttemptId = RunAttemptId.make(`observed-wake-attempt-${name}`);
      const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);
      const undone = cause === "the turn that started its task is undone";
      const merged = cause === "both tasks of a merged report are read";
      const keptRunId = RunId.make(`observed-kept-${name}`);
      const earlierTaskId = NodeId.make(`observed-earlier-task-${name}`);
      const deliveryTaskIds = undone || merged ? [taskId, earlierTaskId] : [taskId];
      let undoEvents = 0;
      yield* seedParentWithTerminalTask({
        threadId,
        runId,
        projectId: ProjectId.make(`observed-project-${name}`),
        rootNodeId: NodeId.make(`observed-root-${name}`),
        taskId,
        deliveryState: "claimed",
        // A result of an earlier turn's subagent waits in the same report.
        deliveryTaskIds,
        now,
      });
      if (undone || merged) {
        const seeded = yield* orchestrator.getThreadProjection(threadId);
        yield* sink.write({
          commandId: reconcileCommandId(`observed-earlier-${name}`),
          events: [
            runEvent({ threadId, runId: keptRunId, ordinal: 3, status: "completed", now }),
            {
              id: EventId.make(`observed-earlier-task-${name}`),
              type: "subagent.updated",
              threadId,
              runId: keptRunId,
              nodeId: earlierTaskId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: { ...seeded.subagents[0]!, id: earlierTaskId, runId: keptRunId },
            },
          ],
        });
      }
      const wake = runEvent({
        threadId,
        runId: wakeRunId,
        ordinal: 2,
        status: "queued",
        now,
        userMessageId: messageId,
      });
      yield* sink.write({
        commandId: reconcileCommandId(`observed-delivery-${name}`),
        events: [
          {
            ...wake,
            payload: {
              ...wake.payload,
              rootNodeId: wakeRootId,
              activeAttemptId: wakeAttemptId,
              startedAt: null,
              completedAt: null,
            },
          },
          {
            id: EventId.make(`observed-wake-root-${name}`),
            type: "node.updated",
            threadId,
            runId: wakeRunId,
            nodeId: wakeRootId,
            occurredAt: now,
            payload: {
              id: wakeRootId,
              threadId,
              runId: wakeRunId,
              parentNodeId: null,
              rootNodeId: wakeRootId,
              kind: "root_turn",
              status: "pending",
              countsForRun: true,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: null,
              completedAt: null,
            },
          },
          {
            id: EventId.make(`observed-wake-attempt-${name}`),
            type: "run-attempt.updated",
            threadId,
            runId: wakeRunId,
            occurredAt: now,
            payload: {
              id: wakeAttemptId,
              runId: wakeRunId,
              attemptOrdinal: 1,
              rootNodeId: wakeRootId,
              providerInstanceId: modelSelection.instanceId,
              providerThreadId: ProviderThreadId.make(`provider-thread:observed-delivery-${name}`),
              providerTurnId: null,
              reason: "initial",
              status: "pending",
              startedAt: null,
              completedAt: null,
            },
          },
          {
            id: EventId.make(`observed-message-${name}`),
            type: "message.updated",
            threadId,
            runId: wakeRunId,
            occurredAt: now,
            payload: {
              id: messageId,
              threadId,
              runId: wakeRunId,
              nodeId: null,
              role: "user",
              text: "Background task finished",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "server",
              createdAt: now,
              updatedAt: now,
              delegatedCompletion: {
                parentRunId: runId,
                generation: 1,
                taskIds: merged ? deliveryTaskIds : [taskId],
              },
            },
          },
        ],
      });
      if (merged) {
        // The turn owning this wake did not start the task being read.
        yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: CommandId.make(`observe-earlier-${name}`),
          parentThreadId: threadId,
          taskId: earlierTaskId,
          observedByRunId: runId,
        });
        const pending = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(pending.runs.find((run) => run.id === wakeRunId)?.status, "queued");
        const message = pending.messages.find((candidate) => candidate.id === messageId);
        assert.deepEqual(message?.delegatedCompletion?.taskIds, [taskId]);
        assert.include(message?.text ?? "", "child finished");
      }
      if (!undone)
        yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: CommandId.make(`observe-delivery-${name}`),
          parentThreadId: threadId,
          taskId,
          observedByRunId: runId,
        });
      else
        yield* sink.write({
          commandId: CommandId.make(`undo-delivery-${name}`),
          events: yield* ProjectionStore.ProjectionStoreV2.pipe(
            Effect.flatMap((projections) =>
              closeUndoneTurnRequests(projections, {
                threadId,
                runIds: new Set([runId]),
                now,
                eventId: () =>
                  Effect.sync(() => EventId.make(`undo-delivery:${(undoEvents += 1)}`)),
              }),
            ),
            Effect.provide(ProjectionStore.layer),
          ),
        });
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(after.runs.find((run) => run.id === wakeRunId)?.status, "cancelled");
      // Nor does one that was only about to be queued.
      if (undone) {
        assert.equal(
          after.runs.find((run) => run.id === runId)?.delegatedCompletion?.disposition,
          "disposed",
        );
        // The agent still knows the earlier subagent, so its result goes with the next message.
        assert.deepEqual(
          after.subagents.map((task) => [task.id, task.completionDelivery]),
          [
            [earlierTaskId, { state: "pending", observedByRunId: null, withNextTurn: true }],
            [taskId, { state: "disposed", observedByRunId: null }],
          ],
        );
      }
      assert.equal(after.nodes.find((node) => node.id === wakeRootId)?.status, "cancelled");
      assert.equal(
        after.attempts.find((attempt) => attempt.id === wakeAttemptId)?.status,
        "cancelled",
      );
    }),
  );

  it.effect(
    "treats repeated acknowledge and dispose with distinct command IDs as successful no-ops",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:delegated-delivery-a2");
        const projectId = ProjectId.make("project:delegated-delivery-a2");
        const runId = RunId.make("run:delegated-delivery-a2");
        const rootNodeId = NodeId.make("node:delegated-delivery-a2-root");
        const taskId = NodeId.make("node:delegated-delivery-a2-task");

        yield* seedParentWithTerminalTask({
          threadId,
          projectId,
          runId,
          rootNodeId,
          taskId,
          deliveryState: "delivered",
          completionWake: "always",
          now,
        });

        // Distinct command IDs mirror task_status vs t3_thread_read racing after
        // their shared read preflight saw delivered ownership.
        const firstAck = yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: CommandId.make("command:delegated-delivery-a2:ack-task-status"),
          parentThreadId: threadId,
          taskId,
          observedByRunId: runId,
        });
        const secondAck = yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: CommandId.make("command:delegated-delivery-a2:ack-thread-read"),
          parentThreadId: threadId,
          taskId,
          observedByRunId: runId,
        });

        const firstAckTask = firstAck.storedEvents.find(
          (stored) =>
            stored.event.type === "subagent.updated" && stored.event.payload.id === taskId,
        );
        const secondAckTask = secondAck.storedEvents.find(
          (stored) =>
            stored.event.type === "subagent.updated" && stored.event.payload.id === taskId,
        );
        assert.isDefined(firstAckTask);
        assert.isDefined(secondAckTask);
        if (
          firstAckTask?.event.type !== "subagent.updated" ||
          secondAckTask?.event.type !== "subagent.updated"
        ) {
          return yield* Effect.die(new Error("Acknowledge events missing."));
        }
        assert.equal(firstAckTask.event.payload.completionDelivery?.state, "acknowledged");
        assert.equal(secondAckTask.event.payload.completionDelivery?.state, "acknowledged");
        // Idempotent replay keeps the first observation's ownership and timestamp.
        assert.deepEqual(
          secondAckTask.event.payload.completionDelivery,
          firstAckTask.event.payload.completionDelivery,
        );
        assert.deepEqual(
          secondAckTask.event.payload.updatedAt,
          firstAckTask.event.payload.updatedAt,
        );
        assert.equal(secondAck.storedEvents.length, 1);

        const afterAck = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          afterAck.subagents.find((candidate) => candidate.id === taskId)?.completionDelivery,
          {
            state: "acknowledged",
            observedByRunId: runId,
          },
        );

        const firstDispose = yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.dispose",
          commandId: CommandId.make("command:delegated-delivery-a2:dispose-task-status"),
          parentThreadId: threadId,
          taskId,
        });
        const secondDispose = yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.dispose",
          commandId: CommandId.make("command:delegated-delivery-a2:dispose-thread-read"),
          parentThreadId: threadId,
          taskId,
        });

        const firstDisposeTask = firstDispose.storedEvents.find(
          (stored) =>
            stored.event.type === "subagent.updated" && stored.event.payload.id === taskId,
        );
        const secondDisposeTask = secondDispose.storedEvents.find(
          (stored) =>
            stored.event.type === "subagent.updated" && stored.event.payload.id === taskId,
        );
        assert.isDefined(firstDisposeTask);
        assert.isDefined(secondDisposeTask);
        if (
          firstDisposeTask?.event.type !== "subagent.updated" ||
          secondDisposeTask?.event.type !== "subagent.updated"
        ) {
          return yield* Effect.die(new Error("Dispose events missing."));
        }
        assert.equal(firstDisposeTask.event.payload.completionDelivery?.state, "disposed");
        assert.equal(secondDisposeTask.event.payload.completionDelivery?.state, "disposed");
        assert.deepEqual(
          secondDisposeTask.event.payload.completionDelivery,
          firstDisposeTask.event.payload.completionDelivery,
        );
        assert.equal(secondDispose.storedEvents.length, 1);

        const afterDispose = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          afterDispose.subagents.find((candidate) => candidate.id === taskId)?.completionDelivery,
          {
            state: "disposed",
            observedByRunId: null,
          },
        );

        const acknowledgeAfterDispose = yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.acknowledge",
          commandId: CommandId.make("command:delegated-delivery-a2:ack-after-dispose"),
          parentThreadId: threadId,
          taskId,
          observedByRunId: runId,
        });
        const acknowledgedTask = acknowledgeAfterDispose.storedEvents.find(
          (stored) => stored.event.type === "subagent.updated",
        );
        if (acknowledgedTask?.event.type !== "subagent.updated") {
          return yield* Effect.die(new Error("Acknowledge-after-dispose event missing."));
        }
        assert.deepEqual(acknowledgedTask.event.payload.completionDelivery, {
          state: "disposed",
          observedByRunId: null,
        });
        assert.equal(acknowledgeAfterDispose.storedEvents.length, 1);

        const afterStaleAcknowledge = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(
          afterStaleAcknowledge.subagents.find((candidate) => candidate.id === taskId)
            ?.completionDelivery,
          {
            state: "disposed",
            observedByRunId: null,
          },
        );
      }),
  );
});

// Runtime reconciliation writes restart cancellations under this command
// prefix, which the live terminal-run listener skips.
// Collects the SQL text of every statement run under the returned tracer.
const traceSqlStatements = () => {
  const statements: Array<string> = [];
  const tracer = Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        const query = span.attributes.get("db.query.text");
        if (typeof query === "string") statements.push(query);
      };
      return span;
    },
  });
  return { statements, tracer };
};

// Recovery also probes for unbound follow-ups. This returns only a thread ID,
// never the message payload. Keep checking both keys here and the indexed
// lookup in ProjectionStore.queryPlans.test.ts, separately from delivery reads.
function recoveryMessageReads(statements: ReadonlyArray<string>) {
  const messages = statements.filter((query) =>
    /\b(?:FROM|JOIN)\s+orchestration_v2_projection_messages\b/iu.test(query),
  );
  const probes = messages.filter((query) =>
    query.includes("SELECT 1 FROM orchestration_v2_projection_messages AS message"),
  );
  assert.lengthOf(probes, 1);
  const probe = probes[0]!;
  assert.include(probe, "SELECT child.thread_id FROM orchestration_v2_projection_threads AS child");
  assert.include(probe, "message.thread_id = child.thread_id");
  assert.include(probe, "message.created_at = task.started_at");
  assert.lengthOf(probe.match(/\borchestration_v2_projection_messages\b/gu) ?? [], 1);
  return messages.filter((query) => query !== probe);
}

const reconcileCommandId = (name: string) => CommandId.make(`command:runtime-reconcile:${name}`);

/**
 * A task's delivery record, without the display activity a later run on its child adds.
 * That activity is refreshed from the event stream, so it lands at no fixed moment.
 */
const deliveryRecord = <T extends { readonly childActivity?: unknown }>(task: T) => {
  const { childActivity: _childActivity, ...record } = task;
  return record;
};

const parentProviderThreadId = (threadId: ThreadId) =>
  ProviderThreadId.make(`provider-thread:${String(threadId).replace("thread:", "")}`);

const runEvent = (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly ordinal: number;
  readonly status: OrchestrationV2Run["status"];
  readonly now: DateTime.Utc;
  readonly providerThreadId?: ProviderThreadId;
  readonly userMessageId?: MessageId;
  readonly delegatedCompletion?: OrchestrationV2Run["delegatedCompletion"];
}) => ({
  id: EventId.make(`event:${input.runId}:${input.status}`),
  type: "run.updated" as const,
  threadId: input.threadId,
  runId: input.runId,
  providerInstanceId: modelSelection.instanceId,
  occurredAt: input.now,
  payload: {
    id: input.runId,
    threadId: input.threadId,
    ordinal: input.ordinal,
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    providerThreadId: input.providerThreadId ?? null,
    userMessageId: input.userMessageId ?? MessageId.make(`message:${input.runId}`),
    rootNodeId: null,
    activeAttemptId: null,
    status: input.status,
    requestedAt: input.now,
    startedAt: input.now,
    completedAt: input.status === "running" ? null : input.now,
    checkpointId: null,
    contextHandoffId: null,
    ...(input.delegatedCompletion === undefined
      ? {}
      : { delegatedCompletion: input.delegatedCompletion }),
  },
});

/** A running app-owned task whose child thread's first run the restart cancelled. */
const seedRestartCancelledChild = (input: {
  readonly parentThreadId: ThreadId;
  readonly projectId: ProjectId;
  readonly parentRunId: RunId;
  readonly rootNodeId: NodeId;
  readonly name: string;
  readonly completionWake: "always" | "settled_only";
  readonly continuationPending: boolean;
  /** "completed" seeds a settled turn whose background work the restart cancelled. */
  readonly runStatus?: "cancelled" | "completed";
  /** Background work the restart cancelled on the child's run. */
  readonly lostWork?: OrchestrationV2Run["restartCancelledBackgroundWork"];
  /** The run ended on a quiet spell, so its agent may still continue it by itself. */
  readonly quietEnd?: boolean;
  readonly now: DateTime.Utc;
}) =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const taskId = NodeId.make(`node:${input.name}`);
    const childThreadId = ThreadId.make(`thread:${input.name}`);
    const childRunId = RunId.make(`run:${input.name}:1`);
    yield* eventSink.write({
      commandId: CommandId.make(`command:seed-child:${input.name}`),
      events: [
        {
          id: EventId.make(`event:${input.name}:thread`),
          type: "thread.created",
          threadId: childThreadId,
          occurredAt: input.now,
          payload: {
            createdBy: "agent",
            creationSource: "server",
            id: childThreadId,
            projectId: input.projectId,
            title: input.name,
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: {
              parentThreadId: input.parentThreadId,
              relationshipToParent: "subagent",
              rootThreadId: input.parentThreadId,
            },
            forkedFrom: { type: "node", nodeId: taskId },
            createdAt: input.now,
            updatedAt: input.now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
        },
        {
          id: EventId.make(`event:${input.name}:task`),
          type: "subagent.updated",
          threadId: input.parentThreadId,
          runId: input.parentRunId,
          nodeId: taskId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: input.now,
          payload: {
            id: taskId,
            threadId: input.parentThreadId,
            runId: input.parentRunId,
            parentNodeId: input.rootNodeId,
            origin: "app_owned",
            createdBy: "agent",
            driver,
            providerInstanceId: modelSelection.instanceId,
            providerThreadId: null,
            childThreadId,
            nativeTaskRef: null,
            prompt: `Run ${input.name}.`,
            title: null,
            model: null,
            completionWake: input.completionWake,
            status: "running",
            result: null,
            startedAt: input.now,
            completedAt: null,
            updatedAt: input.now,
          },
        },
      ],
    });
    const childRun = runEvent({
      threadId: childThreadId,
      runId: childRunId,
      ordinal: 1,
      status: input.runStatus ?? "cancelled",
      now: input.now,
    });
    yield* eventSink.writeWithEffects({
      commandId: reconcileCommandId(input.name),
      events: [
        input.lostWork === undefined
          ? childRun
          : {
              ...childRun,
              payload: { ...childRun.payload, restartCancelledBackgroundWork: input.lostWork },
            },
      ],
      effects: [
        ...(input.continuationPending
          ? [
              {
                id: `effect:restart-continuation:${childRunId}`,
                commandId: reconcileCommandId(input.name),
                threadId: childThreadId,
                request: { type: "provider-runtime.continue" as const, sourceRunId: childRunId },
              },
            ]
          : []),
        ...(input.quietEnd === true
          ? [
              {
                id: `effect:provider-continuation:${childRunId}`,
                commandId: reconcileCommandId(input.name),
                threadId: childThreadId,
                request: { type: "provider-continuation.await" as const, sourceRunId: childRunId },
                availableAt: DateTime.add(input.now, { seconds: 30 }),
              },
            ]
          : []),
      ],
    });
    return { taskId, childThreadId, childRunId };
  });

it.layer(Layer.merge(layerTest, ProviderContinuationRequests.layer))(
  "delegated usage-limit recovery",
  (it) => {
    const setup = (name: string) =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const threadId = ThreadId.make(`lead-${name}`);
        const projectId = ProjectId.make(`project-${name}`);
        const runId = RunId.make(`lead-run-${name}`);
        const rootNodeId = NodeId.make(`lead-root-${name}`);
        yield* seedParentWithTerminalTask({
          threadId,
          projectId,
          runId,
          rootNodeId,
          now,
          taskId: NodeId.make(`previous-${name}`),
          deliveryState: "delivered",
        });
        const sink = yield* EventSink.EventSinkV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const lead = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        yield* sink.write({
          commandId: reconcileCommandId(`${name}-lead-done`),
          events: [
            {
              ...runEvent({ threadId, runId, now, ordinal: lead.ordinal, status: "completed" }),
              payload: { ...lead, status: "completed", completedAt: now },
            },
          ],
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId: threadId,
          parentRunId: runId,
          projectId,
          rootNodeId,
          name,
          completionWake: "always",
          continuationPending: false,
          now,
        });
        const read = () => orchestrator.getThreadProjection(child.childThreadId);
        const shell = () => orchestrator.getThreadShell(child.childThreadId);
        const parent = () => orchestrator.getThreadProjection(threadId);
        const fail = (
          run: OrchestrationV2Run,
          minutes = 20,
          failureClass: "usage_limit" | "authentication_error" = "usage_limit",
          more: ReadonlyArray<OrchestrationV2DomainEvent> = [],
        ) =>
          Effect.gen(function* () {
            const now = yield* DateTime.now;
            const resetAt = DateTime.formatIso(DateTime.add(now, { minutes }));
            const error = TurnItemId.make(`error:${run.id}`);
            yield* sink.write({
              commandId: reconcileCommandId(`limit-${run.id}`),
              events: [
                {
                  id: EventId.make(error),
                  type: "turn-item.updated",
                  threadId: child.childThreadId,
                  runId: run.id,
                  occurredAt: now,
                  payload: {
                    id: error,
                    type: "error",
                    threadId: child.childThreadId,
                    runId: run.id,
                    nodeId: run.rootNodeId,
                    providerThreadId: run.providerThreadId,
                    providerTurnId: null,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: 10,
                    status: "failed",
                    title: null,
                    startedAt: now,
                    completedAt: now,
                    updatedAt: now,
                    failure: {
                      class: failureClass,
                      ...(failureClass === "usage_limit" ? { resetAt } : {}),
                      message: failureClass === "usage_limit" ? "Limited" : "Expired login",
                      code: null,
                      retryable: false,
                    },
                  },
                },
                {
                  ...runEvent({
                    threadId: child.childThreadId,
                    runId: run.id,
                    now,
                    ordinal: run.ordinal,
                    status: "failed",
                  }),
                  payload: { ...run, status: "failed", completedAt: now },
                },
                ...more,
              ],
            });
            yield* orchestrator.recoverDelegatedTask(child.childThreadId);
            return resetAt;
          });
        const resume = (resetAt: string) =>
          Effect.gen(function* () {
            const paused = (yield* shell())!;
            assert.isNull(limitRecoveryCommand(paused, false, Date.parse(resetAt) - 1));
            yield* TestClock.adjust(
              Date.parse(resetAt) - DateTime.toEpochMillis(yield* DateTime.now),
            );
            const now = yield* DateTime.now;
            const candidates = yield* Effect.flatMap(
              ProjectionStore.ProjectionStoreV2,
              (projections) =>
                projections.getLimitRecoveryCandidates({ now, autoResume: false, snooze: false }),
            ).pipe(Effect.provide(ProjectionStore.layer));
            const persisted = candidates.find((candidate) => candidate.id === child.childThreadId);
            assert.isDefined(persisted);
            const command = limitRecoveryCommand(persisted!, false, Date.parse(resetAt));
            assert.isNotNull(command);
            yield* orchestrator.dispatch(command!);
            return (yield* read()).runs.at(-1)!;
          });
        return { ...child, threadId, read, shell, parent, fail, resume, orchestrator, sink };
      });

    it.effect(
      "pauses without a result or wake, then resumes on the same selection and delivers completion",
      () =>
        Effect.gen(function* () {
          const task = yield* setup("pause-and-complete");
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          using offered = vi.spyOn(requests, "offer");
          const resetAt = yield* task.fail((yield* task.read()).runs[0]!);
          assert.equal((yield* task.shell())?.limitRecovery?.delegated?.resetAt, resetAt);
          const paused = (yield* task.parent()).subagents.find((row) => row.id === task.taskId);
          assert.equal(paused?.usageLimitPause?.resetAt, resetAt);
          assert.isNull(paused?.result);
          const shell = yield* task.orchestrator.getThreadShell(task.threadId);
          assert.includeDeepMembers(
            [...(shell?.pendingBackgroundTasks ?? [])],
            [
              {
                taskId: task.taskId,
                kind: "subagent",
                childThreadId: task.childThreadId,
                description: "Run pause-and-complete.",
                startedAt: DateTime.formatIso(paused!.startedAt!),
                usageLimitPause: paused!.usageLimitPause,
              },
            ],
          );
          assert.lengthOf((yield* task.parent()).runs, 1);
          assert.equal(offered.mock.calls.length, 0);
          const resumed = yield* task.resume(resetAt);
          assert.notEqual(resumed.id, task.childRunId);
          assert.deepEqual(resumed.modelSelection, modelSelection);
          assert.isNull((yield* task.shell())?.limitRecovery);
          const now = yield* DateTime.now;
          yield* task.sink.write({
            commandId: reconcileCommandId("pause-child-success"),
            events: [
              {
                ...runEvent({
                  threadId: task.childThreadId,
                  runId: resumed.id,
                  now,
                  ordinal: resumed.ordinal,
                  status: "completed",
                }),
                payload: { ...resumed, status: "completed", startedAt: now, completedAt: now },
              },
            ],
          });
          yield* task.orchestrator.recoverDelegatedTask(task.childThreadId);
          const parent = yield* task.parent();
          assert.equal(parent.subagents.find((row) => row.id === task.taskId)?.status, "completed");
          const delivery = parent.runs[0]?.delegatedCompletion?.delivery;
          assert.deepEqual(delivery?.taskIds, [task.taskId]);
          assert.isTrue(
            offered.mock.calls.some(
              ([request]) =>
                request.threadId === task.threadId &&
                request.delegatedCompletion?.messageId === delivery?.messageId,
            ),
          );
        }),
    );

    it.effect("a signed-out subagent never tells its lead to continue on the same account", () =>
      Effect.gen(function* () {
        const task = yield* setup("signed-out");
        yield* task.fail((yield* task.read()).runs[0]!, 0, "authentication_error");
        const failed = (yield* task.parent()).subagents.find((row) => row.id === task.taskId)!;
        assert.equal(failed.status, "failed");
        assert.include(failed.result!, "switch the subagent's model");
        assert.notInclude(failed.result!, "Continue this subagent with t3_thread_send.");
        assert.include(readDelegatedFailureHandoff(failed.result!)?.failure, "Expired login");
      }),
    );

    it.effect("does not wait for a reset already past when the subagent failed", () =>
      Effect.gen(function* () {
        const task = yield* setup("expired-reset");
        yield* task.fail((yield* task.read()).runs[0]!, -1);
        assert.isUndefined((yield* task.shell())?.limitRecovery?.delegated);
        assert.equal(
          (yield* task.parent()).subagents.find((row) => row.id === task.taskId)?.status,
          "failed",
        );
      }),
    );

    it.effect("does not arm a reset beyond a day", () =>
      Effect.gen(function* () {
        const task = yield* setup("late-reset");
        yield* task.fail((yield* task.read()).runs[0]!, 24 * 60 + 1);
        assert.isUndefined((yield* task.shell())?.limitRecovery?.delegated);
        assert.equal(
          (yield* task.parent()).subagents.find((row) => row.id === task.taskId)?.status,
          "failed",
        );
      }),
    );

    it.effect("expires old waits from the rolling allowance", () =>
      Effect.gen(function* () {
        const task = yield* setup("rolling-allowance");
        const first = (yield* task.read()).runs[0]!;
        const second = yield* task.resume(yield* task.fail(first));
        const third = yield* task.resume(yield* task.fail(second));
        yield* TestClock.adjust("24 hours");
        const resetAt = yield* task.fail(third);
        assert.equal((yield* task.shell())?.limitRecovery?.delegated?.resetAt, resetAt);
        assert.lengthOf((yield* task.read()).thread.delegatedLimitWaits ?? [], 1);
      }),
    );

    it.effect("reports the third limit within a rolling day with the last partial reply", () =>
      Effect.gen(function* () {
        const task = yield* setup("third-limit");
        const first = (yield* task.read()).runs[0]!;
        const second = yield* task.resume(yield* task.fail(first));
        const third = yield* task.resume(yield* task.fail(second));
        const now = yield* DateTime.now;
        yield* task.sink.write({
          commandId: reconcileCommandId("partial-assistant-reply"),
          events: [
            {
              id: EventId.make("partial-assistant-reply"),
              type: "message.updated",
              threadId: task.childThreadId,
              runId: second.id,
              occurredAt: now,
              payload: {
                id: MessageId.make("partial-assistant-reply"),
                threadId: task.childThreadId,
                runId: second.id,
                nodeId: second.rootNodeId,
                role: "assistant",
                text: "Finished the build. ".repeat(120),
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "provider",
                createdAt: now,
                updatedAt: now,
              },
            },
          ],
        });
        yield* task.fail(third);
        assert.isUndefined((yield* task.shell())?.limitRecovery?.delegated);
        const failed = (yield* task.parent()).subagents.find((row) => row.id === task.taskId);
        assert.equal(failed?.status, "failed");
        assert.isTrue(
          (yield* task.parent()).contextTransfers.some(
            (transfer) =>
              transfer.type === "subagent_result" && transfer.sourcePoint.runId === third.id,
          ),
        );
        assert.include(failed?.result ?? "", "Partial work: Finished the build.");
        assert.include(failed?.result ?? "", "Continue this subagent with t3_thread_send.");
        assert.isBelow(failed?.result?.length ?? 0, 1580);
      }),
    );

    it.effect("cancelling auto-resume gives the failed task back to the lead immediately", () =>
      Effect.gen(function* () {
        const task = yield* setup("cancel-auto-resume");
        const resetAt = yield* task.fail((yield* task.read()).runs[0]!);
        const update = (autoResume: boolean, commandId: string) =>
          task.orchestrator.dispatch({
            type: "thread.metadata.update",
            commandId: CommandId.make(commandId),
            threadId: task.childThreadId,
            limitRecovery: { runId: task.childRunId, resetAt, autoResume },
          });
        const current = () =>
          task
            .parent()
            .pipe(Effect.map((lead) => lead.subagents.find((row) => row.id === task.taskId)!));
        yield* update(true, "keep-resume");
        assert.equal((yield* current()).usageLimitPause?.resetAt, resetAt);
        yield* update(false, "cancel-resume");
        assert.equal((yield* current()).status, "failed");
        assert.isUndefined((yield* current()).usageLimitPause);
        yield* update(false, "cancel-resume");
        const transfers = (yield* task.parent()).contextTransfers.filter(
          (transfer) =>
            transfer.type === "subagent_result" && transfer.sourcePoint.runId === task.childRunId,
        );
        assert.lengthOf(transfers, 1);
      }),
    );

    it.effect.each(["stop", "interrupt", "cancel", "message", "archive", "settle"] as const)(
      "%s invalidates even an already-read resume command",
      (action) =>
        Effect.gen(function* () {
          const task = yield* setup(`pause-${action}`);
          const resetAt = yield* task.fail((yield* task.read()).runs[0]!);
          const resume = limitRecoveryCommand((yield* task.shell())!, false, Date.parse(resetAt))!;
          const commandId = CommandId.make(`end-pause-${action}`);
          if (action === "message") {
            yield* task.orchestrator.dispatch({
              type: "message.dispatch",
              commandId,
              threadId: task.childThreadId,
              messageId: MessageId.make("lead-follow-up"),
              text: "Continue now",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
              createdBy: "agent",
              creationSource: "mcp",
            });
          } else if (action === "interrupt") {
            yield* task.orchestrator.dispatch({
              type: "run.interrupt",
              commandId,
              threadId: task.childThreadId,
              runId: task.childRunId,
              holdQueue: true,
            });
          } else if (action === "cancel") {
            yield* task.orchestrator.dispatch({
              type: "delegated_task.cancel-requested",
              commandId,
              parentThreadId: task.threadId,
              taskId: task.taskId,
            });
            yield* task.orchestrator.dispatch({
              type: "thread.stop",
              commandId: CommandId.make("stop-cancelled-task"),
              threadId: task.childThreadId,
            });
          } else {
            yield* task.orchestrator.dispatch({
              type: `thread.${action}`,
              commandId,
              threadId: task.childThreadId,
            });
          }
          const before = (yield* task.read()).runs.length;
          assert.isUndefined((yield* task.shell())?.limitRecovery?.delegated);
          yield* TestClock.adjust("21 minutes");
          yield* task.orchestrator.dispatch(resume);
          assert.lengthOf((yield* task.read()).runs, before);
          const ended = (yield* task.parent()).subagents.find((row) => row.id === task.taskId);
          assert.isUndefined(ended?.usageLimitPause);
          // A stopped subagent reports its end; its lead would wait for it for ever.
          if (action === "interrupt") assert.equal(ended?.status, "failed");
        }),
    );

    it.effect.each(["queued", "cancelled"] as const)(
      "a message that is only %s does not end the pause",
      (status) =>
        Effect.gen(function* () {
          const task = yield* setup(`unread-${status}`);
          const run = (yield* task.read()).runs[0]!;
          const runId = RunId.make(`unread-${status}`);
          const now = yield* DateTime.now;
          const event = {
            threadId: task.childThreadId,
            runId,
            now,
            ordinal: run.ordinal + 1,
            status,
          };
          const resetAt = yield* task.fail(run, 20, "usage_limit", [
            {
              ...runEvent(event),
              payload: {
                ...run,
                id: runId,
                ordinal: event.ordinal,
                status: event.status,
                queuePosition: 1,
                userMessageId: MessageId.make(`unread-${status}`),
                requestedAt: now,
                startedAt: null,
                completedAt: null,
              },
            },
          ]);
          const paused = (yield* task.parent()).subagents.find(({ id }) => id === task.taskId);
          assert.equal(paused?.status, "running");
          assert.equal(paused?.usageLimitPause?.resetAt, resetAt);
          const resumed = yield* task.resume(resetAt);
          assert.isAbove(resumed.ordinal, event.ordinal);
          assert.equal(resumed.delegatedLimitContinuationOfRunId, run.id);
        }),
    );

    it.effect.each([
      { name: "behind the current usage limit", minutes: 0 },
      { name: "for a resume that is due, after a computer slept over the reset", minutes: 90 },
    ])("a new subagent notice waits $name", ({ minutes }) =>
      Effect.gen(function* () {
        const task = yield* setup(`notice-while-paused-${minutes}`);
        const run = yield* task.resume(yield* task.fail((yield* task.read()).runs[0]!));
        const resetAt = yield* task.fail(run);
        yield* TestClock.adjust(Duration.minutes(minutes));
        const messageId = MessageId.make("waiting-question");
        yield* task.orchestrator.dispatch({
          type: "message.dispatch",
          threadId: task.childThreadId,
          commandId: CommandId.make(`notice-while-paused-${minutes}`),
          messageId,
          text: "Owner input needed.",
          notification: {
            source: { kind: "delegated_task", taskIds: [NodeId.make("below")] },
            outcome: "updated",
            summary: "Owner input needed.",
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        const paused = yield* task.read();
        assert.equal(paused.runs.find((r) => r.userMessageId === messageId)?.status, "queued");
        assert.equal(paused.thread.limitRecovery?.runId, run.id);
        const resumed = yield* task.resume(resetAt);
        assert.equal(resumed.delegatedLimitContinuationOfRunId, run.id);
      }),
    );

    it.effect("a lead that interrupts a child paused at its limit gets the task's end", () =>
      Effect.gen(function* () {
        const task = yield* setup("pause-agent-interrupt");
        const threads = yield* ThreadManagementService.ThreadManagementService;
        yield* task.fail((yield* task.read()).runs[0]!);
        const row = task
          .parent()
          .pipe(Effect.map(({ subagents }) => subagents.find((it) => it.id === task.taskId)));
        assert.equal((yield* row)?.status, "running");
        const interrupted = yield* threads.interruptThread({
          projectId: (yield* task.read()).thread.projectId,
          commandId: CommandId.make("interrupt-paused-child"),
          threadId: task.childThreadId,
        });
        assert.equal(interrupted.type, "interrupt_requested");
        assert.isUndefined((yield* task.shell())?.limitRecovery?.delegated);
        const ended = yield* row;
        assert.isUndefined(ended?.usageLimitPause);
        assert.equal(ended?.status, "failed");
      }),
    );

    it.effect("deleting a paused child ends its task instead of leaving the lead waiting", () =>
      Effect.gen(function* () {
        const task = yield* setup("pause-delete");
        yield* task.fail((yield* task.read()).runs[0]!);
        const row = task
          .parent()
          .pipe(Effect.map(({ subagents }) => subagents.find((it) => it.id === task.taskId)));
        assert.equal((yield* row)?.status, "running");
        yield* task.orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("delete-paused-child"),
          threadId: task.childThreadId,
        });
        const ended = yield* row;
        assert.equal(ended?.status, "failed");
        assert.isUndefined(ended?.usageLimitPause);
        assert.include(ended?.result ?? "", "Limited");
      }),
    );
  },
);

it.layer(Layer.merge(layerTest, ProviderContinuationRequests.layer))(
  "subagent follow-ups",
  (it) => {
    it.effect("batches 39 staggered subagent results into six bounded lead turns", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:completion-window");
        const runId = RunId.make("run:completion-window");
        const rootNodeId = NodeId.make("node:completion-window");
        yield* seedParentWithTerminalTask({
          threadId,
          runId,
          rootNodeId,
          taskId: NodeId.make("node:completion-window-seed"),
          projectId: ProjectId.make("project:completion-window"),
          deliveryState: "acknowledged",
          now,
        });
        const parent = yield* orchestrator.getThreadProjection(threadId);
        yield* sink.write({
          events: [
            {
              ...runEvent({ threadId, runId, ordinal: 1, status: "completed", now }),
              payload: { ...parent.runs[0]!, status: "completed", completedAt: now },
            },
          ],
        });
        const spawnRunsByTask = new Map<number, RunId>();
        const taskAt = (index: number) => ({
          ...parent.subagents[0]!,
          runId: spawnRunsByTask.get(index) ?? runId,
          id: NodeId.make(`node:completion-window:${index}`),
          childThreadId: ThreadId.make(`thread:completion-window:${index}`),
          remote: { environmentId: EnvironmentId.make("completion-window-remote") },
          completionDelivery: undefined,
          completionWake: "always" as const,
          status: "running" as const,
          result: null,
          completedAt: null,
        });
        const syncTask = (index: number, status: "running" | "completed" | "failed") =>
          Effect.gen(function* () {
            const task = taskAt(index);
            yield* orchestrator.dispatch({
              type: "delegated_task.remote.sync",
              commandId: CommandId.make(`${status}:${task.id}`),
              threadId,
              task:
                status === "running"
                  ? task
                  : {
                      ...task,
                      status,
                      result: `Result ${index}`,
                      completedAt: yield* DateTime.now,
                    },
            });
          });
        const siblings = Array.from({ length: 39 }, (_, index) => taskAt(index));
        yield* Effect.forEach(siblings, (_, index) => syncTask(index, "running"), {
          discard: true,
        });

        const offers: Array<
          NonNullable<
            ProviderContinuationRequests.ProviderContinuationRequest["delegatedCompletion"]
          >
        > = [];
        yield* requests.take.pipe(
          Effect.tap(({ delegatedCompletion }) =>
            Effect.sync(() => {
              if (delegatedCompletion !== undefined) offers.push(delegatedCompletion);
            }),
          ),
          Effect.forever,
          Effect.forkScoped({ startImmediately: true }),
        );
        const turns: Array<{ at: number; ids: ReadonlyArray<NodeId> }> = [];
        let elapsed = 0;
        const advanceTo = (seconds: number) =>
          Effect.gen(function* () {
            yield* TestClock.adjust((seconds - elapsed) * 1_000);
            elapsed = seconds;
            for (const delivery of offers.splice(0)) {
              const deliveredAt = yield* DateTime.now;
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make(`deliver:${delivery.messageId}`),
                threadId,
                messageId: delivery.messageId,
                text: "Subagents finished.",
                attachments: [],
                dispatchMode: { type: "queue_after_active" },
                createdBy: "agent",
                creationSource: "server",
                delegatedCompletion: { ...delivery, taskIds: [] },
              });
              const projection = yield* orchestrator.getThreadProjection(threadId);
              const message = projection.messages.find(({ id }) => id === delivery.messageId)!;
              const wake = projection.runs.find(({ id }) => id === message.runId)!;
              assert.equal(wake.userMessageId, message.id);
              assert.notEqual(wake.status, "queued");
              turns.push({ at: elapsed, ids: message.delegatedCompletion!.taskIds });
              yield* orchestrator.dispatch({
                type: "notification.delivery.accept",
                commandId: CommandId.make(`accept:${message.id}`),
                threadId,
                messageId: message.id,
              });
              yield* sink.write({
                events: [
                  {
                    ...runEvent({
                      threadId,
                      runId: wake.id,
                      ordinal: wake.ordinal,
                      status: "completed",
                      now: deliveredAt,
                    }),
                    payload: { ...wake, status: "completed", completedAt: deliveredAt },
                  },
                ],
              });
            }
          });
        const arrivals = [
          ...Array.from({ length: 32 }, (_, index) => index * 6),
          210,
          216,
          222,
          228,
          260,
          266,
          272,
        ];
        const deadlines = new Set([45, 93, 141, 189, 243]);
        for (const second of [...new Set([...arrivals, ...deadlines])].sort((a, b) => a - b)) {
          yield* advanceTo(second);
          const index = arrivals.indexOf(second);
          if (index < 0) continue;
          yield* syncTask(index, "completed");
          yield* advanceTo(second);
        }
        yield* advanceTo(320);
        assert.deepEqual(
          turns.flatMap(({ ids }) => ids),
          siblings.map(({ id }) => id),
        );
        for (const { at, ids } of turns) {
          for (const id of ids) {
            assert.isAtMost(at - arrivals[siblings.findIndex((task) => task.id === id)]!, 45);
          }
        }
        assert.lengthOf(turns, 6);
        assert.deepEqual(
          turns.map(({ at }) => at),
          [45, 93, 141, 189, 243, 272],
        );

        // Keep an ordinary child running so each urgent case bypasses the window on its own.
        yield* syncTask(39, "running");
        for (const [index, urgent] of (
          ["user message", "subagent question", "failed subagent"] as const
        ).entries()) {
          const pendingIndex = 40 + index * 2;
          yield* syncTask(pendingIndex, "running");
          yield* syncTask(pendingIndex, "completed");
          const start = turns.length;
          yield* advanceTo(elapsed);
          assert.lengthOf(turns, start);
          if (urgent === "failed subagent") {
            yield* syncTask(pendingIndex + 1, "running");
            yield* syncTask(pendingIndex + 1, "failed");
          } else {
            const messageId = MessageId.make(`message:urgent:${index}`);
            const user = urgent === "user message";
            const input = yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`command:urgent:${index}`),
              threadId,
              messageId,
              text: urgent,
              attachments: [],
              ...(user
                ? {
                    createdBy: "user",
                    creationSource: "web",
                    dispatchMode: { type: "start_immediately" },
                  }
                : {
                    createdBy: "agent",
                    creationSource: "server",
                    dispatchMode: { type: "queue_after_active" },
                    notification: {
                      source: { kind: "delegated_task", taskIds: [taskAt(39).id] },
                      outcome: "updated",
                      summary: urgent,
                    },
                  }),
            });
            const started = input.storedEvents.find(
              ({ event }) =>
                event.type === "run.created" && event.payload.userMessageId === messageId,
            )?.event;
            assert.isTrue(started?.type === "run.created" && started.payload.status !== "queued");
            if (started?.type !== "run.created") return;
            const run = started.payload;
            const finishedAt = yield* DateTime.now;
            yield* sink.write({
              events: [
                {
                  ...runEvent({
                    threadId,
                    runId: run.id,
                    ordinal: run.ordinal,
                    status: "completed",
                    now: finishedAt,
                  }),
                  payload: { ...run, status: "completed", completedAt: finishedAt },
                },
              ],
            });
          }
          yield* advanceTo(elapsed);
          const expected = [taskAt(pendingIndex).id];
          if (urgent === "failed subagent") expected.push(taskAt(pendingIndex + 1).id);
          assert.deepEqual(turns.slice(start), [{ at: elapsed, ids: expected }], urgent);
        }

        const start = turns.length;
        const before = elapsed;
        const latest = yield* orchestrator.getThreadProjection(threadId);
        const latestOrdinal = Math.max(...latest.runs.map((run) => run.ordinal));
        const crossRunTasks = [46, 47, 48];
        for (const [offset, index] of crossRunTasks.entries()) {
          const id = RunId.make(`run:completion-window:spawn:${index}`);
          const ordinal = latestOrdinal + offset + 1;
          const event = runEvent({ threadId, runId: id, ordinal, status: "completed", now });
          yield* sink.write({
            events: [
              {
                ...event,
                payload: { ...event.payload, providerThreadId: parent.runs[0]!.providerThreadId },
              },
            ],
          });
          spawnRunsByTask.set(index, id);
          yield* syncTask(index, "running");
        }
        for (const [offset, index] of crossRunTasks.entries()) {
          yield* advanceTo(before + offset * 2);
          yield* syncTask(index, "completed");
        }
        yield* advanceTo(before + 19);
        assert.deepEqual(turns.slice(start), [
          {
            at: before + 19,
            ids: crossRunTasks.map((index) => taskAt(index).id),
          },
        ]);
        const delivered = yield* orchestrator.getThreadProjection(threadId);
        for (const index of crossRunTasks) {
          const task = delivered.subagents.find((row) => row.id === taskAt(index).id);
          assert.equal(task?.completionDelivery?.state, "acknowledged");
          assert.equal(task?.runId, spawnRunsByTask.get(index));
        }

        // Another pair from two lead turns. The reports are saved but the batch write fails.
        for (const index of [49, 50]) {
          spawnRunsByTask.set(index, spawnRunsByTask.get(index - 3)!);
          yield* syncTask(index, "running");
          yield* syncTask(index, "completed");
        }
        const sql = yield* SqlClient.SqlClient;
        yield* sql`CREATE TEMP TRIGGER fail_batch BEFORE UPDATE ON orchestration_v2_projection_runs
          WHEN json_array_length(NEW.payload_json, '$.delegatedCompletion.delivery.taskIds') > 1
          BEGIN SELECT RAISE(ABORT, 'disk full'); END`;
        const prior = turns.length;
        yield* advanceTo(elapsed + 15).pipe(
          Effect.ensuring(sql`DROP TRIGGER fail_batch`.pipe(Effect.orDie)),
        );
        assert.lengthOf(turns, prior);
        yield* advanceTo(elapsed + 1);
        assert.deepEqual(
          turns.slice(prior).map(({ ids }) => ids),
          [[taskAt(49).id, taskAt(50).id]],
        );
        yield* advanceTo(elapsed + 60);
        assert.lengthOf(turns, prior + 1);

        // A permanently removed lead has no saved batch to retry.
        const { tracer, statements } = traceSqlStatements();
        yield* syncTask(51, "running");
        yield* syncTask(51, "completed").pipe(Effect.withTracer(tracer));
        yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}`;
        const leadReads = () =>
          statements.filter((sql) => sql.includes("FROM orchestration_v2_projection_threads"));
        statements.length = 0;
        yield* advanceTo(elapsed + 15);
        assert.isNotEmpty(leadReads(), "the batch found the missing lead");
        statements.length = 0;
        yield* advanceTo(elapsed + 180);
        assert.isEmpty(leadReads(), "the timer stopped retrying the missing lead");
      }),
    );

    it.effect(
      "merges cross-run completion wakes queued behind a live lead turn and on recovery with zero delay",
      () =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const sink = yield* EventSink.EventSinkV2;
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make("thread:zero-delay-merge");
          const projectId = ProjectId.make("project:zero-delay-merge");
          const run1Id = RunId.make("run:zero-delay-merge:1");
          const run2Id = RunId.make("run:zero-delay-merge:2");
          const activeRunId = RunId.make("run:zero-delay-merge:active");
          const task1Id = NodeId.make("task:zero-delay-merge:1");
          const task2Id = NodeId.make("task:zero-delay-merge:2");
          const rootNodeId = NodeId.make("node:zero-delay-merge:root");
          const remoteEnv = EnvironmentId.make("env:tower");

          yield* seedParentWithTerminalTask({
            threadId,
            projectId,
            runId: run1Id,
            rootNodeId,
            taskId: NodeId.make("task:zero-delay-merge:seed"),
            deliveryState: "acknowledged",
            now,
          });
          const seeded = yield* orchestrator.getThreadProjection(threadId);
          const providerThreadId = seeded.runs[0]!.providerThreadId!;

          // Seed a second completed spawning run plus a live active lead run (starting, non-steerable).
          yield* sink.write({
            events: [
              {
                ...runEvent({
                  threadId,
                  runId: run2Id,
                  ordinal: 2,
                  status: "completed",
                  now,
                }),
                payload: {
                  ...runEvent({
                    threadId,
                    runId: run2Id,
                    ordinal: 2,
                    status: "completed",
                    now,
                  }).payload,
                  providerThreadId,
                },
              },
              {
                ...runEvent({
                  threadId,
                  runId: activeRunId,
                  ordinal: 3,
                  status: "starting",
                  now,
                }),
                payload: {
                  ...runEvent({
                    threadId,
                    runId: activeRunId,
                    ordinal: 3,
                    status: "starting",
                    now,
                  }).payload,
                  providerThreadId,
                },
              },
            ],
          });

          const seedSubagent = seeded.subagents[0]!;
          const syncRemote = (
            taskId: NodeId,
            parentRunId: RunId,
            status: "running" | "completed",
          ) =>
            orchestrator.dispatch({
              type: "delegated_task.remote.sync",
              commandId: CommandId.make(`cmd:zero-delay:${taskId}:${status}`),
              threadId,
              task: {
                ...seedSubagent,
                id: taskId,
                threadId,
                runId: parentRunId,
                parentNodeId: rootNodeId,
                childThreadId: ThreadId.make(`child:${taskId}`),
                origin: "app_owned",
                completionDelivery: undefined,
                completionWake: "always",
                remote: { environmentId: remoteEnv },
                title: `Task ${taskId}`,
                prompt: "work",
                status,
                result: status === "completed" ? `Done ${taskId}` : null,
                startedAt: now,
                completedAt: status === "completed" ? now : null,
                updatedAt: now,
              },
            });

          yield* syncRemote(task1Id, run1Id, "running");
          yield* syncRemote(task2Id, run2Id, "running");

          // 1. Task 1 completes while lead turn is starting -> immediately offered and queued as Q1.
          yield* syncRemote(task1Id, run1Id, "completed");
          const offer1 = yield* requests.take;
          assert.equal(offer1.threadId, threadId);
          assert.equal(offer1.delegatedCompletion?.parentRunId, run1Id);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`cmd:dispatch:${offer1.delegatedCompletion!.messageId}`),
            threadId,
            messageId: offer1.delegatedCompletion!.messageId,
            text: "",
            attachments: [],
            createdBy: "agent",
            creationSource: "server",
            dispatchMode: { type: "queue_after_active" },
            delegatedCompletion: {
              parentRunId: offer1.delegatedCompletion!.parentRunId,
              generation: offer1.delegatedCompletion!.generation,
              taskIds: [task1Id],
            },
          });

          // 2. Task 2 (from a DIFFERENT parentRunId!) completes while Q1 is already queued.
          //    It is offered immediately (zero delay) and folds into Q1 instead of queueing Q2.
          yield* syncRemote(task2Id, run2Id, "completed");
          const offer2 = yield* requests.take;
          assert.equal(offer2.threadId, threadId);
          assert.equal(offer2.delegatedCompletion?.parentRunId, run2Id);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`cmd:dispatch:${offer2.delegatedCompletion!.messageId}`),
            threadId,
            messageId: offer2.delegatedCompletion!.messageId,
            text: "",
            attachments: [],
            createdBy: "agent",
            creationSource: "server",
            dispatchMode: { type: "queue_after_active" },
            delegatedCompletion: {
              parentRunId: offer2.delegatedCompletion!.parentRunId,
              generation: offer2.delegatedCompletion!.generation,
              taskIds: [task2Id],
            },
          });

          const afterMerge = yield* orchestrator.getThreadProjection(threadId);
          const queuedRuns = afterMerge.runs.filter((run) => run.status === "queued");
          assert.lengthOf(queuedRuns, 1, "expected a single merged queued wake run, not two");
          const queuedMsg = afterMerge.messages.find(
            (msg) => msg.id === queuedRuns[0]!.userMessageId,
          );
          assert.deepEqual(queuedMsg?.delegatedCompletion?.taskIds, [task1Id, task2Id]);
          assert.include(queuedMsg?.text ?? "", `Done ${task1Id}`);
          assert.include(queuedMsg?.text ?? "", `Done ${task2Id}`);
          assert.isNull(
            afterMerge.runs.find((run) => run.id === run2Id)?.delegatedCompletion?.delivery,
          );

          // Accepting the merged wake acknowledges both cross-run tasks without losing either.
          yield* orchestrator.dispatch({
            type: "notification.delivery.accept",
            commandId: CommandId.make("cmd:zero-delay:accept"),
            threadId,
            messageId: queuedMsg!.id,
          });
          const accepted = yield* orchestrator.getThreadProjection(threadId);
          for (const [id, expectedRunId] of [
            [task1Id, run1Id],
            [task2Id, run2Id],
          ] as const) {
            const row = accepted.subagents.find((s) => s.id === id);
            assert.equal(row?.completionDelivery?.state, "acknowledged");
            assert.equal(row?.runId, expectedRunId);
          }

          // 3. Recovery / offerDelegatedCompletionDeliveries merges multiple already-open
          //    unmaterialized cross-run deliveries into ONE continuation offer with zero delay.
          const recoveryThreadId = ThreadId.make("thread:zero-delay-recovery-merge");
          const recRun1 = RunId.make("run:zero-delay-recovery:1");
          const recRun2 = RunId.make("run:zero-delay-recovery:2");
          const recTask1 = NodeId.make("task:zero-delay-recovery:1");
          const recTask2 = NodeId.make("task:zero-delay-recovery:2");
          yield* seedParentWithTerminalTask({
            threadId: recoveryThreadId,
            projectId: ProjectId.make("project:zero-delay-recovery"),
            runId: recRun1,
            rootNodeId: NodeId.make("node:zero-delay-recovery:1"),
            taskId: recTask1,
            deliveryState: "claimed",
            deliveryTaskIds: [recTask1],
            completionWake: "always",
            now,
          });
          const recSeeded = yield* orchestrator.getThreadProjection(recoveryThreadId);
          const recProviderThreadId = recSeeded.runs[0]!.providerThreadId!;
          const recMsg2 = MessageId.make("message:zero-delay-recovery:2");
          yield* sink.write({
            events: [
              {
                ...runEvent({
                  threadId: recoveryThreadId,
                  runId: recRun2,
                  ordinal: 2,
                  status: "completed",
                  now,
                }),
                payload: {
                  ...runEvent({
                    threadId: recoveryThreadId,
                    runId: recRun2,
                    ordinal: 2,
                    status: "completed",
                    now,
                  }).payload,
                  providerThreadId: recProviderThreadId,
                  delegatedCompletion: {
                    disposition: "open",
                    nextGeneration: 2,
                    delivery: {
                      generation: 1,
                      messageId: recMsg2,
                      taskIds: [recTask2],
                    },
                  },
                },
              },
              {
                id: EventId.make("event:zero-delay-recovery:subagent-2"),
                type: "subagent.updated",
                threadId: recoveryThreadId,
                runId: recRun2,
                nodeId: recTask2,
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: ProviderInstanceId.make("codex"),
                occurredAt: now,
                payload: {
                  ...recSeeded.subagents[0]!,
                  id: recTask2,
                  threadId: recoveryThreadId,
                  runId: recRun2,
                  parentNodeId: NodeId.make("node:zero-delay-recovery:1"),
                  childThreadId: ThreadId.make("child:zero-delay-recovery:2"),
                  origin: "app_owned",
                  completionWake: "always",
                  completionDelivery: { state: "claimed", observedByRunId: null },
                  title: "Rec task 2",
                  prompt: "work",
                  status: "completed",
                  result: "Done rec 2",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                },
              },
            ],
          });

          yield* orchestrator.recoverDelegatedTasks;
          const recOffer = yield* requests.take;
          assert.equal(recOffer.threadId, recoveryThreadId);
          assert.equal(recOffer.delegatedCompletion?.parentRunId, recRun1);
          const recAfter = yield* orchestrator.getThreadProjection(recoveryThreadId);
          assert.deepEqual(
            recAfter.runs.find((r) => r.id === recRun1)?.delegatedCompletion?.delivery?.taskIds,
            [recTask1, recTask2],
          );
          assert.isNull(recAfter.runs.find((r) => r.id === recRun2)?.delegatedCompletion?.delivery);
          // Settle the recovered delivery so it does not leak into later tests on the shared layer.
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd:zero-delay-recovery:deliver"),
            threadId: recoveryThreadId,
            messageId: recOffer.delegatedCompletion!.messageId,
            text: "",
            attachments: [],
            createdBy: "agent",
            creationSource: "server",
            dispatchMode: { type: "queue_after_active" },
            delegatedCompletion: {
              ...recOffer.delegatedCompletion!,
              taskIds: [],
            },
          });
          yield* orchestrator.dispatch({
            type: "notification.delivery.accept",
            commandId: CommandId.make("cmd:zero-delay-recovery:accept"),
            threadId: recoveryThreadId,
            messageId: recOffer.delegatedCompletion!.messageId,
          });
        }),
    );

    it.effect(
      "merges idle windows across provider threads and preserves steer classes and retired queue slots",
      () =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const sink = yield* EventSink.EventSinkV2;
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          const baseNow = yield* DateTime.now;
          const remoteEnv = EnvironmentId.make("env:r6-a");

          // 1. Cross-provider-thread idle window merges into ONE owner at 18 s.
          const ptThreadId = ThreadId.make("thread:r6:cross-pt-window");
          const ptRun1 = RunId.make("run:r6:pt:1");
          const ptRun2 = RunId.make("run:r6:pt:2");
          const ptRoot = NodeId.make("node:r6:pt:root");
          yield* seedParentWithTerminalTask({
            threadId: ptThreadId,
            projectId: ProjectId.make("project:r6:pt"),
            runId: ptRun1,
            rootNodeId: ptRoot,
            taskId: NodeId.make("task:r6:pt:seed"),
            deliveryState: "acknowledged",
            now: baseNow,
          });
          const ptSeeded = yield* orchestrator.getThreadProjection(ptThreadId);
          const p1 = ptSeeded.runs[0]!.providerThreadId!;
          const p2 = ProviderThreadId.make("provider-thread:r6:pt:second");
          const p1Row = ptSeeded.providerThreads.find((r) => r.id === p1)!;
          yield* sink.write({
            events: [
              {
                ...runEvent({
                  threadId: ptThreadId,
                  runId: ptRun1,
                  ordinal: 1,
                  status: "completed",
                  now: baseNow,
                }),
                payload: { ...ptSeeded.runs[0]!, status: "completed", completedAt: baseNow },
              },
              {
                id: EventId.make("event:r6:pt:p2"),
                type: "provider-thread.updated",
                threadId: ptThreadId,
                driver: ProviderDriverKind.make("codex"),
                providerInstanceId: ProviderInstanceId.make("codex"),
                occurredAt: baseNow,
                payload: {
                  ...p1Row,
                  id: p2,
                  nativeThreadRef: {
                    driver: ProviderDriverKind.make("codex"),
                    nativeId: "native:r6:pt:second",
                    strength: "strong",
                  },
                },
              },
              {
                ...runEvent({
                  threadId: ptThreadId,
                  runId: ptRun2,
                  ordinal: 2,
                  status: "completed",
                  now: baseNow,
                }),
                payload: {
                  ...runEvent({
                    threadId: ptThreadId,
                    runId: ptRun2,
                    ordinal: 2,
                    status: "completed",
                    now: baseNow,
                  }).payload,
                  providerThreadId: p2,
                },
              },
            ],
          });

          const ptOffers =
            yield* Queue.unbounded<
              NonNullable<
                ProviderContinuationRequests.ProviderContinuationRequest["delegatedCompletion"]
              >
            >();
          const slotOffers =
            yield* Queue.unbounded<
              NonNullable<
                ProviderContinuationRequests.ProviderContinuationRequest["delegatedCompletion"]
              >
            >();
          const slotThreadId = ThreadId.make("thread:r6:retired-slot");
          yield* requests.take.pipe(
            Effect.tap(({ threadId: offerTid, delegatedCompletion }) => {
              if (delegatedCompletion === undefined) return Effect.void;
              if (offerTid === ptThreadId) return Queue.offer(ptOffers, delegatedCompletion);
              if (offerTid === slotThreadId) return Queue.offer(slotOffers, delegatedCompletion);
              return Effect.void;
            }),
            Effect.forever,
            Effect.forkScoped({ startImmediately: true }),
          );

          const syncPt = (id: NodeId, runId: RunId, status: "running" | "completed") =>
            Effect.gen(function* () {
              const now = yield* DateTime.now;
              yield* orchestrator.dispatch({
                type: "delegated_task.remote.sync",
                commandId: CommandId.make(`cmd:r6:pt:${id}:${status}`),
                threadId: ptThreadId,
                task: {
                  ...ptSeeded.subagents[0]!,
                  id,
                  threadId: ptThreadId,
                  runId,
                  parentNodeId: ptRoot,
                  childThreadId: ThreadId.make(`child:${id}`),
                  origin: "app_owned",
                  completionDelivery: undefined,
                  completionWake: "always",
                  remote: { environmentId: remoteEnv },
                  title: `PT ${id}`,
                  prompt: "work",
                  status,
                  result: status === "running" ? null : `Done ${id}`,
                  startedAt: now,
                  completedAt: status === "running" ? null : now,
                  updatedAt: now,
                },
              });
            });

          const ptKeeper = NodeId.make("task:r6:pt:keeper");
          const ptA = NodeId.make("task:r6:pt:a");
          const ptB = NodeId.make("task:r6:pt:b");
          yield* syncPt(ptKeeper, ptRun1, "running");
          yield* syncPt(ptA, ptRun1, "running");
          yield* syncPt(ptB, ptRun2, "running");
          yield* TestClock.adjust("1 second");
          yield* syncPt(ptA, ptRun1, "completed");
          yield* TestClock.adjust("2 seconds");
          yield* syncPt(ptB, ptRun2, "completed");
          yield* TestClock.adjust("15 seconds");
          assert.lengthOf(yield* Queue.clear(ptOffers), 1);
          const ptAfter = yield* orchestrator.getThreadProjection(ptThreadId);
          assert.deepEqual(
            ptAfter.runs.find((r) => r.id === ptRun1)?.delegatedCompletion?.delivery?.taskIds,
            [ptA, ptB],
          );
          assert.isNull(ptAfter.runs.find((r) => r.id === ptRun2)?.delegatedCompletion?.delivery);

          // 2. Same-steer-class folding + retired queue slot preservation.
          const slotRun1 = RunId.make("run:r6:slot:1");
          const slotRun2 = RunId.make("run:r6:slot:2");
          const slotRun3 = RunId.make("run:r6:slot:3");
          const slotActive = RunId.make("run:r6:slot:active");
          const slotRoot = NodeId.make("node:r6:slot:root");
          const slotNow = yield* DateTime.now;
          yield* seedParentWithTerminalTask({
            threadId: slotThreadId,
            projectId: ProjectId.make("project:r6:slot"),
            runId: slotRun1,
            rootNodeId: slotRoot,
            taskId: NodeId.make("task:r6:slot:seed"),
            deliveryState: "acknowledged",
            now: slotNow,
          });
          const slotSeeded = yield* orchestrator.getThreadProjection(slotThreadId);
          const slotP1 = slotSeeded.runs[0]!.providerThreadId!;
          yield* sink.write({
            events: [
              {
                ...runEvent({
                  threadId: slotThreadId,
                  runId: slotRun1,
                  ordinal: 1,
                  status: "completed",
                  now: slotNow,
                }),
                payload: { ...slotSeeded.runs[0]!, status: "completed", completedAt: slotNow },
              },
              {
                ...runEvent({
                  threadId: slotThreadId,
                  runId: slotRun2,
                  ordinal: 2,
                  status: "completed",
                  now: slotNow,
                }),
                payload: {
                  ...runEvent({
                    threadId: slotThreadId,
                    runId: slotRun2,
                    ordinal: 2,
                    status: "completed",
                    now: slotNow,
                  }).payload,
                  providerThreadId: slotP1,
                },
              },
              {
                ...runEvent({
                  threadId: slotThreadId,
                  runId: slotRun3,
                  ordinal: 3,
                  status: "completed",
                  now: slotNow,
                }),
                payload: {
                  ...runEvent({
                    threadId: slotThreadId,
                    runId: slotRun3,
                    ordinal: 3,
                    status: "completed",
                    now: slotNow,
                  }).payload,
                  providerThreadId: slotP1,
                },
              },
              {
                ...runEvent({
                  threadId: slotThreadId,
                  runId: slotActive,
                  ordinal: 4,
                  status: "starting",
                  now: slotNow,
                }),
                payload: {
                  ...runEvent({
                    threadId: slotThreadId,
                    runId: slotActive,
                    ordinal: 4,
                    status: "starting",
                    now: slotNow,
                  }).payload,
                  providerThreadId: slotP1,
                },
              },
            ],
          });

          const syncSlot = (
            id: NodeId,
            runId: RunId,
            status: "running" | "completed",
            wake: "always" | "settled_only",
          ) =>
            Effect.gen(function* () {
              const now = yield* DateTime.now;
              yield* orchestrator.dispatch({
                type: "delegated_task.remote.sync",
                commandId: CommandId.make(`cmd:r6:slot:${id}:${status}`),
                threadId: slotThreadId,
                task: {
                  ...slotSeeded.subagents[0]!,
                  id,
                  threadId: slotThreadId,
                  runId,
                  parentNodeId: slotRoot,
                  childThreadId: ThreadId.make(`child:${id}`),
                  origin: "app_owned",
                  completionDelivery: undefined,
                  completionWake: wake,
                  remote: { environmentId: remoteEnv },
                  title: `Slot ${id}`,
                  prompt: "work",
                  status,
                  result: status === "running" ? null : `Done ${id}`,
                  startedAt: now,
                  completedAt: status === "running" ? null : now,
                  updatedAt: now,
                },
              });
            });

          const s1 = NodeId.make("task:r6:slot:s1");
          const s2a = NodeId.make("task:r6:slot:s2a");
          const s2b = NodeId.make("task:r6:slot:s2b");
          const s3Settled = NodeId.make("task:r6:slot:s3-settled");
          yield* syncSlot(s1, slotRun1, "running", "always");
          yield* syncSlot(s2a, slotRun2, "running", "always");
          yield* syncSlot(s2b, slotRun2, "running", "always");
          yield* syncSlot(s3Settled, slotRun3, "running", "settled_only");

          yield* syncSlot(s1, slotRun1, "completed", "always");
          const o1 = yield* Queue.take(slotOffers);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`cmd:r6:slot:deliver:${o1.messageId}`),
            threadId: slotThreadId,
            messageId: o1.messageId,
            text: "",
            attachments: [],
            createdBy: "agent",
            creationSource: "server",
            dispatchMode: { type: "queue_after_active" },
            delegatedCompletion: { ...o1, taskIds: [] },
          });

          yield* TestClock.adjust("2 seconds");
          yield* syncSlot(s3Settled, slotRun3, "completed", "settled_only");
          const o3 = yield* Queue.take(slotOffers);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`cmd:r6:slot:deliver:${o3.messageId}`),
            threadId: slotThreadId,
            messageId: o3.messageId,
            text: "",
            attachments: [],
            createdBy: "agent",
            creationSource: "server",
            dispatchMode: { type: "queue_after_active" },
            delegatedCompletion: { ...o3, taskIds: [] },
          });
          assert.lengthOf(
            (yield* orchestrator.getThreadProjection(slotThreadId)).runs.filter(
              (r) => r.status === "queued",
            ),
            2,
          );

          yield* TestClock.adjust("3 seconds");
          const foldTimeMs = DateTime.toEpochMillis(yield* DateTime.now);
          yield* syncSlot(s2a, slotRun2, "completed", "always");
          const o2a = yield* Queue.take(slotOffers);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`cmd:r6:slot:deliver:${o2a.messageId}`),
            threadId: slotThreadId,
            messageId: o2a.messageId,
            text: "",
            attachments: [],
            createdBy: "agent",
            creationSource: "server",
            dispatchMode: { type: "queue_after_active" },
            delegatedCompletion: { ...o2a, taskIds: [] },
          });
          const afterFold = yield* orchestrator.getThreadProjection(slotThreadId);
          const q1Run = afterFold.runs.find((r) => r.userMessageId === o1.messageId)!;
          const startQ1At = yield* DateTime.now;
          const activeRow = afterFold.runs.find((r) => r.id === slotActive)!;
          yield* sink.write({
            events: [
              {
                ...runEvent({
                  threadId: slotThreadId,
                  runId: slotActive,
                  ordinal: activeRow.ordinal,
                  status: "completed",
                  now: startQ1At,
                }),
                payload: { ...activeRow, status: "completed", completedAt: startQ1At },
              },
              {
                ...runEvent({
                  threadId: slotThreadId,
                  runId: q1Run.id,
                  ordinal: q1Run.ordinal,
                  status: "running",
                  now: startQ1At,
                }),
                payload: { ...q1Run, status: "running", startedAt: startQ1At },
              },
            ],
          });

          yield* TestClock.adjust("10 seconds");
          const userMsgId = MessageId.make("message:r6:slot:user");
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd:r6:slot:user"),
            threadId: slotThreadId,
            messageId: userMsgId,
            text: "User follow-up",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
            dispatchMode: { type: "queue_after_active" },
          });

          yield* TestClock.adjust("4 seconds");
          yield* syncSlot(s2b, slotRun2, "completed", "always");
          const o2b = yield* Queue.take(slotOffers);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`cmd:r6:slot:deliver:${o2b.messageId}`),
            threadId: slotThreadId,
            messageId: o2b.messageId,
            text: "",
            attachments: [],
            createdBy: "agent",
            creationSource: "server",
            dispatchMode: { type: "queue_after_active" },
            delegatedCompletion: { ...o2b, taskIds: [] },
          });
          const afterS2b = yield* orchestrator.getThreadProjection(slotThreadId);
          const s2bRun = afterS2b.runs.find((r) => r.userMessageId === o2b.messageId)!;
          const userRun = afterS2b.runs.find((r) => r.userMessageId === userMsgId)!;
          assert.isAtMost(DateTime.toEpochMillis(s2bRun.requestedAt), foldTimeMs);
          assert.isBelow(
            DateTime.toEpochMillis(s2bRun.requestedAt),
            DateTime.toEpochMillis(userRun.requestedAt),
          );

          for (const id of [ptThreadId, slotThreadId]) {
            yield* orchestrator.dispatch({
              type: "thread.archive",
              commandId: CommandId.make(`cmd:r6:a:archive:${id}`),
              threadId: id,
            });
          }
        }),
    );

    it.effect("recovers a reserved delivery without loading unrelated history", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:bounded-delivery-recovery");
        const runId = RunId.make("run:bounded-delivery-recovery");
        const taskId = NodeId.make("task:bounded-delivery-recovery");
        yield* seedParentWithTerminalTask({
          threadId,
          runId,
          taskId,
          projectId: ProjectId.make("project:bounded-delivery-recovery"),
          rootNodeId: NodeId.make("node:bounded-delivery-recovery"),
          deliveryState: "claimed",
          deliveryTaskIds: [taskId],
          completionWake: "always",
          now,
        });
        for (const suffix of ["first", "second"]) {
          yield* sink.write({
            events: [
              {
                id: EventId.make(`event:bounded-delivery-history:${suffix}`),
                type: "message.updated",
                threadId,
                occurredAt: now,
                payload: {
                  id: MessageId.make(`message:bounded-delivery-history:${suffix}`),
                  threadId,
                  runId: null,
                  nodeId: null,
                  createdBy: "user",
                  creationSource: "web",
                  role: "user",
                  text: "Unrelated historical input",
                  attachments: [],
                  streaming: false,
                  createdAt: now,
                  updatedAt: now,
                },
              },
            ],
          });
        }
        // An older build may not understand these records. Neither can own
        // the reserved delivery or have carried a result for this chat.
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO orchestration_v2_projection_runs
            (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
          VALUES ('older-run', ${threadId}, 0, 'codex', 'completed', ${DateTime.formatIso(now)}, '{}')
        `;
        yield* sql`
          INSERT INTO orchestration_v2_projection_subagents
            (subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at, payload_json)
          VALUES ('older-task', ${threadId}, 'older-root', 'codex', 'app_owned', 'completed',
            ${DateTime.formatIso(now)}, '{"completionDelivery":{"state":"delivered"}}')
        `;
        const { statements, tracer } = traceSqlStatements();
        yield* orchestrator.recoverDelegatedTasks.pipe(
          Effect.withTracer(tracer),
          Effect.ensuring(
            Effect.gen(function* () {
              yield* sql`DELETE FROM orchestration_v2_projection_runs WHERE run_id = 'older-run'`;
              yield* sql`DELETE FROM orchestration_v2_projection_subagents WHERE subagent_id = 'older-task'`;
            }).pipe(Effect.orDie),
          ),
        );
        assert.isFalse(statements.some((query) => query.includes("MIN(ordinal)")));
        const messageReads = recoveryMessageReads(statements);
        assert.lengthOf(messageReads, 1);
        assert.isTrue(messageReads.every((query) => query.includes("message_id IN")));
        const wake = yield* requests.take;
        assert.equal(wake.delegatedCompletion?.parentRunId, runId);
      }),
    );
    const outcomes = [
      "completed",
      "failed",
      "interrupted",
      "restarted",
      "stopped",
      "overlapping",
      "unbound",
    ] as const;
    it.effect.each(outcomes)(
      "delivers a %s follow-up independently of the original task",
      (outcome) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          const now = yield* DateTime.now;
          const parentThreadId = ThreadId.make(`thread:followup-${outcome}`);
          const projectId = ProjectId.make(`project:followup-${outcome}`);
          const parentRunId = RunId.make(`run:followup-${outcome}`);
          const rootNodeId = NodeId.make(`node:followup-${outcome}`);
          yield* seedParentWithTerminalTask({
            threadId: parentThreadId,
            projectId,
            runId: parentRunId,
            rootNodeId,
            taskId: NodeId.make(`node:seed-${outcome}`),
            deliveryState: "acknowledged",
            now,
          });
          const child = yield* seedRestartCancelledChild({
            parentThreadId,
            projectId,
            parentRunId,
            rootNodeId,
            name: `followup-child-${outcome}`,
            completionWake: "always",
            continuationPending: false,
            runStatus: "completed",
            now,
          });
          yield* orchestrator.recoverDelegatedTasks;
          let firstWake = yield* requests.take;
          while (firstWake.threadId !== parentThreadId) firstWake = yield* requests.take;
          assert.equal(firstWake.delegatedCompletion?.parentRunId, parentRunId);
          yield* orchestrator.dispatch({
            type: "delegated_task.completion-delivery.acknowledge",
            commandId: CommandId.make(`command:followup-ack-${outcome}`),
            parentThreadId,
            taskId: child.taskId,
            observedByRunId: parentRunId,
          });
          const original = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
            (task) => task.id === child.taskId,
          )!;
          const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.find(
            (run) => run.id === parentRunId,
          )!;
          yield* eventSink.write({
            commandId: reconcileCommandId(`followup-parent-finished-${outcome}`),
            events: [
              {
                id: EventId.make(`event:followup-parent-finished-${outcome}`),
                type: "run.updated",
                threadId: parentThreadId,
                runId: parentRunId,
                occurredAt: now,
                payload: { ...parentRun, status: "completed", completedAt: now },
              },
            ],
          });
          const messageId = MessageId.make(`message:followup-${outcome}`);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: outcome === "failed" ? "user" : "agent",
            creationSource: outcome === "failed" ? "web" : "mcp",
            commandId: CommandId.make(`command:followup-send-${outcome}`),
            threadId: child.childThreadId,
            // `t3 thread send` and unscoped MCP sessions carry no sender thread.
            ...(outcome === "completed" ? {} : { senderThreadId: parentThreadId }),
            messageId,
            text: "Check the same work again.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          const childProjection = yield* orchestrator.getThreadProjection(child.childThreadId);
          let run = childProjection.runs.find((row) => row.userMessageId === messageId)!;
          assert.isDefined(run.delegatedTaskId);
          const workingParent = yield* orchestrator.getShellSnapshot();
          const backgroundTask = workingParent.threads
            .find((thread) => thread.id === parentThreadId)
            ?.pendingBackgroundTasks?.find((task) => task.kind === "subagent");
          assert.equal(backgroundTask?.childThreadId, child.childThreadId);
          if (outcome === "overlapping") {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "agent",
              creationSource: "mcp",
              commandId: CommandId.make("command:overlapping-followup"),
              threadId: child.childThreadId,
              senderThreadId: parentThreadId,
              messageId: MessageId.make("message:overlapping-followup"),
              text: "Keep working on another follow-up.",
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
            });
          }
          if (outcome === "restarted") {
            const cut = { ...run, status: "cancelled" as const, startedAt: now, completedAt: now };
            yield* eventSink.writeWithEffects({
              commandId: reconcileCommandId("followup-restart-cut"),
              events: [
                {
                  id: EventId.make("event:followup-restart-cut"),
                  type: "run.updated",
                  threadId: child.childThreadId,
                  runId: run.id,
                  occurredAt: now,
                  payload: cut,
                },
              ],
              effects: [
                {
                  id: `effect:restart-continuation:${run.id}`,
                  commandId: reconcileCommandId("followup-restart-cut"),
                  threadId: child.childThreadId,
                  request: { type: "provider-runtime.continue", sourceRunId: run.id },
                },
              ],
            });
            yield* orchestrator.recoverDelegatedTasks;
            assert.isNull(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
                (task) => task.id === run.delegatedTaskId,
              )!.result,
            );
            const continuationMessageId = MessageId.make("message:followup-restart-continuation");
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "agent",
              creationSource: "server",
              commandId: CommandId.make("command:followup-restart-continuation"),
              threadId: child.childThreadId,
              restartContinuationOfRunId: run.id,
              messageId: continuationMessageId,
              text: "Continue where you left off.",
              attachments: [],
              dispatchMode: { type: "start_immediately" },
            });
            const continuation = (yield* orchestrator.getThreadProjection(
              child.childThreadId,
            )).runs.find((row) => row.userMessageId === continuationMessageId)!;
            assert.equal(continuation.delegatedTaskId, run.delegatedTaskId);
            run = continuation;
          }
          if (outcome === "stopped") {
            yield* orchestrator.dispatch({
              type: "thread.stop",
              threadId: parentThreadId,
              commandId: CommandId.make(`command:followup-stop-${outcome}`),
            });
          }
          // Reconciliation skips the live terminal listener; recovery must finish this recorded task.
          yield* eventSink.write({
            commandId: reconcileCommandId(`followup-finish-${outcome}`),
            events: [
              {
                id: EventId.make(`event:followup-finish-${outcome}`),
                type: "run.updated",
                threadId: child.childThreadId,
                runId: run.id,
                occurredAt: now,
                payload: {
                  ...run,
                  status:
                    outcome === "stopped"
                      ? "interrupted"
                      : outcome === "restarted" ||
                          outcome === "overlapping" ||
                          outcome === "unbound"
                        ? "completed"
                        : outcome,
                  startedAt: now,
                  completedAt: now,
                },
              },
            ],
          });
          if (outcome === "unbound") {
            // Runs recorded before the binding survived stale updates lost it.
            const sql = yield* SqlClient.SqlClient;
            yield* sql`
              UPDATE orchestration_v2_projection_runs
              SET payload_json = json_remove(payload_json, '$.delegatedTaskId')
              WHERE run_id = ${run.id}
            `;
          }
          yield* orchestrator.recoverDelegatedTasks;
          const finished = yield* orchestrator.getThreadProjection(parentThreadId);
          assert.deepEqual(
            deliveryRecord(finished.subagents.find((task) => task.id === child.taskId)!),
            deliveryRecord(original),
          );
          const followup = finished.subagents.find((task) => task.id === run.delegatedTaskId)!;
          if (outcome === "overlapping") {
            const later = finished.subagents.find(
              (task) =>
                task.childThreadId === child.childThreadId &&
                task.id !== child.taskId &&
                task.id !== followup.id,
            )!;
            assert.equal(later.status, "pending");
            assert.isNull(later.result);
          }
          assert.equal(
            followup.status,
            outcome === "stopped"
              ? "interrupted"
              : outcome === "restarted" || outcome === "overlapping" || outcome === "unbound"
                ? "completed"
                : outcome,
          );
          // Stop leaves it no wake: the lead's next turn reads how it ended.
          assert.deepEqual(followup.completionDelivery, {
            state: outcome === "stopped" ? "pending" : "claimed",
            observedByRunId: null,
            ...(outcome === "stopped" ? { withNextTurn: true } : {}),
          });
          if (outcome !== "stopped") {
            if (outcome === "overlapping") yield* TestClock.adjust("15 seconds");
            let wake = yield* requests.take;
            while (
              wake.threadId !== parentThreadId ||
              wake.delegatedCompletion?.messageId === firstWake.delegatedCompletion?.messageId
            ) {
              wake = yield* requests.take;
            }
            assert.equal(wake.delegatedCompletion?.parentRunId, parentRunId);
            assert.notEqual(
              wake.delegatedCompletion?.messageId,
              firstWake.delegatedCompletion?.messageId,
            );
          }
          assert.equal(
            finished.contextTransfers.filter(
              (transfer) =>
                transfer.type === "subagent_result" &&
                transfer.sourceThreadId === child.childThreadId,
            ).length,
            2,
          );
          yield* orchestrator.recoverDelegatedTasks;
          const recovered = yield* orchestrator.getThreadProjection(parentThreadId);
          assert.equal(recovered.contextTransfers.length, finished.contextTransfers.length);
          if (outcome === "completed") {
            for (const [id, text] of [
              ["team-board:probe", "A teammate has released a file."],
              [
                "mcp:thread-wait-completed:probe",
                "Thread X finished. Read it with t3_thread_read.",
              ],
            ] as const) {
              const queued = id.startsWith("team-board:");
              const messageId = MessageId.make(queued ? id : `message:${id}`);
              yield* orchestrator.dispatch({
                type: "message.dispatch",
                createdBy: "system",
                creationSource: "mcp",
                commandId: CommandId.make(queued ? id : `command:${id}`),
                threadId: child.childThreadId,
                messageId,
                text,
                attachments: [],
                ...(queued ? { explicitQueue: true } : { deliveryIntent: "auto" }),
                dispatchMode: { type: queued ? "queue_after_active" : "start_immediately" },
              });
              const notice = (yield* orchestrator.getThreadProjection(
                child.childThreadId,
              )).runs.find((run) => run.userMessageId === messageId)!;
              assert.isUndefined(notice.delegatedTaskId, id);
            }
            const automaticMessageId = MessageId.make("message:followup-automatic-wake");
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "agent",
              creationSource: "server",
              commandId: CommandId.make("command:followup-automatic-wake"),
              threadId: child.childThreadId,
              messageId: automaticMessageId,
              text: "A monitor reported new output.",
              attachments: [],
              notification: {
                source: { kind: "monitor" },
                outcome: "updated",
                summary: "Monitor updated",
              },
              dispatchMode: { type: "queue_after_active" },
            });
            const automatic = (yield* orchestrator.getThreadProjection(
              child.childThreadId,
            )).runs.find((run) => run.userMessageId === automaticMessageId)!;
            assert.isUndefined(automatic.delegatedTaskId);
            yield* eventSink.write({
              commandId: reconcileCommandId("followup-automatic-finished"),
              events: [
                {
                  id: EventId.make("event:followup-automatic-finished"),
                  type: "run.updated",
                  threadId: child.childThreadId,
                  runId: automatic.id,
                  occurredAt: now,
                  payload: { ...automatic, status: "completed", startedAt: now, completedAt: now },
                },
              ],
            });
            yield* orchestrator.recoverDelegatedTasks;
            const afterAutomatic = yield* orchestrator.getThreadProjection(parentThreadId);
            assert.deepEqual(
              afterAutomatic.subagents.map(deliveryRecord),
              recovered.subagents.map(deliveryRecord),
            );
            assert.equal(afterAutomatic.contextTransfers.length, recovered.contextTransfers.length);
            const control = yield* seedRestartCancelledChild({
              parentThreadId,
              projectId,
              parentRunId,
              rootNodeId,
              name: "followup-control-child",
              completionWake: "always",
              continuationPending: false,
              runStatus: "completed",
              now,
            });
            yield* orchestrator.recoverDelegatedTasks;
            const afterControl = yield* orchestrator.getThreadProjection(parentThreadId);
            assert.equal(
              afterControl.subagents.find((task) => task.id === control.taskId)?.completionDelivery
                ?.state,
              "claimed",
            );
            assert.equal(
              afterControl.contextTransfers.filter(
                (transfer) =>
                  transfer.type === "subagent_result" &&
                  transfer.sourceThreadId === control.childThreadId,
              ).length,
              1,
            );
          }
        }),
    );
  },
);

const replayedCapture = (threadId: ThreadId, runId: RunId) => ({
  id: `effect:checkpoint.capture:${runId}`,
  commandId: reconcileCommandId(runId),
  threadId,
  request: {
    type: "checkpoint.capture" as const,
    runId,
    scopeId: CheckpointScopeId.make("scope:replay"),
  },
});

it.layer(Layer.merge(layerTest, ProviderContinuationRequests.layer))(
  "follow-up nested work",
  (it) => {
    it.effect.each(["before", "after", "dispose"] as const)(
      "offers the next sibling after an unaccepted steer (%s)",
      (when) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const sink = yield* EventSink.EventSinkV2;
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make(`thread:refused-${when}`);
          const runId = RunId.make(`run:refused-${when}`);
          const first = NodeId.make(`task:first-${when}`);
          const second = NodeId.make(`task:second-${when}`);
          const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);
          yield* seedParentWithTerminalTask({
            threadId,
            runId,
            taskId: first,
            projectId: ProjectId.make(`project:refused-${when}`),
            rootNodeId: NodeId.make(`root:refused-${when}`),
            deliveryState: "claimed",
            completionWake: "always",
            deliveryTaskIds: [first],
            now,
          });
          const task = (yield* orchestrator.getThreadProjection(threadId)).subagents[0]!;
          // The first notification was steered into an existing turn. No receipt arrived.
          yield* sink.write({
            events: [
              {
                id: EventId.make(`event:${first}`),
                type: "message.updated",
                threadId,
                runId,
                occurredAt: now,
                payload: {
                  id: messageId,
                  threadId,
                  runId,
                  nodeId: task.parentNodeId,
                  role: "user",
                  text: "First task finished",
                  attachments: [],
                  streaming: false,
                  createdBy: "agent",
                  creationSource: "server",
                  createdAt: now,
                  updatedAt: now,
                  delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [first] },
                },
              },
              {
                id: EventId.make(`event:${second}`),
                type: "subagent.updated",
                threadId,
                runId,
                nodeId: second,
                occurredAt: now,
                payload: {
                  ...task,
                  id: second,
                  completionWake: "settled_only",
                  completionDelivery: { state: "pending", observedByRunId: null },
                },
              },
            ],
          });
          const release = orchestrator.dispatch({
            type: "delegated_task.wake-policy",
            commandId: CommandId.make(`release:${second}`),
            parentThreadId: threadId,
            taskId: second,
            completionWake: "always",
          });
          if (when !== "after") yield* release;
          yield* orchestrator.dispatch({
            ...(when === "dispose"
              ? { type: "delegated_task.completion-delivery.dispose" as const }
              : {
                  type: "delegated_task.completion-delivery.acknowledge" as const,
                  observedByRunId: runId,
                }),
            commandId: CommandId.make(`read:${first}`),
            parentThreadId: threadId,
            taskId: first,
          });
          if (when === "after") yield* release;
          const after = yield* orchestrator.getThreadProjection(threadId);
          const delivery = after.runs[0]?.delegatedCompletion?.delivery;
          assert.deepEqual(delivery?.taskIds, [second]);
          assert.equal(delivery?.generation, 2);
          assert.equal(
            after.subagents.find((row) => row.id === first)?.completionDelivery?.state,
            when === "dispose" ? "disposed" : "acknowledged",
          );
          const offer = (yield* requests.take).delegatedCompletion;
          assert.equal(offer?.messageId, delivery?.messageId);
          yield* orchestrator.dispatch({
            type: "notification.delivery.accept",
            commandId: CommandId.make(`late:${first}`),
            threadId,
            messageId,
          });
          const late = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(late.runs[0]?.delegatedCompletion?.delivery, delivery);
          // The worker has not dispatched it yet. The receipt reoffers the very same message.
          assert.deepEqual((yield* requests.take).delegatedCompletion, offer);
        }),
    );

    it.effect("checkpoint replay offers the same sibling wake after the first offer fails", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:checkpoint-wake");
        const parentRunId = RunId.make("run:checkpoint-parent");
        const first = NodeId.make("node:checkpoint-first");
        const sibling = NodeId.make("node:checkpoint-sibling");
        yield* seedParentWithTerminalTask({
          threadId,
          projectId: ProjectId.make("project:checkpoint"),
          runId: parentRunId,
          rootNodeId: NodeId.make("node:checkpoint-root"),
          taskId: first,
          deliveryState: "claimed",
          completionWake: "always",
          deliveryTaskIds: [first],
          now,
        });
        const origin = yield* orchestrator.getThreadProjection(threadId);
        const messageId = origin.runs[0]!.delegatedCompletion!.delivery!.messageId;
        const runId = RunId.make("run:checkpoint-delivery");
        const event = runEvent({
          threadId,
          runId,
          now,
          ordinal: 2,
          status: "completed",
          userMessageId: messageId,
        });
        yield* sink.writeWithEffects({
          commandId: reconcileCommandId(runId),
          events: [
            {
              id: EventId.make("event:checkpoint-delivery"),
              type: "message.updated",
              threadId,
              runId,
              occurredAt: now,
              payload: {
                id: messageId,
                threadId,
                runId,
                nodeId: null,
                role: "user",
                text: "First result",
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "server",
                createdAt: now,
                updatedAt: now,
                delegatedCompletion: { parentRunId, generation: 1, taskIds: [first] },
              },
            },
            {
              id: EventId.make("event:checkpoint-sibling"),
              type: "subagent.updated",
              threadId,
              runId: parentRunId,
              nodeId: sibling,
              occurredAt: now,
              payload: {
                ...origin.subagents[0]!,
                id: sibling,
                completionDelivery: { state: "pending", observedByRunId: null },
              },
            },
            {
              ...event,
              payload: { ...event.payload, checkpointId: CheckpointId.make("checkpoint:delivery") },
            },
          ],
          effects: [replayedCapture(threadId, runId)],
        });
        using offer = vi
          .spyOn(requests, "offer")
          .mockImplementationOnce(() => Effect.die("offer failed"));
        yield* worker.drain();
        const settled = yield* orchestrator.getThreadProjection(threadId);
        const delivery = settled.runs.find((run) => run.id === parentRunId)!.delegatedCompletion!
          .delivery!;
        assert.deepEqual(delivery.taskIds, [sibling]);
        assert.equal(
          settled.subagents.find((task) => task.id === first)?.completionDelivery?.observedByRunId,
          runId,
        );
        yield* TestClock.adjust("100 millis");
        yield* worker.drain();
        assert.lengthOf(offer.mock.calls, 2);
        assert.deepEqual(
          offer.mock.calls.map(([request]) => request.delegatedCompletion?.messageId),
          [delivery.messageId, delivery.messageId],
        );
        assert.equal((yield* requests.take).delegatedCompletion?.generation, 2);
      }),
    );

    it.effect("a late unobserved read wakes a pending result instead of consuming it", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:late-read-live");
        const runId = RunId.make("run:late-read-live");
        const taskId = NodeId.make("task:late-read-live");
        yield* seedParentWithTerminalTask({
          threadId,
          projectId: ProjectId.make("project:late-read-live"),
          runId,
          rootNodeId: NodeId.make("root:late-read-live"),
          taskId,
          deliveryState: "pending",
          now,
        });
        const acknowledge = (key: string) =>
          orchestrator.dispatch({
            type: "delegated_task.completion-delivery.acknowledge",
            commandId: CommandId.make(`command:late-read-live:${key}`),
            parentThreadId: threadId,
            taskId,
            observedByRunId: null,
          });
        const before = yield* orchestrator.getThreadProjection(threadId);
        // Nobody read it in a live turn, and the spawning run still holds the result.
        const liveRead = yield* acknowledge("live");
        assert.lengthOf(liveRead.storedEvents, 0);
        const parent = before.runs.find((run) => run.id === runId)!;
        yield* sink.write({
          events: [
            {
              id: EventId.make("event:late-read-live:parent-ended"),
              type: "run.updated",
              threadId,
              runId,
              occurredAt: now,
              payload: { ...parent, status: "completed", completedAt: now },
            },
          ],
        });
        yield* acknowledge("ended");
        const wake = yield* requests.take;
        assert.equal(wake.threadId, threadId);
        assert.equal(wake.delegatedCompletion?.parentRunId, runId);
        const after = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(
          after.subagents.find((task) => task.id === taskId)?.completionDelivery?.state,
          "claimed",
        );
        assert.deepEqual(
          after.runs.find((run) => run.id === runId)?.delegatedCompletion?.delivery?.taskIds,
          [taskId],
        );
        const repeated = yield* acknowledge("repeated");
        assert.lengthOf(repeated.storedEvents, 0);
        yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.dispose",
          commandId: CommandId.make("command:late-read-live:dispose"),
          parentThreadId: threadId,
          taskId,
        });
      }),
    );

    it.effect("gives a background wake to the follow-up that started the work", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make("thread:followup-wake-owner-parent");
        const projectId = ProjectId.make("project:followup-wake-owner");
        const parentRunId = RunId.make("run:followup-wake-owner-parent");
        const rootNodeId = NodeId.make("node:followup-wake-owner-parent");
        yield* seedParentWithTerminalTask({
          threadId: parentThreadId,
          projectId,
          runId: parentRunId,
          rootNodeId,
          taskId: NodeId.make("node:followup-wake-owner-seed"),
          deliveryState: "acknowledged",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId,
          name: "followup-wake-owner-child",
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        yield* orchestrator.recoverDelegatedTasks;
        const parent = yield* orchestrator.getThreadProjection(parentThreadId);
        const childProviderThread = {
          ...parent.providerThreads[0]!,
          id: ProviderThreadId.make("provider-thread:followup-wake-owner-child"),
          appThreadId: child.childThreadId,
        };
        const roster = (name: string, runId: RunId, tasks: ReadonlyArray<string>) => ({
          id: EventId.make(`event:followup-wake-owner-roster-${name}`),
          type: "provider-thread.updated" as const,
          threadId: child.childThreadId,
          runId,
          driver,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: {
            ...childProviderThread,
            pendingBackgroundTasks: tasks.map((taskId) => ({
              taskId,
              kind: "command" as const,
              wakesAgent: true as const,
            })),
          },
        });
        const send = (name: string, text: string) =>
          Effect.gen(function* () {
            const messageId = MessageId.make(`message:followup-wake-owner-send-${name}`);
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "agent",
              creationSource: "mcp",
              commandId: CommandId.make(`command:followup-wake-owner-send-${name}`),
              threadId: child.childThreadId,
              senderThreadId: parentThreadId,
              messageId,
              text,
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
            });
            return (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
              (run) => run.userMessageId === messageId,
            )!;
          });
        const answerAndEnd = (name: string, run: OrchestrationV2Run, text: string) => [
          {
            id: EventId.make(`event:followup-wake-owner-answer-${name}`),
            type: "message.updated" as const,
            threadId: child.childThreadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              id: MessageId.make(`message:followup-wake-owner-answer-${name}`),
              threadId: child.childThreadId,
              runId: run.id,
              nodeId: null,
              role: "assistant" as const,
              text,
              attachments: [],
              streaming: false,
              createdBy: "agent" as const,
              creationSource: "server" as const,
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            id: EventId.make(`event:followup-wake-owner-completed-${name}`),
            type: "run.updated" as const,
            threadId: child.childThreadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed" as const, startedAt: now, completedAt: now },
          },
        ];

        // Follow-up A starts an awaited build, replies with a progress note and ends its turn.
        const runA = yield* send("a", "Start the build in the background and report when done.");
        yield* eventSink.write({
          commandId: reconcileCommandId("followup-wake-owner-a-ended"),
          events: [roster("a", runA.id, ["build"]), ...answerAndEnd("a", runA, "STARTED")],
        });
        yield* orchestrator.recoverDelegatedTasks;

        // Follow-up B answers while A's build still runs.
        const runB = yield* send("b", "Reply with exactly NOTED.");
        yield* eventSink.write({
          commandId: reconcileCommandId("followup-wake-owner-b-ended"),
          events: [roster("b", runB.id, ["build"]), ...answerAndEnd("b", runB, "NOTED")],
        });
        yield* orchestrator.recoverDelegatedTasks;
        const beforeWake = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
        assert.equal(beforeWake.find((task) => task.id === runB.delegatedTaskId)?.result, "NOTED");
        assert.equal(
          beforeWake.find((task) => task.id === runA.delegatedTaskId)?.status,
          "running",
        );

        const wake = (kind: "subagent" | "command" | "background_task") =>
          Effect.gen(function* () {
            const wakeMessageId = MessageId.make(`message:followup-wake-owner-${kind}`);
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "agent",
              creationSource: "server",
              ...(kind === "background_task" ? { threadSendCompletion: true as const } : {}),
              commandId: CommandId.make(`command:followup-wake-owner-${kind}`),
              threadId: child.childThreadId,
              messageId: wakeMessageId,
              text: "Background activity updated",
              notification: {
                source: { kind },
                outcome: "completed",
                summary: `${kind} finished`,
              },
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
            });
            return (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
              (run) => run.userMessageId === wakeMessageId,
            )!;
          });
        // Neither a native child result nor a thread-send reply owns the build.
        for (const kind of ["subagent", "background_task"] as const) {
          const unrelated = yield* wake(kind);
          assert.isUndefined(unrelated.delegatedTaskId);
          yield* eventSink.write({
            commandId: reconcileCommandId(`followup-wake-owner-unrelated-${kind}`),
            events: answerAndEnd(kind, unrelated, "Other work finished"),
          });
          yield* orchestrator.recoverDelegatedTasks;
        }
        const wakeRun = yield* wake("command");
        yield* eventSink.write({
          commandId: reconcileCommandId("followup-wake-owner-wake-ended"),
          events: [
            roster("settled", wakeRun.id, []),
            ...answerAndEnd("wake", wakeRun, "FINAL REPORT: BUILD-DONE"),
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;

        const childTasks = (yield* orchestrator.getThreadProjection(
          parentThreadId,
        )).subagents.filter((task) => task.childThreadId === child.childThreadId);
        assert.deepEqual(
          childTasks.map((task) => task.id).toSorted(),
          [child.taskId, runA.delegatedTaskId!, runB.delegatedTaskId!].toSorted(),
        );
        const followupA = childTasks.find((task) => task.id === runA.delegatedTaskId);
        assert.equal(followupA?.result, "FINAL REPORT: BUILD-DONE");
        assert.equal(wakeRun.delegatedTaskId, runA.delegatedTaskId);
        assert.equal(childTasks.find((task) => task.id === runB.delegatedTaskId)?.result, "NOTED");
      }),
    );

    // A's own subagent ends while B runs, and its result joins B's turn: that turn answers both.
    it.effect("a turn that answers two follow-ups tells the lead of both in one wake", () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const name = "two-follow-ups";
        const threadId = ThreadId.make(`thread:${name}`);
        const projectId = ProjectId.make(`project:${name}`);
        const runId = RunId.make(`run:${name}`);
        const rootNodeId = NodeId.make(`node:${name}`);
        yield* seedParentWithTerminalTask({
          threadId,
          projectId,
          runId,
          rootNodeId,
          taskId: NodeId.make(`node:${name}-settled`),
          deliveryState: "delivered",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId: threadId,
          projectId,
          parentRunId: runId,
          rootNodeId,
          name: `${name}-child`,
          completionWake: "settled_only",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        yield* orchestrator.recoverDelegatedTasks;
        const childThreadId = child.childThreadId;
        const childTasks = Effect.map(orchestrator.getThreadProjection(threadId), (lead) =>
          lead.subagents.filter((task) => task.childThreadId === childThreadId),
        );
        const send = (key: string, text: string) =>
          Effect.gen(function* () {
            const messageId = MessageId.make(`message:${name}:${key}`);
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "agent",
              creationSource: "mcp",
              commandId: CommandId.make(`command:${name}:${key}`),
              threadId: childThreadId,
              senderThreadId: threadId,
              messageId,
              text,
              attachments: [],
              dispatchMode: { type: "queue_after_active" },
            });
            return (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
              (run) => run.userMessageId === messageId,
            )!;
          });
        const end = (key: string, run: OrchestrationV2Run) => ({
          id: EventId.make(`event:${name}:${key}-ended`),
          type: "run.updated" as const,
          threadId: childThreadId,
          runId: run.id,
          occurredAt: now,
          payload: { ...run, status: "completed" as const, startedAt: now, completedAt: now },
        });

        const runA = yield* send("a", "Have a subagent check the build.");
        const grandchild = yield* seedRestartCancelledChild({
          parentThreadId: childThreadId,
          projectId,
          parentRunId: runA.id,
          rootNodeId: runA.rootNodeId!,
          name: `${name}-grandchild`,
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        yield* sink.write({
          commandId: reconcileCommandId(`${name}-a`),
          events: [end("a", runA)],
        });
        const runB = yield* send("b", "Also check the tests.");
        const nested = (yield* orchestrator.getThreadProjection(childThreadId)).subagents.find(
          (task) => task.id === grandchild.taskId,
        )!;
        yield* sink.write({
          commandId: reconcileCommandId(`${name}-b`),
          events: [
            {
              id: EventId.make(`event:${name}:nested`),
              type: "subagent.updated",
              threadId: childThreadId,
              runId: runA.id,
              nodeId: nested.id,
              occurredAt: now,
              payload: {
                ...nested,
                status: "completed",
                result: "The build is fine.",
                completedAt: now,
                completionDelivery: { state: "delivered", observedByRunId: runB.id },
              },
            },
            {
              id: EventId.make(`event:${name}:steered-wake`),
              type: "message.updated",
              threadId: childThreadId,
              runId: runB.id,
              occurredAt: now,
              payload: {
                id: MessageId.make(`message:${name}:steered-wake`),
                threadId: childThreadId,
                runId: runB.id,
                nodeId: null,
                role: "user",
                text: "The build is fine.",
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "server",
                createdAt: now,
                updatedAt: now,
                delegatedCompletion: {
                  parentRunId: runA.id,
                  generation: 1,
                  taskIds: [grandchild.taskId],
                },
              },
            },
            {
              id: EventId.make(`event:${name}:answer`),
              type: "message.updated",
              threadId: childThreadId,
              runId: runB.id,
              occurredAt: now,
              payload: {
                id: MessageId.make(`message:${name}:answer`),
                threadId: childThreadId,
                runId: runB.id,
                nodeId: null,
                role: "assistant",
                text: "Build and tests are fine.",
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "server",
                createdAt: now,
                updatedAt: now,
              },
            },
            end("b", runB),
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;

        const followUps = (yield* childTasks).filter((task) =>
          [runA.delegatedTaskId, runB.delegatedTaskId].includes(task.id),
        );
        assert.deepEqual(
          followUps.map((task) => [task.status, task.result, task.completionDelivery?.state]),
          [
            ["completed", "Build and tests are fine.", "claimed"],
            ["completed", "Build and tests are fine.", "claimed"],
          ],
        );
        const lead = yield* orchestrator.getThreadProjection(threadId);
        const told = lead.runs.flatMap((run) => run.delegatedCompletion?.delivery?.taskIds ?? []);
        for (const task of followUps) assert.include(told, task.id);
        assert.lengthOf(
          lead.contextTransfers.filter((transfer) => transfer.sourcePoint.runId === runB.id),
          1,
        );
      }),
    );

    it.effect.each(["nested", "background"] as const)(
      "waits for %s work and publishes the continuation result",
      (kind) =>
        Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const sink = yield* EventSink.EventSinkV2;
          const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
          const now = yield* DateTime.now;
          const threadId = ThreadId.make(`thread:followup-wait-${kind}`);
          const projectId = ProjectId.make(`project:followup-wait-${kind}`);
          const runId = RunId.make(`run:followup-wait-${kind}`);
          const rootNodeId = NodeId.make(`node:followup-wait-${kind}`);
          yield* seedParentWithTerminalTask({
            threadId,
            projectId,
            runId,
            rootNodeId,
            taskId: NodeId.make(`node:followup-wait-settled-${kind}`),
            deliveryState: "delivered",
            now,
          });
          const child = yield* seedRestartCancelledChild({
            parentThreadId: threadId,
            projectId,
            parentRunId: runId,
            rootNodeId,
            name: `followup-wait-child-${kind}`,
            completionWake: "always",
            continuationPending: false,
            runStatus: "completed",
            now,
          });
          yield* orchestrator.recoverDelegatedTasks;
          const messageId = MessageId.make(`message:followup-wait-${kind}`);
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "agent",
            creationSource: "mcp",
            commandId: CommandId.make(`command:followup-wait-${kind}`),
            threadId: child.childThreadId,
            senderThreadId: threadId,
            messageId,
            text: "Wait for the remaining work.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          const controls = yield* orchestrator.getThreadProjection(child.childThreadId);
          const run = controls.runs.find((run) => run.userMessageId === messageId)!;
          const taskId = run.delegatedTaskId!;
          const grandchild =
            kind === "nested"
              ? yield* seedRestartCancelledChild({
                  parentThreadId: child.childThreadId,
                  projectId,
                  parentRunId: run.id,
                  rootNodeId: run.rootNodeId!,
                  name: `followup-wait-grandchild-${kind}`,
                  completionWake: "always",
                  continuationPending: false,
                  runStatus: "completed",
                  now,
                })
              : undefined;
          const providerThread = controls.providerThreads.find(
            (thread) => thread.id === run.providerThreadId,
          )!;
          if (kind === "background") {
            yield* sink.write({
              commandId: reconcileCommandId(`followup-roster-${kind}`),
              events: [
                {
                  id: EventId.make(`event:followup-roster-${kind}`),
                  type: "provider-thread.updated",
                  threadId: child.childThreadId,
                  driver,
                  occurredAt: now,
                  payload: {
                    ...providerThread,
                    pendingBackgroundTasks: [{ taskId: "background", kind: "background_task" }],
                  },
                },
              ],
            });
          }
          yield* sink.write({
            commandId: reconcileCommandId(`followup-root-ended-${kind}`),
            events: [
              {
                id: EventId.make(`event:followup-root-ended-${kind}`),
                type: "run.updated",
                threadId: child.childThreadId,
                runId: run.id,
                occurredAt: now,
                payload: { ...run, status: "completed", startedAt: now, completedAt: now },
              },
            ],
          });
          yield* orchestrator.recoverDelegatedTask(child.childThreadId, run.id);
          const waiting = (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
            (task) => task.id === taskId,
          )!;
          assert.isNull(waiting.result);
          assert.equal(waiting.status, "running");
          assert.isTrue(
            yield* orchestrator.delegatedTaskResultPending(child.childThreadId, taskId),
          );
          if (grandchild !== undefined) {
            yield* orchestrator.recoverDelegatedTask(
              grandchild.childThreadId,
              grandchild.childRunId,
            );
            let request = yield* requests.take;
            while (request.threadId !== child.childThreadId) request = yield* requests.take;
            const delivery = request.delegatedCompletion!;
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "agent",
              creationSource: "server",
              commandId: CommandId.make(`command:followup-nested-wake-${kind}`),
              threadId: child.childThreadId,
              messageId: delivery.messageId,
              text: "Nested work finished.",
              attachments: [],
              delegatedCompletion: { ...delivery, taskIds: [grandchild.taskId] },
              notification: {
                source: { kind: "delegated_task", taskIds: [grandchild.taskId] },
                outcome: "completed",
                summary: "Finished",
              },
              dispatchMode: { type: "queue_after_active" },
            });
          } else {
            yield* sink.write({
              commandId: reconcileCommandId(`followup-roster-cleared-${kind}`),
              events: [
                {
                  id: EventId.make(`event:followup-roster-cleared-${kind}`),
                  type: "provider-thread.updated",
                  threadId: child.childThreadId,
                  driver,
                  occurredAt: now,
                  payload: { ...providerThread, pendingBackgroundTasks: [] },
                },
              ],
            });
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              createdBy: "agent",
              creationSource: "provider",
              commandId: CommandId.make(`command:followup-background-wake-${kind}`),
              threadId: child.childThreadId,
              messageId: MessageId.make(`message:followup-background-wake-${kind}`),
              text: "Background work finished.",
              attachments: [],
              notification: {
                source: { kind: "background_task" },
                outcome: "completed",
                summary: "Finished",
              },
              dispatchMode: { type: "queue_after_active" },
            });
          }
          const afterWake = yield* orchestrator.getThreadProjection(child.childThreadId);
          const wake = afterWake.runs.toSorted((a, b) => b.ordinal - a.ordinal)[0]!;
          assert.notEqual(wake.id, run.id);
          assert.isTrue(
            yield* orchestrator.delegatedTaskResultPending(child.childThreadId, taskId),
          );
          yield* sink.write({
            commandId: reconcileCommandId(`followup-wake-ended-${kind}`),
            events: [
              {
                id: EventId.make(`event:followup-wake-result-${kind}`),
                type: "message.updated",
                threadId: child.childThreadId,
                runId: wake.id,
                occurredAt: now,
                payload: {
                  id: MessageId.make(`message:followup-final-${kind}`),
                  threadId: child.childThreadId,
                  runId: wake.id,
                  nodeId: null,
                  role: "assistant",
                  text: "Final nested result.",
                  attachments: [],
                  streaming: false,
                  createdBy: "agent",
                  creationSource: "provider",
                  createdAt: now,
                  updatedAt: now,
                },
              },
              {
                id: EventId.make(`event:followup-wake-ended-${kind}`),
                type: "run.updated",
                threadId: child.childThreadId,
                runId: wake.id,
                occurredAt: now,
                payload: {
                  ...wake,
                  status: "completed",
                  startedAt: now,
                  completedAt: DateTime.add(now, { seconds: 1 }),
                },
              },
            ],
          });
          // Recovery settles delivery cohorts after child results, so the next pass
          // can publish the task whose final turn consumed this cohort.
          yield* orchestrator.recoverDelegatedTasks;
          yield* orchestrator.recoverDelegatedTasks;
          const finished = (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
            (task) => task.id === taskId,
          )!;
          assert.equal(finished.result, "Final nested result.");
          assert.isFalse(
            yield* orchestrator.delegatedTaskResultPending(child.childThreadId, taskId),
          );
        }),
    );
  },
);

it.effect("holds a child for app monitors and settles when their deliveries drain", () =>
  Effect.gen(function* () {
    let open = true;
    const settled = yield* Queue.unbounded<ThreadId>();
    const monitors = Layer.mock(MonitorService.MonitorService)({
      canDeliver: () => true,
      ownsCwd: () => false,
      hasOpenWork: () => open,
      settled: Stream.fromQueue(settled),
    });
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:app-monitor-parent");
      const projectId = ProjectId.make("project:app-monitor-parent");
      const runId = RunId.make("run:app-monitor-parent");
      const rootNodeId = NodeId.make("node:app-monitor-parent");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make("node:app-monitor-settled"),
        deliveryState: "delivered",
        now,
      });
      const child = yield* seedRestartCancelledChild({
        parentThreadId: threadId,
        projectId,
        parentRunId: runId,
        rootNodeId,
        name: "app-monitor-child",
        completionWake: "always",
        continuationPending: false,
        runStatus: "completed",
        now,
      });
      yield* orchestrator.recoverDelegatedTasks;
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
          (task) => task.id === child.taskId,
        )?.status,
        "running",
      );
      assert.isTrue(yield* orchestrator.delegatedTaskResultPending(child.childThreadId));
      const afterSequence = yield* sink.latestSequence();
      const finished = yield* sink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === child.taskId &&
            stored.event.payload.status === "completed",
        ),
        Stream.runHead,
        Effect.forkChild,
      );
      open = false;
      yield* Queue.offer(settled, child.childThreadId);
      yield* Fiber.join(finished);
      assert.isFalse(yield* orchestrator.delegatedTaskResultPending(child.childThreadId));
    }).pipe(Effect.provide(layerTest.pipe(Layer.provide(monitors))));
  }).pipe(Effect.scoped),
);

it.layer(layerTest)("delegated tasks whose agent goes on by itself", (it) => {
  // On 2026-11-21 an Antigravity (Gemini 4 Neon) child's held run ended on a quiet spell after
  // "Finalizing the second commit", and agy went on in a new run seconds later. The parent was
  // woken with the unfinished summary and acted on a half-done worktree.
  it.effect("waits for the continuation's result, or settles on the run's own after a grace", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:quiet-parent");
      const projectId = ProjectId.make("project:quiet-parent");
      const runId = RunId.make("run:quiet-parent");
      const rootNodeId = NodeId.make("node:quiet-parent-root");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make("node:quiet-parent-settled"),
        deliveryState: "delivered",
        now,
      });
      const child = (name: string) =>
        seedRestartCancelledChild({
          parentThreadId: threadId,
          projectId,
          parentRunId: runId,
          rootNodeId,
          name,
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          quietEnd: true,
          now,
        });
      const message = (input: {
        readonly threadId: ThreadId;
        readonly runId: RunId;
        readonly id: string;
        readonly text: string;
        readonly notification?: boolean;
      }) => ({
        id: EventId.make(`event:${input.id}`),
        type: "message.updated" as const,
        threadId: input.threadId,
        runId: input.runId,
        occurredAt: now,
        payload: {
          id: MessageId.make(input.id),
          threadId: input.threadId,
          runId: input.runId,
          nodeId: null,
          role: input.notification === true ? ("user" as const) : ("assistant" as const),
          text: input.text,
          attachments: [],
          streaming: false,
          createdBy: "agent" as const,
          creationSource: input.notification === true ? ("provider" as const) : ("server" as const),
          ...(input.notification === true
            ? {
                notification: {
                  source: { kind: "background_task" as const },
                  outcome: "updated" as const,
                  summary: "A background command finished.",
                },
              }
            : {}),
          createdAt: now,
          updatedAt: now,
        },
      });
      const continued = yield* child("quiet-continued-child");
      const ended = yield* child("quiet-ended-child");
      yield* eventSink.write({
        commandId: CommandId.make("command:quiet-children:replies"),
        events: [
          message({
            threadId: continued.childThreadId,
            runId: continued.childRunId,
            id: "message:quiet-continued-child:interim",
            text: "Finalizing the second commit.",
          }),
          message({
            threadId: ended.childThreadId,
            runId: ended.childRunId,
            id: "message:quiet-ended-child:report",
            text: "Pushed both commits.",
          }),
        ],
      });
      yield* orchestrator.recoverDelegatedTasks;

      const held = yield* orchestrator.getThreadProjection(threadId);
      for (const { taskId, childThreadId } of [continued, ended]) {
        const task = held.subagents.find((row) => row.id === taskId);
        assert.equal(task?.status, "running");
        assert.isNull(task?.result ?? null);
        assert.isTrue(yield* orchestrator.delegatedTaskResultPending(childThreadId));
      }

      // agy goes on in a new run that opens on the finished command's notification.
      const afterSequence = yield* eventSink.latestSequence();
      const continuationRunId = RunId.make("run:quiet-continued-child:2");
      const notificationId = "message:quiet-continued-child:wake";
      yield* eventSink.write({
        commandId: CommandId.make("command:quiet-continued-child:continued"),
        events: [
          message({
            threadId: continued.childThreadId,
            runId: continuationRunId,
            id: notificationId,
            text: "The background command finished.",
            notification: true,
          }),
          message({
            threadId: continued.childThreadId,
            runId: continuationRunId,
            id: "message:quiet-continued-child:report",
            text: "Both commits are in and the suites pass.",
          }),
          runEvent({
            threadId: continued.childThreadId,
            runId: continuationRunId,
            ordinal: 2,
            status: "completed",
            userMessageId: MessageId.make(notificationId),
            now,
          }),
        ],
      });
      yield* eventSink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === continued.taskId &&
            stored.event.payload.result !== null,
        ),
        Stream.take(1),
        Stream.runDrain,
      );
      const afterContinuation = yield* orchestrator.getThreadProjection(threadId);
      const continuedTask = afterContinuation.subagents.find((row) => row.id === continued.taskId);
      assert.equal(continuedTask?.status, "completed");
      assert.equal(continuedTask?.result, "Both commits are in and the suites pass.");
      assert.isNull(
        afterContinuation.subagents.find((row) => row.id === ended.taskId)?.result ?? null,
      );

      // The other agent never goes on: once the grace passes, its run's own reply is the result.
      yield* TestClock.adjust("30 seconds");
      yield* worker.drain();
      const settled = yield* orchestrator.getThreadProjection(threadId);
      const endedTask = settled.subagents.find((row) => row.id === ended.taskId);
      assert.equal(endedTask?.status, "completed");
      assert.equal(endedTask?.result, "Pushed both commits.");
      assert.isFalse(yield* orchestrator.delegatedTaskResultPending(ended.childThreadId));
    }),
  );

  it.effect(
    "cancels pending provider-continuation grace and settles the child task on thread.stop",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:quiet-stop-parent");
        const runId = RunId.make("run:quiet-stop-parent");
        const rootNodeId = NodeId.make("node:quiet-stop-parent");
        const projectId = ProjectId.make("project:quiet-stop-parent");
        yield* seedParentWithTerminalTask({
          threadId,
          runId,
          taskId: NodeId.make("task:quiet-stop-anchor"),
          projectId,
          rootNodeId,
          deliveryState: "acknowledged",
          deliveryTaskIds: [NodeId.make("task:quiet-stop-anchor")],
          completionWake: "always",
          now,
        });
        const quietChild = yield* seedRestartCancelledChild({
          parentThreadId: threadId,
          projectId,
          parentRunId: runId,
          rootNodeId,
          name: "quiet-stop-child",
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          quietEnd: true,
          now,
        });
        yield* eventSink.write({
          commandId: CommandId.make("command:quiet-stop-child:reply"),
          events: [
            {
              id: EventId.make("event:quiet-stop-child:reply"),
              type: "message.updated" as const,
              threadId: quietChild.childThreadId,
              runId: quietChild.childRunId,
              occurredAt: now,
              payload: {
                id: MessageId.make("message:quiet-stop-child:reply"),
                threadId: quietChild.childThreadId,
                runId: quietChild.childRunId,
                nodeId: null,
                role: "assistant" as const,
                text: "Done with the first pass.",
                attachments: [],
                streaming: false,
                createdBy: "agent" as const,
                creationSource: "server" as const,
                createdAt: now,
                updatedAt: now,
              },
            },
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;
        assert.isTrue(yield* orchestrator.delegatedTaskResultPending(quietChild.childThreadId));

        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("command:quiet-stop-child:stop"),
          threadId: quietChild.childThreadId,
          reason: "Stopped by user.",
        });

        // Without waiting 30s for the grace timer, Stop cancels the continuation wait and settles.
        assert.isFalse(yield* orchestrator.delegatedTaskResultPending(quietChild.childThreadId));
        const parentProjection = yield* orchestrator.getThreadProjection(threadId);
        const task = parentProjection.subagents.find((row) => row.id === quietChild.taskId);
        assert.equal(task?.status, "completed");
        assert.equal(task?.result, "Done with the first pass.");
      }),
  );
});

it.layer(layerTest)("delegated tasks across a server restart", (it) => {
  it.effect("recovers a real task result after a mid-turn monitor steer", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:steered-monitor-parent");
      const projectId = ProjectId.make("project:steered-monitor-parent");
      const runId = RunId.make("run:steered-monitor-parent");
      const rootNodeId = NodeId.make("node:steered-monitor-parent-root");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make("node:steered-monitor-parent-settled"),
        deliveryState: "delivered",
        now,
      });
      const child = yield* seedRestartCancelledChild({
        parentThreadId: threadId,
        projectId,
        parentRunId: runId,
        rootNodeId,
        name: "steered-monitor-child",
        completionWake: "always",
        continuationPending: false,
        runStatus: "completed",
        now,
      });
      const run = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs[0]!;
      yield* eventSink.write({
        commandId: reconcileCommandId("steered-monitor-message"),
        events: [
          {
            id: EventId.make("event:steered-monitor-message"),
            type: "message.updated",
            threadId: child.childThreadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              id: MessageId.make("message:steered-monitor-message"),
              threadId: child.childThreadId,
              runId: run.id,
              nodeId: null,
              role: "user",
              text: "Monitor output during real work",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "server",
              createdAt: now,
              updatedAt: now,
              notification: { source: { kind: "monitor" }, outcome: "updated", summary: "Output" },
            },
          },
        ],
      });
      yield* orchestrator.recoverDelegatedTasks;
      const parent = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(parent.subagents.find((task) => task.id === child.taskId)?.status, "completed");
      assert.isTrue(
        parent.contextTransfers.some(
          (transfer) =>
            transfer.type === "subagent_result" && transfer.sourcePoint.runId === run.id,
        ),
      );
    }),
  );

  it.effect(
    "settles a task whose run's result the parent already holds, without a second handover",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:handed-over-parent");
        const projectId = ProjectId.make("project:handed-over-parent");
        const runId = RunId.make("run:handed-over-parent");
        const rootNodeId = NodeId.make("node:handed-over-parent-root");
        yield* seedParentWithTerminalTask({
          threadId,
          projectId,
          runId,
          rootNodeId,
          taskId: NodeId.make("node:handed-over-parent-settled"),
          deliveryState: "delivered",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId: threadId,
          projectId,
          parentRunId: runId,
          rootNodeId,
          name: "handed-over-child",
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        yield* orchestrator.recoverDelegatedTasks;
        const settled = yield* orchestrator.getThreadProjection(threadId);
        const task = settled.subagents.find((candidate) => candidate.id === child.taskId)!;
        assert.equal(task.status, "completed");

        // The result was handed over, but the task's own record still reads
        // running: a follow-up that shares the run, or a write lost in between.
        // Its run is bound to it, as a follow-up's is, which flags it for recovery.
        const childRun = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs[0]!;
        yield* eventSink.write({
          commandId: reconcileCommandId("handed-over-reopened"),
          events: [
            {
              id: EventId.make("event:handed-over-bound-run"),
              type: "run.updated",
              threadId: child.childThreadId,
              runId: childRun.id,
              providerInstanceId: childRun.providerInstanceId,
              occurredAt: now,
              payload: { ...childRun, delegatedTaskId: child.taskId },
            },
            {
              id: EventId.make("event:handed-over-reopened"),
              type: "subagent.updated",
              threadId,
              ...(task.runId === null ? {} : { runId: task.runId }),
              nodeId: task.id,
              driver: task.driver,
              occurredAt: now,
              payload: { ...task, status: "running", result: null, completedAt: null },
            },
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;

        const parent = yield* orchestrator.getThreadProjection(threadId);
        const recovered = parent.subagents.find((candidate) => candidate.id === child.taskId)!;
        assert.equal(recovered.status, "completed");
        assert.isNotNull(recovered.result);
        assert.equal(
          parent.contextTransfers.filter(
            (transfer) =>
              transfer.type === "subagent_result" &&
              transfer.sourceThreadId === child.childThreadId,
          ).length,
          1,
        );
      }),
  );

  it.effect("holds a restart-cancelled child for its continuation's result", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:restart-parent");
      const projectId = ProjectId.make("project:restart-parent");
      const runId = RunId.make("run:restart-parent");
      const rootNodeId = NodeId.make("node:restart-parent-root");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make("node:restart-parent-settled"),
        deliveryState: "delivered",
        now,
      });
      const child = (
        name: string,
        continuationPending: boolean,
        runStatus?: "cancelled" | "completed",
      ) =>
        seedRestartCancelledChild({
          parentThreadId: threadId,
          projectId,
          parentRunId: runId,
          rootNodeId,
          name,
          completionWake: "always",
          continuationPending,
          ...(runStatus === undefined ? {} : { runStatus }),
          now,
        });
      const resumed = yield* child("restart-resumed-child", true);
      const stopped = yield* child("restart-stopped-child", false);
      // Settled with only background work left: its interim reply is not the result.
      const backgrounded = yield* child("restart-backgrounded-child", true, "completed");
      // A second restart cut the first continuation before it started.
      const recut = yield* child("restart-recut-child", false);
      const recutContinuationId = RunId.make("run:restart-recut-child:2");
      const recutCommandId = CommandId.make("command:restart-recut-child:reconcile");
      const recutRun = runEvent({
        threadId: recut.childThreadId,
        runId: recutContinuationId,
        ordinal: 2,
        status: "cancelled",
        now,
      });
      yield* eventSink.writeWithEffects({
        commandId: recutCommandId,
        events: [
          {
            ...recutRun,
            payload: {
              ...recutRun.payload,
              startedAt: null,
              restartContinuationOfRunId: recut.childRunId,
            },
          },
        ],
        effects: [
          {
            id: `effect:restart-continuation:${recutContinuationId}`,
            commandId: recutCommandId,
            threadId: recut.childThreadId,
            request: { type: "provider-runtime.continue", sourceRunId: recutContinuationId },
          },
        ],
      });

      yield* orchestrator.recoverDelegatedTasks;

      const recovered = yield* orchestrator.getThreadProjection(threadId);
      const task = (id: NodeId) => recovered.subagents.find((row) => row.id === id);
      assert.equal(task(stopped.taskId)?.status, "cancelled");
      assert.equal(task(stopped.taskId)?.completionDelivery?.state, "claimed");
      assert.equal(task(resumed.taskId)?.status, "running");
      assert.isNull(task(resumed.taskId)?.result ?? null);
      assert.equal(task(backgrounded.taskId)?.status, "running");
      assert.isNull(task(backgrounded.taskId)?.result ?? null);
      assert.equal(task(recut.taskId)?.status, "running");
      assert.isTrue(yield* orchestrator.delegatedTaskResultPending(recut.childThreadId));
      assert.isTrue(yield* orchestrator.delegatedTaskResultPending(resumed.childThreadId));
      assert.isFalse(yield* orchestrator.delegatedTaskResultPending(stopped.childThreadId));
      // A replayed first continuation settling must not release the second one's hold.
      yield* orchestrator.recoverDelegatedTask(recut.childThreadId, recut.childRunId);
      const replayed = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(replayed.subagents.find((row) => row.id === recut.taskId)?.status, "running");
      // A caller that read the cancelled run before the child resumed sees it as pending.
      yield* eventSink.write({
        commandId: CommandId.make("command:restart-stopped-child:resumed"),
        events: [
          runEvent({
            threadId: stopped.childThreadId,
            runId: RunId.make("run:restart-stopped-child:2"),
            ordinal: 2,
            status: "running",
            now,
          }),
        ],
      });
      assert.isTrue(yield* orchestrator.delegatedTaskResultPending(stopped.childThreadId));
      assert.isFalse(
        recovered.contextTransfers.some(
          (transfer) => transfer.sourceThreadId === resumed.childThreadId,
        ),
      );

      // The continuation's own run finishing settles the task with its result.
      const afterSequence = yield* eventSink.latestSequence();
      const continuationRunId = RunId.make("run:restart-resumed-child:2");
      yield* eventSink.write({
        commandId: CommandId.make("command:restart-resumed-child:completed"),
        events: [
          {
            id: EventId.make("event:restart-resumed-child:result"),
            type: "message.updated",
            threadId: resumed.childThreadId,
            runId: continuationRunId,
            occurredAt: now,
            payload: {
              id: MessageId.make("message:restart-resumed-child:result"),
              threadId: resumed.childThreadId,
              runId: continuationRunId,
              nodeId: null,
              role: "assistant",
              text: "Finished after the restart.",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "server",
              createdAt: now,
              updatedAt: now,
            },
          },
          runEvent({
            threadId: resumed.childThreadId,
            runId: continuationRunId,
            ordinal: 2,
            status: "completed",
            now,
          }),
        ],
      });
      const settled = yield* eventSink
        .stream({ afterSequence, eventType: "subagent.updated" })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" &&
              stored.event.payload.id === resumed.taskId,
          ),
          Stream.take(1),
          Stream.runHead,
        );
      assert.isTrue(settled._tag === "Some");
      const finished = yield* orchestrator.getThreadProjection(threadId);
      const finishedTask = finished.subagents.find((row) => row.id === resumed.taskId);
      assert.equal(finishedTask?.status, "completed");
      assert.equal(finishedTask?.result, "Finished after the restart.");
    }),
  );

  it.effect(
    "starts a child cut during workspace setup again instead of reporting it cancelled",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:restart-setup-parent");
        const projectId = ProjectId.make("project:restart-setup-parent");
        const runId = RunId.make("run:restart-setup-parent");
        const rootNodeId = NodeId.make("node:restart-setup-parent-root");
        yield* seedParentWithTerminalTask({
          threadId,
          projectId,
          runId,
          rootNodeId,
          taskId: NodeId.make("node:restart-setup-parent-settled"),
          deliveryState: "delivered",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId: threadId,
          projectId,
          parentRunId: runId,
          rootNodeId,
          name: "restart-setup-child",
          completionWake: "always",
          continuationPending: true,
          now,
        });
        // As recorded: the run never started; the restart cancelled it and its
        // workspace preparation while the setup script ran.
        const cut = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs[0]!;
        const workspacePreparation = {
          type: "worktree" as const,
          baseRef: "c3ab362681",
          startFromOrigin: false,
        };
        yield* eventSink.write({
          commandId: reconcileCommandId("restart-setup-child:records"),
          events: [
            {
              id: EventId.make("event:restart-setup-child:never-started"),
              type: "run.updated",
              threadId: child.childThreadId,
              runId: cut.id,
              providerInstanceId: cut.providerInstanceId,
              occurredAt: now,
              payload: { ...cut, startedAt: null, workspacePreparation },
            },
            {
              id: EventId.make("event:restart-setup-child:task-message"),
              type: "message.updated",
              threadId: child.childThreadId,
              runId: cut.id,
              occurredAt: now,
              payload: {
                id: cut.userMessageId,
                threadId: child.childThreadId,
                runId: cut.id,
                nodeId: null,
                role: "user",
                text: "Goal: fix the failing check.",
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "mcp",
                createdAt: now,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("event:restart-setup-child:preparation"),
              type: "turn-item.updated",
              threadId: child.childThreadId,
              runId: cut.id,
              occurredAt: now,
              payload: {
                id: TurnItemId.make("turn-item:restart-setup-child:preparation"),
                threadId: child.childThreadId,
                runId: cut.id,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 2,
                status: "cancelled",
                title: "Starting setup script",
                startedAt: now,
                completedAt: now,
                updatedAt: now,
                type: "command_execution",
                input: "Preparing workspace",
              },
            },
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;

        yield* continueRestartedRun({
          threadId: child.childThreadId,
          sourceRunId: child.childRunId,
        }).pipe(
          Effect.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: true })),
        );

        const restarted = yield* orchestrator.getThreadProjection(child.childThreadId);
        const again = restarted.runs.find((run) => run.restartContinuationOfRunId === cut.id);
        assert.equal(again?.status, "preparing");
        assert.deepEqual(again?.workspacePreparation, workspacePreparation);
        assert.equal(
          restarted.messages.find((message) => message.id === again?.userMessageId)?.text,
          "Goal: fix the failing check.",
        );
        yield* orchestrator.recoverDelegatedTasks;
        const parent = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(parent.subagents.find((row) => row.id === child.taskId)?.status, "running");
        assert.isTrue(yield* orchestrator.delegatedTaskResultPending(child.childThreadId));
      }),
  );

  it.effect("settles a restart-cancelled child whose continuation declines to start", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:restart-declined-parent");
      const projectId = ProjectId.make("project:restart-declined-parent");
      const runId = RunId.make("run:restart-declined-parent");
      const rootNodeId = NodeId.make("node:restart-declined-parent-root");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make("node:restart-declined-parent-settled"),
        deliveryState: "delivered",
        now,
      });
      const child = yield* seedRestartCancelledChild({
        parentThreadId: threadId,
        projectId,
        parentRunId: runId,
        rootNodeId,
        name: "restart-declined-child",
        completionWake: "always",
        continuationPending: true,
        now,
      });
      yield* orchestrator.recoverDelegatedTasks;
      const held = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(held.subagents.find((row) => row.id === child.taskId)?.status, "running");

      yield* continueRestartedRun({
        threadId: child.childThreadId,
        sourceRunId: child.childRunId,
      }).pipe(
        Effect.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: false })),
      );

      const settled = yield* orchestrator.getThreadProjection(threadId);
      const task = settled.subagents.find((row) => row.id === child.taskId);
      assert.equal(task?.status, "cancelled");
      assert.equal(task?.completionDelivery?.state, "claimed");
    }),
  );

  it.effect("reports a child whose monitor the restart cut as interrupted, not completed", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:restart-monitor-parent");
      const projectId = ProjectId.make("project:restart-monitor-parent");
      const runId = RunId.make("run:restart-monitor-parent");
      const rootNodeId = NodeId.make("node:restart-monitor-parent-root");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make("node:restart-monitor-parent-settled"),
        deliveryState: "delivered",
        now,
      });
      // The child ended its turn to wait on a gate monitor; the restart cut it.
      const child = yield* seedRestartCancelledChild({
        parentThreadId: threadId,
        projectId,
        parentRunId: runId,
        rootNodeId,
        name: "restart-monitor-child",
        completionWake: "always",
        continuationPending: true,
        runStatus: "completed",
        lostWork: [{ kind: "monitor", label: "Gate attempt 9" }],
        now,
      });
      yield* orchestrator.recoverDelegatedTasks;
      const held = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(held.subagents.find((row) => row.id === child.taskId)?.status, "running");

      // Continuation is off, so the cut run is the outcome. It still goes to the parent.
      yield* continueRestartedRun({
        threadId: child.childThreadId,
        sourceRunId: child.childRunId,
      }).pipe(
        Effect.provide(ServerSettings.layerTest({ continueThreadsAfterServerUpdate: false })),
      );

      const settled = yield* orchestrator.getThreadProjection(threadId);
      const task = settled.subagents.find((row) => row.id === child.taskId);
      assert.equal(task?.status, "interrupted");
      assert.equal(task?.result, "Child task ended with status interrupted.");
      assert.equal(task?.completionDelivery?.state, "claimed");
    }),
  );

  // A running provider turn does not prove the provider consumed the delivery
  // (Claude marks the turn running before it reads the prompt), so a cut
  // delivery is offered again even when a continuation resumes that turn.
  it.effect("re-offers a cut delivery even when a continuation resumes its turn", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const seed = (name: string, continuationPending: boolean) =>
        Effect.gen(function* () {
          const threadId = ThreadId.make(`thread:${name}`);
          const runId = RunId.make(`run:${name}`);
          const taskId = NodeId.make(`node:${name}-task`);
          const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);
          const deliveryRunId = RunId.make(`run:${name}:delivery`);
          yield* seedParentWithTerminalTask({
            threadId,
            projectId: ProjectId.make(`project:${name}`),
            runId,
            rootNodeId: NodeId.make(`node:${name}-root`),
            taskId,
            deliveryState: "claimed",
            completionWake: "always",
            deliveryTaskIds: [taskId],
            now,
          });
          yield* eventSink.writeWithEffects({
            commandId: reconcileCommandId(name),
            events: [
              {
                id: EventId.make(`event:${name}:delivery-message`),
                type: "message.updated",
                threadId,
                runId: deliveryRunId,
                occurredAt: now,
                payload: {
                  id: messageId,
                  threadId,
                  runId: deliveryRunId,
                  nodeId: null,
                  role: "user",
                  text: `Delegated task ${taskId} reached a terminal state.`,
                  attachments: [],
                  streaming: false,
                  createdBy: "agent",
                  creationSource: "server",
                  createdAt: now,
                  updatedAt: now,
                  delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [taskId] },
                },
              },
              runEvent({
                threadId,
                runId: deliveryRunId,
                ordinal: 2,
                status: "cancelled",
                now,
                providerThreadId: parentProviderThreadId(threadId),
                userMessageId: messageId,
              }),
            ],
            effects: continuationPending
              ? [
                  {
                    id: `effect:restart-continuation:${deliveryRunId}`,
                    commandId: reconcileCommandId(name),
                    threadId,
                    request: { type: "provider-runtime.continue", sourceRunId: deliveryRunId },
                  },
                ]
              : [],
          });
          return { threadId, runId, taskId };
        });
      const cut = yield* seed("delivery-cut", false);
      const resumed = yield* seed("delivery-resumed", true);

      yield* orchestrator.recoverDelegatedTasks;

      for (const seeded of [cut, resumed]) {
        const projection = yield* orchestrator.getThreadProjection(seeded.threadId);
        assert.deepEqual(
          projection.subagents.find((row) => row.id === seeded.taskId)?.completionDelivery?.state,
          "claimed",
        );
        const delivery = projection.runs.find((row) => row.id === seeded.runId)?.delegatedCompletion
          ?.delivery;
        assert.equal(delivery?.generation, 2);
        assert.deepEqual(delivery?.taskIds, [seeded.taskId]);
      }
    }),
  );

  // 2026-11-22: a restart cut a lead 4 minutes into the wake it was answering, and the same
  // result arrived again as a second wake, so the lead redid its review.
  it.effect("does not re-offer a cut delivery the lead already answered", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:delivery-answered");
      const runId = RunId.make("run:delivery-answered");
      const taskId = NodeId.make("node:delivery-answered-task");
      const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);
      const deliveryRunId = RunId.make("run:delivery-answered:delivery");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId: ProjectId.make("project:delivery-answered"),
        runId,
        rootNodeId: NodeId.make("node:delivery-answered-root"),
        taskId,
        deliveryState: "claimed",
        completionWake: "always",
        deliveryTaskIds: [taskId],
        now,
      });
      yield* eventSink.writeWithEffects({
        commandId: reconcileCommandId("delivery-answered"),
        events: [
          {
            id: EventId.make("event:delivery-answered:message"),
            type: "message.updated",
            threadId,
            runId: deliveryRunId,
            occurredAt: now,
            payload: {
              id: messageId,
              threadId,
              runId: deliveryRunId,
              nodeId: null,
              role: "user",
              text: `Delegated task ${taskId} reached a terminal state.`,
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "server",
              createdAt: now,
              updatedAt: now,
              delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [taskId] },
            },
          },
          {
            id: EventId.make("event:delivery-answered:reply"),
            type: "turn-item.updated",
            threadId,
            runId: deliveryRunId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("turn-item:delivery-answered:reply"),
              type: "assistant_message",
              threadId,
              runId: deliveryRunId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "completed",
              title: null,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              messageId: MessageId.make("message:delivery-answered:reply"),
              text: "Reviewing the subagent's diff.",
              streaming: false,
            },
          },
          runEvent({
            threadId,
            runId: deliveryRunId,
            ordinal: 2,
            status: "cancelled",
            now,
            providerThreadId: parentProviderThreadId(threadId),
            userMessageId: messageId,
          }),
        ],
        effects: [
          {
            id: `effect:restart-continuation:${deliveryRunId}`,
            commandId: reconcileCommandId("delivery-answered"),
            threadId,
            request: { type: "provider-runtime.continue", sourceRunId: deliveryRunId },
          },
        ],
      });

      yield* orchestrator.recoverDelegatedTasks;

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(projection.subagents.find((row) => row.id === taskId)?.completionDelivery, {
        state: "acknowledged",
        observedByRunId: deliveryRunId,
      });
      const cohort = projection.runs.find((row) => row.id === runId)?.delegatedCompletion;
      assert.isNull(cohort?.delivery);
      assert.isUndefined(projection.runs.find((row) => row.ordinal === 3));
    }),
  );

  it.effect.each(["failed", "interrupted"] as const)(
    "carries a %s unread wake to an independent turn without waking the parent again",
    (status) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make(`unread-parent-${status}`);
        const runId = RunId.make(`unread-owner-${status}`);
        const taskId = NodeId.make(`unread-task-${status}`);
        const messageId = MessageId.make(`message:delegated-delivery:${threadId}`);
        yield* seedParentWithTerminalTask({
          threadId,
          runId,
          taskId,
          projectId: ProjectId.make(`unread-project-${status}`),
          rootNodeId: NodeId.make(`unread-root-${status}`),
          now,
          deliveryState: "claimed",
          completionWake: "always",
          deliveryTaskIds: [taskId],
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`send-wake-${status}`),
          threadId,
          messageId,
          text: "Child finished",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
          delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [taskId] },
        });
        const before = yield* orchestrator.getThreadProjection(threadId);
        const wake = before.runs.find((run) => run.userMessageId === messageId)!;
        yield* sink.write({
          commandId: reconcileCommandId(`refuse-${status}`),
          events: [
            {
              id: EventId.make(`refused-${status}`),
              type: "run.updated",
              threadId,
              runId: wake.id,
              occurredAt: now,
              payload: { ...wake, completedAt: now, status },
            },
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;
        yield* orchestrator.recoverDelegatedTasks;
        const waiting = yield* orchestrator.getThreadProjection(threadId);
        assert.deepEqual(waiting.subagents[0]?.completionDelivery, {
          state: "pending",
          withNextTurn: true,
          observedByRunId: null,
        });
        assert.isNull(waiting.runs.find((run) => run.id === runId)?.delegatedCompletion?.delivery);
        assert.lengthOf(waiting.runs, before.runs.length);

        const next = runEvent({
          threadId,
          runId: RunId.make(`independent-${status}`),
          ordinal: 3,
          status: "completed",
          now,
        });
        yield* sink.write({
          commandId: reconcileCommandId(`carried-${status}`),
          events: [
            {
              ...next,
              payload: { ...next.payload, carriedTaskIds: [taskId] },
            },
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;
        assert.deepEqual(
          (yield* orchestrator.getThreadProjection(threadId)).subagents[0]?.completionDelivery,
          {
            state: "acknowledged",
            observedByRunId: next.runId,
          },
        );
      }),
  );

  // The same as an answered wake: the continuation resumes a turn that has read them.
  it.effect("does not repeat carried results to the continuation of a turn that used them", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const seed = (name: string, answered: boolean) =>
        Effect.gen(function* () {
          const threadId = ThreadId.make(`thread:${name}`);
          const taskId = NodeId.make(`node:${name}-task`);
          yield* seedParentWithTerminalTask({
            threadId,
            projectId: ProjectId.make(`project:${name}`),
            runId: RunId.make(`run:${name}`),
            rootNodeId: NodeId.make(`node:${name}-root`),
            taskId,
            deliveryState: "pending",
            completionWake: "always",
            now,
          });
          const task = (yield* orchestrator.getThreadProjection(threadId)).subagents[0]!;
          const cut = runEvent({
            threadId,
            runId: RunId.make(`run:${name}:cut`),
            ordinal: 2,
            status: "cancelled",
            now,
          });
          yield* sink.writeWithEffects({
            commandId: reconcileCommandId(name),
            events: [
              {
                id: EventId.make(`event:${name}:deferred`),
                type: "subagent.updated",
                threadId,
                nodeId: taskId,
                occurredAt: now,
                payload: {
                  ...task,
                  completionDelivery: {
                    state: "pending",
                    observedByRunId: null,
                    withNextTurn: true,
                  },
                },
              },
              ...(answered
                ? [
                    {
                      id: EventId.make(`event:${name}:reply`),
                      type: "turn-item.updated" as const,
                      threadId,
                      runId: cut.runId,
                      occurredAt: now,
                      payload: {
                        id: TurnItemId.make(`turn-item:${name}:reply`),
                        type: "assistant_message" as const,
                        threadId,
                        runId: cut.runId,
                        nodeId: null,
                        providerThreadId: null,
                        providerTurnId: null,
                        nativeItemRef: null,
                        parentItemId: null,
                        ordinal: 1,
                        status: "completed" as const,
                        title: null,
                        startedAt: now,
                        completedAt: now,
                        updatedAt: now,
                        messageId: MessageId.make(`message:${name}:reply`),
                        text: "Merging what the subagent found.",
                        streaming: false,
                      },
                    },
                  ]
                : []),
              { ...cut, payload: { ...cut.payload, carriedTaskIds: [taskId] } },
            ],
            effects: [
              {
                id: `effect:restart-continuation:${cut.runId}`,
                commandId: reconcileCommandId(name),
                threadId,
                request: { type: "provider-runtime.continue", sourceRunId: cut.runId },
              },
            ],
          });
          return threadId;
        });
      const answered = yield* seed("carried-answered", true);
      const unread = yield* seed("carried-unread", false);

      yield* orchestrator.recoverDelegatedTasks;

      const told = (threadId: ThreadId) =>
        Effect.map(orchestrator.getThreadProjection(threadId), (projection) =>
          resultsForNextTurn(projection).map((task) => task.id),
        );
      assert.deepEqual(yield* told(answered), []);
      assert.deepEqual(yield* told(unread), [NodeId.make("node:carried-unread-task")]);
    }),
  );

  // Recovery covers the entire database. Use a fresh layer so the query
  // counts reflect these 40 historical deliveries and one current delivery.
  it.effect("settles only the current delivery of a parent with long delivery history", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:delivery-history");
      const runId = RunId.make("run:delivery-history");
      const taskId = NodeId.make("node:delivery-history-task");
      const currentMessageId = MessageId.make(`message:delegated-delivery:${threadId}`);
      const currentRunId = RunId.make("run:delivery-history:current");
      const HISTORY = 40;
      yield* seedParentWithTerminalTask({
        threadId,
        projectId: ProjectId.make("project:delivery-history"),
        runId,
        rootNodeId: NodeId.make("node:delivery-history-root"),
        taskId,
        deliveryState: "claimed",
        completionWake: "always",
        deliveryTaskIds: [taskId],
        now,
      });
      const deliveryMessage = (id: MessageId, deliveryRunId: RunId) => ({
        id: EventId.make(`event:${deliveryRunId}:message`),
        type: "message.updated" as const,
        threadId,
        runId: deliveryRunId,
        occurredAt: now,
        payload: {
          id,
          threadId,
          runId: deliveryRunId,
          nodeId: null,
          role: "user" as const,
          text: `Delegated task ${taskId} reached a terminal state.`,
          attachments: [],
          streaming: false,
          createdBy: "agent" as const,
          creationSource: "server" as const,
          createdAt: now,
          updatedAt: now,
          delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [taskId] },
        },
      });
      // Earlier deliveries that already settled. Each one still owns a
      // delegated message and a terminal run.
      const history = Array.from({ length: HISTORY }, (_, index) => {
        const historyRunId = RunId.make(`run:delivery-history:${index}`);
        const messageId = MessageId.make(`message:delivery-history:${index}`);
        return [
          deliveryMessage(messageId, historyRunId),
          runEvent({
            threadId,
            runId: historyRunId,
            ordinal: index + 2,
            status: "completed",
            now,
            providerThreadId: parentProviderThreadId(threadId),
            userMessageId: messageId,
          }),
        ];
      }).flat();
      yield* eventSink.write({
        commandId: reconcileCommandId("delivery-history"),
        events: [
          ...history,
          deliveryMessage(currentMessageId, currentRunId),
          runEvent({
            threadId,
            runId: currentRunId,
            ordinal: HISTORY + 2,
            status: "completed",
            now,
            providerThreadId: parentProviderThreadId(threadId),
            userMessageId: currentMessageId,
          }),
        ],
      });

      const { statements, tracer } = traceSqlStatements();
      yield* orchestrator.recoverDelegatedTasks.pipe(Effect.withTracer(tracer));

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        projection.subagents.find((row) => row.id === taskId)?.completionDelivery?.state,
        "acknowledged",
      );
      assert.isNull(projection.runs.find((row) => row.id === runId)?.delegatedCompletion?.delivery);
      // Recovery reads the delivery message once, for the current delivery
      // run only. History must not cost one thread reload per past delivery.
      const reads = recoveryMessageReads(statements);
      assert.lengthOf(reads, 2);
      assert.lengthOf(
        reads.filter((statement) => statement.includes("message_id IN")),
        1,
      );
      const current = reads.filter((statement) =>
        statement.includes("SELECT message.payload_json"),
      );
      assert.lengthOf(current, 1);
      assert.include(
        current[0]!,
        "message.message_id = json_extract(run.payload_json, '$.userMessageId')",
      );
      assert.include(current[0]!, "AND run.run_id =");

      // A second recovery finds nothing open on this thread and changes nothing.
      yield* orchestrator.recoverDelegatedTasks;
      const again = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(again.runs, projection.runs);
      assert.deepEqual(again.subagents, projection.subagents);
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("settles a cancelled child whose held wakes wait behind it", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:held-wake-parent");
      const projectId = ProjectId.make("project:held-wake-parent");
      const runId = RunId.make("run:held-wake-parent");
      const rootNodeId = NodeId.make("node:held-wake-parent-root");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make("node:held-wake-parent-settled"),
        deliveryState: "delivered",
        now,
      });
      const child = yield* seedRestartCancelledChild({
        parentThreadId: threadId,
        projectId,
        parentRunId: runId,
        rootNodeId,
        name: "held-wake-child",
        completionWake: "always",
        continuationPending: false,
        now,
      });
      // Pull request watch wakes queued while the child ran; the restart held them.
      const held = runEvent({
        threadId: child.childThreadId,
        runId: RunId.make("run:held-wake-child:2"),
        ordinal: 2,
        status: "queued",
        now,
      });
      yield* eventSink.write({
        commandId: CommandId.make("command:held-wake-child:held"),
        events: [
          {
            ...held,
            payload: { ...held.payload, startedAt: null, completedAt: null, queueHeld: true },
          },
        ],
      });

      // Settling this card does not decode cards belonging to older parent runs.
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, type, status, ordinal, updated_at, payload_json)
        VALUES ('historical-card', ${threadId}, 'previous-run', 'subagent', 'completed', 1,
          ${DateTime.formatIso(now)}, '{}')`;
      yield* orchestrator.recoverDelegatedTasks;
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'historical-card'`;

      const recovered = yield* orchestrator.getThreadProjection(threadId);
      const task = recovered.subagents.find((row) => row.id === child.taskId);
      assert.equal(task?.status, "cancelled");
      assert.isNotNull(task?.result ?? null);
      assert.isTrue(
        recovered.contextTransfers.some(
          (transfer) =>
            transfer.type === "subagent_result" && transfer.sourceThreadId === child.childThreadId,
        ),
      );
      assert.isFalse(yield* orchestrator.delegatedTaskResultPending(child.childThreadId));
      // The held wake stays held for the user to resume or discard.
      const childProjection = yield* orchestrator.getThreadProjection(child.childThreadId);
      assert.deepEqual(
        childProjection.runs.map((run) => [run.status, run.queueHeld ?? false]),
        [
          ["cancelled", false],
          ["queued", true],
        ],
      );
    }),
  );

  it.effect("settles a child whose provider failure holds its queued wakes", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:failed-hold-parent");
      const projectId = ProjectId.make("project:failed-hold-parent");
      const runId = RunId.make("run:failed-hold-parent");
      const rootNodeId = NodeId.make("node:failed-hold-parent-root");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make("node:failed-hold-parent-settled"),
        deliveryState: "delivered",
        now,
      });
      const child = yield* seedRestartCancelledChild({
        parentThreadId: threadId,
        projectId,
        parentRunId: runId,
        rootNodeId,
        name: "failed-hold-child",
        completionWake: "always",
        continuationPending: false,
        now,
      });
      // The child is resumed, and a wake queues behind its running turn.
      const activeRun = runEvent({
        threadId: child.childThreadId,
        runId: RunId.make("run:failed-hold-child:2"),
        ordinal: 2,
        status: "running",
        now,
      });
      const queued = runEvent({
        threadId: child.childThreadId,
        runId: RunId.make("run:failed-hold-child:3"),
        ordinal: 3,
        status: "queued",
        now,
      });
      yield* eventSink.write({
        commandId: CommandId.make("command:failed-hold-child:resumed"),
        events: [
          activeRun,
          { ...queued, payload: { ...queued.payload, startedAt: null, completedAt: null } },
        ],
      });
      const afterSequence = yield* eventSink.latestSequence();
      const errorItemId = TurnItemId.make("turn-item:failed-hold-child:error");
      yield* eventSink.write({
        commandId: CommandId.make("command:failed-hold-child:failed"),
        events: [
          {
            id: EventId.make("event:failed-hold-child:error"),
            type: "turn-item.updated",
            threadId: child.childThreadId,
            runId: activeRun.runId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              id: errorItemId,
              type: "error",
              threadId: child.childThreadId,
              runId: activeRun.runId,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "failed",
              title: "Provider failure",
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              failure: {
                class: "provider_error",
                message: "Provider failed.",
                code: "provider_failed",
                retryable: null,
              },
            },
          },
          {
            ...activeRun,
            id: EventId.make("event:failed-hold-child:failed"),
            payload: { ...activeRun.payload, status: "failed", completedAt: now },
          },
        ],
      });

      // The failure holds the queue, which leaves the failure as the task's result.
      const settled = yield* eventSink
        .stream({ afterSequence, eventType: "subagent.updated" })
        .pipe(
          Stream.filter(
            (stored) =>
              stored.event.type === "subagent.updated" && stored.event.payload.id === child.taskId,
          ),
          Stream.take(1),
          Stream.runHead,
        );
      assert.isTrue(settled._tag === "Some");
      const recovered = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(recovered.subagents.find((row) => row.id === child.taskId)?.status, "failed");
      const childProjection = yield* orchestrator.getThreadProjection(child.childThreadId);
      assert.deepEqual(
        childProjection.runs.map((run) => [run.status, run.queueHeld ?? false]),
        [
          ["cancelled", false],
          ["failed", false],
          ["queued", true],
        ],
      );
    }),
  );

  it.effect(
    "recovers an unpublished child failure after its completion delivery was disposed",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make("thread:unpublished-failure-parent");
        const projectId = ProjectId.make("project:unpublished-failure-parent");
        const runId = RunId.make("run:unpublished-failure-parent");
        const rootNodeId = NodeId.make("node:unpublished-failure-parent-root");
        yield* seedParentWithTerminalTask({
          threadId,
          projectId,
          runId,
          rootNodeId,
          taskId: NodeId.make("node:unpublished-failure-parent-settled"),
          deliveryState: "delivered",
          now,
        });
        const child = yield* seedRestartCancelledChild({
          parentThreadId: threadId,
          projectId,
          parentRunId: runId,
          rootNodeId,
          name: "unpublished-failure-child",
          completionWake: "always",
          continuationPending: false,
          now,
        });
        // Skip the live terminal listener to model a committed failure whose
        // publication was interrupted. task_cancel then disposed its delivery.
        yield* eventSink.write({
          commandId: reconcileCommandId("unpublished-failure"),
          events: [
            runEvent({
              threadId: child.childThreadId,
              runId: child.childRunId,
              ordinal: 1,
              status: "failed",
              now,
            }),
          ],
        });
        yield* orchestrator.dispatch({
          type: "delegated_task.completion-delivery.dispose",
          commandId: CommandId.make("command:unpublished-failure-dispose"),
          parentThreadId: threadId,
          taskId: child.taskId,
        });
        yield* orchestrator.recoverDelegatedTasks;
        const recovered = yield* orchestrator.getThreadProjection(threadId);
        const task = recovered.subagents.find((row) => row.id === child.taskId);
        assert.equal(task?.status, "failed");
        assert.equal(
          task?.result,
          "Child task ended with status failed.\n\nContinue this subagent with t3_thread_send.",
        );
        assert.equal(task?.completionDelivery?.state, "disposed");
        assert.lengthOf(recovered.runs, 1);
        assert.lengthOf(
          recovered.contextTransfers.filter((transfer) => transfer.type === "subagent_result"),
          1,
        );
        yield* orchestrator.recoverDelegatedTasks;
        assert.deepEqual(yield* orchestrator.getThreadProjection(threadId), recovered);
      }),
  );

  it.effect("wakes the parent for a settled_only task once its spawning turn ended", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:settled-only-restart");
      const projectId = ProjectId.make("project:settled-only-restart");
      const runId = RunId.make("run:settled-only-restart");
      const rootNodeId = NodeId.make("node:settled-only-restart-root");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make("node:settled-only-restart-settled"),
        deliveryState: "delivered",
        now,
      });
      // The restart cut the turn blocked in delegate_task(wait); its
      // continuation is a new, live run.
      yield* eventSink.write({
        commandId: reconcileCommandId("settled-only-restart"),
        events: [
          runEvent({
            threadId,
            runId,
            ordinal: 1,
            status: "cancelled",
            now,
            providerThreadId: parentProviderThreadId(threadId),
            userMessageId: MessageId.make(`message:seed-user:${threadId}`),
            delegatedCompletion: { disposition: "open", nextGeneration: 2, delivery: null },
          }),
          runEvent({
            threadId,
            runId: RunId.make("run:settled-only-restart:continuation"),
            ordinal: 2,
            status: "running",
            now,
            providerThreadId: parentProviderThreadId(threadId),
          }),
        ],
      });
      const child = yield* seedRestartCancelledChild({
        parentThreadId: threadId,
        projectId,
        parentRunId: runId,
        rootNodeId,
        name: "settled-only-restart-child",
        completionWake: "settled_only",
        continuationPending: false,
        now,
      });

      yield* orchestrator.recoverDelegatedTasks;

      const projection = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        projection.subagents.find((row) => row.id === child.taskId)?.completionDelivery?.state,
        "claimed",
      );
      assert.deepEqual(
        projection.runs.find((row) => row.id === runId)?.delegatedCompletion?.delivery?.taskIds,
        [child.taskId],
      );
    }),
  );
  it.effect.each(["pending", "acknowledged", "disposed"] as const)(
    "recovers a terminal waited result with %s delivery after the spawning run ended",
    (deliveryState) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const threadId = ThreadId.make(`waited-terminal-${deliveryState}`);
        const runId = RunId.make(`waited-parent-${deliveryState}`);
        const taskId = NodeId.make(`waited-task-${deliveryState}`);
        yield* seedParentWithTerminalTask({
          threadId,
          runId,
          taskId,
          projectId: ProjectId.make(`waited-project-${deliveryState}`),
          rootNodeId: NodeId.make(`waited-root-${deliveryState}`),
          deliveryState: "acknowledged",
          completionWake: "settled_only",
          now,
        });
        const before = yield* orchestrator.getThreadProjection(threadId);
        yield* sink.write({
          commandId: reconcileCommandId(`terminal-${deliveryState}`),
          events: [
            {
              id: EventId.make(`ended-${deliveryState}`),
              type: "run.updated",
              threadId,
              occurredAt: now,
              payload: { ...before.runs[0]!, status: "cancelled", completedAt: now },
            },
            {
              id: EventId.make(`unread-${deliveryState}`),
              type: "subagent.updated",
              threadId,
              occurredAt: now,
              payload: {
                ...before.subagents[0]!,
                completionDelivery: { state: deliveryState, observedByRunId: null },
              },
            },
          ],
        });
        yield* orchestrator.recoverDelegatedTasks;
        const after = yield* orchestrator.getThreadProjection(threadId);
        const delivery = after.runs.find((run) => run.id === runId)?.delegatedCompletion?.delivery;
        assert.equal(
          deliveryState === "pending" ? delivery?.taskIds.includes(taskId) : delivery == null,
          true,
        );
        assert.equal(
          after.subagents[0]?.completionDelivery?.state,
          deliveryState === "pending" ? "claimed" : deliveryState,
        );
        yield* orchestrator.recoverDelegatedTasks;
        assert.deepEqual(yield* orchestrator.getThreadProjection(threadId), after);
      }),
  );
});

const childTurnItem = (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly name: string;
  readonly ordinal: number;
  readonly now: DateTime.Utc;
  readonly item:
    | { readonly type: "command_execution"; readonly input: string; readonly exitCode: number }
    | { readonly type: "file_change"; readonly fileName: string };
}) => ({
  id: EventId.make(`event:${input.name}`),
  type: "turn-item.updated" as const,
  threadId: input.threadId,
  runId: input.runId,
  providerInstanceId: modelSelection.instanceId,
  occurredAt: input.now,
  payload: {
    id: TurnItemId.make(`turn-item:${input.name}`),
    threadId: input.threadId,
    runId: input.runId,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: "completed" as const,
    title: null,
    startedAt: input.now,
    completedAt: input.now,
    updatedAt: input.now,
    ...input.item,
  },
});

it.layer(layerTest)("what a finished task did", (it) => {
  it.effect("records the commands, checks and files the app saw, once", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:seen-parent");
      const projectId = ProjectId.make("project:seen-parent");
      const runId = RunId.make("run:seen-parent");
      const rootNodeId = NodeId.make("node:seen-parent-root");
      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make("node:seen-parent-settled"),
        deliveryState: "delivered",
        now,
      });
      const child = yield* seedRestartCancelledChild({
        parentThreadId: threadId,
        projectId,
        parentRunId: runId,
        rootNodeId,
        name: "seen-child",
        completionWake: "always",
        continuationPending: false,
        now,
      });
      const item = (
        name: string,
        ordinal: number,
        value: Parameters<typeof childTurnItem>[0]["item"],
      ) =>
        childTurnItem({
          threadId: child.childThreadId,
          runId: child.childRunId,
          name,
          ordinal,
          now,
          item: value,
        });
      yield* eventSink.write({
        commandId: reconcileCommandId("seen-child-finished"),
        events: [
          item("seen-lint", 1, { type: "command_execution", input: "vp lint src", exitCode: 1 }),
          item("seen-tsc", 2, {
            type: "command_execution",
            input: "pnpm exec tsc-rs --noEmit",
            exitCode: 0,
          }),
          item("seen-edit", 3, { type: "file_change", fileName: "src/a.ts" }),
          runEvent({
            threadId: child.childThreadId,
            runId: child.childRunId,
            ordinal: 1,
            status: "completed",
            now,
          }),
        ],
      });
      yield* orchestrator.recoverDelegatedTasks;
      const task = (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
        (row) => row.id === child.taskId,
      );
      assert.equal(task?.status, "completed");
      // The project folder is not a Git checkout here, so no commits are listed.
      assert.deepEqual(task?.seen, {
        commands: 2,
        failed: 1,
        failing: ["vp lint src"],
        check: { command: "pnpm exec tsc-rs --noEmit", passed: true },
        files: 1,
      });
      // The lead reads those facts in the completion message itself, not only on request.
      assert.equal(
        delegatedCompletionWakeDetail([child.taskId], [{ ...task!, result: "Report." }]),
        `Subagent "Run seen-child." (${taskReference(child.taskId)}) completed (${task!.providerInstanceId}/${task!.model ?? "default"})\n` +
          "App saw: check passed: pnpm exec tsc-rs --noEmit; 2 commands; 1 file\nReport.",
      );

      // A stop on the original assignment must not cancel the next one either.
      yield* eventSink.write({
        commandId: reconcileCommandId("seen-child-cancelled"),
        events: [
          {
            id: EventId.make("event:seen-child-cancelled"),
            type: "subagent.updated",
            threadId,
            runId,
            nodeId: child.taskId,
            occurredAt: now,
            payload: { ...task!, status: "cancelled", cancellationRequested: true },
          },
        ],
      });
      const messageId = MessageId.make("message:seen-follow-up");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("command:seen-follow-up"),
        threadId: child.childThreadId,
        senderThreadId: threadId,
        messageId,
        text: "Check the revised work.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const followUpRun = (yield* orchestrator.getThreadProjection(child.childThreadId)).runs.find(
        (run) => run.userMessageId === messageId,
      )!;
      assert.isDefined(followUpRun.delegatedTaskId);
      yield* eventSink.write({
        commandId: reconcileCommandId("seen-follow-up-finished"),
        events: [
          childTurnItem({
            threadId: child.childThreadId,
            runId: followUpRun.id,
            name: "seen-follow-up-check",
            ordinal: 1,
            now,
            item: { type: "command_execution", input: "npm test", exitCode: 1 },
          }),
          {
            id: EventId.make("event:seen-follow-up-finished"),
            type: "run.updated",
            threadId: child.childThreadId,
            runId: followUpRun.id,
            occurredAt: now,
            payload: { ...followUpRun, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });
      yield* orchestrator.recoverDelegatedTasks;
      const followUpTask = (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
        (row) => row.id === followUpRun.delegatedTaskId,
      );
      assert.equal(followUpTask?.status, "completed");
      assert.deepEqual(followUpTask?.seen?.check, { command: "npm test", passed: false });
    }),
  );
});

const layerWithWakes = Layer.merge(layerTest, ProviderContinuationRequests.layer);

it.layer(layerWithWakes)("delegated tasks whose wait ends without a run", (it) => {
  /** The child's report for its run, the result its task settles with. */
  const childReport = (input: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly text: string;
    readonly now: DateTime.Utc;
  }) => ({
    id: EventId.make(`event:report:${input.runId}`),
    type: "message.updated" as const,
    threadId: input.threadId,
    runId: input.runId,
    occurredAt: input.now,
    payload: {
      id: MessageId.make(`message:report:${input.runId}`),
      threadId: input.threadId,
      runId: input.runId,
      nodeId: null,
      role: "assistant" as const,
      text: input.text,
      attachments: [],
      streaming: false,
      createdBy: "agent" as const,
      creationSource: "provider" as const,
      createdAt: input.now,
      updatedAt: input.now,
    },
  });

  /** A child's provider thread, listing the background work its finished turn left running. */
  const childRoster = (input: {
    readonly childThreadId: ThreadId;
    readonly key: string;
    readonly pendingBackgroundTasks: NonNullable<
      OrchestrationV2ProviderThread["pendingBackgroundTasks"]
    >;
    readonly now: DateTime.Utc;
  }) => ({
    commandId: CommandId.make(`command:roster:${input.key}`),
    events: [
      {
        id: EventId.make(`event:roster:${input.key}`),
        type: "provider-thread.updated" as const,
        threadId: input.childThreadId,
        driver,
        providerInstanceId: modelSelection.instanceId,
        occurredAt: input.now,
        payload: {
          id: ProviderThreadId.make(`provider-thread:${input.childThreadId}`),
          driver,
          providerInstanceId: modelSelection.instanceId,
          providerSessionId: null,
          appThreadId: input.childThreadId,
          ownerNodeId: null,
          nativeThreadRef: {
            driver,
            nativeId: `native:${input.childThreadId}`,
            strength: "strong" as const,
          },
          nativeConversationHeadRef: null,
          status: "idle" as const,
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          pendingBackgroundTasks: input.pendingBackgroundTasks,
          createdAt: input.now,
          updatedAt: input.now,
        },
      },
    ],
  });

  /**
   * A parent whose task's child finished its turn and reported, under a parent run whose
   * other task already delivered. The child's run ended in reconciliation, so no live
   * reaction has settled the task yet.
   */
  const seedFinishedChild = (name: string, now: DateTime.Utc) =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make(`thread:${name}`);
      const projectId = ProjectId.make(`project:${name}`);
      const runId = RunId.make(`run:${name}`);
      const rootNodeId = NodeId.make(`node:${name}-root`);
      yield* seedParentWithTerminalTask({
        threadId,
        projectId,
        runId,
        rootNodeId,
        taskId: NodeId.make(`node:${name}-settled`),
        deliveryState: "delivered",
        now,
      });
      const child = yield* seedRestartCancelledChild({
        parentThreadId: threadId,
        projectId,
        parentRunId: runId,
        rootNodeId,
        name: `${name}-child`,
        completionWake: "always",
        continuationPending: false,
        runStatus: "completed",
        now,
      });
      yield* eventSink.write({
        commandId: reconcileCommandId(`${name}-report`),
        events: [
          childReport({
            threadId: child.childThreadId,
            runId: child.childRunId,
            text: "Review: no blockers.",
            now,
          }),
        ],
      });
      return { threadId, projectId, runId, ...child };
    });

  /**
   * What the 2026-11-22 cancel left: the parent disposed the task's delivery, the child's
   * work is over, and nothing settled the task, so it still reads running.
   */
  const seedStuckTask = (name: string, now: DateTime.Utc) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const seeded = yield* seedFinishedChild(name, now);
      yield* orchestrator.dispatch({
        type: "delegated_task.completion-delivery.dispose",
        commandId: CommandId.make(`command:${name}:cancel-task-completion-delivery`),
        parentThreadId: seeded.threadId,
        taskId: seeded.taskId,
      });
      const stuck = (yield* orchestrator.getThreadProjection(seeded.threadId)).subagents.find(
        (task) => task.id === seeded.taskId,
      );
      assert.equal(stuck?.status, "running");
      assert.equal(stuck?.completionDelivery?.state, "disposed");
      return seeded;
    });

  const taskRow = (threadId: ThreadId, taskId: NodeId) =>
    Orchestrator.OrchestratorV2.use((orchestrator) =>
      orchestrator
        .getThreadProjection(threadId)
        .pipe(Effect.map((projection) => projection.subagents.find((task) => task.id === taskId))),
    );

  /** Settled with the child's report, and its result wakes nobody. */
  const assertSettledQuietly = (seeded: {
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly taskId: NodeId;
  }) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* orchestrator.getThreadProjection(seeded.threadId);
      const task = parent.subagents.find((row) => row.id === seeded.taskId);
      assert.equal(task?.status, "completed");
      assert.equal(task?.result, "Review: no blockers.");
      assert.equal(task?.completionDelivery?.state, "disposed");
      assert.isFalse(
        parent.runs
          .find((run) => run.id === seeded.runId)
          ?.delegatedCompletion?.delivery?.taskIds.includes(seeded.taskId) ?? false,
      );
    });

  const settledEvent = (taskId: NodeId) =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const afterSequence = yield* eventSink.latestSequence();
      return yield* eventSink.stream({ afterSequence, eventType: "subagent.updated" }).pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "subagent.updated" &&
            stored.event.payload.id === taskId &&
            stored.event.payload.status === "completed",
        ),
        Stream.runHead,
        Effect.forkChild,
      );
    });

  it.effect("settles a finished delegated turn when its last native child finishes", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const task = yield* seedFinishedChild("late-native-child", now);
      const nestedId = NodeId.make("node:native-child");
      const nested = (status: "running" | "completed") =>
        sink.write({
          commandId: CommandId.make(`native-child:${status}`),
          events: [
            {
              id: EventId.make(`native-child:${status}`),
              type: "subagent.updated",
              threadId: task.childThreadId,
              runId: task.childRunId,
              nodeId: nestedId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: nestedId,
                threadId: task.childThreadId,
                runId: task.childRunId,
                parentNodeId: NodeId.make("node:child-root"),
                origin: "provider_native",
                createdBy: "agent",
                driver,
                providerInstanceId: modelSelection.instanceId,
                providerThreadId: null,
                childThreadId: null,
                nativeTaskRef: null,
                prompt: "Review one file.",
                title: null,
                model: null,
                status,
                result: status === "completed" ? "Done" : null,
                startedAt: now,
                completedAt: status === "completed" ? now : null,
                updatedAt: now,
              },
            },
          ],
        });
      yield* nested("running");
      yield* orchestrator.recoverDelegatedTask(task.childThreadId, task.childRunId);
      assert.equal((yield* taskRow(task.threadId, task.taskId))?.status, "running");
      const settled = yield* settledEvent(task.taskId);
      yield* nested("completed");
      yield* Fiber.join(settled);
      const finished = yield* taskRow(task.threadId, task.taskId);
      assert.equal(finished?.status, "completed");
      assert.equal(finished?.result, "Review: no blockers.");
    }),
  );

  // Its lead then heard nothing until the idle sweep, minutes later.
  it.effect("settles a finished delegated turn when it called off its last remote child", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const now = yield* DateTime.now;
      const task = yield* seedFinishedChild("late-remote-child", now);
      const seed = yield* taskRow(task.threadId, task.taskId);
      const remoteId = NodeId.make("task:remote-child");
      const sync = (status: "running" | "cancelled") =>
        orchestrator.dispatch({
          type: "delegated_task.remote.sync",
          commandId: CommandId.make(`command:remote-child:${status}`),
          threadId: task.childThreadId,
          task: {
            ...seed!,
            id: remoteId,
            threadId: task.childThreadId,
            runId: task.childRunId,
            parentNodeId: NodeId.make("node:child-root"),
            childThreadId: ThreadId.make("thread:remote-child"),
            remote: { environmentId: EnvironmentId.make("env:other") },
            completionWake: "always",
            completionDelivery: undefined,
            status,
            completedAt: status === "cancelled" ? now : null,
          },
        });
      yield* sync("running");
      yield* orchestrator.recoverDelegatedTask(task.childThreadId, task.childRunId);
      assert.equal((yield* taskRow(task.threadId, task.taskId))?.status, "running");
      // Calling it off drops its wake first; its end arrives later from the other computer.
      yield* orchestrator.dispatch({
        type: "delegated_task.completion-delivery.dispose",
        commandId: CommandId.make("command:remote-child:dispose"),
        parentThreadId: task.childThreadId,
        taskId: remoteId,
      });
      assert.equal((yield* taskRow(task.threadId, task.taskId))?.status, "running");
      const settled = yield* settledEvent(task.taskId);
      yield* sync("cancelled");
      yield* Fiber.join(settled);
      assert.equal((yield* taskRow(task.threadId, task.taskId))?.result, "Review: no blockers.");
    }),
  );

  it.effect(
    "checkpoint replay settles a missed child result without waiting for the idle sweep",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const sink = yield* EventSink.EventSinkV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const now = yield* DateTime.now;
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const child = yield* seedFinishedChild("checkpoint-result", now);
        const { childThreadId, childRunId } = child;
        const run = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
        yield* sink.writeWithEffects({
          commandId: reconcileCommandId(childRunId),
          events: [
            {
              id: EventId.make("event:checkpoint-result"),
              type: "run.updated",
              threadId: childThreadId,
              runId: childRunId,
              occurredAt: now,
              payload: { ...run, checkpointId: CheckpointId.make("checkpoint:result") },
            },
          ],
          effects: [replayedCapture(childThreadId, childRunId)],
        });
        using offer = vi
          .spyOn(requests, "offer")
          .mockImplementationOnce(() => Effect.die("offer failed"));
        yield* worker.drain();
        assert.equal(
          (yield* taskRow(child.threadId, child.taskId))?.result,
          "Review: no blockers.",
        );
        yield* TestClock.adjust("100 millis");
        yield* worker.drain();
        const state = yield* orchestrator.getThreadProjection(child.threadId);
        assert.lengthOf(
          state.contextTransfers.filter((transfer) => transfer.type === "subagent_result"),
          1,
        );
        const delivery = state.runs.find((run) => run.id === child.runId)!.delegatedCompletion!
          .delivery!;
        assert.deepEqual(delivery.taskIds, [child.taskId]);
        assert.deepEqual(
          offer.mock.calls.map(([request]) => request.delegatedCompletion?.messageId),
          [delivery.messageId, delivery.messageId],
        );
      }),
  );

  it.effect("settles the owner of a finished command while a different run still has work", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const child = yield* seedFinishedChild("partial-roster", now);
      const other = { taskId: "other", kind: "command" as const, runId: RunId.make("run:other") };
      yield* sink.write(
        childRoster({
          childThreadId: child.childThreadId,
          key: "partial-roster:running",
          pendingBackgroundTasks: [
            { taskId: "one", kind: "command", runId: child.childRunId },
            other,
          ],
          now,
        }),
      );
      yield* orchestrator.recoverDelegatedTask(child.childThreadId, child.childRunId);
      assert.equal((yield* taskRow(child.threadId, child.taskId))?.status, "running");
      const settled = yield* settledEvent(child.taskId);
      yield* sink.write(
        childRoster({
          childThreadId: child.childThreadId,
          key: "partial-roster:ended",
          pendingBackgroundTasks: [other],
          now,
        }),
      );
      yield* Fiber.join(settled);
      assert.equal((yield* taskRow(child.threadId, child.taskId))?.status, "completed");
    }),
  );

  it.effect("settles a finished task once the Stop ends the background command it waited on", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const seeded = yield* seedFinishedChild("stopped-command", now);
      yield* eventSink.write(
        childRoster({
          childThreadId: seeded.childThreadId,
          key: "stopped-command:running",
          pendingBackgroundTasks: [{ taskId: "bash-1", kind: "command", description: "npm test" }],
          now,
        }),
      );
      yield* orchestrator.recoverDelegatedTasks;
      // The command still runs, so the task waits on it.
      assert.equal((yield* taskRow(seeded.threadId, seeded.taskId))?.status, "running");
      assert.isTrue(yield* orchestrator.delegatedTaskResultPending(seeded.childThreadId));

      // The parent cancels: task_cancel disposes the delivery, and its Stop ends the command.
      yield* orchestrator.dispatch({
        type: "delegated_task.completion-delivery.dispose",
        commandId: CommandId.make("command:stopped-command:dispose"),
        parentThreadId: seeded.threadId,
        taskId: seeded.taskId,
      });
      const settled = yield* settledEvent(seeded.taskId);
      yield* eventSink.write(
        childRoster({
          childThreadId: seeded.childThreadId,
          key: "stopped-command:ended",
          pendingBackgroundTasks: [],
          now,
        }),
      );
      yield* Fiber.join(settled);
      yield* assertSettledQuietly(seeded);
      assert.isFalse(yield* orchestrator.delegatedTaskResultPending(seeded.childThreadId));
    }),
  );

  it.effect("startup recovery settles a task the cancel left reading running", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const seeded = yield* seedStuckTask("stuck-at-startup", yield* DateTime.now);
      yield* orchestrator.recoverDelegatedTasks;
      yield* assertSettledQuietly(seeded);
    }),
  );

  it.effect("settles a burst of 70 children without rereading sibling records", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const now = yield* DateTime.now;
      const first = yield* seedFinishedChild("completion-burst", now);
      const siblings = yield* Effect.forEach(
        Array.from({ length: 69 }, (_, i) => i),
        (i) =>
          seedRestartCancelledChild({
            parentThreadId: first.threadId,
            projectId: first.projectId,
            parentRunId: first.runId,
            rootNodeId: NodeId.make("node:completion-burst-root"),
            name: `completion-burst-${i}`,
            completionWake: "always",
            continuationPending: false,
            runStatus: "completed",
            now,
          }),
      );
      const children = [first, ...siblings];
      const { statements, tracer } = traceSqlStatements();
      yield* Effect.forEach(
        children,
        (child) => orchestrator.recoverDelegatedTask(child.childThreadId),
        { concurrency: "unbounded", discard: true },
      ).pipe(Effect.withTracer(tracer));

      const projection = yield* orchestrator.getThreadProjection(first.threadId);
      const completed = projection.subagents.filter((task) =>
        children.some(({ taskId }) => taskId === task.id),
      );
      assert.lengthOf(completed, children.length);
      assert.isTrue(completed.every((task) => task.status === "completed"));
      assert.lengthOf(
        projection.contextTransfers.filter((transfer) => transfer.type === "subagent_result"),
        children.length,
      );
      assert.sameMembers(
        [
          ...(projection.runs.find((run) => run.id === first.runId)?.delegatedCompletion?.delivery
            ?.taskIds ?? []),
        ],
        children.map((child) => child.taskId),
      );
      assert.isFalse(
        statements.some(
          (sql) =>
            sql.includes("WITH retained AS (") &&
            sql.includes("orchestration_v2_projection_context_transfers"),
        ),
      );
      assert.lengthOf(
        statements.filter((sql) =>
          sql.includes("orchestration_v2_projection_subagents_child_thread_idx"),
        ),
        children.length,
      );
    }),
  );

  it.effect("a Stop of the idle child settles its stuck task", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const seeded = yield* seedStuckTask("stuck-then-stopped", yield* DateTime.now);
      // The parent's Stop stops each delegated child this way.
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:stuck-then-stopped:stop"),
        threadId: seeded.childThreadId,
        stopDelegatedTasks: false,
      });
      yield* assertSettledQuietly(seeded);
    }),
  );

  it.effect("settles a stopped child's task once the task it waited on settles", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const seeded = yield* seedFinishedChild("nested-stop", now);
      // The child delegated work of its own before its turn ended, and waits on it.
      const grandchild = yield* seedRestartCancelledChild({
        parentThreadId: seeded.childThreadId,
        projectId: seeded.projectId,
        parentRunId: seeded.childRunId,
        rootNodeId: NodeId.make("node:nested-stop-child-root"),
        name: "nested-stop-grandchild",
        completionWake: "always",
        continuationPending: false,
        runStatus: "completed",
        now,
      });
      const grandchildRun = runEvent({
        threadId: grandchild.childThreadId,
        runId: grandchild.childRunId,
        ordinal: 1,
        status: "running",
        now,
      });
      yield* eventSink.write({
        commandId: reconcileCommandId("nested-stop-grandchild-running"),
        events: [grandchildRun],
      });
      yield* orchestrator.recoverDelegatedTasks;
      assert.equal((yield* taskRow(seeded.threadId, seeded.taskId))?.status, "running");

      // task_cancel stops the child, then the work under it, which ends without a wake.
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:nested-stop:stop-child"),
        threadId: seeded.childThreadId,
        stopDelegatedTasks: false,
      });
      yield* orchestrator.dispatch({
        type: "delegated_task.completion-delivery.dispose",
        commandId: CommandId.make("command:nested-stop:dispose"),
        parentThreadId: seeded.threadId,
        taskId: seeded.taskId,
      });
      assert.equal((yield* taskRow(seeded.threadId, seeded.taskId))?.status, "running");
      const settled = yield* settledEvent(seeded.taskId);
      yield* eventSink.write({
        commandId: CommandId.make("command:nested-stop:grandchild-interrupted"),
        events: [
          {
            ...grandchildRun,
            id: EventId.make("event:nested-stop-grandchild:interrupted"),
            payload: { ...grandchildRun.payload, status: "interrupted", completedAt: now },
          },
        ],
      });
      yield* Fiber.join(settled);
      assert.deepEqual(
        (yield* taskRow(seeded.childThreadId, grandchild.taskId))?.completionDelivery,
        { state: "pending", observedByRunId: null, withNextTurn: true },
      );
      yield* assertSettledQuietly(seeded);
    }),
  );

  it.effect("a sweep settles a stuck task once its child stayed idle past the grace", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const stuck = yield* seedStuckTask("swept-stuck", now);
      // Another task really waits: its finished child still runs a background command.
      const waiting = yield* seedFinishedChild("swept-waiting", now);
      yield* eventSink.write(
        childRoster({
          childThreadId: waiting.childThreadId,
          key: "swept-waiting",
          pendingBackgroundTasks: [{ taskId: "bash-1", kind: "command", description: "dev" }],
          now,
        }),
      );

      // The worker reads the same database through its own store.
      const sweep = DelegatedTaskReconcileWorker.sweep().pipe(
        Effect.provide(ProjectionStore.layer),
      );
      yield* sweep;
      assert.equal((yield* taskRow(stuck.threadId, stuck.taskId))?.status, "running");

      yield* TestClock.adjust(`${DelegatedTaskReconcileWorker.IDLE_TASK_GRACE_MINUTES} minutes`);
      yield* sweep;
      yield* assertSettledQuietly(stuck);
      assert.equal((yield* taskRow(waiting.threadId, waiting.taskId))?.status, "running");
      assert.isTrue(yield* orchestrator.delegatedTaskResultPending(waiting.childThreadId));
    }),
  );

  // 2026-11-23 to 11-25: three Claude children went on by themselves within a second of
  // their last background command or monitor ending, after their tasks had already
  // settled with the interim reply.
  it.effect("holds a task for the turn its awaited background work starts as it ends", () =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const now = yield* DateTime.now;
      const seed = (name: string, shared = false) =>
        Effect.gen(function* () {
          const seeded = yield* seedFinishedChild(name, now);
          const others = shared
            ? [{ taskId: "other", kind: "command" as const, runId: RunId.make("run:other") }]
            : [];
          yield* eventSink.write(
            childRoster({
              childThreadId: seeded.childThreadId,
              key: `${name}:running`,
              pendingBackgroundTasks: [
                {
                  taskId: "bash-1",
                  kind: "command",
                  description: "npm test",
                  wakesAgent: true,
                  ...(shared ? { runId: seeded.childRunId } : {}),
                },
                ...others,
              ],
              now,
            }),
          );
          yield* eventSink.write(
            childRoster({
              childThreadId: seeded.childThreadId,
              key: `${name}:ended`,
              pendingBackgroundTasks: others,
              now,
            }),
          );
          // Every settle after this run's last command ends reads this hold.
          const holdId = `effect:provider-continuation:${seeded.childRunId}:background-wake`;
          while (Option.isNone(yield* outbox.get(holdId))) yield* outbox.awaitAvailable;
          return seeded;
        });
      const continued = yield* seed("background-wake-continued");
      const ended = yield* seed("background-wake-ended", true);

      // One agent goes on: its turn opens on the command's exit, and its report is the result.
      const settled = yield* settledEvent(continued.taskId);
      const nextRunId = RunId.make("run:background-wake-continued:2");
      const wakeId = MessageId.make("message:background-wake-continued:wake");
      yield* eventSink.write({
        commandId: CommandId.make("command:background-wake-continued:2"),
        events: [
          {
            id: EventId.make("event:background-wake-continued:wake"),
            type: "message.updated",
            threadId: continued.childThreadId,
            runId: nextRunId,
            occurredAt: now,
            payload: {
              id: wakeId,
              threadId: continued.childThreadId,
              runId: nextRunId,
              nodeId: null,
              role: "user",
              text: "npm test finished.",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "provider",
              notification: {
                source: { kind: "command" },
                outcome: "completed",
                summary: "npm test finished",
              },
              createdAt: now,
              updatedAt: now,
            },
          },
          childReport({
            threadId: continued.childThreadId,
            runId: nextRunId,
            text: "Tests pass.",
            now,
          }),
          runEvent({
            threadId: continued.childThreadId,
            runId: nextRunId,
            ordinal: 2,
            status: "completed",
            userMessageId: wakeId,
            now,
          }),
        ],
      });
      yield* Fiber.join(settled);
      // The wake reply is shorter than the report it followed, so the lead gets both.
      assert.equal(
        (yield* taskRow(continued.threadId, continued.taskId))?.result,
        "Tests pass.\n\nEarlier reply in this task:\n\nReview: no blockers.",
      );
      const transfer = (yield* Orchestrator.OrchestratorV2.use((orchestrator) =>
        orchestrator.getThreadProjection(continued.threadId),
      )).contextTransfers.find(
        (candidate) =>
          candidate.type === "subagent_result" &&
          candidate.sourceThreadId === continued.childThreadId,
      );
      assert.equal(transfer?.sourcePoint.runId, nextRunId);

      // The other never does: once the grace passes, its turn's own report is the result.
      assert.equal((yield* taskRow(ended.threadId, ended.taskId))?.status, "running");
      yield* TestClock.adjust("30 seconds");
      yield* worker.drain();
      const endedTask = yield* taskRow(ended.threadId, ended.taskId);
      assert.equal(endedTask?.status, "completed");
      assert.equal(endedTask?.result, "Review: no blockers.");
    }).pipe(
      // The same build shares the orchestrator's outbox, so its wake signal reaches this test.
      Effect.provide(EffectOutbox.layer.pipe(Layer.provideMerge(layerTest))),
      Effect.scoped,
    ),
  );
});

it.layer(layerTest)("subagent adoption", (it) => {
  const seedAdoption = (name: string) =>
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const from = {
        threadId: ThreadId.make(`thread:${name}-from`),
        runId: RunId.make(`run:${name}-from`),
        rootNodeId: NodeId.make(`node:${name}-from-root`),
      };
      const to = {
        threadId: ThreadId.make(`thread:${name}-to`),
        runId: RunId.make(`run:${name}-to`),
        rootNodeId: NodeId.make(`node:${name}-to-root`),
      };
      const unread = `${name}-unread`;
      yield* seedParentWithTerminalTask({
        ...from,
        projectId: ProjectId.make(`project:${name}-from`),
        taskId: NodeId.make(`node:${name}-from-own`),
        deliveryState: "claimed",
        deliveryTaskIds: [NodeId.make(`node:${name}-from-own`), NodeId.make(`node:${unread}`)],
        now,
      });
      yield* seedParentWithTerminalTask({
        ...to,
        projectId: ProjectId.make(`project:${name}-to`),
        taskId: NodeId.make(`node:${name}-to-own`),
        deliveryState: "acknowledged",
        now,
      });
      const working = yield* seedRestartCancelledChild({
        parentThreadId: from.threadId,
        projectId: ProjectId.make(`project:${name}-from`),
        parentRunId: from.runId,
        rootNodeId: from.rootNodeId,
        name: `${name}-working`,
        completionWake: "always",
        continuationPending: false,
        runStatus: "completed",
        now,
      });
      const finished = yield* seedRestartCancelledChild({
        parentThreadId: from.threadId,
        projectId: ProjectId.make(`project:${name}-from`),
        parentRunId: from.runId,
        rootNodeId: from.rootNodeId,
        name: unread,
        completionWake: "settled_only",
        continuationPending: false,
        runStatus: "completed",
        now,
      });
      const read = yield* seedRestartCancelledChild({
        parentThreadId: from.threadId,
        projectId: ProjectId.make(`project:${name}-from`),
        parentRunId: from.runId,
        rootNodeId: from.rootNodeId,
        name: `${name}-read`,
        completionWake: "settled_only",
        continuationPending: false,
        runStatus: "completed",
        now,
      });
      const projection = yield* (yield* Orchestrator.OrchestratorV2).getThreadProjection(
        from.threadId,
      );
      const task = (taskId: NodeId) => projection.subagents.find((row) => row.id === taskId)!;
      yield* eventSink.write({
        commandId: CommandId.make(`command:seed-adoption:${name}`),
        events: [
          ...[
            { taskId: finished.taskId, state: "claimed" as const },
            { taskId: read.taskId, state: "acknowledged" as const },
          ].map(({ taskId, state }) => ({
            id: EventId.make(`event:${taskId}:finished`),
            type: "subagent.updated" as const,
            threadId: from.threadId,
            runId: from.runId,
            nodeId: taskId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              ...task(taskId),
              status: "completed" as const,
              result: "done",
              completedAt: now,
              completionDelivery: { state, observedByRunId: null },
            },
          })),
          {
            id: EventId.make(`event:${name}:working-card`),
            type: "turn-item.updated" as const,
            threadId: from.threadId,
            runId: from.runId,
            nodeId: working.taskId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make(`turn-item:${name}-working`),
              threadId: from.threadId,
              runId: from.runId,
              nodeId: working.taskId,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 7,
              status: "running" as const,
              title: "Working",
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              type: "subagent" as const,
              subagentId: working.taskId,
              origin: "app_owned" as const,
              driver,
              providerInstanceId: modelSelection.instanceId,
              childThreadId: working.childThreadId,
              prompt: "Run it.",
              result: null,
            },
          },
        ],
      });
      return { from, to, working, finished, read };
    });

  it.effect("offers all eligible siblings to a child whose own report has been read", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { from, working, read } = yield* seedAdoption("adopt-siblings");
      const countFor = (child: ThreadId) =>
        orchestrator
          .subagentTakeoverSources(child)
          .pipe(
            Effect.map((sources) => sources.find((row) => row.threadId === from.threadId)?.count),
          );
      // Both the working child and the unread result are available to the finished child.
      assert.equal(yield* countFor(read.childThreadId), 2);
      // The working child cannot take itself over.
      assert.equal(yield* countFor(working.childThreadId), 1);
    }),
  );

  it.effect("moves working tasks and unread results to another chat's live turn", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { from, to, working, finished, read } = yield* seedAdoption("adopt-basic");
      const commandId = CommandId.make("command:adopt-basic");

      const result = yield* orchestrator.adoptSubagents({
        commandId,
        threadId: to.threadId,
        fromThreadId: from.threadId,
      });

      assert.deepEqual(result.moved.map((task) => task.id).toSorted(), [
        finished.taskId,
        working.taskId,
      ]);
      const source = yield* orchestrator.getThreadProjection(from.threadId);
      const target = yield* orchestrator.getThreadProjection(to.threadId);
      // The read result and the chat's own task stay behind.
      assert.deepEqual(source.subagents.map((task) => task.id).toSorted(), [
        NodeId.make("node:adopt-basic-from-own"),
        read.taskId,
      ]);
      // The old chat's reserved wake no longer names the moved result.
      assert.deepEqual(
        source.runs.find((run) => run.id === from.runId)?.delegatedCompletion?.delivery?.taskIds,
        [NodeId.make("node:adopt-basic-from-own")],
      );
      const moved = (taskId: NodeId) => target.subagents.find((task) => task.id === taskId);
      assert.equal(moved(working.taskId)?.runId, to.runId);
      assert.equal(moved(working.taskId)?.parentNodeId, to.rootNodeId);
      assert.equal(moved(working.taskId)?.completionWake, "always");
      // The unread result is reserved for the adopter's live turn.
      assert.equal(moved(finished.taskId)?.completionDelivery?.state, "claimed");
      assert.equal(moved(finished.taskId)?.completionWake, "always");
      const card = target.turnItems.find(
        (item) => item.type === "subagent" && item.subagentId === working.taskId,
      );
      assert.equal(card?.runId, to.runId);
      assert.isUndefined(
        source.turnItems.find(
          (item) => item.type === "subagent" && item.subagentId === working.taskId,
        ),
      );
      const notice = source.turnItems.find((item) => item.type === "system_notice");
      assert.deepEqual(
        notice?.type === "system_notice" ? notice.movedSubagents?.taskIds.toSorted() : undefined,
        [finished.taskId, working.taskId],
      );
      assert.isDefined(target.turnItems.find((item) => item.type === "system_notice"));
      const child = yield* orchestrator.getThreadProjection(working.childThreadId);
      assert.equal(child.thread.lineage.parentThreadId, to.threadId);
      assert.equal(child.thread.lineage.rootThreadId, target.thread.lineage.rootThreadId);
      const readChild = yield* orchestrator.getThreadProjection(read.childThreadId);
      assert.equal(readChild.thread.lineage.parentThreadId, from.threadId);

      // A retried call reports the same move; a new one finds nothing left.
      const replay = yield* orchestrator.adoptSubagents({
        commandId,
        threadId: to.threadId,
        fromThreadId: from.threadId,
      });
      assert.deepEqual(replay.moved.map((task) => task.id).toSorted(), [
        finished.taskId,
        working.taskId,
      ]);
      const again = yield* orchestrator.adoptSubagents({
        commandId: CommandId.make("command:adopt-basic-again"),
        threadId: to.threadId,
        fromThreadId: from.threadId,
      });
      assert.deepEqual(again.moved, []);

      // The moved child's result now settles into the adopter.
      yield* orchestrator.recoverDelegatedTask(working.childThreadId);
      const settled = (yield* orchestrator.getThreadProjection(to.threadId)).subagents.find(
        (task) => task.id === working.taskId,
      );
      assert.equal(settled?.status, "completed");
      assert.notEqual(settled?.completionDelivery?.state, undefined);
      assert.isUndefined(
        (yield* orchestrator.getThreadProjection(from.threadId)).subagents.find(
          (task) => task.id === working.taskId,
        ),
      );
    }),
  );

  it.effect("takes a named delivered task, refuses cycles and joins an idle chat's last turn", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { from, to, read, working } = yield* seedAdoption("adopt-named");

      const named = yield* orchestrator.adoptSubagents({
        commandId: CommandId.make("command:adopt-named"),
        threadId: to.threadId,
        fromThreadId: from.threadId,
        taskIds: [read.taskId, NodeId.make("node:adopt-named-missing")],
      });
      assert.deepEqual(
        named.moved.map((task) => task.id),
        [read.taskId],
      );
      assert.deepEqual(named.skipped, [
        { taskId: NodeId.make("node:adopt-named-missing"), reason: "Not a subagent of that chat." },
      ]);
      // An acknowledged result keeps its state.
      assert.equal(
        (yield* orchestrator.getThreadProjection(to.threadId)).subagents.find(
          (task) => task.id === read.taskId,
        )?.completionDelivery?.state,
        "acknowledged",
      );

      // A child can't take itself over from the chat above it.
      const eventSink = yield* EventSink.EventSinkV2;
      const childRun = runEvent({
        threadId: read.childThreadId,
        runId: RunId.make("run:adopt-named-child-live"),
        ordinal: 2,
        status: "running",
        now: yield* DateTime.now,
      });
      yield* eventSink.write({
        commandId: CommandId.make("command:adopt-named-child-live"),
        events: [
          {
            ...childRun,
            payload: { ...childRun.payload, rootNodeId: NodeId.make("node:adopt-named-child") },
          },
        ],
      });
      const cycle = yield* orchestrator.adoptSubagents({
        commandId: CommandId.make("command:adopt-named-cycle"),
        threadId: read.childThreadId,
        fromThreadId: to.threadId,
        taskIds: [read.taskId],
      });
      assert.deepEqual(cycle, {
        moved: [],
        skipped: [{ taskId: read.taskId, reason: "It is this chat or above it." }],
        asking: [],
      });

      const self = yield* orchestrator
        .adoptSubagents({
          commandId: CommandId.make("command:adopt-named-self"),
          threadId: from.threadId,
          fromThreadId: from.threadId,
        })
        .pipe(Effect.flip);
      assert.equal(self._tag, "OrchestratorCommandRejectedError");

      // A chat between turns takes them over too (the button): they join its latest turn,
      // and a Stop that closed that turn to results no longer drops theirs.
      const toRun = (yield* orchestrator.getThreadProjection(to.threadId)).runs.find(
        (run) => run.id === to.runId,
      )!;
      yield* eventSink.write({
        commandId: CommandId.make("command:adopt-named-idle-prep"),
        events: [
          {
            id: EventId.make("event:adopt-named-idle-prep"),
            type: "run.updated",
            threadId: to.threadId,
            runId: to.runId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: yield* DateTime.now,
            payload: {
              ...toRun,
              status: "interrupted",
              completedAt: yield* DateTime.now,
              delegatedCompletion: { disposition: "stopped", nextGeneration: 1, delivery: null },
            },
          },
        ],
      });
      const idle = yield* orchestrator.adoptSubagents({
        commandId: CommandId.make("command:adopt-named-idle"),
        threadId: to.threadId,
        fromThreadId: from.threadId,
        taskIds: [working.taskId],
      });
      assert.deepEqual(
        idle.moved.map((task) => task.id),
        [working.taskId],
      );
      const adopter = yield* orchestrator.getThreadProjection(to.threadId);
      const joined = adopter.subagents.find((task) => task.id === working.taskId);
      assert.deepEqual([joined?.runId, joined?.completionWake], [to.runId, "always"]);
      assert.equal(
        adopter.runs.find((run) => run.id === to.runId)?.delegatedCompletion?.disposition,
        "open",
      );
    }),
  );

  it.effect("joins an idle chat's last turn that ran, past rewound and unsent ones", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const later = DateTime.add(now, { seconds: 5 });
      const { from, to, working } = yield* seedAdoption("adopt-past-rewind");
      const toRun = (yield* orchestrator.getThreadProjection(to.threadId)).runs.find(
        (run) => run.id === to.runId,
      )!;
      const laterRun = (ordinal: number, status: "rolled_back" | "cancelled") => ({
        id: EventId.make(`event:adopt-past-rewind:${ordinal}`),
        type: "run.updated" as const,
        threadId: to.threadId,
        runId: RunId.make(`run:adopt-past-rewind-${ordinal}`),
        providerInstanceId: modelSelection.instanceId,
        occurredAt: later,
        payload: {
          ...toRun,
          id: RunId.make(`run:adopt-past-rewind-${ordinal}`),
          ordinal,
          userMessageId: MessageId.make(`message:adopt-past-rewind-${ordinal}`),
          rootNodeId: NodeId.make(`node:adopt-past-rewind-${ordinal}`),
          status,
          // The rewound turn ran; the removed queued one never started.
          startedAt: status === "rolled_back" ? now : null,
          completedAt: later,
          delegatedCompletion: undefined,
        },
      });
      yield* eventSink.write({
        commandId: CommandId.make("command:adopt-past-rewind-prep"),
        events: [
          {
            id: EventId.make("event:adopt-past-rewind:ended"),
            type: "run.updated",
            threadId: to.threadId,
            runId: to.runId,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: { ...toRun, status: "completed", completedAt: now },
          },
          laterRun(2, "rolled_back"),
          laterRun(3, "cancelled"),
        ],
      });

      yield* orchestrator.adoptSubagents({
        commandId: CommandId.make("command:adopt-past-rewind"),
        threadId: to.threadId,
        fromThreadId: from.threadId,
        taskIds: [working.taskId],
      });

      const adopter = yield* orchestrator.getThreadProjection(to.threadId);
      assert.equal(adopter.subagents.find((task) => task.id === working.taskId)?.runId, to.runId);
      assert.equal(
        adopter.turnItems.find(
          (item) => item.type === "subagent" && item.subagentId === working.taskId,
        )?.runId,
        to.runId,
      );
    }),
  );

  it.effect(
    "wakes the adopter for an unread result and for a waited task that finishes later",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const { from, to, working, finished } = yield* seedAdoption("adopt-stranded");

        // Make `finished` an unread completed task with completionWake: "always",
        // and `working` a running task with completionWake: "settled_only".
        const sourceBefore = yield* orchestrator.getThreadProjection(from.threadId);
        const finishedTask = sourceBefore.subagents.find((t) => t.id === finished.taskId)!;
        const workingTask = sourceBefore.subagents.find((t) => t.id === working.taskId)!;
        yield* eventSink.write({
          commandId: CommandId.make("command:adopt-stranded:prep"),
          events: [
            {
              id: EventId.make("event:adopt-stranded:finished-always"),
              type: "subagent.updated",
              threadId: from.threadId,
              runId: from.runId,
              nodeId: finished.taskId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: { ...finishedTask, completionWake: "always" },
            },
            {
              id: EventId.make("event:adopt-stranded:working-settled"),
              type: "subagent.updated",
              threadId: from.threadId,
              runId: from.runId,
              nodeId: working.taskId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: { ...workingTask, completionWake: "settled_only" },
            },
          ],
        });

        yield* orchestrator.adoptSubagents({
          commandId: CommandId.make("command:adopt-stranded"),
          threadId: to.threadId,
          fromThreadId: from.threadId,
        });

        // The unread result is reserved for the adopter's turn at once.
        const adopted = yield* orchestrator.getThreadProjection(to.threadId);
        assert.equal(
          adopted.subagents.find((t) => t.id === finished.taskId)?.completionDelivery?.state,
          "claimed",
        );
        assert.include(
          adopted.runs.find((r) => r.id === to.runId)?.delegatedCompletion?.delivery?.taskIds ?? [],
          finished.taskId,
        );
        // No blocking wait of the adopter holds a waited task: it wakes the adopter like its own.
        assert.equal(
          adopted.subagents.find((t) => t.id === working.taskId)?.completionWake,
          "always",
        );
        yield* orchestrator.recoverDelegatedTask(working.childThreadId);
        const settled = yield* orchestrator.getThreadProjection(to.threadId);
        assert.equal(settled.subagents.find((t) => t.id === working.taskId)?.status, "completed");
        assert.include(
          settled.runs.find((r) => r.id === to.runId)?.delegatedCompletion?.delivery?.taskIds ?? [],
          working.taskId,
        );
      }),
  );

  it.effect("leaves a result steered into the old chat's running turn", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const { from, to, working } = yield* seedAdoption("adopt-steered");
      const workingTask = (yield* orchestrator.getThreadProjection(from.threadId)).subagents.find(
        (task) => task.id === working.taskId,
      )!;
      // The child's earlier task's result is steered into the running turn; its follow-up runs.
      const steeredId = NodeId.make("node:adopt-steered-earlier");
      yield* eventSink.write({
        commandId: CommandId.make("command:adopt-steered:prep"),
        events: [
          {
            id: EventId.make("event:adopt-steered:earlier"),
            type: "subagent.updated",
            threadId: from.threadId,
            runId: from.runId,
            nodeId: steeredId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              ...workingTask,
              id: steeredId,
              status: "completed",
              result: "done",
              completedAt: now,
              completionDelivery: { state: "delivered", observedByRunId: from.runId },
            },
          },
        ],
      });

      const result = yield* orchestrator.adoptSubagents({
        commandId: CommandId.make("command:adopt-steered"),
        threadId: to.threadId,
        fromThreadId: from.threadId,
      });

      const movedIds = result.moved.map((task) => task.id);
      assert.notInclude(movedIds, steeredId);
      assert.notInclude(movedIds, working.taskId);
      assert.include(
        result.skipped.map((entry) => entry.reason),
        "That chat is reading its result now.",
      );
      const source = yield* orchestrator.getThreadProjection(from.threadId);
      assert.isDefined(source.subagents.find((task) => task.id === steeredId));
    }),
  );

  it.effect("leaves a result the old chat's running wake is reading", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const { from, to, finished } = yield* seedAdoption("adopt-double-delivery");

      // Materialize the old chat's delegated completion wake as a live running turn.
      const sourceBefore = yield* orchestrator.getThreadProjection(from.threadId);
      const delivery = sourceBefore.runs.find((r) => r.id === from.runId)!.delegatedCompletion!
        .delivery!;
      const wakeRunId = RunId.make("run:adopt-double-delivery-wake");
      yield* eventSink.write({
        commandId: CommandId.make("command:adopt-double-delivery:wake-running"),
        events: [
          {
            id: EventId.make("event:adopt-double-delivery:wake-msg"),
            type: "message.updated",
            threadId: from.threadId,
            runId: wakeRunId,
            occurredAt: now,
            payload: {
              id: delivery.messageId,
              threadId: from.threadId,
              runId: wakeRunId,
              nodeId: null,
              role: "user",
              text: "Subagent finished: done",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "server",
              delegatedCompletion: {
                parentRunId: from.runId,
                generation: delivery.generation,
                taskIds: delivery.taskIds,
              },
              createdAt: now,
              updatedAt: now,
            },
          },
          {
            ...runEvent({
              threadId: from.threadId,
              runId: wakeRunId,
              ordinal: 2,
              status: "running",
              userMessageId: delivery.messageId,
              now,
            }),
          },
        ],
      });

      // Adopter calls adoptSubagents while `from`'s wake run is actively running and reading `finished`!
      const result = yield* orchestrator.adoptSubagents({
        commandId: CommandId.make("command:adopt-double-delivery"),
        threadId: to.threadId,
        fromThreadId: from.threadId,
      });

      assert.notInclude(
        result.moved.map((t) => t.id),
        finished.taskId,
      );
      const source = yield* orchestrator.getThreadProjection(from.threadId);
      assert.isDefined(source.subagents.find((t) => t.id === finished.taskId));
    }),
  );

  it.effect("acknowledges the rest of a carried turn after one of its tasks moved away", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const { from, to, read } = yield* seedAdoption("adopt-carried-crash");

      const stayedTaskId = NodeId.make("node:adopt-carried-crash-from-own");
      const sourceBefore = yield* orchestrator.getThreadProjection(from.threadId);
      const stayedTask = sourceBefore.subagents.find((t) => t.id === stayedTaskId)!;
      const carriedRun = runEvent({
        threadId: from.threadId,
        runId: RunId.make("run:adopt-carried-crash-carrier"),
        ordinal: 2,
        status: "completed",
        now,
      });
      yield* eventSink.write({
        commandId: CommandId.make("command:runtime-reconcile:adopt-carried-crash"),
        events: [
          {
            id: EventId.make("event:adopt-carried-crash:defer-stayed"),
            type: "subagent.updated",
            threadId: from.threadId,
            runId: from.runId,
            nodeId: stayedTaskId,
            driver,
            providerInstanceId: modelSelection.instanceId,
            occurredAt: now,
            payload: {
              ...stayedTask,
              completionDelivery: { state: "pending", withNextTurn: true, observedByRunId: null },
            },
          },
          {
            ...carriedRun,
            payload: {
              ...carriedRun.payload,
              carriedTaskIds: [read.taskId, stayedTaskId],
            },
          },
        ],
      });

      // Adopter explicitly adopts `read` (already acknowledged).
      const adopted = yield* orchestrator.adoptSubagents({
        commandId: CommandId.make("command:adopt-carried-crash:adopt"),
        threadId: to.threadId,
        fromThreadId: from.threadId,
        taskIds: [read.taskId],
      });
      assert.deepEqual(
        adopted.moved.map((t) => t.id),
        [read.taskId],
      );

      yield* orchestrator.recoverDelegatedTasks;
      const after = yield* orchestrator.getThreadProjection(from.threadId);
      assert.equal(
        after.subagents.find((t) => t.id === stayedTaskId)?.completionDelivery?.state,
        "acknowledged",
      );
    }),
  );

  it.effect("refuses to take over chats above the adopter's modes", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const { from, to, working } = yield* seedAdoption("adopt-mode-bypass");

      // Adopter is supervised/plan; source and child are full-access/default.
      const toThread = (yield* orchestrator.getThreadProjection(to.threadId)).thread;
      yield* eventSink.write({
        commandId: CommandId.make("command:adopt-mode-bypass:lower-to"),
        events: [
          {
            id: EventId.make("event:adopt-mode-bypass:lower-to"),
            type: "thread.metadata-updated",
            threadId: to.threadId,
            occurredAt: now,
            payload: {
              ...toThread,
              runtimeMode: "approval-required",
              interactionMode: "plan",
            },
          },
        ],
      });

      const refused = yield* orchestrator
        .adoptSubagents({
          commandId: CommandId.make("command:adopt-mode-bypass"),
          threadId: to.threadId,
          fromThreadId: from.threadId,
          taskIds: [working.taskId],
        })
        .pipe(
          Effect.provideService(DispatchModeLimit, {
            runtimeMode: "approval-required",
            interactionMode: "plan",
            callerThreadId: to.threadId,
          }),
          Effect.flip,
        );
      assert.equal(refused._tag, "OrchestratorThreadAboveModeLimitError");
      const source = yield* orchestrator.getThreadProjection(from.threadId);
      assert.isDefined(source.subagents.find((t) => t.id === working.taskId));
    }),
  );

  it.effect("places the move notices after each chat's latest turn", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const { from, to, working } = yield* seedAdoption("adopt-ordinal");

      yield* orchestrator.adoptSubagents({
        commandId: CommandId.make("command:adopt-ordinal"),
        threadId: to.threadId,
        fromThreadId: from.threadId,
      });

      const source = yield* orchestrator.getThreadProjection(from.threadId);
      const target = yield* orchestrator.getThreadProjection(to.threadId);
      const fromNotice = source.turnItems.find((item) => item.type === "system_notice")!;
      const toNotice = target.turnItems.find((item) => item.type === "system_notice")!;
      const movedCard = target.turnItems.find(
        (item) => item.type === "subagent" && item.subagentId === working.taskId,
      )!;
      assert.isAtLeast(movedCard.ordinal, 1_000_001);
      assert.isAtLeast(fromNotice.ordinal, 1_000_001);
      assert.isAbove(toNotice.ordinal, movedCard.ordinal);
    }),
  );

  it.effect("cancels the old chat's queued question notice and flags the question", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const reactor = yield* DelegatedTaskQuestionReactor.DelegatedTaskQuestionReactor;
      const now = yield* DateTime.now;
      const { from, to, working } = yield* seedAdoption("adopt-question-stale");

      // Child asks a pending question before adoption.
      const requestId = RuntimeRequestId.make("req:adopt-question-stale");
      const childProj = yield* orchestrator.getThreadProjection(working.childThreadId);
      const childRun = childProj.runs[0]!;
      const reqNodeId = NodeId.make("node:adopt-question-stale:req");
      const pendingRequest = {
        id: requestId,
        nodeId: reqNodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input" as const,
        status: "pending" as const,
        responseCapability: { type: "message" as const },
        createdAt: now,
        resolvedAt: null,
      };
      yield* eventSink.write({
        commandId: CommandId.make("command:adopt-question-stale:ask"),
        events: [
          {
            id: EventId.make("event:adopt-question-stale:req"),
            type: "runtime-request.updated",
            threadId: working.childThreadId,
            runId: childRun.id,
            nodeId: reqNodeId,
            occurredAt: now,
            payload: pendingRequest,
          },
          {
            id: EventId.make("event:adopt-question-stale:item"),
            type: "turn-item.updated",
            threadId: working.childThreadId,
            runId: childRun.id,
            nodeId: reqNodeId,
            occurredAt: now,
            payload: {
              id: TurnItemId.make("turn-item:adopt-question-stale:req"),
              threadId: working.childThreadId,
              runId: childRun.id,
              nodeId: reqNodeId,
              providerThreadId: childRun.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 10,
              status: "waiting",
              title: "Question",
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              type: "user_input_request",
              requestId,
              questions: [
                {
                  id: "q1",
                  header: "Confirm",
                  question: "Proceed?",
                  options: [{ label: "Yes", description: "Go ahead" }],
                },
              ],
            },
          },
        ],
      });

      // Reactor wakes the OLD parent (queues a run behind from.runId).
      yield* reactor.handle({
        id: EventId.make("event:adopt-question-stale:handle-ask"),
        type: "runtime-request.updated",
        threadId: working.childThreadId,
        runId: childRun.id,
        nodeId: reqNodeId,
        occurredAt: now,
        payload: pendingRequest,
      });
      const queuedOnFrom = (yield* orchestrator.getThreadProjection(from.threadId)).runs.find(
        (r) => r.status === "queued",
      );
      assert.isDefined(queuedOnFrom);

      const adopted = yield* orchestrator.adoptSubagents({
        commandId: CommandId.make("command:adopt-question-stale:adopt"),
        threadId: to.threadId,
        fromThreadId: from.threadId,
        taskIds: [working.taskId],
      });

      assert.deepEqual(adopted.asking, [working.childThreadId]);
      const fromAfter = yield* orchestrator.getThreadProjection(from.threadId);
      assert.notEqual(fromAfter.runs.find((r) => r.id === queuedOnFrom!.id)?.status, "queued");

      // Replaying the accepted move still reports the pending question.
      const replayed = yield* orchestrator.adoptSubagents({
        commandId: CommandId.make("command:adopt-question-stale:adopt"),
        threadId: to.threadId,
        fromThreadId: from.threadId,
        taskIds: [working.taskId],
      });
      assert.deepEqual(replayed.asking, [working.childThreadId]);
    }).pipe(
      Effect.provide(DelegatedTaskQuestionReactor.layer.pipe(Layer.provide(ProjectionStore.layer))),
    ),
  );

  it.effect("takes an unread settled_only result finalized while the old run is live", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const now = yield* DateTime.now;
      const { from, to } = yield* seedAdoption("adopt-settled-undef");

      const waited = yield* seedRestartCancelledChild({
        parentThreadId: from.threadId,
        projectId: ProjectId.make("project:adopt-settled-undef-from"),
        parentRunId: from.runId,
        rootNodeId: from.rootNodeId,
        name: "adopt-settled-undef-waited",
        completionWake: "settled_only",
        continuationPending: false,
        runStatus: "completed",
        now,
      });

      // Settle through the real finalizer while `from.runId` is still live.
      yield* orchestrator.recoverDelegatedTask(waited.childThreadId);
      const before = (yield* orchestrator.getThreadProjection(from.threadId)).subagents.find(
        (t) => t.id === waited.taskId,
      );
      assert.equal(before?.status, "completed");
      assert.isUndefined(before?.completionDelivery);

      const defaultAdopt = yield* orchestrator.adoptSubagents({
        commandId: CommandId.make("command:adopt-settled-undef:default"),
        threadId: to.threadId,
        fromThreadId: from.threadId,
      });
      assert.include(
        defaultAdopt.moved.map((t) => t.id),
        waited.taskId,
      );
      const adopted = (yield* orchestrator.getThreadProjection(to.threadId)).subagents.find(
        (t) => t.id === waited.taskId,
      );
      assert.equal(adopted?.completionDelivery?.state, "claimed");
      assert.equal(adopted?.completionWake, "always");
    }),
  );

  it.effect("reserves an explicitly named unread settled_only result on the adopter", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const { from, to } = yield* seedAdoption("adopt-settled-undef-explicit");

      const waited = yield* seedRestartCancelledChild({
        parentThreadId: from.threadId,
        projectId: ProjectId.make("project:adopt-settled-undef-explicit-from"),
        parentRunId: from.runId,
        rootNodeId: from.rootNodeId,
        name: "adopt-settled-undef-explicit-waited",
        completionWake: "settled_only",
        continuationPending: false,
        runStatus: "completed",
        now,
      });

      yield* orchestrator.recoverDelegatedTask(waited.childThreadId);
      const moved = yield* orchestrator.adoptSubagents({
        commandId: CommandId.make("command:adopt-settled-undef-explicit"),
        threadId: to.threadId,
        fromThreadId: from.threadId,
        taskIds: [waited.taskId],
      });
      assert.deepEqual(
        moved.moved.map((t) => t.id),
        [waited.taskId],
      );

      const toProj = yield* orchestrator.getThreadProjection(to.threadId);
      const toRun = toProj.runs.find((r) => r.id === to.runId)!;
      assert.include(toRun.delegatedCompletion?.delivery?.taskIds ?? [], waited.taskId);
      yield* eventSink.write({
        commandId: CommandId.make("command:adopt-settled-undef-explicit:end-to"),
        events: [
          {
            id: EventId.make("event:adopt-settled-undef-explicit:end-to"),
            type: "run.updated",
            threadId: to.threadId,
            runId: to.runId,
            occurredAt: now,
            payload: { ...toRun, status: "completed", completedAt: now },
          },
        ],
      });
      yield* orchestrator.recoverDelegatedTasks;

      const after = yield* orchestrator.getThreadProjection(to.threadId);
      const task = after.subagents.find((t) => t.id === waited.taskId);
      assert.equal(task?.completionDelivery?.state, "claimed");
    }),
  );

  it.effect(
    "leaves a carried withNextTurn result after its carrying run completed before acknowledgement",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const now = yield* DateTime.now;
        const { from, to, finished } = yield* seedAdoption("adopt-carried-completed-double");

        const offersForTo: Array<
          NonNullable<
            ProviderContinuationRequests.ProviderContinuationRequest["delegatedCompletion"]
          >
        > = [];
        yield* requests.take.pipe(
          Effect.tap((req) =>
            Effect.sync(() => {
              if (req.threadId === to.threadId && req.delegatedCompletion !== undefined) {
                offersForTo.push(req.delegatedCompletion);
              }
            }),
          ),
          Effect.forever,
          Effect.forkScoped({ startImmediately: true }),
        );

        const sourceBefore = yield* orchestrator.getThreadProjection(from.threadId);
        const finishedTask = sourceBefore.subagents.find((t) => t.id === finished.taskId)!;
        const fromRun = sourceBefore.runs.find((r) => r.id === from.runId)!;
        const carrierRun = runEvent({
          threadId: from.threadId,
          runId: RunId.make("run:adopt-carried-completed-double-carrier"),
          ordinal: 2,
          status: "completed",
          now,
        });
        yield* eventSink.write({
          commandId: CommandId.make("command:runtime-reconcile:adopt-carried-completed-double"),
          events: [
            {
              id: EventId.make("event:adopt-carried-completed-double:clear-delivery"),
              type: "run.updated",
              threadId: from.threadId,
              runId: from.runId,
              occurredAt: now,
              payload: {
                ...fromRun,
                delegatedCompletion: { ...fromRun.delegatedCompletion!, delivery: null },
              },
            },
            {
              id: EventId.make("event:adopt-carried-completed-double:with-next-turn"),
              type: "subagent.updated",
              threadId: from.threadId,
              runId: from.runId,
              nodeId: finished.taskId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                ...finishedTask,
                completionDelivery: { state: "pending", withNextTurn: true, observedByRunId: null },
              },
            },
            {
              ...carrierRun,
              payload: { ...carrierRun.payload, carriedTaskIds: [finished.taskId] },
            },
          ],
        });

        const adopted = yield* orchestrator.adoptSubagents({
          commandId: CommandId.make("command:adopt-carried-completed-double:adopt"),
          threadId: to.threadId,
          fromThreadId: from.threadId,
        });
        const toAfter = yield* orchestrator.getThreadProjection(to.threadId);
        assert.notInclude(
          toAfter.runs.find((r) => r.id === to.runId)?.delegatedCompletion?.delivery?.taskIds ?? [],
          finished.taskId,
        );
        assert.notInclude(
          adopted.moved.map((t) => t.id),
          finished.taskId,
        );
        assert.lengthOf(offersForTo, 0);
      }),
  );

  it.effect("leaves a result after the old chat's wake run completed before finalization", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      const now = yield* DateTime.now;
      const { from, to, finished } = yield* seedAdoption("adopt-wake-completed-double");

      const offersForTo: Array<
        NonNullable<ProviderContinuationRequests.ProviderContinuationRequest["delegatedCompletion"]>
      > = [];
      yield* requests.take.pipe(
        Effect.tap((req) =>
          Effect.sync(() => {
            if (req.threadId === to.threadId && req.delegatedCompletion !== undefined) {
              offersForTo.push(req.delegatedCompletion);
            }
          }),
        ),
        Effect.forever,
        Effect.forkScoped({ startImmediately: true }),
      );

      const sourceBefore = yield* orchestrator.getThreadProjection(from.threadId);
      const delivery = sourceBefore.runs.find((r) => r.id === from.runId)!.delegatedCompletion!
        .delivery!;
      const wakeRunId = RunId.make("run:adopt-wake-completed-double-wake");
      yield* eventSink.write({
        commandId: CommandId.make("command:runtime-reconcile:adopt-wake-completed-double"),
        events: [
          {
            id: EventId.make("event:adopt-wake-completed-double:wake-msg"),
            type: "message.updated",
            threadId: from.threadId,
            runId: wakeRunId,
            occurredAt: now,
            payload: {
              id: delivery.messageId,
              threadId: from.threadId,
              runId: wakeRunId,
              nodeId: null,
              role: "user",
              text: "Subagent finished: done",
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "server",
              delegatedCompletion: {
                parentRunId: from.runId,
                generation: delivery.generation,
                taskIds: delivery.taskIds,
              },
              createdAt: now,
              updatedAt: now,
            },
          },
          runEvent({
            threadId: from.threadId,
            runId: wakeRunId,
            ordinal: 2,
            status: "completed",
            userMessageId: delivery.messageId,
            now,
          }),
        ],
      });

      const adopted = yield* orchestrator.adoptSubagents({
        commandId: CommandId.make("command:adopt-wake-completed-double:adopt"),
        threadId: to.threadId,
        fromThreadId: from.threadId,
      });
      const toAfter = yield* orchestrator.getThreadProjection(to.threadId);
      assert.notInclude(
        toAfter.runs.find((r) => r.id === to.runId)?.delegatedCompletion?.delivery?.taskIds ?? [],
        finished.taskId,
      );
      assert.notInclude(
        adopted.moved.map((t) => t.id),
        finished.taskId,
      );
      assert.lengthOf(offersForTo, 0);
    }),
  );

  it.effect(
    "keeps every moved report when folding multiple unread results into a queued wake",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const { from, to, finished } = yield* seedAdoption("adopt-multi-queued");

        const finished2 = yield* seedRestartCancelledChild({
          parentThreadId: from.threadId,
          projectId: ProjectId.make("project:adopt-multi-queued-from"),
          parentRunId: from.runId,
          rootNodeId: from.rootNodeId,
          name: "adopt-multi-queued-unread-2",
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        const fromProj = yield* orchestrator.getThreadProjection(from.threadId);
        const f1 = fromProj.subagents.find((t) => t.id === finished.taskId)!;
        const f2 = fromProj.subagents.find((t) => t.id === finished2.taskId)!;

        const toProj = yield* orchestrator.getThreadProjection(to.threadId);
        const toRun = toProj.runs.find((r) => r.id === to.runId)!;
        const toOwnId = NodeId.make("node:adopt-multi-queued-to-own");
        const wakeMsgId = MessageId.make("message:adopt-multi-queued-wake");
        const wakeRunId = RunId.make("run:adopt-multi-queued-wake");
        yield* eventSink.write({
          commandId: CommandId.make("command:adopt-multi-queued:prep"),
          events: [
            {
              id: EventId.make("event:adopt-multi-queued:f1"),
              type: "subagent.updated",
              threadId: from.threadId,
              runId: from.runId,
              nodeId: f1.id,
              driver,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                ...f1,
                result: "ALPHA_UNIQUE_REPORT",
                startedAt: now,
                completionDelivery: { state: "pending", observedByRunId: null },
              },
            },
            {
              id: EventId.make("event:adopt-multi-queued:f2"),
              type: "subagent.updated",
              threadId: from.threadId,
              runId: from.runId,
              nodeId: f2.id,
              driver,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                ...f2,
                status: "completed",
                result: "BETA_UNIQUE_REPORT",
                startedAt: DateTime.add(now, { seconds: 1 }),
                completedAt: DateTime.add(now, { seconds: 1 }),
                completionDelivery: { state: "pending", observedByRunId: null },
              },
            },
            {
              id: EventId.make("event:adopt-multi-queued:to-run"),
              type: "run.updated",
              threadId: to.threadId,
              runId: to.runId,
              occurredAt: now,
              payload: {
                ...toRun,
                delegatedCompletion: {
                  disposition: "open",
                  nextGeneration: 2,
                  delivery: { generation: 1, messageId: wakeMsgId, taskIds: [toOwnId] },
                },
              },
            },
            {
              id: EventId.make("event:adopt-multi-queued:wake-msg"),
              type: "message.updated",
              threadId: to.threadId,
              runId: wakeRunId,
              occurredAt: now,
              payload: {
                id: wakeMsgId,
                threadId: to.threadId,
                runId: wakeRunId,
                nodeId: null,
                role: "user",
                text: "Initial wake",
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "server",
                delegatedCompletion: {
                  parentRunId: to.runId,
                  generation: 1,
                  taskIds: [toOwnId],
                },
                createdAt: now,
                updatedAt: now,
              },
            },
            runEvent({
              threadId: to.threadId,
              runId: wakeRunId,
              ordinal: 2,
              status: "queued",
              userMessageId: wakeMsgId,
              now,
            }),
          ],
        });

        yield* orchestrator.adoptSubagents({
          commandId: CommandId.make("command:adopt-multi-queued:adopt"),
          threadId: to.threadId,
          fromThreadId: from.threadId,
          taskIds: [f1.id, f2.id],
        });

        const after = yield* orchestrator.getThreadProjection(to.threadId);
        const wakeMsg = after.messages.find((m) => m.id === wakeMsgId)!;
        assert.include(wakeMsg.text, "ALPHA_UNIQUE_REPORT");
        assert.include(wakeMsg.text, "BETA_UNIQUE_REPORT");
      }),
  );

  it.effect("ignores deleted grandchildren when adopting under a mode limit", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const { from, to, working } = yield* seedAdoption("adopt-deleted-descendant");

      // Lower from, to, and working to approval-required/plan; seed a deleted full-access grandchild.
      const [fromThread, toThread, workingThread] = yield* Effect.all([
        orchestrator.getThreadProjection(from.threadId).pipe(Effect.map((p) => p.thread)),
        orchestrator.getThreadProjection(to.threadId).pipe(Effect.map((p) => p.thread)),
        orchestrator.getThreadProjection(working.childThreadId).pipe(Effect.map((p) => p.thread)),
      ]);
      const grandchild = yield* seedRestartCancelledChild({
        parentThreadId: working.childThreadId,
        projectId: ProjectId.make("project:adopt-deleted-descendant-from"),
        parentRunId: working.childRunId,
        rootNodeId: NodeId.make("node:adopt-deleted-descendant-child-root"),
        name: "adopt-deleted-descendant-grandchild",
        completionWake: "always",
        continuationPending: false,
        runStatus: "completed",
        now,
      });
      const grandchildThread = (yield* orchestrator.getThreadProjection(grandchild.childThreadId))
        .thread;
      yield* eventSink.write({
        commandId: CommandId.make("command:adopt-deleted-descendant:prep"),
        events: [
          ...[fromThread, toThread, workingThread].map((thread) => ({
            id: EventId.make(`event:adopt-deleted-descendant:lower:${thread.id}`),
            type: "thread.metadata-updated" as const,
            threadId: thread.id,
            occurredAt: now,
            payload: {
              ...thread,
              runtimeMode: "approval-required" as const,
              interactionMode: "plan" as const,
            },
          })),
          {
            id: EventId.make("event:adopt-deleted-descendant:delete-grandchild"),
            type: "thread.deleted",
            threadId: grandchildThread.id,
            occurredAt: now,
            payload: { ...grandchildThread, deletedAt: now },
          },
        ],
      });

      const adopted = yield* orchestrator
        .adoptSubagents({
          commandId: CommandId.make("command:adopt-deleted-descendant:adopt"),
          threadId: to.threadId,
          fromThreadId: from.threadId,
          taskIds: [working.taskId],
        })
        .pipe(
          Effect.provideService(DispatchModeLimit, {
            runtimeMode: "approval-required",
            interactionMode: "plan",
            callerThreadId: to.threadId,
          }),
        );
      assert.deepEqual(
        adopted.moved.map((t) => t.id),
        [working.taskId],
      );
      const deletedAfter = (yield* orchestrator.getThreadProjection(grandchild.childThreadId))
        .thread;
      assert.equal(deletedAfter.lineage.rootThreadId, grandchildThread.lineage.rootThreadId);
      assert.notEqual(deletedAfter.lineage.rootThreadId, to.threadId);
    }),
  );

  it.effect(
    "lists and adopts remote subagents only with held remote locks, cancels A's queued question notice, and replays safely",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const { from, to } = yield* seedAdoption("adopt-remote");
        const remoteTaskId = NodeId.make("workstation-remote-task-1");
        const remoteChildId = ThreadId.make("workstation-remote-task-1");
        const questionMsgId = MessageId.make(
          `message:delegated-task-question:${from.threadId}:req-remote-1`,
        );
        const queuedRunId = RunId.make("run:adopt-remote-question-queued");
        const questionRowId = IdAllocator.derive.userTurnItem({ messageId: questionMsgId });

        yield* eventSink.write({
          commandId: CommandId.make("command:adopt-remote:seed"),
          events: [
            {
              id: EventId.make("event:adopt-remote:task"),
              type: "subagent.updated",
              threadId: from.threadId,
              runId: from.runId,
              nodeId: remoteTaskId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: remoteTaskId,
                threadId: from.threadId,
                runId: from.runId,
                parentNodeId: from.rootNodeId,
                origin: "app_owned",
                remote: { environmentId: EnvironmentId.make("workstation-test") },
                createdBy: "agent",
                driver,
                providerInstanceId: modelSelection.instanceId,
                providerThreadId: null,
                childThreadId: remoteChildId,
                nativeTaskRef: null,
                prompt: "Run on Workstation",
                title: "Workstation task",
                model: modelSelection.model,
                modelSelection,
                completionWake: "always",
                status: "running",
                progress: "Running on Workstation",
                result: null,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
              },
            },
            {
              id: EventId.make("event:adopt-remote:node"),
              type: "node.updated",
              threadId: from.threadId,
              runId: from.runId,
              nodeId: remoteTaskId,
              driver,
              occurredAt: now,
              payload: {
                id: remoteTaskId,
                threadId: from.threadId,
                runId: from.runId,
                parentNodeId: from.rootNodeId,
                rootNodeId: from.rootNodeId,
                kind: "subagent",
                status: "running",
                countsForRun: false,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                runtimeRequestId: null,
                checkpointScopeId: null,
                startedAt: now,
                completedAt: null,
              },
            },
            {
              id: EventId.make("event:adopt-remote:card"),
              type: "turn-item.updated",
              threadId: from.threadId,
              runId: from.runId,
              nodeId: remoteTaskId,
              driver,
              occurredAt: now,
              payload: {
                id: TurnItemId.make(`turn-item:${remoteTaskId}`),
                threadId: from.threadId,
                runId: from.runId,
                nodeId: remoteTaskId,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 20,
                status: "running",
                title: "Workstation task",
                startedAt: now,
                completedAt: null,
                updatedAt: now,
                type: "subagent",
                subagentId: remoteTaskId,
                origin: "app_owned",
                driver,
                providerInstanceId: modelSelection.instanceId,
                childThreadId: remoteChildId,
                prompt: "Run on Workstation",
                result: null,
              },
            },
            {
              id: EventId.make("event:adopt-remote:question-msg"),
              type: "message.updated",
              threadId: from.threadId,
              runId: queuedRunId,
              occurredAt: now,
              payload: {
                id: questionMsgId,
                threadId: from.threadId,
                runId: queuedRunId,
                nodeId: null,
                role: "user",
                text: "Question from Workstation child",
                attachments: [],
                streaming: false,
                createdBy: "agent",
                creationSource: "server",
                notification: {
                  source: { kind: "delegated_task", taskIds: [remoteTaskId] },
                  outcome: "updated",
                  summary: "Question",
                },
                createdAt: now,
                updatedAt: now,
              },
            },
            // The turn it first went to ended before the agent read it.
            {
              id: EventId.make("event:adopt-remote:question-row"),
              type: "turn-item.updated",
              threadId: from.threadId,
              runId: from.runId,
              occurredAt: now,
              payload: {
                id: questionRowId,
                threadId: from.threadId,
                runId: from.runId,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 21,
                status: "pending",
                title: "Question",
                startedAt: now,
                completedAt: null,
                updatedAt: now,
                type: "notification",
                source: { kind: "delegated_task", taskIds: [remoteTaskId] },
                outcome: "updated",
                summary: "Question",
              },
            },
            runEvent({
              threadId: from.threadId,
              runId: queuedRunId,
              ordinal: 2,
              status: "queued",
              userMessageId: questionMsgId,
              now,
            }),
          ],
        });

        // Default excludes remote tasks; includeRemote includes them (even without a local child thread).
        const defaultSources = yield* orchestrator.subagentTakeoverSources(to.threadId);
        const withRemoteSources = yield* orchestrator.subagentTakeoverSources(to.threadId, {
          includeRemote: true,
        });
        assert.equal(defaultSources.find((s) => s.threadId === from.threadId)?.count, 2);
        assert.equal(withRemoteSources.find((s) => s.threadId === from.threadId)?.count, 3);

        // Without remote lock hooks, the remote task is still skipped.
        const skipped = yield* orchestrator.adoptSubagents({
          commandId: CommandId.make("command:adopt-remote:no-lock"),
          threadId: to.threadId,
          fromThreadId: from.threadId,
          taskIds: [remoteTaskId],
        });
        assert.deepEqual(skipped.moved, []);
        assert.deepEqual(skipped.skipped, [
          { taskId: remoteTaskId, reason: "Runs on another computer." },
        ]);

        // With remote lock hooks, it moves cleanly and cancels A's queued question notice.
        const cmdId = CommandId.make("command:adopt-remote:move");
        const moved = yield* orchestrator.adoptSubagents({
          commandId: cmdId,
          threadId: to.threadId,
          fromThreadId: from.threadId,
          taskIds: [remoteTaskId],
          remote: {
            canMove: (task) => task.id === remoteTaskId,
            isLocked: (task) => task.id === remoteTaskId,
          },
        });
        assert.deepEqual(
          moved.moved.map((t) => t.id),
          [remoteTaskId],
        );
        assert.equal(moved.moved[0]?.threadId, to.threadId);
        assert.equal(moved.moved[0]?.runId, to.runId);
        const fromAfter = yield* orchestrator.getThreadProjection(from.threadId);
        const toAfter = yield* orchestrator.getThreadProjection(to.threadId);
        assert.isUndefined(fromAfter.subagents.find((t) => t.id === remoteTaskId));
        assert.equal(toAfter.subagents.find((t) => t.id === remoteTaskId)?.runId, to.runId);
        assert.notEqual(fromAfter.runs.find((r) => r.id === queuedRunId)?.status, "queued");
        assert.equal(
          fromAfter.turnItems.find((item) => item.id === questionRowId)?.status,
          "cancelled",
        );
        const fromNotice = fromAfter.turnItems.find((item) => item.type === "system_notice");
        assert.include(
          fromNotice?.type === "system_notice" ? fromNotice.message : "",
          "Moved 1 subagent",
        );

        // Replay of the same commandId is idempotent.
        const replay = yield* orchestrator.adoptSubagents({
          commandId: cmdId,
          threadId: to.threadId,
          fromThreadId: from.threadId,
          taskIds: [remoteTaskId],
        });
        assert.deepEqual(
          replay.moved.map((t) => t.id),
          [remoteTaskId],
        );
      }),
  );

  // A stale remote.sync to the old chat after a remote adopt never re-creates the task there.
  it.effect(
    "a stale remote.sync to the old chat after a remote adopt never re-creates the task there",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const now = yield* DateTime.now;
        const { from, to } = yield* seedAdoption("review-stale-sync");
        const remoteTaskId = NodeId.make("workstation-review-stale");
        const remoteChildId = ThreadId.make("workstation-review-stale");
        const task = {
          id: remoteTaskId,
          threadId: from.threadId,
          runId: from.runId,
          parentNodeId: from.rootNodeId,
          origin: "app_owned" as const,
          remote: { environmentId: EnvironmentId.make("workstation-test") },
          createdBy: "agent" as const,
          driver,
          providerInstanceId: modelSelection.instanceId,
          providerThreadId: null,
          childThreadId: remoteChildId,
          nativeTaskRef: null,
          prompt: "Run on Workstation",
          title: "Workstation task",
          model: modelSelection.model,
          modelSelection,
          completionWake: "always" as const,
          status: "running" as const,
          progress: "Running on Workstation",
          result: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        };
        yield* orchestrator.dispatch({
          type: "delegated_task.remote.sync",
          commandId: CommandId.make("command:review-stale:seed"),
          threadId: from.threadId,
          task,
        });
        const moved = yield* orchestrator.adoptSubagents({
          commandId: CommandId.make("command:review-stale:adopt"),
          threadId: to.threadId,
          fromThreadId: from.threadId,
          taskIds: [remoteTaskId],
          remote: { canMove: () => true, isLocked: () => true },
        });
        assert.deepEqual(
          moved.moved.map((t) => t.id),
          [remoteTaskId],
        );
        const staleSync = yield* orchestrator
          .dispatch({
            type: "delegated_task.remote.sync",
            commandId: CommandId.make("command:review-stale:result"),
            threadId: from.threadId,
            task: {
              ...task,
              status: "completed",
              progress: undefined,
              result: "Workstation task finished.",
              completedAt: now,
            },
          })
          .pipe(Effect.flip);
        assert.equal(staleSync._tag, "OrchestratorDispatchError");
        assert.include(
          String(
            staleSync.cause instanceof Error && "cause" in staleSync.cause
              ? staleSync.cause.cause
              : staleSync.cause,
          ),
          "another chat",
        );
        const fromAfter = yield* orchestrator.getThreadProjection(from.threadId);
        const toAfter = yield* orchestrator.getThreadProjection(to.threadId);
        const inA = fromAfter.subagents.find((t) => t.id === remoteTaskId);
        const inB = toAfter.subagents.find((t) => t.id === remoteTaskId);
        assert.isUndefined(
          inA,
          `old chat A got the moved task back (status ${inA?.status}, delivery ${inA?.completionDelivery?.state}); B's copy: ${inB?.threadId} ${inB?.status}`,
        );
      }),
  );

  // Repeated moves A -> B -> A -> B include the adopt commandId in the reparent commandId.
  it.effect("a remote child moved A -> B -> A -> B ends under B on its host", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projects = yield* ProjectService.ProjectService;
      const projectId = ProjectId.make("project:review-reparent");
      const childId = ThreadId.make("workstation-review-reparent-child");
      const macEnv = EnvironmentId.make("mac-env-review");
      const leadA = ThreadId.make("thread:review-lead-a");
      const leadB = ThreadId.make("thread:review-lead-b");
      yield* projects.create({
        commandId: CommandId.make("command:review-reparent:project"),
        projectId,
        title: "Review reparent",
        workspaceRoot: "/workspace/review-reparent",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "system",
        creationSource: "server",
        commandId: CommandId.make("command:review-reparent:create"),
        threadId: childId,
        projectId,
        title: "Remote child",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        remoteParent: { environmentId: macEnv, threadId: leadA },
      });
      const reparent = (
        fromId: ThreadId,
        toId: ThreadId,
        adoptCommandId: string,
        generation: number,
      ) =>
        orchestrator.dispatch({
          type: "thread.remote-parent.reparent",
          commandId: CommandId.make(
            `reparent:${childId}:${fromId}:${toId}:g${generation}:${adoptCommandId}`,
          ),
          threadId: childId,
          parentEnvironmentId: macEnv,
          fromParentThreadId: fromId,
          toParentThreadId: toId,
          generation: NonNegativeInt.make(generation),
        });
      const parentNow = Effect.map(
        orchestrator.getThreadProjection(childId),
        (p) => p.thread.lineage.parentThreadId,
      );
      yield* reparent(leadA, leadB, "adopt-1", 1);
      assert.equal(yield* parentNow, leadB);
      yield* reparent(leadB, leadA, "adopt-2", 2);
      assert.equal(yield* parentNow, leadA);
      const third = yield* reparent(leadA, leadB, "adopt-3", 3);
      assert.equal(
        yield* parentNow,
        leadB,
        `third move reported success (sequence ${third.sequence}) but the child still names A`,
      );
    }),
  );

  // getSubagentTakeoverSources' LEFT JOIN still requires a live child row for local tasks.
  it.effect(
    "a local subagent whose child chat row is missing is not a takeover source (as before)",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const { to } = yield* seedAdoption("review-ghost-to");
        const ghost = {
          threadId: ThreadId.make("thread:review-ghost-lead"),
          runId: RunId.make("run:review-ghost-lead"),
          rootNodeId: NodeId.make("node:review-ghost-lead-root"),
        };
        yield* seedParentWithTerminalTask({
          ...ghost,
          projectId: ProjectId.make("project:review-ghost"),
          taskId: NodeId.make("node:review-ghost-own"),
          deliveryState: "acknowledged",
          now,
        });
        const localTaskId = NodeId.make("node:review-ghost-local");
        yield* eventSink.write({
          commandId: CommandId.make("command:review-ghost:task"),
          events: [
            {
              id: EventId.make("event:review-ghost:task"),
              type: "subagent.updated",
              threadId: ghost.threadId,
              runId: ghost.runId,
              nodeId: localTaskId,
              driver,
              providerInstanceId: modelSelection.instanceId,
              occurredAt: now,
              payload: {
                id: localTaskId,
                threadId: ghost.threadId,
                runId: ghost.runId,
                parentNodeId: ghost.rootNodeId,
                origin: "app_owned",
                createdBy: "agent",
                driver,
                providerInstanceId: modelSelection.instanceId,
                providerThreadId: null,
                // No thread row exists for this child.
                childThreadId: ThreadId.make("thread:review-ghost-missing-child"),
                nativeTaskRef: null,
                prompt: "Local work",
                title: "Local task",
                model: modelSelection.model,
                modelSelection,
                completionWake: "always",
                status: "running",
                result: null,
                startedAt: now,
                completedAt: null,
                updatedAt: now,
              },
            },
          ],
        });
        const sources = yield* orchestrator.subagentTakeoverSources(to.threadId);
        assert.isUndefined(
          sources.find((s) => s.threadId === ghost.threadId),
          "a chat whose only owed subagent has no child chat is listed as a takeover source",
        );
      }),
  );

  it.effect(
    "settles a finished nested subagent once its remaining live subagents are taken over",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const parentThreadId = ThreadId.make("thread:adopt-nested-settles-parent");
        const projectId = ProjectId.make("project:adopt-nested-settles");
        const parentRunId = RunId.make("run:adopt-nested-settles-parent");
        const parentRootNodeId = NodeId.make("node:adopt-nested-settles-parent-root");
        yield* seedParentWithTerminalTask({
          threadId: parentThreadId,
          projectId,
          runId: parentRunId,
          rootNodeId: parentRootNodeId,
          taskId: NodeId.make("node:adopt-nested-settles-parent-own"),
          deliveryState: "acknowledged",
          now,
        });
        const nested = yield* seedRestartCancelledChild({
          parentThreadId,
          projectId,
          parentRunId,
          rootNodeId: parentRootNodeId,
          name: "adopt-nested-settles-lead",
          completionWake: "always",
          continuationPending: false,
          runStatus: "completed",
          now,
        });
        const startGrandchild = (suffix: string) =>
          Effect.gen(function* () {
            const grandchild = yield* seedRestartCancelledChild({
              parentThreadId: nested.childThreadId,
              projectId,
              parentRunId: nested.childRunId,
              rootNodeId: NodeId.make("node:adopt-nested-settles-child-root"),
              name: `adopt-nested-settles-${suffix}`,
              completionWake: "always",
              continuationPending: false,
              runStatus: "completed",
              now,
            });
            yield* eventSink.write({
              commandId: reconcileCommandId(`adopt-nested-settles-${suffix}-running`),
              events: [
                runEvent({
                  threadId: grandchild.childThreadId,
                  runId: grandchild.childRunId,
                  ordinal: 1,
                  status: "running",
                  now,
                }),
              ],
            });
            return grandchild;
          });
        const first = yield* startGrandchild("first");
        const second = yield* startGrandchild("second");
        const taskRow = (threadId: ThreadId, taskId: NodeId) =>
          orchestrator
            .getThreadProjection(threadId)
            .pipe(Effect.map((p) => p.subagents.find((task) => task.id === taskId)));
        yield* orchestrator.recoverDelegatedTasks;
        assert.equal((yield* taskRow(parentThreadId, nested.taskId))?.status, "running");

        // Taking over only one grandchild leaves the nested lead waiting on the other.
        const partial = yield* orchestrator.adoptSubagents({
          commandId: CommandId.make("command:adopt-nested-settles:first"),
          threadId: parentThreadId,
          fromThreadId: nested.childThreadId,
          taskIds: [first.taskId],
        });
        assert.deepEqual(
          partial.moved.map((task) => task.id),
          [first.taskId],
        );
        assert.equal((yield* taskRow(parentThreadId, nested.taskId))?.status, "running");

        // Taking over the last grandchild leaves the finished nested lead with nothing left to wait for.
        const rest = yield* orchestrator.adoptSubagents({
          commandId: CommandId.make("command:adopt-nested-settles:second"),
          threadId: parentThreadId,
          fromThreadId: nested.childThreadId,
        });
        assert.deepEqual(
          rest.moved.map((task) => task.id),
          [second.taskId],
        );
        assert.equal((yield* taskRow(parentThreadId, nested.taskId))?.status, "completed");
        assert.equal((yield* taskRow(parentThreadId, first.taskId))?.status, "running");
        assert.equal((yield* taskRow(parentThreadId, second.taskId))?.status, "running");
      }),
  );
});
