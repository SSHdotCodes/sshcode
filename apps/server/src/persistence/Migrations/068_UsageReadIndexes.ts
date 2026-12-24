import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  providerThreadNativeIdSql,
  subagentParentThreadIdSql,
  subagentRootThreadIdSql,
  subagentThreadSql,
} from "../shellReadSql.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // getUsageBindings reads recent provider thread native ids per account without decoding payloads.
  yield* sql`
    CREATE INDEX orchestration_v2_projection_provider_threads_usage_idx
      ON orchestration_v2_projection_provider_threads(
        provider_instance_id,
        updated_at DESC,
        thread_id,
        ${sql.literal(providerThreadNativeIdSql())}
      )
      WHERE owner_node_id IS NULL AND thread_id IS NOT NULL
  `;

  // Targeted weekly-share lookups resolve only session ids present in the window.
  yield* sql`
    CREATE INDEX orchestration_v2_projection_provider_threads_usage_session_idx
      ON orchestration_v2_projection_provider_threads(
        provider_instance_id,
        ${sql.literal(providerThreadNativeIdSql())},
        thread_id
      )
      WHERE owner_node_id IS NULL AND thread_id IS NOT NULL
  `;

  // Covers active and archived subagents of one root for chat usage lineage attribution.
  yield* sql`
    CREATE INDEX orchestration_v2_projection_threads_usage_lineage_idx
      ON orchestration_v2_projection_threads(
        ${sql.literal(subagentRootThreadIdSql())},
        thread_id,
        ${sql.literal(subagentParentThreadIdSql())}
      )
      WHERE ${sql.literal(subagentThreadSql())}
  `;

  // readAccountBindings filters runs and attempts by shared provider_instance_id.
  yield* sql`
    CREATE INDEX orchestration_v2_projection_run_attempts_instance_idx
      ON orchestration_v2_projection_run_attempts(provider_instance_id, run_id)
  `;
  yield* sql`
    CREATE INDEX orchestration_v2_projection_runs_instance_idx
      ON orchestration_v2_projection_runs(provider_instance_id, run_id)
  `;
});
