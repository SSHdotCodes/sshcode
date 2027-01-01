import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ContextTransferId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Statement from "effect/sql/Statement";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  shellDecorationChangesAfter,
  shellDecorationCursor,
} from "../sessionBoxes/boxNamerCache.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { ServerActivation } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import { hideReplayedHistory } from "./ReplayedHistory.ts";
import { restartContinuationRun } from "./RestartContinuation.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const layerTest = Layer.mergeAll(ProjectionStore.layer, EffectOutbox.layer).pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const layerRecoveryTest = ProviderRuntimeRecovery.layer.pipe(
  Layer.provideMerge(
    EventSink.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          EventStore.layer,
          ProjectionStore.layer,
          EffectOutbox.layer,
          IdAllocator.layer,
        ).pipe(Layer.provideMerge(SqlitePersistence.layerMemory)),
      ),
    ),
  ),
  Layer.provide(ServerSettings.layerTest()),
);
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
const driver = ProviderDriverKind.make("codex");

const createThread = Effect.fn(function* (
  name: string,
  overrides: Partial<OrchestrationV2AppThread> = {},
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threadId = ThreadId.make(`thread:recovery:${name}`);
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: ProjectId.make("project:recovery"),
    title: name,
    providerInstanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
    ...overrides,
  };
  yield* projections.apply({
    id: EventId.make(`event:${threadId}:created`),
    type: "thread.created",
    threadId,
    occurredAt: now,
    payload: thread,
  });
  return threadId;
});

const createRun = Effect.fn(function* (
  threadId: ThreadId,
  status: OrchestrationV2Run["status"],
  overrides: Partial<OrchestrationV2Run> = {},
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const ordinal = overrides.ordinal ?? 1;
  const runId = RunId.make(`run:${threadId}:${ordinal}`);
  yield* projections.apply({
    id: EventId.make(`event:${runId}:created`),
    type: "run.created",
    threadId,
    runId,
    occurredAt: now,
    payload: {
      id: runId,
      threadId,
      ordinal,
      providerInstanceId,
      modelSelection,
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${runId}`),
      rootNodeId: null,
      activeAttemptId: null,
      status,
      requestedAt: now,
      startedAt: now,
      completedAt: status === "completed" ? now : null,
      checkpointId: null,
      contextHandoffId: null,
      ...overrides,
    },
  });
  return runId;
});

it.effect("a damaged subagent item does not hide the other chats that need a card refresh", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const parent = yield* createThread("parent");
    const working = yield* createThread("working", {
      lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
    });
    yield* createRun(working, "running");
    const damaged = yield* createThread("damaged");
    yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
      VALUES ('item:damaged', ${damaged}, 1, 'subagent', 'running', '0', '{"child')
    `;
    assert.deepEqual(yield* projections.getRecoveryThreadIds("subagent-activity"), [working]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("restores other chats' working folders when one saved path is unreadable", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const good = yield* createThread("healthy", { worktreePath: "/work/tree" });
    const bad = yield* createThread("unreadable");
    yield* sql`UPDATE orchestration_v2_projection_threads
      SET payload_json = json_set(payload_json, '$.worktreePath', 42)
      WHERE thread_id = ${bad}`;
    assert.deepEqual(yield* projections.getThreadWorkspaces(), [
      { id: good, projectId: ProjectId.make("project:recovery"), worktreePath: "/work/tree" },
    ]);
  }).pipe(Effect.provide(Layer.fresh(layerTest))),
);

it.effect.each(["succeed", "fail", "cancel"] as const)(
  "shows a cut subagent starting until its continuation settles (%s)",
  (outcome) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const parent = yield* createThread("lead");
      const threadId = yield* createThread("returning", {
        createdBy: "agent",
        lineage: { rootThreadId: parent, parentThreadId: parent, relationshipToParent: "subagent" },
      });
      const run = yield* createRun(threadId, "cancelled", { completedAt: yield* DateTime.now });
      const effectId = `effect:restart-continuation:${run}`;
      yield* outbox.enqueue([
        {
          id: effectId,
          threadId,
          commandId: CommandId.make("restart"),
          request: { type: "provider-runtime.continue", sourceRunId: run },
        },
      ]);
      const list = store.getShellSnapshot({ location: "active", omitIdleSubagents: "all" });
      const pending = (yield* list).threads.find((thread) => thread.id === threadId);
      assert.equal(pending?.activityRunStatus, "starting");
      assert.equal(pending?.activeRunId, null);
      assert.equal(pending?.status, "cancelled");

      const workerId = "worker";
      yield* outbox.claimNext({ workerId, leaseDurationMs: 30_000 });
      assert.equal((yield* store.getThreadShell(threadId))?.activityRunStatus, "starting");
      const cursor = shellDecorationCursor();
      if (outcome === "cancel") {
        const ids = yield* outbox.cancelUnsettled({
          threadId,
          effectTypes: ["provider-runtime.continue"],
          reason: "Stopped",
        });
        yield* outbox.signalCancellations(ids, threadId);
      } else if (outcome === "fail") {
        yield* outbox.fail({ effectId, workerId, error: "No session" });
      } else {
        yield* outbox.succeed({ effectId, workerId });
      }
      // The worker can decline the restart without producing a new run event.
      assert.include(shellDecorationChangesAfter(cursor)?.threadIds ?? [], threadId);
      assert.isNull((yield* store.getThreadShell(threadId))?.activityRunStatus);
      assert.isFalse((yield* list).threads.some((thread) => thread.id === threadId));
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
);

it.effect.each(["startup", "shutdown"] as const)(
  "%s cancels queued buffers and leaves durable messages eligible after a completed run",
  (trigger) =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      const now = yield* DateTime.now;
      const bufferedThreads = [] as ThreadId[];
      const userThreads = [] as ThreadId[];
      const agentThreads = [] as ThreadId[];
      for (const kind of ["buffered", "user", "notification", "delegated", "agent"] as const) {
        const threadId = yield* createThread(`wake:${trigger}:${kind}`);
        const buffered = kind === "buffered";
        (buffered ? bufferedThreads : kind === "user" ? userThreads : agentThreads).push(threadId);
        const messageId = MessageId.make(`message:${threadId}`);
        const runId = yield* createRun(threadId, "queued", {
          userMessageId: messageId,
          startedAt: null,
          queuePosition: 1,
        });
        yield* createRun(threadId, "completed", { ordinal: 2 });
        yield* projections.apply({
          id: EventId.make(`message:${threadId}`),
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
            text: "Queued work",
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
            createdBy: kind === "user" ? "user" : "agent",
            creationSource: buffered ? "provider" : kind === "agent" ? "mcp" : "server",
            ...(kind === "agent" ? { senderThreadId: ThreadId.make("thread:wake:parent") } : {}),
            ...(kind === "user" || kind === "delegated" || kind === "agent"
              ? {}
              : {
                  notification: {
                    source: { kind: "background_task" as const },
                    outcome: "updated" as const,
                    summary: "Background activity updated",
                  },
                }),
            ...(kind === "delegated"
              ? { delegatedCompletion: { parentRunId: runId, generation: 1, taskIds: [] } }
              : {}),
          },
        });
      }
      assert.deepEqual(
        new Set(yield* projections.getRecoveryThreadIds("runtime")),
        new Set([...bufferedThreads, ...userThreads, ...agentThreads]),
      );
      const summary = yield* recovery.reconcile(trigger);
      assert.equal(summary.terminalizedRuns, 1);
      for (const threadId of bufferedThreads) {
        const projection = yield* projections.getThreadProjection(threadId);
        assert.equal(projection.runs[0]?.status, "cancelled");
        assert.isNotNull(projection.runs[0]?.completedAt);
        assert.isNull(projection.runs[0]?.queuePosition);
        assert.equal(projection.runs[1]?.status, "completed");
      }
      // The previous run already completed. There is no interrupted source to wait for.
      for (const threadId of [...userThreads, ...agentThreads]) {
        const projection = yield* projections.getThreadProjection(threadId);
        assert.equal(projection.runs[0]?.status, "queued");
        assert.notEqual(projection.runs[0]?.queueHeld, true);
      }
      // Only their still-queued runs remain, for startup's resumeQueuedRuns to start.
      assert.deepEqual(
        new Set(yield* projections.getRecoveryThreadIds("runtime")),
        new Set([...userThreads, ...agentThreads]),
      );
    }).pipe(Effect.provide(layerRecoveryTest)),
);

it.effect("hides a second copy of old steps and leaves every other failed turn", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.UTC(2026, 11, 31, 23));
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const now = yield* DateTime.now;
    const addSteps = Effect.fn(function* (
      threadId: ThreadId,
      runId: RunId,
      ordinal: number,
      calls: ReadonlyArray<string>,
      agent: ProviderDriverKind,
      change?: "input" | "output" | "anonymous",
    ) {
      for (const [index, call] of calls.entries()) {
        const id = TurnItemId.make(`item:${runId}:${call}`);
        yield* projections.apply({
          id: EventId.make(`event:${id}`),
          type: "turn-item.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id,
            threadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef:
              index === 0 && change === "anonymous"
                ? null
                : { driver: agent, nativeId: call, strength: "strong" },
            parentItemId: null,
            ordinal: ordinal * 1_000_000 + index + 1,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "command_execution",
            input: index === 0 && change === "input" ? "different command" : call,
            output: index === 0 && change === "output" ? "new result" : "",
            exitCode: 0,
          },
        });
      }
    });
    const calls = Array.from({ length: 120 }, (_, index) => `call-${index}`);
    const chat = Effect.fn(function* (
      name: string,
      copy: ReadonlyArray<string>,
      creationSource: "provider" | "web",
      options: {
        driver?: ProviderDriverKind;
        change?: "input" | "output" | "anonymous";
        noRestart?: boolean;
        later?: boolean;
      } = {},
    ) {
      const agent = options.driver ?? ProviderDriverKind.make("antigravity");
      const threadId = yield* createThread(`copied:${name}`);
      const original = yield* createRun(threadId, "completed", {
        restartContinuationOfRunId: options.noRestart ? undefined : RunId.make("cut"),
      });
      yield* addSteps(threadId, original, 1, calls, agent);
      const messageId = MessageId.make(`message:${threadId}:2`);
      const copied = yield* createRun(threadId, "failed", {
        ordinal: 2,
        userMessageId: messageId,
        completedAt: now,
        ...(options.later ? { requestedAt: DateTime.add(now, { days: 90 }) } : {}),
      });
      yield* projections.apply({
        id: EventId.make(`event:${messageId}`),
        type: "message.updated",
        threadId,
        runId: copied,
        occurredAt: now,
        payload: {
          id: messageId,
          threadId,
          runId: copied,
          nodeId: null,
          role: "user",
          text: "Background activity updated",
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
          createdBy: creationSource === "provider" ? "agent" : "user",
          creationSource,
        },
      });
      yield* addSteps(threadId, copied, 2, copy, agent, options.change);
      yield* createRun(threadId, "completed", { ordinal: 3 });
      return threadId;
    });
    const copied = yield* chat("all", calls, "provider");
    const answer = yield* chat("answer", calls, "provider");
    const extra = yield* chat("extra-work", calls, "provider");
    const extraRun = RunId.make(`run:${extra}:2`);
    yield* projections.apply({
      id: EventId.make("event:extra"),
      type: "turn-item.updated",
      threadId: extra,
      runId: extraRun,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("extra-work"),
        threadId: extra,
        runId: extraRun,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2_000_121,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "file_search",
        pattern: "fresh",
      },
    });
    const addReply = Effect.fn(function* (threadId: ThreadId, ordinal: number, text: string) {
      const runId = RunId.make(`run:${threadId}:${ordinal}`);
      const id = MessageId.make(`reply:${runId}`);
      yield* projections.apply({
        id: EventId.make(`event:${id}`),
        type: "message.updated",
        threadId,
        runId,
        occurredAt: now,
        payload: {
          id,
          threadId,
          runId,
          nodeId: null,
          role: "assistant",
          text,
          attachments: [],
          streaming: false,
          createdAt: now,
          updatedAt: now,
          createdBy: "agent",
          creationSource: "provider",
        },
      });
    });
    // An agent can tell an old reply and an old result a little differently.
    yield* addReply(copied, 1, "All tests pass.\n\nDone.");
    yield* addReply(copied, 2, "All tests pass. Done.");
    const retold = yield* chat("changed-output", calls, "provider", { change: "output" });
    yield* addReply(answer, 1, "All tests pass.");
    yield* addReply(answer, 2, "Here is a new result");
    const kept = [
      extra,
      answer,
      yield* chat("changed-input", calls, "provider", { change: "input" }),
      yield* chat("unidentified", calls, "provider", { change: "anonymous" }),
      yield* chat("no-restart", calls, "provider", { noRestart: true }),
      yield* chat("later", calls, "provider", { later: true }),
      yield* chat("other-provider", calls, "provider", { driver }),
      yield* chat("new-step", [...calls, "call-new"], "provider"),
      yield* chat("short", calls.slice(0, 20), "provider"),
      yield* chat("own-message", calls, "web"),
    ];
    const statuses = (threadId: ThreadId) =>
      projections
        .getThreadProjection(threadId)
        .pipe(Effect.map(({ runs }) => runs.map((run) => run.status)));

    yield* TestClock.adjust("1 day");
    // A second startup finishes while the first one waits for its write transaction.
    const sink = yield* EventSink.EventSinkV2;
    yield* hideReplayedHistory().pipe(
      Effect.provideService(EventSink.EventSinkV2, {
        ...sink,
        write: (input) => recovery.hideReplayedHistory.pipe(Effect.andThen(sink.write(input))),
      }),
    );
    const { runs, visibleTurnItems } = yield* projections.getThreadProjection(copied);
    assert.deepEqual(
      runs.map((run) => run.status),
      ["completed", "rolled_back", "completed"],
    );
    assert.deepEqual(
      new Set(visibleTurnItems.map((row) => row.item.runId)),
      new Set([runs[0]!.id]),
    );
    assert.lengthOf(visibleTurnItems, calls.length);
    assert.deepEqual(yield* statuses(retold), ["completed", "rolled_back", "completed"]);
    for (const threadId of kept)
      assert.deepEqual(yield* statuses(threadId), ["completed", "failed", "completed"], threadId);

    const fork = yield* createThread("fork-after-copy", {
      lineage: { parentThreadId: copied, relationshipToParent: "fork", rootThreadId: copied },
      forkedFrom: { type: "run", threadId: copied, runId: runs[2]!.id },
    });
    const inherited = yield* projections.getThreadProjection(fork);
    const page = yield* projections.getThreadSnapshotWindow(fork, { rowLimit: 500 });
    for (const history of [inherited, page.projection]) {
      assert.equal(
        history.visibleTurnItems.filter(({ item }) => item.runId === runs[1]!.id).length,
        0,
      );
      assert.equal(
        history.visibleTurnItems.filter(({ item }) => item.runId === runs[0]!.id).length,
        calls.length,
      );
    }
    assert.deepEqual((yield* projections.getThreadShell(copied))?.updatedAt, now);

    // The next start finds nothing more to do.
    yield* recovery.hideReplayedHistory;
    assert.deepEqual(yield* statuses(copied), ["completed", "rolled_back", "completed"]);
    const store = yield* EventStore.EventStoreV2;
    const writes = yield* store
      .read({ threadId: copied, eventType: "run.updated" })
      .pipe(Stream.runCollect);
    assert.lengthOf(writes, 1);
  }).pipe(Effect.provide(Layer.fresh(layerRecoveryTest))),
);

