import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import {
  providerThreadNativeIdSql,
  subagentParentThreadIdSql,
  subagentRootThreadIdSql,
  subagentThreadSql,
} from "../shellReadSql.ts";

it.effect(
  "indexes provider bindings, lineage, and account runs across corrupt JSON and edits",
  () =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: 67 });
      const sql = yield* SqlClient.SqlClient;
      const when = "2026-12-21T10:00:00.000Z";
      for (const [id, body] of [
        [
          "root",
          '{"lineage":{"rootThreadId":"root","parentThreadId":null,"relationshipToParent":"root"}}',
        ],
        [
          "child-1",
          '{"lineage":{"rootThreadId":"root","parentThreadId":"root","relationshipToParent":"subagent"}}',
        ],
        ["broken-thread", "{"],
      ] as const) {
        yield* sql`INSERT INTO orchestration_v2_projection_threads
          (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
          VALUES (${id},'p','t','claudeAgent','full-access','default',${when},${when},${body})`;
      }
      for (const [id, threadId, instanceId, body] of [
        ["pt-root", "root", "claudeAgent", '{"nativeThreadRef":{"nativeId":"sess-root"}}'],
        ["pt-child", "child-1", "claudeAgent", '{"nativeThreadRef":{"nativeId":"sess-child"}}'],
        ["pt-broken", "root", "claudeAgent", "{"],
      ] as const) {
        yield* sql`INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id,thread_id,owner_node_id,provider,provider_session_id,status,first_run_ordinal,last_run_ordinal,updated_at,payload_json,provider_instance_id)
          VALUES (${id},${threadId},NULL,'claudeAgent',NULL,'active',1,1,${when},${body},${instanceId})`;
      }
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id,thread_id,ordinal,status,provider,provider_thread_id,requested_at,completed_at,payload_json,provider_instance_id)
        VALUES ('run-1','root',1,'completed','claudeAgent','pt-root',${when},${when},'{}','claudeAgent')`;
      yield* sql`INSERT INTO orchestration_v2_projection_run_attempts
        (attempt_id,thread_id,run_id,attempt_ordinal,root_node_id,provider,provider_thread_id,status,payload_json,provider_instance_id)
        VALUES ('att-1','root','run-1',1,'node-1','claudeAgent','pt-root','completed','{}','claudeAgent')`;

      yield* runMigrations();

      const lineageQuery = sql<{ id: string; parent: string | null }>`SELECT thread_id AS id,
          ${sql.literal(subagentParentThreadIdSql())} AS parent
        FROM orchestration_v2_projection_threads
          INDEXED BY orchestration_v2_projection_threads_usage_lineage_idx
        WHERE ${sql.literal(subagentThreadSql())}
          AND ${sql.literal(subagentRootThreadIdSql())} = 'root'`;
      const sessionQuery = sql<{ threadId: string; sessionId: string }>`SELECT
          thread_id AS threadId,
          ${sql.literal(providerThreadNativeIdSql())} AS sessionId
        FROM orchestration_v2_projection_provider_threads
          INDEXED BY orchestration_v2_projection_provider_threads_usage_session_idx
        WHERE owner_node_id IS NULL AND thread_id IS NOT NULL
          AND provider_instance_id = 'claudeAgent'
          AND ${sql.literal(providerThreadNativeIdSql())} = 'sess-root'`;
      const recentQuery = sql<{ threadId: string }>`SELECT thread_id AS threadId
        FROM orchestration_v2_projection_provider_threads
          INDEXED BY orchestration_v2_projection_provider_threads_usage_idx
        WHERE owner_node_id IS NULL AND thread_id IS NOT NULL
          AND provider_instance_id = 'claudeAgent'
        ORDER BY updated_at DESC`;
      const runsQuery = sql<{ count: number }>`SELECT COUNT(*) AS count
        FROM orchestration_v2_projection_runs
          INDEXED BY orchestration_v2_projection_runs_instance_idx
        WHERE provider_instance_id = 'claudeAgent'`;
      const attemptsQuery = sql<{ count: number }>`SELECT COUNT(*) AS count
        FROM orchestration_v2_projection_run_attempts
          INDEXED BY orchestration_v2_projection_run_attempts_instance_idx
        WHERE provider_instance_id = 'claudeAgent'`;

      for (const [query, expectedIndex] of [
        [lineageQuery, "orchestration_v2_projection_threads_usage_lineage_idx"],
        [sessionQuery, "orchestration_v2_projection_provider_threads_usage_session_idx"],
        [recentQuery, "orchestration_v2_projection_provider_threads_usage_idx"],
        [runsQuery, "orchestration_v2_projection_runs_instance_idx"],
        [attemptsQuery, "orchestration_v2_projection_run_attempts_instance_idx"],
      ] as const) {
        const plan = yield* sql<{ detail: string }>`EXPLAIN QUERY PLAN ${query}`;
        const joined = plan.map((row) => row.detail).join(", ");
        assert.include(joined, expectedIndex);
        assert.notInclude(joined, "USE TEMP B-TREE FOR ORDER BY");
      }

      assert.deepEqual(yield* lineageQuery, [{ id: "child-1", parent: "root" }]);
      assert.deepEqual(yield* sessionQuery, [{ threadId: "root", sessionId: "sess-root" }]);
      assert.deepEqual(yield* runsQuery, [{ count: 1 }]);
      assert.deepEqual(yield* attemptsQuery, [{ count: 1 }]);

      yield* sql`UPDATE orchestration_v2_projection_provider_threads
        SET payload_json = '{"nativeThreadRef":{"nativeId":"sess-fixed"}}'
        WHERE provider_thread_id = 'pt-broken'`;
      const fixedSession = yield* sql<{ threadId: string }>`SELECT thread_id AS threadId
        FROM orchestration_v2_projection_provider_threads
          INDEXED BY orchestration_v2_projection_provider_threads_usage_session_idx
        WHERE owner_node_id IS NULL AND thread_id IS NOT NULL
          AND provider_instance_id = 'claudeAgent'
          AND ${sql.literal(providerThreadNativeIdSql())} = 'sess-fixed'`;
      assert.deepEqual(fixedSession, [{ threadId: "root" }]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
