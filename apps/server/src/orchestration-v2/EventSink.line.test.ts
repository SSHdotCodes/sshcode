import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  CommandId,
  EventId,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Clock from "effect/Clock";
import * as Tracer from "effect/Tracer";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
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

const fault = (errcode: number) =>
  Effect.fail(new EventStore.EventStoreAppendEventsError({ eventCount: 1, cause: { errcode } }));
const bounded = Effect.provideService(ProviderStorageRetry, "bounded");

it.effect("bounded retains its original 8 attempts and 91 seconds", () => {
  const times: number[] = [];
  const layer = wrapped((store) => ({
    ...store,
    append: (input) =>
      input.events[0]?.id === "bad"
        ? Effect.gen(function* () {
            times.push(yield* Clock.currentTimeMillis);
            return yield* fault(10);
          })
        : store.append(input),
  }));
  return Effect.gen(function* () {
    const { sink } = yield* setup;
    const a = yield* fork(sink.write({ events: [chunk("bad")] }).pipe(bounded));
    yield* TestClock.adjust(100_000);
    assert.isTrue(Exit.isFailure(yield* Fiber.await(a)));
    assert.deepEqual(
      times.map((t) => t / 1000),
      [0, 1, 3, 7, 15, 31, 61, 91],
    );
  }).pipe(Effect.provide(layer));
});

it.effect.each(["none", "rejected"] as const)(
  "one non-retrying BUSY must not let Stop pass a short bounded retry (%s)",
  (prior) => {
    let failures = 0;
    const failed = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    const layer = wrapped((store) => ({
      ...store,
      append: (input) => {
        if (input.events[0]?.id === "default") return fault(5);
        if (input.events[0]?.id === "running" && failures++ === 0)
          return Deferred.succeed(failed, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(fault(5)),
          );
        return store.append(input);
      },
    }));
    return Effect.gen(function* () {
      const { sink, sql } = yield* setup;
      yield* sink.write({ events: [chunk("default")] }).pipe(Effect.ignore);
      if (prior === "rejected")
        yield* sink.commitRejectedCommand({
          commandId: CommandId.make("proof"),
          threadId: id,
          commandType: "run.interrupt",
          rejectedAt: BASE_TIME,
          error: "bad",
        });
      const a = yield* fork(sink.write({ events: [chunk("running")] }).pipe(bounded));
      yield* Deferred.await(failed);
      const b = yield* fork(
        sink.writeWithEffects({ events: [chunk("stop", "same", "interrupted")], effects: [] }),
      );
      yield* Deferred.succeed(release, undefined);
      yield* TestClock.adjust(5000);
      yield* Fiber.join(a);
      yield* Fiber.join(b);
      const rows =
        yield* sql`SELECT event_id FROM orchestration_events WHERE sequence>1 ORDER BY sequence`;
      const [row] = yield* sql`SELECT status FROM orchestration_v2_projection_turn_items`;
      assert.deepEqual(
        [rows.map((r) => r.event_id), row?.status],
        [["running", "stop"], "interrupted"],
      );
    }).pipe(Effect.provide(layer));
  },
);

it.effect("an owner can cancel the head waiting for its writer", () =>
  Effect.gen(function* () {
    const { sink, sql } = yield* setup;
    const acquired = yield* Deferred.make<void>();
    const cancel = yield* Deferred.make<Effect.Effect<void>>();
    const owner = yield* fork(
      sql.withTransaction(
        Effect.gen(function* () {
          yield* Deferred.succeed(acquired, undefined);
          const stop = yield* Deferred.await(cancel);
          yield* stop;
        }),
      ),
    );
    yield* Deferred.await(acquired);
    const a = yield* fork(sink.write({ events: [chunk("waiting")] }));
    yield* Deferred.succeed(cancel, Fiber.interrupt(a));
    yield* TestClock.adjust(0);
    const blocked = !owner.pollUnsafe() && !a.pollUnsafe();
    yield* Fiber.interrupt(owner);
    yield* Fiber.await(a);
    assert.isFalse(blocked);
  }).pipe(Effect.provide(makeMemoryPersistenceLayer())),
);

