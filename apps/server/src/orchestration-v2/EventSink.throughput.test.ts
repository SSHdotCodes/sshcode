// @effect-diagnostics nodeBuiltinImport:off - Spawns an isolated child process for the SIGKILL crash-durability test.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ProviderStorageRetry } from "../persistence/retrySqliteFull.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const makePersistenceLayer = (dbPath: string) =>
  EventSink.layer.pipe(
    Layer.provideMerge(EventStore.layerFromOrchestrationEventStore),
    Layer.provideMerge(ProjectionStore.layer),
    Layer.provideMerge(OrchestrationEventStore.layer),
    Layer.provideMerge(SqlitePersistence.layerFromPath(dbPath)),
    Layer.provide(NodeServices.layer),
  );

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

it.live(
  "group-commits concurrent multi-thread writes without losing, reordering, or duplicating events",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const eventStore = yield* EventStore.EventStoreV2;
      const threadCount = 12;
      const writesPerThread = 15;
      const threadIds = Array.from({ length: threadCount }, (_, i) =>
        ThreadId.make(`group-thread-${i}`),
      );
      yield* sink.write({ events: threadIds.map(threadCreatedEvent) });

      const afterCreate = yield* sink.latestSequence();
      const received: Array<{ readonly seq: number; readonly event: OrchestrationV2DomainEvent }> =
        [];
      const allLiveReceived = yield* Deferred.make<void>();
      const totalExpected = threadCount * writesPerThread;

      const subscriber = yield* Effect.forkChild(
        sink.stream({ afterSequence: afterCreate }).pipe(
          Stream.runForEach((stored) =>
            Effect.gen(function* () {
              received.push({ seq: stored.sequence, event: stored.event });
              if (received.length >= totalExpected) {
                yield* Deferred.succeed(allLiveReceived, undefined);
              }
            }),
          ),
        ),
        { startImmediately: true },
      );

      // Concurrent fibers each writing sequentially for their own thread.
      const results = yield* Effect.forEach(
        threadIds,
        (threadId, tIdx) =>
          Effect.gen(function* () {
            const seqs: Array<number> = [];
            for (let step = 0; step < writesPerThread; step += 1) {
              const stored = yield* sink.write({
                events: [
                  turnItemEvent({
                    eventId: `ev:${tIdx}:${step}`,
                    threadId,
                    itemId: `item:${tIdx}`,
                    ordinal: 1,
                    text: `t=${tIdx} step=${step}`,
                  }),
                ],
              });
              assert.lengthOf(stored, 1);
              seqs.push(stored[0]!.sequence);
            }
            return { threadId, seqs };
          }),
        { concurrency: threadCount },
      );

      yield* Deferred.await(allLiveReceived);
      yield* Fiber.interrupt(subscriber);

      // Every thread's sequences are strictly increasing.
      for (const { seqs } of results) {
        assert.lengthOf(seqs, writesPerThread);
        for (let i = 1; i < seqs.length; i += 1) {
          assert.isAbove(seqs[i]!, seqs[i - 1]!);
        }
      }

      // Live subscriber saw every event once, in strict global sequence order.
      assert.lengthOf(received, totalExpected);
      const liveIds = new Set<string>();
      for (let i = 0; i < received.length; i += 1) {
        if (i > 0) assert.isAbove(received[i]!.seq, received[i - 1]!.seq);
        liveIds.add(received[i]!.event.id);
      }
      assert.equal(liveIds.size, totalExpected);

      // Event store matches live subscriber 1:1 and preserves per-thread step order.
      const persisted = Array.from(
        yield* eventStore.read({ afterSequence: afterCreate }).pipe(Stream.runCollect),
      );
      assert.lengthOf(persisted, totalExpected);
      for (let tIdx = 0; tIdx < threadCount; tIdx += 1) {
        const tid = threadIds[tIdx]!;
        const threadEvents = persisted.filter((s) => s.event.threadId === tid);
        assert.lengthOf(threadEvents, writesPerThread);
        for (let step = 0; step < writesPerThread; step += 1) {
          assert.equal(threadEvents[step]!.event.id, EventId.make(`ev:${tIdx}:${step}`));
        }
      }
    }).pipe(Effect.provide(makeMemoryPersistenceLayer())),
);

