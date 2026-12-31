/**
 * Usage history for OpenCode, read from its SQLite databases and legacy JSON
 * message store under each data directory.
 *
 * @module provider-opencode/server/usage
 */

// @effect-diagnostics-next-line nodeBuiltinImport:off -- FileSystem.stat follows links and rounds file times to milliseconds. This check needs lstat and nanoseconds.
import * as NodeFSP from "node:fs/promises";
import type { ProviderInstanceId } from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  totalTokens,
  type ProviderUsageReader,
  type UsageRecord,
} from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as SqlClient from "effect/sql/SqlClient";

import type { OpenCodeSettings } from "../settings.ts";

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function tokens(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

interface MessageFallback {
  readonly id?: string;
  readonly sessionId?: string;
  readonly timestampMs?: number;
}

function parseOpenCodeMessage(source: string, fallback: MessageFallback): UsageRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    return null;
  }
  return openCodeRecord(object(parsed), fallback);
}

/**
 * What a reply used, without its text: a database holds hundreds of megabytes of answers, which
 * SQLite skips on its own thread. Null for text that is no JSON.
 */
const MESSAGE_FIELDS = `CASE WHEN json_valid(data) THEN json_extract(data, '$.role', '$.tokens',
  '$.model.id', '$.model.modelID', '$.modelID', '$.time.created', '$.id', '$.sessionID', '$.cost'
) END`;

function parseMessageFields(source: string, fallback: MessageFallback): UsageRecord | null {
  if (!source) return null;
  const [role, used, id, modelReference, modelID, created, messageId, sessionID, cost] = JSON.parse(
    source,
  ) as ReadonlyArray<unknown>;
  return openCodeRecord(
    {
      role: role ?? undefined,
      tokens: used,
      model: { id, modelID: modelReference },
      modelID,
      time: { created: created ?? undefined },
      id: messageId,
      sessionID,
      cost,
    },
    fallback,
  );
}

/** OpenCode stores uncached input and reasoning separately from input/output. */
function openCodeRecord(
  message: Record<string, unknown>,
  fallback: MessageFallback,
): UsageRecord | null {
  if (message.role !== undefined && message.role !== "assistant") return null;
  const usage = object(message.tokens);
  const cache = object(usage.cache);
  const modelReference = object(message.model);
  const model = text(modelReference.id) || text(modelReference.modelID) || text(message.modelID);
  const timestampMs = object(message.time).created ?? fallback.timestampMs;
  if (!model || typeof timestampMs !== "number" || !Number.isFinite(timestampMs)) return null;
  const reasoningTokens = tokens(usage.reasoning);
  const totals = {
    uncachedInputTokens: tokens(usage.input),
    cachedInputTokens: tokens(cache.read),
    cacheCreationTokens: tokens(cache.write),
    outputTokens: tokens(usage.output) + reasoningTokens,
    reasoningTokens,
  };
  if (totalTokens(totals) === 0) return null;
  const id = fallback.id || text(message.id);
  const cost = message.cost;
  return {
    provider: "opencode",
    timestampMs,
    model,
    sessionId: fallback.sessionId || text(message.sessionID),
    totals,
    // OpenCode writes zero for models without a known rate, including paid
    // subscription models. Let the shared price table estimate those records.
    reportedCostUsd: typeof cost === "number" && Number.isFinite(cost) && cost > 0 ? cost : null,
    speed: "standard",
    dedupeKey: id ? `opencode:${id}` : null,
  };
}

export interface OpenCodeUsageReadResult {
  readonly files: readonly { readonly path: string; readonly records: readonly UsageRecord[] }[];
  readonly missing: boolean;
  readonly error: boolean;
  readonly needsRefresh?: boolean;
}

const isNotFound = (cause: PlatformError.PlatformError) => cause.reason._tag === "NotFound";
const MESSAGE_PAGE_SIZE = 256;

