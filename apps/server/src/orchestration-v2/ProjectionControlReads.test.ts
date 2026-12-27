import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import { threadDeletionRecords } from "./ThreadDeletion.ts";

const threadId = ThreadId.make("thread:control-reads");
const providerThreadId = ProviderThreadId.make("provider-thread:control-reads");
const providerTurnId = ProviderTurnId.make("provider-turn:control-reads");
const providerSessionId = ProviderSessionId.make("session:control-reads");
const attemptId = RunAttemptId.make("attempt:control-reads");
const runId = RunId.make("run:control-reads");
const messageId = MessageId.make("message:control-reads");
const requestId = RuntimeRequestId.make("request:control-reads");
const nodeId = NodeId.make("node:control-reads");
const providerInstanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId: providerInstanceId, model: "gpt-6" };

function fixtureEvents(now: DateTime.Utc): ReadonlyArray<OrchestrationV2DomainEvent> {
  const common = { threadId, occurredAt: now };
  return [
    {
      ...common,
      id: EventId.make("control:thread"),
      type: "thread.created",
      payload: {
        id: threadId,
        projectId: ProjectId.make("project:control-reads"),
        title: "Control reads",
        providerInstanceId,
        modelSelection,
        createdBy: "user",
        creationSource: "web",
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: "/workspace",
        activeProviderThreadId: providerThreadId,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
    },
    {
      ...common,
      id: EventId.make("control:provider-thread"),
      type: "provider-thread.updated",
      payload: {
        id: providerThreadId,
        driver,
        providerInstanceId,
        providerSessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: { driver, nativeId: "native-control-thread", strength: "strong" },
        nativeConversationHeadRef: null,
        status: "active",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      },
    },
    {
      ...common,
      id: EventId.make("control:run"),
      type: "run.created",
      payload: {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId,
        modelSelection,
        providerThreadId,
        userMessageId: messageId,
        rootNodeId: nodeId,
        activeAttemptId: attemptId,
        status: "running",
        requestedAt: now,
        startedAt: now,
        completedAt: null,
        checkpointId: null,
        contextHandoffId: null,
      },
    },
    {
      ...common,
      id: EventId.make("control:attempt"),
      type: "run-attempt.created",
      payload: {
        id: attemptId,
        runId,
        attemptOrdinal: 1,
        rootNodeId: nodeId,
        providerInstanceId,
        providerThreadId,
        providerTurnId,
        reason: "initial",
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    },
    {
      ...common,
      id: EventId.make("control:turn"),
      type: "provider-turn.updated",
      payload: {
        id: providerTurnId,
        providerThreadId,
        nodeId,
        runAttemptId: attemptId,
        nativeTurnRef: { driver, nativeId: "native-control-turn", strength: "strong" },
        ordinal: 1,
        status: "running",
        startedAt: now,
        completedAt: null,
      },
    },
    {
      ...common,
      id: EventId.make("control:message"),
      type: "message.updated",
      payload: {
        id: messageId,
        threadId,
        runId,
        nodeId,
        role: "user",
        text: "Use the smaller fix.",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: now,
        updatedAt: now,
      },
    },
    {
      ...common,
      id: EventId.make("control:request"),
      type: "runtime-request.updated",
      payload: {
        id: requestId,
        nodeId,
        providerTurnId,
        nativeRequestRef: null,
        kind: "command",
        status: "resolved",
        responseCapability: { type: "live", providerSessionId },
        createdAt: now,
        resolvedAt: now,
      },
    },
  ];
}

const storageCases = (["sqlite", "memory"] as const).map((storage) => ({
  storage,
  storeLayer:
    storage === "sqlite"
      ? ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))
      : ProjectionStore.layerMemory,
}));

