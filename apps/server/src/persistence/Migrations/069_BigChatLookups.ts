import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { undeliveredSubagentSql } from "../startupLookupSql.ts";

/** A lead chat's turns read a few of its thousands of subagents and provider turns. */
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // The subagents one turn spawned: read when the turn ends and when a result arrives.
  yield* sql`
    CREATE INDEX orchestration_v2_projection_subagents_run_idx
      ON orchestration_v2_projection_subagents(run_id)
  `;

  // The subagents still working or with a result to tell: read by Stop.
  yield* sql`
    CREATE INDEX orchestration_v2_projection_subagents_undelivered_idx
      ON orchestration_v2_projection_subagents(thread_id) WHERE ${sql.literal(undeliveredSubagentSql)}
  `;

  // The provider turns of one attempt: read by every steer, stop and result.
  yield* sql`
    CREATE INDEX orchestration_v2_projection_provider_turns_attempt_idx
      ON orchestration_v2_projection_provider_turns(run_attempt_id, thread_id)
  `;
});
