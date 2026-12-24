import { assert, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layerDatabase = Layer.mergeAll(
  SqlitePersistence.layerMemory,
  ProjectionStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
);

const threadId = ThreadId.make("thread:long");
const COUNT = 650;

/** Messages of growing length, three to an ordinal, with rows a turn start skips in between. */
const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = Array.from({ length: COUNT }, (_, index) => {
    const skipped = index % 5 === 0;
    const id = `item:${String(index).padStart(4, "0")}`;
    const payload = {
      id,
      threadId,
      runId: RunId.make("run:long"),
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: Math.floor(index / 3),
      status: "completed",
      title: null,
      startedAt: null,
      completedAt: null,
      updatedAt: "2026-12-23T00:00:00.000Z",
      type: "assistant_message",
      messageId: MessageId.make(`message:${index}`),
      text: "x".repeat(index),
      streaming: false,
    };
    return {
      turn_item_id: id,
      thread_id: threadId,
      run_id: payload.runId,
      ordinal: payload.ordinal,
      type: skipped ? "dynamic_tool" : payload.type,
      status: "completed",
      updated_at: payload.updatedAt,
      payload_json: skipped ? "not read" : JSON.stringify(payload),
    };
  });
  yield* sql`INSERT INTO orchestration_v2_projection_turn_items ${sql.insert(rows)}`;
});

const cost = (items: ReadonlyArray<OrchestrationV2TurnItem>) =>
  items.reduce((sum, item) => sum + (item.type === "assistant_message" ? item.text.length : 0), 0);

it.effect("adds up a long history in slices to the same number as reading it whole", () =>
  Effect.gen(function* () {
    yield* seed;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const slices: Array<ReadonlyArray<OrchestrationV2TurnItem>> = [];
    const sum = yield* store.sumTurnStartHistory(
      threadId,
      (items) => {
        slices.push(items);
        return cost(items);
      },
      Infinity,
    );
    const whole = yield* store.getTurnStartHistory(threadId);
    assert.equal(sum, cost(whole));
    assert.isAbove(slices.length, 1);
    assert.deepEqual(
      slices.flat().map((item) => item.id),
      whole.map((item) => item.id).toReversed(),
    );
    assert.equal(
      yield* store.sumTurnStartHistory(ThreadId.make("thread:empty"), cost, Infinity),
      0,
    );
  }).pipe(Effect.provide(layerDatabase)),
);

it.effect("stops reading once the sum is past what matters", () =>
  Effect.gen(function* () {
    yield* seed;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    let read = 0;
    const sum = yield* store.sumTurnStartHistory(
      threadId,
      (items) => {
        read += items.length;
        return cost(items);
      },
      1_000,
    );
    assert.isAbove(sum, 1_000);
    assert.isBelow(read, COUNT / 2);
  }).pipe(Effect.provide(layerDatabase)),
);
