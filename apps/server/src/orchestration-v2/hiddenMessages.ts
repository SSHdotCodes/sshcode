import type * as SqlClient from "effect/sql/SqlClient";

/**
 * True for a message aliased `m` in `orchestration_v2_projection_messages` that its chat no
 * longer shows: a rolled-back turn, or a stopped turn that no shown item carries, such as a
 * queued prompt removed before it ran (unless storage maintenance kept it). Search and chat
 * moves read message rows directly, so they must skip these too.
 */
export const hiddenChatMessage = (sql: SqlClient.SqlClient) => sql`EXISTS (
  SELECT 1 FROM orchestration_v2_projection_runs r
  WHERE r.run_id = m.run_id
    AND (
      r.status = 'rolled_back'
      OR (
        r.status = 'cancelled'
        AND COALESCE(json_extract(r.payload_json, '$.retainQueuedMessage'), 0) = 0
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items i
          WHERE i.run_id = r.run_id
            AND i.type IN ('user_message', 'assistant_message')
            AND json_extract(i.payload_json, '$.messageId') = m.message_id
            AND json_extract(i.payload_json, '$.inputIntent') IS NOT 'queued_turn'
        )
      )
    )
)`;
