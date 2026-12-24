import { assert, it } from "@effect/vitest";
import { SECRET_REQUEST_TURN_ITEM_ID_PREFIX, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { runMigrations } from "../Migrations.ts";

const database = NodeSqliteClient.layer({ filename: ":memory:" });
const when = "2026-12-15T09:00:00.000Z";
const later = "2026-12-15T09:05:00.000Z";

it.effect(
  "backfills and maintains pending secret and user-message lookup tables across upgrade",
  () =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: 66 });
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;

      for (const [id, payload] of [
        ["t1", "{}"],
        ["t2", '{"pendingAccountMove":{"targetInstanceId":"codex"}}'],
        ["corrupt", "{"],
      ] as const) {
        yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
        VALUES (${id}, 'project', ${id}, 'codex', 'full-access', 'default', ${when}, ${when}, ${payload})
      `;
        yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES (${id}, ${id}, 1, 'codex', 'completed', ${when}, '{}')
      `;
      }

      const waitingSecret = `${SECRET_REQUEST_TURN_ITEM_ID_PREFIX}waiting`;
      const settledSecret = `${SECRET_REQUEST_TURN_ITEM_ID_PREFIX}settled`;
      yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
      VALUES
        (${waitingSecret}, 't1', 't1', 1, 'secret_request', 'waiting', ${when}, '{}'),
        (${settledSecret}, 't1', 't1', 2, 'secret_request', 'completed', ${when}, '{}'),
        ('msg:pending', 't1', 't1', 3, 'user_message', 'pending', ${when}, '{"inputIntent":"steer"}'),
        ('msg:done', 't2', 't2', 1, 'user_message', 'completed', ${when}, '{"inputIntent":"promoted_queued_to_steer"}'),
        ('msg:corrupt', 'corrupt', 'corrupt', 1, 'user_message', 'pending', ${when}, '{')
    `;
      yield* sql`
      INSERT INTO orchestration_v2_projection_subagents
        (subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at, payload_json)
      VALUES
        ('sub:corrupt', 'corrupt', 'node', 'codex', 'app_owned', 'completed', ${when}, '{')
    `;

      // Upgrade to migration 67 safely even with corrupt historical payloads.
      yield* runMigrations();

      assert.deepStrictEqual(
        yield* sql<{
          turn_item_id: string;
        }>`SELECT turn_item_id FROM orchestration_v2_pending_secret_requests`,
        [{ turn_item_id: waitingSecret }],
      );
      assert.deepStrictEqual(
        (yield* sql<{
          turn_item_id: string;
        }>`SELECT turn_item_id FROM orchestration_v2_pending_user_messages ORDER BY turn_item_id`).map(
          (row) => row.turn_item_id,
        ),
        ["msg:corrupt", "msg:pending"],
      );
      assert.deepStrictEqual(yield* store.getRecoveryThreadIds("unread-steers"), [
        ThreadId.make("t1"),
      ]);
      assert.deepStrictEqual(yield* store.getRecoveryThreadIds("runtime"), [ThreadId.make("t2")]);

      // Trigger updates: resolving secret removes it; inserting a new waiting secret adds it.
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET status = 'completed' WHERE turn_item_id = ${waitingSecret}`;
      assert.deepStrictEqual(
        yield* sql`SELECT turn_item_id FROM orchestration_v2_pending_secret_requests`,
        [],
      );
      const secondSecret = `${SECRET_REQUEST_TURN_ITEM_ID_PREFIX}second`;
      yield* sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
      VALUES (${secondSecret}, 't2', 't2', 2, 'secret_request', 'waiting', ${later}, '{}')
    `;
      assert.deepStrictEqual(
        yield* sql<{ turn_item_id: string; thread_id: string }>`
        SELECT turn_item_id, thread_id FROM orchestration_v2_pending_secret_requests
      `,
        [{ turn_item_id: secondSecret, thread_id: "t2" }],
      );
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = ${secondSecret}`;
      assert.deepStrictEqual(
        yield* sql`SELECT turn_item_id FROM orchestration_v2_pending_secret_requests`,
        [],
      );

      // Trigger updates on user_message pending status.
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET status = 'completed' WHERE turn_item_id = 'msg:pending'`;
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET status = 'pending' WHERE turn_item_id = 'msg:done'`;
      assert.deepStrictEqual(yield* store.getRecoveryThreadIds("unread-steers"), [
        ThreadId.make("t2"),
      ]);
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id = 'msg:done'`;
      assert.deepStrictEqual(yield* store.getRecoveryThreadIds("unread-steers"), []);
    }).pipe(Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(database)))),
);
