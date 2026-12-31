import * as NodeSqlite from "node:sqlite";
import type * as NodeWorkerThreads from "node:worker_threads";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { assert, vi } from "vite-plus/test";

import { readSqliteFile, releaseSqliteFiles } from "./sqliteFileReader.ts";

// A stand-in for a slow disk: opening a file waits while STUCK is 1, and OPENS counts them.
const STUCK = 0;
const OPENS = 1;
const disk = vi.hoisted(() => new Int32Array(new SharedArrayBuffer(8)));
const SLOW_DISK_SOURCE = `{
  const { disk } = require("node:worker_threads").workerData;
  const sqlite = require("node:sqlite");
  sqlite.DatabaseSync = class extends sqlite.DatabaseSync {
    constructor(...args) {
      Atomics.add(disk, ${OPENS}, 1);
      Atomics.notify(disk, ${OPENS});
      Atomics.wait(disk, ${STUCK}, 1);
      super(...args);
    }
  };
}
`;

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeWorkerThreads>();
  class SlowDiskWorker extends actual.Worker {
    constructor(source: string, options: NodeWorkerThreads.WorkerOptions) {
      super(SLOW_DISK_SOURCE + source, {
        ...options,
        workerData: { ...options.workerData, disk },
      });
    }
  }
  return { ...actual, Worker: SlowDiskWorker };
});

const opens = () => Atomics.load(disk, OPENS);
const words = (filename: string) =>
  Effect.map(readSqliteFile<{ word: string }>(filename, "SELECT word FROM log"), (rows) =>
    rows.map((row) => row.word),
  );

/** Another program that writes its log in WAL mode and keeps it open, as agent programs do. */
const writeLog = (filename: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const db = new NodeSqlite.DatabaseSync(filename);
      db.exec("PRAGMA journal_mode = WAL; CREATE TABLE log(word TEXT NOT NULL)");
      return db;
    }),
    (db) => Effect.sync(() => db.close()),
  ).pipe(
    Effect.map((db) => (word: string) => {
      db.prepare("INSERT INTO log VALUES (?)").run(word);
    }),
  );

const temporaryFolder = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-file-" });
  yield* Effect.addFinalizer(() => releaseSqliteFiles);
  return (name: string) => path.join(directory, name);
});

it.live("keeps the main thread free while the disk is stuck", () =>
  Effect.gen(function* () {
    const file = yield* temporaryFolder;
    const write = yield* writeLog(file("log.db"));
    write("first");
    const before = opens();
    Atomics.store(disk, STUCK, 1);

    const reading = yield* Effect.forkChild(words(file("log.db")));
    // Only a main thread that still runs gets here and can free the disk again.
    yield* Effect.promise(async () => Atomics.waitAsync(disk, OPENS, before).value);
    assert.isUndefined(reading.pollUnsafe());
    Atomics.store(disk, STUCK, 0);
    Atomics.notify(disk, STUCK);

    assert.deepEqual(yield* Fiber.join(reading), ["first"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("opens a file once, sees what is added to it, and notices another file in its place", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = yield* temporaryFolder;
    const write = yield* writeLog(file("log.db"));
    write("first");
    const before = opens();

    assert.deepEqual(yield* words(file("log.db")), ["first"]);
    write("second");
    assert.deepEqual(yield* words(file("log.db")), ["first", "second"]);
    assert.equal(opens(), before + 1);

    const other = new NodeSqlite.DatabaseSync(file("other.db"));
    other.exec("CREATE TABLE log(word TEXT NOT NULL); INSERT INTO log VALUES ('other')");
    other.close();
    yield* fs.remove(file("log.db-wal"));
    yield* fs.remove(file("log.db-shm"));
    yield* fs.rename(file("other.db"), file("log.db"));
    assert.deepEqual(yield* words(file("log.db")), ["other"]);
    assert.equal(opens(), before + 2);

    yield* releaseSqliteFiles;
    assert.deepEqual(yield* words(file("log.db")), ["other"]);
    assert.equal(opens(), before + 3);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("fails for a missing file without creating it, and still reads the next one", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = yield* temporaryFolder;
    const write = yield* writeLog(file("log.db"));
    write("first");

    const error = yield* Effect.flip(words(file("missing.db")));
    assert.equal(error._tag, "SqliteFileReadError");
    assert.isTrue(error.notFound);
    assert.isFalse(yield* fs.exists(file("missing.db")));
    assert.deepEqual(yield* words(file("log.db")), ["first"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("refuses a symbolic link when noFollow is set", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = yield* temporaryFolder;
    const write = yield* writeLog(file("real.db"));
    write("secret");
    yield* fs.symlink(file("real.db"), file("link.db"));

    const error = yield* Effect.flip(
      readSqliteFile<{ word: string }>(file("link.db"), "SELECT word FROM log", [], {
        noFollow: true,
      }),
    );
    assert.equal(error._tag, "SqliteFileReadError");
    assert.isUndefined(error.notFound);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
