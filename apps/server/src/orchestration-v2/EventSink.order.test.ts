import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CommandId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ProviderStorageRetry } from "../persistence/retrySqliteFull.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { makeHealthEventFilter } from "./ProviderHealthReactor.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const makeMemoryPersistenceLayer = () =>
  EventSink.layer.pipe(
    Layer.provideMerge(EventStore.layerFromOrchestrationEventStore),
    Layer.provideMerge(ProjectionStore.layer),
    Layer.provideMerge(OrchestrationEventStore.layer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(NodeServices.layer),
  );

const BASE_TIME = DateTime.makeUnsafe("2026-12-23T19:00:00Z");

const threadCreatedEvent = (threadId: ThreadId): OrchestrationV2DomainEvent => {
  const payload: OrchestrationV2AppThread = {
    id: threadId,
    projectId: ProjectId.make("project-throughput"),
    title: `Thread ${threadId}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: BASE_TIME,
    deletedAt: null,
  };
  return {
    id: EventId.make(`created:${threadId}`),
    type: "thread.created",
    threadId,
    occurredAt: BASE_TIME,
    payload,
  };
};

const turnItemEvent = (input: {
  readonly eventId: string;
  readonly threadId: ThreadId;
  readonly itemId: string;
  readonly ordinal: number;
  readonly text: string;
  readonly status?: "running" | "interrupted";
}): OrchestrationV2DomainEvent => {
  const payload: OrchestrationV2TurnItem = {
    id: TurnItemId.make(input.itemId),
    threadId: input.threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: input.status ?? "running",
    title: null,
    startedAt: BASE_TIME,
    completedAt: null,
    updatedAt: BASE_TIME,
    type: "assistant_message",
    messageId: `msg:${input.itemId}` as never,
    text: input.text,
    streaming: true,
  };
  return {
    id: EventId.make(input.eventId),
    type: "turn-item.updated",
    threadId: input.threadId,
    occurredAt: BASE_TIME,
    payload,
  };
};

const heldWriter = Effect.fnUntraced(function* () {
  const sql = yield* SqlClient.SqlClient;
  const holding = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  yield* Effect.forkChild(
    sql.withTransaction(
      Deferred.succeed(holding, undefined).pipe(Effect.andThen(Deferred.await(release))),
    ),
    { startImmediately: true },
  );
  yield* Deferred.await(holding);
  return Deferred.succeed(release, undefined);
});

const id = ThreadId.make("a");
const chunk = (eventId: string, itemId = "same", status?: "interrupted") =>
  turnItemEvent({
    eventId,
    itemId,
    threadId: id,
    ordinal: 1,
    text: eventId,
    ...(status ? { status } : {}),
  });
const fork = <A, E, R>(e: Effect.Effect<A, E, R>) =>
  Effect.forkChild(e, { startImmediately: true });
const setup = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const sql = yield* SqlClient.SqlClient;
  yield* sink.write({ events: [threadCreatedEvent(id)] });
  return { sink, sql };
});
const listen = (sink: EventSink.EventSinkV2Shape) =>
  Effect.gen(function* () {
    const events = yield* Queue.unbounded<string>();
    yield* fork(sink.stream().pipe(Stream.runForEach((s) => Queue.offer(events, s.event.id))));
    assert.equal(yield* Queue.take(events), "created:a");
    return events;
  });

it.live("work added to a write rolls back with it, and nothing is announced", () =>
  Effect.gen(function* () {
    const { sink, sql } = yield* setup;
    const seen = yield* listen(sink);
    const failed = yield* sink
      .write({
        events: [chunk("phantom")],
        prepareEvents: Effect.gen(function* () {
          yield* sql`INSERT INTO orchestration_v2_turn_item_positions VALUES ('a','same',7)`;
          return yield* Effect.fail("abort");
        }),
      })
      .pipe(Effect.exit);
    assert.isTrue(Exit.isFailure(failed));
    const real = yield* sink.write({ events: [chunk("real")] });
    const [row] = yield* sql`SELECT ordinal FROM orchestration_v2_projection_turn_items`;
    assert.deepEqual(
      { sequence: real[0]!.sequence, ordinal: row?.ordinal, first: yield* Queue.take(seen) },
      { sequence: 2, ordinal: 1, first: "real" },
    );
  }).pipe(Effect.provide(makeMemoryPersistenceLayer())),
);

it.live("positions learned under an outer rollback must not be reused", () =>
  Effect.gen(function* () {
    const { sink, sql } = yield* setup;
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sink.write({ events: [chunk("first")] });
          yield* sink.write({ events: [chunk("second")] });
          return yield* Effect.fail("abort");
        }),
      )
      .pipe(Effect.ignore);
    yield* sink.write({ events: [chunk("new", "other"), chunk("reuse")] });
    const rows =
      yield* sql`SELECT turn_item_id, ordinal FROM orchestration_v2_projection_turn_items ORDER BY turn_item_id`;
    assert.deepEqual(
      rows.map((r) => [r.turn_item_id, r.ordinal]),
      [
        ["other", 1],
        ["same", 2],
      ],
    );
  }).pipe(Effect.provide(makeMemoryPersistenceLayer())),
);

it.live("a rejected receipt must observe the earlier queued append", () =>
  Effect.gen(function* () {
    const { sink } = yield* setup;
    const release = yield* heldWriter();
    const first = yield* fork(sink.write({ events: [chunk("one")] }));
    const group = yield* fork(sink.write({ events: [chunk("two")] }));
    const queued = yield* fork(sink.write({ events: [chunk("three")] }));
    const rejection = yield* fork(
      sink.commitRejectedCommand({
        commandId: CommandId.make("reject"),
        threadId: id,
        commandType: "run.interrupt",
        rejectedAt: BASE_TIME,
        error: "invalid",
      }),
    );
    yield* release;
    yield* Fiber.join(first);
    yield* Fiber.join(group);
    const third = (yield* Fiber.join(queued))[0]!;
    assert.equal((yield* Fiber.join(rejection)).resultSequence, third.sequence);
  }).pipe(Effect.provide(makeMemoryPersistenceLayer())),
);

const wrapped = (wrap: (s: EventStore.EventStoreV2Shape) => EventStore.EventStoreV2Shape) =>
  EventSink.layer.pipe(
    Layer.provideMerge(
      Layer.effect(EventStore.EventStoreV2, Effect.map(EventStore.EventStoreV2, wrap)).pipe(
        Layer.provide(EventStore.layerFromOrchestrationEventStore),
      ),
    ),
    Layer.provideMerge(ProjectionStore.layer),
    Layer.provideMerge(OrchestrationEventStore.layer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(NodeServices.layer),
  );

it.live("replay overlap must not consume the first provider health update", () => {
  const reading = Deferred.makeUnsafe<void>();
  const resume = Deferred.makeUnsafe<void>();
  const layer = wrapped((store) => ({
    ...store,
    latestSequence: (input) =>
      Deferred.succeed(reading, undefined).pipe(
        Effect.andThen(Deferred.await(resume)),
        Effect.andThen(store.latestSequence(input)),
      ),
  }));
  return Effect.gen(function* () {
    const { sink } = yield* setup;
    const seen = yield* Queue.unbounded<string>();
    const filter = makeHealthEventFilter(() => 1);
    const checks: string[] = [];
    yield* fork(
      sink
        .stream({
          afterSequence: 1,
          eventTypes: ["turn-item.updated", "thread.created"],
          filter: (e) => {
            checks.push(e.id);
            return filter(e);
          },
        })
        .pipe(Stream.runForEach((s) => Queue.offer(seen, s.event.id))),
    );
    yield* Deferred.await(reading);
    const output = { ...chunk("output"), providerInstanceId: ProviderInstanceId.make("codex") };
    yield* sink.write({ events: [output, threadCreatedEvent(ThreadId.make("barrier"))] });
    yield* Deferred.succeed(resume, undefined);
    assert.deepEqual(
      { first: yield* Queue.take(seen), checks },
      { first: "output", checks: ["output", "created:barrier"] },
    );
  }).pipe(Effect.provide(layer));
});

it.live("a throwing live predicate must not fail committed siblings or skip healthy viewers", () =>
  Effect.gen(function* () {
    const { sink, sql } = yield* setup;
    const armed = yield* Deferred.make<void>();
    yield* fork(
      sink
        .stream({
          eventTypes: ["thread.created", "turn-item.updated"],
          filter: (e) => {
            if (e.id === "broken") throw Error("subscriber defect");
            return true;
          },
        })
        .pipe(
          Stream.runForEach(() => Deferred.succeed(armed, undefined)),
          Effect.exit,
        ),
    );
    yield* Deferred.await(armed);
    const view = yield* Queue.unbounded<string>();
    yield* fork(
      sink.stream({ threadId: id }).pipe(Stream.runForEach((s) => Queue.offer(view, s.event.id))),
    );
    assert.equal(yield* Queue.take(view), "created:a");
    const release = yield* heldWriter();
    const writes = [];
    for (const event of ["one", "two", "broken", "sibling"])
      writes.push(yield* fork(sink.write({ events: [chunk(event)] }).pipe(Effect.exit)));
    yield* release;
    const results = yield* Effect.forEach(writes, (f) => Fiber.join(f));
    const rows =
      yield* sql`SELECT event_id FROM orchestration_events WHERE sequence>1 ORDER BY sequence`;
    yield* sink.write({ events: [chunk("barrier")] });
    const received: string[] = [];
    while (received.at(-1) !== "barrier") received.push(yield* Queue.take(view));
    const ids = ["one", "two", "broken", "sibling"];
    assert.deepEqual(
      { database: rows.map((r) => r.event_id), exits: results.map((x) => x._tag), received },
      { database: ids, exits: ids.map(() => "Success"), received: [...ids, "barrier"] },
    );
  }).pipe(Effect.provide(makeMemoryPersistenceLayer())),
);

it.effect.each([5, 13])("retry %i cannot overwrite a later stop", (errcode) => {
  const failed = Deferred.makeUnsafe<void>();
  let fail = true;
  const layer = wrapped((store) => ({
    ...store,
    append: (input) => {
      if (fail && input.events[0]?.id === "running") {
        fail = false;
        return Deferred.succeed(failed, undefined).pipe(
          Effect.andThen(
            Effect.fail(
              new EventStore.EventStoreAppendEventsError({ eventCount: 1, cause: { errcode } }),
            ),
          ),
        );
      }
      return store.append(input);
    },
  }));
  return Effect.gen(function* () {
    const { sink, sql } = yield* setup;
    const seen = yield* listen(sink);
    const running = yield* fork(
      sink
        .write({ events: [chunk("running")] })
        .pipe(Effect.provideService(ProviderStorageRetry, "bounded")),
    );
    yield* Deferred.await(failed);
    const stop = yield* fork(
      sink.writeWithEffects({ events: [chunk("stop", "same", "interrupted")], effects: [] }),
    );
    yield* TestClock.adjust("2 seconds");
    yield* Fiber.join(running);
    yield* Fiber.join(stop);
    const [row] = yield* sql`SELECT status FROM orchestration_v2_projection_turn_items`;
    assert.deepEqual(
      [yield* Queue.take(seen), yield* Queue.take(seen), row?.status],
      ["running", "stop", "interrupted"],
    );
  }).pipe(Effect.provide(layer));
});

it.live("JSON encoding errors stay in the write error channel", () =>
  Effect.gen(function* () {
    const { sink } = yield* setup;
    const e = chunk("bad-json");
    if (e.type !== "turn-item.updated" || e.payload.type !== "assistant_message")
      throw Error("fixture");
    const exit = yield* sink
      .write({
        events: [
          {
            ...e,
            payload: {
              ...e.payload,
              type: "dynamic_tool",
              toolName: "inspect",
              input: { bytes: 1n },
            },
          },
        ],
      })
      .pipe(Effect.exit);
    const reason = Exit.isFailure(exit) ? exit.cause.reasons[0] : undefined;
    assert.equal(
      reason?._tag,
      "Fail",
      reason?._tag === "Die" ? String(reason.defect) : "unexpected exit",
    );
  }).pipe(Effect.provide(makeMemoryPersistenceLayer())),
);

it.live("a queued running update retried outside its group must not land after Stop", () => {
  let failures = 0;
  const layer = wrapped((store) => ({
    ...store,
    append: (input) => {
      if (input.events[0]?.id === "running" && failures < 2) {
        failures++;
        return Effect.fail(
          new EventStore.EventStoreAppendEventsError({ eventCount: 1, cause: { errcode: 5 } }),
        );
      }
      return store.append(input);
    },
  }));
  return Effect.gen(function* () {
    const { sink, sql } = yield* setup;
    const release = yield* heldWriter();
    const first = yield* fork(sink.write({ events: [chunk("first")] }));
    const second = yield* fork(sink.write({ events: [chunk("second")] }));
    const running = yield* fork(
      sink
        .write({ events: [chunk("running")] })
        .pipe(Effect.provideService(ProviderStorageRetry, "bounded")),
    );
    const other = yield* fork(sink.write({ events: [chunk("other", "other")] }));
    const stop = yield* fork(
      sink.writeWithEffects({ events: [chunk("stop", "same", "interrupted")], effects: [] }),
    );
    yield* release;
    for (const f of [first, second, running, other, stop]) yield* Fiber.join(f);
    assert.equal(failures, 2);
    const rows =
      yield* sql`SELECT event_id FROM orchestration_events WHERE sequence>3 ORDER BY sequence`;
    assert.deepEqual(
      rows.map((r) => r.event_id),
      ["running", "other", "stop"],
    );
  }).pipe(Effect.provide(layer));
});

it.live("a queued acceptance must win over a later rejection of the same command", () =>
  Effect.gen(function* () {
    const { sink } = yield* setup;
    const release = yield* heldWriter();
    const first = yield* fork(sink.write({ events: [chunk("first")] }));
    const second = yield* fork(sink.write({ events: [chunk("second")] }));
    const cmd = { commandId: CommandId.make("race"), threadId: id, commandType: "run.interrupt" };
    const accept = yield* fork(
      sink.commitCommand({
        ...cmd,
        acceptedAt: BASE_TIME,
        events: [chunk("stop", "same", "interrupted")],
        effects: [],
      }),
    );
    const reject = yield* fork(
      sink.commitRejectedCommand({ ...cmd, rejectedAt: BASE_TIME, error: "late" }),
    );
    yield* release;
    yield* Fiber.join(first);
    yield* Fiber.join(second);
    const result = yield* Fiber.join(accept);
    assert.deepEqual(
      [result.committed, result.receipt.status, (yield* Fiber.join(reject)).status],
      [true, "accepted", "accepted"],
    );
  }).pipe(Effect.provide(makeMemoryPersistenceLayer())),
);

it.effect("nested FULL backoff must not pin the only writer", () => {
  let failures = 0;
  const layer = wrapped((store) => ({
    ...store,
    append: (input) => {
      if (input.events[0]?.id === "full" && failures < 2) {
        failures++;
        return Effect.fail(
          new EventStore.EventStoreAppendEventsError({ eventCount: 1, cause: { errcode: 13 } }),
        );
      }
      return store.append(input);
    },
  }));
  return Effect.gen(function* () {
    const { sink, sql } = yield* setup;
    const owner = yield* fork(
      sql.withTransaction(sink.write({ events: [chunk("full")] })).pipe(Effect.exit),
    );
    assert.equal(failures, 1);
    const probe = yield* fork(sql`SELECT 1`);
    yield* TestClock.adjust("2 seconds");
    const waiting = probe.pollUnsafe() === undefined;
    yield* TestClock.adjust("2 seconds");
    yield* Fiber.join(owner);
    yield* Fiber.join(probe);
    assert.isFalse(waiting);
  }).pipe(Effect.provide(layer));
});

it.live("closing SQL while writes queue resolves every caller", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const ctx = yield* Layer.buildWithScope(makeMemoryPersistenceLayer(), scope);
    yield* Effect.gen(function* () {
      const { sink } = yield* setup;
      const release = yield* heldWriter();
      const calls = [];
      for (const name of ["a", "b", "c"])
        calls.push(yield* fork(sink.write({ events: [chunk(name)] })));
      calls.push(yield* fork(sink.writeWithEffects({ events: [chunk("stop")], effects: [] })));
      yield* Scope.close(scope, Exit.void);
      yield* release;
      for (const f of calls) assert.isTrue(Exit.isFailure(yield* Fiber.await(f)));
    }).pipe(Effect.provideContext(ctx));
  }),
);

it.live(
  "200 waiters, interrupted turn, interrupted queued write, bad write, and mixed methods",
  () =>
    Effect.gen(function* () {
      const { sink, sql } = yield* setup;
      const seen = yield* listen(sink);
      const release = yield* heldWriter();
      const calls = [];
      const expected = [];
      for (let i = 0; i < 200; i++) {
        const event = chunk(i === 64 ? "created:a" : "queue" + i);
        const op =
          i % 5 === 3
            ? sink.writeWithEffects({ events: [event], effects: [] })
            : sink.write({ events: [event] });
        calls.push(yield* fork(op));
        if (i !== 64 && i !== 3 && i !== 4) expected.push(event.id);
      }
      yield* Fiber.interrupt(calls[3]!);
      yield* Fiber.interrupt(calls[4]!);
      yield* release;
      for (const [i, call] of calls.entries())
        assert.equal(Exit.isFailure(yield* Fiber.await(call)), [3, 4, 64].includes(i));
      const rows =
        yield* sql`SELECT event_id FROM orchestration_events WHERE sequence>1 ORDER BY sequence`;
      assert.deepEqual(
        rows.map((r) => r.event_id),
        expected,
      );
      assert.deepEqual(yield* Effect.forEach(expected, () => Queue.take(seen)), expected);
    }).pipe(Effect.provide(makeMemoryPersistenceLayer())),
);

it.live("a caller interrupted during a shared save waits until that save is over", () => {
  const entered = Deferred.makeUnsafe<void>(),
    go = Deferred.makeUnsafe<void>();
  const layer = wrapped((store) => ({
    ...store,
    append: (input) =>
      input.events[0]?.id === "pause"
        ? Deferred.succeed(entered, undefined).pipe(
            Effect.andThen(Deferred.await(go)),
            Effect.andThen(store.append(input)),
          )
        : store.append(input),
  }));
  return Effect.gen(function* () {
    const { sink } = yield* setup;
    const release = yield* heldWriter();
    const first = yield* fork(sink.write({ events: [chunk("first")] }));
    const queued = yield* fork(sink.write({ events: [chunk("pause")] }));
    const sibling = yield* fork(sink.write({ events: [chunk("sibling", "other")] }));
    yield* release;
    yield* Deferred.await(entered);
    // "pause" saves for both, so the sibling's write may still land.
    const cancel = yield* fork(Fiber.interrupt(sibling));
    yield* Effect.yieldNow;
    const early = cancel.pollUnsafe() !== undefined;
    yield* Deferred.succeed(go, undefined);
    yield* Fiber.join(cancel);
    yield* Fiber.join(first);
    yield* Fiber.join(queued);
    assert.isFalse(early);
    assert.equal(yield* sink.latestSequence(), 4);
  }).pipe(Effect.provide(layer));
});

it.effect("transaction owner can finish interrupting a dequeued writer", () =>
  Effect.gen(function* () {
    const { sink, sql } = yield* setup;
    const holding = yield* Deferred.make<void>();
    const cancel = yield* Deferred.make<Effect.Effect<void>>();
    const cancelling = yield* Deferred.make<void>();
    const owner = yield* fork(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* Deferred.succeed(holding, undefined);
          const stop = yield* Deferred.await(cancel);
          yield* stop;
        }),
      ),
    );
    yield* Deferred.await(holding);
    const direct = yield* fork(sink.write({ events: [chunk("one")] }));
    const grouped = yield* fork(sink.write({ events: [chunk("two")] }));
    yield* Deferred.succeed(
      cancel,
      Deferred.succeed(cancelling, undefined).pipe(Effect.andThen(Fiber.interrupt(grouped))),
    );
    yield* Deferred.await(cancelling);
    yield* TestClock.adjust(0);
    const stuck = owner.pollUnsafe() === undefined && grouped.pollUnsafe() === undefined;
    // Break the cycle from outside, rolling back the lock owner's transaction.
    yield* Fiber.interrupt(owner);
    yield* Fiber.join(direct);
    yield* Fiber.await(grouped);
    const rows =
      yield* sql`SELECT event_id FROM orchestration_events WHERE sequence>1 ORDER BY sequence`;
    assert.deepEqual(
      { stuck, stored: rows.map((r) => r.event_id) },
      { stuck: false, stored: ["one"] },
    );
  }).pipe(Effect.provide(makeMemoryPersistenceLayer())),
);

it.live("positions are read again after someone else replaces them", () =>
  Effect.gen(function* () {
    const { sink, sql } = yield* setup;
    yield* sink.write({ events: [chunk("first"), chunk("warm")] });
    yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`DELETE FROM orchestration_v2_turn_item_positions WHERE thread_id='a'`;
        yield* sql`INSERT INTO orchestration_v2_turn_item_positions VALUES ('a','same',7)`;
      }),
    );
    yield* TurnItemPositionStore.positionsChanged(sql);
    yield* sink.write({ events: [chunk("reuse")] });
    const [row] =
      yield* sql`SELECT ordinal FROM orchestration_v2_projection_turn_items WHERE turn_item_id='same'`;
    assert.equal(row?.ordinal, 7);
  }).pipe(Effect.provide(makeMemoryPersistenceLayer())),
);

it.live("subscriber churn leaves the other sink and application subscriptions live", () =>
  Effect.gen(function* () {
    const { sink } = yield* setup;
    const app = yield* OrchestrationEventStore.OrchestrationEventStore;
    const watch = <E>(stream: Stream.Stream<{ readonly sequence: number }, E>) =>
      Effect.gen(function* () {
        const q = yield* Queue.unbounded<number>();
        const f = yield* fork(stream.pipe(Stream.runForEach((e) => Queue.offer(q, e.sequence))));
        assert.equal(yield* Queue.take(q), 1);
        return { q, f };
      });
    const domain = yield* watch(sink.stream());
    const application = yield* watch(app.streamApplicationEvents({ afterSequence: 0 }));
    for (let i = 0; i < 5; i++) {
      yield* Fiber.interrupt((yield* watch(sink.stream())).f);
      yield* Fiber.interrupt((yield* watch(app.streamApplicationEvents({ afterSequence: 0 }))).f);
      yield* sink.write({ events: [chunk("round" + i)] });
      assert.equal(yield* Queue.take(domain.q), i + 2);
      assert.equal(yield* Queue.take(application.q), i + 2);
    }
  }).pipe(Effect.provide(makeMemoryPersistenceLayer())),
);

it.live("a conditional turn sees the prior queued run and publishes between its neighbors", () =>
  Effect.gen(function* () {
    const { sink } = yield* setup;
    const seen = yield* listen(sink);
    const release = yield* heldWriter();
    const runId = RunId.make("r"),
      activeAttemptId = RunAttemptId.make("attempt");
    const instance = ProviderInstanceId.make("codex");
    const first = yield* fork(sink.write({ events: [chunk("first")] }));
    const group = yield* fork(sink.write({ events: [chunk("group")] }));
    const create = yield* fork(
      sink.write({
        events: [
          {
            type: "run.created",
            id: EventId.make("run"),
            threadId: id,
            runId,
            occurredAt: BASE_TIME,
            payload: {
              id: runId,
              threadId: id,
              ordinal: 1,
              providerInstanceId: instance,
              modelSelection: { instanceId: instance, model: "model" },
              providerThreadId: null,
              userMessageId: MessageId.make("message"),
              rootNodeId: NodeId.make("root"),
              activeAttemptId,
              status: "running",
              requestedAt: BASE_TIME,
              startedAt: BASE_TIME,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ],
      }),
    );
    const guard = yield* fork(
      sink.writeIfRunCurrent({
        threadId: id,
        runId,
        activeAttemptId,
        expectedStatus: "running",
        expectedRuntimeMode: "full-access",
        events: [chunk("guarded")],
      }),
    );
    // The chat was given another permission mode after this one was prepared.
    const otherMode = yield* fork(
      sink.writeIfRunCurrent({
        threadId: id,
        runId,
        activeAttemptId,
        expectedStatus: "running",
        expectedRuntimeMode: "approval-required",
        events: [chunk("other mode")],
      }),
    );
    const tail = yield* fork(sink.write({ events: [chunk("tail")] }));
    yield* release;
    yield* Fiber.join(first);
    yield* Fiber.join(group);
    yield* Fiber.join(create);
    assert.isTrue((yield* Fiber.join(guard)).committed);
    assert.isFalse((yield* Fiber.join(otherMode)).committed);
    yield* Fiber.join(tail);
    const expected = ["first", "group", "run", "guarded", "tail"];
    assert.deepEqual(yield* Effect.forEach(expected, () => Queue.take(seen)), expected);
  }).pipe(Effect.provide(makeMemoryPersistenceLayer())),
);

it.effect("a run that ends after the clock went back still counts as the last one", () =>
  Effect.gen(function* () {
    const { sink } = yield* setup;
    const sql = yield* SqlClient.SqlClient;
    const instance = ProviderInstanceId.make("codex");
    const at = (minutes: number) => DateTime.add(BASE_TIME, { minutes });
    const run = (ordinal: number, startedAt: DateTime.Utc) => ({
      id: RunId.make(`run-${ordinal}`),
      threadId: id,
      ordinal,
      providerInstanceId: instance,
      modelSelection: { instanceId: instance, model: "model" },
      providerThreadId: null,
      userMessageId: MessageId.make(`message-${ordinal}`),
      rootNodeId: NodeId.make(`root-${ordinal}`),
      activeAttemptId: null,
      status: "running" as const,
      requestedAt: startedAt,
      startedAt,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    });
    let events = 0;
    const save = (type: "run.created" | "run.updated", payload: OrchestrationV2Run) =>
      sink.write({
        events: [
          {
            type,
            id: EventId.make(`save-${events++}`),
            threadId: id,
            runId: payload.id,
            occurredAt: BASE_TIME,
            payload,
          },
        ],
      });
    const end = (started: ReturnType<typeof run>, completedAt: DateTime.Utc) =>
      save("run.updated", { ...started, status: "completed", completedAt });
    // Newest end first, as every reader of "the chat's last run" sorts them.
    const saved = sql<{ readonly payload: string }>`
      SELECT payload_json AS payload FROM orchestration_v2_projection_runs
      WHERE completed_at IS NOT NULL ORDER BY completed_at DESC, ordinal DESC
    `.pipe(
      Effect.map((rows) =>
        rows.map(({ payload }) => {
          const { id, startedAt, completedAt } = JSON.parse(payload);
          return { id, took: Date.parse(completedAt) - Date.parse(startedAt), completedAt };
        }),
      ),
    );
    const [held, before, after, open] = [
      run(1, at(-110)),
      run(2, at(0)),
      run(3, at(-119)),
      run(4, at(-100)),
    ];
    yield* Effect.forEach([held, before, after, open], (created) => save("run.created", created));

    yield* end(before, at(5));
    // The clock went back two hours: the next turn takes a minute, a message held longer two.
    yield* end(after, at(-118));
    yield* end(held, at(-108));
    const ends = [
      { id: "run-1", took: 120_000, completedAt: "2026-12-23T19:05:00.002Z" },
      { id: "run-3", took: 60_000, completedAt: "2026-12-23T19:05:00.001Z" },
      { id: "run-2", took: 300_000, completedAt: "2026-12-23T19:05:00.000Z" },
    ];
    assert.deepEqual(yield* saved, ends);

    // Saving a run again for another reason moves nothing.
    yield* save("run.updated", {
      ...before,
      status: "completed",
      completedAt: at(5),
      checkpointId: CheckpointId.make("checkpoint"),
    });
    assert.deepEqual(yield* saved, ends);

    // The clock has caught up: times are saved as they are.
    yield* end(open, at(20));
    assert.equal((yield* saved)[0]?.completedAt, "2026-12-23T19:20:00.000Z");
  }).pipe(Effect.provide(makeMemoryPersistenceLayer())),
);