it.effect.each(["startup", "shutdown"] as const)(
  "cleans up a detached session without moving the settled thread on %s",
  (trigger) =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      const now = yield* DateTime.now;
      const threadId = yield* createThread("detached-session", {
        settledOverride: "settled",
        settledAt: now,
      });
      const providerThreadId = ProviderThreadId.make("provider-thread:detached");
      yield* createRun(threadId, "completed", { providerThreadId });
      const providerSessionId = ProviderSessionId.make("session:recovery:detached");
      yield* projections.apply({
        id: EventId.make("event:recovery:detached-session:attached"),
        type: "provider-session.attached",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: providerSessionId,
          driver,
          providerInstanceId,
          status: "ready",
          cwd: "/workspace",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:recovery:detached-thread"),
        type: "provider-thread.updated",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: providerThreadId,
          driver,
          providerInstanceId,
          providerSessionId,
          appThreadId: threadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "active",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      });
      // The server died before the release that should follow the detach.
      yield* projections.apply({
        id: EventId.make("event:recovery:detached-session:detached"),
        type: "provider-session.detached",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: { providerSessionId, detachedAt: now, reason: "Thread settled." },
      });
      assert.deepEqual(yield* projections.getRecoveryThreadIds("runtime"), [threadId]);

      yield* TestClock.adjust("60 days");
      const summary = yield* recovery.reconcile(trigger);
      const state = yield* projections.getThreadProjection(threadId);
      assert.deepEqual(state.providerThreads[0]?.updatedAt, DateTime.add(now, { days: 60 }));
      assert.deepEqual(state.thread.updatedAt, now);
      assert.deepEqual(state.updatedAt, now);
      assert.deepEqual((yield* projections.getThreadShell(threadId))?.updatedAt, now);
      const eventStore = yield* EventStore.EventStoreV2;
      const events = yield* eventStore.read({ threadId }).pipe(Stream.runCollect);
      assert.deepEqual(
        events.map(({ event }) => [event.type, event.cleanup]),
        [
          ["provider-thread.updated", true],
          ["provider-session.updated", true],
        ],
      );

      assert.equal(summary.stoppedSessions, 1);
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly status: string }>`
      SELECT status FROM orchestration_v2_projection_provider_sessions
      WHERE provider_session_id = ${providerSessionId}
    `;
      assert.deepEqual(rows, [{ status: "stopped" }]);
      assert.deepEqual(yield* projections.getRecoveryThreadIds("runtime"), []);
    }).pipe(Effect.provide(layerRecoveryTest)),
);

