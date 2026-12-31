/**
 * Devin keeps each model reply's token counts in its local session database
 * (`cli/sessions.db`, shared by the CLI and the daemon ACP clients use): every
 * assistant node's `chat_message` carries `metadata.generation_model` and
 * `metadata.metrics`. `input_tokens` excludes cache reads.
 */
import { registryDatabaseUsage } from "./registryDatabaseUsage.ts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { tokenCount, totalTokens, type UsageRecord } from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

/** Rows per statement: each row's JSON is parsed, so pages stay small and yield between them. */
const PAGE_ROWS = 256;

const PAGE_QUERY = `SELECT row_id, session_id, node_id, created_at,
  json_extract(chat_message, '$.metadata.generation_model') AS model,
  json_extract(chat_message, '$.metadata.metrics.input_tokens') AS input_tokens,
  json_extract(chat_message, '$.metadata.metrics.output_tokens') AS output_tokens,
  json_extract(chat_message, '$.metadata.metrics.cache_read_tokens') AS cache_read_tokens,
  json_extract(chat_message, '$.metadata.metrics.cache_creation_tokens') AS cache_creation_tokens,
  json_extract(chat_message, '$.metadata.metrics.reasoning_tokens') AS reasoning_tokens
FROM message_nodes
WHERE row_id > ? AND row_id <= ? AND created_at >= ?
ORDER BY row_id
LIMIT ?`;

interface DevinUsageRow {
  readonly row_id: number;
  readonly session_id: unknown;
  readonly node_id: unknown;
  readonly created_at: unknown;
  readonly model: unknown;
  readonly input_tokens: unknown;
  readonly output_tokens: unknown;
  readonly cache_read_tokens: unknown;
  readonly cache_creation_tokens: unknown;
  readonly reasoning_tokens: unknown;
}

/** Devin stores seconds; a millisecond value is taken as is. */
function timestampMs(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return value < 1e12 ? value * 1000 : value;
}

export function devinUsageRecord(row: DevinUsageRow): UsageRecord | null {
  if (row.output_tokens === null || row.output_tokens === undefined) return null;
  const at = timestampMs(row.created_at);
  if (at === null) return null;
  if (typeof row.session_id !== "string" || row.session_id.length === 0) return null;
  const model = typeof row.model === "string" && row.model.trim() ? row.model.trim() : "devin";
  const outputTokens = tokenCount(row.output_tokens);
  const totals = {
    uncachedInputTokens: tokenCount(row.input_tokens),
    cachedInputTokens: tokenCount(row.cache_read_tokens),
    cacheCreationTokens: tokenCount(row.cache_creation_tokens),
    outputTokens,
    reasoningTokens: Math.min(outputTokens, tokenCount(row.reasoning_tokens)),
  };
  if (totalTokens(totals) === 0) return null;
  return {
    provider: "devin",
    timestampMs: at,
    model,
    sessionId: row.session_id,
    totals,
    reportedCostUsd: null,
    speed: "standard",
    dedupeKey: JSON.stringify(["devin", row.session_id, String(row.node_id)]),
  };
}

interface DevinCursor {
  readonly rowId: number;
  readonly sessionId: string;
  readonly nodeId: string;
  readonly createdAt: number;
  readonly precedingRows: number;
  readonly precedingRecords: number;
}

// SQLite can count a whole table without visiting every row. Subtract just the new tail.
const ANCHOR_QUERY = `SELECT session_id, node_id, created_at,
  (SELECT COUNT(*) FROM message_nodes) -
  (SELECT COUNT(*) FROM message_nodes WHERE row_id >= ?) AS preceding
  FROM message_nodes WHERE row_id = ?`;