it.live("isolates a failing write so valid sibling writes in the same batch still commit", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const t1 = ThreadId.make("iso-thread-1");
    const t2 = ThreadId.make("iso-thread-2");
    yield* sink.write({ events: [threadCreatedEvent(t1), threadCreatedEvent(t2)] });

    // Seed an existing event id so the bad write hits a UNIQUE constraint error.
    const dupEvent = turnItemEvent({
      eventId: "iso-dup-event",
      threadId: t1,
      itemId: "iso-item-1",
      ordinal: 1,
      text: "original",
    });
    yield* sink.write({ events: [dupEvent] });

    // Fire the bad write and a valid write concurrently so they share a group-commit batch.
    const [badExit, goodExit] = yield* Effect.all(
      [
        sink.write({ events: [dupEvent] }).pipe(Effect.exit),
        sink
          .write({
            events: [
              turnItemEvent({
                eventId: "iso-good-event",
                threadId: t2,
                itemId: "iso-item-2",
                ordinal: 1,
                text: "good sibling",
              }),
            ],
          })
          .pipe(Effect.exit),
      ],
      { concurrency: "unbounded" },
    );

    assert.isTrue(Exit.isFailure(badExit));
    assert.isTrue(Exit.isSuccess(goodExit));
    if (Exit.isSuccess(goodExit)) {
      assert.lengthOf(goodExit.value, 1);
      assert.equal(goodExit.value[0]!.event.id, EventId.make("iso-good-event"));
    }
  }).pipe(Effect.provide(makeMemoryPersistenceLayer())),
);

it.live("writes inside a caller's own transaction while other chats keep a group open", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const sink = yield* EventSink.EventSinkV2;
    const busy = ThreadId.make("nested-busy-thread");
    const nested = ThreadId.make("nested-thread");
    yield* sink.write({ events: [threadCreatedEvent(busy), threadCreatedEvent(nested)] });
    const chunk = (threadId: ThreadId, step: number) =>
      turnItemEvent({
        eventId: `nested:${threadId}:${step}`,
        threadId,
        itemId: `nested-item:${threadId}`,
        ordinal: 1,
        text: `step ${step}`,
      });
    // Two chats close together open a group. The transaction below then holds the writer that
    // the group needs, so waiting for the group would never end.
    yield* sink.write({ events: [chunk(busy, 0)] });
    yield* sink.write({ events: [chunk(nested, 0)] });
    const streaming = yield* Effect.forkChild(
      Effect.forEach([1, 2, 3], (step) => sink.write({ events: [chunk(busy, step)] })),
      { startImmediately: true },
    );
    const stored = yield* sql
      .withTransaction(sink.write({ events: [chunk(nested, 1)] }))
      .pipe(Effect.timeout("30 seconds"));
    assert.lengthOf(stored, 1);
    assert.lengthOf(yield* Fiber.join(streaming), 3);
  }).pipe(Effect.provide(makeMemoryPersistenceLayer())),
);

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

const storedStatus = (itemId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly status: string }>`
      SELECT status FROM orchestration_v2_projection_turn_items
      WHERE turn_item_id = ${TurnItemId.make(itemId)}
    `;
    return rows[0]?.status;
  });