it.effect("failed group returns an unstarted sibling to the cancellable line", () => {
  const entered = Deferred.makeUnsafe<void>();
  const fail = Deferred.makeUnsafe<void>();
  let once = true;
  const layer = wrapped((store) => ({
    ...store,
    append: (input) => {
      if (once && input.events[0]?.id === "pause") {
        once = false;
        return Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(fail)),
          Effect.andThen(fault(19)),
        );
      }
      return store.append(input);
    },
  }));
  return Effect.gen(function* () {
    const { sink, sql } = yield* setup;
    const release = yield* heldWriter();
    const head = yield* fork(sink.write({ events: [chunk("head")] }));
    const a = yield* fork(sink.write({ events: [chunk("pause")] }));
    const b = yield* fork(sink.write({ events: [chunk("later")] }));
    yield* release;
    yield* Deferred.await(entered);
    const acquired = yield* Deferred.make<void>();
    const owner = yield* fork(
      sql.withTransaction(
        Deferred.succeed(acquired, undefined).pipe(Effect.andThen(Fiber.interrupt(b))),
      ),
    );
    yield* Deferred.succeed(fail, undefined);
    yield* Deferred.await(acquired);
    yield* TestClock.adjust(0);
    const stuck = !owner.pollUnsafe() && !a.pollUnsafe() && !b.pollUnsafe();
    yield* Fiber.interrupt(owner);
    yield* Fiber.join(head);
    yield* Fiber.join(a);
    yield* Fiber.await(b);
    assert.isFalse(stuck);
  }).pipe(Effect.provide(layer));
});

it.effect("an observer defect cannot silence healthy domain watchers", () => {
  let fail = false;
  const layer = wrapped((store) => ({
    ...store,
    publishCommitted: (events) =>
      fail ? Effect.die("downstream") : store.publishCommitted(events),
  }));
  return Effect.gen(function* () {
    const { sink } = yield* setup;
    const q = yield* listen(sink);
    fail = true;
    yield* sink.write({ events: [chunk("saved")] });
    fail = false;
    yield* sink.write({ events: [chunk("end")] });
    yield* TestClock.adjust(0);
    assert.deepEqual(yield* Queue.clear(q), ["saved", "end"]);
  }).pipe(Effect.provide(layer));
});

it.effect("a synchronous publish factory defect cannot fail a committed write", () => {
  const layer = wrapped((store) => ({
    ...store,
    publishCommitted: (events) => {
      if (events[0]?.sequence === 2) throw new Error("sync publish");
      return store.publishCommitted(events);
    },
  }));
  return Effect.gen(function* () {
    const { sink } = yield* setup;
    const result = yield* sink.write({ events: [chunk("saved")] }).pipe(Effect.exit);
    assert.deepEqual([result._tag, yield* sink.latestSequence()], ["Success", 2]);
  }).pipe(Effect.provide(layer));
});

it.live("1000 non-group waiters drain in order", () =>
  Effect.gen(function* () {
    const { sink, sql } = yield* setup;
    const release = yield* heldWriter();
    const calls = [];
    for (let i = 0; i < 1000; i++)
      calls.push(yield* fork(sink.writeWithEffects({ events: [chunk("n" + i)], effects: [] })));
    yield* release;
    for (const call of calls) yield* Fiber.join(call);
    const rows =
      yield* sql`SELECT event_id FROM orchestration_events WHERE sequence>1 ORDER BY sequence`;
    assert.deepEqual(
      rows.map((r) => r.event_id),
      calls.map((_, i) => "n" + i),
    );
  }).pipe(Effect.provide(makeMemoryPersistenceLayer())),
);

it.effect("a writer queued during rebuild sees the repaired position", () => {
  const entered = Deferred.makeUnsafe<void>();
  const resume = Deferred.makeUnsafe<void>();
  const layer = wrapped((store) => ({
    ...store,
    read: (input) =>
      Stream.unwrap(
        Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(resume)),
          Effect.as(store.read(input)),
        ),
      ),
  }));
  return Effect.gen(function* () {
    const { sink, sql } = yield* setup;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    yield* sink.write({ events: [chunk("init"), chunk("warm")] });
    // Simulate a position repaired from authoritative events.
    yield* sql`UPDATE orchestration_events SET payload_json=json_set(payload_json,'$.ordinal',7) WHERE event_type='turn-item.updated'`;
    const rebuild = yield* fork(maintenance.rebuild);
    yield* Deferred.await(entered);
    const f = yield* fork(sink.write({ events: [chunk("after")] }));
    yield* Deferred.succeed(resume, undefined);
    yield* Fiber.join(f);
    yield* Fiber.join(rebuild);
    const [pos] = yield* sql`SELECT ordinal FROM orchestration_v2_turn_item_positions`;
    const [item] = yield* sql`SELECT ordinal FROM orchestration_v2_projection_turn_items`;
    assert.deepEqual([pos?.ordinal, item?.ordinal], [7, 7]);
  }).pipe(Effect.provide(ProjectionMaintenance.layer.pipe(Layer.provideMerge(layer))));
});