// A chat reads all history. The Usage tab usually asks for a narrower window.
// Cache only the parsed fields, before cross-database and legacy deduplication:
// the first copy of an ID can disappear or fall outside the next window.
interface DatabaseSnapshot {
  readonly stamp: string;
  readonly sinceMs: number;
  readonly rows: ReadonlyArray<{
    readonly created: number;
    readonly record: UsageRecord;
    /** Older than the session that holds it, so a fork copied it from another one. */
    readonly copied?: true;
  }>;
}
const snapshots = new Map<string, DatabaseSnapshot>();
const MAX_SNAPSHOT_ROWS = 250_000;

/** What a fork keeps of a reply it copies under a new ID. */
const copiedReplyKey = ({ timestampMs, model, totals, reportedCostUsd }: UsageRecord) =>
  [
    timestampMs,
    model,
    totals.uncachedInputTokens,
    totals.cachedInputTokens,
    totals.cacheCreationTokens,
    totals.outputTokens,
    totals.reasoningTokens,
    reportedCostUsd,
  ].join("\0");

function rememberSnapshot(file: string, snapshot: DatabaseSnapshot) {
  snapshots.delete(file);
  snapshots.set(file, snapshot);
  let rows = 0;
  for (const entry of snapshots.values()) rows += entry.rows.length;
  for (const [key, entry] of snapshots) {
    if (snapshots.size <= 12 && rows <= MAX_SNAPSHOT_ROWS) break;
    snapshots.delete(key);
    rows -= entry.rows.length;
  }
}

// A WAL commit can leave the main file untouched. Include inode identity and
// nanosecond change times for replacements and same-size writes. Uncertain
// state or a rollback journal always goes through SQLite.
async function databaseStamp(file: string): Promise<string | undefined> {
  const part = async (path: string) => {
    try {
      const stat = await NodeFSP.lstat(path, { bigint: true });
      if (!stat.isFile()) return undefined;
      // Opening an idle WAL database read-only can itself create the empty
      // sidecar. Until it has bytes it contributes no committed frames.
      if (path === file + "-wal" && stat.size === 0n) return "";
      return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
    } catch (error) {
      return error instanceof Error && "code" in error && error.code === "ENOENT" ? "" : undefined;
    }
  };
  const [main, wal, journal] = await Promise.all([
    part(file),
    part(file + "-wal"),
    part(file + "-journal"),
  ]);
  return main && wal !== undefined && journal === "" ? main + "/" + wal : undefined;
}

/** Whether the path is itself a symlink, without following it. */
const isSymbolicLink = Effect.fnUntraced(function* (path: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* Effect.isSuccess(fileSystem.readLink(path));
});

/** Stat of a regular file or directory; a symlink reports as itself and is never followed. */
const entryInfo = Effect.fn("entryInfo")(function* (path: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  if (yield* isSymbolicLink(path))
    return { type: "SymbolicLink" as const, mtime: Option.none<Date>() };
  return yield* fileSystem.stat(path);
});

/**
 * Stats run in the libuv thread pool, so a few at a time cut the walk's wall
 * time without lengthening any event-loop turn.
 */
const LEGACY_STAT_CONCURRENCY = 4;

/** Entries stat'd before any is processed, so one huge directory is not held in memory at once. */
const LEGACY_STAT_BATCH = 256;