/** Reads replies since `sinceMs`, or on an append only from the page before the last one read. */
export const readDevinUsage = Effect.fn("readDevinUsage")(function* (
  database: string,
  sinceMs: number,
  resumeFrom?: { readonly cursor: DevinCursor; readonly records: readonly UsageRecord[] },
) {
  const read = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe("PRAGMA busy_timeout = 100");
    const tables = yield* sql
      .unsafe<{ readonly name: unknown; readonly sql: unknown }>(
        "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name = 'message_nodes'",
      )
      .pipe(
        Effect.map((rows) =>
          rows.filter(
            (row) =>
              typeof row.sql !== "string" ||
              !/^\s*create\s+(?:temp(?:orary)?\s+)?virtual\s+table\b/i.test(row.sql),
          ),
        ),
      );
    if (tables.length === 0)
      return { records: [] as UsageRecord[], cursor: null as DevinCursor | null };
    // Stop at the last row visible when we started, even while a writer keeps going.
    const [end] = yield* sql.unsafe<{ last: number | null }>(
      "SELECT MAX(row_id) AS last FROM message_nodes",
    );
    const through = end?.last ?? -1;
    const sinceSeconds = Math.floor(sinceMs / 1000);
    let precedingRows = 0;
    let after = -1;
    let records: UsageRecord[] = [];
    // The first usable row of this page and of the one before it. Resuming a page back reads the
    // latest replies again: with several chats at work, the counts of one can land after a newer
    // row of another.
    let pageStart: DevinCursor | null = null;
    let previousPageStart: DevinCursor | null = null;
    if (resumeFrom !== undefined && sinceSeconds <= 0 && through > resumeFrom.cursor.rowId) {
      const anchor = yield* sql
        .unsafe<{
          readonly session_id: unknown;
          readonly node_id: unknown;
          readonly created_at: unknown;
          readonly preceding: number;
        }>(ANCHOR_QUERY, [resumeFrom.cursor.rowId, resumeFrom.cursor.rowId])
        .pipe(Effect.withTracerEnabled(false));
      const row = anchor[0];
      if (
        row !== undefined &&
        row.preceding === resumeFrom.cursor.precedingRows &&
        row.session_id === resumeFrom.cursor.sessionId &&
        String(row.node_id) === resumeFrom.cursor.nodeId &&
        row.created_at === resumeFrom.cursor.createdAt
      ) {
        // A deleted chat can leave the anchor row intact, so the prefix length is checked too.
        precedingRows = row.preceding;
        after = resumeFrom.cursor.rowId - 1;
        records = resumeFrom.records.slice(0, resumeFrom.cursor.precedingRecords);
      }
    }
    while (after < through) {
      const rows = yield* sql
        .unsafe<DevinUsageRow>(PAGE_QUERY, [after, through, sinceSeconds, PAGE_ROWS])
        .pipe(Effect.withTracerEnabled(false));
      let started = false;
      for (const row of rows) {
        if (
          !started &&
          typeof row.session_id === "string" &&
          typeof row.created_at === "number" &&
          Number.isFinite(row.created_at)
        ) {
          started = true;
          previousPageStart = pageStart;
          pageStart = {
            rowId: row.row_id,
            sessionId: row.session_id,
            nodeId: String(row.node_id),
            createdAt: row.created_at,
            precedingRows,
            precedingRecords: records.length,
          };
        }
        precedingRows++;
        const record = devinUsageRecord(row);
        if (record !== null) records.push(record);
      }
      if (rows.length < PAGE_ROWS) break;
      after = rows[rows.length - 1]!.row_id;
      yield* Effect.yieldNow;
    }
    return { records, cursor: previousPageStart ?? pageStart };
  });
  return yield* read.pipe(
    NodeSqliteClient.readOnly,
    Effect.provide(
      NodeSqliteClient.layer({ filename: database, readonly: true, readerWorker: true }),
    ),
  );
});

/** `XDG_DATA_HOME/devin`, else `~/.local/share/devin`, as the CLI resolves it. */
const devinDatabase = Effect.fn("devinDatabase")(function* (environment: NodeJS.ProcessEnv) {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const dataHome = environment.XDG_DATA_HOME?.trim();
  const base = dataHome ? expandHomePath(dataHome, home) : path.join(home, ".local", "share");
  if (!path.isAbsolute(base) || base.includes("\0")) return null;
  const normalizedBase = path.normalize(base);
  const root = path.join(normalizedBase, "devin");
  const dir = path.join(root, "cli");
  return {
    dir,
    database: path.join(dir, "sessions.db"),
    checkDirs: [root, dir],
  };
});

export const makeDevinUsageReader = (options?: {
  readonly currentUid?: () => bigint | undefined;
}) =>
  registryDatabaseUsage<DevinCursor>({
    provider: "devin",
    name: "Devin",
    ...(options?.currentUid === undefined ? {} : { currentUid: options.currentUid }),
    database: devinDatabase,
    read: (database, previous) => readDevinUsage(database, 0, previous),
  });

export const devinUsageReader = makeDevinUsageReader();
