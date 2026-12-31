import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as MonitorService from "../monitors/MonitorService.ts";
import * as ServerConfig from "../config.ts";
import * as ExecutionResources from "../execution/ExecutionResources.ts";
import * as Context from "effect/Context";
import { assert, it, vi } from "@effect/vitest";
import {
  CommandId,
  EventId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RuntimeRequestId,
  SECRET_REQUEST_TURN_ITEM_ID_PREFIX,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as EventStore from "./EventStore.ts";
import * as EventSink from "./EventSink.ts";
import { limitRecoveryCommand } from "./UsageLimitRecoveryWorker.ts";
import { continueRestartedRun } from "./RestartContinuation.ts";
import { wentOnSince } from "./runContinuation.ts";
import { secretRequestAnswerCommand } from "./secretRequestAnswer.ts";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CLAUDE_PROVIDER } from "./Adapters/ClaudeAdapterV2.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import { OrchestrationEffectRequestV2 } from "./EffectOutbox.ts";
import * as Orchestrator from "./Orchestrator.ts";
import { queuedRunsInDeliveryOrder } from "./QueuedRunOrder.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationService from "./ProviderContinuationService.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Runs here never reach a provider"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
// The test controls the worker. Runs stay unstarted until the worker drains.
const stopSettings = ServerSettings.layerTest().pipe(Layer.orDie);
const withAdapter = (provider: ProviderAdapter.ProviderAdapterV2["Service"]) =>
  ThreadManagementService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        layerDatabase,
        ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
        EventStore.layer.pipe(Layer.provide(layerDatabase)),
        EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
        ProviderReplayHarness.layerWithRegistry(
          { name: "thread-stop" },
          ProviderAdapterRegistry.layerFromAdapters([provider]),
          {
            databaseLayer: layerDatabase,
            runEffectWorker: false,
            serverSettingsLayer: stopSettings,
          },
        ),
      ),
    ),
    Layer.provideMerge(ExecutionResources.layer),
    Layer.provideMerge(stopSettings),
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
  );

const layerTest = withAdapter(adapter);

const encodeEffectRequest = Schema.encodeSync(Schema.fromJsonString(OrchestrationEffectRequestV2));
const decodeEffectRequest = Schema.decodeSync(Schema.fromJsonString(OrchestrationEffectRequestV2));

const pullRequest = (number: number) => ({
  host: "github.com",
  repository: "pingdotgg/t3code",
  number,
});

const createWatchingThread = (threadId: ThreadId, number: number) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:thread-stop"),
      title: threadId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* watch(threadId, number);
  });

const watch = (threadId: ThreadId, number: number) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.pull-request.watch",
      commandId: CommandId.make(`watch:${threadId}:${number}`),
      threadId,
      ...pullRequest(number),
      watching: true,
      link: { url: `https://github.com/pingdotgg/t3code/pull/${number}`, source: "agent" },
    });
  });

