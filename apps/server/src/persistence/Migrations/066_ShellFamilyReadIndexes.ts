import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  subagentRootThreadIdSql,
  subagentThreadSql,
  userAuthoredMessageSql,
} from "../shellReadSql.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Subagents have no user-authored messages, so scanning the general
  // role='user' index reads every delegated prompt's payload_json per child.
  yield* sql`
    CREATE INDEX orchestration_v2_projection_messages_latest_user_authored_idx
      ON orchestration_v2_projection_messages(thread_id, updated_at DESC, message_id DESC)
      WHERE role = 'user' AND ${sql.literal(userAuthoredMessageSql())}
  `;

  // getThreadFamily lists active subagent children for one root thread in
  // (updated_at, thread_id) order without scanning every thread payload.
  yield* sql`
    CREATE INDEX orchestration_v2_projection_threads_subagent_root_idx
      ON orchestration_v2_projection_threads(
        ${sql.literal(subagentRootThreadIdSql())},
        updated_at,
        thread_id
      )
      WHERE deleted_at IS NULL AND archived_at IS NULL AND ${sql.literal(subagentThreadSql())}
  `;
});