it.live.each([
  ["before it finished", false],
  ["after it was given up", true],
] as const)("stores a stopped item after its earlier running update, %s", ([, interrupted]) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const busy = ThreadId.make("stop-order-busy");
    const stopped = ThreadId.make("stop-order-stopped");
    yield* sink.write({ events: [threadCreatedEvent(busy), threadCreatedEvent(stopped)] });
    const chunk = (threadId: ThreadId, step: string, status?: "interrupted") =>
      turnItemEvent({
        eventId: `stop-order:${threadId}:${step}`,
        threadId,
        itemId: `stop-order-item:${threadId}`,
        ordinal: 1,
        text: step,
        ...(status === undefined ? {} : { status }),
      });
    const release = yield* heldWriter();
    const streaming = yield* Effect.forkChild(sink.write({ events: [chunk(busy, "1")] }), {
      startImmediately: true,
    });
    const running = yield* Effect.forkChild(sink.write({ events: [chunk(stopped, "1")] }), {
      startImmediately: true,
    });
    // The group is on its way: it left the line and waits for the writer.
    yield* Effect.sleep("40 millis");
    const stop = yield* Effect.forkChild(
      (interrupted ? Fiber.interrupt(running) : Effect.void).pipe(
        Effect.andThen(
          sink.writeWithEffects({
            events: [chunk(stopped, "2", "interrupted")],
            effects: [],
          }),
        ),
      ),
      { startImmediately: true },
    );
    yield* Effect.sleep("10 millis");
    yield* release;
    yield* Fiber.join(stop);
    yield* Fiber.join(streaming);
    yield* Fiber.await(running);
    yield* Effect.sleep("40 millis");
    assert.equal(yield* storedStatus(`stop-order-item:${stopped}`), "interrupted");
  }).pipe(Effect.provide(makeMemoryPersistenceLayer())),
);

it.live("retries a grouped write with its caller's patience for storage trouble", () => {
  const blocked = ThreadId.make("retry-blocked");
  let failures = 0;
  const flakyEventStore = Layer.effect(
    EventStore.EventStoreV2,
    Effect.map(EventStore.EventStoreV2, (store) => ({
      ...store,
      append: (input: Parameters<typeof store.append>[0]) => {
        // The group, then the write alone, then the caller's first try.
        if (failures < 3 && input.events.some((event) => event.id === "retry:blocked")) {
          failures += 1;
          return Effect.fail(
            new EventStore.EventStoreAppendEventsError({
              eventCount: input.events.length,
              cause: { errcode: 5 },
            }),
          );
        }
        return store.append(input);
      },
    })),
  ).pipe(Layer.provide(EventStore.layerFromOrchestrationEventStore));
  return Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const busy = ThreadId.make("retry-busy");
    yield* sink.write({ events: [threadCreatedEvent(busy), threadCreatedEvent(blocked)] });
    const release = yield* heldWriter();
    const write = (threadId: ThreadId, eventId: string) =>
      sink.write({
        events: [
          turnItemEvent({ eventId, threadId, itemId: `item:${eventId}`, ordinal: 1, text: "one" }),
        ],
      });
    const writes = yield* Effect.forkChild(
      Effect.all(
        [
          write(busy, "retry:first"),
          write(busy, "retry:busy"),
          write(blocked, "retry:blocked").pipe(
            Effect.provideService(ProviderStorageRetry, "bounded"),
          ),
        ],
        { concurrency: "unbounded" },
      ),
      { startImmediately: true },
    );
    yield* release;
    const stored = yield* Fiber.join(writes);
    assert.equal(failures, 3);
    assert.lengthOf(stored[2], 1);
  }).pipe(
    Effect.provide(
      EventSink.layer.pipe(
        Layer.provideMerge(flakyEventStore),
        Layer.provideMerge(ProjectionStore.layer),
        Layer.provideMerge(OrchestrationEventStore.layer),
        Layer.provideMerge(SqlitePersistence.layerMemory),
        Layer.provide(NodeServices.layer),
      ),
    ),
  );
});

