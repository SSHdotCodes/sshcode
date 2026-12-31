// @effect-diagnostics nodeBuiltinImport:off -- VACUUM runs off the server event loop.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeWorkerThreads from "node:worker_threads";
import { StorageMaintenanceError, type StorageDatabaseReport } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Schema from "effect/Schema";

const isStorageMaintenanceError = Schema.is(StorageMaintenanceError);
const notReclaimed = (cause: unknown) =>
  `Space was not reclaimed: ${cause instanceof Error ? cause.message : String(cause)}`;
const margin = (bytes: number) => Math.max(256 * 1024 ** 2, Math.ceil(bytes * 0.1));

export const databaseStoragePreview = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const databases = yield* sql<{ name: string; file: string }>`PRAGMA database_list`;
  const filename = databases.find((row) => row.name === "main")?.file;
  if (!filename)
    return yield* new StorageMaintenanceError({
      message: "This computer keeps its chats in memory only, so there is no file to make smaller.",
    });
  const pages = yield* sql<{ freelist_count: number }>`PRAGMA freelist_count`;
  const sizes = yield* sql<{ page_size: number }>`PRAGMA page_size`;
  const counts = yield* sql<{ page_count: number }>`PRAGMA page_count`;
  const modes = yield* sql<{ auto_vacuum: number }>`PRAGMA auto_vacuum`;
  return yield* Effect.tryPromise(async () => {
    const [database, disk, walBytes] = await Promise.all([
      NodeFSP.stat(filename),
      NodeFSP.statfs(NodePath.dirname(filename)),
      NodeFSP.stat(`${filename}-wal`).then(
        (stat) => stat.size,
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return 0;
          throw error;
        },
      ),
    ]);
    const freelistBytes = (pages[0]?.freelist_count ?? 0) * (sizes[0]?.page_size ?? 0);
    // The WAL may contain most of a newly-grown database; the main file alone
    // understates the temporary database and journal space VACUUM can need.
    const logicalBytes = (counts[0]?.page_count ?? 0) * (sizes[0]?.page_size ?? 0);
    const workingBytes = Math.max(database.size, logicalBytes);
    const mode = modes[0]?.auto_vacuum === 2 ? ("incremental" as const) : ("vacuum" as const);
    const requiredFreeBytes =
      mode === "vacuum" ? 2 * workingBytes + margin(workingBytes) : margin(0);
    const freeDiskBytes = disk.bavail * disk.bsize;
    return {
      filename,
      report: {
        databaseBytes: database.size,
        freelistBytes,
        walBytes,
        estimatedGainBytes: Math.max(0, database.size + walBytes - logicalBytes + freelistBytes),
        freeDiskBytes,
        requiredFreeBytes,
        mode,
        canReclaim: freeDiskBytes >= requiredFreeBytes,
      } satisfies StorageDatabaseReport,
    };
  });
});

// Queued and waiting runs write nothing, and some stay so for weeks. The first
// condition repeats the index's own, so SQLite finds the open runs through it.
const activeRun = `SELECT 1 FROM orchestration_v2_projection_runs
  WHERE status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
    AND status NOT IN ('queued', 'waiting') LIMIT 1`;

// Leave some pages for the next writes. Do not add to a WAL pinned by a long reader.
const KEEP_FREE_BYTES = 8 * 1024 ** 2;
const MAX_WAL_BYTES = 64 * 1024 ** 2;

/** One small transaction. The regular checkpoint worker returns the space to the disk. */
export const reclaimIdleDatabasePages = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const clock = yield* Clock.Clock;
  const { report } = yield* databaseStoragePreview;
  if (
    report.mode !== "incremental" ||
    report.freelistBytes <= KEEP_FREE_BYTES ||
    !report.canReclaim ||
    report.walBytes > MAX_WAL_BYTES
  )
    return false;

  // BEGIN IMMEDIATE keeps a run from starting between the idle check and the
  // last page move, even when a second process writes to the same database.
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      if ((yield* sql.unsafe(activeRun)).length > 0) return false;
      const [row] = yield* sql<{ remaining: number }>`
        SELECT freelist_count - ${KEEP_FREE_BYTES} / page_size AS remaining
        FROM pragma_freelist_count, pragma_page_size
      `;
      const count = Math.min(32, row?.remaining ?? 0);
      const start = clock.monotonicTimeNanosUnsafe();
      for (let i = 0; i < count; i++) {
        // This pragma yields once per page. StatementSync.run stops at the first yield.
        yield* sql`PRAGMA incremental_vacuum(1)`;
        if (clock.monotonicTimeNanosUnsafe() - start >= 3_000_000n) break;
      }
      return count > 0;
    }),
  );
});

