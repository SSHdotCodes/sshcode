import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { runMigrations } from "../Migrations.ts";

const database = NodeSqliteClient.layer({ filename: ":memory:" });
const when = "2026-12-15T09:00:00.000Z";

it.effect("keeps recovery lookups accurate through an upgrade and subsequent state changes", () =>
  Effect.gen(function* () {
    yield* runMigrations({ toMigrationInclusive: 63 });
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    // A legacy child can have no assignment row. Broken historical JSON
    // cannot prevent a healthy thread's recovery or the upgrade.
    for (const [id, payload] of [
      ["parent", "{}"],
      [
        "child",
        '{"lineage":{"relationshipToParent":"subagent","parentThreadId":"parent"},"forkedFrom":{"type":"node","nodeId":"original"}}',
      ],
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
    for (const [ordinal, id, status, value] of [
      [1, "parent", "pending", '{"inputIntent":"steer"}'],
      [2, "child", "completed", '{"inputIntent":"promoted_queued_to_steer"}'],
      [3, "child", "pending", '{"inputIntent":"send"}'],
      [4, "corrupt", "pending", "{"],
    ] as const) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
        VALUES (${"item-" + ordinal}, ${id}, ${id}, ${ordinal}, 'user_message', ${status}, ${when}, ${value})
      `;
    }
    for (const [id, value] of [
      [
        "parent",
        '{"origin":"app_owned","completionWake":"always","completionDelivery":{"withNextTurn":true}}',
      ],
      ["child", '{"origin":"app_owned","completionDelivery":{"state":"delivered"}}'],
      ["corrupt", "{"],
    ] as const) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_subagents
          (subagent_id, thread_id, parent_node_id, provider, origin, status, updated_at, payload_json)
        VALUES (${id}, ${id}, 'node', 'codex', 'app_owned', 'completed', ${when}, ${value})
      `;
    }
    yield* runMigrations();
    const read = store.getRecoveryThreadIds;
    assert.deepStrictEqual(yield* read("unread-steers"), [ThreadId.make("parent")]);
    assert.deepStrictEqual(yield* read("delegated-completions"), [ThreadId.make("parent")]);
    assert.deepStrictEqual(yield* read("subagent-results"), [ThreadId.make("child")]);
    yield* sql`UPDATE orchestration_v2_projection_turn_items SET status = 'completed' WHERE turn_item_id = 'item-1'`;
    yield* sql`UPDATE orchestration_v2_projection_turn_items SET status = 'pending' WHERE turn_item_id = 'item-2'`;
    yield* sql`UPDATE orchestration_v2_projection_subagents
      SET payload_json = '{"origin":"app_owned","completionDelivery":{"state":"acknowledged"}}'
      WHERE subagent_id = 'parent'`;
    assert.deepStrictEqual(yield* read("unread-steers"), [ThreadId.make("child")]);
    assert.deepStrictEqual(yield* read("delegated-completions"), []);
    yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'running' WHERE thread_id = 'child'`;
    assert.deepStrictEqual(yield* read("unread-steers"), []);
    assert.deepStrictEqual(yield* read("subagent-results"), []);
    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{' WHERE thread_id = 'child'`;
    assert.deepStrictEqual(yield* read("subagent-results"), []);
  }).pipe(Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(database)))),
);