it.effect("no-op guards do not restart global backoff on a full disk", () => {
  const layer = wrapped((store) => ({
    ...store,
    append: (input) => (input.events[0]?.id.startsWith("full") ? fault(13) : store.append(input)),
  }));
  return Effect.gen(function* () {
    const { sink } = yield* setup;
    const guard = () =>
      sink.writeIfRunCurrent({
        threadId: id,
        runId: RunId.make("missing"),
        activeAttemptId: RunAttemptId.make("gone"),
        expectedStatus: "running",
        events: [chunk("unused")],
      });
    const times: number[] = [];
    const pending: Array<Fiber.Fiber<unknown, unknown>> = [];
    for (let i = 0; i < 3; i++) {
      pending.push(yield* fork(sink.write({ events: [chunk("full" + i)] })));
      pending.push(
        yield* fork(
          guard().pipe(Effect.tap(() => Effect.map(Clock.currentTimeMillis, (t) => times.push(t)))),
        ),
      );
    }
    // Real event-loop turns between the steps, as a long line takes some.
    for (let second = 0; second < 10; second++) {
      yield* TestClock.adjust(1_000);
      yield* Effect.promise(() => new Promise((done) => setImmediate(done)));
    }
    for (const f of pending) yield* Fiber.interrupt(f);
    assert.deepEqual(times, [3000, 3000, 3000]);
  }).pipe(Effect.provide(layer));
});

it.effect.each(["default", "until_available"] as const)(
  "the %s writer is retained but can pass behind Stop after three attempts",
  (mode) => {
    const code = mode === "default" ? 13 : 10;
    let count = 0;
    const layer = wrapped((store) => ({
      ...store,
      append: (input) =>
        input.events[0]?.id === "running" && count++ < 3 ? fault(code) : store.append(input),
    }));
    return Effect.gen(function* () {
      const { sink, sql } = yield* setup;
      const a = yield* fork(
        sink
          .write({ events: [chunk("running")] })
          .pipe(Effect.provideService(ProviderStorageRetry, mode === "default" ? null : mode)),
      );
      const b = yield* fork(
        sink.writeWithEffects({ events: [chunk("stop", "same", "interrupted")], effects: [] }),
      );
      yield* TestClock.adjust(2999);
      assert.isUndefined(b.pollUnsafe());
      yield* TestClock.adjust(1);
      yield* Fiber.join(b);
      // Its waits go on as if it had kept its place.
      assert.isUndefined(a.pollUnsafe());
      yield* TestClock.adjust(4000);
      yield* Fiber.join(a);
      const rows =
        yield* sql`SELECT event_id FROM orchestration_events WHERE sequence>1 ORDER BY sequence`;
      assert.deepEqual(
        rows.map((r) => r.event_id),
        ["stop", "running"],
      );
    }).pipe(Effect.provide(layer));
  },
);

it.effect("a nested call inheriting the writer completes", () =>
  Effect.gen(function* () {
    const { sink } = yield* setup;
    yield* sink.write({
      events: [],
      prepareEvents: sink.write({ events: [chunk("inner")] }).pipe(Effect.as([chunk("outer")])),
    });
    assert.equal(yield* sink.latestSequence(), 3);
  }).pipe(Effect.provide(makeMemoryPersistenceLayer())),
);

