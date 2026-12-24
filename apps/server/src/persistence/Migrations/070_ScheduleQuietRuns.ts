import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** How many runs in a row found nothing, and the pause question that followed (see QuietRuns). */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE scheduled_tasks ADD COLUMN quiet_runs_json TEXT`;
});
