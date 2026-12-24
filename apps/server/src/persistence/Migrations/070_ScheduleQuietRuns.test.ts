import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

it.effect("keeps the schedules a database already has, with nothing counted yet", () =>
  Effect.gen(function* () {
    yield* runMigrations({ toMigrationInclusive: 69 });
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO scheduled_tasks
      (task_id,title,prompt,enabled,schedule_json,project_id,thread_id,workspace_strategy_json,
       model_selection_json,runtime_mode,interaction_mode,created_by,creation_source,created_at,
       updated_at,last_run_status,run_count)
      VALUES ('task','Mail','Check the mail',1,'{"type":"interval","everyMs":1800000}','project',
       'chat','{"type":"root"}','{"instanceId":"codex","model":"m"}','full-access','default','user',
       'web','2026-12-24T08:00:00.000Z','2026-12-24T08:00:00.000Z','succeeded',7)`;
    assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 70 }), [
      [70, "ScheduleQuietRuns"],
    ]);
    assert.deepEqual(yield* sql`SELECT title, run_count, quiet_runs_json FROM scheduled_tasks`, [
      { title: "Mail", run_count: 7, quiet_runs_json: null },
    ]);
    assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 70 }), []);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);
