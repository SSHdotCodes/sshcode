import { OrchestrationV2AppThreadLineage, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

/** What the board needs to know about one of a lead's children. */
const RosterChild = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  worktreePath: Schema.NullOr(Schema.String),
  lineage: Schema.fromJsonString(OrchestrationV2AppThreadLineage),
  /** The latest run that has its workspace and is not over; null while there is none. */
  runId: Schema.NullOr(RunId),
  /** The commit or branch that run's own worktree was made from. */
  worktreeBaseRef: Schema.NullOr(Schema.String),
  /** The run that one carries on after a restart or an automatic retry. */
  continuesRunId: Schema.NullOr(RunId),
});
export type RosterChild = typeof RosterChild.Type;
const decodeRosterChild = Schema.decodeUnknownOption(RosterChild);

/**
 * Reads all of a lead's children at once. The roster is checked whenever one of them starts or
 * ends, so reading them one by one made a team of sixty read 3,600 chats to come up, and each
 * start waited for that. A child that is gone or unreadable is left out.
 */
export const readRosterChildren = Effect.fn("TeamBoardRoster.readRosterChildren")(function* (
  threadIds: ReadonlyArray<ThreadId>,
) {
  const children = new Map<ThreadId, RosterChild>();
  if (threadIds.length === 0) return children;
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    SELECT
      thread.thread_id AS "threadId",
      json_extract(thread.payload_json, '$.projectId') AS "projectId",
      json_extract(thread.payload_json, '$.worktreePath') AS "worktreePath",
      json_extract(thread.payload_json, '$.lineage') AS "lineage",
      run.run_id AS "runId",
      CASE WHEN json_extract(run.payload_json, '$.workspacePreparation.type') = 'worktree'
        THEN json_extract(run.payload_json, '$.workspacePreparation.baseRef')
      END AS "worktreeBaseRef",
      COALESCE(
        json_extract(run.payload_json, '$.restartContinuationOfRunId'),
        json_extract(run.payload_json, '$.providerRetryContinuationOfRunId')
      ) AS "continuesRunId"
    FROM orchestration_v2_projection_threads AS thread
    LEFT JOIN orchestration_v2_projection_runs AS run
      ON run.run_id = (
        SELECT active.run_id
        FROM orchestration_v2_projection_runs AS active
          INDEXED BY orchestration_v2_projection_runs_thread_status_idx
        WHERE active.thread_id = thread.thread_id
          AND active.status IN ('starting', 'running', 'waiting')
        ORDER BY active.ordinal DESC
        LIMIT 1
      )
    WHERE thread.thread_id IN ${sql.in(threadIds)}
  `.pipe(NodeSqliteClient.readOnly);
  for (const row of rows) {
    const child = decodeRosterChild(row);
    if (Option.isSome(child)) children.set(child.value.threadId, child.value);
  }
  return children;
});
