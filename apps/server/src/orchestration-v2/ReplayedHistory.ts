import { CommandId, type RunId, type ThreadId } from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/** Fewer steps than this can be a real turn that failed. */
const MIN_COPIED_STEPS = 100;

/**
 * From Dec 28 to 31, 2026 a restart could make SSHCode read an agent's saved conversation as new
 * background work: a second copy of old steps and replies, without the messages between them, in
 * one failed turn. Such a turn is hidden like an undone one. Only the turn that an Antigravity
 * agent opened itself right after a restart counts, and only when it holds nothing new: every
 * step and every reply is in an earlier turn of the same conversation.
 */
export const hideReplayedHistory = Effect.fn("ReplayedHistory.hide")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const failed = yield* sql<{
    readonly runId: RunId;
    readonly threadId: ThreadId;
    readonly ordinal: number;
  }>`
    SELECT run.run_id AS "runId", run.thread_id AS "threadId", run.ordinal
    FROM orchestration_v2_projection_runs run
    JOIN orchestration_v2_projection_messages message
      ON message.message_id = json_extract(run.payload_json, '$.userMessageId')
      AND message.run_id = run.run_id AND message.thread_id = run.thread_id
    WHERE run.status = 'failed' AND run.requested_at >= '2026-12-28'
      AND run.requested_at < '2027-03-01'
      AND json_valid(run.payload_json) AND json_valid(message.payload_json)
      AND message.role = 'user'
      AND json_extract(message.payload_json, '$.createdBy') = 'agent'
      AND json_extract(message.payload_json, '$.creationSource') = 'provider'
      AND NOT EXISTS (
        SELECT 1 FROM orchestration_v2_projection_messages extra
        WHERE extra.run_id = run.run_id AND extra.message_id <> message.message_id
          AND extra.role <> 'assistant'
      )
      AND EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs previous
        WHERE previous.thread_id = run.thread_id AND previous.ordinal = run.ordinal - 1
          AND previous.provider_thread_id IS run.provider_thread_id
          AND json_valid(previous.payload_json)
          AND json_extract(previous.payload_json, '$.restartContinuationOfRunId') IS NOT NULL
      )
  `;
  const steps = sql.literal(`('command_execution', 'dynamic_tool', 'file_change', 'web_search')`);
  // What a step asked for. Its result can read a little differently when it is told again.
  const step = sql.literal(`item.type, item.provider_thread_id,
    json_extract(item.payload_json, '$.nativeItemRef.nativeId', '$.input', '$.toolName',
      '$.fileName', '$.patterns')`);
  // So can the line breaks of a reply.
  const reply = sql.literal(
    `replace(replace(replace(json_extract(message.payload_json, '$.text'), char(10), ''), char(13), ''), ' ', '')`,
  );
  let hidden = 0;
  for (const { runId, threadId, ordinal } of failed) {
    const [copy] = yield* sql<{ readonly steps: number; readonly other: number }>`
      SELECT COUNT(CASE WHEN item.type IN ${steps} THEN 1 END) AS steps,
        COUNT(CASE WHEN item.type NOT IN ${steps} AND item.type NOT IN (
          'assistant_message', 'reasoning', 'todo_list', 'notification', 'error', 'checkpoint'
        ) THEN 1 END) AS other
      FROM orchestration_v2_projection_turn_items item WHERE item.run_id = ${runId}
    `;
    if (!copy || copy.steps < MIN_COPIED_STEPS || copy.other > 0) continue;
    const newSteps = yield* sql`
      SELECT ${step} FROM orchestration_v2_projection_turn_items item
      WHERE item.run_id = ${runId} AND item.type IN ${steps}
      EXCEPT
      SELECT ${step} FROM orchestration_v2_projection_turn_items item
      JOIN orchestration_v2_projection_runs run ON run.run_id = item.run_id
      WHERE item.thread_id = ${threadId} AND item.type IN ${steps}
        AND run.ordinal < ${ordinal} AND run.status <> 'rolled_back'
        AND json_valid(item.payload_json)
        AND json_extract(item.payload_json, '$.nativeItemRef.driver') = 'antigravity'
        AND json_extract(item.payload_json, '$.nativeItemRef.nativeId') IS NOT NULL
      LIMIT 1
    `;
    if (newSteps.length > 0) continue;
    const newReplies = yield* sql`
      SELECT ${reply} FROM orchestration_v2_projection_messages message
      WHERE message.run_id = ${runId} AND message.role = 'assistant'
      EXCEPT
      SELECT ${reply} FROM orchestration_v2_projection_messages message
      JOIN orchestration_v2_projection_runs run ON run.run_id = message.run_id
      WHERE message.thread_id = ${threadId} AND message.role = 'assistant'
        AND run.ordinal < ${ordinal} AND run.status <> 'rolled_back'
        AND json_valid(message.payload_json)
      LIMIT 1
    `;
    if (newReplies.length > 0) continue;
    const commandId = CommandId.make(`command:runtime-reconcile:replayed-history:${runId}`);
    const saved = yield* eventSink.write({
      commandId,
      events: [],
      // Another startup or an undo may have committed while waiting for this write.
      prepareEvents: Effect.gen(function* () {
        const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
          runIds: [runId],
        });
        const run = runs[0];
        if (run?.status !== "failed") return [];
        return [
          {
            id: yield* ids.allocate.event({ threadId, commandId }),
            type: "run.updated" as const,
            cleanup: true as const,
            threadId,
            runId,
            providerInstanceId: run.providerInstanceId,
            occurredAt: yield* DateTime.now,
            payload: { ...run, status: "rolled_back" as const },
          },
        ];
      }),
    });
    hidden += saved.length;
  }
  if (hidden > 0) yield* Effect.logInfo("Hid copies of old steps", { turns: hidden });
  return hidden;
});