const send = (threadId: ThreadId, text: string, type: "start_immediately" | "queue_after_active") =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${threadId}:${text}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}:${text}`),
      text,
      attachments: [],
      dispatchMode: { type },
      createdBy: "user",
      creationSource: "web",
    });
  });

it.effect(
  "startup preserves queued schedules, sibling messages and command exits without releasing Stop",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const recovery = yield* ProviderRuntimeRecovery.make.pipe(Effect.provide(IdAllocator.layer));
      for (const stop of [false, true]) {
        const threadId = ThreadId.make(`thread:queued-startup:${stop}`);
        yield* createWatchingThread(threadId, stop ? 93 : 92);
        yield* send(threadId, "active", "start_immediately");
        for (const kind of ["schedule", "held-subagent-updates", "command"] as const) {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`send:${kind}:${threadId}`),
            threadId,
            messageId: MessageId.make(`message:${kind}:${threadId}`),
            text: kind,
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: kind === "command" ? "server" : "mcp",
            ...(kind === "command"
              ? {
                  notification: {
                    source: { kind: "command" as const },
                    outcome: "completed" as const,
                    summary: "Done",
                  },
                }
              : {}),
            ...(kind === "schedule"
              ? { scheduledTaskId: ScheduledTaskId.make("scheduled:nightly") }
              : {}),
          });
        }
        if (stop)
          yield* orchestrator.dispatch({
            type: "thread.stop",
            threadId,
            commandId: CommandId.make("stop-startup"),
          });
        const queued = () =>
          orchestrator
            .getThreadProjection(threadId)
            .pipe(
              Effect.map((p) =>
                p.runs
                  .filter((r) => r.status === "queued")
                  .map((r) => [r.id, r.queueHeld === true]),
              ),
            );
        const before = yield* queued();
        assert.deepEqual(
          before.map((entry) => entry[1]),
          stop ? [true, true] : [false, false, false],
        );
        yield* recovery.reconcile("startup");
        assert.deepEqual(yield* queued(), before);
      }
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "startup holds a client pretending to be a schedule but preserves an agent follow-up",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const recovery = yield* ProviderRuntimeRecovery.make.pipe(Effect.provide(IdAllocator.layer));
      const threadId = ThreadId.make("thread:startup-senders");
      yield* createWatchingThread(threadId, 94);
      yield* send(threadId, "active", "start_immediately");
      const message = {
        type: "message.dispatch",
        threadId,
        attachments: [],
        createdBy: "agent",
        creationSource: "mcp",
        dispatchMode: { type: "queue_after_active" },
      } as const;
      const client = MessageId.make("message:client");
      const followUp = MessageId.make("message:agent-follow-up");
      yield* orchestrator.dispatch(
        ThreadManagementService.withCreationProvenance(
          {
            ...message,
            text: "client",
            commandId: CommandId.make("client"),
            messageId: client,
            scheduledTaskId: ScheduledTaskId.make("scheduled:spoof"),
          },
          { createdBy: "user", creationSource: "web" },
        ),
      );
      yield* orchestrator.dispatch({
        ...message,
        text: "agent follow-up",
        commandId: CommandId.make("agent-follow-up"),
        messageId: followUp,
        senderThreadId: ThreadId.make("thread:lead"),
      });
      yield* recovery.reconcile("startup");
      const stored = yield* orchestrator.getThreadProjection(threadId);
      const clientMessage = stored.messages.find((m) => m.id === client);
      assert.equal(clientMessage?.createdBy, "user");
      assert.isUndefined(clientMessage?.scheduledTaskId);
      assert.equal(stored.messages.find((m) => m.id === followUp)?.senderThreadId, "thread:lead");
      assert.deepEqual(
        stored.runs
          .filter((r) => r.status === "queued")
          .map((r) => [r.userMessageId, r.queueHeld === true]),
        [
          [client, true],
          [followUp, false],
        ],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  "complete",
  "failure",
  "stop",
  "two restarts",
  "legacy",
  "abandoned",
  "shutdown",
  "after commit",
  "schedule before admission",
  "automatic work behind user",
] as const)("startup queue hold follows a continuation through %s", (scenario) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(Effect.provide(IdAllocator.layer));
    const threadId = ThreadId.make("thread:restart-queue");
    const read = () => orchestrator.getThreadProjection(threadId);
    yield* createWatchingThread(threadId, 94);
    yield* send(threadId, "active", "start_immediately");
    yield* send(threadId, "queued", "queue_after_active");
    const [source, original] = (yield* read()).runs;
    const user = () => read().pipe(Effect.map((p) => p.runs.find((r) => r.id === original!.id)!));
    const now = yield* DateTime.now;
    if (scenario === "legacy") {
      yield* projections.apply({
        id: EventId.make("legacy"),
        type: "run.updated",
        threadId,
        runId: original!.id,
        occurredAt: now,
        payload: { ...original!, queueHeld: true },
      });
    }
    if (scenario === "shutdown") {
      yield* recovery.prepareForShutdown;
      yield* recovery.reconcile("shutdown");
    }
    const restart = (sourceRunId: RunId) =>
      Effect.gen(function* () {
        yield* recovery.reconcile("startup");
        const queued = yield* user();
        assert.equal(queued.status, "queued");
        assert.isTrue(queued.queueHeld);
        if (scenario !== "legacy")
          assert.deepEqual(queued.queueHoldReason, {
            kind: "restart",
            sourceRunId,
            worktreePath: null,
            requiresWorktree: false,
          });
        if (scenario === "complete") {
          // Inspecting a pending restart is not a promotion. The startup counter
          // must stay at zero even when this is the only queue in the database.
          assert.equal(yield* orchestrator.resumeQueuedRuns, 0);
          assert.equal((yield* user()).queueHoldReason?.kind, "restart");
        }
        if (scenario === "abandoned") {
          yield* orchestrator.recoverDelegatedTask(threadId, sourceRunId);
          return undefined;
        }
        if (scenario === "schedule before admission") {
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            threadId,
            commandId: CommandId.make("schedule:before"),
            messageId: MessageId.make("schedule:before"),
            text: "scheduled",
            scheduledTaskId: ScheduledTaskId.make("scheduled:before"),
            createdBy: "user",
            creationSource: "web",
            attachments: [],
            dispatchMode: { type: "queue_after_active" },
          });
          const schedule = (yield* read()).runs.find((r) => r.userMessageId === "schedule:before");
          assert.equal(schedule?.status, "queued");
          assert.deepEqual(schedule?.queueHoldReason, queued.queueHoldReason);
        }
        yield* continueRestartedRun({ threadId, sourceRunId });
        const continuation = (yield* read()).runs.find(
          (r) => r.restartContinuationOfRunId === sourceRunId,
        );
        assert.isDefined(continuation);
        assert.isTrue((yield* user()).queueHeld);
        return continuation;
      });
    let continuation = yield* restart(source!.id);
    if (scenario === "abandoned") {
      assert.equal((yield* user()).queueHoldReason?.kind, "manual");
      return;
    }
    if (scenario === "two restarts") {
      // Startup command IDs include the reconciliation timestamp.
      yield* TestClock.adjust("1 second");
      continuation = yield* restart(continuation!.id);
    }
    if (scenario === "stop") {
      yield* orchestrator.dispatch({
        type: "thread.stop",
        threadId,
        commandId: CommandId.make("stop-continued"),
      });
      const held = yield* user();
      assert.equal(held.queueHoldReason?.kind, "manual");
      yield* orchestrator.resumeQueuedRuns;
      assert.isTrue((yield* user()).queueHeld);
      return;
    }
    if (scenario === "automatic work behind user") {
      // The clock distinguishes request ordering across the two types of queue entry.
      yield* TestClock.adjust("1 second");
      const childId = yield* delegate(threadId, "report");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        threadId,
        commandId: CommandId.make("send:schedule"),
        messageId: MessageId.make("message:schedule"),
        text: "schedule",
        scheduledTaskId: ScheduledTaskId.make("schedule"),
        createdBy: "user",
        creationSource: "web",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
      const child = (yield* orchestrator.getThreadProjection(childId)).runs[0]!;
      yield* projections.apply({
        id: EventId.make("child:finished"),
        type: "run.updated",
        threadId: childId,
        runId: child.id,
        occurredAt: now,
        payload: { ...child, status: "completed", startedAt: now, completedAt: now },
      });
      yield* orchestrator.recoverDelegatedTasks;
      const delivery = (yield* read()).runs.find((r) => r.id === continuation!.id)
        ?.delegatedCompletion?.delivery;
      assert.isOk(delivery);
      yield* TestClock.adjust("1 second");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("send:completion"),
        threadId,
        messageId: delivery!.messageId,
        text: "completion",
        attachments: [],
        createdBy: "agent",
        creationSource: "server",
        dispatchMode: { type: "queue_after_active" },
        delegatedCompletion: {
          parentRunId: continuation!.id,
          generation: delivery!.generation,
          taskIds: delivery!.taskIds,
        },
      });
      const held = (yield* read()).runs.filter((r) => r.status === "queued");
      assert.deepEqual(
        held.map((r) => r.userMessageId),
        [original!.userMessageId, "message:schedule", delivery!.messageId],
      );
      assert.isTrue(
        held.every((r) => r.queueHeld === true && r.queueHoldReason?.kind === "restart"),
      );
    }
    const terminal = scenario === "failure" ? ("failed" as const) : ("completed" as const);
    const event = {
      id: EventId.make("continuation-ended"),
      type: "run.updated" as const,
      threadId,
      runId: continuation!.id,
      occurredAt: now,
      payload: { ...continuation!, status: terminal, startedAt: now, completedAt: now },
    };
    if (scenario === "after commit" || scenario === "legacy") {
      yield* projections.apply(event);
      yield* recovery.reconcile("startup");
      yield* orchestrator.resumeQueuedRuns;
    } else {
      yield* sink.write({ events: [event] });
      yield* orchestrator.streamStoredEventsFrom({ threadId, eventType: "run.updated" }).pipe(
        Stream.filter(
          ({ event }) =>
            event.type === "run.updated" &&
            event.runId === original!.id &&
            (scenario === "failure"
              ? event.payload.queueHoldReason?.kind === "manual"
              : event.payload.status === "starting"),
        ),
        Stream.take(1),
        Stream.runDrain,
      );
    }
    const run = yield* user();
    assert.equal(run.userMessageId, original!.userMessageId);
    if (scenario === "legacy" || scenario === "failure") {
      assert.isTrue(run.queueHeld);
      assert.equal(run.status, "queued");
      assert.equal(run.queueHoldReason?.kind, scenario === "legacy" ? undefined : "manual");
      return;
    }
    assert.equal(run.status, "starting");
    assert.isNotTrue(run.queueHeld);
    assert.isUndefined(run.queueHoldReason);
    if (scenario === "automatic work behind user") {
      const pending = (yield* read()).runs.filter((r) => r.status === "queued");
      assert.lengthOf(pending, 2);
      assert.isTrue(pending.every((r) => !r.queueHeld));
      let prior = run;
      for (const next of pending) {
        const endedAt = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              id: EventId.make(`finished:${prior.id}`),
              type: "run.updated",
              threadId,
              runId: prior.id,
              occurredAt: endedAt,
              payload: { ...prior, startedAt: now, completedAt: endedAt, status: "completed" },
            },
          ],
        });
        yield* orchestrator.streamStoredEventsFrom({ threadId, eventType: "run.updated" }).pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.runId === next.id &&
              event.payload.status === "starting",
          ),
          Stream.take(1),
          Stream.runDrain,
        );
        prior = (yield* read()).runs.find((r) => r.id === next.id)!;
        assert.equal(prior.userMessageId, next.userMessageId);
      }
    }
    yield* orchestrator.resumeQueuedRuns;
    assert.lengthOf(
      (yield* read()).runs.filter((r) => r.userMessageId === original!.userMessageId),
      1,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "startup checks the last failed preparation before resuming a queue with no interrupted run",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const recovery = yield* ProviderRuntimeRecovery.make.pipe(Effect.provide(IdAllocator.layer));
      const threadId = ThreadId.make("thread:failed-worktree");
      yield* createWatchingThread(threadId, 95);
      yield* send(threadId, "active", "start_immediately");
      yield* send(threadId, "queued", "queue_after_active");
      const first = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      // The failure committed but the run-end listener never saw it.
      yield* projections.apply({
        id: EventId.make("setup-failure"),
        type: "run.updated",
        threadId,
        runId: first.id,
        occurredAt: now,
        payload: {
          ...first,
          status: "failed",
          completedAt: now,
          workspacePreparation: {
            type: "worktree",
            baseBranch: "main",
            baseRef: "main",
            startFromOrigin: false,
          },
        },
      });
      yield* recovery.reconcile("startup");
      yield* orchestrator.resumeQueuedRuns;
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.isNull(after.thread.worktreePath);
      assert.deepEqual(
        after.runs.map((r) => r.status),
        ["failed", "queued"],
      );
      assert.isTrue(after.runs[1]!.queueHeld);
      assert.equal(after.runs[1]!.queueHoldReason?.kind, "manual");
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  "startup schedule at limit",
  "startup user at limit",
  "startup disabled",
  "startup provider failure",
  "continuation schedule at limit",
  "continuation user at limit",
  "continuation disabled",
  "continuation workspace mismatch",
  "continuation account move",
] as const)("queue recovery checks %s", (scenario) =>
  Effect.gen(function* () {
    const engine = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const recovery = yield* ProviderRuntimeRecovery.make.pipe(Effect.provide(IdAllocator.layer));
    const threadId = ThreadId.make("thread:hold-guards");
    const read = () => engine.getThreadProjection(threadId);
    yield* createWatchingThread(threadId, 97);
    yield* send(threadId, "active", "start_immediately");
    const scheduledOnly = scenario.includes("schedule");
    if (!scheduledOnly) yield* send(threadId, "user", "queue_after_active");
    const scheduleId = MessageId.make("guard-schedule");
    const limit = scenario.endsWith("at limit");
    if (limit)
      yield* engine.dispatch({
        type: "message.dispatch",
        threadId,
        commandId: CommandId.make("guard-schedule"),
        messageId: scheduleId,
        text: "scheduled",
        scheduledTaskId: ScheduledTaskId.make("queued-before-limit"),
        createdBy: "user",
        creationSource: "web",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
      });
    const original = (yield* read()).runs[0]!;
    const continued = scenario.startsWith("continuation");
    if (continued) {
      yield* recovery.reconcile("startup");
      yield* continueRestartedRun({ threadId, sourceRunId: original.id });
    }
    const before = yield* read();
    const source = continued
      ? before.runs.find((r) => r.restartContinuationOfRunId === original.id)!
      : original;
    assert.isDefined(source);
    const now = yield* DateTime.now;
    const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 1 }));
    if (scenario.endsWith("disabled")) {
      const settings = yield* ServerSettings.ServerSettingsService;
      yield* settings.updateSettings({
        projectSettingsOverrides: {
          [before.thread.projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      });
    }
    if (scenario.endsWith("mismatch") || scenario.endsWith("move")) {
      yield* projections.apply({
        id: EventId.make("guard-target"),
        type: "thread.metadata-updated",
        threadId,
        occurredAt: now,
        payload: {
          ...before.thread,
          ...(scenario.endsWith("mismatch")
            ? { worktreePath: "/different/worktree" }
            : {
                pendingAccountMove: {
                  sourceRunId: source.id,
                  requestId: CommandId.make("guard:move"),
                  modelSelection,
                  accountName: "Next",
                  requestedAtMs: DateTime.toEpochMillis(now),
                  waitingForCommand: true,
                },
              }),
        },
      });
    }
    const failed = limit || scenario.endsWith("provider failure");
    const base = {
      threadId,
      runId: source.id,
      occurredAt: now,
      providerInstanceId: source.providerInstanceId,
    };
    const events: OrchestrationV2DomainEvent[] = [];
    if (failed)
      events.push({
        ...base,
        id: EventId.make("guard:error"),
        type: "turn-item.updated",
        nodeId: source.rootNodeId!,
        payload: {
          id: TurnItemId.make("guard:error"),
          type: "error",
          threadId,
          runId: source.id,
          nodeId: source.rootNodeId!,
          providerThreadId: source.providerThreadId,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 100,
          status: "failed",
          title: "Failure",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          failure: {
            class: limit ? "usage_limit" : "provider_error",
            message: "Provider failed.",
            code: "provider_failed",
            retryable: null,
            ...(limit ? { resetAt } : {}),
          },
        },
      });
    events.push({
      ...base,
      id: EventId.make("guard:ended"),
      type: "run.updated",
      payload: {
        ...source,
        status: failed ? "failed" : "completed",
        startedAt: now,
        completedAt: now,
      },
    });
    if (continued) {
      // A limit or pending move may correctly write nothing. Wait for the real
      // run-end reader, then join its dispatch lock without calling startup again.
      const entered = yield* Deferred.make<void>();
      const get = projections.getMessageDispatchProjection;
      const readQueue = vi
        .spyOn(projections, "getMessageDispatchProjection")
        .mockImplementation((id, options) =>
          get(id, options).pipe(
            Effect.tap(() =>
              options.queuedStart ? Deferred.succeed(entered, undefined) : Effect.void,
            ),
          ),
        );
      yield* sink.write({ events });
      yield* Deferred.await(entered);
      readQueue.mockRestore();
      yield* engine.dispatch({
        type: "thread.metadata.update",
        threadId,
        commandId: CommandId.make("guard:barrier"),
        title: before.thread.title,
      });
    } else {
      // The run ended just before a crash, before any queue listener ran.
      for (const event of events) yield* projections.apply(event);
      yield* recovery.reconcile("startup");
      yield* engine.resumeQueuedRuns;
    }
    const after = yield* read();
    const user = after.runs.find((r) => r.userMessageId === before.runs[1]!.userMessageId)!;
    if (!scheduledOnly) {
      assert.equal(user.status, "queued");
      assert.isTrue(user.queueHeld);
      assert.equal(
        user.queueHoldReason?.kind,
        scenario.endsWith("move")
          ? "restart"
          : scenario.endsWith("provider failure")
            ? "failure"
            : "manual",
      );
    }
    if (!limit) return;
    const scheduled = after.runs.find((r) => r.userMessageId === scheduleId)!;
    assert.equal(scheduled.status, "queued");
    assert.isNotTrue(scheduled.queueHeld);
    if (!scheduledOnly) return;
    const shell = () =>
      engine
        .getShellSnapshot()
        .pipe(Effect.map((snapshot) => snapshot.threads.find((t) => t.id === threadId)!));
    const arm = limitRecoveryCommand(yield* shell(), true, DateTime.toEpochMillis(now));
    assert.isOk(arm);
    yield* engine.dispatch(arm!);
    yield* TestClock.adjust("1 minute");
    const resume = limitRecoveryCommand(yield* shell(), true, Date.parse(resetAt));
    if (resume?.type !== "message.dispatch")
      return yield* Effect.die("Expected limit continuation");
    yield* engine.dispatch(resume);
    const reset = (yield* read()).runs.find((r) => r.userMessageId === resume.messageId)!;
    assert.isDefined(reset);
    const completedAt = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("guard:reset-done"),
      type: "run.updated",
      threadId,
      runId: reset.id,
      occurredAt: completedAt,
      payload: { ...reset, status: "completed", startedAt: completedAt, completedAt },
    });
    yield* engine.resumeQueuedRuns;
    const final = yield* read();
    assert.equal(final.runs.find((r) => r.id === scheduled.id)?.status, "starting");
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["stop during backoff", "stop during dispatch", "archive during backoff"] as const)(
  "pending text wake obeys %s",
  (scenario) =>
    Effect.gen(function* () {
      const engine = yield* Orchestrator.OrchestratorV2;
      const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      const threadId = ThreadId.make("thread:stop-text-wake");
      yield* createWatchingThread(threadId, 95);
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const cleared = yield* Deferred.make<void>();
      const finished = yield* Deferred.make<void>();
      const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadRecords: engine.getThreadRecords,
        dispatch: (command) =>
          Effect.gen(function* () {
            if (command.type === "message.dispatch" && command.text === "stale") {
              yield* Deferred.succeed(entered, undefined);
              if (scenario !== "stop during dispatch")
                return yield* new Orchestrator.OrchestratorProjectionError({ threadId });
              yield* Deferred.await(release);
            }
            const result = yield* engine.dispatch(command);
            if (command.type === "message.dispatch" && command.text === "fresh")
              yield* Deferred.succeed(finished, undefined);
            return result;
          }),
      });
      const worker = ProviderContinuationService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ProviderContinuationRequests.ProviderContinuationRequests, requests),
            IdAllocator.layer,
            threads,
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const offer = (detail: string) =>
          requests.offer({
            threadId,
            providerThreadId: ProviderThreadId.make("provider:stop-text-wake"),
            driver: adapter.driver,
            delivery: "message_text",
            detail,
            clearIfCurrent: () => Deferred.succeed(cleared, undefined).pipe(Effect.asVoid),
          });
        yield* offer("stale");
        yield* Deferred.await(entered);
        yield* TestClock.adjust("50 millis");
        assert.isFalse(
          yield* Deferred.isDone(cleared),
          "transient dispatch must still be pending before Stop",
        );
        const stop = {
          type: "thread.stop",
          threadId,
          commandId: CommandId.make("stop-text-wake"),
        } as const;
        if (scenario === "archive during backoff")
          yield* engine.dispatch({
            type: "thread.archive",
            threadId,
            commandId: CommandId.make("archive-text-wake"),
          });
        else yield* engine.dispatch(stop);
        yield* Deferred.succeed(release, undefined);
        yield* TestClock.adjust("1 minute");
        if (scenario !== "stop during dispatch") assert.isTrue(yield* Deferred.isDone(cleared));
        if (scenario !== "archive during backoff") {
          yield* offer("fresh");
          yield* engine.dispatch(stop);
          yield* Deferred.await(finished);
        }
        assert.deepEqual(
          (yield* engine.getThreadProjection(threadId)).messages.map((m) => m.text),
          scenario === "archive during backoff" ? [] : ["fresh"],
        );
      }).pipe(Effect.provide(worker));
    }).pipe(Effect.provide(layerTest.pipe(Layer.provideMerge(ProviderContinuationRequests.layer)))),
);

it.effect.each(["lost reply", "failed projection read"] as const)(
  "a text wake survives a %s at the real SQLite dispatch boundary",
  (scenario) =>
    Effect.gen(function* () {
      const engine = yield* Orchestrator.OrchestratorV2;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const threadId = ThreadId.make("thread:retry-text-wake");
      yield* createWatchingThread(threadId, 96);
      const first = yield* Deferred.make<void>();
      const attempted: Array<{ commandId: CommandId; messageId: MessageId }> = [];
      const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({
        getThreadRecords: engine.getThreadRecords,
        dispatch: (command) =>
          Effect.gen(function* () {
            if (command.type !== "message.dispatch")
              return yield* Effect.die("Expected text dispatch");
            attempted.push(command);
            if (attempted.length > 1) return yield* engine.dispatch(command);
            if (scenario === "failed projection read") {
              // Fault the read inside dispatchOnce. Let the real orchestrator
              // write its own rejected receipt and propagate the mapped error.
              const get = store.getThread;
              const fault = vi
                .spyOn(store, "getThread")
                .mockImplementationOnce((id) =>
                  get(id).pipe(
                    Effect.andThen(
                      Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId: id })),
                    ),
                  ),
                );
              return yield* engine
                .dispatch(command)
                .pipe(
                  Effect.ensuring(
                    Effect.sync(() => fault.mockRestore()).pipe(
                      Effect.andThen(Deferred.succeed(first, undefined)),
                    ),
                  ),
                );
            }
            yield* engine.dispatch(command);
            yield* Deferred.succeed(first, undefined);
            return yield* new Orchestrator.OrchestratorProjectionError({ threadId });
          }),
      });
      const worker = ProviderContinuationService.layer.pipe(
        Layer.provideMerge(ProviderContinuationRequests.layer),
        Layer.provide(Layer.merge(IdAllocator.layer, threads)),
      );
      yield* Effect.gen(function* () {
        const requests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
        yield* requests.offer({
          threadId,
          providerThreadId: ProviderThreadId.make("provider:retry-text-wake"),
          driver: adapter.driver,
          delivery: "message_text",
          detail: "result",
        });
        yield* Deferred.await(first);
        const receipt = yield* receipts.getByCommandId(attempted[0]!.commandId);
        assert.equal(
          receipt._tag === "Some" && receipt.value.status,
          scenario === "lost reply" ? "accepted" : "rejected",
        );
        yield* TestClock.adjust("1 minute");
        assert.lengthOf(attempted, scenario === "lost reply" ? 1 : 2);
        if (scenario === "failed projection read") {
          assert.equal(attempted[1]?.messageId, attempted[0]?.messageId);
          assert.notEqual(attempted[1]?.commandId, attempted[0]?.commandId);
        }
        const stored = yield* engine.getThreadProjection(threadId);
        assert.deepEqual(
          stored.messages.map((m) => [m.id, m.text]),
          [[attempted[0]!.messageId, "result"]],
        );
        assert.lengthOf(stored.runs, 1);
      }).pipe(Effect.provide(worker));
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([0, 1000])(
  "withdrawing a scheduled message keeps an edit made after %i ms visible as cancelled, without sending it",
  (delay) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:withdraw-schedule");
      yield* createWatchingThread(threadId, 91);
      yield* send(threadId, "active", "start_immediately");
      for (const name of ["edited", "untouched"]) {
        const messageId = MessageId.make(`message:${name}:scheduled`);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`send:${name}`),
          threadId,
          messageId,
          text: "Check the delivery",
          scheduledTaskId: ScheduledTaskId.make("scheduled:nightly"),
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        });
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (candidate) => candidate.userMessageId === messageId,
        )!;
        assert.equal(run.status, "queued");
        yield* TestClock.adjust(delay);
        if (name === "edited") {
          yield* orchestrator.dispatch({
            type: "queued-run.edit",
            commandId: CommandId.make("edit-delivery"),
            threadId,
            runId: run.id,
            text: "Include the boxes from Tuesday",
          });
        }
        yield* orchestrator.dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make(`withdraw:${name}`),
          threadId,
          runId: run.id,
          retainEditedMessage: true,
        });
        const snapshot = yield* orchestrator.getThreadSnapshot(threadId);
        const saved = snapshot.projection.visibleTurnItems.find(
          ({ item }) => item.type === "user_message" && item.messageId === messageId,
        );
        if (name === "edited") {
          assert.equal(saved?.item.status, "cancelled");
          assert.equal(
            saved?.item.type === "user_message" && saved.item.text,
            "Include the boxes from Tuesday",
          );
        } else assert.isUndefined(saved);
        assert.equal(
          snapshot.projection.runs.find((candidate) => candidate.id === run.id)?.status,
          "cancelled",
        );
      }
      assert.equal(yield* orchestrator.resumeQueuedRuns, 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("storage cancellation keeps the queued message visible and does not deliver it", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:storage-cancel");
    yield* createWatchingThread(threadId, 91);
    yield* send(threadId, "active", "start_immediately");
    yield* send(threadId, "keep queued text", "queue_after_active");
    const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.find(
      (run) => run.status === "queued",
    )!;
    yield* orchestrator.dispatch({
      type: "queued-run.cancel",
      retainMessage: true,
      commandId: CommandId.make("storage-cancel"),
      threadId,
      runId: queued.id,
    });
    const projection = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(projection.runs.find((run) => run.id === queued.id)?.status, "cancelled");
    assert.isTrue(projection.runs.find((run) => run.id === queued.id)?.retainQueuedMessage);
    assert.equal(
      projection.messages.find((message) => message.id === queued.userMessageId)?.text,
      "keep queued text",
    );
    assert.isTrue(
      projection.visibleTurnItems.some(
        (row) => row.item.type === "user_message" && row.item.runId === queued.id,
      ),
    );
    const snapshot = yield* orchestrator.getThreadSnapshot(threadId);
    assert.isTrue(
      snapshot.projection.visibleTurnItems.some(
        (row) => row.item.type === "user_message" && row.item.runId === queued.id,
      ),
    );
    assert.equal(yield* orchestrator.resumeQueuedRuns, 0);
  }).pipe(Effect.provide(layerTest)),
);

/** Delegates `task` from the parent's latest run and returns the child thread. */
const delegate = (parentThreadId: ThreadId, task: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make(`delegate:${task}`),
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
    const projection = yield* orchestrator.getThreadProjection(parentThreadId);
    return projection.subagents.find((candidate) => candidate.prompt === task)!.childThreadId!;
  });

const threadState = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projection = yield* orchestrator.getThreadProjection(threadId);
    return {
      runs: projection.runs.map((run) => `${run.status}${run.queueHeld === true ? ":held" : ""}`),
      watched: (projection.thread.pullRequests ?? [])
        .filter((link) => link.watch !== undefined)
        .map((link) => link.number),
    };
  });

it.effect.each(["run.interrupt", "thread.stop"] as const)(
  "%s Stop ends watches, holds queues, and stops the delegated tasks under the thread",
  (type) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const sql = yield* SqlClient.SqlClient;
      const parentThreadId = ThreadId.make("thread:stop-parent");
      yield* createWatchingThread(parentThreadId, 1);
      yield* send(parentThreadId, "first", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "child task");
      assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(childThreadId, 2))));
      const grandchildThreadId = yield* delegate(childThreadId, "grandchild task");
      yield* send(childThreadId, "child follow-up", "queue_after_active");

      const now = yield* DateTime.now;
      const firstRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
      yield* projections.apply({
        id: EventId.make("event:stop-parent:first-run-completed"),
        type: "run.updated",
        threadId: parentThreadId,
        runId: firstRun.id,
        occurredAt: now,
        payload: { ...firstRun, status: "completed", completedAt: now },
      });
      yield* send(parentThreadId, "second", "start_immediately");
      const secondRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!;

      const stopCommandId = CommandId.make("stop-parent");
      yield* orchestrator.dispatch(
        type === "thread.stop"
          ? { type, commandId: stopCommandId, threadId: parentThreadId }
          : {
              type,
              commandId: stopCommandId,
              threadId: parentThreadId,
              runId: secondRun.id,
              holdQueue: true,
            },
      );

      assert.deepEqual(yield* threadState(parentThreadId), {
        runs: ["completed", "interrupted"],
        watched: [],
      });
      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.equal(parent.subagents[0]?.completionDelivery?.state, "disposed");
      const effects = yield* sql<{ readonly effect_type: string }>`
      SELECT effect_type FROM orchestration_v2_effect_outbox WHERE command_id = ${stopCommandId}
    `;
      assert.include(
        effects.map((row) => row.effect_type),
        "delegated-tasks.stop",
      );

      yield* threads.stopDelegatedTasks({ threadId: parentThreadId, commandId: stopCommandId });
      assert.deepEqual(yield* threadState(childThreadId), {
        runs: ["interrupted", "queued:held"],
        watched: [],
      });
      assert.deepEqual((yield* threadState(grandchildThreadId)).runs, ["interrupted"]);

      yield* threads.stopDelegatedTasks({ threadId: parentThreadId, commandId: stopCommandId });
      assert.deepEqual((yield* threadState(childThreadId)).runs, ["interrupted", "queued:held"]);
      // The walk stops each level itself, so the child stops it sends queue no walk of their own.
      const walks = yield* sql<{ readonly command_id: string }>`
      SELECT command_id FROM orchestration_v2_effect_outbox
      WHERE effect_type = 'delegated-tasks.stop'
    `;
      assert.deepEqual(
        walks.map((row) => row.command_id),
        [stopCommandId],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["waiting", "completed"] as const)(
  "Stop pressed as its turn turns %s still holds the queue and stops the subagents",
  (status) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make(`thread:stop-between:${status}`);
      yield* createWatchingThread(threadId, 1);
      yield* send(threadId, "first", "start_immediately");
      yield* delegate(threadId, "still working");
      yield* send(threadId, "follow-up", "queue_after_active");
      const now = yield* DateTime.now;
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
      yield* projections.apply({
        id: EventId.make(`event:stop-between:${status}`),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status, ...(status === "completed" ? { completedAt: now } : {}) },
      });

      const stop = { type: "run.interrupt", threadId, runId: run.id } as const;
      // Stopping only the reply has nothing left to stop.
      const replyOnly = yield* orchestrator
        .dispatch({
          ...stop,
          commandId: CommandId.make("stop-between:reply"),
          keepHelpers: true,
        })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(replyOnly));
      const commandId = CommandId.make("stop-between:all");
      yield* orchestrator.dispatch({ ...stop, commandId, holdQueue: true });

      assert.deepEqual(yield* threadState(threadId), {
        runs: [status, "queued:held"],
        watched: [],
      });
      const stopped = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(stopped.subagents[0]?.completionDelivery?.state, "disposed");
      const effects = yield* sql<{ readonly effect_type: string }>`
        SELECT effect_type FROM orchestration_v2_effect_outbox WHERE command_id = ${commandId}
      `;
      assert.include(
        effects.map((row) => row.effect_type),
        "delegated-tasks.stop",
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a late Stop for an ended turn leaves the turn after it running", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:stop-late");
    yield* createWatchingThread(threadId, 1);
    yield* send(threadId, "first", "start_immediately");
    const now = yield* DateTime.now;
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    yield* projections.apply({
      id: EventId.make("event:stop-late"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "completed", completedAt: now },
    });
    yield* send(threadId, "second", "start_immediately");
    const late = yield* orchestrator
      .dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("stop-late"),
        threadId,
        runId: run.id,
        holdQueue: true,
      })
      .pipe(Effect.exit);
    assert.isTrue(Exit.isFailure(late));
    assert.deepEqual(yield* threadState(threadId), {
      runs: ["completed", "starting"],
      watched: [1],
    });
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "Stop reply preserves children, their completion wakes, watches, and queued messages",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sql = yield* SqlClient.SqlClient;
      const parentThreadId = ThreadId.make("thread:stop-reply");
      yield* createWatchingThread(parentThreadId, 1);
      yield* send(parentThreadId, "active", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "child keeps working");
      const grandchildThreadId = yield* delegate(childThreadId, "grandchild keeps working");
      const before = yield* orchestrator.getThreadProjection(parentThreadId);
      yield* send(parentThreadId, "queued follow-up", "queue_after_active");
      const commandId = CommandId.make("stop-reply");
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId,
        threadId: parentThreadId,
        runId: before.runs[0]!.id,
        keepHelpers: true,
        // The scoped flag takes precedence even if an older caller also holds the queue.
        holdQueue: true,
      });
      const after = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.equal(after.runs[0]?.status, "interrupted");
      assert.deepEqual(after.runs[0]?.delegatedCompletion, before.runs[0]?.delegatedCompletion);
      assert.deepEqual(after.subagents, before.subagents);
      assert.isFalse(after.runs[1]?.queueHeld === true);
      assert.notEqual(after.runs[1]?.status, "cancelled");
      assert.deepEqual((yield* threadState(parentThreadId)).watched, [1]);
      assert.deepEqual((yield* threadState(childThreadId)).runs, ["starting"]);
      assert.deepEqual((yield* threadState(grandchildThreadId)).runs, ["starting"]);
      const stops = yield* sql`
      SELECT effect_type FROM orchestration_v2_effect_outbox
      WHERE command_id = ${commandId} AND effect_type = 'delegated-tasks.stop'
    `;
      assert.deepEqual(stops, []);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("Stop after Stop reply bars a late message even after the lead's turn ended", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:idle-after-stop-reply");
    yield* createWatchingThread(threadId, 1);
    yield* send(threadId, "active", "start_immediately");
    const childThreadId = yield* delegate(threadId, "child");
    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make("only-reply"),
      threadId,
      runId: runs[0]!.id,
      keepHelpers: true,
    });
    assert.equal(
      (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.status,
      "interrupted",
    );
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("also-children"),
      threadId,
    });
    const late = yield* Effect.exit(
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("late-message"),
        threadId: childThreadId,
        senderThreadId: threadId,
        messageId: MessageId.make("message:late"),
        text: "Do more",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
      }),
    );
    assert.isTrue(Exit.isFailure(late));
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a child completing after Stop reply still offers its parent a wake", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const parentThreadId = ThreadId.make("thread:stop-reply-wake");
    yield* createWatchingThread(parentThreadId, 1);
    yield* send(parentThreadId, "active", "start_immediately");
    const childThreadId = yield* delegate(parentThreadId, "finishing child");
    const before = yield* orchestrator.getThreadProjection(parentThreadId);
    yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make("stop-reply-wake"),
      threadId: parentThreadId,
      runId: before.runs[0]!.id,
      keepHelpers: true,
    });
    const child = yield* orchestrator.getThreadProjection(childThreadId);
    const run = child.runs[0]!;
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("event:stop-reply-wake:completed"),
      type: "run.updated",
      threadId: childThreadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "completed", completedAt: now },
    });
    yield* orchestrator.recoverDelegatedTasks;
    const finished = yield* orchestrator.getThreadProjection(parentThreadId);
    assert.equal(finished.subagents[0]?.status, "completed");
    assert.equal(finished.subagents[0]?.completionDelivery?.state, "claimed");
    assert.equal(finished.runs[0]?.delegatedCompletion?.disposition, "open");
    assert.deepEqual(finished.runs[0]?.delegatedCompletion?.delivery?.taskIds, [
      before.subagents[0]!.id,
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("resuming a subagent after the parent's Stop wakes the parent when it finishes", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const parentThreadId = ThreadId.make("thread:stop-resume-parent");
    yield* createWatchingThread(parentThreadId, 3);
    yield* send(parentThreadId, "first", "start_immediately");
    const childThreadId = yield* delegate(parentThreadId, "resumed child task");
    const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
    const stopCommandId = CommandId.make("stop-resume-parent");
    yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: stopCommandId,
      threadId: parentThreadId,
      runId: parentRun.id,
      holdQueue: true,
    });
    yield* threads.stopDelegatedTasks({ threadId: parentThreadId, commandId: stopCommandId });
    yield* orchestrator.recoverDelegatedTasks;
    const interrupted = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
    assert.equal(interrupted.status, "interrupted");
    const originalTask = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
    assert.equal(originalTask.status, "interrupted");
    // No wake of its own: the parent's next turn reads that Stop ended it.
    const toldNextTurn = { state: "pending", observedByRunId: null, withNextTurn: true } as const;
    assert.deepEqual(originalTask.completionDelivery, toldNextTurn);

    const resumeMessageId = MessageId.make("message:stop-resume-child:resume");
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("resume:stop-resume-child"),
      threadId: childThreadId,
      messageId: resumeMessageId,
      text: "",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      manualContinuationOfRunId: interrupted.id,
      createdBy: "user",
      creationSource: "web",
    });
    const resumed = (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
      (run) => run.userMessageId === resumeMessageId,
    )!;
    assert.isDefined(resumed.delegatedTaskId);

    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("event:stop-resume-child:answer"),
      type: "message.updated",
      threadId: childThreadId,
      runId: resumed.id,
      occurredAt: now,
      payload: {
        id: MessageId.make("message:stop-resume-child:answer"),
        threadId: childThreadId,
        runId: resumed.id,
        nodeId: null,
        role: "assistant",
        text: "CHILD_DONE",
        attachments: [],
        streaming: false,
        createdBy: "agent",
        creationSource: "server",
        createdAt: now,
        updatedAt: now,
      },
    });
    yield* projections.apply({
      id: EventId.make("event:stop-resume-child:completed"),
      type: "run.updated",
      threadId: childThreadId,
      runId: resumed.id,
      occurredAt: now,
      payload: { ...resumed, status: "completed", startedAt: now, completedAt: now },
    });
    yield* orchestrator.recoverDelegatedTasks;

    const parent = yield* orchestrator.getThreadProjection(parentThreadId);
    const followup = parent.subagents.find((task) => task.id === resumed.delegatedTaskId);
    assert.equal(followup?.status, "completed");
    assert.equal(followup?.completionDelivery?.state, "claimed");
    assert.deepEqual(
      parent.runs.find((run) => run.id === parentRun.id)?.delegatedCompletion?.delivery?.taskIds,
      [followup!.id],
    );
    assert.deepEqual(
      parent.subagents.find((task) => task.id === originalTask.id)?.completionDelivery,
      toldNextTurn,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a subagent the user starts after Stop still wakes the lead when it finishes", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const parentThreadId = ThreadId.make("thread:stop-user-start");
    yield* createWatchingThread(parentThreadId, 4);
    yield* send(parentThreadId, "first", "start_immediately");
    yield* delegate(parentThreadId, "stopped with the lead");
    const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
    yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make("stop-user-start"),
      threadId: parentThreadId,
      runId: parentRun.id,
      holdQueue: true,
    });

    const result = yield* orchestrator.dispatch({
      type: "delegated_task.request",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("stop-user-start:new"),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task: "Look at the logs instead",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
    });
    const task = result.storedEvents.flatMap(({ event }) =>
      event.type === "subagent.updated" ? [event.payload] : [],
    )[0]!;
    const childRun = (yield* orchestrator.getThreadProjection(task.childThreadId!)).runs[0]!;
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("event:stop-user-start:completed"),
      type: "run.updated",
      threadId: task.childThreadId!,
      runId: childRun.id,
      occurredAt: now,
      payload: { ...childRun, status: "completed", startedAt: now, completedAt: now },
    });
    yield* orchestrator.recoverDelegatedTasks;

    const parent = yield* orchestrator.getThreadProjection(parentThreadId);
    const [stopped, started] = parent.subagents;
    assert.equal(started?.id, task.id);
    assert.equal(started?.status, "completed");
    assert.equal(started?.completionDelivery?.state, "claimed");
    assert.deepEqual(parent.runs[0]?.delegatedCompletion?.delivery?.taskIds, [task.id]);
    // What the Stop ended stays dropped.
    assert.equal(stopped?.completionDelivery?.state, "disposed");
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a finished subagent resumed after its lead came back from the archive reports to it",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const parentThreadId = ThreadId.make("thread:unarchived-lead");
      yield* createWatchingThread(parentThreadId, 5);
      yield* send(parentThreadId, "first", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "finished before the archive");
      const completeLatestRun = (threadId: ThreadId, key: string) =>
        Effect.gen(function* () {
          const run = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
          const now = yield* DateTime.now;
          yield* projections.apply({
            id: EventId.make(`event:unarchived-lead:${key}`),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "completed", startedAt: now, completedAt: now },
          });
        });
      yield* completeLatestRun(childThreadId, "child");
      yield* completeLatestRun(parentThreadId, "lead");
      yield* orchestrator.recoverDelegatedTasks;
      for (const type of ["thread.archive", "thread.unarchive"] as const)
        yield* orchestrator.dispatch({
          type,
          commandId: CommandId.make(`unarchived-lead:${type}`),
          threadId: parentThreadId,
        });

      yield* send(childThreadId, "one more thing", "start_immediately");
      yield* completeLatestRun(childThreadId, "follow-up");
      yield* orchestrator.recoverDelegatedTasks;

      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      const followup = parent.subagents.at(-1)!;
      assert.equal(followup.prompt, "one more thing");
      assert.equal(followup.status, "completed");
      assert.equal(followup.completionDelivery?.state, "claimed");
      assert.deepEqual(parent.runs[0]?.delegatedCompletion?.delivery?.taskIds, [followup.id]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a working subagent taken over from an interrupted lead reports to its new lead", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const fromThreadId = ThreadId.make("thread:interrupted-lead");
    const toThreadId = ThreadId.make("thread:new-lead");
    yield* createWatchingThread(fromThreadId, 6);
    yield* send(fromThreadId, "first", "start_immediately");
    const childThreadId = yield* delegate(fromThreadId, "keeps working");
    // Another agent's interrupt ends the lead's turn and leaves its subagents working.
    yield* orchestrator.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make("interrupted-lead"),
      threadId: fromThreadId,
      runId: (yield* orchestrator.getThreadProjection(fromThreadId)).runs[0]!.id,
    });
    yield* createWatchingThread(toThreadId, 7);
    yield* send(toThreadId, "take over", "start_immediately");
    const taken = yield* orchestrator.adoptSubagents({
      commandId: CommandId.make("take-over"),
      threadId: toThreadId,
      fromThreadId,
    });
    assert.deepEqual(
      taken.moved.map((task) => [task.childThreadId, task.status]),
      [[childThreadId, "running"]],
    );

    const run = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("event:taken-over:completed"),
      type: "run.updated",
      threadId: childThreadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "completed", startedAt: now, completedAt: now },
    });
    yield* orchestrator.recoverDelegatedTasks;

    const lead = yield* orchestrator.getThreadProjection(toThreadId);
    assert.equal(lead.subagents[0]?.status, "completed");
    assert.equal(lead.subagents[0]?.completionDelivery?.state, "claimed");
    assert.deepEqual(lead.runs[0]?.delegatedCompletion?.delivery?.taskIds, [lead.subagents[0]!.id]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("moves to the current front or back even after another window changed the queue", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:moving-queue");
    yield* createWatchingThread(threadId, 8);
    yield* send(threadId, "active", "start_immediately");
    for (const text of ["one", "two", "three"]) yield* send(threadId, text, "queue_after_active");
    const queue = orchestrator
      .getThreadProjection(threadId)
      .pipe(Effect.map(queuedRunsInDeliveryOrder));
    const initial = yield* queue;
    const one = initial[0]!.id;
    const two = initial[1]!.id;
    const three = initial[2]!.id;
    const front = {
      type: "queued-run.reorder",
      threadId,
      beforeRunId: one,
      toFront: true,
    } as const;
    yield* orchestrator.dispatch({
      ...front,
      commandId: CommandId.make("first-window"),
      runId: two,
    });
    yield* orchestrator.dispatch({
      ...front,
      commandId: CommandId.make("second-window"),
      runId: three,
    });
    assert.deepEqual(
      (yield* queue).map((run) => run.id),
      [three, two, one],
    );
    yield* orchestrator.dispatch({
      type: "queued-run.cancel",
      threadId,
      commandId: CommandId.make("remove-former-front"),
      runId: one,
    });
    yield* orchestrator.dispatch({
      ...front,
      commandId: CommandId.make("stale-front"),
      runId: two,
    });
    assert.deepEqual(
      (yield* queue).map((run) => run.id),
      [two, three],
    );
    yield* send(threadId, "four", "queue_after_active");
    const four = (yield* queue)[2]!.id;
    yield* orchestrator.dispatch({
      type: "queued-run.reorder",
      threadId,
      commandId: CommandId.make("move-to-back"),
      runId: two,
      beforeRunId: null,
    });
    assert.deepEqual(
      (yield* queue).map((run) => run.id),
      [three, four, two],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a move to the same place and a cancel of a finished task are no errors", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:nothing-left-to-do");
    yield* createWatchingThread(threadId, 8);
    yield* send(threadId, "first", "start_immediately");
    const childThreadId = yield* delegate(threadId, "ends just before its cancel");
    yield* send(threadId, "second", "queue_after_active");
    yield* send(threadId, "third", "queue_after_active");
    const last = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
    // Dropped where it lies: on two devices the second move finds it there already.
    for (const device of ["mac", "phone"])
      yield* orchestrator.dispatch({
        type: "queued-run.reorder",
        commandId: CommandId.make(`same-place:${device}`),
        threadId,
        runId: last.id,
        beforeRunId: null,
      });

    const childRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("event:nothing-left-to-do:completed"),
      type: "run.updated",
      threadId: childThreadId,
      runId: childRun.id,
      occurredAt: now,
      payload: { ...childRun, status: "completed", startedAt: now, completedAt: now },
    });
    yield* orchestrator.recoverDelegatedTasks;
    const task = (yield* orchestrator.getThreadProjection(threadId)).subagents[0]!;
    assert.equal(task.status, "completed");
    yield* orchestrator.dispatch({
      type: "delegated_task.cancel-requested",
      commandId: CommandId.make("late-cancel"),
      parentThreadId: threadId,
      taskId: task.id,
    });
    const after = yield* orchestrator.getThreadProjection(threadId);
    assert.deepEqual(after.subagents[0], task);
    assert.equal(after.runs.at(-1)?.id, last.id);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a workflow Stop reaching the thread lock late leaves a new turn and its queue alone",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:late-workflow-stop");
      yield* createWatchingThread(threadId, 1);
      yield* send(threadId, "later", "start_immediately");
      yield* send(threadId, "queued", "queue_after_active");
      yield* orchestrator.dispatch({
        type: "thread.stop",
        threadId,
        commandId: CommandId.make("late-workflow-stop"),
        stopRunIds: [],
      });
      assert.deepEqual(yield* threadState(threadId), {
        runs: ["starting", "queued"],
        watched: [1],
      });
      const { runs } = yield* orchestrator.getThreadProjection(threadId);
      yield* orchestrator.dispatch({
        type: "thread.stop",
        threadId,
        commandId: CommandId.make("current-workflow-stop"),
        stopRunIds: runs.map((run) => run.id),
      });
      assert.deepEqual(yield* threadState(threadId), {
        runs: ["interrupted", "queued:held"],
        watched: [],
      });
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a workflow Stop ends its turn although something queued behind it since", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threadId = ThreadId.make("thread:workflow-stop-queued-since");
    yield* createWatchingThread(threadId, 1);
    yield* send(threadId, "work", "start_immediately");
    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    yield* send(threadId, "since", "queue_after_active");
    yield* orchestrator.dispatch({
      type: "thread.stop",
      threadId,
      commandId: CommandId.make("workflow-stop-queued-since"),
      stopRunIds: runs.map((run) => run.id),
    });
    assert.deepEqual(yield* threadState(threadId), {
      runs: ["interrupted", "queued:held"],
      watched: [],
    });
  }).pipe(Effect.provide(layerTest)),
);

it("a Stop covers what goes on by itself with the stopped turn, and nothing asked for since", () => {
  const run = (
    ordinal: number,
    status: OrchestrationV2Run["status"],
    extra: Partial<OrchestrationV2Run> = {},
  ) =>
    ({
      id: RunId.make(`run-${ordinal}`),
      threadId: ThreadId.make("chat"),
      userMessageId: MessageId.make(`message-${ordinal}`),
      ordinal,
      status,
      ...extra,
    }) as OrchestrationV2Run;
  const since = (runs: ReadonlyArray<OrchestrationV2Run>) =>
    wentOnSince(Orchestrator.stopTargets(runs), runs, [RunId.make("run-1")]);
  const failed = run(1, "failed", { startedAt: DateTime.makeUnsafe(1) });
  const retry = (ordinal: number, of: number, status: OrchestrationV2Run["status"]) =>
    run(ordinal, status, {
      startedAt: DateTime.makeUnsafe(ordinal),
      providerRetryContinuationOfRunId: RunId.make(`run-${of}`),
    });
  assert.isFalse(since([failed]));
  assert.isFalse(since([failed, retry(2, 1, "failed"), retry(3, 2, "running")]));
  assert.isFalse(
    since([
      failed,
      run(2, "running", {
        startedAt: DateTime.makeUnsafe(2),
        userMessageId: MessageId.make("limit-resume:chat:run-1:5:legacy"),
      }),
    ]),
  );
  assert.isFalse(since([failed, run(2, "queued")]));
  const done = run(1, "completed", { startedAt: DateTime.makeUnsafe(1) });
  assert.isTrue(since([done, run(2, "queued")]));
  assert.isFalse(
    since([
      done,
      run(2, "queued", {
        queueHeld: true,
        queueHoldReason: {
          kind: "background_work",
          providerSessionId: ProviderSessionId.make("session"),
        },
      }),
    ]),
  );
  assert.isTrue(since([failed, run(2, "running", { startedAt: DateTime.makeUnsafe(2) })]));
});

it.effect("a repeated Stop that changes nothing still stops the delegated tasks", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const parentThreadId = ThreadId.make("thread:stop-again");
    yield* createWatchingThread(parentThreadId, 1);
    yield* send(parentThreadId, "first", "start_immediately");
    yield* delegate(parentThreadId, "stop-again child");
    const now = yield* DateTime.now;
    const run = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
    yield* projections.apply({
      id: EventId.make("event:stop-again:run-completed"),
      type: "run.updated",
      threadId: parentThreadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "completed", completedAt: now },
    });
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-again:first"),
      threadId: parentThreadId,
    });

    // The first Stop already disposed the delivery and ended the watch, so this one writes no
    // events, like Stop on a thread an older server stopped without stopping its children.
    const again = yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-again:second"),
      threadId: parentThreadId,
    });
    assert.lengthOf(again.storedEvents, 0);
    const walks = yield* sql<{ readonly command_id: string }>`
      SELECT command_id FROM orchestration_v2_effect_outbox
      WHERE effect_type = 'delegated-tasks.stop'
    `;
    assert.deepEqual(
      walks.map((row) => row.command_id),
      ["stop-again:first", "stop-again:second"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["thread.stop", "run.interrupt"] as const)(
  "%s cancels buffered wakes and command exits but holds other queued messages",
  (type) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make(`thread:stop-buffered:${type}`);
      yield* createWatchingThread(threadId, 5);
      yield* send(threadId, "active", "start_immediately");
      yield* send(threadId, "user follow-up", "queue_after_active");
      for (const [creationSource, kind] of [
        ["provider", "background_task"],
        ["server", "background_task"],
        ["server", "command"],
      ] as const) {
        const key = `notification:${type}:${creationSource}:${kind}`;
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(key),
          threadId,
          messageId: MessageId.make(key),
          text: "Background activity updated",
          attachments: [],
          createdBy: "agent",
          creationSource,
          notification: {
            source: { kind },
            outcome: "updated",
            summary: "Background activity updated",
          },
          dispatchMode: { type: "queue_after_active" },
        });
      }
      const before = yield* orchestrator.getThreadProjection(threadId);
      const buffered = before.runs.find((run) =>
        before.messages.some(
          (message) => message.id === run.userMessageId && message.creationSource === "provider",
        ),
      )!;
      const stop = { commandId: CommandId.make(`stop:${type}`), threadId };
      yield* orchestrator.dispatch(
        type === "run.interrupt"
          ? { ...stop, type, runId: before.runs[0]!.id, holdQueue: true }
          : { ...stop, type },
      );
      const stopped = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(stopped.runs.find((run) => run.id === buffered.id)?.status, "cancelled");
      assert.equal(
        stopped.runs.find((run) => run.userMessageId === `notification:${type}:server:command`)
          ?.status,
        "cancelled",
      );
      assert.equal(
        stopped.attempts.find((attempt) => attempt.runId === buffered.id)?.status,
        "cancelled",
      );
      assert.equal(
        stopped.nodes.find((node) => node.id === buffered.rootNodeId)?.status,
        "cancelled",
      );
      assert.deepEqual(
        stopped.runs.filter((run) => run.status === "queued").map((run) => run.queueHeld),
        [true, true],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a message the user sends after Stop releases the held queue; an agent's does not", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:stop-release");
    const agentSend = (text: string) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`agent-send:${text}`),
        threadId,
        messageId: MessageId.make(`message:${threadId}:${text}`),
        text,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "mcp",
      });
    yield* createWatchingThread(threadId, 6);
    yield* send(threadId, "active", "start_immediately");
    yield* send(threadId, "queued before the stop", "queue_after_active");
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-release"),
      threadId,
    });
    assert.deepEqual((yield* threadState(threadId)).runs, ["interrupted", "queued:held"]);

    // An agent's message starts on the idle thread, but the hold is the user's.
    yield* agentSend("agent nudge");
    assert.deepEqual((yield* threadState(threadId)).runs, [
      "interrupted",
      "queued:held",
      "starting",
    ]);
    const nudge = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("event:stop-release:nudge-completed"),
      type: "run.updated",
      threadId,
      runId: nudge.id,
      occurredAt: now,
      payload: { ...nudge, status: "completed", completedAt: now },
    });

    // A scheduled task the user created is not the user coming back.
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("scheduled-send"),
      threadId,
      messageId: MessageId.make(`message:${threadId}:scheduled`),
      text: "Nightly check",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "user",
      creationSource: "web",
      scheduledTaskId: ScheduledTaskId.make("scheduled:nightly"),
    });
    const scheduled = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
    assert.deepEqual((yield* threadState(threadId)).runs, [
      "interrupted",
      "queued:held",
      "completed",
      "starting",
    ]);
    yield* projections.apply({
      id: EventId.make("event:stop-release:scheduled-completed"),
      type: "run.updated",
      threadId,
      runId: scheduled.id,
      occurredAt: now,
      payload: { ...scheduled, status: "completed", completedAt: now },
    });

    // The user is back: the held message follows their run, and a wake that
    // queues behind it is not held by the old Stop.
    yield* send(threadId, "back", "start_immediately");
    yield* agentSend("task finished");
    assert.deepEqual((yield* threadState(threadId)).runs, [
      "interrupted",
      "queued",
      "completed",
      "completed",
      "starting",
      "queued",
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "thread.stop ends an idle thread's watches and accepts a thread with nothing to stop",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threadId = ThreadId.make("thread:stop-idle");
      yield* createWatchingThread(threadId, 3);

      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop-idle"),
        threadId,
      });
      assert.deepEqual(yield* threadState(threadId), { runs: [], watched: [] });

      const again = yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop-idle-again"),
        threadId,
      });
      assert.lengthOf(again.storedEvents, 0);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("ends what an idle agent left running when its chat stops or ends", () => {
  const ended: Array<string> = [];
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    for (const [index, type] of (
      ["thread.stop", "thread.settle", "thread.archive", "thread.delete"] as const
    ).entries()) {
      const threadId = ThreadId.make(`thread:left:${type}`);
      yield* createWatchingThread(threadId, 200 + index);
      assert.deepEqual(ended, []);
      yield* orchestrator.dispatch({ type, commandId: CommandId.make(`end:${type}`), threadId });
      assert.deepEqual([...new Set(ended.splice(0))], [threadId]);
    }

    // The Stop button's own command, for a turn that is over.
    const threadId = ThreadId.make("thread:left:run.interrupt");
    yield* createWatchingThread(threadId, 210);
    yield* send(threadId, "work", "start_immediately");
    const runId = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id;
    const interrupt = (id: string, holdQueue: boolean) =>
      orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make(id),
        threadId,
        runId,
        ...(holdQueue ? { holdQueue } : {}),
      });
    yield* interrupt("interrupt", false);
    assert.deepEqual(ended, []);
    yield* interrupt("stop-button", true);
    assert.deepEqual(ended, [threadId]);
    // A repeat of the same Stop leaves what the chat started since.
    yield* interrupt("stop-button", true);
    assert.deepEqual(ended, [threadId]);
  }).pipe(
    Effect.provide(layerTest),
    Effect.provideService(AgentScope, {
      ...AgentScope.defaultValue(),
      endLeft: (owner) =>
        Effect.sync(() => void ended.push("threadId" in owner ? owner.threadId : "account")),
    }),
  );
});

it.effect("records an idle Stop without reordering the settled thread", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:idle-stop");
    yield* createWatchingThread(threadId, 103);
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("end-watch"),
      threadId,
    });
    yield* send(threadId, "work", "start_immediately");
    const now = yield* DateTime.now;
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    yield* projections.apply({
      id: EventId.make("event:idle-stop:completed"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "completed", startedAt: now, completedAt: now },
    });
    yield* orchestrator.dispatch({
      type: "thread.settle",
      commandId: CommandId.make("settle-idle"),
      threadId,
    });
    const before = yield* orchestrator.getThreadProjection(threadId);
    assert.isNotNull(before.thread.settledAt);
    yield* TestClock.adjust("1 day");
    const stopped = yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("idle-stop"),
      threadId,
    });
    assert.deepEqual(
      stopped.storedEvents.map(({ event }) =>
        event.type === "turn-item.updated" ? event.payload.type : event.type,
      ),
      ["run_interrupt_request"],
    );
    const after = yield* orchestrator.getThreadProjection(threadId);
    assert.deepEqual(after.thread.settledAt, before.thread.settledAt);
    assert.deepEqual(after.thread.updatedAt, before.thread.updatedAt);
    assert.deepEqual(
      (yield* orchestrator.getThreadShell(threadId))?.updatedAt,
      before.thread.updatedAt,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a run Stop reached starts no work, new or in a subagent, even after it ends", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:stop-barrier");
    yield* createWatchingThread(threadId, 4);
    yield* send(threadId, "work", "start_immediately");
    const childThreadId = yield* delegate(threadId, "before Stop");
    const followUp = (from: "lead" | "user", text: string) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`follow-up:${text}`),
        threadId: childThreadId,
        ...(from === "lead" ? { senderThreadId: threadId } : {}),
        messageId: MessageId.make(`message:follow-up:${text}`),
        text,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: from === "lead" ? "agent" : "user",
        creationSource: from === "lead" ? "mcp" : "web",
      });
    yield* followUp("lead", "before Stop");
    const now = yield* DateTime.now;
    const run = { ...(yield* orchestrator.getThreadProjection(threadId)).runs[0]!, startedAt: now };
    yield* projections.apply({
      id: EventId.make("event:stop-barrier:running"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "running" },
    });
    // A queued message the user cancelled does not count as the latest run.
    yield* send(threadId, "queued", "queue_after_active");
    const queued = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
    yield* orchestrator.dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make("cancel-queued"),
      threadId,
      runId: queued.id,
    });
    // Stop reached the run, but its provider has not stopped it yet.
    const stop = (only: { readonly keepHelpers?: true }) =>
      projections.apply({
        id: EventId.make(`event:stop-barrier:interrupt-request:${JSON.stringify(only)}`),
        type: "turn-item.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("turn-item:stop-barrier:interrupt-request"),
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId!,
          providerThreadId: run.providerThreadId!,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1_000,
          status: "completed",
          title: "Interrupt requested",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "run_interrupt_request",
          ...only,
          message: "Stop",
        },
      });
    // Stop reply lets the subagents work on, so they still take messages.
    yield* stop({ keepHelpers: true });
    yield* followUp("lead", "after Stop reply");
    yield* stop({});

    assert.isTrue(Exit.isFailure(yield* Effect.exit(delegate(threadId, "late task"))));
    assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(threadId, 5))));
    assert.isTrue(Exit.isFailure(yield* Effect.exit(followUp("lead", "during Stop"))));

    // A slow watch_pull_request call can land after the stopped run ended.
    yield* projections.apply({
      id: EventId.make("event:stop-barrier:interrupted"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "interrupted", completedAt: now },
    });
    assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(threadId, 5))));
    assert.isTrue(Exit.isFailure(yield* Effect.exit(followUp("lead", "after Stop"))));
    const queue = ["queued", "queued"];
    assert.deepEqual((yield* threadState(childThreadId)).runs, ["starting", ...queue]);
    // The user can still give the subagent more work.
    yield* followUp("user", "from the user");
    assert.deepEqual((yield* threadState(childThreadId)).runs, ["starting", ...queue, "queued"]);
    assert.deepEqual(yield* threadState(threadId), {
      runs: ["interrupted", "cancelled"],
      watched: [4],
    });

    // The user can still stop and restart a watch by hand.
    for (const watching of [false, true]) {
      yield* orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make(`manual-watch:${watching}`),
        threadId,
        ...pullRequest(4),
        watching,
      });
    }
    assert.deepEqual((yield* threadState(threadId)).watched, [4]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("thread.stop keeps a restart continuation of the stopped run from starting", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:stop-restart");
    yield* createWatchingThread(threadId, 8);
    yield* send(threadId, "work", "start_immediately");
    const now = yield* DateTime.now;
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    // A server restart cut the run before its provider started; its continuation is pending.
    yield* projections.apply({
      id: EventId.make("event:stop-restart:cancelled"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "cancelled", startedAt: null, completedAt: now },
    });
    const at = DateTime.formatIso(now);
    yield* sql`
      INSERT INTO orchestration_v2_effect_outbox (
        effect_id, command_id, thread_id, effect_type, payload_json, status,
        attempt_count, available_at, created_at, updated_at
      ) VALUES (
        ${`effect:restart-continuation:${run.id}`}, 'command:restart', ${threadId},
        'provider-runtime.continue',
        ${encodeEffectRequest({ type: "provider-runtime.continue", sourceRunId: run.id })},
        'pending', 0, ${at}, ${at}, ${at}
      )
    `;

    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-restart"),
      threadId,
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("restart-continuation"),
      threadId,
      messageId: MessageId.make("message:restart-continuation"),
      text: "Continue.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "server",
      restartContinuationOfRunId: run.id,
    });
    assert.deepEqual(yield* threadState(threadId), { runs: ["cancelled"], watched: [] });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("cancelling a queued message leaves an earlier restart continuation eligible", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:restart-after-queue-cancel");
    yield* createWatchingThread(threadId, 8);
    yield* send(threadId, "first", "start_immediately");
    yield* send(threadId, "queued", "queue_after_active");
    const [source, queued] = (yield* orchestrator.getThreadProjection(threadId)).runs;
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make("event:restart-after-queue-cancel:cut"),
      type: "run.updated",
      threadId,
      runId: source!.id,
      occurredAt: now,
      payload: { ...source!, status: "cancelled", completedAt: now },
    });
    yield* orchestrator.dispatch({
      type: "queued-run.cancel",
      commandId: CommandId.make("cancel-queued-before-restart-continuation"),
      threadId,
      runId: queued!.id,
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("restart-continuation-after-queue-cancel"),
      threadId,
      messageId: MessageId.make("message:restart-continuation-after-queue-cancel"),
      text: "Continue.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "agent",
      creationSource: "server",
      restartContinuationOfRunId: source!.id,
    });
    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    assert.equal(runs[2]?.restartContinuationOfRunId, source!.id);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["thread.stop", "run.interrupt"] as const)(
  "a successful %s blocks a newer restart continuation when completion timestamps tie",
  (stopType) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:stop-resumed-queue");
      yield* createWatchingThread(threadId, 12);
      yield* send(threadId, "first", "start_immediately");
      yield* send(threadId, "queued", "queue_after_active");
      const now = yield* DateTime.now;
      const [first, queued] = (yield* orchestrator.getThreadProjection(threadId)).runs;
      assert.isDefined(first);
      assert.isDefined(queued);
      for (const run of [first!, queued!]) {
        yield* projections.apply({
          id: EventId.make(`event:stop-resumed-queue:hold:${run.id}`),
          type: "run.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload:
            run.id === first!.id
              ? { ...run, status: "completed", completedAt: now }
              : { ...run, queueHeld: true },
        });
      }
      // A later turn runs ahead of the held queue, then recovery cancels it.
      yield* send(threadId, "restart source", "start_immediately");
      const source = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
      yield* projections.apply({
        id: EventId.make("event:stop-resumed-queue:restart-cancelled"),
        type: "run.updated",
        threadId,
        runId: source.id,
        occurredAt: now,
        payload: { ...source, status: "cancelled", startedAt: now, completedAt: now },
      });
      yield* orchestrator.dispatch({
        type: "queue.resume",
        commandId: CommandId.make("resume-older-queue"),
        threadId,
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.id === queued!.id,
        )?.status,
        "starting",
      );
      // Recorded only now: a queue resumed while the continuation is due waits for it.
      const at = DateTime.formatIso(now);
      yield* sql`
        INSERT INTO orchestration_v2_effect_outbox (
          effect_id, command_id, thread_id, effect_type, payload_json, status,
          attempt_count, available_at, created_at, updated_at
        ) VALUES (
          ${`effect:restart-continuation:${source.id}`}, 'command:restart', ${threadId},
          'provider-runtime.continue',
          ${encodeEffectRequest({ type: "provider-runtime.continue", sourceRunId: source.id })},
          'pending', 0, ${at}, ${at}, ${at}
        )
      `;
      yield* orchestrator.dispatch(
        stopType === "thread.stop"
          ? { type: "thread.stop", commandId: CommandId.make("stop-resumed-queue"), threadId }
          : {
              type: "run.interrupt",
              commandId: CommandId.make("stop-resumed-queue"),
              threadId,
              runId: queued!.id,
              holdQueue: true,
            },
      );
      const stopped = yield* orchestrator.getThreadProjection(threadId);
      const interrupted = stopped.runs.find((run) => run.id === queued!.id)!;
      assert.equal(interrupted.status, "interrupted");
      assert.equal(DateTime.toEpochMillis(interrupted.completedAt!), DateTime.toEpochMillis(now));
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("restart-after-stop"),
        threadId,
        messageId: MessageId.make("message:restart-after-stop"),
        text: "Continue.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "agent",
        creationSource: "server",
        restartContinuationOfRunId: source.id,
      });
      // The held run resumed after the cancelled source ran, so it sorts after it.
      assert.deepEqual(yield* threadState(threadId), {
        runs: ["completed", "cancelled", "interrupted"],
        watched: [],
      });
    }).pipe(Effect.provide(layerTest.pipe(Layer.provideMerge(TestClock.layer())))),
);

// Failed covers a removed workspace: the child's next turn fails to start.
it.effect.each(["cancelled", "interrupted", "completed", "failed"] as const)(
  "a %s delegated task dismisses its open async question",
  (ending) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const parentThreadId = ThreadId.make(`thread:stop-question-parent:${ending}`);
      yield* createWatchingThread(parentThreadId, 20);
      yield* send(parentThreadId, "first", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, `question task ${ending}`);
      const childRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
      assert.equal(
        (yield* orchestrator.getThreadProjection(childThreadId)).nodes.find(
          (node) => node.id === childRun.rootNodeId,
        )?.runId,
        childRun.id,
      );
      const now = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:stop-question:request"),
        type: "runtime-request.updated",
        threadId: childThreadId,
        runId: childRun.id,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make("request:stop-question"),
          nodeId: childRun.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: now,
          resolvedAt: null,
        },
      });
      const request = Effect.map(
        orchestrator.getThreadProjection(childThreadId),
        (projection) => projection.runtimeRequests[0],
      );

      // While the task runs, its question stays open.
      yield* orchestrator.recoverDelegatedTask(childThreadId, childRun.id);
      assert.equal((yield* request)?.status, "pending");
      if (ending === "interrupted") {
        // What task_cancel dispatches.
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop-question-child"),
          threadId: childThreadId,
        });
      } else {
        yield* projections.apply({
          id: EventId.make(`event:stop-question:${ending}`),
          type: "run.updated",
          threadId: childThreadId,
          runId: childRun.id,
          occurredAt: now,
          payload: { ...childRun, status: ending, startedAt: now, completedAt: now },
        });
      }
      yield* orchestrator.recoverDelegatedTask(childThreadId, childRun.id);
      assert.equal((yield* request)?.status, "resolved");
      assert.equal((yield* request)?.decision, "cancel");
    }).pipe(Effect.provide(layerTest)),
);

it.effect("startup dismisses a finished task's open question but leaves a chat's own", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const parentThreadId = ThreadId.make("thread:stale-question-parent");
    yield* createWatchingThread(parentThreadId, 21);
    yield* send(parentThreadId, "first", "start_immediately");
    const childThreadId = yield* delegate(parentThreadId, "stale question task");
    const now = yield* DateTime.now;
    const complete = (threadId: ThreadId) =>
      Effect.gen(function* () {
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        yield* projections.apply({
          id: EventId.make(`event:stale-question:complete:${threadId}`),
          type: "run.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: { ...run, status: "completed", startedAt: now, completedAt: now },
        });
        return run;
      });
    const ask = (threadId: ThreadId, run: OrchestrationV2Run) =>
      projections.apply({
        id: EventId.make(`event:stale-question:ask:${threadId}`),
        type: "runtime-request.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make(`request:stale-question:${threadId}`),
          nodeId: run.rootNodeId!,
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: now,
          resolvedAt: null,
        },
      });
    const childRun = yield* complete(childThreadId);
    yield* orchestrator.recoverDelegatedTask(childThreadId, childRun.id);
    assert.equal(
      (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]?.status,
      "completed",
    );
    // Left open by a build that kept a finished task's questions.
    yield* ask(childThreadId, childRun);
    // A chat's own card outlives its turn: the user answers it later.
    const chatThreadId = ThreadId.make("thread:stale-question-chat");
    yield* createWatchingThread(chatThreadId, 22);
    yield* send(chatThreadId, "work", "start_immediately");
    yield* ask(chatThreadId, yield* complete(chatThreadId));

    yield* orchestrator.recoverDelegatedTasks;

    const request = (threadId: ThreadId) =>
      Effect.map(
        orchestrator.getThreadProjection(threadId),
        (projection) => projection.runtimeRequests[0],
      );
    assert.equal((yield* request(childThreadId))?.status, "resolved");
    assert.equal((yield* request(childThreadId))?.decision, "cancel");
    assert.equal((yield* request(chatThreadId))?.status, "pending");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a working task still gets its key card answered; a finished task closes it", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const parentThreadId = ThreadId.make("thread:task-key-card-parent");
    yield* createWatchingThread(parentThreadId, 23);
    yield* send(parentThreadId, "first", "start_immediately");
    const now = yield* DateTime.now;
    const setRun = (threadId: ThreadId, status: "running" | "completed") =>
      Effect.gen(function* () {
        const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
        yield* projections.apply({
          id: EventId.make(`event:task-key-card:${status}:${threadId}`),
          type: "run.updated",
          threadId,
          runId: run.id,
          occurredAt: now,
          payload: {
            ...run,
            status,
            startedAt: now,
            completedAt: status === "completed" ? now : null,
          },
        });
        return run;
      });
    // The card prepare_api_key opens in a subagent chat that has no approval yet.
    const card = (threadId: ThreadId, run: OrchestrationV2Run) => {
      const turnItemId = TurnItemId.make(`${SECRET_REQUEST_TURN_ITEM_ID_PREFIX}${threadId}`);
      const record = (secretStatus: "pending" | "saved", answerNotice?: string) =>
        orchestrator.dispatch({
          type: "secret_request.record",
          commandId: CommandId.make(`key-card:${threadId}:${secretStatus}`),
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId!,
          turnItemId,
          label: "Key access · OpenAI",
          reason: "Use saved keys in commands.",
          apiKey: {
            name: "OPENAI_API_KEY",
            access: {
              chat: { device: "Remote", id: threadId, title: "Key task" },
              keys: [
                {
                  name: "OPENAI_API_KEY",
                  variable: "OPENAI_API_KEY",
                  savedAs: "OPENAI_API_KEY",
                  id: "key-openai",
                  title: "OpenAI",
                  endpoint: "https://api.openai.com",
                  once: false,
                },
              ],
            },
          },
          secretStatus,
          ...(answerNotice === undefined ? {} : { answerNotice }),
        });
      const status = Effect.map(orchestrator.getThreadProjection(threadId), (projection) => {
        const item = projection.turnItems.find((candidate) => candidate.id === turnItemId);
        return item?.type === "secret_request" ? item.secretStatus : undefined;
      });
      return { turnItemId, record, status };
    };

    // Still working: the card stays open, and the owner's answer reaches the task.
    const workingThreadId = yield* delegate(parentThreadId, "key task still working");
    const workingRun = yield* setRun(workingThreadId, "running");
    const open = card(workingThreadId, workingRun);
    yield* open.record("pending");
    yield* orchestrator.recoverDelegatedTask(workingThreadId, workingRun.id);
    assert.equal(yield* open.status, "pending");
    yield* open.record("saved", "Approved OpenAI for this chat.");
    assert.equal(yield* open.status, "saved");
    const [row] = yield* sql<{ payload_json: string }>`
      SELECT payload_json FROM orchestration_v2_effect_outbox
      WHERE effect_id = ${`effect:secret-request-answer:${open.turnItemId}`}
    `;
    const answer = decodeEffectRequest(row!.payload_json);
    assert.equal(answer.type, "secret-request.answered");
    if (answer.type !== "secret-request.answered") return;
    // The effect worker's delivery of that row.
    yield* orchestrator.dispatch(secretRequestAnswerCommand(workingThreadId, answer));
    const delivered = (yield* orchestrator.getThreadProjection(workingThreadId)).messages.find(
      (message) => message.id === `message:secret-request-answer:${open.turnItemId}`,
    );
    assert.equal(delivered?.text, "Approved OpenAI for this chat.");

    // Finished first: the card closes with the task, so it can no longer be answered.
    const finishedThreadId = yield* delegate(parentThreadId, "key task finished");
    const finishedRun = yield* setRun(finishedThreadId, "running");
    const closed = card(finishedThreadId, finishedRun);
    yield* closed.record("pending");
    yield* setRun(finishedThreadId, "completed");
    yield* orchestrator.recoverDelegatedTask(finishedThreadId, finishedRun.id);
    assert.equal(yield* closed.status, "cancelled");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("settling a chat closes its open secret card", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:settle-secret-card");
    yield* createWatchingThread(threadId, 24);
    yield* send(threadId, "work", "start_immediately");
    const now = yield* DateTime.now;
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    yield* projections.apply({
      id: EventId.make("event:settle-secret-card:complete"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "completed", startedAt: now, completedAt: now },
    });
    yield* orchestrator.dispatch({
      type: "secret_request.record",
      commandId: CommandId.make("settle-secret-card:ask"),
      threadId,
      runId: run.id,
      nodeId: run.rootNodeId!,
      turnItemId: TurnItemId.make(`${SECRET_REQUEST_TURN_ITEM_ID_PREFIX}settle`),
      label: "Deploy token",
      reason: "To deploy.",
      secretStatus: "pending",
    });
    const row = Effect.map(projections.getShellSnapshot({ location: "active" }), (shell) =>
      shell.threads.find((thread) => thread.id === threadId),
    );
    assert.equal((yield* row)?.pendingRuntimeRequest?.kind, "user_input");

    // The sweep for quiet chats can have read this one before the card opened. It settles
    // thousands of subagents in a row, so this look takes no read of its own.
    const statements: Array<string> = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (time, exit) => {
          end(time, exit);
          const query = span.attributes.get("db.query.text");
          if (typeof query === "string") statements.push(query.replace(/\s+/g, " "));
        };
        return span;
      },
    });
    const swept = yield* orchestrator
      .dispatch({
        type: "thread.auto-settle",
        commandId: CommandId.make("settle-secret-card:sweep"),
        threadId,
        snapshotAt: DateTime.add(now, { minutes: 1 }),
        settledAt: now,
      })
      .pipe(Effect.withTracer(tracer), Effect.exit);
    assert.equal(swept._tag, "Failure");
    const threadReads = statements.filter((query) =>
      query.includes("SELECT payload_json FROM orchestration_v2_projection_threads"),
    );
    assert.lengthOf(threadReads, 2, statements.join("\n"));

    yield* orchestrator.dispatch({
      type: "thread.settle",
      commandId: CommandId.make("settle-secret-card:settle"),
      threadId,
    });

    assert.equal((yield* row)?.settledOverride, "settled");
    assert.isNull((yield* row)?.pendingRuntimeRequest);
    const card = (yield* orchestrator.getThreadProjection(threadId)).turnItems.find(
      (item) => item.type === "secret_request",
    );
    assert.equal(card?.type === "secret_request" && card.secretStatus, "cancelled");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a delegated task that cannot be stopped fails the walk after its siblings stop", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const parentThreadId = ThreadId.make("thread:stop-partial");
    yield* createWatchingThread(parentThreadId, 6);
    yield* send(parentThreadId, "work", "start_immediately");
    const childThreadId = yield* delegate(parentThreadId, "stoppable task");
    const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
    // A task whose thread is gone, listed before the one that can stop.
    yield* projections.apply({
      id: EventId.make("event:stop-partial:missing-task"),
      type: "subagent.updated",
      threadId: parentThreadId,
      runId: task.runId!,
      nodeId: NodeId.make("node:stop-partial:missing"),
      providerInstanceId: instanceId,
      occurredAt: yield* DateTime.now,
      payload: {
        ...task,
        id: NodeId.make("node:stop-partial:missing"),
        childThreadId: ThreadId.make("thread:stop-partial:missing"),
        startedAt: DateTime.subtract(task.startedAt!, { hours: 1 }),
      },
    });

    const walked = yield* Effect.exit(
      threads.stopDelegatedTasks({
        threadId: parentThreadId,
        commandId: CommandId.make("stop-partial"),
      }),
    );
    assert.isTrue(Exit.isFailure(walked));
    assert.deepEqual((yield* threadState(childThreadId)).runs, ["interrupted"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("the Stop walk skips finished subagents with nothing left running below them", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const ownership = yield* ExecutionResources.ExecutionResources;
    const sql = yield* SqlClient.SqlClient;
    const parentThreadId = ThreadId.make("thread:stop-finished");
    yield* createWatchingThread(parentThreadId, 8);
    yield* send(parentThreadId, "work", "start_immediately");
    const idle = yield* delegate(parentThreadId, "finished idle task");
    const followUp = yield* delegate(parentThreadId, "finished task with a follow-up");
    const watching = yield* delegate(parentThreadId, "finished task with a monitor");
    const now = yield* DateTime.now;
    const parent = yield* orchestrator.getThreadProjection(parentThreadId);
    for (const task of parent.subagents) {
      yield* projections.apply({
        id: EventId.make(`event:stop-finished:task:${task.id}`),
        type: "subagent.updated",
        threadId: parentThreadId,
        runId: task.runId!,
        nodeId: task.id,
        providerInstanceId: instanceId,
        occurredAt: now,
        payload: { ...task, status: "completed", completedAt: now },
      });
      // Only the follow-up child keeps a live run.
      if (task.childThreadId === followUp) continue;
      for (const run of (yield* orchestrator.getThreadProjection(task.childThreadId!)).runs) {
        yield* projections.apply({
          id: EventId.make(`event:stop-finished:run:${run.id}`),
          type: "run.updated",
          threadId: task.childThreadId!,
          runId: run.id,
          occurredAt: now,
          payload: { ...run, status: "completed", completedAt: now },
        });
      }
    }
    yield* ownership.register("monitor", {
      query: () =>
        Effect.succeed([
          {
            id: "monitor:stop-finished",
            owner: { threadId: watching, taskId: "monitor:stop-finished" },
            workspace: { type: "local" as const, cwd: null },
            state: "running" as const,
            cleanupPin: true,
            stop: { type: "monitor" as const, monitorId: "monitor:stop-finished" },
          },
        ]),
      stop: () => Effect.void,
    });

    yield* threads.stopDelegatedTasks({
      threadId: parentThreadId,
      commandId: CommandId.make("stop-finished"),
    });

    const stopped = yield* sql<{ readonly command_id: string }>`
      SELECT command_id FROM orchestration_command_receipts
      WHERE command_id LIKE 'stop-finished:stop:%'
    `;
    assert.sameMembers(
      stopped.map((row) => row.command_id),
      [`stop-finished:stop:${followUp}`, `stop-finished:stop:${watching}`],
    );
    assert.notInclude(
      stopped.map((row) => row.command_id),
      `stop-finished:stop:${idle}`,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("thread.stop on a finished thread refuses a late agent watch", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:stop-finished");
    yield* createWatchingThread(threadId, 9);
    yield* send(threadId, "work", "start_immediately");
    const now = yield* DateTime.now;
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    yield* projections.apply({
      id: EventId.make("event:stop-finished:completed"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "completed", startedAt: now, completedAt: now },
    });

    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-finished"),
      threadId,
    });
    assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(threadId, 10))));
    assert.deepEqual(yield* threadState(threadId), { runs: ["completed"], watched: [] });
  }).pipe(Effect.provide(layerTest)),
);

it.effect("thread.stop marks a turn it cannot interrupt so a late agent watch is refused", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make("thread:stop-lost-session");
    yield* createWatchingThread(threadId, 11);
    yield* send(threadId, "work", "start_immediately");
    const now = yield* DateTime.now;
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    // The turn is running, but its provider session is gone, so the interrupt fails.
    yield* projections.apply({
      id: EventId.make("event:stop-lost-session:running"),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "running", startedAt: now },
    });
    yield* projections.apply({
      id: EventId.make("event:stop-lost-session:turn"),
      type: "provider-turn.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: ProviderTurnId.make("provider-turn:stop-lost-session"),
        providerThreadId: run.providerThreadId!,
        nodeId: run.rootNodeId!,
        runAttemptId: run.activeAttemptId!,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });

    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-lost-session"),
      threadId,
    });
    assert.isTrue(Exit.isFailure(yield* Effect.exit(watch(threadId, 12))));
    assert.deepEqual(yield* threadState(threadId), { runs: ["running"], watched: [] });
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["missing session", "completed", "failed", "cancelled"] as const)(
  "a native child Stop only settles a confirmed %s outcome and preserves its owner and sibling",
  (providerState) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("thread:native-child-stop");
      yield* createWatchingThread(threadId, 20);
      yield* send(threadId, "owner", "start_immediately");
      yield* delegate(threadId, "native-child-fixture");
      const before = yield* orchestrator.getThreadProjection(threadId);
      const run = before.runs[0]!;
      const now = yield* DateTime.now;
      const subagent = {
        ...before.subagents[0]!,
        origin: "provider_native" as const,
        driver: CLAUDE_PROVIDER,
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        nativeTaskRef: {
          driver: CLAUDE_PROVIDER,
          nativeId: "claude-task",
          strength: "strong" as const,
        },
        status: "running" as const,
        startedAt: now,
      };
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:agent"),
        type: "subagent.updated",
        threadId,
        runId: run.id,
        nodeId: subagent.id,
        occurredAt: now,
        payload: subagent,
      });
      const sibling = {
        ...subagent,
        id: NodeId.make("node:native-stop-sibling"),
        childThreadId: null,
      };
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:sibling"),
        type: "subagent.updated",
        threadId,
        runId: run.id,
        nodeId: sibling.id,
        occurredAt: now,
        payload: sibling,
      });
      const item = before.turnItems.find(
        (item) => item.type === "subagent" && item.subagentId === subagent.id,
      )!;
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:item"),
        type: "turn-item.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...item, status: "running", completedAt: null },
      });
      const childRoot = {
        ...before.nodes.find((node) => node.id === run.rootNodeId)!,
        id: NodeId.make("node:native-stop-child-root"),
        threadId: subagent.childThreadId!,
        runId: null,
        parentNodeId: null,
        status: "running" as const,
        countsForRun: false,
        completedAt: null,
      };
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:child-root"),
        type: "node.updated",
        threadId: childRoot.threadId,
        nodeId: childRoot.id,
        occurredAt: now,
        payload: childRoot,
      });
      const childTurnId = ProviderTurnId.make("turn:native-stop-child");
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:child-turn"),
        type: "provider-turn.updated",
        threadId: childRoot.threadId,
        nodeId: childRoot.id,
        occurredAt: now,
        payload: {
          id: childTurnId,
          providerThreadId: ProviderThreadId.make("provider-thread:native-stop-child"),
          nodeId: childRoot.id,
          runAttemptId: null,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
      const providerThread = before.providerThreads.find(
        (thread) => thread.id === run.providerThreadId,
      )!;
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:provider-thread"),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: {
          ...providerThread,
          driver: CLAUDE_PROVIDER,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          providerSessionId: ProviderSessionId.make("session:native-child-stop"),
        },
      });
      const providerTurnId = ProviderTurnId.make("turn:native-child-stop");
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:provider-turn"),
        type: "provider-turn.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: providerTurnId,
          providerThreadId: providerThread.id,
          nodeId: run.rootNodeId!,
          runAttemptId: run.activeAttemptId!,
          nativeTurnRef: null,
          ordinal: 1,
          status: "completed",
          startedAt: now,
          completedAt: now,
        },
      });
      // The owner has finished but its child and queued prompt remain.
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:owner-completed"),
        type: "run.updated",
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: { ...run, status: "completed", startedAt: now, completedAt: now },
      });
      yield* send(threadId, "queued", "queue_after_active");
      const stateBefore = yield* threadState(threadId);
      const eventStore = yield* EventStore.EventStoreV2;
      const afterSequence = yield* eventStore.latestSequence({ threadId });
      const confirmedStatus =
        providerState === "completed" || providerState === "failed" || providerState === "cancelled"
          ? providerState
          : null;
      const confirmedOutcome =
        confirmedStatus === null
          ? undefined
          : { status: confirmedStatus, completedAt: now, result: "Actual provider outcome" };
      const commandId = CommandId.make("stop-native-child");
      yield* orchestrator.dispatch({
        type: "subagent.stop",
        commandId,
        threadId,
        runId: run.id,
        subagentId: subagent.id,
      });
      assert.deepEqual(yield* threadState(threadId), stateBefore);
      const effects = yield* sql<{ payload_json: string }>`
      SELECT payload_json FROM orchestration_v2_effect_outbox WHERE command_id = ${commandId}
    `;
      assert.equal(effects.length, 1);
      assert.deepEqual(JSON.parse(effects[0]!.payload_json), {
        type: "provider-turn.interrupt",
        providerSessionId: "session:native-child-stop",
        providerThreadId: providerThread.id,
        providerTurnId,
        subagent: { id: subagent.id, nativeTaskId: "claude-task" },
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).subagents[0]?.status,
        "running",
      );
      const unrelated = yield* Effect.exit(
        orchestrator.dispatch({
          type: "subagent.stop",
          commandId: CommandId.make("stop-unknown-child"),
          threadId,
          runId: run.id,
          subagentId: NodeId.make("unknown-child"),
        }),
      );
      assert.isTrue(Exit.isFailure(unrelated));
      // The provider outcome predates the delayed projection repair.
      yield* TestClock.adjust("1 second");
      // Only execute Stop's durable effect, with no terminal event ingestion.
      yield* sql`DELETE FROM orchestration_v2_effect_outbox WHERE command_id != ${commandId}`;
      if (providerState === "missing session") {
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        yield* worker.drain();
      } else {
        yield* orchestrator.dispatch({
          type: "thread.background-work.settle",
          commandId: CommandId.make("repair-native-child"),
          threadId,
          providerThreadId: providerThread.id,
          providerTurnId,
          subagent: { id: subagent.id, stoppedAt: now, outcome: confirmedOutcome! },
        });
      }
      const settled = yield* orchestrator.getThreadProjection(threadId);
      const cancelled = settled.subagents.find((task) => task.id === subagent.id)!;
      if (confirmedOutcome === undefined) {
        const events = yield* eventStore.read({ threadId, afterSequence }).pipe(Stream.runCollect);
        assert.isFalse(
          events.some(
            ({ event }) =>
              (event.type === "subagent.updated" ||
                event.type === "node.updated" ||
                event.type === "turn-item.updated") &&
              ["completed", "failed", "cancelled", "interrupted"].includes(event.payload.status),
          ),
        );
        assert.equal(cancelled.status, "running");
        assert.equal(
          (yield* orchestrator.getThreadProjection(childRoot.threadId)).nodes.find(
            (node) => node.id === childRoot.id,
          )?.status,
          "running",
        );
        assert.deepEqual(yield* threadState(threadId), stateBefore);
        return;
      }

      // Cached clients resume from this sequence, so all lifecycle repairs
      // must be stored in the parent stream, not just applied to projections.
      const repaired = yield* eventStore.read({ threadId, afterSequence }).pipe(Stream.runCollect);
      const terminal = repaired.flatMap(({ event }) =>
        (event.type === "subagent.updated" ||
          event.type === "node.updated" ||
          event.type === "turn-item.updated") &&
        event.payload.status === confirmedStatus
          ? [event]
          : [],
      );
      assert.deepEqual(terminal.map((event) => event.type).sort(), [
        "node.updated",
        "subagent.updated",
        "turn-item.updated",
      ]);
      for (const event of terminal) {
        assert.equal(event.nodeId, subagent.id);
        assert.equal(
          DateTime.toEpochMillis(event.payload.completedAt!),
          DateTime.toEpochMillis(confirmedOutcome!.completedAt),
        );
        if (event.type === "subagent.updated" || event.type === "turn-item.updated") {
          assert.isDefined(event.payload.updatedAt);
        }
      }

      assert.equal(cancelled.status, confirmedStatus);
      assert.isNotNull(cancelled.completedAt);
      assert.equal(
        DateTime.toEpochMillis(cancelled.completedAt!),
        DateTime.toEpochMillis(confirmedOutcome!.completedAt),
      );
      assert.equal(cancelled.result, confirmedOutcome!.result);
      assert.equal(
        settled.turnItems.find((candidate) => candidate.id === item.id)?.status,
        confirmedStatus,
      );
      const child = yield* orchestrator.getThreadProjection(childRoot.threadId);
      assert.equal(child.nodes.find((node) => node.id === childRoot.id)?.status, confirmedStatus);
      assert.equal(
        child.providerTurns.find((turn) => turn.id === childTurnId)?.status,
        confirmedStatus,
      );
      assert.isNotNull(child.nodes.find((node) => node.id === childRoot.id)?.completedAt);
      assert.equal(settled.subagents.find((task) => task.id === sibling.id)?.status, "running");
      assert.deepEqual(yield* threadState(threadId), stateBefore);
      // An old Stop follow-up cannot cancel a genuine subsequent resume.
      yield* TestClock.adjust("1 second");
      const resumedAt = yield* DateTime.now;
      yield* projections.apply({
        id: EventId.make("event:native-child-stop:resume"),
        type: "subagent.updated",
        threadId,
        runId: run.id,
        nodeId: subagent.id,
        occurredAt: resumedAt,
        payload: { ...cancelled, status: "running", startedAt: resumedAt, completedAt: null },
      });
      yield* orchestrator.dispatch({
        type: "thread.background-work.settle",
        commandId: CommandId.make("old-stop-after-resume"),
        threadId,
        providerThreadId: providerThread.id,
        providerTurnId,
        subagent: { id: subagent.id, stoppedAt: now, outcome: confirmedOutcome },
      });
      assert.equal(
        (yield* orchestrator.getThreadProjection(threadId)).subagents.find(
          (task) => task.id === subagent.id,
        )?.status,
        "running",
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each([false, true])(
  "Stop preserves or disposes remote subagents without a local interrupt (keepHelpers=%s)",
  (keepHelpers) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const parentThreadId = ThreadId.make("thread:remote-stop");
      yield* createWatchingThread(parentThreadId, 1);
      yield* send(parentThreadId, "active", "start_immediately");
      const localChild = yield* delegate(parentThreadId, "remote child");
      const before = yield* orchestrator.getThreadProjection(parentThreadId);
      const task = before.subagents[0]!;
      yield* projections.apply({
        id: EventId.make("event:remote-stop-task"),
        type: "subagent.updated",
        threadId: parentThreadId,
        occurredAt: yield* DateTime.now,
        payload: {
          ...task,
          remote: { environmentId: EnvironmentId.make("studio-test") },
          childThreadId: ThreadId.make("thread:absent-remote-child"),
        },
      });
      const commandId = CommandId.make("command:remote-stop");
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId,
        threadId: parentThreadId,
        runId: before.runs[0]!.id,
        holdQueue: true,
        keepHelpers,
      });
      yield* threads.stopDelegatedTasks({ threadId: parentThreadId, commandId });
      const after = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.equal(after.subagents[0]?.status, "running");
      assert.equal(
        after.subagents[0]?.completionDelivery?.state,
        keepHelpers ? task.completionDelivery?.state : "disposed",
      );
      assert.deepEqual((yield* threadState(localChild)).runs, ["starting"]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect.each(["pending", "waiting", "running"] as const)(
  "%s local admissions survive a fresh projection reader and release their checkout pin on completion",
  (status) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const ownership = yield* ExecutionResources.ExecutionResources;
      const parentThreadId = ThreadId.make("thread:ownership-recovery");
      yield* createWatchingThread(parentThreadId, 1);
      yield* send(parentThreadId, "work", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "owned child");
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("ownership-cwd"),
        threadId: childThreadId,
        // The child already has a turn. Move it with the same guarded handoff as t3_worktree_handoff.
        expectedWorktreePath: null,
        worktreePath: "/worktrees/owned/nested",
      });
      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      const task = parent.subagents[0]!;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* projections.apply({
        id: EventId.make("event:ownership-admission"),
        type: "subagent.updated",
        threadId: parentThreadId,
        occurredAt: yield* DateTime.now,
        payload: { ...task, status },
      });
      const active = yield* ownership.query({ directory: "/worktrees/owned", pinsOnly: true });
      assert.lengthOf(active, 1);
      assert.equal(active[0]!.owner.threadId, parentThreadId);
      const coldContext = yield* Layer.build(Layer.fresh(ProjectionStore.layer));
      const cold = Context.get(coldContext, ProjectionStore.ProjectionStoreV2);
      assert.deepEqual(yield* cold.getExecutionResources(parentThreadId, true), active);
      yield* cold.apply({
        id: EventId.make("event:ownership-release"),
        type: "subagent.updated",
        threadId: parentThreadId,
        occurredAt: yield* DateTime.now,
        payload: { ...task, status: "completed" },
      });
      assert.deepEqual(
        yield* ownership.query({ directory: "/worktrees/owned", pinsOnly: true }),
        [],
      );
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.live.each(["thread.stop", "thread.archive", "thread.delete"] as const)(
  "%s stops owned durable monitors and local descendants through ownership adapters",
  (type) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "ownership-stop-" });
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const monitors = yield* MonitorService.MonitorService;
        const ownership = yield* ExecutionResources.ExecutionResources;
        const parentThreadId = ThreadId.make(`thread:owned:${type}`);
        yield* createWatchingThread(parentThreadId, 1);
        yield* send(parentThreadId, "work", "start_immediately");
        const childThreadId = yield* delegate(parentThreadId, "owned child");
        yield* delegate(childThreadId, "owned grandchild");
        for (const threadId of [parentThreadId, childThreadId]) {
          yield* monitors.start({
            threadId,
            cwd: home,
            command: "sleep 60",
            description: "Owned job",
            requestNamespace: "test",
            durable: true,
          });
        }
        assert.lengthOf(yield* ownership.query({ directory: home, pinsOnly: true }), 2);
        const commandId = CommandId.make(`owned:${type}`);
        const [job] = yield* monitors.list(parentThreadId);
        if (type === "thread.archive") {
          // An older app, and one whose menu was drawn before this job began.
          for (const stopsMonitors of [undefined, ["monitor:earlier"]]) {
            const refused = yield* orchestrator
              .dispatch({
                type,
                commandId: CommandId.make(`owned:refused:${stopsMonitors?.length ?? 0}`),
                threadId: parentThreadId,
                ...(stopsMonitors === undefined ? {} : { stopsMonitors }),
              })
              .pipe(Effect.flip);
            assert.equal(
              refused.message,
              "This chat still runs 1 background job. Stop it first, or archive from the desktop app.",
            );
          }
          assert.lengthOf(yield* monitors.list(parentThreadId), 1);
        }
        yield* orchestrator.dispatch({
          type,
          commandId,
          threadId: parentThreadId,
          ...(type === "thread.archive" ? { stopsMonitors: [job!.monitorId] } : {}),
        });
        // This fixture deliberately has no effect worker. Execute the durable
        // cascade's service method, just as delegated-tasks.stop does on replay.
        yield* threads.stopDelegatedTasks({ threadId: parentThreadId, commandId });
        assert.deepEqual(yield* monitors.list(parentThreadId), []);
        assert.deepEqual(yield* monitors.list(childThreadId), []);
        assert.deepEqual((yield* threadState(childThreadId)).runs, ["interrupted"]);
        assert.deepEqual(yield* ownership.query({ directory: home, pinsOnly: true }), []);
      }).pipe(
        Effect.provide(
          layerTest.pipe(
            Layer.provideMerge(
              MonitorService.layer.pipe(
                Layer.provideMerge(ServerConfig.layerTest(process.cwd(), home)),
                Layer.provide(NodeServices.layer),
              ),
            ),
          ),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("Stop reaches the provider while a steer on the same turn is still running", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("thread-stop-behind-steer");
    const driver = adapter.driver;
    const steerStarted = yield* Deferred.make<void>();
    const interrupted = yield* Deferred.make<void>();
    const blockingSteerAdapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
      ...adapter,
      openSession: (input) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          return {
            instanceId,
            driver,
            providerSessionId: input.providerSessionId,
            providerSession: {
              id: input.providerSessionId,
              driver,
              providerInstanceId: instanceId,
              status: "ready",
              cwd,
              model: modelSelection.model,
              capabilities: CodexProviderCapabilitiesV2,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            events: Stream.fromQueue(events),
            ensureThread: ({ threadId }) =>
              Effect.succeed({
                id: ProviderThreadId.make(`provider-thread:${input.providerSessionId}:${threadId}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: input.providerSessionId,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
              }),
            resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
            startTurn: (turn) =>
              Queue.offer(events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                  providerThreadId: turn.providerThread.id,
                  nodeId: turn.rootNodeId,
                  runAttemptId: turn.attemptId,
                  nativeTurnRef: {
                    driver,
                    nativeId: `native:${turn.attemptId}`,
                    strength: "strong",
                  },
                  ordinal: turn.providerTurnOrdinal,
                  status: "running",
                  startedAt: now,
                  completedAt: null,
                },
              }).pipe(Effect.asVoid),
            // Cursor holds run.steer for minutes while the agent waits on its subagents.
            steerTurn: () =>
              Deferred.succeed(steerStarted, undefined).pipe(Effect.andThen(Effect.never)),
            interruptTurn: ({ providerThread, providerTurnId }) =>
              Queue.offer(events, {
                type: "turn.terminal",
                driver,
                providerThreadId: providerThread.id,
                providerTurnId,
                runOrdinal: 1,
                status: "interrupted",
                threadDisposition: "reusable",
                failure: null,
              }).pipe(Effect.andThen(Deferred.succeed(interrupted, undefined)), Effect.asVoid),
            respondToRuntimeRequest: () => Effect.die("unused"),
            readThreadSnapshot: () => Effect.die("unused"),
            rollbackThread: () => Effect.die("unused"),
            forkThread: () => Effect.die("unused"),
          };
        }),
    };
    const layerLive = withAdapter(blockingSteerAdapter);

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:stop-behind-steer");
      const runningTurn = yield* orchestrator.streamDomainEvents.pipe(
        Stream.filter(
          (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
        ),
        Stream.take(1),
        Stream.runDrain,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:stop-behind-steer"),
        threadId,
        projectId: ProjectId.make("project:thread-stop"),
        title: "Stop behind steer",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      yield* send(threadId, "work", "start_immediately");
      yield* worker.drain();
      yield* Fiber.join(runningTurn);
      const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;

      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("steer:stop-behind-steer"),
        threadId,
        messageId: MessageId.make("message:stop-behind-steer:steer"),
        text: "Also do this.",
        attachments: [],
        dispatchMode: { type: "steer_active", targetRunId: run.id },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain().pipe(Effect.forkScoped);
      yield* Deferred.await(steerStarted);

      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop-behind-steer"),
        threadId,
      });
      // Another worker must be able to deliver Stop while the steer is blocked.
      assert.isTrue(yield* worker.runOnce);
      assert.isTrue(yield* Deferred.isDone(interrupted));
    }).pipe(Effect.provide(layerLive));
  }),
);

