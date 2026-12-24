import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import { undeliveredSubagentSql } from "../startupLookupSql.ts";

it.effect("finds a turn's subagents and provider turns, and results still to tell", () =>
  Effect.gen(function* () {
    yield* runMigrations({ toMigrationInclusive: 68 });
    const sql = yield* SqlClient.SqlClient;
    const when = "2026-12-15T19:00:00.000Z";
    for (const [id, origin, run, body] of [
      ["legacy", "app_owned", "run:1", "{}"],
      ["pending", "app_owned", "run:1", '{"completionDelivery":{"state":"pending"}}'],
      ["claimed", "app_owned", "run:2", '{"completionDelivery":{"state":"claimed"}}'],
      ["told", "app_owned", "run:2", '{"completionDelivery":{"state":"delivered"}}'],
      ["native", "provider_native", "run:2", "{}"],
      ["broken", "app_owned", "run:2", "{"],
    ] as const) {
      yield* sql`INSERT INTO orchestration_v2_projection_subagents
        (subagent_id,thread_id,run_id,parent_node_id,origin,provider,status,updated_at,payload_json)
        VALUES (${id},'lead',${run},'node',${origin},'codex','completed',${when},${body})`;
    }
    for (const [id, attempt, ordinal] of [
      ["first", "attempt:1", 1],
      ["second", "attempt:1", 2],
      ["other", "attempt:2", 3],
      ["free", null, 4],
    ] as const) {
      yield* sql`INSERT INTO orchestration_v2_projection_provider_turns
        (provider_turn_id,thread_id,provider_thread_id,node_id,run_attempt_id,ordinal,status,payload_json)
        VALUES (${id},'lead','session','node',${attempt},${ordinal},'completed','{}')`;
    }
    yield* runMigrations();

    const undelivered = sql<{ readonly id: string }>`
      SELECT subagent_id AS id FROM orchestration_v2_projection_subagents
        INDEXED BY orchestration_v2_projection_subagents_undelivered_idx
      WHERE thread_id = 'lead' AND ${sql.literal(undeliveredSubagentSql)} ORDER BY id`;
    const spawned = sql<{ readonly id: string }>`
      SELECT subagent_id AS id FROM orchestration_v2_projection_subagents
        INDEXED BY orchestration_v2_projection_subagents_run_idx
      WHERE run_id = 'run:1' ORDER BY id`;
    const turns = sql<{ readonly id: string }>`
      SELECT provider_turn_id AS id FROM orchestration_v2_projection_provider_turns
        INDEXED BY orchestration_v2_projection_provider_turns_attempt_idx
      WHERE run_attempt_id = 'attempt:1' AND thread_id = 'lead' ORDER BY id`;
    const ids = (rows: ReadonlyArray<{ readonly id: string }>) => rows.map((row) => row.id);
    assert.deepEqual(ids(yield* undelivered), ["claimed", "legacy", "pending"]);
    assert.deepEqual(ids(yield* spawned), ["legacy", "pending"]);
    assert.deepEqual(ids(yield* turns), ["first", "second"]);

    yield* sql`UPDATE orchestration_v2_projection_subagents
      SET payload_json = '{"completionDelivery":{"state":"acknowledged"}}' WHERE subagent_id = 'legacy'`;
    yield* sql`UPDATE orchestration_v2_projection_subagents SET payload_json = '{}' WHERE subagent_id = 'broken'`;
    yield* sql`UPDATE orchestration_v2_projection_subagents SET run_id = 'run:1' WHERE subagent_id = 'told'`;
    assert.deepEqual(ids(yield* undelivered), ["broken", "claimed", "pending"]);
    assert.deepEqual(ids(yield* spawned), ["legacy", "pending", "told"]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