it.live("checks a subscriber's filter once per event", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const threadId = ThreadId.make("filter-once-thread");
    yield* sink.write({ events: [threadCreatedEvent(threadId)] });
    const afterSequence = yield* sink.latestSequence();
    let checks = 0;
    const seen = yield* Effect.forkChild(
      sink
        .stream({
          afterSequence,
          eventTypes: ["turn-item.updated"],
          // Passes the first check only, like a filter that lets one update through per run.
          filter: () => (checks += 1) === 1,
        })
        .pipe(Stream.runHead),
      { startImmediately: true },
    );
    yield* Effect.sleep("20 millis");
    yield* sink.write({
      events: [
        turnItemEvent({
          eventId: "filter-once",
          threadId,
          itemId: "filter-once-item",
          ordinal: 1,
          text: "one",
        }),
      ],
    });
    assert.isTrue(Option.isSome(yield* Fiber.join(seen).pipe(Effect.timeout("30 seconds"))));
  }).pipe(Effect.provide(makeMemoryPersistenceLayer())),
);

it.live("commits a command after the streaming writes that came before it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const sink = yield* EventSink.EventSinkV2;
    const streamThread = ThreadId.make("prio-stream-thread");
    const stopThread = ThreadId.make("prio-stop-thread");
    yield* sink.write({
      events: [threadCreatedEvent(streamThread), threadCreatedEvent(stopThread)],
    });

    // Hold the writer lock so both a streaming write and a Stop commitCommand queue behind it.
    const holding = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const holder = yield* Effect.forkChild(
      sql.withTransaction(
        Deferred.succeed(holding, undefined).pipe(Effect.andThen(Deferred.await(release))),
      ),
      { startImmediately: true },
    );
    yield* Deferred.await(holding);

    const streamingFiber = yield* Effect.forkChild(
      sink.write({
        events: [
          turnItemEvent({
            eventId: "prio-stream-ev",
            threadId: streamThread,
            itemId: "prio-item-1",
            ordinal: 1,
            text: "streaming chunk",
          }),
        ],
      }),
      { startImmediately: true },
    );

    // Yield so the streaming write enters the writer lock queue first.
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;

    const stopCommandFiber = yield* Effect.forkChild(
      sink.commitCommand({
        commandId: CommandId.make("prio-stop-cmd"),
        threadId: stopThread,
        commandType: "run.interrupt",
        acceptedAt: BASE_TIME,
        events: [
          {
            id: EventId.make("prio-stop-ev"),
            type: "run.updated",
            threadId: stopThread,
            runId: RunId.make("prio-run-1"),
            nodeId: NodeId.make("prio-node-1"),
            driver: ProviderDriverKind.make("codex"),
            providerInstanceId: ProviderInstanceId.make("codex"),
            occurredAt: BASE_TIME,
            payload: {
              id: RunId.make("prio-run-1"),
              threadId: stopThread,
              ordinal: 1,
              providerInstanceId: ProviderInstanceId.make("codex"),
              modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
              providerThreadId: null,
              userMessageId: "prio-msg-1" as never,
              rootNodeId: NodeId.make("prio-node-1"),
              activeAttemptId: null,
              status: "interrupted",
              requestedAt: BASE_TIME,
              startedAt: BASE_TIME,
              completedAt: BASE_TIME,
              checkpointId: null,
              contextHandoffId: null,
            },
          },
        ],
        effects: [],
      }),
      { startImmediately: true },
    );

    yield* Effect.yieldNow;
    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(holder);

    const [streamStored, stopResult] = yield* Effect.all([
      Fiber.join(streamingFiber),
      Fiber.join(stopCommandFiber),
    ]);
    assert.isAbove(stopResult.receipt.resultSequence, streamStored[0]!.sequence);
  }).pipe(Effect.provide(makeMemoryPersistenceLayer())),
);