it.effect(
  "Stop resets a provider thread marked active between planning and EventSink.commitCommand",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:stop-active-race");

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create:stop-active-race"),
        threadId,
        projectId: ProjectId.make("project:thread-stop"),
        title: "Stop active race",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
        createdBy: "user",
        creationSource: "web",
      });
      yield* send(threadId, "work", "start_immediately");
      const before = yield* orchestrator.getThreadProjection(threadId);
      const run = before.runs[0]!;
      const providerThread = before.providerThreads[0]!;
      assert.equal(providerThread.status, "not_loaded");

      // Simulate ProviderTurnStartService committing status = "active" after Stop read the thread
      // and before Stop's EventSink.commitCommand transaction begins.
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("stop-active-race:start-active"),
            type: "provider-thread.updated",
            threadId,
            runId: run.id,
            driver: providerThread.driver,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: {
              ...providerThread,
              status: "active",
              lastRunOrdinal: run.ordinal,
              updatedAt: now,
            },
          },
          {
            id: EventId.make("stop-active-race:start-running"),
            type: "run.updated",
            threadId,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...run, status: "running", startedAt: now },
          },
        ],
      });

      // Commit the Stop command that planned before providerThread became active (so it did not
      // include a provider-thread.updated event, only stoppedAttemptId).
      yield* eventSink.commitCommand({
        commandId: CommandId.make("stop-active-race:stop"),
        threadId,
        commandType: "run.interrupt",
        acceptedAt: now,
        events: [
          {
            id: EventId.make("stop-active-race:run-interrupted"),
            type: "run.updated",
            threadId,
            runId: run.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...run, status: "interrupted", completedAt: now },
          },
        ],
        effects: [],
        cancelUnsettledEffects: {
          effectTypes: ["provider-turn.start", "provider-turn.restart"],
          reason: "Interrupted before provider start.",
          stoppedAttemptId: run.activeAttemptId!,
        },
      });

      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.equal(
        after.providerThreads.find((pt) => pt.id === providerThread.id)?.status,
        "idle",
        "Stop must reset providerThread back to idle even when start activated it after Stop read",
      );
    }).pipe(Effect.provide(layerTest)),
);