it.effect("a write that waits shows it in its own trace", () =>
  Effect.gen(function* () {
    const { sink } = yield* setup;
    const release = yield* heldWriter();
    const head = yield* fork(sink.write({ events: [chunk("head")] }));
    const traces: string[][] = [[], []];
    const calls = [];
    for (const names of traces) {
      const tracer = Tracer.make({
        span: (opts) => {
          names.push(opts.name);
          return new Tracer.NativeSpan(opts);
        },
      });
      calls.push(
        yield* fork(
          sink.write({ events: [chunk("trace" + calls.length)] }).pipe(Effect.withTracer(tracer)),
        ),
      );
    }
    yield* release;
    yield* Fiber.join(head);
    for (const f of calls) yield* Fiber.join(f);
    assert.deepEqual(traces, [
      [
        "orchestrationV2.EventSink.waitForTurn",
        "orchestrationV2.EventSink.write",
        "orchestrationV2.EventSink.writeBatch",
        "sql.transaction",
      ],
      ["orchestrationV2.EventSink.waitForTurn"],
    ]);
  }).pipe(Effect.provide(makeMemoryPersistenceLayer())),
);

it.effect("a failing BEGIN before picking a group does not strand any turn", () =>
  Effect.gen(function* () {
    const { sink, sql } = yield* setup;
    const acquired = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const owner = yield* fork(
      sql.withTransaction(
        sql`PRAGMA query_only=ON`.pipe(
          Effect.andThen(Deferred.succeed(acquired, undefined)),
          Effect.andThen(Deferred.await(resume)),
        ),
      ),
    );
    yield* Deferred.await(acquired);
    const calls = [];
    for (const key of ["a", "b", "c"])
      calls.push(yield* fork(sink.write({ events: [chunk(key)] })));
    yield* Deferred.succeed(resume, undefined);
    yield* Fiber.join(owner);
    for (const f of calls) assert.isTrue(Exit.isFailure(yield* Fiber.await(f)));
    yield* sql`PRAGMA query_only=OFF`;
    assert.equal((yield* sink.write({ events: [chunk("after")] }))[0]?.sequence, 2);
  }).pipe(Effect.provide(makeMemoryPersistenceLayer())),
);

it.effect("group emptied while waiting for SQL can still pass to a command", () =>
  Effect.gen(function* () {
    const { sink, sql } = yield* setup;
    const release = yield* heldWriter();
    const head = yield* fork(sink.write({ events: [chunk("head")] }));
    const a = yield* fork(sink.write({ events: [chunk("a")] }));
    const b = yield* fork(sink.write({ events: [chunk("b")] }));
    const c = yield* fork(sink.writeWithEffects({ events: [chunk("c")], effects: [] }));
    const acquired = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const owner = yield* fork(
      sql.withTransaction(
        Deferred.succeed(acquired, undefined).pipe(Effect.andThen(Deferred.await(resume))),
      ),
    );
    yield* release;
    yield* Fiber.join(head);
    yield* Deferred.await(acquired);
    yield* Fiber.interrupt(a);
    yield* Fiber.interrupt(b);
    yield* Deferred.succeed(resume, undefined);
    yield* Fiber.join(owner);
    assert.equal((yield* Fiber.join(c))[0]?.sequence, 3);
  }).pipe(Effect.provide(makeMemoryPersistenceLayer())),
);

it.live("a command behind a slow group is saved before the event loop goes round", () => {
  const order: string[] = [];
  // Only the slow save takes time, so a pause of a busy computer cannot use up the line's turn.
  let now = performance.now();
  const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
  const layer = wrapped((store) => ({
    ...store,
    append: (input) => {
      const name = String(input.events[0]?.id);
      order.push(name);
      if (name === "head") {
        setImmediate(() => order.push("event loop"));
        // Longer than a line of streamed text may keep other work out.
        now += 12;
      }
      return store.append(input);
    },
  }));
  return Effect.gen(function* () {
    const { sink } = yield* setup;
    const release = yield* heldWriter();
    const head = yield* fork(sink.write({ events: [chunk("head")] }));
    const text = yield* fork(sink.write({ events: [chunk("text")] }));
    const stop = yield* fork(sink.writeWithEffects({ events: [chunk("stop")], effects: [] }));
    yield* release;
    yield* Fiber.join(stop);
    yield* Fiber.join(head);
    yield* Fiber.join(text);
    // Still behind the text that was written before it.
    assert.deepEqual(order, ["created:a", "head", "text", "stop"]);
  }).pipe(Effect.provide(layer), Effect.ensuring(Effect.sync(() => clock.mockRestore())));
});