/** Reads current SQLite and pre-migration JSON stores without modifying either. */
export const readOpenCodeUsage = Effect.fn("readOpenCodeUsage")(function* (
  root: string,
  sinceMs: number,
  options?: { readonly preferCached?: boolean },
): Effect.fn.Return<OpenCodeUsageReadResult, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files: { path: string; records: UsageRecord[] }[] = [];
  const seen = new Set<string>();
  let found = false;
  let error = false;
  let needsRefresh = false;
  const copies: Array<{ records: UsageRecord[]; copy: UsageRecord }> = [];
  const append = (records: UsageRecord[], record: UsageRecord | null, copied = false) => {
    if (record === null || record.timestampMs < sinceMs) return;
    if (record.dedupeKey !== null) {
      if (seen.has(record.dedupeKey)) return;
      seen.add(record.dedupeKey);
    }
    if (copied) copies.push({ records, copy: record });
    else records.push(record);
  };
  /** An original can be in a later database or a legacy file. Only count copies once all are read. */
  const appendCopies = () => {
    if (copies.length === 0) return;
    const times = new Set(copies.map(({ copy }) => copy.timestampMs));
    const counted = new Set<string>();
    for (const file of files) {
      for (const record of file.records) {
        if (times.has(record.timestampMs)) counted.add(copiedReplyKey(record));
      }
    }
    for (const { records, copy } of copies) {
      const key = copiedReplyKey(copy);
      if (!counted.has(key)) records.push(copy);
      counted.add(key);
    }
  };
  const appendRows = (records: UsageRecord[], rows: DatabaseSnapshot["rows"]) => {
    for (const row of rows) {
      if (row.created >= sinceMs) append(records, row.record, row.copied);
    }
  };

  const databases = yield* fileSystem.readDirectory(root).pipe(
    Effect.flatMap((names) =>
      Effect.filter(
        names.filter((name) => /^opencode(?:-[a-zA-Z0-9_-]+)?\.db$/.test(name)),
        // One database removed between listing and stat must not hide the rest.
        (name) =>
          entryInfo(path.join(root, name)).pipe(
            Effect.map((info) => info.type === "File"),
            Effect.catchTags({
              PlatformError: (cause) =>
                isNotFound(cause) ? Effect.succeed(false) : Effect.fail(cause),
            }),
          ),
      ),
    ),
    Effect.map((names) =>
      names.sort((a, b) =>
        a === "opencode.db" ? -1 : b === "opencode.db" ? 1 : a.localeCompare(b),
      ),
    ),
    Effect.catchTags({
      PlatformError: (cause) => {
        if (!isNotFound(cause)) error = true;
        return Effect.succeed([]);
      },
    }),
  );
  for (const name of databases) {
    found = true;
    const file = { path: path.join(root, name), records: [] as UsageRecord[] };
    files.push(file);
    const stamp = yield* Effect.promise(() => databaseStamp(file.path));
    const cached = snapshots.get(file.path);
    if (cached && cached.stamp === stamp && cached.sinceMs <= sinceMs) {
      appendRows(file.records, cached.rows);
      continue;
    }
    if (options?.preferCached === true && cached !== undefined) {
      needsRefresh = true;
      appendRows(file.records, cached.rows);
      continue;
    }
    let parsed: Array<DatabaseSnapshot["rows"][number]> | undefined = stamp ? [] : undefined;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      // A busy live provider should fail this source promptly rather than
      // stalling the server while SQLite waits for its writer.
      yield* sql.unsafe("PRAGMA busy_timeout = 100");
      const tables = new Set(
        (yield* sql.unsafe<{ readonly name: unknown }>(
          "SELECT name FROM sqlite_master WHERE type = 'table'",
        )).map((row) => row.name),
      );
      if (!tables.has("message") && !tables.has("session_message")) {
        error = true;
        parsed = undefined;
      }
      const columnsOf = (table: string) =>
        sql
          .unsafe<{ readonly name: unknown }>(`PRAGMA table_info(${table})`)
          .pipe(Effect.map((rows) => new Set(rows.map((row) => row.name))));
      for (const table of ["message", "session_message"] as const) {
        if (!tables.has(table)) continue;
        const columns = yield* columnsOf(table);
        const sessions =
          table === "session_message" && tables.has("session_v2") ? "session_v2" : "session";
        const sessionCreated = (yield* columnsOf(sessions)).has("time_created")
          ? `(SELECT time_created FROM ${sessions} WHERE ${sessions}.id = ${table}.session_id)`
          : "NULL";
        const timestamp = columns.has("time_created") ? "time_created" : "NULL";
        // OpenCode 2 records a compaction request's spend on its compaction message.
        const predicates =
          table === "session_message" ? ["type IN ('assistant', 'compaction')"] : [];
        if (timestamp !== "NULL") predicates.push("time_created >= ?");
        predicates.push("rowid > ?", "rowid <= (SELECT through FROM page)");
        const [range] = yield* sql.unsafe<{
          readonly first_row_id: number | null;
          readonly last_row_id: number | null;
        }>(
          `SELECT (SELECT MIN(rowid) FROM ${table}) AS first_row_id, (SELECT MAX(rowid) FROM ${table}) AS last_row_id`,
        );
        const firstRowId = range?.first_row_id;
        const lastRowId = range?.last_row_id;
        if (typeof firstRowId !== "number" || typeof lastRowId !== "number") continue;
        // Seek across existing keys before applying usage filters. Fixed-width
        // rowid ranges spend queries in holes left by deleted messages, and a
        // filtered page can be empty even when newer messages still match. The
        // last row carries the page boundary from the same SQLite snapshot.
        // A scalar upper bound lets SQLite stream in rowid order. Joining the
        // boundary first sorts the message bodies into a temporary B-tree.
        let after = firstRowId - 1;
        while (after < lastRowId) {
          const rows = yield* sql
            .unsafe<{
              readonly cursor: number;
              readonly id: unknown;
              readonly session_id: unknown;
              readonly data: unknown;
              readonly created: unknown;
              readonly session_created: unknown;
            }>(
              `WITH page AS MATERIALIZED (
                 SELECT COALESCE((
                   SELECT rowid FROM ${table}
                   WHERE rowid > ? AND rowid <= ? ORDER BY rowid
                   LIMIT 1 OFFSET ${MESSAGE_PAGE_SIZE - 1}
                 ), ?) AS through
               )
               SELECT id, session_id, ${MESSAGE_FIELDS} AS data, ${timestamp} AS created,
                 ${sessionCreated} AS session_created, rowid AS cursor, 0 AS boundary
               FROM ${table} NOT INDEXED WHERE ${predicates.join(" AND ")}
               UNION ALL
               SELECT NULL, NULL, NULL, NULL, NULL, page.through, 1 FROM page
               ORDER BY cursor, boundary`,
              [after, lastRowId, lastRowId, ...(timestamp === "NULL" ? [] : [sinceMs]), after],
            )
            .pipe(Effect.withTracerEnabled(false));
          after = rows.at(-1)?.cursor ?? lastRowId;
          for (const row of rows.slice(0, -1)) {
            const record = parseMessageFields(text(row.data), {
              id: text(row.id),
              sessionId: text(row.session_id),
              ...(typeof row.created === "number" ? { timestampMs: row.created } : {}),
            });
            if (!record) continue;
            const copied =
              typeof row.session_created === "number" && record.timestampMs < row.session_created;
            append(file.records, record, copied);
            if (!parsed) continue;
            if (
              parsed.length >= MAX_SNAPSHOT_ROWS ||
              (timestamp !== "NULL" && typeof row.created !== "number")
            ) {
              parsed = undefined;
            } else {
              parsed.push({
                created: typeof row.created === "number" ? row.created : record.timestampMs,
                record,
                ...(copied ? { copied } : {}),
              });
            }
          }
        }
      }
    }).pipe(
      // Reading even one page from a cold WAL database can block for seconds.
      NodeSqliteClient.readOnly,
      Effect.provide(
        NodeSqliteClient.layer({ filename: file.path, readonly: true, readerWorker: true }),
      ),
      Effect.catchTags({
        SqlError: () => {
          error = true;
          parsed = undefined;
          return Effect.void;
        },
      }),
    );
    if (parsed && stamp && stamp === (yield* Effect.promise(() => databaseStamp(file.path)))) {
      rememberSnapshot(file.path, { stamp, sinceMs, rows: parsed });
    }
  }

  // Do not follow symlinks, including cycles. Database records win over their
  // old JSON copies when OpenCode has migrated a store in place.
  const directories = [path.join(root, "storage", "message")];
  while (directories.length > 0) {
    const directory = directories.pop()!;
    yield* Effect.gen(function* () {
      const names = yield* fileSystem.readDirectory(directory);
      for (let start = 0; start < names.length; start += LEGACY_STAT_BATCH) {
        const batch = names.slice(start, start + LEGACY_STAT_BATCH);
        const entries = batch.map((name) => path.join(directory, name));
        // `stat` follows symlinks and `readLink` fails, expensively, for
        // everything else. Stat a batch, then ask whether an entry is a symlink
        // only where the answer changes the result.
        const infos = yield* Effect.forEach(
          entries,
          (entry) =>
            fileSystem.stat(entry).pipe(
              Effect.catchTags({
                // A symlink whose target cannot be stat'd is skipped, not an error.
                PlatformError: (cause) =>
                  isNotFound(cause)
                    ? Effect.succeed(null)
                    : isSymbolicLink(entry).pipe(
                        Effect.flatMap((link) =>
                          link ? Effect.succeed(null) : Effect.fail(cause),
                        ),
                      ),
              }),
              Effect.exit,
            ),
          { concurrency: LEGACY_STAT_CONCURRENCY },
        );
        for (const [index, name] of batch.entries()) {
          const entry = entries[index]!;
          const info = yield* infos[index]!;
          if (info?.type === "Directory") {
            if (!(yield* isSymbolicLink(entry))) directories.push(entry);
          } else if (info?.type === "File" && name.endsWith(".json")) {
            const id = name.slice(0, -5);
            // A message cannot be created after its file was last written, so a
            // file untouched since the window opened holds nothing in range.
            const skip =
              seen.has(`opencode:${id}`) ||
              Option.exists(info.mtime, (mtime) => mtime.getTime() < sinceMs);
            // A skipped file only matters as proof that the store exists.
            if (found && skip) continue;
            if (yield* isSymbolicLink(entry)) continue;
            found = true;
            if (skip) continue;
            const file = { path: entry, records: [] as UsageRecord[] };
            files.push(file);
            yield* fileSystem.readFileString(entry).pipe(
              Effect.map((source) => append(file.records, parseOpenCodeMessage(source, { id }))),
              Effect.catchTags({
                PlatformError: (cause) => {
                  if (!isNotFound(cause)) error = true;
                  return Effect.void;
                },
              }),
            );
          }
        }
      }
    }).pipe(
      Effect.catchTags({
        PlatformError: (cause) => {
          if (!isNotFound(cause)) error = true;
          return Effect.void;
        },
      }),
    );
  }
  appendCopies();
  return {
    files,
    missing: !found && !error,
    error,
    ...(needsRefresh ? { needsRefresh: true } : {}),
  };
});

