// @effect-diagnostics nodeBuiltinImport:off -- Tests mock statfs to exercise the disk-space gate.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type * as NodeFSP from "node:fs/promises";
import * as Sqlite from "./persistence/Sqlite.ts";
import {
  databaseStoragePreview,
  reclaimDatabaseSpace,
  reclaimIdleDatabasePages,
} from "./storageDatabase.ts";

const disk = vi.hoisted(() => {
  const ample = { bsize: 4096, bavail: 2 ** 21 };
  return { preview: vi.fn(async () => ample), worker: vi.fn(() => ample) };
});

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof NodeFSP>();
  return { ...fs, statfs: disk.preview };
});

// Leaves the folder SQLite had for temporary files during VACUUM beside the database.
const noteVacuumFolder = `{
  const { DatabaseSync } = require("node:sqlite");
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql === "VACUUM") {
      const row = this.prepare("PRAGMA temp_store_directory").get();
      const { filename } = require("node:worker_threads").workerData;
      require("node:fs").writeFileSync(filename + ".vacuum-folder", row?.temp_store_directory ?? "");
    }
    return exec.call(this, sql);
  };
}`;

// Vitest's fs mock cannot reach the VACUUM worker. Install its independent disk
// reading in the worker itself, leaving SQLite and both capacity checks intact.
vi.mock("node:worker_threads", async (original) => {
  const threads = await original<typeof import("node:worker_threads")>();
  class Worker extends threads.Worker {
    constructor(...[source, options]: ConstructorParameters<typeof threads.Worker>) {
      if (options?.eval && typeof source === "string") {
        source = `require("node:fs").statfsSync = () => (${JSON.stringify(disk.worker())});
          ${noteVacuumFolder}\n${source}`;
      }
      super(source, options);
    }
  }
  return { ...threads, Worker };
});

