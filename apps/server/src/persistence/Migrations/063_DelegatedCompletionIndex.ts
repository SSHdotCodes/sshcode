import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // A delivery can outlive a run of any status. Match the startup recovery
  // predicate exactly, including its handling of unreadable historical rows.
  yield* sql`
    CREATE INDEX orchestration_v2_projection_runs_delivery_idx
    ON orchestration_v2_projection_runs(thread_id)
    WHERE CASE WHEN json_valid(payload_json)
      THEN json_type(payload_json, '$.delegatedCompletion.delivery') = 'object'
      ELSE 0 END
  `;
});