/**
 * The data directories to read: `OPENCODE_DATA_DIR` (comma-separated) or the
 * XDG default, canonicalized so aliases count once.
 */
const resolveOpenCodeDataDirs = Effect.fn("resolveOpenCodeDataDirs")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const environment = yield* HostProcess.Environment;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const roots = environment["OPENCODE_DATA_DIR"]
    ?.split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  const dataHome = environment["XDG_DATA_HOME"]?.trim();
  const defaults = [
    path.join(
      dataHome && path.isAbsolute(dataHome)
        ? dataHome
        : path.join(homeDirectory, ".local", "share"),
      "opencode",
    ),
  ];
  const canonical = new Set<string>();
  for (const root of roots?.length ? roots : defaults) {
    const resolved = path.resolve(expandHomePath(root, homeDirectory));
    canonical.add(yield* fileSystem.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved)));
  }
  return [...canonical];
});

export type OpenCodeUsageReaderEnv = FileSystem.FileSystem | Path.Path;

const inFlightOpenCodeRefreshes = new Map<string, Deferred.Deferred<OpenCodeUsageReadResult>>();

const runSingleFlightOpenCodeRead = (dir: string, sinceMs: number) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const key = `${dir}\0${sinceMs}`;
      const existing = inFlightOpenCodeRefreshes.get(key);
      if (existing !== undefined) return yield* restore(Deferred.await(existing));
      const deferred = Deferred.makeUnsafe<OpenCodeUsageReadResult>();
      inFlightOpenCodeRefreshes.set(key, deferred);
      yield* readOpenCodeUsage(dir, sinceMs).pipe(
        Effect.onExit((exit) =>
          Effect.suspend(() => {
            inFlightOpenCodeRefreshes.delete(key);
            return Deferred.done(deferred, exit);
          }),
        ),
        Effect.forkDetach,
      );
      return yield* restore(Deferred.await(deferred));
    }),
  );

