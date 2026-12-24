// @effect-diagnostics nodeBuiltinImport:off -- Counts the statements that reach SQLite.
import * as NodeSqlite from "node:sqlite";

import { assert, it } from "@effect/vitest";
import { RunId, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as TurnItemPositionStore from "./TurnItemPositionStore.ts";

const layerTest = TurnItemPositionStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

it.effect("reuses an item's position without attempting another allocation insert", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const input = {
      threadId: ThreadId.make("thread:position-reuse"),
      turnItemId: TurnItemId.make("item:streaming"),
      runId: null,
    };
    const first = yield* positions.allocate(input);
    assert.equal(first, 1);

    // BEFORE INSERT runs even when ON CONFLICT would discard the allocation.
    yield* sql`
      CREATE TEMP TRIGGER reject_redundant_position_insert
      BEFORE INSERT ON orchestration_v2_turn_item_positions
      WHEN EXISTS (
        SELECT 1 FROM orchestration_v2_turn_item_positions
        WHERE thread_id = NEW.thread_id AND turn_item_id = NEW.turn_item_id
      )
      BEGIN
        SELECT RAISE(ABORT, 'Existing item positions must be reused');
      END
    `;

    const next = yield* positions.allocate({
      ...input,
      turnItemId: TurnItemId.make("item:next"),
    });
    assert.equal(next, first + 1);
    assert.equal(yield* positions.allocate(input), first);
    assert.equal(
      yield* positions.allocate({
        ...input,
        runId: RunId.make("run:moved"),
        runOrdinal: 2,
      }),
      2_000_001,
    );
    assert.equal(
      yield* positions.allocate({ ...input, threadId: ThreadId.make("thread:other") }),
      1,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("moves a queued item into its projected run's position range", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const threadId = ThreadId.make("thread:run-position");
    const runId = RunId.make("run:position");
    const turnItemId = TurnItemId.make("item:queued");
    assert.equal(yield* positions.allocate({ threadId, turnItemId, runId: null }), 1);

    yield* sql`
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, status, requested_at, payload_json
      ) VALUES (${runId}, ${threadId}, 3, 'codex', 'running', '2026-01-01T00:00:00.000Z', '{}')
    `;

    const runningItem = { threadId, turnItemId, runId };
    assert.equal(yield* positions.allocate(runningItem), 3_000_001);
    assert.equal(yield* positions.allocate(runningItem), 3_000_001);
    assert.equal(
      yield* positions.allocate({ ...runningItem, threadId: ThreadId.make("thread:other") }),
      1,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("follows a run that gets another place after its item was read", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const threadId = ThreadId.make("thread:run-moves");
    const runId = RunId.make("run:moves");
    yield* sql`
      INSERT INTO orchestration_v2_projection_runs (
        run_id, thread_id, ordinal, provider, status, requested_at, payload_json
      ) VALUES (${runId}, ${threadId}, 5, 'codex', 'queued', '2026-01-01T00:00:00.000Z', '{}')
    `;
    const item = { threadId, turnItemId: TurnItemId.make("item:one"), runId };
    const other = { threadId, turnItemId: TurnItemId.make("item:two"), runId };
    assert.equal(yield* positions.allocate(item), 5_000_001);
    assert.equal(yield* positions.allocate(item), 5_000_001);
    assert.equal(yield* positions.allocate(other), 5_000_002);
    assert.equal(yield* positions.allocate(other), 5_000_002);

    // The run starts after a newer one, with this item in the same write.
    yield* sql`UPDATE orchestration_v2_projection_runs SET ordinal = 7 WHERE run_id = ${runId}`;
    positions.noteRun?.(runId, 7);
    assert.equal(yield* positions.allocate({ ...item, runOrdinal: 7 }), 7_000_001);
    assert.equal(yield* positions.allocate(item), 7_000_001);
    assert.equal(yield* positions.allocate(other), 7_000_002);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("gives a new item its position in one statement", () =>
  Effect.gen(function* () {
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const item = {
      threadId: ThreadId.make("thread:one-statement"),
      turnItemId: TurnItemId.make("item:new"),
      runId: RunId.make("run:not-projected"),
    };
    let statements = 0;
    const probe = new NodeSqlite.DatabaseSync(":memory:");
    const prototype = Object.getPrototypeOf(probe.prepare("SELECT 1"));
    probe.close();
    for (const method of ["run", "get", "all"] as const) {
      const original = prototype[method];
      prototype[method] = function counting(this: unknown, ...params: ReadonlyArray<unknown>) {
        statements += 1;
        return original.apply(this, params);
      };
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          prototype[method] = original;
        }),
      );
    }
    const counted = positions.allocate(item);
    assert.equal(yield* counted, 1);
    assert.equal(statements, 1);
    // Read once after it was given out, then remembered.
    assert.equal(yield* counted, 1);
    assert.equal(statements, 2);
    assert.equal(yield* counted, 1);
    assert.equal(statements, 2);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("does not trust a position its caller rolled back", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const positions = yield* TurnItemPositionStore.TurnItemPositionStoreV2;
    const threadId = ThreadId.make("thread:rolled-back");
    const lost = { threadId, turnItemId: TurnItemId.make("item:lost"), runId: null };
    const kept = { threadId, turnItemId: TurnItemId.make("item:kept"), runId: null };
    yield* sql
      .withTransaction(Effect.andThen(positions.allocate(lost), Effect.fail("undo")))
      .pipe(Effect.flip);

    // The next item takes the place the rolled-back one had, so that one must get another.
    assert.equal(yield* positions.allocate(kept), 1);
    assert.equal(yield* positions.allocate(lost), 2);
    assert.deepEqual(
      yield* sql`
        SELECT turn_item_id, ordinal FROM orchestration_v2_turn_item_positions
        WHERE thread_id = ${threadId} ORDER BY ordinal
      `,
      [
        { turn_item_id: "item:kept", ordinal: 1 },
        { turn_item_id: "item:lost", ordinal: 2 },
      ],
    );
  }).pipe(Effect.provide(layerTest)),
);
