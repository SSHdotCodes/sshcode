import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { nodePayloadSql, shortenNodePayloads } from "./nodePayload.ts";

it.live("shortens a long table slice by slice and gives its pages back", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      WITH RECURSIVE counter(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM counter WHERE i < 250)
      INSERT INTO orchestration_v2_projection_nodes (node_id, thread_id, root_node_id, kind, status, payload_json)
      SELECT 'node-' || i || ${"x".repeat(150)}, ${"t".repeat(150)}, ${"r".repeat(150)}, 'tool_call', 'completed', '{}'
      FROM counter
    `;
    const whole = sql.literal(nodePayloadSql());
    const table = sql.literal("orchestration_v2_projection_nodes");
    // As an older build stored them: everything a second time.
    yield* sql`UPDATE ${table} SET payload_json = '{"countsForRun":false,"nativeItemRef":null}'`;
    yield* sql`CREATE TABLE copied AS SELECT rowid AS row_id, *, ${whole} AS whole FROM ${table}`;
    yield* sql`DELETE FROM ${table}`;
    yield* sql`
      INSERT INTO ${table} (rowid, node_id, thread_id, root_node_id, kind, status, payload_json)
      SELECT row_id, node_id, thread_id, root_node_id, kind, status, whole FROM copied
    `;
    const rows = sql`SELECT rowid AS row_id, node_id, ${whole} AS whole FROM ${table} ORDER BY rowid`;
    const pages = sql<{ readonly used: number }>`
      SELECT (SELECT page_count FROM pragma_page_count) - (SELECT freelist_count FROM pragma_freelist_count) AS used
    `.pipe(Effect.map(([row]) => row!.used));
    const before = { rows: yield* rows, pages: yield* pages };

    const saved: number[] = [];
    const pass = shortenNodePayloads({
      afterRowId: 0,
      saveShortenedThrough: (rowId) => Effect.sync(() => saved.push(rowId)),
    });
    assert.equal(yield* pass, 250);
    assert.deepEqual(saved, [250]);
    assert.deepEqual(yield* rows, before.rows);
    assert.isBelow(yield* pages, before.pages - 40);
    assert.equal(yield* pass, 0);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