it.live("delivers only matching events to filtered publish-time subscribers", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const threadId = ThreadId.make("filter-thread");
    yield* sink.write({ events: [threadCreatedEvent(threadId)] });
    const startSeq = yield* sink.latestSequence();

    const received = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const sub = yield* Effect.forkChild(
      sink
        .stream({
          afterSequence: startSeq,
          eventTypes: ["turn-item.updated", "thread.visited"],
          filter: (event) => event.type !== "turn-item.updated" || event.payload.type === "error",
        })
        .pipe(Stream.runForEach((stored) => Queue.offer(received, stored.event))),
      { startImmediately: true },
    );
    yield* Effect.yieldNow;

    yield* sink.write({
      events: [
        turnItemEvent({
          eventId: "filter-ignored-text",
          threadId,
          itemId: "filter-item-1",
          ordinal: 1,
          text: "should be skipped at publish time",
        }),
        {
          id: EventId.make("filter-kept-error"),
          type: "turn-item.updated",
          threadId,
          occurredAt: BASE_TIME,
          payload: {
            id: TurnItemId.make("filter-err-1"),
            threadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 2,
            status: "failed",
            title: "Error",
            startedAt: BASE_TIME,
            completedAt: BASE_TIME,
            updatedAt: BASE_TIME,
            type: "error",
            failure: {
              class: "unknown",
              code: null,
              message: "boom",
              retryable: false,
            },
          },
        },
        {
          id: EventId.make("filter-kept-visited"),
          type: "thread.visited",
          threadId,
          occurredAt: BASE_TIME,
          payload: (
            threadCreatedEvent(threadId) as Extract<
              OrchestrationV2DomainEvent,
              { type: "thread.created" }
            >
          ).payload,
        },
      ],
    });

    const first = yield* Queue.take(received);
    const second = yield* Queue.take(received);
    yield* Fiber.interrupt(sub);

    assert.equal(first.id, EventId.make("filter-kept-error"));
    assert.equal(second.id, EventId.make("filter-kept-visited"));
  }).pipe(Effect.provide(makeMemoryPersistenceLayer())),
);

