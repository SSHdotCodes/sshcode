import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** No query reads these, and every event and every agent step paid to keep them. */
export const UNUSED_INDEXES = [
  "idx_orch_events_stream_sequence",
  "idx_orch_events_correlation_id",
  "orchestration_v2_projection_nodes_parent_idx",
  "orchestration_v2_projection_nodes_provider_turn_idx",
] as const;

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const name of UNUSED_INDEXES) yield* sql`DROP INDEX IF EXISTS ${sql(name)}`;
});
