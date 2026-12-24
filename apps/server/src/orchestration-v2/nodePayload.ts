/**
 * The stored form of an execution node's JSON.
 *
 * Every field but two is also a column of `orchestration_v2_projection_nodes`. Stored whole, a
 * row is about 2.1 KB, so only one fits a 4 KB page and the table takes twice its content. The
 * short form keeps the two fields that have no column; reading puts the rest back, byte for byte
 * as `OrchestrationV2ExecutionNodeJson` encodes it.
 *
 * Rows of both forms are read since 0.7.0; see `STORES_SHORT_NODES` for when they are written.
 * `shortenNodePayloads` turns the older rows short.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

/**
 * Whether nodes are stored short. A release may only start that once the release before it reads
 * both forms, so that going back one release still opens every chat: 0.6.0 reads whole rows only,
 * so 0.7.0 keeps writing those, and the release after it can turn this on.
 */
export const STORES_SHORT_NODES: boolean = false;

const COLUMN_FIELDS = [
  ["id", "node_id"],
  ["threadId", "thread_id"],
  ["runId", "run_id"],
  ["parentNodeId", "parent_node_id"],
  ["rootNodeId", "root_node_id"],
  ["kind", "kind"],
  ["status", "status"],
  ["countsForRun", null],
  ["providerThreadId", "provider_thread_id"],
  ["providerTurnId", "provider_turn_id"],
  ["nativeItemRef", null],
  ["runtimeRequestId", "runtime_request_id"],
  ["checkpointScopeId", "checkpoint_scope_id"],
  ["startedAt", "started_at"],
  ["completedAt", "completed_at"],
] as const;

/** A whole payload starts with its id, so this start marks the short form. */
export const SHORT_NODE_PAYLOAD_START = '{"countsForRun":';

/** SQL for a node's whole JSON, whichever way the row stores it. `row` is the table or its alias. */
export const nodePayloadSql = (row = "orchestration_v2_projection_nodes"): string => {
  // `->` gives JSON, which json_object embeds as it is.
  const fields = COLUMN_FIELDS.map(
    ([field, column]) =>
      `'${field}', ${column === null ? `${row}.payload_json -> '$.${field}'` : `${row}.${column}`}`,
  );
  return (
    `CASE WHEN substr(${row}.payload_json, 1, ${SHORT_NODE_PAYLOAD_START.length}) = '${SHORT_NODE_PAYLOAD_START}' ` +
    `THEN json_object(${fields.join(", ")}) ELSE ${row}.payload_json END`
  );
};

/** SQL that turns a whole payload into the short form. */
export const shortNodePayloadSql = (payload: string): string =>
  `'${SHORT_NODE_PAYLOAD_START}' || (${payload} -> '$.countsForRun') || ` +
  `',"nativeItemRef":' || (${payload} -> '$.nativeItemRef') || '}'`;

/** The short form of a whole payload, for a node about to be stored. */
export const shortNodePayload = (whole: string): string => {
  const { countsForRun, nativeItemRef } = JSON.parse(whole) as Record<string, unknown>;
  return JSON.stringify({ countsForRun, nativeItemRef });
};

const NODE_COLUMNS = [
  "node_id",
  "thread_id",
  "run_id",
  "parent_node_id",
  "root_node_id",
  "kind",
  "status",
  "provider_thread_id",
  "provider_turn_id",
  "runtime_request_id",
  "checkpoint_scope_id",
  "started_at",
  "completed_at",
].join(", ");

const IS_WHOLE = `substr(payload_json, 1, ${SHORT_NODE_PAYLOAD_START.length}) <> '${SHORT_NODE_PAYLOAD_START}'`;

/** Rows rewritten in one go, about 2 ms on the connection every write shares. */
const SHORTEN_SLICE = 100;
/** Rest between slices: the rows of months are rewritten beside agents at work. */
const SHORTEN_PAUSE = "100 millis";
/** Slices between two saves of the progress; one repeated after a restart changes nothing. */
const SHORTEN_SAVE_EVERY = 50;

/**
 * Stores the rows after `afterRowId` in the short form, in row order. `saveShortenedThrough`
 * records progress. Running it twice changes nothing: short rows are left as they are.
 *
 * Rows are taken out and put back under their number. Updated in place each would keep its page
 * to itself, half empty, and the table its size.
 */
export const shortenNodePayloads = <E, R>(input: {
  readonly afterRowId: number;
  readonly saveShortenedThrough: (rowId: number) => Effect.Effect<void, E, R>;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // One table for the whole pass: making or dropping one has every statement prepared again.
    yield* sql`
      CREATE TEMP TABLE IF NOT EXISTS shortened_nodes AS
      SELECT rowid AS row_id, ${sql.literal(NODE_COLUMNS)}, payload_json
      FROM orchestration_v2_projection_nodes LIMIT 0
    `;
    let through = input.afterRowId;
    let rewritten = 0;
    for (let slices = 1; ; slices += 1) {
      // Read aside first: the pages are then in memory when the shared connection needs them.
      const [slice] = yield* sql<{
        readonly rows: number;
        readonly last: number | null;
        readonly whole: number | null;
      }>`
        SELECT COUNT(*) AS rows, MAX(row_id) AS last, SUM(whole) AS whole FROM (
          SELECT rowid AS row_id, ${sql.literal(IS_WHOLE)} AS whole
          FROM orchestration_v2_projection_nodes
          WHERE rowid > ${through} ORDER BY rowid LIMIT ${SHORTEN_SLICE}
        )
      `.pipe(NodeSqliteClient.backgroundRead);
      const last = slice?.last ?? null;
      if (slice === undefined || last === null) return rewritten;
      if (slice.whole) {
        const from = through;
        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`
              INSERT INTO shortened_nodes
              SELECT rowid, ${sql.literal(NODE_COLUMNS)}, CASE WHEN ${sql.literal(IS_WHOLE)}
                THEN ${sql.literal(shortNodePayloadSql("payload_json"))} ELSE payload_json END
              FROM orchestration_v2_projection_nodes WHERE rowid > ${from} AND rowid <= ${last}
            `;
            yield* sql`
              DELETE FROM orchestration_v2_projection_nodes WHERE rowid > ${from} AND rowid <= ${last}
            `;
            yield* sql`
              INSERT INTO orchestration_v2_projection_nodes (rowid, ${sql.literal(NODE_COLUMNS)}, payload_json)
              SELECT row_id, ${sql.literal(NODE_COLUMNS)}, payload_json FROM shortened_nodes ORDER BY row_id
            `;
            yield* sql`DELETE FROM shortened_nodes`;
          }),
        );
        rewritten += slice.whole;
      }
      through = last;
      const done = slice.rows < SHORTEN_SLICE;
      if (done || slices % SHORTEN_SAVE_EVERY === 0) yield* input.saveShortenedThrough(through);
      if (done) return rewritten;
      yield* slice.whole ? Effect.sleep(SHORTEN_PAUSE) : Effect.yieldNow;
    }
  });
