import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import {
  subagentRootThreadIdSql,
  subagentThreadSql,
  userAuthoredMessageSql,
} from "../shellReadSql.ts";

it.effect(
  "indexes user-authored messages and active subagent families across corrupt JSON and edits",
  () =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: 65 });
      const sql = yield* SqlClient.SqlClient;
      const when = "2026-12-21T10:00:00.000Z";
      for (const [id, archivedAt, body] of [
        [
          "root",
          null,
          '{"lineage":{"rootThreadId":"root","parentThreadId":null,"relationshipToParent":"root"}}',
        ],
        [
          "child-active",
          null,
          '{"lineage":{"rootThreadId":"root","parentThreadId":"root","relationshipToParent":"subagent"}}',
        ],
        [
          "child-archived",
          when,
          '{"lineage":{"rootThreadId":"root","parentThreadId":"root","relationshipToParent":"subagent"}}',
        ],
        ["broken", null, "{"],
      ] as const) {
        yield* sql`INSERT INTO orchestration_v2_projection_threads
          (thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,archived_at,payload_json)
          VALUES (${id},'p','t','codex','full-access','default',${when},${when},${archivedAt},${body})`;
      }
      for (const [id, threadId, role, body] of [
        ["human", "root", "user", '{"text":"hi","createdBy":"user"}'],
        ["delegated", "child-active", "user", '{"text":"do work","createdBy":"agent"}'],
        ["reply", "root", "assistant", '{"text":"ok","createdBy":"user"}'],
        ["invalid", "root", "user", "{"],
      ] as const) {
        yield* sql`INSERT INTO orchestration_v2_projection_messages
          (message_id,thread_id,role,streaming,created_at,updated_at,payload_json)
          VALUES (${id},${threadId},${role},0,${when},${when},${body})`;
      }

      yield* runMigrations();

      const authored = (threadId: string) =>
        sql<{ id: string }>`SELECT message_id AS id
          FROM orchestration_v2_projection_messages
            INDEXED BY orchestration_v2_projection_messages_latest_user_authored_idx
          WHERE thread_id = ${threadId} AND role = 'user' AND ${sql.literal(userAuthoredMessageSql())}
          ORDER BY updated_at DESC, message_id DESC LIMIT 1`;
      const family = sql<{ id: string }>`SELECT thread_id AS id
        FROM orchestration_v2_projection_threads
          INDEXED BY orchestration_v2_projection_threads_subagent_root_idx
        WHERE deleted_at IS NULL AND archived_at IS NULL
          AND ${sql.literal(subagentThreadSql())}
          AND ${sql.literal(subagentRootThreadIdSql())} = 'root'
        ORDER BY updated_at ASC, thread_id ASC`;

      const authoredPlan = yield* sql<{ detail: string }>`EXPLAIN QUERY PLAN ${authored("root")}`;
      assert.include(
        authoredPlan.map((row) => row.detail).join(", "),
        "orchestration_v2_projection_messages_latest_user_authored_idx",
      );
      const familyPlan = yield* sql<{ detail: string }>`EXPLAIN QUERY PLAN ${family}`;
      assert.include(
        familyPlan.map((row) => row.detail).join(", "),
        "orchestration_v2_projection_threads_subagent_root_idx",
      );
      assert.notInclude(
        familyPlan.map((row) => row.detail).join(", "),
        "USE TEMP B-TREE FOR ORDER BY",
      );

      assert.deepEqual(yield* authored("root"), [{ id: "human" }]);
      assert.deepEqual(yield* authored("child-active"), []);
      assert.deepEqual(yield* family, [{ id: "child-active" }]);

      yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = '{"text":"hi","createdBy":"agent"}' WHERE message_id = 'human'`;
      yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json = '{"text":"fixed","createdBy":"user"}' WHERE message_id = 'invalid'`;
      yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at = NULL WHERE thread_id = 'child-archived'`;
      assert.deepEqual(yield* authored("root"), [{ id: "invalid" }]);
      assert.deepEqual(yield* family, [{ id: "child-active" }, { id: "child-archived" }]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
