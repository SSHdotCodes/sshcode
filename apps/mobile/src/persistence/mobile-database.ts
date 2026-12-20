import { makeThreadCacheReader } from "./thread-cache-reader";
import { retainedThreadCaches } from "./thread-cache-retention";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { SQLiteDatabase } from "expo-sqlite";

import { setBootSnapshotDatabaseProvider } from "./boot-snapshot";

const DATABASE_NAME = "t3code-client.db";
const LEGACY_CACHE_SCHEMA_VERSION = 1;
export const MOBILE_DATABASE_SCHEMA_VERSION = 3;
const LEGACY_CACHE_DIRECTORIES = [
  "connection-shell-snapshots",
  "shell-snapshots",
  "connection-thread-snapshots",
  "connection-server-configs",
  "connection-vcs-refs",
] as const;

export const ClientCacheKind = Schema.Literals([
  "shell",
  "thread",
  "server-config",
  "vcs-refs",
  "project-favicon",
  "pull-request",
]);
export type ClientCacheKind = typeof ClientCacheKind.Type;

export interface ClientCacheSummaryRow {
  readonly environmentId: EnvironmentId;
  readonly kind: ClientCacheKind;
  readonly recordCount: number;
  readonly payloadBytes: number;
}

export interface StoredPreferencesJson {
  readonly payload: string;
  readonly updatedAt: number;
}

const ClientCacheSummaryRows = Schema.Array(
  Schema.Struct({
    environmentId: Schema.String,
    kind: ClientCacheKind,
    recordCount: Schema.Number,
    payloadBytes: Schema.Number,
  }),
);

const MobileDatabaseOperation = Schema.Literals([
  "open",
  "migrate",
  "load-cache",
  "list-cache",
  "save-cache",
  "remove-cache",
  "clear-cache-kind",
  "clear-environment-cache",
  "clear-all-caches",
  "inspect-caches",
  "load-preferences",
  "save-preferences",
]);