it.effect("throwing subscriber is not called again after its exception", () =>
  Effect.gen(function* () {
    const { sink } = yield* setup;
    const calls: string[] = [];
    const f = yield* fork(
      sink
        .stream({
          eventTypes: ["turn-item.updated"],
          filter: (e) => {
            calls.push(e.id);
            if (e.id === "boom") throw Error("broken");
            return true;
          },
        })
        .pipe(Stream.runDrain),
    );
    yield* TestClock.adjust(0);
    yield* sink.write({ events: [chunk("first"), chunk("boom"), chunk("last")] });
    assert.isTrue(Exit.isFailure(yield* Fiber.await(f)));
    assert.deepEqual(calls, ["first", "boom"]);
  }).pipe(Effect.provide(makeMemoryPersistenceLayer())),
);

it.effect("stalled multi-page subscriber catches up once and unregisters when closed", () =>
  Effect.gen(function* () {
    const { sink } = yield* setup;
    yield* sink.write({ events: Array.from({ length: 258 }, (_, i) => chunk("page" + i)) });
    const checks: string[] = [];
    const scope = yield* Scope.make();
    const pull = yield* sink
      .stream({
        eventTypes: ["turn-item.updated"],
        filter: (e) => {
          checks.push(e.id);
          return !e.id.startsWith("ignored");
        },
      })
      .pipe(Stream.toPull, Scope.provide(scope));
    const first = yield* pull;
    yield* sink.write({
      events: [...Array.from({ length: 1001 }, (_, i) => chunk("ignored" + i)), chunk("live")],
    });
    assert.equal(checks.length, first.length);
    const second = yield* pull;
    const third = yield* pull;
    assert.equal(first.length + second.length, 258);
    assert.deepEqual(
      third.map((e) => e.event.id),
      ["live"],
    );
    yield* Scope.close(scope, Exit.void);
    yield* sink.write({ events: [chunk("after-close")] });
    assert.deepEqual([new Set(checks).size, checks.length], [1260, 1260]);
  }).pipe(Effect.provide(makeMemoryPersistenceLayer())),
);

it.effect("a failed replay unsubscribes the filter", () => {
  const layer = wrapped((store) => ({
    ...store,
    read: () => Stream.fail(new EventStore.EventStoreReadEventsError({ cause: "read" })),
  }));
  return Effect.gen(function* () {
    const { sink } = yield* setup;
    const checks: string[] = [];
    const exit = yield* sink
      .stream({
        eventTypes: ["turn-item.updated"],
        filter: (e) => {
          checks.push(e.id);
          return true;
        },
      })
      .pipe(Stream.runDrain, Effect.exit);
    assert.isTrue(Exit.isFailure(exit));
    yield* sink.write({ events: [chunk("after-close")] });
    assert.deepEqual(checks, []);
  }).pipe(Effect.provide(layer));
});

it.effect("a synchronous publish exception cannot cause fallback after a shared COMMIT", () => {
  const calls: string[] = [];
  const layer = wrapped((store) => ({
    ...store,
    append: (input) => {
      calls.push(String(input.events[0]?.id));
      return store.append(input);
    },
    publishCommitted: (events) => {
      if (events.length === 2) throw Error("sync batch announcement");
      return store.publishCommitted(events);
    },
  }));
  return Effect.gen(function* () {
    const { sink } = yield* setup;
    const release = yield* heldWriter();
    const head = yield* fork(sink.write({ events: [chunk("head")] }));
    const a = yield* fork(sink.write({ events: [chunk("a")] }));
    const b = yield* fork(sink.write({ events: [chunk("b")] }));
    yield* release;
    yield* Fiber.join(head);
    const exits = [(yield* Fiber.await(a))._tag, (yield* Fiber.await(b))._tag];
    assert.deepEqual(
      { calls, exits, latest: yield* sink.latestSequence() },
      { calls: ["created:a", "head", "a", "b"], exits: ["Success", "Success"], latest: 4 },
    );
  }).pipe(Effect.provide(layer));
});

/** A small repeatable random source. */
const randomFrom = (seed: number) => {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
};