it.effect("recovers only runs carrying results or consuming a current delivery in this chat", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* createThread("result-recovery");
    const taskId = NodeId.make("task:result-recovery");
    const messageId = MessageId.make("message:current-delivery");
    yield* createRun(threadId, "completed", {
      delegatedCompletion: {
        disposition: "open",
        nextGeneration: 3,
        delivery: { generation: 2, messageId, taskIds: [taskId] },
      },
    });
    const previous = MessageId.make("message:previous-delivery");
    yield* createRun(threadId, "completed", { ordinal: 2, userMessageId: previous });
    yield* createRun(yield* createThread("other-lead"), "completed", {
      delegatedCompletion: {
        disposition: "open",
        nextGeneration: 2,
        delivery: { generation: 1, messageId: previous, taskIds: [] },
      },
    });
    const delivery = yield* createRun(threadId, "cancelled", {
      ordinal: 3,
      userMessageId: messageId,
    });
    const carrier = yield* createRun(threadId, "completed", {
      ordinal: 4,
      carriedTaskIds: [taskId],
    });
    const selected = (recoveryRuns: "carriers" | "consumers") =>
      projections
        .getThreadRecords(threadId, ["runs"], { recoveryRuns })
        .pipe(Effect.map(({ runs }) => runs.map((run) => run.id)));
    assert.deepEqual(yield* selected("carriers"), [carrier]);
    assert.deepEqual(yield* selected("consumers"), [delivery]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("selects unfinished recovery work without reading settled thread histories", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    for (let index = 0; index < 600; index += 1) {
      yield* createRun(yield* createThread(`settled-${index}`), "completed");
    }
    const queued = yield* createThread("queued");
    const archived = yield* createThread("archived", { archivedAt: now });
    const deleted = yield* createThread("deleted", { deletedAt: now });
    const blocked = yield* createThread("blocked");
    yield* createRun(queued, "completed");
    for (const threadId of [queued, archived, deleted, blocked]) {
      yield* createRun(threadId, "queued", threadId === queued ? { ordinal: 2 } : {});
    }
    yield* createRun(blocked, "waiting", { ordinal: 2 });
    const background = yield* createThread("background");
    yield* createRun(background, "completed");
    yield* projections.apply({
      id: EventId.make("event:recovery:background"),
      type: "turn-item.updated",
      threadId: background,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("item:recovery:background"),
        threadId: background,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        type: "dynamic_tool",
        status: "waiting",
        title: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
        toolName: "background",
        input: null,
        output: null,
      },
    });
    const outboxOnly = yield* createThread("outbox-only");
    yield* outbox.enqueue([
      {
        id: "effect:recovery:outbox-only",
        commandId: CommandId.make("command:recovery:outbox-only"),
        threadId: outboxOnly,
        request: { type: "provider-turn.start", runId: RunId.make("run:outbox-only") },
      },
    ]);
    const requestOnly = yield* createThread("request-only");
    yield* projections.apply({
      id: EventId.make("event:recovery:request-only"),
      type: "runtime-request.updated",
      threadId: requestOnly,
      occurredAt: now,
      payload: {
        id: RuntimeRequestId.make("request:recovery:pending"),
        nodeId: NodeId.make("node:recovery:request"),
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "not_resumable", reason: "Process stopped" },
        createdAt: now,
        resolvedAt: null,
      },
    });
    const delivery = yield* createThread("delivery", { archivedAt: now });
    yield* createRun(delivery, "completed", {
      delegatedCompletion: {
        disposition: "open",
        nextGeneration: 2,
        delivery: { generation: 1, messageId: MessageId.make("message:delivery"), taskIds: [] },
      },
    });

    // This historical payload cannot be decoded. Candidate discovery must not
    // materialize it while deciding which threads have work to reconcile.
    yield* sql`
      UPDATE orchestration_v2_projection_runs SET payload_json = '{broken'
      WHERE thread_id = ${ThreadId.make("thread:recovery:settled-599")}
    `;
    yield* sql`
      UPDATE orchestration_v2_projection_runs SET payload_json = '{broken'
      WHERE thread_id = ${queued} AND ordinal = 1
    `;
    const deferred = yield* createThread("steer-when-live");
    yield* createRun(deferred, "queued", {
      steerWhenLiveRunId: RunId.make("run:target"),
      queueHeld: true,
    });
    assert.deepEqual(yield* projections.getRecoveryThreadIds("steer-when-live"), [deferred]);
    // Only its own turn or the user releases that one, so a start does not open the chat.
    assert.deepEqual(yield* projections.getRecoveryThreadIds("queued-runs"), [queued]);
    assert.deepEqual(
      new Set(yield* projections.getRecoveryThreadIds("runtime")),
      new Set([queued, archived, blocked, background, outboxOnly, requestOnly]),
    );
    assert.deepEqual(yield* projections.getRecoveryThreadIds("delegated-completions"), [delivery]);
    assert.deepEqual(yield* projections.getRecoveryThreadIds("subagent-results"), []);
    const recoveryState = yield* projections.getRuntimeRecoveryProjection(queued);
    assert.deepEqual(
      recoveryState.runs.map((run) => run.id),
      [RunId.make(`run:${queued}:2`)],
    );
    assert.deepEqual(yield* projections.getUnreadableThreadIds(), [
      queued,
      ThreadId.make("thread:recovery:settled-599"),
    ]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { name: "SQLite", layer: layerTest },
  { name: "memory", layer: ProjectionStore.layerMemory },
])("restarts the wait for an old question the user kept open recently ($name)", ({ layer }) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const createdAt = DateTime.subtract(now, { hours: 2 });
    const threadId = yield* createThread("kept-open");
    const nodeId = NodeId.make("node:kept-open");
    const requestId = RuntimeRequestId.make("request:kept-open");
    yield* projections.apply({
      id: EventId.make("event:asked"),
      type: "runtime-request.updated",
      threadId,
      occurredAt: createdAt,
      payload: {
        id: requestId,
        nodeId,
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "pending",
        responseCapability: { type: "message" },
        createdAt,
        resolvedAt: null,
      },
    });
    const since = DateTime.subtract(now, { minutes: 70 });
    assert.deepEqual(yield* projections.getOpenQuestionThreadIds(since), []);
    yield* projections.apply({
      id: EventId.make("event:kept-open"),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("item:kept-open"),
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
        startedAt: createdAt,
        completedAt: null,
        updatedAt: now,
        type: "user_input_request",
        requestId,
        responseMode: "message",
        questions: [],
      },
    });
    assert.deepEqual(yield* projections.getOpenQuestionThreadIds(since), [threadId]);
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  { name: "SQLite", layer: layerTest },
  { name: "memory", layer: ProjectionStore.layerMemory },
])(
  "excludeSubagents with includePendingSubagents loads only subagents waiting on a request ($name)",
  ({ layer }) =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const leadId = yield* createThread("lead");
      const idleSubId = yield* createThread("idle-sub", {
        lineage: { parentThreadId: leadId, relationshipToParent: "subagent", rootThreadId: leadId },
        lastVisitedAt: now,
      });
      const askingSubId = yield* createThread("asking-sub", {
        lineage: { parentThreadId: leadId, relationshipToParent: "subagent", rootThreadId: leadId },
      });
      yield* projections.apply({
        id: EventId.make("event:sub-asking"),
        type: "runtime-request.updated",
        threadId: askingSubId,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make("request:sub-asking"),
          nodeId: NodeId.make("node:sub-asking"),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "command",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: now,
          resolvedAt: null,
        },
      });
      const snapshot = yield* projections.getShellSnapshot({
        location: "active",
        excludeSubagents: true,
        includePendingSubagents: true,
        skipItemCounts: true,
        skipSessionBoxReads: true,
      });
      assert.sameMembers(
        snapshot.threads.map((thread) => thread.id),
        [leadId, askingSubId],
      );
      assert.notInclude(
        snapshot.threads.map((thread) => thread.id),
        idleSubId,
      );
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "getTurnStartContext includes an older cancelled run referenced by carriesRequestOfRunId",
  () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = yield* createThread("carries-source");
      const carriedId = yield* createRun(threadId, "cancelled", { ordinal: 1 });
      yield* createRun(threadId, "cancelled", { ordinal: 2 });
      const nextId = yield* createRun(threadId, "starting", {
        ordinal: 3,
        carriesRequestOfRunId: carriedId,
      });
      const context = yield* projections.getTurnStartContext(threadId, nextId);
      assert.include(
        context.runs.map((run) => run.id),
        carriedId,
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a start leaves messages held for the user and old question cards alone", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const session = ProviderSessionId.make("session:recovery:holds");
    const source = RunId.make("run:recovery:cut");
    const holds: ReadonlyArray<
      readonly [string, OrchestrationV2Run["queueHoldReason"], releasedByStart: boolean]
    > = [
      ["held-long-ago", undefined, false],
      ["held-by-hand", { kind: "manual" }, false],
      ["held-by-failure", { kind: "failure", sourceRunId: source }, false],
      [
        "held-by-restart",
        { kind: "restart", sourceRunId: source, worktreePath: null, requiresWorktree: false },
        true,
      ],
      ["held-by-background", { kind: "background_work", providerSessionId: session }, true],
    ];
    const released: Array<ThreadId> = [];
    for (const [name, queueHoldReason, releasedByStart] of holds) {
      const threadId = yield* createThread(name);
      yield* createRun(threadId, "queued", {
        startedAt: null,
        queueHeld: true,
        ...(queueHoldReason === undefined ? {} : { queueHoldReason }),
      });
      if (releasedByStart) released.push(threadId);
    }
    assert.deepEqual(
      new Set(yield* projections.getRecoveryThreadIds("queued-runs")),
      new Set(released),
    );

    const asked: Array<ThreadId> = [];
    for (const [name, createdAt] of [
      ["asked-today", now],
      ["asked-in-autumn", DateTime.subtract(now, { days: 70 })],
    ] as const) {
      const threadId = yield* createThread(name);
      asked.push(threadId);
      yield* projections.apply({
        id: EventId.make(`event:recovery:${name}`),
        type: "runtime-request.updated",
        threadId,
        occurredAt: createdAt,
        payload: {
          id: RuntimeRequestId.make(`request:recovery:${name}`),
          nodeId: NodeId.make(`node:recovery:${name}`),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt,
          resolvedAt: null,
        },
      });
    }
    assert.deepEqual(yield* projections.getRecoveryThreadIds("runtime"), []);
    assert.deepEqual(
      yield* projections.getOpenQuestionThreadIds(DateTime.subtract(now, { hours: 1 })),
      asked.slice(0, 1),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { name: "SQLite", layer: layerTest },
  { name: "memory", layer: ProjectionStore.layerMemory },
])("a start opens only subagents' chats whose card can be out of date ($name)", ({ layer }) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const parentThreadId = yield* createThread("own-chat");
    const subagent = (name: string) =>
      createThread(name, {
        lineage: { parentThreadId, relationshipToParent: "subagent", rootThreadId: parentThreadId },
      });
    const held = { startedAt: null, queueHeld: true } as const;
    yield* createRun(parentThreadId, "queued", held);
    yield* createRun(yield* subagent("finished"), "completed");
    yield* createRun(yield* subagent("only-held"), "queued", held);
    const working = yield* subagent("working");
    yield* createRun(working, "running");
    // The server died after the message was held and before the card heard of it.
    const stale = yield* subagent("held-but-shown-running");
    const staleRun = yield* createRun(stale, "queued", held);
    yield* projections.apply({
      id: EventId.make("event:stale-card"),
      type: "subagent.updated",
      threadId: parentThreadId,
      occurredAt: now,
      payload: {
        id: NodeId.make("node:stale-card"),
        threadId: parentThreadId,
        runId: null,
        parentNodeId: NodeId.make("node:stale-parent"),
        origin: "app_owned",
        createdBy: "agent",
        driver,
        providerInstanceId,
        providerThreadId: null,
        childThreadId: stale,
        nativeTaskRef: null,
        prompt: "Do it",
        title: null,
        model: modelSelection.model,
        status: "completed",
        result: "Done",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        childActivity: {
          runId: staleRun,
          status: "running",
          startedAt: DateTime.toEpochMillis(now),
          completedAt: null,
          result: null,
        },
      },
    });
    assert.deepEqual(
      new Set(yield* projections.getRecoveryThreadIds("subagent-activity")),
      new Set([working, stale]),
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("recovers terminal subagent results until their cross-thread transfer exists", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const parent = yield* createThread("subagent-parent");
    const children: Array<ThreadId> = [];
    for (const name of ["terminal", "archived", "deleted", "running", "held", "queued"]) {
      const child = yield* createThread(`subagent-${name}`, {
        lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
        forkedFrom: { type: "node", nodeId: NodeId.make(`node:${name}`) },
        archivedAt: name === "archived" ? now : null,
        deletedAt: name === "deleted" ? now : null,
      });
      yield* createRun(child, name === "running" ? "running" : "completed");
      // A wake queued behind the result: held by Stop or a restart, or still deliverable.
      if (name === "held" || name === "queued") {
        yield* createRun(child, "queued", {
          ordinal: 2,
          startedAt: null,
          ...(name === "held" ? { queueHeld: true } : {}),
        });
      }
      children.push(child);
    }
    const terminalChildren = new Set([children[0]!, children[1]!, children[4]!]);
    assert.deepEqual(
      new Set(yield* projections.getRecoveryThreadIds("subagent-results")),
      terminalChildren,
    );

    const completed = children[0]!;
    const transferId = ContextTransferId.make("transfer:recovery:subagent-result");
    yield* projections.apply({
      id: EventId.make("event:recovery:subagent-result"),
      type: "context-transfer.created",
      threadId: parent,
      occurredAt: now,
      payload: {
        id: transferId,
        type: "subagent_result",
        sourceThreadId: completed,
        targetThreadId: parent,
        sourcePoint: { threadId: completed },
        basePoint: null,
        sourceProviderInstanceId: providerInstanceId,
        targetProviderInstanceId: providerInstanceId,
        targetRunId: null,
        status: "pending",
        resolution: null,
        createdBy: "system",
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: null,
      },
    });
    const archivedChild = children[1];
    assert.isDefined(archivedChild);
    assert.deepEqual(
      new Set(yield* projections.getRecoveryThreadIds("subagent-results")),
      new Set([archivedChild, children[4]!]),
    );
    assert.deepEqual(yield* projections.getUnreadableThreadIds(), []);
    yield* sql`
      UPDATE orchestration_v2_projection_context_transfers SET payload_json = '{}'
      WHERE context_transfer_id = ${transferId}
    `;
    assert.deepEqual(
      new Set(yield* projections.getUnreadableThreadIds()),
      new Set([parent, completed]),
    );
    // A cut-off queue record in another chat must not hide these two results.
    yield* sql`
      UPDATE orchestration_v2_projection_runs SET payload_json = '{'
      WHERE thread_id = ${children[5]!} AND status = 'queued'
    `;
    assert.deepEqual(
      new Set(yield* projections.getRecoveryThreadIds("subagent-results")),
      new Set([archivedChild, children[4]!]),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { name: "SQLite", layer: layerTest },
  { name: "memory", layer: ProjectionStore.layerMemory },
])("recovers only recorded follow-up results with $name projections", ({ layer }) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const parent = yield* createThread("followup-parent");
    const child = yield* createThread("followup-child", {
      lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
      forkedFrom: { type: "node", nodeId: NodeId.make("node:original") },
    });
    const originalRunId = yield* createRun(child, "completed");
    yield* projections.apply({
      id: EventId.make("event:original-result"),
      type: "context-transfer.created",
      threadId: parent,
      occurredAt: now,
      payload: {
        id: ContextTransferId.make("transfer:original-result"),
        type: "subagent_result",
        sourceThreadId: child,
        targetThreadId: parent,
        sourcePoint: { threadId: child, runId: originalRunId },
        basePoint: null,
        sourceProviderInstanceId: providerInstanceId,
        targetProviderInstanceId: providerInstanceId,
        targetRunId: null,
        status: "pending",
        resolution: null,
        createdBy: "system",
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: null,
      },
    });
    // Historical untracked work does not acquire a notification on restart.
    yield* createRun(child, "completed", { ordinal: 2 });
    assert.deepEqual(yield* projections.getRecoveryThreadIds("subagent-results"), []);
    const taskId = NodeId.make("node:followup");
    yield* createRun(child, "completed", { ordinal: 3, delegatedTaskId: taskId });
    yield* createRun(child, "running", { ordinal: 4 });
    const task = {
      id: taskId,
      threadId: parent,
      runId: null,
      parentNodeId: NodeId.make("node:parent"),
      origin: "app_owned" as const,
      createdBy: "agent" as const,
      driver,
      providerInstanceId,
      providerThreadId: null,
      childThreadId: child,
      nativeTaskRef: null,
      prompt: "Check the follow-up.",
      title: null,
      model: null,
      status: "running" as const,
      result: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    };
    yield* projections.apply({
      id: EventId.make("event:followup-task"),
      type: "subagent.updated",
      threadId: parent,
      occurredAt: now,
      payload: task,
    });
    assert.deepEqual(yield* projections.getRecoveryThreadIds("subagent-results"), [child]);
    yield* projections.apply({
      id: EventId.make("event:followup-settled"),
      type: "subagent.updated",
      threadId: parent,
      occurredAt: now,
      payload: { ...task, status: "completed", result: "Follow-up result.", completedAt: now },
    });
    assert.deepEqual(yield* projections.getRecoveryThreadIds("subagent-results"), []);
  }).pipe(Effect.provide(layer)),
);

