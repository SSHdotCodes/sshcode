import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";

import { runMigrations } from "../persistence/Migrations.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const BASE_MS = DateTime.toEpochMillis(DateTime.makeUnsafe("2026-12-23T19:00:00Z"));
const at = (step: number) => DateTime.makeUnsafe(BASE_MS + step * 10);

/** `direct: false` stores every row the way all other events are stored, one Effect each. */
const layerSink = (options: { readonly direct: boolean }) =>
  EventSink.layer.pipe(
    Layer.provideMerge(
      Layer.effect(
        EventStore.EventStoreV2,
        Effect.map(EventStore.EventStoreV2, (store) => ({
          ...store,
          append: options.direct
            ? store.append
            : (input: Parameters<typeof store.append>[0]) => store.append(input),
        })),
      ).pipe(Layer.provide(EventStore.layerFromOrchestrationEventStore)),
    ),
    Layer.provideMerge(ProjectionStore.layer),
    Layer.provideMerge(OrchestrationEventStore.layer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(NodeServices.layer),
  );

const created = (threadId: ThreadId): OrchestrationV2DomainEvent => {
  const instanceId = ProviderInstanceId.make("codex");
  const payload: OrchestrationV2AppThread = {
    id: threadId,
    projectId: ProjectId.make("project-streamed"),
    title: `Chat ${threadId}`,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    createdAt: at(0),
    updatedAt: at(0),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: at(0),
    deletedAt: null,
  };
  return {
    id: EventId.make(`created:${threadId}`),
    type: "thread.created",
    threadId,
    occurredAt: at(0),
    payload,
  };
};

const text = (threadId: ThreadId, name: string, step: number, words = name) => {
  const id = `${threadId}:${name}`;
  const payload: OrchestrationV2TurnItem = {
    id: TurnItemId.make(id),
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "running",
    title: null,
    startedAt: at(0),
    completedAt: null,
    updatedAt: at(step),
    type: "assistant_message",
    messageId: MessageId.make(`message:${id}`),
    text: words,
    streaming: true,
  };
  return {
    id: EventId.make(`event:${id}:${step}`),
    type: "turn-item.updated",
    threadId,
    occurredAt: at(step),
    payload,
  } satisfies OrchestrationV2DomainEvent;
};

const reply = (threadId: ThreadId, step: number, streaming = true) => {
  const item = text(threadId, "reply", step, "🙂".repeat(16_384) + "é".repeat(step));
  const payload = {
    ...item.payload,
    streaming,
    ordinal: 1,
    ...(!streaming ? { status: "completed" as const, completedAt: at(step) } : {}),
  };
  const message = {
    id: EventId.make(`message:${step}`),
    threadId,
    type: "message.updated",
    occurredAt: at(step),
    payload: {
      id: payload.messageId,
      threadId,
      runId: null,
      nodeId: null,
      role: "assistant",
      text: payload.text,
      attachments: [],
      streaming,
      createdBy: "agent",
      creationSource: "provider",
      createdAt: at(0),
      updatedAt: at(step),
    },
  } satisfies OrchestrationV2DomainEvent;
  return [message, { ...item, payload }] as const;
};

it.effect("appending to a long reply leaves unchanged projection pages out of the WAL", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();
    const thread = ThreadId.make("long");
    yield* Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA page_size = 4096`;
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* runMigrations();
      yield* projections.apply(created(thread));
      const append = (step: number) =>
        sql.withTransaction(Effect.forEach(reply(thread, step), projections.apply));
      yield* append(0);
      yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
      for (let step = 1; step <= 8; step++) yield* append(step);
      // Rewriting the two 64 KiB rows every time takes over 250 frames. Count only
      // projection writes here, since the event log keeps every version in full.
      const [wal] = yield* sql<{ log: number }>`PRAGMA wal_checkpoint(PASSIVE)`;
      assert.isAbove(wal!.log, 0);
      assert.isBelow(wal!.log, 96);
      const { projection } = yield* projections.getThreadSnapshot(thread);
      const [message, item] = reply(thread, 8);
      assert.deepEqual(projection.messages, [message.payload]);
      assert.deepEqual(projection.turnItems, [item.payload]);
    }).pipe(
      Effect.provide(
        ProjectionStore.layer.pipe(
          Layer.provideMerge(NodeSqliteClient.layer({ filename: path.join(dir, "stream.sqlite") })),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "a conditional save compares all of a streaming reply and leaves a compact final row",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const id = ThreadId.make("conditional");
      const first = reply(id, 1);
      const latest = reply(id, 2);
      const done = reply(id, 3, false);
      yield* sink.write({ events: [created(id)] });
      yield* sink.write({ events: first });
      yield* sink.write({ events: latest });
      const save = (expected: OrchestrationV2TurnItem) =>
        sink.writeIfTurnItemUnchanged({ expected, events: done });
      assert.isFalse((yield* save(first[1].payload)).committed);
      const result = yield* save(latest[1].payload);
      assert.isTrue(result.committed);
      const rows = yield* sql`
        SELECT payload_json FROM orchestration_v2_projection_messages
        UNION ALL SELECT payload_json FROM orchestration_v2_projection_turn_items
      `;
      const logged = yield* sql`
        SELECT payload_json FROM orchestration_events
        WHERE sequence >= ${result.storedEvents[0]!.sequence} ORDER BY sequence
      `;
      assert.deepEqual(rows, logged);
    }).pipe(Effect.provide(layerSink({ direct: true }))),
);

// A linear congruential generator, so a failing seed can be run again.
const random = (seed: number) => {
  let state = seed;
  return (below: number) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor((state / 2_147_483_648) * below);
  };
};

/** Writes of a few chats as agents make them: rows that appear, change, move and end. */
const randomWrites = (seed: number, threads: ReadonlyArray<ThreadId>) => {
  const pick = random(seed);
  const statuses = ["running", "completed", "failed"] as const;
  return Array.from({ length: 120 }, (_, write) =>
    Array.from({ length: 1 + pick(4) }, (_, index): OrchestrationV2DomainEvent => {
      const step = write * 5 + index + 1;
      const threadId = threads[pick(threads.length)]!;
      const name = `row-${pick(9)}`;
      const status = statuses[pick(statuses.length)]!;
      const runId = pick(3) === 0 ? null : RunId.make(`${threadId}:run-${pick(2)}`);
      const nodeId = pick(3) === 0 ? null : NodeId.make(`${threadId}:node-${pick(4)}`);
      const turn = pick(2) === 0 ? null : ProviderTurnId.make(`${threadId}:turn-${pick(2)}`);
      const envelope = {
        id: EventId.make(`event:${step}`),
        threadId,
        occurredAt: at(step),
        ...(runId === null ? {} : { runId }),
        ...(pick(12) === 0 ? { cleanup: true as const } : {}),
      };
      switch (pick(4)) {
        case 0: {
          const payload: OrchestrationV2ExecutionNode = {
            id: NodeId.make(`${threadId}:node-${name}`),
            threadId,
            runId,
            parentNodeId: nodeId,
            rootNodeId: NodeId.make(`${threadId}:root`),
            kind: "tool_call",
            status,
            countsForRun: pick(2) === 0,
            providerThreadId: ProviderThreadId.make(`${threadId}:provider`),
            providerTurnId: turn,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: at(1),
            completedAt: status === "running" ? null : at(step),
          };
          return { ...envelope, type: "node.updated", payload };
        }
        case 1:
          return {
            ...envelope,
            type: "message.updated",
            payload: {
              id: MessageId.make(`${threadId}:message-${name}`),
              threadId,
              runId,
              nodeId,
              role: "assistant",
              text: `"quoted" \\ ${"word ".repeat(pick(40))}\u2028 é 🙂`,
              attachments: [],
              streaming: status === "running",
              createdBy: "agent",
              creationSource: "provider",
              createdAt: at(1),
              updatedAt: at(step),
            },
          };
        case 2:
          return {
            ...envelope,
            type: "turn-item.updated",
            payload: {
              ...text(threadId, name, step).payload,
              type: "command_execution",
              id: TurnItemId.make(`${threadId}:command-${name}`),
              runId,
              nodeId,
              providerTurnId: turn,
              status,
              input: "ls",
              // Past what storage keeps of an output.
              output: pick(10) === 0 ? "line\n".repeat(80_000) : "ok",
              exitCode: status === "running" ? null : 0,
            } as OrchestrationV2TurnItem,
          };
        default:
          return {
            ...envelope,
            type: "turn-item.updated",
            payload: {
              ...text(threadId, name, step, `text ${step}`).payload,
              runId,
              nodeId,
              providerTurnId: turn,
              status,
              streaming: status === "running",
            },
          };
      }
    }),
  );
};

/** Puts the writes in line while the writer is taken, so they are saved in shared groups. */
const writeTogether = (writes: ReadonlyArray<ReadonlyArray<OrchestrationV2DomainEvent>>) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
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
    const waiting = yield* Effect.forEach(writes, (events) =>
      Effect.forkChild(sink.write({ events }), { startImmediately: true }),
    );
    yield* Deferred.succeed(release, undefined);
    return yield* Effect.forEach(waiting, (write) => Fiber.await(write));
  });

const TABLES = [
  "orchestration_events",
  "orchestration_v2_projection_threads",
  "orchestration_v2_projection_nodes",
  "orchestration_v2_projection_messages",
  "orchestration_v2_projection_turn_items",
  "orchestration_v2_turn_item_positions",
] as const;
const storedRows = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* Effect.forEach(TABLES, (table) =>
    Effect.map(sql`SELECT * FROM ${sql.literal(table)} ORDER BY 1, 2`, (rows) => ({
      table,
      rows,
    })),
  );
});

it.effect.each([1, 2, 3, 4, 5, 6])(
  "streamed rows saved together leave what they leave one at a time (seed %i)",
  (seed) =>
    Effect.gen(function* () {
      const threads = ["a", "b", "c"].map((id) => ThreadId.make(id));
      const writes = randomWrites(seed, threads);
      const store = (direct: boolean) =>
        Effect.gen(function* () {
          const sink = yield* EventSink.EventSinkV2;
          const sql = yield* SqlClient.SqlClient;
          yield* sink.write({ events: threads.map(created) });
          // One known run, so items move from the range of an unknown run into its own.
          yield* sql`
            INSERT INTO orchestration_v2_projection_runs (
              run_id, thread_id, ordinal, provider, status, requested_at, payload_json
            ) VALUES ('a:run-1', 'a', 4, 'codex', 'running', '2026-01-01T00:00:00.000Z', '{}')
          `;
          const saved = direct
            ? yield* writeTogether(writes)
            : yield* Effect.forEach(writes, (events) => Effect.exit(sink.write({ events })));
          return { answers: saved.map((exit) => Exit.getSuccess(exit)), rows: yield* storedRows };
        }).pipe(Effect.provide(layerSink({ direct }), { local: true }));
      const together = yield* store(true);
      const single = yield* store(false);
      assert.deepEqual(together.rows, single.rows);
      // Callers hear the same events, in the same places.
      assert.deepEqual(together.answers, single.answers);
    }),
);

it.effect("one bad row fails its own write and none of its neighbours'", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const threads = ["a", "b", "c"].map((id) => ThreadId.make(id));
    yield* sink.write({ events: threads.map(created) });
    yield* sql`
      CREATE TEMP TRIGGER refuse_one BEFORE INSERT ON orchestration_v2_projection_turn_items
      WHEN NEW.turn_item_id = 'b:bad'
      BEGIN SELECT RAISE(ABORT, 'refused'); END
    `;
    const exits = yield* writeTogether([
      [text(threads[0]!, "first", 1)],
      // Its good row was stored before the bad one failed: both must go.
      [text(threads[1]!, "good", 2), text(threads[1]!, "bad", 3)],
      [text(threads[2]!, "last", 4)],
    ]);
    assert.deepEqual(exits.map(Exit.isSuccess), [true, false, true]);
    assert.deepEqual(
      (yield* sql<{ event_id: string }>`
        SELECT event_id FROM orchestration_events
        WHERE event_type = 'turn-item.updated' ORDER BY sequence
      `).map((row) => row.event_id),
      ["event:a:first:1", "event:c:last:4"],
    );
    assert.deepEqual(
      yield* sql`SELECT turn_item_id FROM orchestration_v2_projection_turn_items ORDER BY 1`,
      [{ turn_item_id: "a:first" }, { turn_item_id: "c:last" }],
    );
  }).pipe(Effect.provide(layerSink({ direct: true }))),
);

it.effect("streamed rows wait for a full disk and are then stored once, in order", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const thread = ThreadId.make("a");
    yield* sink.write({ events: [created(thread)] });
    const [{ page_count: pages }] = (yield* sql`PRAGMA page_count`) as unknown as [
      { page_count: number },
    ];
    yield* sql.unsafe(`PRAGMA max_page_count = ${pages + 2}`);
    const long = "x".repeat(20_000);
    const writing = yield* Effect.forkChild(
      writeTogether([
        [text(thread, "one", 1, long)],
        [text(thread, "two", 2, long)],
        [text(thread, "one", 3, `${long}!`)],
      ]),
    );
    // Second by second: a retry that is not through yet must not sleep past the end of a jump.
    for (let second = 0; second < 20; second += 1) yield* TestClock.adjust("1 second");
    assert.equal(writing.pollUnsafe(), undefined);
    assert.deepEqual(
      yield* sql`SELECT event_id FROM orchestration_events WHERE event_type = 'turn-item.updated'`,
      [],
    );
    yield* sql.unsafe("PRAGMA max_page_count = 1000000");
    while (writing.pollUnsafe() === undefined) yield* TestClock.adjust("1 second");
    assert.deepEqual((yield* Fiber.join(writing)).map(Exit.isSuccess), [true, true, true]);
    assert.deepEqual(
      yield* sql`
        SELECT event_id FROM orchestration_events
        WHERE event_type = 'turn-item.updated' ORDER BY sequence
      `,
      [{ event_id: "event:a:one:1" }, { event_id: "event:a:two:2" }, { event_id: "event:a:one:3" }],
    );
    assert.deepEqual(
      yield* sql`
        SELECT turn_item_id, ordinal, length(json_extract(payload_json, '$.text')) AS chars
        FROM orchestration_v2_projection_turn_items ORDER BY ordinal
      `,
      [
        { turn_item_id: "a:one", ordinal: 1, chars: 20_001 },
        { turn_item_id: "a:two", ordinal: 2, chars: 20_000 },
      ],
    );
  }).pipe(Effect.provide(layerSink({ direct: true }))),
);

it.effect("a chat keeps the time of its last streamed row, and a clean-up row moves none", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const sql = yield* SqlClient.SqlClient;
    const [a, b] = [ThreadId.make("a"), ThreadId.make("b")];
    yield* sink.write({ events: [created(a), created(b)] });
    yield* writeTogether([
      [text(a, "one", 1)],
      [text(a, "one", 7)],
      [{ ...text(a, "two", 9), cleanup: true }],
      [{ ...text(b, "one", 9), cleanup: true }],
    ]);
    assert.deepEqual(
      yield* sql`
        SELECT thread_id, updated_at, json_extract(payload_json, '$.updatedAt') AS payload_time
        FROM orchestration_v2_projection_threads ORDER BY thread_id
      `,
      [
        {
          thread_id: "a",
          updated_at: DateTime.formatIso(at(7)),
          payload_time: DateTime.formatIso(at(7)),
        },
        {
          thread_id: "b",
          updated_at: DateTime.formatIso(at(0)),
          payload_time: DateTime.formatIso(at(0)),
        },
      ],
    );
  }).pipe(Effect.provide(layerSink({ direct: true }))),
);