it.live.each(Array.from({ length: 24 }, (_, seed) => seed + 1))(
  "no order of stops, failures and other transactions loses, repeats or strands a write (%i)",
  (seed) => {
    const random = randomFrom(seed * 7919);
    const failsWith = new Map<string, number>();
    const layer = wrapped((store) => ({
      ...store,
      append: (input) =>
        Effect.gen(function* () {
          for (const event of input.events) {
            const code = failsWith.get(event.id);
            if (code !== undefined) return yield* fault(code);
          }
          if (random() < 0.2) yield* Effect.yieldNow;
          return yield* store.append(input);
        }),
    }));
    return Effect.gen(function* () {
      const { sink, sql } = yield* setup;
      const chats = ["a", "b", "c"].map((name) => ThreadId.make(name));
      yield* sink.write({ events: [threadCreatedEvent(chats[1]!), threadCreatedEvent(chats[2]!)] });
      const base = yield* sink.latestSequence();
      const writes: Array<{
        readonly key: string;
        readonly fiber: Fiber.Fiber<ReadonlyArray<OrchestrationV2StoredEvent>, unknown>;
      }> = [];
      const others: Array<Fiber.Fiber<unknown, unknown>> = [];
      for (let index = 0; index < 60; index++) {
        const key = `w${String(index).padStart(3, "0")}`;
        const threadId = chats[Math.floor(random() * 3)]!;
        const event = turnItemEvent({
          eventId: key,
          itemId: `${threadId}:${index % 4}`,
          threadId,
          ordinal: 1,
          text: key,
        });
        if (random() < 0.1) failsWith.set(key, 19);
        writes.push({
          key,
          fiber: yield* fork(
            random() < 0.75
              ? sink.write({ events: [event] })
              : sink.writeWithEffects({ events: [event], effects: [] }),
          ),
        });
        const act = random();
        const victim = writes[Math.floor(random() * writes.length)]!.fiber;
        if (act < 0.12) others.push(yield* fork(Fiber.interrupt(victim)));
        else if (act < 0.24) {
          // Whoever has the writer stops a write that may be waiting for it.
          others.push(yield* fork(sql.withTransaction(Fiber.interrupt(victim))));
        } else if (act < 0.34) {
          others.push(yield* fork(sql.withTransaction(Effect.yieldNow)));
        } else if (act < 0.44) yield* Effect.yieldNow;
        else if (act < 0.47) yield* Effect.sleep(random() * 3);
      }
      const landed = new Map<string, number>();
      for (const { key, fiber } of writes) {
        const exit = yield* Fiber.await(fiber);
        if (Exit.isSuccess(exit)) {
          assert.equal(exit.value[0]?.event.id, key);
          landed.set(key, exit.value[0]!.sequence);
        } else if (!Cause.hasInterruptsOnly(exit.cause)) assert.isTrue(failsWith.has(key));
      }
      for (const other of others) yield* Fiber.await(other);
      const rows = yield* sql<{ event_id: string; sequence: number }>`
        SELECT event_id, sequence FROM orchestration_events WHERE sequence > ${base} ORDER BY sequence
      `;
      const saved = rows.map((row) => row.event_id);
      assert.deepEqual(saved, [...new Set(saved)].toSorted(), "in the order they were asked for");
      for (const [key, sequence] of landed) {
        assert.equal(rows.find((row) => row.event_id === key)?.sequence, sequence);
      }
      for (const key of failsWith.keys()) assert.notInclude(saved, key);
      const [last] = yield* sink.write({ events: [chunk("last")] });
      assert.equal(last?.sequence, base + rows.length + 1);
    }).pipe(Effect.timeout("20 seconds"), Effect.provide(layer));
  },
);

it.effect("a shared save counts as the first of the 8 attempts", () => {
  const times: number[] = [];
  const layer = wrapped((store) => ({
    ...store,
    append: (input) =>
      input.events[0]?.id === "bad"
        ? Effect.gen(function* () {
            times.push(yield* Clock.currentTimeMillis);
            return yield* fault(10);
          })
        : store.append(input),
  }));
  return Effect.gen(function* () {
    const { sink } = yield* setup;
    const release = yield* heldWriter();
    const head = yield* fork(sink.write({ events: [chunk("head")] }));
    const a = yield* fork(sink.write({ events: [chunk("bad")] }).pipe(bounded));
    const b = yield* fork(sink.write({ events: [chunk("good", "other")] }));
    yield* release;
    yield* Fiber.join(head);
    yield* TestClock.adjust(100_000);
    assert.isTrue(Exit.isFailure(yield* Fiber.await(a)));
    yield* Fiber.join(b);
    assert.deepEqual(
      times.map((t) => t / 1000),
      [0, 1, 3, 7, 15, 31, 61, 91],
      `Expected 8 attempts, got ${times.length}: ${JSON.stringify(times)}`,
    );
  }).pipe(Effect.provide(layer));
});

