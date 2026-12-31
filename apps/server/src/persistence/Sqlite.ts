import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import { runMigrations } from "./Migrations.ts";
import { initializeV2Database } from "./initializeV2Database.ts";
import * as ServerConfig from "../config.ts";

// Size the -wal file is cut back to on the first commit after a WAL reset.
export const WAL_SIZE_LIMIT_BYTES = 32 * 1024 * 1024;

/**
 * Memory for pages of the main connection, filled as they are used. SQLite's own 2 MB holds a few
 * hundred pages, while one group of writes from many chats touches thousands of index pages: they
 * were read again for every group, and written to the WAL early in the middle of a transaction.
 */
const PAGE_CACHE_KIB = 32 * 1024;

const layerSetup = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    // CLI and server write from separate processes; wait rather than fail with SQLITE_BUSY.
    yield* sql`PRAGMA busy_timeout = 5000;`;
    yield* sql`PRAGMA foreign_keys = ON;`;
    // Even switching to WAL writes the first page. Older files need a full
    // VACUUM to add pointer maps, so leave those to manual space reclamation.
    if ((yield* sql<{ page_count: number }>`PRAGMA page_count`)[0]?.page_count === 0) {
      yield* sql`PRAGMA auto_vacuum = INCREMENTAL`;
    }
    yield* sql`PRAGMA journal_mode = WAL;`;
    // FULL fsyncs the WAL on every commit, on the main thread. Every provider
    // event is its own commit, so a slow or busy disk stalls the event loop
    // and clients drop. In WAL mode NORMAL only fsyncs at checkpoints. It
    // cannot corrupt the database and an app crash loses nothing; an OS crash
    // or power loss can roll back commits since the last checkpoint.
    yield* sql`PRAGMA synchronous = NORMAL;`;
    // Checkpoints are now the only sync, and macOS fsync() does not flush the
    // drive cache. F_FULLFSYNC makes them reach disk; other platforms ignore it.
    // Per-commit fullfsync stays off.
    yield* sql`PRAGMA checkpoint_fullfsync = ON;`;
    // PASSIVE checkpoints never shrink the -wal file, so it otherwise keeps its
    // largest size until the last connection closes.
    yield* sql.unsafe(`PRAGMA journal_size_limit = ${WAL_SIZE_LIMIT_BYTES};`);
    yield* sql.unsafe(`PRAGMA cache_size = -${PAGE_CACHE_KIB};`);
    yield* runMigrations();
    // Without sqlite_stat1 the planner guesses at index selectivity. 0x10012
    // analyzes tables whose indexes lack stats or whose row count changed 10x,
    // under a temporary analysis_limit. Otherwise it only checks table sizes.
    yield* sql`PRAGMA optimize = 0x10012;`;
    // An update inside a transaction keeps the old pages of its row until the statement ends, for
    // every table with triggers. Past 64 KB SQLite writes them to a file in the system's temp
    // folder, on the main thread: once per save of a long step, on a disk agents may keep busy.
    // This keeps them in memory, which has no limit of its own. So migrations above, which can
    // sort all of the history, still use files, and so do the reader workers.
    yield* sql`PRAGMA temp_store = MEMORY;`;
  }),
);

export const layerFromPath = Effect.fn("makeSqlitePersistenceLive")(function* (dbPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.makeDirectory(path.dirname(dbPath), { recursive: true });

  return Layer.provideMerge(
    layerSetup,
    NodeSqliteClient.layer({
      filename: dbPath,
      readerWorker: true,
      // Checkpoints sync the database, with F_FULLFSYNC on macOS. Run them off
      // the event loop so a slow flush cannot stall clients.
      checkpointWorker: true,
      spanAttributes: {
        "db.name": path.basename(dbPath),
        "service.name": "t3code-server",
      },
    }),
  );
}, Layer.unwrap);

/** What Node's types leave out: a database's whole content as one piece of memory. */
interface CopyableDatabase {
  readonly serialize?: () => Uint8Array;
  readonly deserialize?: (content: Uint8Array) => void;
}

let migrated: Uint8Array | undefined;

/**
 * A database in memory, for tests. The first one of a process runs every migration, and those
 * after it start with a copy of what that left, which takes a tenth of the time.
 */
export const layerMemory = Layer.suspend(() => {
  let database: CopyableDatabase | undefined;
  const keepMigrated = Effect.sync(() => {
    migrated ??= database?.serialize?.();
  });
  return Layer.effectDiscard(keepMigrated).pipe(
    Layer.provideMerge(layerSetup),
    Layer.provideMerge(
      NodeSqliteClient.layer({
        filename: ":memory:",
        onOpen: (opened) => {
          database = opened as CopyableDatabase;
          if (migrated !== undefined) database.deserialize?.(migrated);
        },
      }),
    ),
  );
});

export const layerConfig = Layer.unwrap(
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    yield* initializeV2Database(dbPath);
    return layerFromPath(dbPath);
  }),
);