it.effect.each(storageCases)(
  "$storage: finds the active root turn without an attempt reverse link",
  ({ storeLayer }) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const events = fixtureEvents(now).map((event) =>
        event.type === "run-attempt.created"
          ? { ...event, payload: { ...event.payload, providerTurnId: null } }
          : event,
      );
      yield* Effect.forEach(events, (event) => store.apply(event), { discard: true });
      const running = yield* store.getRunningTurnContext(threadId);
      assert.equal(running.providerTurn?.id, providerTurnId);
      const turnEvent = events.find((event) => event.type === "provider-turn.updated")!;
      yield* store.apply({
        ...turnEvent,
        payload: { ...turnEvent.payload, status: "completed", completedAt: now },
      });
      assert.isUndefined((yield* store.getRunningTurnContext(threadId)).providerTurn);
    }).pipe(Effect.provide(storeLayer)),
);
it.effect.each(storageCases)(
  "$storage: controls and replies read only their exact durable targets",
  ({ storage, storeLayer }) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const events = fixtureEvents(now);
      yield* Effect.forEach(events, (event) => store.apply(event), { discard: true });
      if (storage === "sqlite") {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json)
        VALUES ('message:unrelated-obsolete', ${threadId}, ${runId}, ${nodeId}, 'assistant', 0,
          ${DateTime.formatIso(now)}, ${DateTime.formatIso(now)}, '{"obsolete":"transcript"}')`;
        assert.equal((yield* Effect.exit(store.getThreadProjection(threadId)))._tag, "Failure");
        const queryPlan = yield* sql<{ detail: string }>`EXPLAIN QUERY PLAN
          SELECT payload_json FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId} AND node_id = ${nodeId}
            AND type IN ('approval_request', 'user_input_request')
            AND json_extract(payload_json, '$.requestId') = ${requestId}
          ORDER BY ordinal ASC LIMIT 1`;
        assert.isTrue(queryPlan.some((row) => row.detail.includes("turn_items_node_ordinal_idx")));
      }
      const running = yield* store.getRunningTurnContext(threadId);
      assert.equal(running.run?.id, runId);
      assert.equal(running.providerThread?.id, providerThreadId);
      assert.equal(running.providerTurn?.id, providerTurnId);
      const providerContext = yield* store.getThreadProviderContext(threadId, providerInstanceId);
      assert.equal(providerContext.thread.id, threadId);
      assert.deepEqual(
        providerContext.providerThreads.map((thread) => thread.id),
        [providerThreadId],
      );
      const responseContext = yield* store.getRuntimeResponseContext(threadId, requestId);
      assert.equal(responseContext.request?.id, requestId);
      const target = { providerThreadId, providerTurnId, attemptId, messageId };
      const context = yield* store.getProviderControlContext(threadId, target);
      assert.equal(context.providerThread?.id, providerThreadId);
      assert.equal(context.providerTurn?.id, providerTurnId);
      assert.equal(context.attempt?.id, attemptId);
      assert.equal(context.message?.text, "Use the smaller fix.");
      assert.equal(context.run?.id, runId);
      assert.equal((yield* store.getRuntimeRequest(threadId, requestId))?.status, "resolved");
      assert.isUndefined(
        yield* store.getRuntimeRequest(threadId, RuntimeRequestId.make("request:missing")),
      );
      const absent = yield* store.getProviderControlContext(threadId, {
        providerThreadId: ProviderThreadId.make("provider-thread:missing"),
        providerTurnId: ProviderTurnId.make("provider-turn:missing"),
      });
      assert.isUndefined(absent.providerThread);
      assert.isUndefined(absent.providerTurn);
      const missingThread = yield* store
        .getRuntimeRequest(ThreadId.make("thread:missing"), requestId)
        .pipe(Effect.flip);
      assert.instanceOf(missingThread, ProjectionStore.ProjectionStoreThreadNotFoundError);

      const calls: string[] = [];
      const layerSessions = Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({
        get: () =>
          Effect.succeed(
            Option.some({
              interruptTurn: () =>
                Effect.sync(() => {
                  calls.push("interrupt");
                }),
              steerTurn: (input: { message: { text: string }; runId: RunId }) =>
                Effect.sync(() => {
                  assert.equal(input.runId, runId);
                  calls.push(input.message.text);
                }),
              respondToRuntimeRequest: () =>
                Effect.sync(() => {
                  calls.push("reply");
                }),
            } as never),
          ),
      });
      yield* Effect.gen(function* () {
        const control = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
        const reply = yield* RuntimeRequestService.RuntimeRequestServiceV2;
        yield* control.interrupt({ threadId, providerThreadId, providerTurnId, providerSessionId });
        yield* control.steer({
          threadId,
          providerThreadId,
          providerTurnId,
          providerSessionId,
          messageId,
        });
        yield* reply.respond({ threadId, providerSessionId, requestId, decision: "accept" });
        assert.deepEqual(calls, ["interrupt", "Use the smaller fix.", "reply"]);
        const wrongSession = ProviderSessionId.make("session:wrong");
        assert.equal(
          (yield* Effect.exit(
            control.interrupt({
              threadId,
              providerThreadId,
              providerTurnId,
              providerSessionId: wrongSession,
            }),
          ))._tag,
          "Failure",
        );
        assert.equal(
          (yield* Effect.exit(
            reply.respond({
              threadId,
              providerSessionId: wrongSession,
              requestId,
              decision: "accept",
            }),
          ))._tag,
          "Failure",
        );
        assert.lengthOf(calls, 3);
        const turn = context.providerTurn!;
        yield* store.apply({
          id: EventId.make("control:turn-completed"),
          type: "provider-turn.updated",
          threadId,
          occurredAt: now,
          payload: { ...turn, status: "completed", completedAt: now },
        });
        // A settled turn's Stop still reaches the adapter, which alone knows
        // whether it runs background work for the thread.
        yield* control.interrupt({ threadId, providerThreadId, providerTurnId, providerSessionId });
        assert.deepEqual(calls, ["interrupt", "Use the smaller fix.", "reply", "interrupt"]);
      }).pipe(
        Effect.provide(
          Layer.merge(ProviderTurnControlService.layer, RuntimeRequestService.layer).pipe(
            Layer.provide(layerSessions),
          ),
        ),
      );
    }).pipe(Effect.provide(Layer.merge(storeLayer, SqlitePersistence.layerMemory))),
);

it.effect.each(storageCases)(
  "$storage: deletion keeps the attempt linking a live turn to a run until the run ends",
  ({ storeLayer }) =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const events = fixtureEvents(now);
      yield* Effect.forEach(events, (event) => store.apply(event), { discard: true });
      const attempt = events.find((event) => event.type === "run-attempt.created")!;
      yield* store.apply({
        ...attempt,
        type: "run-attempt.updated",
        payload: { ...attempt.payload, status: "completed", completedAt: now },
      });
      const active = yield* store.getThreadRecords(threadId, ...threadDeletionRecords);
      assert.equal(active.attempts[0]?.id, active.providerTurns[0]?.runAttemptId);
      assert.equal(active.attempts[0]?.runId, runId);
      const run = events.find((event) => event.type === "run.created")!;
      yield* store.apply({
        ...run,
        type: "run.updated",
        payload: { ...run.payload, status: "completed", completedAt: now },
      });
      const finished = yield* store.getThreadRecords(threadId, ...threadDeletionRecords);
      assert.isEmpty(finished.attempts);
      assert.isEmpty(finished.runs);
    }).pipe(Effect.provide(storeLayer)),
);

it.effect(
  "a rewind skips earlier snapshots but keeps turns, prior undos and cleanup after restart",
  () =>
    Effect.gen(function* () {
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const events = fixtureEvents(now);
      yield* Effect.forEach(events, (event) => store.apply(event), { discard: true });
      const run = events.find((event) => event.type === "run.created")!;
      const checkpointId = CheckpointId.make("keep-3");
      for (const ordinal of [1, 2, 3, 4]) {
        const id = ordinal === 1 ? runId : RunId.make(`rewind-${ordinal}`);
        yield* store.apply({
          ...run,
          type: "run.updated",
          payload: {
            ...run.payload,
            id,
            ordinal,
            activeAttemptId: ordinal === 1 ? attemptId : null,
            status: ordinal === 2 ? "rolled_back" : "completed",
            completedAt: now,
          },
        });
        yield* store.apply({
          id: EventId.make(`checkpoint-${ordinal}`),
          type: "checkpoint.captured",
          threadId,
          occurredAt: now,
          payload: {
            id: CheckpointId.make(`keep-${ordinal}`),
            threadId,
            scopeId: CheckpointScopeId.make("root"),
            runId: id,
            nodeId,
            parentCheckpointId: null,
            ordinalWithinScope: ordinal,
            appRunOrdinal: ordinal,
            ref: CheckpointRef.make(`refs/t3/rewind-${ordinal}`),
            status: ordinal === 4 ? "stale" : "ready",
            files: [],
            capturedAt: now,
          },
        });
      }
      yield* sql`UPDATE orchestration_v2_projection_checkpoints SET payload_json = '{}' WHERE checkpoint_id = 'keep-1'`;
      const fields = [
        "runs",
        "attempts",
        "providerThreads",
        "providerTurns",
        "checkpoints",
      ] as const;
      const asked = yield* store.getThreadRecords(threadId, fields, {
        rollback: { checkpointId, phase: "request" },
      });
      assert.deepEqual(
        asked.checkpoints.map((c) => c.id),
        [checkpointId],
      );
      const current = yield* store.getThreadRecords(threadId, fields, {
        rollback: { checkpointId, phase: "execute" },
      });
      assert.deepEqual(
        current.runs.map((r) => r.ordinal),
        [2, 3, 4],
      );
      assert.deepEqual(
        current.checkpoints.map((c) => c.status),
        ["ready", "stale"],
      );
      assert.equal(current.providerTurns[0]?.id, providerTurnId);
      const session = events.find((event) => event.type === "provider-thread.updated")!;
      yield* store.apply({
        ...session,
        payload: {
          ...session.payload,
          id: ProviderThreadId.make("other-session"),
          nativeThreadRef: null,
        },
      });
      const switched = yield* store.getThreadRecords(threadId, fields, {
        rollback: { checkpointId, phase: "execute" },
      });
      assert.deepEqual(
        switched.runs.map((r) => r.ordinal),
        [1, 2, 3, 4],
      );
      assert.equal(switched.attempts[0]?.id, attemptId);
      // A baseline can follow an earlier checkpoint that is undone with it.
      yield* sql`DELETE FROM orchestration_v2_projection_checkpoints WHERE checkpoint_id = 'keep-1'`;
      yield* sql`UPDATE orchestration_v2_projection_checkpoints SET app_run_ordinal = NULL,
        payload_json = json_set(payload_json, '$.appRunOrdinal', NULL) WHERE checkpoint_id = 'keep-3'`;
      const baseline = yield* store.getThreadRecords(threadId, fields, {
        rollback: { checkpointId: CheckpointId.make("keep-3"), phase: "execute" },
      });
      assert.deepEqual(
        baseline.checkpoints.map((c) => c.ordinalWithinScope),
        [2, 3, 4],
      );
    }).pipe(
      Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
    ),
);

it.effect("a fork reads the chosen run and its native turn even if other history is damaged", () =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const now = yield* DateTime.now;
    const events = fixtureEvents(now);
    const original = events.find((event) => event.type === "run.created")!;
    yield* Effect.forEach(events, (event) => store.apply(event), { discard: true });
    const stable = {
      ...original.payload,
      status: "completed" as const,
      completedAt: now,
      checkpointId: CheckpointId.make("stable"),
    };
    yield* store.apply({ ...original, type: "run.updated", payload: stable });
    yield* store.apply({
      id: EventId.make("stable-checkpoint"),
      type: "checkpoint.captured",
      threadId,
      occurredAt: now,
      payload: {
        id: stable.checkpointId,
        threadId,
        scopeId: CheckpointScopeId.make("root"),
        runId,
        nodeId,
        parentCheckpointId: null,
        ordinalWithinScope: 1,
        appRunOrdinal: 1,
        ref: CheckpointRef.make("refs/t3/stable"),
        status: "ready",
        files: [],
        capturedAt: now,
      },
    });
    const other = RunId.make("other");
    yield* store.apply({
      ...original,
      id: EventId.make("newer"),
      payload: { ...stable, id: other, ordinal: 2, checkpointId: null, activeAttemptId: null },
    });
    // The last finished run without a checkpoint isn't the latest stable answer.
    yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{}' WHERE run_id = ${other}`;
    for (const forkSource of [
      { type: "latest_stable" },
      { type: "run", runId },
      { type: "checkpoint", checkpointId: stable.checkpointId },
    ] as const) {
      const records = yield* store.getThreadRecords(
        threadId,
        ["runs", "checkpoints", "providerThreads", "attempts", "providerTurns"],
        { forkSource },
      );
      if (forkSource.type === "checkpoint") assert.equal(records.checkpoints[0]?.runId, runId);
      assert.deepEqual(
        records.runs.map((run) => run.id),
        [runId],
      );
      assert.equal(records.providerThreads[0]?.id, providerThreadId);
      assert.equal(records.providerTurns[0]?.nativeTurnRef?.nativeId, "native-control-turn");
    }
  }).pipe(
    Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory))),
  ),
);