export class MobileDatabaseError extends Schema.TaggedError<MobileDatabaseError>()(
  "MobileDatabaseError",
  {
    operation: MobileDatabaseOperation,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Mobile database operation failed: ${this.operation}.`;
  }
}

function databaseError(operation: typeof MobileDatabaseOperation.Type) {
  return (cause: unknown) => new MobileDatabaseError({ operation, cause });
}

interface LegacyCacheRecord {
  readonly environmentId: string;
  readonly kind: ClientCacheKind;
  readonly cacheKey: string;
  readonly schemaVersion: number;
  readonly payload: string;
}

function objectRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

export function decodeLegacyCacheRecord(
  directoryName: (typeof LEGACY_CACHE_DIRECTORIES)[number],
  payload: string,
): LegacyCacheRecord | null {
  let parsed: Record<string, unknown> | null;
  try {
    parsed = objectRecord(JSON.parse(payload));
  } catch {
    return null;
  }
  if (
    parsed === null ||
    typeof parsed.environmentId !== "string" ||
    typeof parsed.schemaVersion !== "number"
  ) {
    return null;
  }

  switch (directoryName) {
    case "connection-shell-snapshots":
    case "shell-snapshots":
      return {
        environmentId: parsed.environmentId,
        kind: "shell",
        cacheKey: "snapshot",
        schemaVersion: parsed.schemaVersion,
        payload,
      };
    case "connection-thread-snapshots":
      return typeof parsed.threadId === "string"
        ? {
            environmentId: parsed.environmentId,
            kind: "thread",
            cacheKey: parsed.threadId,
            schemaVersion: parsed.schemaVersion,
            payload,
          }
        : null;
    case "connection-server-configs":
      return {
        environmentId: parsed.environmentId,
        kind: "server-config",
        cacheKey: "config",
        schemaVersion: parsed.schemaVersion,
        payload,
      };
    case "connection-vcs-refs":
      return typeof parsed.cwd === "string"
        ? {
            environmentId: parsed.environmentId,
            kind: "vcs-refs",
            cacheKey: parsed.cwd,
            schemaVersion: parsed.schemaVersion,
            payload,
          }
        : null;
  }
}

async function migrateLegacyFileCaches(database: SQLiteDatabase): Promise<boolean> {
  try {
    const { Directory, File, Paths } = await import("expo-file-system");
    let complete = true;
    const listFiles = (
      directory: InstanceType<typeof Directory>,
    ): Array<InstanceType<typeof File>> =>
      directory.list().flatMap((entry) => (entry instanceof File ? [entry] : listFiles(entry)));

    for (const directoryName of LEGACY_CACHE_DIRECTORIES) {
      try {
        const directory = new Directory(Paths.document, directoryName);
        if (!directory.exists) continue;
        for (const file of listFiles(directory)) {
          const payload = await file.text();
          const record = decodeLegacyCacheRecord(directoryName, payload);
          if (record === null) continue;
          await database.runAsync(
            `INSERT INTO client_cache
              (environment_id, kind, cache_key, schema_version, payload, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (environment_id, kind, cache_key) DO NOTHING`,
            record.environmentId,
            record.kind,
            record.cacheKey,
            record.schemaVersion,
            record.payload,
            Date.now(),
          );
        }
        directory.delete();
      } catch (cause) {
        complete = false;
        console.warn(`[mobile-database] could not migrate legacy cache ${directoryName}`, cause);
      }
    }
    return complete;
  } catch (cause) {
    console.warn("[mobile-database] could not load legacy cache migration", cause);
    return false;
  }
}

export class MobileDatabase extends Context.Service<
  MobileDatabase,
  {
    readonly loadCache: (
      environmentId: EnvironmentId,
      kind: ClientCacheKind,
      cacheKey: string,
      field?: "firstScreen",
    ) => Effect.Effect<Option.Option<string>, MobileDatabaseError>;
    readonly listCache: (
      kind: ClientCacheKind,
    ) => Effect.Effect<ReadonlyArray<string>, MobileDatabaseError>;
    readonly saveCache: (
      environmentId: EnvironmentId,
      kind: ClientCacheKind,
      cacheKey: string,
      schemaVersion: number,
      payload: string,
      firstScreen?: string,
    ) => Effect.Effect<void, MobileDatabaseError>;
    readonly removeCache: (
      environmentId: EnvironmentId,
      kind: ClientCacheKind,
      cacheKey: string,
    ) => Effect.Effect<void, MobileDatabaseError>;
    readonly clearCacheKind: (
      environmentId: EnvironmentId,
      kind: ClientCacheKind,
    ) => Effect.Effect<void, MobileDatabaseError>;
    readonly clearEnvironmentCache: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<void, MobileDatabaseError>;
    readonly clearAllCaches: Effect.Effect<void, MobileDatabaseError>;
    readonly inspectCaches: Effect.Effect<
      ReadonlyArray<ClientCacheSummaryRow>,
      MobileDatabaseError
    >;
    readonly loadPreferencesJson: Effect.Effect<
      Option.Option<StoredPreferencesJson>,
      MobileDatabaseError
    >;
    readonly savePreferencesJson: (
      payload: string,
      updatedAt: number,
    ) => Effect.Effect<void, MobileDatabaseError>;
  }
>()("@t3tools/mobile/persistence/MobileDatabase") {}

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS client_cache (
    environment_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    cache_key TEXT NOT NULL,
    schema_version INTEGER NOT NULL,
    payload TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (environment_id, kind, cache_key)
  ) WITHOUT ROWID;

  CREATE INDEX IF NOT EXISTS client_cache_environment_updated
    ON client_cache (environment_id, updated_at DESC);

  -- Keep the small synchronous iOS read and LRU updates off the transcript's
  -- overflow pages. Existing records can still supply their inline preview.
  CREATE TABLE IF NOT EXISTS client_thread_access (
    environment_id TEXT NOT NULL,
    cache_key TEXT NOT NULL,
    accessed_at INTEGER NOT NULL,
    first_screen TEXT,
    PRIMARY KEY (environment_id, cache_key)
  ) WITHOUT ROWID;

  CREATE TRIGGER IF NOT EXISTS client_thread_delete AFTER DELETE ON client_cache
  WHEN OLD.kind = 'thread' BEGIN
    DELETE FROM client_thread_access
    WHERE environment_id = OLD.environment_id AND cache_key = OLD.cache_key;
  END;

  -- Older clients can still write inline previews after a downgrade.
  CREATE TRIGGER IF NOT EXISTS client_thread_replace AFTER UPDATE OF payload ON client_cache
  WHEN OLD.kind = 'thread' BEGIN
    DELETE FROM client_thread_access
    WHERE environment_id = OLD.environment_id AND cache_key = OLD.cache_key;
  END;

  CREATE TABLE IF NOT EXISTS client_preferences (
    singleton INTEGER PRIMARY KEY NOT NULL CHECK (singleton = 1),
    payload TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS client_boot_snapshot (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    schema_version INTEGER NOT NULL,
    payload TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
`;

function resolveOpenDatabaseSync(): ((name: string) => SQLiteDatabase) | null {
  try {
    const mod = require("expo-sqlite") as {
      readonly openDatabaseSync?: (name: string) => SQLiteDatabase;
    };
    return typeof mod.openDatabaseSync === "function" ? mod.openDatabaseSync : null;
  } catch {
    return null;
  }
}

let cachedIsIosRuntime: boolean | undefined;

function isIosRuntime(): boolean {
  if (cachedIsIosRuntime !== undefined) return cachedIsIosRuntime;
  if (typeof process !== "undefined" && Boolean(process.env?.VITEST)) {
    cachedIsIosRuntime = false;
    return false;
  }
  try {
    const rn = require("react-native") as { readonly Platform?: { readonly OS?: string } };
    cachedIsIosRuntime = rn.Platform?.OS === "ios";
  } catch {
    cachedIsIosRuntime = false;
  }
  return cachedIsIosRuntime;
}

function migrateDatabaseSync(database: SQLiteDatabase): { readonly needsLegacyMigration: boolean } {
  database.execSync(
    "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
  );
  const schema = database.getFirstSync<{ readonly user_version: number }>("PRAGMA user_version");
  const version = schema?.user_version ?? 0;
  if (version < MOBILE_DATABASE_SCHEMA_VERSION) {
    database.withTransactionSync(() => {
      database.execSync(SCHEMA_SQL);
      if (version >= LEGACY_CACHE_SCHEMA_VERSION) {
        database.execSync(`PRAGMA user_version = ${MOBILE_DATABASE_SCHEMA_VERSION};`);
      }
    });
  }
  return { needsLegacyMigration: version < LEGACY_CACHE_SCHEMA_VERSION };
}

function openMigratedDatabaseSync(): {
  readonly database: SQLiteDatabase;
  readonly needsLegacyMigration: boolean;
} {
  const openSync = resolveOpenDatabaseSync();
  if (!openSync) {
    throw new Error("expo-sqlite openDatabaseSync is unavailable.");
  }
  const database = openSync(DATABASE_NAME);
  try {
    const { needsLegacyMigration } = migrateDatabaseSync(database);
    return { database, needsLegacyMigration };
  } catch (cause) {
    database.closeSync?.();
    throw cause;
  }
}

// Single shared handle when boot-snapshot opens before the Effect layer builds, so launch opens
// SQLite once instead of holding two WAL connections to the same file.
let earlyBootDatabase: {
  readonly database: SQLiteDatabase;
  readonly needsLegacyMigration: boolean;
} | null = null;
let managedDatabase: SQLiteDatabase | null = null;
let closingDatabase: SQLiteDatabase | null = null;

/** Returns the open SQLite database synchronously for boot-snapshot reads and flushes, or null. */
export function getSharedMobileDatabaseSync(): SQLiteDatabase | null {
  if (managedDatabase !== null) {
    return managedDatabase === closingDatabase ? null : managedDatabase;
  }
  if (earlyBootDatabase !== null) return earlyBootDatabase.database;
  try {
    earlyBootDatabase = openMigratedDatabaseSync();
    return earlyBootDatabase.database;
  } catch {
    return null;
  }
}

setBootSnapshotDatabaseProvider(getSharedMobileDatabaseSync);

/** Releases an early boot handle if tests swap the underlying SQLite mock. */
export function resetSharedMobileDatabaseForTests(): void {
  if (earlyBootDatabase !== null) {
    try {
      earlyBootDatabase.database.closeSync?.();
    } catch {
      // Ignore close failures in test teardown.
    }
    earlyBootDatabase = null;
  }
  managedDatabase = null;
  closingDatabase = null;
}

const acquireDatabase = Effect.gen(function* () {
  if (earlyBootDatabase !== null) {
    const adopted = earlyBootDatabase;
    earlyBootDatabase = null;
    if (adopted.needsLegacyMigration) {
      yield* Effect.tryPromise({
        try: async () => {
          const migrated = await migrateLegacyFileCaches(adopted.database);
          if (migrated) {
            await adopted.database.execAsync(
              `PRAGMA user_version = ${MOBILE_DATABASE_SCHEMA_VERSION};`,
            );
          }
        },
        catch: databaseError("migrate"),
      });
    }
    return adopted.database;
  }
  const openSync = resolveOpenDatabaseSync();
  if (openSync !== null) {
    const opened = yield* Effect.try({
      try: openMigratedDatabaseSync,
      catch: databaseError("open"),
    });
    if (opened.needsLegacyMigration) {
      yield* Effect.tryPromise({
        try: async () => {
          const migrated = await migrateLegacyFileCaches(opened.database);
          if (migrated) {
            await opened.database.execAsync(
              `PRAGMA user_version = ${MOBILE_DATABASE_SCHEMA_VERSION};`,
            );
          }
        },
        catch: databaseError("migrate"),
      });
    }
    return opened.database;
  }
  const asyncDatabase = yield* Effect.tryPromise({
    try: async () => {
      const SQLite = await import("expo-sqlite");
      return SQLite.openDatabaseAsync(DATABASE_NAME);
    },
    catch: databaseError("open"),
  });
  yield* Effect.tryPromise({
    try: async () => {
      await asyncDatabase.execAsync(
        "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
      );
      const schema = await asyncDatabase.getFirstAsync<{ readonly user_version: number }>(
        "PRAGMA user_version",
      );
      const version = schema?.user_version ?? 0;
      await asyncDatabase.withExclusiveTransactionAsync(async (transaction) => {
        await transaction.execAsync(SCHEMA_SQL);
      });
      if (version < LEGACY_CACHE_SCHEMA_VERSION) {
        const migrated = await migrateLegacyFileCaches(asyncDatabase);
        if (migrated) {
          await asyncDatabase.execAsync(`PRAGMA user_version = ${MOBILE_DATABASE_SCHEMA_VERSION};`);
        }
      } else if (version < MOBILE_DATABASE_SCHEMA_VERSION) {
        await asyncDatabase.execAsync(`PRAGMA user_version = ${MOBILE_DATABASE_SCHEMA_VERSION};`);
      }
    },
    catch: databaseError("migrate"),
  });
  return asyncDatabase;
});

const makeAvailable = Effect.gen(function* () {
  const database = yield* Effect.acquireRelease(
    acquireDatabase.pipe(
      Effect.tap((opened) =>
        Effect.sync(() => {
          managedDatabase = opened;
        }),
      ),
    ),
    (openDatabase) =>
      Effect.sync(() => {
        closingDatabase = openDatabase;
      }).pipe(
        Effect.andThen(Effect.promise(() => openDatabase.closeAsync())),
        Effect.ignore,
        Effect.ensuring(
          Effect.sync(() => {
            if (closingDatabase === openDatabase) {
              closingDatabase = null;
            }
            if (managedDatabase === openDatabase) {
              managedDatabase = null;
            }
          }),
        ),
      ),
  );

  const lastAccessSql = `SELECT MAX(
    COALESCE((SELECT MAX(updated_at) FROM client_cache WHERE kind = 'thread'), 0),
    COALESCE((SELECT MAX(accessed_at) FROM client_thread_access), 0)
  ) AS timestamp`;
  let lastThreadAccess = yield* Effect.suspend(() =>
    typeof database.getFirstSync === "function"
      ? Effect.try({
          try: () =>
            database.getFirstSync<{ readonly timestamp: number }>(lastAccessSql)?.timestamp ?? 0,
          catch: databaseError("load-cache"),
        })
      : Effect.tryPromise({
          try: async () =>
            (await database.getFirstAsync<{ readonly timestamp: number }>(lastAccessSql))
              ?.timestamp ?? 0,
          catch: databaseError("load-cache"),
        }),
  );
  const threadAccessTime = () => (lastThreadAccess = Math.max(Date.now(), lastThreadAccess + 1));

  const threadReader = makeThreadCacheReader(
    database,
    typeof database.getFirstSync === "function" && isIosRuntime(),
    threadAccessTime,
  );
  yield* Effect.addFinalizer(() => Effect.promise(threadReader.flushVisits));

  const loadPreferencesSql = `SELECT payload, updated_at AS updatedAt
                 FROM client_preferences
                 WHERE singleton = 1`;

  return MobileDatabase.of({
    loadCache: Effect.fn("MobileDatabase.loadCache")((environmentId, kind, cacheKey, field) => {
      if (kind === "thread" && field === undefined) {
        return Effect.tryPromise({
          try: () => threadReader.read(environmentId, cacheKey),
          catch: databaseError("load-cache"),
        }).pipe(Effect.map(Option.fromNullishOr));
      }
      // COALESCE short-circuits before touching a large payload. Only a
      // small record or a pre-upgrade snapshot needs the inline fallback.
      const firstScreen = `COALESCE(
        (SELECT first_screen FROM client_thread_access a
         WHERE a.environment_id = client_cache.environment_id AND a.cache_key = client_cache.cache_key),
        CASE WHEN json_valid(payload) THEN
          CASE WHEN json_type(payload, '$.firstScreen') = 'text' THEN json_extract(payload, '$.firstScreen')
               WHEN length(payload) <= 65536 THEN payload END
        END
      ) AS payload`;
      const sql = `SELECT ${kind === "thread" && field === "firstScreen" ? firstScreen : "payload"}
                     FROM client_cache
                     WHERE environment_id = ? AND kind = ? AND cache_key = ?
                       AND (kind != 'pull-request' OR updated_at >= ?)`;
      const minUpdatedAt = Date.now() - 30 * 24 * 60 * 60_000;
      // Read boot-critical caches synchronously when safe so live deltas from iOS
      // T3EarlySocket never wait behind UI module evaluation on an async SQLite bridge hop.
      const readSync =
        typeof database.getFirstSync === "function" &&
        (kind === "server-config" ||
          (isIosRuntime() && (kind === "shell" || (kind === "thread" && field === "firstScreen"))));
      if (readSync) {
        return Effect.try({
          try: () =>
            database.getFirstSync<{ readonly payload: string }>(
              sql,
              environmentId,
              kind,
              cacheKey,
              minUpdatedAt,
            ),
          catch: databaseError("load-cache"),
        }).pipe(Effect.map((row) => Option.fromNullishOr(row?.payload)));
      }
      return Effect.tryPromise({
        try: () =>
          database.getFirstAsync<{ readonly payload: string }>(
            sql,
            environmentId,
            kind,
            cacheKey,
            minUpdatedAt,
          ),
        catch: databaseError("load-cache"),
      }).pipe(Effect.map((row) => Option.fromNullishOr(row?.payload)));
    }),
    listCache: Effect.fn("MobileDatabase.listCache")((kind) =>
      Effect.tryPromise({
        try: async () => {
          if (kind === "thread") await threadReader.flushVisits();
          return database.getAllAsync<{ readonly payload: string }>(
            `SELECT payload FROM client_cache c LEFT JOIN client_thread_access a
             ON c.kind = 'thread' AND a.environment_id = c.environment_id AND a.cache_key = c.cache_key
             WHERE kind = ? ORDER BY COALESCE(a.accessed_at, c.updated_at)`,
            kind,
          );
        },
        catch: databaseError("list-cache"),
      }).pipe(Effect.map((rows) => rows.map((row) => row.payload))),
    ),
    saveCache: Effect.fn("MobileDatabase.saveCache")(
      (environmentId, kind, cacheKey, schemaVersion, payload, firstScreen) =>
        Effect.tryPromise({
          try: async () => {
            // Diffs can be large. Keep the offline PR cache within 32 MiB and 256
            // responses per environment, and don't let one huge diff evict it all.
            if (
              kind === "pull-request" &&
              new TextEncoder().encode(payload).length > 4 * 1024 * 1024
            )
              return;
            if (kind === "thread") {
              const encoder = new TextEncoder();
              const bytes =
                encoder.encode(payload).length +
                (firstScreen ? encoder.encode(firstScreen).length : 0);
              if (bytes > 8 * 1024 * 1024) return;
            }
            const save = async (transaction: SQLiteDatabase) => {
              const savedAt = kind === "thread" ? threadAccessTime() : Date.now();
              await transaction.runAsync(
                `INSERT INTO client_cache
                  (environment_id, kind, cache_key, schema_version, payload, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?)
                 ON CONFLICT (environment_id, kind, cache_key) DO UPDATE SET
                   schema_version = excluded.schema_version,
                   payload = excluded.payload,
                   updated_at = excluded.updated_at`,
                environmentId,
                kind,
                cacheKey,
                schemaVersion,
                payload,
                savedAt,
              );
              if (kind === "thread") {
                if (firstScreen !== undefined) {
                  await transaction.runAsync(
                    `INSERT INTO client_thread_access (environment_id, cache_key, accessed_at, first_screen)
                     VALUES (?, ?, ?, ?)`,
                    environmentId,
                    cacheKey,
                    savedAt,
                    firstScreen,
                  );
                }
                // Bound offline threads globally to 100 records and 64 MiB.
                // Visible chats rank first and stay protected even over budget.
                const retained = retainedThreadCaches();
                const protectedWhere =
                  retained.length === 0
                    ? "0"
                    : retained.map(() => "(environment_id = ? AND cache_key = ?)").join(" OR ");
                await transaction.runAsync(
                  `
                  DELETE FROM client_cache WHERE kind = 'thread' AND (environment_id, cache_key) IN (
                    SELECT environment_id, cache_key FROM (
                      SELECT environment_id, cache_key, protected,
                        ROW_NUMBER() OVER (ORDER BY protected DESC, updated_at DESC, environment_id, cache_key) AS position,
                        SUM(payload_bytes) OVER (ORDER BY protected DESC, updated_at DESC, environment_id, cache_key) AS total_bytes
                      FROM (
                        SELECT environment_id, cache_key, COALESCE(accessed_at, updated_at) AS updated_at,
                          octet_length(payload) + COALESCE(octet_length(first_screen), 0) AS payload_bytes,
                          CASE WHEN ${protectedWhere} THEN 1 ELSE 0 END AS protected
                        FROM client_cache LEFT JOIN client_thread_access USING (environment_id, cache_key)
                        WHERE kind = 'thread'
                      )
                    ) WHERE protected = 0 AND (position > 100 OR total_bytes > 67108864)
                  )`,
                  ...retained.flatMap(([id, key]) => [id, key]),
                );
              }
              if (kind === "pull-request") {
                await transaction.runAsync(
                  `DELETE FROM client_cache WHERE environment_id = ? AND kind = 'pull-request'
                   AND cache_key IN (
                     SELECT cache_key FROM (
                       SELECT cache_key, updated_at,
                         ROW_NUMBER() OVER (ORDER BY updated_at DESC, cache_key) AS position,
                         SUM(octet_length(payload)) OVER (
                           ORDER BY updated_at DESC, cache_key
                         ) AS total_bytes
                       FROM client_cache WHERE environment_id = ? AND kind = 'pull-request'
                     ) WHERE position > 256 OR total_bytes > 33554432 OR updated_at < ?
                   )`,
                  environmentId,
                  environmentId,
                  Date.now() - 30 * 24 * 60 * 60_000,
                );
              }
            };
            if (kind === "thread") {
              // Eviction, unlike opening a chat, needs the latest visit order.
              await threadReader.flushVisits();
              await database.withExclusiveTransactionAsync(save);
            } else await save(database);
          },
          catch: databaseError("save-cache"),
        }).pipe(Effect.asVoid),
    ),
    removeCache: Effect.fn("MobileDatabase.removeCache")((environmentId, kind, cacheKey) =>
      Effect.tryPromise({
        try: () =>
          database.runAsync(
            `DELETE FROM client_cache
                     WHERE environment_id = ? AND kind = ? AND cache_key = ?`,
            environmentId,
            kind,
            cacheKey,
          ),
        catch: databaseError("remove-cache"),
      }).pipe(Effect.asVoid),
    ),
    clearCacheKind: Effect.fn("MobileDatabase.clearCacheKind")((environmentId, kind) =>
      Effect.tryPromise({
        try: () =>
          database.runAsync(
            "DELETE FROM client_cache WHERE environment_id = ? AND kind = ?",
            environmentId,
            kind,
          ),
        catch: databaseError("clear-cache-kind"),
      }).pipe(Effect.asVoid),
    ),
    clearEnvironmentCache: Effect.fn("MobileDatabase.clearEnvironmentCache")((environmentId) =>
      Effect.tryPromise({
        try: () =>
          database.runAsync("DELETE FROM client_cache WHERE environment_id = ?", environmentId),
        catch: databaseError("clear-environment-cache"),
      }).pipe(Effect.asVoid),
    ),
    clearAllCaches: Effect.tryPromise({
      try: () => database.runAsync("DELETE FROM client_cache"),
      catch: databaseError("clear-all-caches"),
    }).pipe(Effect.asVoid),
    inspectCaches: Effect.tryPromise({
      try: () =>
        database.getAllAsync<unknown>(`
                SELECT
                  environment_id AS environmentId,
                  kind,
                  COUNT(*) AS recordCount,
                  COALESCE(SUM(octet_length(payload) + CASE WHEN kind = 'thread'
                    THEN COALESCE(octet_length(first_screen), 0) ELSE 0 END), 0) AS payloadBytes
                FROM client_cache LEFT JOIN client_thread_access USING (environment_id, cache_key)
                GROUP BY environment_id, kind
                ORDER BY environment_id, kind
              `),
      catch: databaseError("inspect-caches"),
    }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(ClientCacheSummaryRows)),
      Effect.mapError(databaseError("inspect-caches")),
      Effect.map((rows): ReadonlyArray<ClientCacheSummaryRow> =>
        rows.map((row) => ({
          environmentId: row.environmentId as EnvironmentId,
          kind: row.kind,
          recordCount: row.recordCount,
          payloadBytes: row.payloadBytes,
        })),
      ),
    ),
    loadPreferencesJson: Effect.suspend(() =>
      typeof database.getFirstSync === "function"
        ? Effect.try({
            try: () => database.getFirstSync<StoredPreferencesJson>(loadPreferencesSql),
            catch: databaseError("load-preferences"),
          })
        : Effect.tryPromise({
            try: () => database.getFirstAsync<StoredPreferencesJson>(loadPreferencesSql),
            catch: databaseError("load-preferences"),
          }),
    ).pipe(Effect.map(Option.fromNullishOr)),
    savePreferencesJson: Effect.fn("MobileDatabase.savePreferencesJson")((payload, updatedAt) =>
      Effect.tryPromise({
        try: () =>
          database.runAsync(
            `INSERT INTO client_preferences (singleton, payload, updated_at)
                   VALUES (1, ?, ?)
                   ON CONFLICT (singleton) DO UPDATE SET
                     payload = excluded.payload,
                     updated_at = excluded.updated_at`,
            payload,
            updatedAt,
          ),
        catch: databaseError("save-preferences"),
      }).pipe(Effect.asVoid),
    ),
  });
});

function makeUnavailable(error: MobileDatabaseError): MobileDatabase["Service"] {
  const fail = Effect.fail(error);
  return MobileDatabase.of({
    loadCache: () => fail,
    listCache: () => fail,
    saveCache: () => fail,
    removeCache: () => fail,
    clearCacheKind: () => fail,
    clearEnvironmentCache: () => fail,
    clearAllCaches: fail,
    inspectCaches: fail,
    loadPreferencesJson: fail,
    savePreferencesJson: () => fail,
  });
}

export const make = Effect.result(makeAvailable).pipe(
  Effect.map((result) =>
    result._tag === "Success" ? result.success : makeUnavailable(result.failure),
  ),
);

export const layer = Layer.effect(MobileDatabase, make);
