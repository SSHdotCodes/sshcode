import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import {
  compactMessageSql,
  hasContextHandoffSql,
  linkedPullRequestSql,
  startedAtSql,
  retryStatusSql,
  workspacePreparationSql,
} from "../turnStartSql.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // The current prompt and its recovery source already have message IDs.
  // Only past compact markers need a lookup across the conversation.
  yield* sql`
    CREATE INDEX orchestration_v2_projection_messages_compact_idx
      ON orchestration_v2_projection_messages(thread_id, message_id)
      WHERE ${sql.literal(compactMessageSql)}
  `;

  // A cold dispatch reads the scalar history in order. Keep it in the
  // index so even a command inside a write transaction skips run bodies.
  yield* sql`
    CREATE INDEX orchestration_v2_projection_runs_dispatch_idx
      ON orchestration_v2_projection_runs(
        thread_id, ordinal, run_id, status, completed_at,
        ${sql.literal(startedAtSql)}, ${sql.literal(retryStatusSql)}, ${sql.literal(workspacePreparationSql)},
        ${sql.literal(hasContextHandoffSql)}
      )
  `;

  yield* sql`
    CREATE INDEX orchestration_v2_projection_threads_pull_requests_idx
      ON orchestration_v2_projection_threads(updated_at, thread_id)
      WHERE deleted_at IS NULL AND archived_at IS NULL AND ${sql.literal(linkedPullRequestSql)}
  `;
});
