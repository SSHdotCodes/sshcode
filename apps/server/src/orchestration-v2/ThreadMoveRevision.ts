import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

/** A read mark can change while the move sheet is up. Conversation and execution changes invalidate the copy. */
export const read = (sql: SqlClient.SqlClient, threadId: ThreadId) =>
  Effect.gen(function* () {
    const [row] = yield* sql<{ readonly sequence: number }>`
      SELECT COALESCE((
        SELECT sequence FROM orchestration_events
        WHERE application_event_version = 2 AND aggregate_kind = 'thread' AND stream_id = ${threadId}
          AND event_type IN ('thread.created', 'thread.archived', 'thread.unarchived', 'thread.deleted',
            'thread.metadata-updated', 'thread.runtime-mode-updated', 'thread.interaction-mode-updated',
            'thread.model-selection-updated', 'thread.provider-switched', 'run.created', 'run.updated',
            'runtime-request.updated', 'message.updated', 'turn-item.updated', 'subagent.updated')
        ORDER BY sequence DESC LIMIT 1
      ), 0) AS sequence
    `;
    return row?.sequence ?? 0;
  });
