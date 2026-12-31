import type { OrchestrationV2Subagent, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

import { decodeSubagentPayload, withoutUnreadable } from "./ProjectionStore.ts";
import { projectSubagentForWire } from "./WireProjection.ts";

/** A list row shows one line of a task and of its result. */
const LINE_LENGTH = 400;

/**
 * Older reports include local chats that can still be read and remote chats. The first page
 * already has the local rows, so it only needs ids for remote and deleted chats.
 */
const finishedRows = (sql: SqlClient.SqlClient, threadId: ThreadId, idsOnly: boolean) => sql`
  FROM orchestration_v2_projection_subagents AS task
    INDEXED BY orchestration_v2_projection_subagents_thread_idx
  LEFT JOIN orchestration_v2_projection_threads AS child ON child.thread_id = task.child_thread_id
  WHERE task.thread_id = ${threadId} AND task.child_thread_id IS NOT NULL
    AND task.status NOT IN ('pending', 'running', 'waiting')
    AND ${
      idsOnly
        ? sql`(child.thread_id IS NULL OR child.deleted_at IS NOT NULL)`
        : sql`CASE WHEN child.thread_id IS NULL
            THEN json_extract(task.payload_json, '$.remote.environmentId') IS NOT NULL
            ELSE child.deleted_at IS NULL END`
    }
`;

/** Deleted chats still have reports in the lead's transcript after a fresh connection. */
export const readFinishedChatIds = (sql: SqlClient.SqlClient, threadId: ThreadId) =>
  sql<{ readonly child_thread_id: ThreadId; readonly remote: number }>`
    SELECT DISTINCT
      task.child_thread_id,
      child.thread_id IS NULL
        AND json_extract(task.payload_json, '$.remote.environmentId') IS NOT NULL AS remote
    ${finishedRows(sql, threadId, true)}
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => {
      const remoteFinishedIds = new Set<ThreadId>();
      const deletedFinishedIds = new Set<ThreadId>();
      for (const row of rows) {
        (row.remote ? remoteFinishedIds : deletedFinishedIds).add(row.child_thread_id);
      }
      for (const id of remoteFinishedIds) deletedFinishedIds.delete(id);
      return {
        remoteFinishedIds: [...remoteFinishedIds],
        deletedFinishedIds: [...deletedFinishedIds],
      };
    }),
  );

/** Every finished subagent's newest record, oldest first, with its long texts cut to a line. */
export const readFinishedSubagents = Effect.fn("finishedSubagents.read")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  const rows = yield* sql<{ readonly record: number; readonly payload_json: string }>`
    SELECT task.rowid AS record, json_set(
      CASE WHEN json_type(task.payload_json, '$.workflow') = 'object'
        THEN json_set(task.payload_json, '$.workflow.agents', json('[]'))
        ELSE task.payload_json END,
      '$.prompt', substr(json_extract(task.payload_json, '$.prompt'), 1, ${LINE_LENGTH}),
      '$.result', substr(json_extract(task.payload_json, '$.result'), 1, ${LINE_LENGTH})
    ) AS payload_json
    ${finishedRows(sql, threadId, false)}
    ORDER BY task.started_at ASC, task.subagent_id ASC
  `.pipe(NodeSqliteClient.readOnly);
  // One that was woken again is recorded again.
  const newest = new Map<ThreadId, OrchestrationV2Subagent>();
  const records = new Map<ThreadId, number>();
  for (const row of rows) {
    const decoded = yield* decodeSubagentPayload(row.payload_json).pipe(
      withoutUnreadable(threadId),
    );
    const childThreadId = Option.getOrUndefined(decoded)?.childThreadId;
    if (Option.isNone(decoded) || childThreadId == null) continue;
    // By the order they were saved in: a clock set back dates the newer one earlier.
    if ((records.get(childThreadId) ?? 0) > row.record) continue;
    records.set(childThreadId, row.record);
    newest.delete(childThreadId);
    newest.set(childThreadId, projectSubagentForWire(decoded.value));
  }
  return [...newest.values()];
});