it.effect("a filter that threw is not called for what still waits", () =>
  Effect.gen(function* () {
    const { sink } = yield* setup;
    const calls: string[] = [];
    const gate = yield* Deferred.make<void>();
    const handlingFirst = yield* Deferred.make<void>();
    const f = yield* fork(
      sink
        .stream({
          eventTypes: ["turn-item.updated"],
          filter: (e) => {
            calls.push(e.id);
            if (e.id === "boom") throw new Error("broken");
            return true;
          },
        })
        .pipe(
          Stream.runForEach((s) =>
            s.event.id === "first"
              ? Deferred.succeed(handlingFirst, undefined).pipe(
                  Effect.andThen(Deferred.await(gate)),
                )
              : Effect.void,
          ),
        ),
    );
    yield* TestClock.adjust(0);
    yield* sink.write({ events: [chunk("first")] });
    yield* Deferred.await(handlingFirst);
    yield* sink.write({ events: [chunk("buffered")] });
    yield* sink.write({ events: [chunk("boom"), chunk("after1")] });
    yield* sink.write({ events: [chunk("after2")] });
    yield* Deferred.succeed(gate, undefined);
    yield* Fiber.await(f);
    assert.deepEqual(
      calls,
      ["first", "buffered", "boom"],
      `Called filter after throw on live buffered queue: ${JSON.stringify(calls)}`,
    );
  }).pipe(Effect.provide(makeMemoryPersistenceLayer())),
);

