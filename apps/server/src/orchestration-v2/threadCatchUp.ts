import {
  OrchestrationV2GetThreadProjectionError,
  type ThreadCatchUp,
  type ThreadCatchUpInput,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

// SQLite substr counts Unicode code points. Read one extra to distinguish
// a finished sentence from a clipped one, including when it ends with emoji.
function excerpt(row: { at: string; text: string }) {
  const points = Array.from(row.text);
  return points.length > 320 ? { at: row.at, text: points.slice(0, 319).join("") + "…" } : row;
}

// The current window of a large thread can start in the middle of a single
// command. Read the small, durable records instead of paging through tool output.
// A restart counts only once its continuation actually started.
export function readThreadCatchUp(sql: SqlClient.SqlClient, input: ThreadCatchUpInput) {
  const { threadId } = input;
  const failed = () =>
    new OrchestrationV2GetThreadProjectionError({
      threadId,
      message: "Could not read recent chat activity.",
    });
  const start = Date.parse(input.since);
  const end = Date.parse(input.through);
  if (!(start < end)) return Effect.fail(failed());
  const since = DateTime.formatIso(DateTime.makeUnsafe(start));
  const through = DateTime.formatIso(DateTime.makeUnsafe(end));
  return sql
    .withTransaction(
      Effect.gen(function* () {
        const [thread] = yield* sql`
      SELECT 1 FROM orchestration_v2_projection_threads
      WHERE thread_id = ${threadId} AND deleted_at IS NULL`;
        if (!thread) return yield* Effect.fail(failed());
        const messages = sql`
      FROM orchestration_v2_projection_messages m
      WHERE m.thread_id = ${threadId} AND m.role = 'assistant' AND m.streaming = 0
        AND m.created_at > ${since} AND m.created_at <= ${through}
        AND m.updated_at <= ${through}`;
        const [count] = yield* sql<{ replies: number }>`SELECT COUNT(*) AS replies ${messages}`;
        const updates = yield* sql<{ at: string; text: string }>`
      SELECT m.created_at AS at, substr(json_extract(m.payload_json, '$.text'), 1, 321) AS text
      ${messages}
      ORDER BY m.created_at DESC, m.message_id DESC LIMIT 5`;
        const [current] = input.currentRunId
          ? yield* sql<{ at: string; text: string }>`
      SELECT m.updated_at AS at, substr(json_extract(m.payload_json, '$.text'), 1, 321) AS text
      FROM orchestration_v2_projection_messages m
      WHERE m.thread_id = ${threadId} AND m.role = 'assistant' AND m.streaming = 1
        AND m.created_at > ${since} AND m.created_at <= ${through}
        AND m.updated_at <= ${through}
        AND json_extract(m.payload_json, '$.runId') = ${input.currentRunId}
      ORDER BY m.created_at DESC, m.message_id DESC LIMIT 1`
          : [];
        const [agents] = yield* sql<{ completed: number; failed: number }>`
      SELECT COUNT(*) FILTER (WHERE status = 'completed') AS completed,
             COUNT(*) FILTER (WHERE status = 'failed') AS failed
      FROM orchestration_v2_projection_subagents
      WHERE thread_id = ${threadId} AND completed_at > ${since} AND completed_at <= ${through}`;
        const [runs] = yield* sql<{ restarts: number; retries: number }>`
      SELECT COUNT(json_extract(payload_json, '$.restartContinuationOfRunId')) AS restarts,
             COUNT(json_extract(payload_json, '$.providerRetryContinuationOfRunId')) AS retries
      FROM orchestration_v2_projection_runs
      WHERE thread_id = ${threadId} AND requested_at > ${since} AND requested_at <= ${through}
        AND json_extract(payload_json, '$.startedAt') <= ${through}`;
        return {
          replies: count?.replies ?? 0,
          agentsCompleted: agents?.completed ?? 0,
          agentsFailed: agents?.failed ?? 0,
          restarts: runs?.restarts ?? 0,
          retries: runs?.retries ?? 0,
          ...(current ? { current: excerpt(current) } : {}),
          updates: updates.map(excerpt),
        } satisfies ThreadCatchUp;
      }),
    )
    .pipe(
      // Overview asks for each job it shows, and old messages come from disk. On the writer
      // that stopped the server, and every save waited for it.
      NodeSqliteClient.readOnly,
      Effect.mapError(failed),
    );
}