it.effect.each([
  { name: "SQLite", layer: layerTest },
  { name: "memory", layer: ProjectionStore.layerMemory },
])("recovers a follow-up whose run lost its task binding with $name projections", ({ layer }) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const parent = yield* createThread("unbound-followup-parent");
    const child = yield* createThread("unbound-followup-child", {
      lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
      forkedFrom: { type: "node", nodeId: NodeId.make("node:unbound-original") },
    });
    const originalRunId = yield* createRun(child, "completed");
    yield* projections.apply({
      id: EventId.make("event:unbound-original-result"),
      type: "context-transfer.created",
      threadId: parent,
      occurredAt: now,
      payload: {
        id: ContextTransferId.make("transfer:unbound-original-result"),
        type: "subagent_result",
        sourceThreadId: child,
        targetThreadId: parent,
        sourcePoint: { threadId: child, runId: originalRunId },
        basePoint: null,
        sourceProviderInstanceId: providerInstanceId,
        targetProviderInstanceId: providerInstanceId,
        targetRunId: null,
        status: "pending",
        resolution: null,
        createdBy: "system",
        error: null,
        createdAt: now,
        updatedAt: now,
        consumedAt: null,
      },
    });
    // The follow-up was steered into this run, and the run's binding was lost.
    const runId = yield* createRun(child, "running", { ordinal: 2 });
    const prompt = "Build 17 is installed. Finish your report.";
    yield* projections.apply({
      id: EventId.make("event:unbound-followup-message"),
      type: "message.updated",
      threadId: child,
      runId,
      occurredAt: now,
      payload: {
        id: MessageId.make("message:unbound-followup"),
        threadId: child,
        runId,
        nodeId: null,
        role: "user",
        text: prompt,
        attachments: [],
        streaming: false,
        createdAt: now,
        updatedAt: now,
        createdBy: "agent",
        creationSource: "mcp",
      },
    });
    const task = {
      id: NodeId.make("node:unbound-followup"),
      threadId: parent,
      runId: null,
      parentNodeId: NodeId.make("node:parent"),
      origin: "app_owned" as const,
      createdBy: "agent" as const,
      driver,
      providerInstanceId,
      providerThreadId: null,
      childThreadId: child,
      nativeTaskRef: null,
      prompt,
      title: null,
      model: null,
      status: "running" as const,
      result: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    };
    yield* projections.apply({
      id: EventId.make("event:unbound-followup-task"),
      type: "subagent.updated",
      threadId: parent,
      occurredAt: now,
      payload: task,
    });
    assert.deepEqual(yield* projections.getRecoveryThreadIds("subagent-results"), []);
    const run = (yield* projections.getThreadRecords(child, ["runs"])).runs.find(
      (row) => row.id === runId,
    )!;
    yield* projections.apply({
      id: EventId.make("event:unbound-followup-finished"),
      type: "run.updated",
      threadId: child,
      runId,
      occurredAt: now,
      payload: { ...run, status: "completed", completedAt: now },
    });
    assert.deepEqual(yield* projections.getRecoveryThreadIds("subagent-results"), [child]);
    yield* projections.apply({
      id: EventId.make("event:unbound-followup-settled"),
      type: "subagent.updated",
      threadId: parent,
      occurredAt: now,
      payload: { ...task, status: "completed", result: "Report.", completedAt: now },
    });
    assert.deepEqual(yield* projections.getRecoveryThreadIds("subagent-results"), []);
  }).pipe(Effect.provide(layer)),
);

