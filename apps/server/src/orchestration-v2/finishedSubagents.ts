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
 * A lead's own records of the finished subagents that still have a chat, here or on the other
 * computer. An opened chat carries only the ones of its newest turns, and the subagent's own
 * computer knows nothing of the lead.
 */
const finishedRows = (sql: SqlClient.SqlClient, threadId: ThreadId, remoteOnly: boolean) => sql`
  FROM orchestration_v2_projection_subagents AS task
    INDEXED BY orchestration_v2_projection_subagents_thread_idx
  LEFT JOIN orchestration_v2_projection_threads AS child ON child.thread_id = task.child_thread_id
  WHERE task.thread_id = ${threadId} AND task.child_thread_id IS NOT NULL
    AND task.status NOT IN ('pending', 'running', 'waiting')
    AND CASE WHEN child.thread_id IS NULL
      THEN json_extract(task.payload_json, '$.remote.environmentId') IS NOT NULL
      ELSE ${remoteOnly ? sql`0` : sql`child.deleted_at IS NULL`} END
`;

/** The chats of the finished subagents that ran on another computer. */
export const readRemoteFinishedIds = (sql: SqlClient.SqlClient, threadId: ThreadId) =>
  sql<{ readonly child_thread_id: ThreadId }>`
    SELECT DISTINCT task.child_thread_id ${finishedRows(sql, threadId, true)}
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map((rows) => rows.map((row) => row.child_thread_id)),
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
