/**
 * Devin keeps each model reply's token counts in its local session database
 * (`cli/sessions.db`, shared by the CLI and the daemon ACP clients use): every
 * assistant node's `chat_message` carries `metadata.generation_model` and
 * `metadata.metrics`. `input_tokens` excludes cache reads.
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off - a plain stat is the cache fingerprint, as in the Antigravity reader.
import * as NodeFSP from "node:fs/promises";

import type { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  tokenCount,
  totalTokens,
  type ProviderUsageReader,
  type ProviderUsageScan,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";

/** Rows per statement: each row's JSON is parsed, so pages stay small and yield between them. */
const PAGE_ROWS = 256;
/** While Devin is writing, a re-read waits this long unless the caller asks to wait for fresh data. */
const REFRESH_INTERVAL_MS = 60_000;

const PAGE_QUERY = `SELECT row_id, session_id, node_id, created_at,
  json_extract(chat_message, '$.metadata.generation_model') AS model,
  json_extract(chat_message, '$.metadata.metrics.input_tokens') AS input_tokens,
  json_extract(chat_message, '$.metadata.metrics.output_tokens') AS output_tokens,
  json_extract(chat_message, '$.metadata.metrics.cache_read_tokens') AS cache_read_tokens,
  json_extract(chat_message, '$.metadata.metrics.cache_creation_tokens') AS cache_creation_tokens,
  json_extract(chat_message, '$.metadata.metrics.reasoning_tokens') AS reasoning_tokens
FROM message_nodes
WHERE row_id > ? AND created_at >= ?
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
}

const ANCHOR_QUERY = `SELECT session_id, node_id, created_at FROM message_nodes WHERE row_id = ?`;

/** Reads replies since `sinceMs` (or after `resumeFrom` when its anchor row still matches). */
export const readDevinUsage = Effect.fn("readDevinUsage")(function* (
  database: string,
  sinceMs: number,
  resumeFrom?: { readonly cursor: DevinCursor; readonly records: readonly UsageRecord[] },
) {
  const read = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql.unsafe("PRAGMA busy_timeout = 100");
    const tables = yield* sql.unsafe<{ readonly name: unknown }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'message_nodes'",
    );
    if (tables.length === 0)
      return { records: [] as UsageRecord[], cursor: null as DevinCursor | null };
    const sinceSeconds = Math.floor(sinceMs / 1000);
    let after = -1;
    let records: UsageRecord[] = [];
    let cursor: DevinCursor | null = null;
    if (resumeFrom !== undefined && sinceSeconds <= 0) {
      const anchor = yield* sql
        .unsafe<{
          readonly session_id: unknown;
          readonly node_id: unknown;
          readonly created_at: unknown;
        }>(ANCHOR_QUERY, [resumeFrom.cursor.rowId])
        .pipe(Effect.withTracerEnabled(false));
      const row = anchor[0];
      if (
        row !== undefined &&
        row.session_id === resumeFrom.cursor.sessionId &&
        String(row.node_id) === resumeFrom.cursor.nodeId &&
        row.created_at === resumeFrom.cursor.createdAt
      ) {
        after = resumeFrom.cursor.rowId;
        records = [...resumeFrom.records];
        cursor = resumeFrom.cursor;
      }
    }
    while (true) {
      const rows = yield* sql
        .unsafe<DevinUsageRow>(PAGE_QUERY, [after, sinceSeconds, PAGE_ROWS])
        .pipe(Effect.withTracerEnabled(false));
      for (const row of rows) {
        if (
          typeof row.session_id === "string" &&
          typeof row.created_at === "number" &&
          Number.isFinite(row.created_at)
        ) {
          cursor = {
            rowId: row.row_id,
            sessionId: row.session_id,
            nodeId: String(row.node_id),
            createdAt: row.created_at,
          };
        }
        const record = devinUsageRecord(row);
        if (record !== null) records.push(record);
      }
      if (rows.length < PAGE_ROWS) break;
      after = rows[rows.length - 1]!.row_id;
      yield* Effect.yieldNow;
    }
    return { records, cursor };
  });
  return yield* read.pipe(
    NodeSqliteClient.readOnly,
    Effect.provide(
      NodeSqliteClient.layer({ filename: database, readonly: true, readerWorker: true }),
    ),
  );
});

const MAX_DEVIN_CACHE_ENTRIES = 16;

interface CachedRead {
  readonly fingerprint: string;
  readonly readAtMs: number;
  readonly minTimestampMs: number;
  readonly records: readonly UsageRecord[];
  readonly cursor: DevinCursor | null;
}

const minTimestampOf = (records: readonly UsageRecord[]) => {
  let min = Infinity;
  for (const record of records) {
    if (record.timestampMs < min) min = record.timestampMs;
  }
  return min;
};

const recordsSince = (
  records: readonly UsageRecord[],
  minTimestampMs: number,
  windowStartMs: number,
): readonly UsageRecord[] =>
  windowStartMs <= 0 || minTimestampMs >= windowStartMs
    ? records
    : records.filter((record) => record.timestampMs >= windowStartMs);

const statIdentity = (file: string) =>
  Effect.tryPromise(async () => {
    const stat = await NodeFSP.lstat(file, { bigint: true });
    if (!stat.isFile()) return null;
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  }).pipe(Effect.orElseSucceed(() => null));

const fingerprintOf = (database: string) =>
  Effect.all(
    [statIdentity(database), statIdentity(`${database}-wal`), statIdentity(`${database}-journal`)],
    { concurrency: 3 },
  ).pipe(
    Effect.map(([main, wal, journal]) =>
      main === null ? null : `${main}/${wal ?? "-"}/${journal ?? "-"}`,
    ),
  );

/** `XDG_DATA_HOME/devin`, else `~/.local/share/devin`, as the CLI resolves it. */
const devinDatabase = Effect.fn("devinDatabase")(function* (environment: NodeJS.ProcessEnv) {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const dataHome = environment.XDG_DATA_HOME?.trim();
  const root = dataHome
    ? path.join(expandHomePath(dataHome, home), "devin")
    : path.join(home, ".local", "share", "devin");
  return { dir: path.join(root, "cli"), database: path.join(root, "cli", "sessions.db") };
});

export const makeDevinUsageReader = (): ProviderUsageReader<AcpRegistrySettings, Path.Path> => {
  const cache = new Map<string, CachedRead>();
  const inFlight = new Map<
    string,
    Deferred.Deferred<Result.Result<readonly UsageRecord[], unknown>>
  >();
  const remember = (database: string, entry: CachedRead) => {
    cache.delete(database);
    cache.set(database, entry);
    while (cache.size > MAX_DEVIN_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  };
  const refreshDatabase = (database: string, fingerprint: string) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const existing = inFlight.get(database);
        if (existing !== undefined) return yield* restore(Deferred.await(existing));
        const deferred = Deferred.makeUnsafe<Result.Result<readonly UsageRecord[], unknown>>();
        inFlight.set(database, deferred);
        yield* Effect.gen(function* () {
          const previous = cache.get(database);
          const resumeFrom =
            previous?.cursor != null
              ? { cursor: previous.cursor, records: previous.records }
              : undefined;
          const read = yield* readDevinUsage(database, 0, resumeFrom).pipe(Effect.result);
          if (Result.isSuccess(read)) {
            const after = yield* fingerprintOf(database);
            const now = yield* Clock.currentTimeMillis;
            remember(database, {
              fingerprint: after ?? fingerprint,
              readAtMs: now,
              minTimestampMs: minTimestampOf(read.success.records),
              records: read.success.records,
              cursor: read.success.cursor,
            });
            return Result.succeed(read.success.records);
          }
          return Result.fail(read.failure);
        }).pipe(
          Effect.onExit((exit) =>
            Effect.suspend(() => {
              inFlight.delete(database);
              return Deferred.done(deferred, exit);
            }),
          ),
          Effect.forkDetach,
        );
        return yield* restore(Deferred.await(deferred));
      }),
    );
  return {
    kind: "scan",
    provider: "devin",
    scan: Effect.fn("devinUsageReader.scan")(function* ({
      instances,
      windowStartMs,
      awaitRefresh,
      settings,
    }) {
      const scans: ProviderUsageScan[] = [];
      const seen = new Set<string>();
      for (const instance of instances) {
        if (instance.config?.agentId !== "devin") continue;
        const { dir, database } = yield* devinDatabase(instance.environment);
        // The account column shows this; without it the page falls back to the instance id.
        const displayName =
          settings.providerInstances?.[instance.instanceId]?.displayName?.trim() || "Devin";
        if (seen.has(database)) continue;
        seen.add(database);
        const fingerprint = yield* fingerprintOf(database);
        if (fingerprint === null) {
          cache.delete(database);
          scans.push({ dir, instanceId: instance.instanceId, displayName, files: null });
          continue;
        }
        const now = yield* Clock.currentTimeMillis;
        const cached = cache.get(database);
        if (cached !== undefined && cached.fingerprint === fingerprint) {
          scans.push({
            dir,
            instanceId: instance.instanceId,
            displayName,
            files: [
              {
                path: database,
                records: recordsSince(cached.records, cached.minTimestampMs, windowStartMs),
              },
            ],
          });
          continue;
        }
        if (!awaitRefresh) {
          if (cached !== undefined) {
            const stale = now - cached.readAtMs >= REFRESH_INTERVAL_MS;
            if (stale) {
              yield* refreshDatabase(database, fingerprint).pipe(Effect.asVoid, Effect.forkDetach);
            }
            scans.push({
              dir,
              instanceId: instance.instanceId,
              displayName,
              ...(stale ? { refreshing: true as const } : {}),
              files: [
                {
                  path: database,
                  records: recordsSince(cached.records, cached.minTimestampMs, windowStartMs),
                },
              ],
            });
          } else {
            yield* refreshDatabase(database, fingerprint).pipe(Effect.asVoid, Effect.forkDetach);
            scans.push({
              dir,
              instanceId: instance.instanceId,
              displayName,
              refreshing: true as const,
              files: [],
            });
          }
          continue;
        }
        const read = yield* refreshDatabase(database, fingerprint);
        if (Result.isFailure(read)) {
          scans.push({
            dir,
            instanceId: instance.instanceId,
            displayName,
            status: "partial",
            message: "Devin's usage history could not be read.",
            files:
              cached === undefined
                ? []
                : [
                    {
                      path: database,
                      records: recordsSince(cached.records, cached.minTimestampMs, windowStartMs),
                    },
                  ],
          });
          continue;
        }
        scans.push({
          dir,
          instanceId: instance.instanceId,
          displayName,
          files: [
            {
              path: database,
              records: recordsSince(
                read.success,
                cache.get(database)?.minTimestampMs ?? minTimestampOf(read.success),
                windowStartMs,
              ),
            },
          ],
        });
      }
      return scans;
    }),
  };
};

export const devinUsageReader = makeDevinUsageReader();