it.effect("includes a shared session once and provider-owned background rosters in recovery", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const first = yield* createThread("shared-first");
    const second = yield* createThread("shared-second", { archivedAt: now });
    const providerSessionId = ProviderSessionId.make("session:recovery:shared");
    for (const threadId of [first, second]) {
      yield* projections.apply({
        id: EventId.make(`event:${threadId}:session`),
        type: "provider-session.attached",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: providerSessionId,
          driver,
          providerInstanceId,
          status: "ready",
          cwd: "/workspace",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
    }
    const roster = yield* createThread("roster");
    yield* projections.apply({
      id: EventId.make("event:recovery:roster"),
      type: "provider-thread.updated",
      threadId: roster,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: ProviderThreadId.make("provider-thread:recovery:roster"),
        appThreadId: roster,
        ownerNodeId: null,
        driver,
        providerInstanceId,
        providerSessionId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        pendingBackgroundTasks: [
          { taskId: "background", description: "Still running", kind: "command" },
        ],
      },
    });
    const prepared = yield* createThread("prepared-continuation");
    const preparedSessionId = ProviderSessionId.make("session:recovery:prepared");
    const preparedProviderThreadId = ProviderThreadId.make("provider-thread:recovery:prepared");
    yield* projections.apply({
      id: EventId.make("event:recovery:prepared-session"),
      type: "provider-session.attached",
      threadId: prepared,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: preparedSessionId,
        driver,
        providerInstanceId,
        status: "stopped",
        cwd: "/workspace",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    yield* projections.apply({
      id: EventId.make("event:recovery:prepared-thread"),
      type: "provider-thread.updated",
      threadId: prepared,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: preparedProviderThreadId,
        appThreadId: prepared,
        ownerNodeId: null,
        driver,
        providerInstanceId,
        providerSessionId: preparedSessionId,
        nativeThreadRef: { driver, nativeId: "native:prepared", strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        pendingBackgroundTasks: [],
      },
    });
    const preparedRunId = yield* createRun(prepared, "starting", {
      providerThreadId: preparedProviderThreadId,
      restartContinuationOfRunId: RunId.make("run:recovery:source"),
    });
    // The shared session's first thread stops it; the second has nothing left.
    assert.deepEqual(
      new Set(yield* projections.getRecoveryThreadIds("runtime")),
      new Set([first, roster, prepared]),
    );
    const preparedState = yield* projections.getRuntimeRecoveryProjection(prepared);
    assert.deepEqual(
      preparedState.providerSessions.map((session) => session.id),
      [preparedSessionId],
    );
    assert.equal(restartContinuationRun(preparedState, yield* DateTime.now)?.id, preparedRunId);
    assert.deepEqual(yield* projections.getUnreadableThreadIds(), []);
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      UPDATE orchestration_v2_projection_provider_sessions SET payload_json = '{}'
      WHERE provider_session_id = ${providerSessionId}
    `;
    assert.deepEqual(
      new Set(yield* projections.getUnreadableThreadIds()),
      new Set([first, second]),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("bounds streaming recovery reads by candidate runs and preserves message ordering", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = yield* createThread("streaming");
    const other = yield* createThread("streaming-other");
    const empty = yield* createThread("streaming-empty");
    const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
    const observe: Statement.Transformer = (statement) => {
      const compiled = statement.compile();
      if (compiled[0].includes("SELECT message.payload_json")) statements.push(compiled);
      return Effect.succeed(statement);
    };
    const expected: MessageId[] = [];
    const statuses = [
      "queued",
      "preparing",
      "starting",
      "running",
      "waiting",
      "completed",
      "interrupted",
      "rolled_back",
      "failed",
      "cancelled",
    ] as const;
    for (const [index, status] of statuses.entries()) {
      const runId = yield* createRun(threadId, status, { ordinal: index + 1 });
      for (const suffix of ["b", "a", "settled", "wrong-thread"]) {
        const id = MessageId.make(`message:streaming:${index}:${suffix}`);
        const streaming = suffix !== "settled";
        const messageThread = suffix === "wrong-thread" ? other : threadId;
        const createdAt = DateTime.add(now, { seconds: -index });
        yield* projections.apply({
          id: EventId.make(`event:${id}`),
          type: "message.updated",
          threadId: messageThread,
          runId,
          occurredAt: now,
          payload: {
            id,
            threadId: messageThread,
            runId,
            nodeId: null,
            role: "assistant",
            text: id,
            attachments: [],
            streaming,
            createdAt,
            updatedAt: now,
            createdBy: "agent",
            creationSource: "provider",
          },
        });
      }
      if (index < 5)
        expected.unshift(
          MessageId.make(`message:streaming:${index}:a`),
          MessageId.make(`message:streaming:${index}:b`),
        );
    }
    const foreignRun = yield* createRun(other, "running");
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('foreign-run', ${threadId}, ${foreignRun}, 'assistant', 1, '', '', '{}')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json)
      VALUES ('old-history', ${empty}, NULL, 'assistant', 1, '', '', '{}')
    `;
    const projection = yield* projections
      .getRuntimeRecoveryProjection(threadId)
      .pipe(Effect.provideService(Statement.CurrentTransformer, observe));
    assert.deepEqual(
      projection.messages.map((message) => message.id),
      expected,
    );
    const emptyProjection = yield* projections
      .getRuntimeRecoveryProjection(empty)
      .pipe(Effect.provideService(Statement.CurrentTransformer, observe));
    assert.deepEqual(emptyProjection.messages, []);
    assert.equal(statements.length, 2);
    for (const [query, params] of statements) {
      const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
      assert.isTrue(plan[0]?.detail.includes("SEARCH run "), JSON.stringify(plan));
      assert.isTrue(
        plan.some((row) => row.detail.includes("messages_run_idx")),
        JSON.stringify(plan),
      );
      assert.isFalse(
        plan.some((row) => row.detail.includes("messages_thread_created_idx")),
        JSON.stringify(plan),
      );
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("bounds runtime provider-thread reads by ownership and preserves recovery liveness", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = yield* createThread("ownership");
    const other = yield* createThread("other-owner");
    const ownerNodeId = NodeId.make("node:recovery:owner");
    yield* projections.apply({
      id: EventId.make("event:recovery:owner"),
      type: "node.updated",
      threadId,
      nodeId: ownerNodeId,
      driver,
      occurredAt: now,
      payload: {
        id: ownerNodeId,
        threadId,
        runId: null,
        parentNodeId: null,
        rootNodeId: ownerNodeId,
        kind: "root_turn",
        status: "completed",
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: now,
      },
    });
    const cases = [
      { name: "direct", ownership: "direct", status: "active", ordinal: 2, included: true },
      { name: "owner", ownership: "owner", status: "active", ordinal: null, included: true },
      { name: "owner-only", ownership: "owner", status: "active", ordinal: 1, included: true },
      { name: "subagent", ownership: "subagent", status: "active", ordinal: 1, included: true },
      { name: "duplicate", ownership: "all", status: "active", ordinal: 1, included: true },
      { name: "roster", ownership: "direct", status: "idle", ordinal: 3, included: true },
      { name: "run", ownership: "owner", status: "idle", ordinal: 4, included: true },
      { name: "item", ownership: "subagent", status: "idle", ordinal: 5, included: true },
      // The fork recovers the live item's provider thread, not its completed run's idle thread.
      { name: "waiting-run", ownership: "direct", status: "idle", ordinal: 6, included: false },
      { name: "settled", ownership: "all", status: "idle", ordinal: 7, included: false },
      { name: "unrelated", ownership: "none", status: "active", ordinal: 8, included: false },
      { name: "unrelated-run", ownership: "none", status: "idle", ordinal: 9, included: false },
    ] as const;
    for (const entry of cases) {
      const id = ProviderThreadId.make(`provider-thread:ownership:${entry.name}`);
      yield* projections.apply({
        id: EventId.make(`event:${id}`),
        type: "provider-thread.updated",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id,
          appThreadId:
            entry.name === "owner-only"
              ? null
              : entry.ownership === "direct" || entry.ownership === "all"
                ? threadId
                : other,
          ownerNodeId:
            entry.ownership === "owner" || entry.ownership === "all" ? ownerNodeId : null,
          driver,
          providerInstanceId,
          providerSessionId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: entry.status,
          firstRunOrdinal: entry.ordinal,
          lastRunOrdinal: entry.ordinal,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          pendingBackgroundTasks:
            entry.name === "roster"
              ? [{ taskId: "shell", description: "background", kind: "command" }]
              : [],
        },
      });
      if (entry.ownership === "subagent" || entry.ownership === "all") {
        for (const suffix of ["a", "b"]) {
          yield* sql`
            INSERT INTO orchestration_v2_projection_subagents
              (subagent_id, thread_id, parent_node_id, provider, provider_thread_id,
               origin, status, updated_at, payload_json)
            VALUES (${`${id}:${suffix}`}, ${threadId}, ${ownerNodeId}, 'codex', ${id},
              'provider_native', 'completed', '', '{}')
          `;
        }
      }
      if (entry.name === "run" || entry.name === "unrelated-run") {
        yield* createRun(threadId, "waiting", { ordinal: entry.ordinal, providerThreadId: id });
      }
    }
    const waitingProviderThreadId = ProviderThreadId.make("provider-thread:ownership:waiting-run");
    const waitingRunId = yield* createRun(threadId, "completed", {
      ordinal: 6,
      providerThreadId: waitingProviderThreadId,
    });
    yield* projections.apply({
      id: EventId.make("event:item:ownership"),
      type: "turn-item.updated",
      threadId,
      runId: waitingRunId,
      nodeId: ownerNodeId,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: TurnItemId.make("item:ownership"),
        threadId,
        runId: waitingRunId,
        nodeId: ownerNodeId,
        providerThreadId: ProviderThreadId.make("provider-thread:ownership:item"),
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        type: "command_execution",
        status: "waiting",
        title: null,
        input: "sleep 60",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    });
    const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
    const observe: Statement.Transformer = (statement) => {
      const compiled = statement.compile();
      if (compiled[0].includes("SELECT provider_thread.payload_json")) statements.push(compiled);
      return Effect.succeed(statement);
    };
    const projection = yield* projections
      .getRuntimeRecoveryProjection(threadId)
      .pipe(Effect.provideService(Statement.CurrentTransformer, observe));
    assert.deepEqual(
      projection.providerThreads.map((row) => row.id),
      cases
        .filter((entry) => entry.included)
        .toSorted((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0) || a.name.localeCompare(b.name))
        .map((entry) => ProviderThreadId.make(`provider-thread:ownership:${entry.name}`)),
    );
    assert.equal(statements.length, 1);
    const [query, params] = statements[0]!;
    const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
    assert.isFalse(
      plan.some((row) => /^SCAN provider_thread(?:$| )/.test(row.detail)),
      JSON.stringify(plan),
    );
    assert.isTrue(
      plan.some((row) => row.detail.includes("provider_threads_owner_idx")),
      JSON.stringify(plan),
    );
    assert.isFalse(
      plan.some((row) => /SEARCH (owner|n) USING INDEX .*nodes_thread/.test(row.detail)),
      JSON.stringify(plan),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("finds cut turns and completed turns with unread news without reading every steer", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const later = DateTime.add(now, { minutes: 1 });
    /** A steer kept in the outbox, sent into a turn of the given run. */
    const steer = Effect.fnUntraced(function* (threadId: ThreadId, runId: RunId) {
      const providerTurnId = ProviderTurnId.make(`provider-turn:${runId}`);
      const providerThreadId = ProviderThreadId.make(`provider-thread:${runId}`);
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_turns
          (provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status, payload_json)
        VALUES (${providerTurnId}, ${threadId}, ${providerThreadId}, 'node', ${`attempt:${runId}`}, 1, 'cancelled', '{}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_run_attempts
          (attempt_id, thread_id, run_id, attempt_ordinal, root_node_id, provider, provider_instance_id, provider_thread_id, status, payload_json)
        VALUES (${`attempt:${runId}`}, ${threadId}, ${runId}, 1, 'node', 'codex', ${providerInstanceId}, ${providerThreadId}, 'cancelled', '{}')
      `;
      yield* outbox.enqueue([
        {
          id: `effect:steer:${runId}`,
          commandId: CommandId.make(`command:steer:${runId}`),
          threadId,
          request: {
            type: "provider-turn.steer",
            providerSessionId: ProviderSessionId.make("provider-session:steer"),
            providerThreadId,
            providerTurnId,
            messageId: MessageId.make(`message:steer:${runId}`),
          },
        },
      ]);
    });
    const damaged = yield* createThread("wake-damaged");
    const badRun = yield* createRun(damaged, "cancelled");
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '' WHERE run_id = ${badRun}`;
    const badSteer = yield* createThread("steer-damaged");
    yield* steer(badSteer, yield* createRun(badSteer, "cancelled"));
    yield* sql`UPDATE orchestration_v2_effect_outbox SET payload_json = '{' WHERE thread_id = ${badSteer}`;
    const cut = yield* createThread("wake-cut");
    yield* createRun(cut, "completed");
    yield* steer(cut, yield* createRun(cut, "cancelled", { ordinal: 2, completedAt: later }));
    // A run cancelled before it started did not run, so the one before it is still the last.
    const withdrawn = yield* createThread("wake-cut-then-withdrawn");
    yield* steer(withdrawn, yield* createRun(withdrawn, "cancelled", { completedAt: now }));
    yield* createRun(withdrawn, "cancelled", { ordinal: 2, startedAt: null, completedAt: later });
    yield* createRun(yield* createThread("wake-cut-unsteered"), "cancelled", { completedAt: now });
    const resumed = yield* createThread("wake-resumed");
    yield* steer(resumed, yield* createRun(resumed, "cancelled", { completedAt: now }));
    yield* createRun(resumed, "completed", { ordinal: 2, completedAt: later });
    const finished = yield* createThread("wake-finished");
    yield* steer(finished, yield* createRun(finished, "completed"));
    const unread = yield* createThread("wake-unread");
    const unreadRun = yield* createRun(unread, "completed");
    const notice = (threadId: ThreadId, runId: RunId, status: "pending" | "completed") =>
      projections.apply({
        id: EventId.make(`event:news:${runId}:${status}`),
        type: "turn-item.updated",
        threadId,
        runId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make(`item:news:${runId}`),
          threadId,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: ProviderTurnId.make("turn:news"),
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          type: "notification",
          source: { kind: "monitor" },
          outcome: "completed",
          summary: "Build finished.",
          status,
          title: null,
          startedAt: now,
          completedAt: status === "completed" ? later : null,
          updatedAt: status === "completed" ? later : now,
        },
      });
    yield* notice(unread, unreadRun, "pending");
    const sentNow = yield* createThread("wake-sent-now");
    yield* notice(sentNow, yield* createRun(sentNow, "interrupted"), "pending");
    const wentOn = yield* createThread("wake-went-on");
    yield* notice(wentOn, yield* createRun(wentOn, "completed", { completedAt: now }), "pending");
    yield* createRun(wentOn, "completed", { ordinal: 2, completedAt: later });
    const deleted = yield* createThread("wake-deleted", { deletedAt: now });
    yield* steer(deleted, yield* createRun(deleted, "cancelled", { completedAt: now }));

    const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
    const observe: Statement.Transformer = (statement) => {
      const compiled = statement.compile();
      if (compiled[0].includes("candidates")) statements.push(compiled);
      return Effect.succeed(statement);
    };
    assert.deepEqual(
      new Set(
        yield* projections
          .getRecoveryThreadIds("unread-wakes")
          .pipe(Effect.provideService(Statement.CurrentTransformer, observe)),
      ),
      new Set([cut, withdrawn, unread, sentNow]),
    );
    const [query, params] = statements[0]!;
    const plan = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
    // The outbox keeps every steer for a week, thousands of them in a busy one.
    assert.isFalse(
      plan.some((row) => row.detail.startsWith("SCAN steer") || row.detail.startsWith("SCAN item")),
      JSON.stringify(plan),
    );
    // A single cut at the end of a long chat should not read each earlier run's body.
    assert.isTrue(
      plan.some(({ detail }) =>
        detail.includes(
          "SEARCH latest USING INDEX orchestration_v2_projection_runs_dispatch_idx (thread_id=?)",
        ),
      ),
      JSON.stringify(plan),
    );
    yield* notice(unread, unreadRun, "completed");
    assert.deepEqual(
      new Set(yield* projections.getRecoveryThreadIds("unread-wakes")),
      new Set([cut, withdrawn, sentNow]),
    );
    assert.isEmpty(
      yield* sql`SELECT 1 FROM orchestration_v2_pending_user_messages WHERE thread_id = ${unread}`,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("reads the run that owns a background roster, not a queued or resumed one", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    const withRoster = Effect.fn(function* (threadId: ThreadId) {
      yield* projections.apply({
        id: EventId.make(`event:${threadId}:roster`),
        type: "provider-thread.updated",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: ProviderThreadId.make(`provider-thread:${threadId}`),
          appThreadId: threadId,
          ownerNodeId: null,
          driver,
          providerInstanceId,
          providerSessionId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          pendingBackgroundTasks: [
            { taskId: "background", description: "Still running", kind: "command" },
          ],
        },
      });
    });
    const runIds = (threadId: ThreadId) =>
      projections
        .getRuntimeRecoveryProjection(threadId)
        .pipe(Effect.map((state) => state.runs.map((run) => run.id)));
    // Settled with background work left, then a queued follow-up.
    const settled = yield* createThread("roster-before-queue");
    const settledRun = yield* createRun(settled, "completed", {
      providerThreadId: ProviderThreadId.make(`provider-thread:${settled}`),
    });
    const queuedRun = yield* createRun(settled, "queued", { ordinal: 2, completedAt: null });
    yield* withRoster(settled);
    assert.deepEqual(yield* runIds(settled), [settledRun, queuedRun]);
    // A resumed queued run (ordinal 1) ended after a continuation (ordinal 2).
    const resumed = yield* createThread("roster-after-resume");
    const resumedRun = yield* createRun(resumed, "completed", {
      providerThreadId: ProviderThreadId.make(`provider-thread:${resumed}`),
      completedAt: DateTime.makeUnsafe("2026-10-03T10:05:00.000Z"),
    });
    const continuationRun = yield* createRun(resumed, "completed", {
      providerThreadId: ProviderThreadId.make(`provider-thread:${resumed}`),
      ordinal: 2,
      completedAt: DateTime.makeUnsafe("2026-10-03T10:00:00.000Z"),
    });
    yield* withRoster(resumed);
    assert.deepEqual(yield* runIds(resumed), [resumedRun, continuationRun]);
    // Without a roster, settled history is not read.
    const quiet = yield* createThread("no-roster-before-queue");
    yield* createRun(quiet, "completed");
    const quietQueued = yield* createRun(quiet, "queued", { ordinal: 2, completedAt: null });
    assert.deepEqual(yield* runIds(quiet), [quietQueued]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("wakes a settled run whose native subagent ran on its own provider thread", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const threadId = yield* createThread("native-subagent");
    const parentProviderThreadId = ProviderThreadId.make(`provider-thread:${threadId}`);
    const childProviderThreadId = ProviderThreadId.make(`provider-thread:${threadId}:child`);
    const providerSessionId = ProviderSessionId.make(`session:${threadId}`);
    const subagentId = NodeId.make(`node:${threadId}:subagent`);
    // An older thread on the same Codex session is recovered first and stops it.
    const sibling = yield* createThread("a-shared-session");
    yield* createRun(sibling, "completed");
    for (const boundThreadId of [sibling, threadId]) {
      yield* projections.apply({
        id: EventId.make(`event:${boundThreadId}:session`),
        type: "provider-session.attached",
        threadId: boundThreadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id: providerSessionId,
          driver,
          providerInstanceId,
          status: "ready",
          cwd: "/workspace",
          model: modelSelection.model,
          capabilities: CodexProviderCapabilitiesV2,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
      });
    }
    const settledRun = yield* createRun(threadId, "completed", {
      providerThreadId: parentProviderThreadId,
    });
    for (const [id, nativeId] of [
      [parentProviderThreadId, "native-thread"],
      [childProviderThreadId, "agent-thread"],
    ] as const) {
      yield* projections.apply({
        id: EventId.make(`event:${id}`),
        type: "provider-thread.updated",
        threadId,
        driver,
        providerInstanceId,
        occurredAt: now,
        payload: {
          id,
          appThreadId:
            id === parentProviderThreadId ? threadId : ThreadId.make(`${threadId}:child`),
          ownerNodeId: null,
          driver,
          providerInstanceId,
          providerSessionId,
          nativeThreadRef: { driver, nativeId, strength: "strong" },
          nativeConversationHeadRef: null,
          status: "idle",
          firstRunOrdinal: id === parentProviderThreadId ? 1 : null,
          lastRunOrdinal: id === parentProviderThreadId ? 1 : null,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        },
      });
    }
    const subagent = {
      threadId,
      runId: settledRun,
      origin: "provider_native",
      driver,
      providerInstanceId,
      childThreadId: null,
      prompt: "audit src",
      status: "running",
      result: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
    } as const;
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:subagent`),
      type: "subagent.updated",
      threadId,
      occurredAt: now,
      payload: {
        ...subagent,
        id: subagentId,
        parentNodeId: NodeId.make(`node:${threadId}:root`),
        createdBy: "agent",
        providerThreadId: childProviderThreadId,
        nativeTaskRef: { driver, nativeId: "call_1:agent-thread", strength: "strong" },
        title: null,
        model: null,
      },
    });
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:subagent-item`),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: {
        ...subagent,
        id: TurnItemId.make(`item:${threadId}:subagent`),
        nodeId: subagentId,
        providerThreadId: childProviderThreadId,
        providerTurnId: null,
        nativeItemRef: { driver, nativeId: "call_1:agent-thread", strength: "strong" },
        parentItemId: null,
        ordinal: 1,
        type: "subagent",
        title: "audit",
        subagentId,
      },
    });

    yield* recovery.reconcile("startup");

    const effects = yield* sql<{ readonly effect_id: string }>`
      SELECT effect_id FROM orchestration_v2_effect_outbox WHERE thread_id = ${threadId}
    `;
    assert.deepEqual(effects, [{ effect_id: `effect:restart-continuation:${settledRun}` }]);
    const projection = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(projection.runs[0]?.restartCancelledBackgroundWork, [
      {
        kind: "subagent",
        label: "audit (id agent-thread)",
        id: TurnItemId.make(`item:${threadId}:subagent`),
      },
    ]);
  }).pipe(Effect.provide(layerRecoveryTest)),
);

it.effect("leaves a finished delegated child's background roster to the child", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const now = yield* DateTime.now;
    // The parent sorts first, so it is reconciled before the child.
    const parent = yield* createThread("delegation");
    yield* createRun(parent, "completed");
    const child = yield* createThread("delegation:child", {
      lineage: { parentThreadId: parent, relationshipToParent: "subagent", rootThreadId: parent },
    });
    const childProviderThreadId = ProviderThreadId.make(`provider-thread:${child}`);
    const childSessionId = ProviderSessionId.make(`session:${child}`);
    yield* projections.apply({
      id: EventId.make(`event:${child}:session`),
      type: "provider-session.attached",
      threadId: child,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: childSessionId,
        driver,
        providerInstanceId,
        status: "ready",
        cwd: "/workspace",
        model: modelSelection.model,
        capabilities: CodexProviderCapabilitiesV2,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      },
    });
    const childRun = yield* createRun(child, "completed", {
      providerThreadId: childProviderThreadId,
    });
    yield* projections.apply({
      id: EventId.make(`event:${child}:roster`),
      type: "provider-thread.updated",
      threadId: child,
      driver,
      providerInstanceId,
      occurredAt: now,
      payload: {
        id: childProviderThreadId,
        appThreadId: child,
        ownerNodeId: null,
        driver,
        providerInstanceId,
        providerSessionId: childSessionId,
        nativeThreadRef: { driver, nativeId: "child-thread", strength: "strong" },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        pendingBackgroundTasks: [{ taskId: "wait", description: "sleep 600", kind: "command" }],
      },
    });
    // Finalizing a delegated task records the child's provider thread on the parent's row.
    const taskId = NodeId.make(`node:${parent}:task`);
    yield* projections.apply({
      id: EventId.make(`event:${parent}:task`),
      type: "subagent.updated",
      threadId: parent,
      occurredAt: now,
      payload: {
        id: taskId,
        threadId: parent,
        runId: RunId.make(`run:${parent}:1`),
        parentNodeId: NodeId.make(`node:${parent}:root`),
        origin: "app_owned",
        createdBy: "agent",
        driver,
        providerInstanceId,
        providerThreadId: childProviderThreadId,
        childThreadId: child,
        nativeTaskRef: null,
        prompt: "wait for the build",
        title: null,
        model: null,
        status: "completed",
        result: "Waiting on the build",
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      },
    });

    yield* recovery.reconcile("startup");

    // The lost work is recorded on the child's own run, where its next turn reads it.
    // (Whether that run is then continued is the restart-and-continue setting's call.)
    const projection = yield* projections.getThreadProjection(child);
    assert.strictEqual(projection.runs[0]?.id, childRun);
    assert.deepEqual(projection.runs[0]?.restartCancelledBackgroundWork, [
      { kind: "shell", label: "sleep 600 (id wait)", id: "wait" },
    ]);
  }).pipe(Effect.provide(layerRecoveryTest)),
);

it.effect(
  "lists and opens every chat after going back from a version that stored newer words",
  () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const parentThreadId = ThreadId.make("thread:recovery:known");
      const newer = yield* createThread("newer", {
        lineage: { parentThreadId, relationshipToParent: "fork", rootThreadId: parentThreadId },
        settledOverride: "active",
      });
      const known = yield* createThread("known", { runtimeMode: "auto" });
      for (const [key, word] of [
        ["createdBy", "user"],
        ["creationSource", "web"],
        ["runtimeMode", "full-access"],
        ["interactionMode", "default"],
        ["relationshipToParent", "fork"],
        ["settledOverride", "active"],
      ] as const)
        yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = replace(payload_json, ${`"${key}":"${word}"`}, ${`"${key}":"of-2027"`})
        WHERE thread_id = ${newer}
      `;
      const { threads } = yield* projections.getShellSnapshot();
      const modes = threads.map(({ id, runtimeMode }) => [id, runtimeMode]).sort();
      assert.deepEqual(modes, [
        [known, "auto"],
        [newer, "approval-required"],
      ]);
      const { thread } = yield* projections.getThreadProjection(newer);
      assert.equal(thread.runtimeMode, "approval-required");
      assert.equal(thread.interactionMode, "plan");
      assert.equal(thread.lineage.parentThreadId, known);
      assert.isNull(thread.lineage.relationshipToParent);
      assert.isNull(thread.settledOverride);
    }).pipe(Effect.provide(layerTest)),
);

it.effect("marks fork descendants unreadable when their source is missing or corrupt", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const source = yield* createThread("source");
    const sourceRun = yield* createRun(source, "completed");
    const fork = yield* createThread("fork", {
      forkedFrom: { type: "run", threadId: source, runId: sourceRun },
    });
    const descendant = yield* createThread("descendant", {
      forkedFrom: { type: "run", threadId: fork, runId: RunId.make("run:fork") },
    });
    assert.deepEqual(yield* projections.getUnreadableThreadIds(), []);
    yield* sql`
      UPDATE orchestration_v2_projection_runs SET payload_json = '{}'
      WHERE run_id = ${sourceRun}
    `;
    assert.deepEqual(
      new Set(yield* projections.getUnreadableThreadIds()),
      new Set([source, fork, descendant]),
    );
    yield* sql`DELETE FROM orchestration_v2_projection_threads WHERE thread_id = ${source}`;
    assert.deepEqual(
      new Set(yield* projections.getUnreadableThreadIds()),
      new Set([fork, descendant]),
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("startup ends the provider turn of a native child root it cancels", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const now = yield* DateTime.now;
    const parentThreadId = yield* createThread("native-child-root-turn-parent");
    const threadId = yield* createThread("native-child-root-turn");
    const rootNodeId = NodeId.make(`node:${threadId}:thread-root`);
    const providerThreadId = ProviderThreadId.make(`provider-thread:${threadId}`);
    const providerTurnId = ProviderTurnId.make(`provider-turn:${threadId}`);
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:root`),
      type: "node.updated",
      threadId,
      nodeId: rootNodeId,
      driver,
      occurredAt: now,
      payload: {
        id: rootNodeId,
        threadId,
        runId: null,
        parentNodeId: null,
        rootNodeId,
        kind: "root_turn",
        status: "running",
        countsForRun: false,
        providerThreadId,
        providerTurnId,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: now,
        completedAt: null,
      },
    });
    // A native subagent's turn belongs to no run attempt.
    yield* projections.apply({
      id: EventId.make(`event:${threadId}:provider-turn`),
      type: "provider-turn.updated",
      threadId,
      nodeId: rootNodeId,
      driver,
      occurredAt: now,
      payload: {
        id: providerTurnId,
        providerThreadId,
        nodeId: rootNodeId,
        runAttemptId: null,
        nativeTurnRef: null,
        ordinal: 1,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    });

    const subagentId = NodeId.make(`node:${parentThreadId}:subagent`);
    yield* projections.apply({
      id: EventId.make(`event:${parentThreadId}:subagent`),
      type: "subagent.updated",
      threadId: parentThreadId,
      occurredAt: now,
      payload: {
        id: subagentId,
        threadId: parentThreadId,
        runId: null,
        parentNodeId: NodeId.make(`node:${parentThreadId}:root`),
        origin: "provider_native",
        createdBy: "agent",
        driver,
        providerInstanceId,
        providerThreadId,
        childThreadId: threadId,
        nativeTaskRef: null,
        title: null,
        model: null,
        prompt: "sleep 300",
        status: "running",
        result: null,
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      },
    });

    yield* recovery.reconcile("startup");

    const projection = yield* projections.getThreadProjection(threadId);
    assert.deepEqual(
      {
        root: projection.nodes.find((node) => node.id === rootNodeId)?.status,
        providerTurn: projection.providerTurns.find((turn) => turn.id === providerTurnId)?.status,
      },
      { root: "cancelled", providerTurn: "cancelled" },
      "a root startup recovery cancelled left its provider turn running",
    );
  }).pipe(Effect.provide(layerRecoveryTest)),
);