it.live.each([1, 2, 3, 4, 5, 6])(
  "the same with storage retries, throwing observers, commands and callers that cannot be stopped (%i)",
  (seed) => {
    const random = randomFrom(seed * 104729);
    const permanentFail = new Set<string>();
    const transientRemaining = new Map<string, number>();
    let throwPublishCount = 0;

    const layer = wrapped((store) => ({
      ...store,
      append: (input) =>
        Effect.gen(function* () {
          for (const event of input.events) {
            if (permanentFail.has(event.id)) return yield* fault(19);
            const rem = transientRemaining.get(event.id) ?? 0;
            if (rem > 0) {
              transientRemaining.set(event.id, rem - 1);
              return yield* fault(13);
            }
          }
          if (random() < 0.25) yield* Effect.yieldNow;
          return yield* store.append(input);
        }),
      publishCommitted: (events) => {
        if (random() < 0.15) {
          throwPublishCount++;
          if (throwPublishCount % 2 === 0) throw new Error("sync observer throw");
          return Effect.die("async observer defect");
        }
        return store.publishCommitted(events);
      },
    }));

    return Effect.gen(function* () {
      const { sink, sql } = yield* setup;
      const chats = ["a", "b", "c", "d"].map((name) => ThreadId.make(name));
      yield* sink.write({ events: chats.slice(1).map(threadCreatedEvent) });
      const base = yield* sink.latestSequence();

      const seen = yield* Queue.unbounded<{ seq: number; id: string }>();
      const watcher = yield* fork(
        sink
          .stream({ afterSequence: base })
          .pipe(Stream.runForEach((s) => Queue.offer(seen, { seq: s.sequence, id: s.event.id }))),
      );
      const throwingWatcher = yield* fork(
        sink
          .stream({
            afterSequence: base,
            eventTypes: ["turn-item.updated"],
            filter: (e) => {
              if (e.id.endsWith("07")) throw new Error("filter boom");
              return true;
            },
          })
          .pipe(Stream.runDrain, Effect.exit),
      );
      yield* Effect.yieldNow;

      const writes: Array<{
        readonly key: string;
        readonly isRejected: boolean;
        readonly uninterruptible: boolean;
        readonly fiber: Fiber.Fiber<unknown, EventSink.EventSinkV2Error>;
      }> = [];
      const others: Array<Fiber.Fiber<unknown, unknown>> = [];

      for (let index = 0; index < 45; index++) {
        const key = `w${String(index).padStart(3, "0")}`;
        const threadId = chats[Math.floor(random() * chats.length)]!;
        const event = turnItemEvent({
          eventId: key,
          itemId: `${threadId}:${index % 3}`,
          threadId,
          ordinal: 1,
          text: key,
        });
        const r = random();
        if (r < 0.08) permanentFail.add(key);
        else if (r < 0.14) transientRemaining.set(key, 1);

        const kind = random();
        const uninterruptible = random() < 0.15;
        let op: Effect.Effect<unknown, EventSink.EventSinkV2Error>;
        let isRejected = false;
        if (kind < 0.55) {
          op = sink.write({ events: [event] });
        } else if (kind < 0.75) {
          op = sink.writeWithEffects({ events: [event], effects: [] });
        } else if (kind < 0.9) {
          op = sink.commitCommand({
            commandId: CommandId.make(`cmd:${key}`),
            threadId,
            commandType: "test.cmd",
            acceptedAt: BASE_TIME,
            events: [event],
            effects: [],
          });
        } else {
          isRejected = true;
          op = sink.commitRejectedCommand({
            commandId: CommandId.make(`rej:${key}`),
            threadId,
            commandType: "test.rej",
            rejectedAt: BASE_TIME,
            error: "rejected",
          });
        }
        if (uninterruptible) op = Effect.uninterruptible(op);

        writes.push({ key, isRejected, uninterruptible, fiber: yield* fork(op) });

        const act = random();
        const victim = writes[Math.floor(random() * writes.length)]!;
        if (act < 0.12) {
          others.push(yield* fork(Fiber.interrupt(victim.fiber)));
        } else if (act < 0.22 && !victim.uninterruptible) {
          others.push(yield* fork(sql.withTransaction(Fiber.interrupt(victim.fiber))));
        } else if (act < 0.3) {
          others.push(yield* fork(sql.withTransaction(Effect.yieldNow)));
        } else if (act < 0.4) {
          yield* Effect.yieldNow;
        }
      }

      const landed = new Map<string, number>();
      for (const { key, isRejected, fiber } of writes) {
        const exit = yield* Fiber.await(fiber);
        if (Exit.isSuccess(exit)) {
          if (!isRejected) {
            const val = exit.value as
              | ReadonlyArray<OrchestrationV2StoredEvent>
              | { storedEvents: ReadonlyArray<OrchestrationV2StoredEvent> };
            const evs = "storedEvents" in val ? val.storedEvents : val;
            assert.equal(evs[0]?.event.id, key);
            landed.set(key, evs[0]!.sequence);
          }
        } else if (!Cause.hasInterruptsOnly(exit.cause)) {
          assert.isTrue(permanentFail.has(key), `Unexpected failure for ${key}`);
        }
      }
      for (const other of others) yield* Fiber.await(other);

      const rows = yield* sql<{ event_id: string; sequence: number }>`
        SELECT event_id, sequence FROM orchestration_events WHERE sequence > ${base} ORDER BY sequence
      `;
      const saved = rows.map((row) => row.event_id);
      assert.deepEqual(saved, [...new Set(saved)].toSorted(), "Strict enterLine order violated!");
      for (const [key, sequence] of landed) {
        assert.equal(rows.find((row) => row.event_id === key)?.sequence, sequence);
      }
      for (const key of permanentFail) assert.notInclude(saved, key);

      const [barrier] = yield* sink.write({ events: [chunk("barrier")] });
      const received: Array<{ seq: number; id: string }> = [];
      while (received.at(-1)?.id !== "barrier") received.push(yield* Queue.take(seen));
      assert.deepEqual(
        received.slice(0, -1),
        rows.map((r) => ({ seq: r.sequence, id: r.event_id })),
      );
      assert.equal(barrier?.sequence, base + rows.length + 1);
      yield* Fiber.interrupt(watcher);
      yield* Fiber.interrupt(throwingWatcher);
    }).pipe(Effect.timeout("20 seconds"), Effect.provide(layer));
  },
);
