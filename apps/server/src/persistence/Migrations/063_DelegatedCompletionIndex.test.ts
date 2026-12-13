import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { runMigrations } from "../Migrations.ts";

const database = NodeSqliteClient.layer({ filename: ":memory:" });

it.effect(
  "indexes existing and changing deliveries across run statuses, tolerating invalid run JSON",
  () =>
    Effect.gen(function* () {
      yield* runMigrations({ toMigrationInclusive: 62 });
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const sql = yield* SqlClient.SqlClient;
      const when = "2026-10-04T01:00:00.000Z";
      const delivery = '{"delegatedCompletion":{"delivery":{"messageId":"m"}}}';
      for (const [name, status, body] of [
        ["old", "completed", delivery],
        ["busy", "running", "{}"],
        ["broken", "failed", "{"],
        ["cleared", "waiting", '{"delegatedCompletion":{"delivery":null}}'],
      ] as const) {
        yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json)
        VALUES (${name}, 'project', ${name}, 'codex', 'full-access', 'default', ${when}, ${when}, '{}')
      `;
        yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES (${name}, ${name}, 1, 'codex', ${status}, ${when}, ${body})
      `;
      }
      const read = () => store.getRecoveryThreadIds("delegated-completions");
      assert.deepStrictEqual(yield* read(), [ThreadId.make("old")]);
      yield* runMigrations();
      assert.deepStrictEqual(yield* read(), [ThreadId.make("old")]);
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = ${delivery} WHERE run_id = 'busy'`;
      assert.deepStrictEqual(yield* read(), [ThreadId.make("busy"), ThreadId.make("old")]);
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json = '{}' WHERE run_id = 'old'`;
      assert.deepStrictEqual(yield* read(), [ThreadId.make("busy")]);
    }).pipe(Effect.provide(ProjectionStore.layer.pipe(Layer.provideMerge(database)))),
);