const idleAdapter = {
  instanceId: providerInstanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("This test never reaches a provider"),
} as unknown as ProviderAdapter.ProviderAdapterV2["Service"];
const idleRegistry = ProviderAdapterRegistry.layerFromAdapters([idleAdapter]);
const lastThreadId = ThreadId.make("z-last");

/** A server that starts: recovery ends the last chat only once the lead has been offered its wake. */
const startingServer = (
  sql: SqlClient.SqlClient,
  signals: {
    readonly activated: Deferred.Deferred<void>;
    readonly woken: Deferred.Deferred<void>;
  },
) => {
  const offered = Deferred.makeUnsafe<void>();
  let workerListening = false;
  const layerDatabase = Layer.succeed(SqlClient.SqlClient, sql);
  const layerRuntime = ProviderReplayHarness.layerWithRegistry(
    { name: "startup-wake" },
    idleRegistry,
    {
      runEffectWorker: false,
      runContinuationWorker: true,
      databaseLayer: layerDatabase,
      continuationRequestsLayer: Layer.effect(
        ProviderContinuationRequests.ProviderContinuationRequests,
        Effect.map(ProviderContinuationRequests.ProviderContinuationRequests, (live) => ({
          offer: (request: ProviderContinuationRequests.ProviderContinuationRequest) =>
            live.offer(request).pipe(Effect.andThen(Deferred.succeed(offered, undefined))),
          stopText: (threadId: ThreadId) => live.stopText?.(threadId),
          take: Effect.suspend(() => {
            workerListening = true;
            return live.take;
          }),
        })),
      ).pipe(Layer.provide(ProviderContinuationRequests.layer)),
    },
  );
  const layerGatedProjections = Layer.effect(
    ProjectionStore.ProjectionStoreV2,
    Effect.map(ProjectionStore.ProjectionStoreV2, (store) => ({
      ...store,
      getRuntimeRecoveryProjection: (threadId: ThreadId) =>
        (threadId === lastThreadId
          ? Deferred.await(offered).pipe(
              Effect.andThen(
                Effect.suspend(() =>
                  workerListening ? Deferred.await(signals.woken) : Effect.void,
                ),
              ),
            )
          : Effect.void
        ).pipe(Effect.andThen(store.getRuntimeRecoveryProjection(threadId))),
    })),
  ).pipe(Layer.provide(ProjectionStore.layer));
  return ProviderRuntimeRecovery.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(layerGatedProjections, EffectOutbox.layer).pipe(Layer.provide(layerDatabase)),
    ),
    Layer.provide(Layer.merge(IdAllocator.layer, ServerSettings.layerTest())),
    Layer.provideMerge(layerRuntime),
    Layer.provide(Layer.succeed(ServerActivation, Deferred.await(signals.activated))),
  );
};