export const openCodeUsageReader: ProviderUsageReader<OpenCodeSettings, OpenCodeUsageReaderEnv> = {
  kind: "scan",
  provider: "opencode",
  scan: Effect.fn("openCodeUsageReader.scan")(function* ({
    instances,
    filterInstanceIds,
    windowStartMs,
    retentionCutoffMs,
    awaitRefresh,
  }) {
    // The dashboard and model picks open together, but each computes its
    // retention cutoff a few milliseconds apart. Round only that prefetch
    // boundary down so they share the read. Each still filters its own window.
    const retentionStart = Math.floor(retentionCutoffMs / 60_000) * 60_000;
    const readSinceMs = Math.min(retentionStart, windowStartMs);
    const sources = [];
    const owners = new Map<string, ProviderInstanceId[]>();
    const homes = [];
    for (const instance of instances) {
      const roots = yield* resolveOpenCodeDataDirs().pipe(
        Effect.provideService(HostProcess.Environment, instance.environment),
      );
      const unique = [];
      for (const dir of roots) {
        const shared = owners.get(dir);
        if (shared) shared.push(instance.instanceId);
        else {
          const ids = [instance.instanceId];
          owners.set(dir, ids);
          unique.push({ dir, ids });
        }
      }
      homes.push({ instance, unique });
    }
    for (const { instance, unique } of homes) {
      const selected = filterInstanceIds
        ? unique.filter(({ ids }) => ids.some((id) => filterInstanceIds.has(id)))
        : unique;
      sources.push(
        ...(yield* Effect.forEach(
          selected,
          ({ dir, ids }) =>
            Effect.gen(function* () {
              const result = awaitRefresh
                ? yield* runSingleFlightOpenCodeRead(dir, readSinceMs)
                : yield* readOpenCodeUsage(dir, readSinceMs, { preferCached: true });
              if (!awaitRefresh && result.needsRefresh) {
                yield* runSingleFlightOpenCodeRead(dir, readSinceMs).pipe(
                  Effect.asVoid,
                  Effect.forkDetach,
                );
              }
              const files =
                result.missing && !result.error
                  ? null
                  : result.files.map((file) => ({
                      path: file.path,
                      records:
                        readSinceMs === windowStartMs
                          ? file.records
                          : file.records.filter((record) => record.timestampMs >= windowStartMs),
                    }));
              return {
                dir,
                ...(files && ids.length > 1 ? { instanceIds: ids } : {}),
                instanceId: instance.instanceId,
                ...(instance.displayName ? { displayName: instance.displayName } : {}),
                files,
                status: result.error ? ("partial" as const) : ("ok" as const),
                ...(result.needsRefresh ? { refreshing: true as const } : {}),
                ...(result.error ? { message: "Some OpenCode history could not be read." } : {}),
              };
            }),
          { concurrency: "unbounded" },
        )),
      );
    }
    // A missing store belongs only to its primary instance.
    return filterInstanceIds
      ? sources.filter(
          (source) => source.files !== null || filterInstanceIds.has(source.instanceId),
        )
      : sources;
  }),
};