it.live("creates chat files ready to give back free pages without a full vacuum", () =>
  Effect.gen(function* () {
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const mode = yield* databaseStoragePreview.pipe(
      Effect.provide(Sqlite.layerFromPath(`${directory}/chat.sqlite`)),
    );
    expect(mode.report.mode).toBe("incremental");
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.live("upgrades an older chat file only on manual reclaim, and only between runs", () =>
  Effect.gen(function* () {
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const filename = `${directory}/chat.sqlite`;
    yield* SqlClient.SqlClient.use((sql) => sql`CREATE TABLE legacy (body TEXT)`).pipe(
      Effect.provide(NodeSqliteClient.layer({ filename })),
    );
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      expect((yield* databaseStoragePreview).report.mode).toBe("vacuum");
      expect(yield* reclaimIdleDatabasePages).toBe(false);
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('r', 't', 0, 'codex', 'running', '2026-01-01T00:00:00Z', '{}')`;
      const busy = yield* Effect.result(reclaimDatabaseSpace);
      expect(busy._tag).toBe("Failure");
      expect((yield* databaseStoragePreview).report.mode).toBe("vacuum");
      // A note that has waited in the queue for weeks is no reason to refuse.
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'queued'`;
      expect((yield* reclaimDatabaseSpace).mode).toBe("incremental");
      expect(yield* sql`SELECT status FROM orchestration_v2_projection_runs`).toEqual([
        { status: "queued" },
      ]);
      expect(yield* sql`PRAGMA integrity_check`).toEqual([{ integrity_check: "ok" }]);
    }).pipe(Effect.provide(Sqlite.layerFromPath(filename)));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.live("returns pages in bounded steps, stopping for a live chat or a full disk", () =>
  Effect.gen(function* () {
    const directory = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const filename = `${directory}/chat.sqlite`;
    const storage = Sqlite.layerFromPath(filename);
    const pages = SqlClient.SqlClient.use((sql) =>
      sql<{ freelist_count: number }>`PRAGMA freelist_count`.pipe(
        Effect.map(([row]) => row!.freelist_count),
      ),
    );
    const before = yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE history (body BLOB)`;
      yield* sql`INSERT INTO history VALUES (zeroblob(10485760)), ('keep')`;
      yield* sql`DELETE FROM history WHERE rowid = 1`;
      yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
      const before = yield* pages;
      disk.preview.mockResolvedValueOnce({ bavail: 0, bsize: 4096 });
      expect(yield* reclaimIdleDatabasePages).toBe(false);
      expect(yield* pages).toBe(before);
      expect(yield* reclaimIdleDatabasePages).toBe(true);
      const after = yield* pages;
      expect(before - after).toBeGreaterThan(0);
      expect(before - after).toBeLessThanOrEqual(32);
      yield* sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('r', 't', 0, 'codex', 'running', '2026-01-01T00:00:00Z', '{}')`;
      const running = yield* pages;
      expect(yield* reclaimIdleDatabasePages).toBe(false);
      expect(yield* pages).toBe(running);
      return (yield* databaseStoragePreview).report.databaseBytes;
    }).pipe(Effect.provide(storage));
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      expect(yield* reclaimIdleDatabasePages).toBe(false);
      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'waiting'`;
      expect(yield* reclaimIdleDatabasePages).toBe(true);
      yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
      expect((yield* databaseStoragePreview).report.databaseBytes).toBeLessThan(before);
      expect(yield* sql`SELECT rowid, body FROM history`).toEqual([{ rowid: 2, body: "keep" }]);
      expect(yield* sql`PRAGMA integrity_check`).toEqual([{ integrity_check: "ok" }]);
    }).pipe(Effect.provide(storage));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.live.each([false, true])(
  "reclaims free pages without changing history (incremental: %s)",
  (incremental) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "storage-db-" });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        if (incremental) yield* sql`PRAGMA auto_vacuum = INCREMENTAL`;
        yield* sql`PRAGMA journal_mode = WAL`;
        yield* sql`CREATE TABLE history (id INTEGER PRIMARY KEY, body TEXT)`;
        yield* sql`INSERT INTO history (body) VALUES ('keep this conversation')`;
        yield* sql`INSERT INTO history (body) VALUES (zeroblob(2097152))`;
        yield* sql`DELETE FROM history WHERE id = 2`;
        yield* sql`PRAGMA wal_checkpoint(TRUNCATE)`;
        const before = yield* databaseStoragePreview;
        expect(before.report.freelistBytes).toBeGreaterThan(1024 ** 2);
        expect(before.report.mode).toBe(incremental ? "incremental" : "vacuum");
        const after = yield* reclaimDatabaseSpace;
        expect(after.databaseBytes).toBeLessThan(before.report.databaseBytes);
        expect(after.reclaimedBytes).toBeGreaterThan(0);
        expect(yield* sql`SELECT body FROM history`).toEqual([{ body: "keep this conversation" }]);
        expect((yield* sql<{ auto_vacuum: number }>`PRAGMA auto_vacuum`)[0]?.auto_vacuum).toBe(
          incremental ? 2 : 0,
        );
        expect(yield* sql`PRAGMA integrity_check`).toEqual([{ integrity_check: "ok" }]);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: `${directory}/test.sqlite` })));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.live("copies the database on the disk whose free space was checked", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "storage-db-owner's-" });
    const filename = `${directory}/test.sqlite`;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE history (body TEXT)`;
      yield* reclaimDatabaseSpace;
      expect(yield* fs.readFileString(`${filename}.vacuum-folder`)).toBe(directory);
      // Everything else in the server keeps the system's folder.
      expect(yield* sql`PRAGMA temp_store_directory`).toEqual([]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename })));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.live("refuses VACUUM with insufficient disk space before changing the database", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "storage-db-full-" });
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE history (body TEXT)`;
      yield* sql`INSERT INTO history VALUES ('preserved')`;
      disk.preview.mockResolvedValueOnce({ bavail: 0, bsize: 4096 });
      const result = yield* reclaimDatabaseSpace.pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure")
        expect(result.failure.message).toContain("Not enough free disk space");
      expect(yield* sql`SELECT * FROM history`).toEqual([{ body: "preserved" }]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: `${directory}/test.sqlite` })));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.live("refuses VACUUM if space runs out after the preview", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "storage-db-worker-full-" });
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE history (id INTEGER)`;
      yield* sql`INSERT INTO history VALUES (1)`;
      expect((yield* databaseStoragePreview).report.canReclaim).toBe(true);
      disk.worker.mockReturnValueOnce({ bavail: 0, bsize: 4096 });
      const failure = yield* reclaimDatabaseSpace.pipe(Effect.flip);
      expect(failure.message).toContain("Not enough free disk space to reclaim safely");
      expect(yield* sql`SELECT * FROM history`).toEqual([{ id: 1 }]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: `${directory}/test.sqlite` })));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.live("budgets temporary copies using logical pages when growth is still in the WAL", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "storage-db-wal-" });
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* sql`PRAGMA wal_autocheckpoint = 0`;
      yield* sql`CREATE TABLE history (body TEXT)`;
      yield* sql`INSERT INTO history VALUES (zeroblob(2097152))`;
      const preview = yield* databaseStoragePreview;
      const pages = yield* sql<{ page_count: number }>`PRAGMA page_count`;
      const sizes = yield* sql<{ page_size: number }>`PRAGMA page_size`;
      const logicalBytes = pages[0]!.page_count * sizes[0]!.page_size;
      expect(logicalBytes).toBeGreaterThan(preview.report.databaseBytes);
      expect(preview.report.requiredFreeBytes).toBeGreaterThanOrEqual(
        2 * logicalBytes + 256 * 1024 ** 2,
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: `${directory}/test.sqlite` })));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.live("pauses competing writers during reclamation and resumes them without losing writes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "storage-db-writers-" });
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* sql`CREATE TABLE history (body TEXT)`;
      yield* sql`INSERT INTO history VALUES ('before')`;
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const attempting = yield* Deferred.make<void>();
      const written = yield* Deferred.make<void>();
      const paused = new Proxy(sql, {
        get(target, property, receiver) {
          if (property === "reserve")
            return target.reserve.pipe(
              Effect.tap(() => Deferred.succeed(held, undefined)),
              Effect.tap(() => Deferred.await(release)),
            );
          return Reflect.get(target, property, receiver);
        },
      });
      const maintenance = yield* reclaimDatabaseSpace.pipe(
        Effect.provideService(SqlClient.SqlClient, paused),
        Effect.forkChild,
      );
      yield* Deferred.await(held);
      const writer = yield* Deferred.succeed(attempting, undefined).pipe(
        Effect.andThen(sql`INSERT INTO history VALUES ('during')`),
        Effect.andThen(Deferred.succeed(written, undefined)),
        Effect.forkChild,
      );
      yield* Deferred.await(attempting);
      expect(yield* Deferred.isDone(written)).toBe(false);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(maintenance);
      yield* Fiber.join(writer);
      expect(yield* sql`SELECT body FROM history ORDER BY rowid`).toEqual([
        { body: "before" },
        { body: "during" },
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: `${directory}/test.sqlite` })));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