const startThread = Effect.fnUntraced(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId: ProjectId.make("project"),
    title: threadId,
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
    commandId: CommandId.make(`send:${threadId}`),
    threadId,
    messageId: MessageId.make(`message:${threadId}`),
    text: "start",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "web",
  });
});

/** What a stopped server leaves: a finished lead, and a finished subagent whose own helper still ran. */
const seedStoppedServer = Effect.fnUntraced(function* (parentThreadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const now = yield* DateTime.now;
  yield* startThread(parentThreadId);
  const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
  yield* orchestrator.dispatch({
    type: "delegated_task.request",
    commandId: CommandId.make("delegate"),
    parentThreadId,
    parentRunId: parentRun.id,
    parentNodeId: parentRun.rootNodeId!,
    task: "review",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    completionWake: "always",
    createdBy: "agent",
    creationSource: "mcp",
  });
  const childThreadId = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!
    .childThreadId!;
  yield* startThread(lastThreadId);
  const finished = Effect.fnUntraced(function* (threadId: ThreadId) {
    const run = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    const finish = { status: "completed", startedAt: now, completedAt: now } as const;
    const common = { threadId, runId: run.id, occurredAt: now };
    return [
      {
        ...common,
        id: EventId.make(`${threadId}:run`),
        type: "run.updated",
        payload: { ...run, ...finish },
      },
      {
        ...common,
        id: EventId.make(`${threadId}:turn`),
        type: "provider-turn.updated",
        payload: {
          id: ProviderTurnId.make(`${threadId}:turn`),
          providerThreadId: run.providerThreadId!,
          nodeId: run.rootNodeId!,
          runAttemptId: run.activeAttemptId,
          nativeTurnRef: null,
          ordinal: 1,
          ...finish,
        },
      },
    ] satisfies OrchestrationV2DomainEvent[];
  });
  const child = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
  const helper = NodeId.make("native-helper");
  yield* (yield* EventSink.EventSinkV2).write({
    events: [
      ...(yield* finished(parentThreadId)),
      ...(yield* finished(childThreadId)),
      {
        id: EventId.make("helper"),
        type: "subagent.updated",
        threadId: childThreadId,
        runId: child.id,
        nodeId: helper,
        occurredAt: now,
        payload: {
          id: helper,
          threadId: childThreadId,
          runId: child.id,
          parentNodeId: child.rootNodeId!,
          origin: "provider_native",
          createdBy: "agent",
          driver,
          providerInstanceId,
          providerThreadId: null,
          childThreadId: null,
          nativeTaskRef: null,
          prompt: "Look something up",
          title: null,
          model: null,
          status: "running",
          result: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        },
      },
    ],
  });
});

