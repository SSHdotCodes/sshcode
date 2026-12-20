import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import {
  compactMessageSql,
  hasContextHandoffSql,
  linkedPullRequestSql,
  startedAtSql,
  retryStatusSql,
  workspacePreparationSql,
} from "../turnStartSql.ts";

it.effect(
  "indexes legacy compact commands, dispatch history and linked threads through edits",
  () =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: 64 });
      const sql = yield* SqlClient.SqlClient;
      const when = "2026-12-15T19:00:00.000Z";
      for (const [id, body] of [
        [
          "valid",
          '{"pullRequests":[{}],"contextHandoffId":"prior","automaticProviderRetry":{"status":"pending"}}',
        ],
        ["broken", "{"],
      ] as const) {
        yield* sql`INSERT INTO orchestration_v2_projection_threads
        (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
        VALUES (${id},'p','t','codex','full-access','default',${when},${when},${body})`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id,thread_id,ordinal,provider,status,requested_at,payload_json)
        VALUES (${id},${id},1,'codex','completed',${when},${body})`;
      }
      for (const [id, role, body] of [
        ["input", "user", JSON.stringify({ text: "\uFEFF /COMPACT\t\u3000" })],
        ["output", "assistant", '{"text":"/compact"}'],
        ["other", "user", '{"text":"/compact this"}'],
        ["invalid", "user", "{"],
      ] as const) {
        yield* sql`INSERT INTO orchestration_v2_projection_messages
        (message_id,thread_id,role,streaming,created_at,updated_at,payload_json)
        VALUES (${id},'valid',${role},0,${when},${when},${body})`;
      }
      yield* runMigrations();
      const markers = sql<{ id: string }>`SELECT message_id AS id
      FROM orchestration_v2_projection_messages INDEXED BY orchestration_v2_projection_messages_compact_idx
      WHERE thread_id='valid' AND ${sql.literal(compactMessageSql)}`;
      const links = sql<{ id: string }>`SELECT thread_id AS id
      FROM orchestration_v2_projection_threads INDEXED BY orchestration_v2_projection_threads_pull_requests_idx
      WHERE deleted_at IS NULL AND archived_at IS NULL AND ${sql.literal(linkedPullRequestSql)}`;
      const dispatch = sql`SELECT run_id,ordinal,status,completed_at,
      ${sql.literal(startedAtSql)} AS started, ${sql.literal(retryStatusSql)} AS retry,
      ${sql.literal(workspacePreparationSql)} AS preparation, ${sql.literal(hasContextHandoffSql)} AS handoff
      FROM orchestration_v2_projection_runs INDEXED BY orchestration_v2_projection_runs_dispatch_idx
      WHERE thread_id='valid' AND ordinal>0 AND ordinal<=1 ORDER BY ordinal`;
      const plan = yield* sql<{ detail: string }>`EXPLAIN QUERY PLAN ${dispatch}`;
      assert.include(
        plan.map((row) => row.detail).join(", "),
        "COVERING INDEX orchestration_v2_projection_runs_dispatch_idx",
      );
      assert.deepEqual(yield* markers, [{ id: "input" }]);
      assert.deepEqual(yield* links, [{ id: "valid" }]);
      assert.equal((yield* dispatch)[0]?.retry, "pending");
      assert.equal((yield* dispatch)[0]?.handoff, 1);
      yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json='{"text":"hello"}' WHERE message_id='input'`;
      yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json='{"text":"/compact"}' WHERE message_id='invalid'`;
      yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at=${when} WHERE thread_id='valid'`;
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json='{}' WHERE thread_id='valid'`;
      assert.deepEqual(yield* markers, [{ id: "invalid" }]);
      assert.deepEqual(yield* links, []);
      assert.isNull((yield* dispatch)[0]?.retry);
      assert.equal((yield* dispatch)[0]?.handoff, 0);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