it.live("a reader can run during a large save and sees both rows only after commit", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "large-event-" });
    const dbPath = path.join(dir, "statev2.sqlite");
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const threadId = ThreadId.make("large");
      yield* sink.write({ events: [threadCreatedEvent(threadId)] });
      const reader = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(dbPath, { readOnly: true })),
        (connection) => Effect.sync(() => connection.close()),
      );
      const saved = reader.prepare(`
        SELECT (SELECT count(*) FROM orchestration_events WHERE event_id = 'large-event') AS events,
          (SELECT count(*) FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'large-item') AS items
      `);
      const event = turnItemEvent({
        eventId: "large-event",
        itemId: "large-item",
        threadId,
        ordinal: 1,
        text: "x".repeat(2 * 1024 * 1024),
      });
      const check = yield* Deferred.make<ReturnType<typeof saved.get>>();
      setImmediate(() => Deferred.doneUnsafe(check, Exit.succeed(saved.get())));
      const [committed] = yield* sink.write({ events: [event] });
      const after = saved.get();
      const during = yield* Deferred.await(check);
      assert.deepEqual({ ...during }, { events: 0, items: 0 });
      assert.deepEqual({ ...after }, { events: 1, items: 1 });
      assert.equal(committed?.sequence, 2);
    }).pipe(Effect.provide(makePersistenceLayer(dbPath)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("preserves every acknowledged group-committed event across a SIGKILL (kill -9) crash", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-eventsink-kill9-" });
    const dbPath = path.join(dir, "statev2.sqlite");

    // Seed the database schema and 8 threads in-process before spawning the crash victim.
    const threadIds = Array.from({ length: 8 }, (_, i) => ThreadId.make(`crash-thread-${i}`));
    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      yield* sink.write({ events: threadIds.map(threadCreatedEvent) });
    }).pipe(Effect.provide(makePersistenceLayer(dbPath)));

    // Observe both sides of the commit. A subscriber can see text before the writer gets its ACK.
    const serverSrc = NodePath.resolve(import.meta.dirname, "..");
    const workerCode = `
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { EventId, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as OrchestrationEventStore from ${JSON.stringify(NodePath.join(serverSrc, "persistence/OrchestrationEventStore.ts"))};
import * as SqlitePersistence from ${JSON.stringify(NodePath.join(serverSrc, "persistence/Sqlite.ts"))};
import * as EventSink from ${JSON.stringify(NodePath.join(serverSrc, "orchestration-v2/EventSink.ts"))};
import * as EventStore from ${JSON.stringify(NodePath.join(serverSrc, "orchestration-v2/EventStore.ts"))};
import * as ProjectionStore from ${JSON.stringify(NodePath.join(serverSrc, "orchestration-v2/ProjectionStore.ts"))};

const dbPath = process.argv[1];
const layer = EventSink.layer.pipe(
  Layer.provideMerge(EventStore.layerFromOrchestrationEventStore),
  Layer.provideMerge(ProjectionStore.layer),
  Layer.provideMerge(OrchestrationEventStore.layer),
  Layer.provideMerge(SqlitePersistence.layerFromPath(dbPath)),
  Layer.provide(NodeServices.layer),
);

const now = DateTime.makeUnsafe("2026-12-23T19:00:00Z");
const program = Effect.gen(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const afterSequence = yield* sink.latestSequence();
  yield* Effect.forkChild(
    sink.stream({ afterSequence }).pipe(
      Stream.runForEach(({ sequence, event }) => Effect.sync(() => {
        process.stdout.write("SEEN " + JSON.stringify([sequence, event.id, event.threadId, event.payload.text]) + "\\n");
      })),
    ),
    { startImmediately: true },
  );
  yield* Effect.forEach(
    Array.from({ length: 8 }, (_, i) => i),
    (tIdx) =>
      Effect.gen(function* () {
        const threadId = ThreadId.make(\`crash-thread-\${tIdx}\`);
        let text = "";
        for (let step = 0; step < 500; step += 1) {
          const eventId = \`crash-ev-\${tIdx}-\${step}\`;
          const updatedAt = DateTime.add(now, { milliseconds: step + 1 });
          const messageId = \`crash-msg-\${tIdx}\`;
          text += \`thread=\${tIdx} step=\${step} "é🙂" \${"word ".repeat(250)}\\n\`;
          const stored = yield* sink.write({
            events: [{
              id: EventId.make(eventId),
              type: "turn-item.updated",
              threadId,
              occurredAt: updatedAt,
              payload: {
                id: TurnItemId.make(\`crash-item-\${tIdx}\`),
                threadId,
                runId: null,
                nodeId: null,
                providerThreadId: null,
                providerTurnId: null,
                nativeItemRef: null,
                parentItemId: null,
                ordinal: 1,
                status: "running",
                title: null,
                startedAt: now,
                completedAt: null,
                updatedAt,
                type: "assistant_message",
                messageId,
                text,
                streaming: true,
              },
            }, {
              id: EventId.make("msg-" + eventId),
              type: "message.updated",
              threadId,
              occurredAt: updatedAt,
              payload: {
                id: messageId, threadId, runId: null, nodeId: null,
                role: "assistant", text, attachments: [],
                createdBy: "agent", creationSource: "provider", createdAt: now, updatedAt,
                streaming: true,
              },
            }],
          });
          process.stdout.write(\`ACK \${eventId} \${stored[0].sequence} \${threadId}\\n\`);
        }
      }),
    { concurrency: 8 },
  );
}).pipe(Effect.provide(layer));

await Effect.runPromise(program);
`;

    const acked: Array<{
      readonly eventId: string;
      readonly sequence: number;
      readonly threadId: string;
    }> = [];

    const seen: string[] = [];
    const cut = yield* Random.nextIntBetween(121, 481);
    yield* Effect.promise(
      () =>
        new Promise<void>((resolve, reject) => {
          const child = NodeChildProcess.spawn(
            process.execPath,
            ["--input-type=module", "-e", workerCode, "--", dbPath],
            {
              cwd: NodePath.resolve(import.meta.dirname, "../.."),
              stdio: ["ignore", "pipe", "pipe"],
            },
          );
          let stderr = "";
          let buf = "";
          let killed = false;
          child.stderr.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
          });
          child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
            buf += chunk;
            for (;;) {
              const nl = buf.indexOf("\n");
              if (nl === -1) break;
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (line.startsWith("SEEN ")) seen.push(line.slice(5));
              if (line.startsWith("ACK ")) {
                const [, eventId, seqText, threadId] = line.split(" ");
                if (eventId && seqText && threadId) {
                  acked.push({ eventId, sequence: Number(seqText), threadId });
                }
              }
              if (!killed && ((acked.length >= 60 && seen.length >= cut) || acked.length > 600)) {
                killed = child.kill("SIGKILL");
              }
            }
          });
          child.on("error", reject);
          // Drain complete lines still in the pipe at the time of the kill.
          child.on("close", (code, signal) => {
            if (!killed || signal !== "SIGKILL") {
              reject(new Error(`Crash writer exited early (${code}/${signal}): ${stderr}`));
              return;
            }
            resolve();
          });
        }),
    );

    assert.isAtLeast(acked.length, 60);
    // Past 600 writes it was killed without waiting for the chosen moment.
    if (acked.length <= 600) assert.isAtLeast(seen.length, cut);

    // Reopen SQLite directly after SIGKILL (triggering WAL recovery) and verify every
    // acknowledged event survived with its exact sequence number and no duplicates.
    const db = new NodeSqlite.DatabaseSync(dbPath);
    try {
      const rows = db
        .prepare(
          "SELECT event_id, sequence, stream_id FROM orchestration_events WHERE event_id LIKE 'crash-ev-%' ORDER BY sequence ASC",
        )
        .all() as Array<{ event_id: string; sequence: number; stream_id: string }>;
      const byEventId = new Map(rows.map((row) => [row.event_id, row]));
      for (const item of acked) {
        const found = byEventId.get(item.eventId);
        assert.isDefined(found, `Acknowledged event ${item.eventId} missing after SIGKILL`);
        assert.equal(found!.sequence, item.sequence);
        assert.equal(found!.stream_id, item.threadId);
      }
      // Per-thread steps are strictly ordered with zero gaps.
      const maxStepByThread = new Map<string, number>();
      for (const row of rows) {
        const step = Number(row.event_id.split("-").at(-1));
        const prev = maxStepByThread.get(row.stream_id) ?? -1;
        assert.equal(step, prev + 1, `Gap or reorder on ${row.stream_id} at step ${step}`);
        maxStepByThread.set(row.stream_id, step);
      }
    } finally {
      db.close();
    }

    // A transaction can land just before the kill and never be announced. The live stream must
    // be an exact prefix of replay, and the reopened chat must have both halves of the last write.
    yield* Effect.gen(function* () {
      const store = yield* EventStore.EventStoreV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const replay = yield* store.read({ afterSequence: threadIds.length }).pipe(Stream.runCollect);
      assert.deepEqual(
        replay
          .slice(0, seen.length)
          .map(({ sequence, event }) =>
            JSON.stringify([
              sequence,
              event.id,
              event.threadId,
              "text" in event.payload && event.payload.text,
            ]),
          ),
        seen,
      );
      for (const id of threadIds) {
        const rows = replay.filter(({ event }) => event.threadId === id);
        const snapshot = yield* projections.getThreadSnapshot(id);
        assert.equal(rows.length % 2, 0);
        if (!rows.length) continue;
        const item = rows.at(-2)!.event;
        const last = rows.at(-1)!;
        if (item.type !== "turn-item.updated" || last.event.type !== "message.updated") {
          assert.fail(`Incomplete reply in ${id}`);
        }
        assert.equal(last.event.id, `msg-${item.id}`);
        assert.equal(snapshot.snapshotSequence, last.sequence);
        assert.deepEqual(snapshot.projection.turnItems, [item.payload]);
        assert.deepEqual(snapshot.projection.messages, [last.event.payload]);
        assert.deepEqual(snapshot.projection.thread.updatedAt, last.event.occurredAt);
      }
    }).pipe(Effect.provide(makePersistenceLayer(dbPath)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