it.effect("a subagent's result that comes up while the server starts still wakes its lead", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const parentThreadId = ThreadId.make("a-parent");
    yield* seedStoppedServer(parentThreadId).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry({ name: "startup-wake" }, idleRegistry, {
          runEffectWorker: false,
          databaseLayer: Layer.succeed(SqlClient.SqlClient, sql),
        }),
      ),
    );

    const activated = yield* Deferred.make<void>();
    const woken = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      yield* (yield* EventSink.EventSinkV2)
        .stream({ afterSequence: 0, eventType: "message.updated" })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "message.updated" &&
              event.threadId === parentThreadId &&
              event.payload.delegatedCompletion !== undefined,
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.andThen(Deferred.succeed(woken, undefined)),
          Effect.forkScoped,
        );

      // As serverRuntimeStartup does it: recover, settle delegated tasks, then start.
      yield* (yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).recover;
      yield* orchestrator.recoverDelegatedTasks;
      yield* Deferred.succeed(activated, undefined);
      yield* Deferred.await(woken);

      const wake = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!;
      assert.strictEqual(wake.status, "starting");
      const claimed: Array<unknown> = [];
      while (true) {
        const next = yield* outbox.claimNext({ workerId: "worker", leaseDurationMs: 30_000 });
        if (Option.isNone(next)) break;
        claimed.push(next.value.request);
      }
      assert.deepInclude(
        claimed,
        { type: "provider-turn.start", runId: wake.id },
        "the lead says it is starting, but nothing is left that starts it",
      );
    }).pipe(Effect.provide(startingServer(sql, { activated, woken })));
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
