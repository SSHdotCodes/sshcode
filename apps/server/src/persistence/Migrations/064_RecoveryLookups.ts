import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Match getRecoveryThreadIds. Reuse the existing partial user message
  // index for steers: indexing the entire turn log here stalls large upgrades.
  yield* sql`
    CREATE INDEX orchestration_v2_projection_subagents_open_result_idx
    ON orchestration_v2_projection_subagents(child_thread_id)
    WHERE CASE WHEN json_valid(payload_json) THEN
      json_extract(payload_json, '$.origin') = 'app_owned'
      AND json_extract(payload_json, '$.result') IS NULL
    ELSE 0 END
  `;

  yield* sql`
    CREATE INDEX orchestration_v2_projection_subagents_pending_delivery_idx
    ON orchestration_v2_projection_subagents(thread_id)
    WHERE status IN ('completed', 'failed', 'cancelled', 'interrupted')
      AND CASE WHEN json_valid(payload_json) THEN
        json_extract(payload_json, '$.origin') = 'app_owned'
        AND (COALESCE(json_extract(payload_json, '$.completionWake'), 'settled_only') = 'settled_only'
          OR json_extract(payload_json, '$.completionDelivery.withNextTurn') = 1)
        AND COALESCE(json_extract(payload_json, '$.completionDelivery.state'), 'pending') NOT IN ('acknowledged', 'delivered', 'disposed')
      ELSE 0 END
  `;

  // A child can outlive its assignment row. Keep enough lineage here to
  // check for a missing transfer without opening every historical thread.
  yield* sql`
    CREATE INDEX orchestration_v2_projection_threads_local_child_idx
    ON orchestration_v2_projection_threads(thread_id,
      json_extract(payload_json, '$.lineage.parentThreadId'), json_extract(payload_json, '$.forkedFrom.nodeId'))
    WHERE CASE WHEN json_valid(payload_json) THEN
      json_extract(payload_json, '$.lineage.relationshipToParent') = 'subagent'
      AND json_extract(payload_json, '$.lineage.parentEnvironmentId') IS NULL
      AND json_extract(payload_json, '$.lineage.parentThreadId') IS NOT NULL
      AND json_extract(payload_json, '$.forkedFrom.type') = 'node'
    ELSE 0 END
  `;
});