const workerSource = `
const { parentPort, workerData } = require('node:worker_threads');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const db = new DatabaseSync(workerData.filename);
try {
  db.exec('PRAGMA busy_timeout = 5000');
  const chats = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='orchestration_v2_projection_runs'").get();
  if (chats && db.prepare(${JSON.stringify(activeRun)}).get())
    throw new Error('Wait for the chats on this computer to finish, then try again.');
  const before = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
  if (before.busy) throw new Error('The database is in use right now. Try again in a moment.');
  const mode = db.prepare('PRAGMA auto_vacuum').get().auto_vacuum;
  const bytes = fs.statSync(workerData.filename).size;
  const logicalBytes = db.prepare('PRAGMA page_count').get().page_count * db.prepare('PRAGMA page_size').get().page_size;
  const workingBytes = Math.max(bytes, logicalBytes);
  const disk = fs.statfsSync(path.dirname(workerData.filename));
  const required = mode === 2 ? 256 * 1024 ** 2 : 2 * workingBytes + Math.max(256 * 1024 ** 2, Math.ceil(workingBytes * 0.1));
  if (disk.bavail * disk.bsize < required) throw new Error('Not enough free disk space to reclaim safely. Free up the amount shown as required, then try again.');
  // VACUUM writes a full copy as a temporary file. Keep it on the disk checked above: the system's
  // temp folder can be a smaller disk, or memory. SQLite has one such folder for the whole process.
  const folder = path.dirname(workerData.filename).replaceAll("'", "''");
  // Reuse the one rebuild the user requested. Never rebuild at startup.
  if (chats && mode === 0) db.exec('PRAGMA auto_vacuum = INCREMENTAL');
  db.exec("PRAGMA temp_store_directory = '" + folder + "'");
  // VACUUM owns SQLite's write lock for its transaction. Other processes wait or get SQLITE_BUSY.
  try { db.exec(mode === 2 ? 'PRAGMA incremental_vacuum' : 'VACUUM'); }
  finally { db.exec("PRAGMA temp_store_directory = ''"); }
  const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
  parentPort.postMessage({ busy: checkpoint.busy });
} finally { db.close(); }
`;

/** Reserve the writer without opening a transaction: VACUUM cannot run inside one. */
export const reclaimDatabaseSpace = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Read the preview before reservation, then recheck disk space inside the worker.
  const before = yield* databaseStoragePreview;
  if (!before.report.canReclaim)
    return yield* new StorageMaintenanceError({
      message: "Not enough free disk space. Free up the amount shown as required, then try again.",
    });
  const checkpointBusy = yield* Effect.scoped(
    Effect.gen(function* () {
      yield* sql.reserve;
      // Hold reservation through interruption too, until SQLite has closed the worker connection.
      return yield* Effect.tryPromise(
        () =>
          new Promise<boolean>((resolve, reject) => {
            const worker = new NodeWorkerThreads.Worker(workerSource, {
              eval: true,
              workerData: { filename: before.filename },
            });
            let busy = false;
            worker.once("message", (message: { busy: number }) => {
              busy = message.busy !== 0;
            });
            worker.once("error", reject);
            worker.once("exit", (code) =>
              code === 0
                ? resolve(busy)
                : reject(new Error(`Database maintenance exited with code ${code}.`)),
            );
          }),
      ).pipe(
        // Keep the worker's refusal reason when the disk fills after the preview.
        Effect.mapError(
          (error) =>
            new StorageMaintenanceError({
              message: notReclaimed(error.cause),
            }),
        ),
        Effect.uninterruptible,
      );
    }),
  );
  const after = yield* databaseStoragePreview;
  return {
    ...after.report,
    checkpointBusy,
    reclaimedBytes: Math.max(
      0,
      before.report.databaseBytes +
        before.report.walBytes -
        after.report.databaseBytes -
        after.report.walBytes,
    ),
  } satisfies StorageDatabaseReport;
}).pipe(
  Effect.mapError((cause) =>
    isStorageMaintenanceError(cause)
      ? cause
      : new StorageMaintenanceError({
          message: notReclaimed(cause),
        }),
  ),
);
