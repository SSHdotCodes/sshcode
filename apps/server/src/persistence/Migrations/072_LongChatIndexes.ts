import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Opening a chat needs the newest turns of it and whatever still runs. These indexes knew only
 * the chat, so every turn and subagent it ever had was read from its own place in the file to
 * look at its status. With the filtered columns in the index, only the wanted rows are read.
 *
 * They keep their names and their first columns: an older version works with them as before.
 */
export const LONG_CHAT_INDEXES = {
  orchestration_v2_projection_run_attempts_thread_idx:
    "orchestration_v2_projection_run_attempts(thread_id, run_id, status)",
  orchestration_v2_projection_provider_turns_thread_idx:
    "orchestration_v2_projection_provider_turns(thread_id, status, node_id, provider_turn_id)",
  orchestration_v2_projection_checkpoints_thread_idx:
    "orchestration_v2_projection_checkpoints(thread_id, status, run_id, node_id, checkpoint_id)",
  orchestration_v2_projection_subagents_thread_idx:
    "orchestration_v2_projection_subagents(thread_id, started_at, subagent_id, status, run_id, parent_node_id)",
  orchestration_v2_projection_context_transfers_source_thread_idx:
    "orchestration_v2_projection_context_transfers(source_thread_id, type, target_thread_id, status, target_run_id)",
  orchestration_v2_projection_context_transfers_target_thread_idx:
    "orchestration_v2_projection_context_transfers(target_thread_id, status, target_run_id)",
} as const;

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const [name, columns] of Object.entries(LONG_CHAT_INDEXES)) {
    yield* sql`DROP INDEX IF EXISTS ${sql(name)}`;
    yield* sql`CREATE INDEX ${sql(name)} ON ${sql.literal(columns)}`;
  }
});
