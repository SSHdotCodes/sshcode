// @effect-diagnostics nodeBuiltinImport:off - One test runs a script of its own.
import * as NodeChildProcess from "node:child_process";
import * as NodeSqlite from "node:sqlite";
import type * as NodeWorkerThreads from "node:worker_threads";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scheduler from "effect/Scheduler";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { assert, vi } from "vite-plus/test";

import * as SqliteClient from "./nodeSqliteClient.ts";

const startedWorkers = vi.hoisted((): Array<NodeWorkerThreads.Worker> => []);
// When on, workers run a script that never announces, like a worker stuck opening the file.
const silentWorkers = vi.hoisted(() => ({ on: false, readyOnTerminate: false }));
// When set, workers throw this at startup, like a checkpoint worker on SQLite before 3.51.
const failingWorkers = vi.hoisted(() => ({ message: undefined as string | undefined }));
// The next `remaining` workers report the database unavailable and stay alive, like a
// reader whose read-only open failed.
const unavailableWorkers = vi.hoisted(() => ({ remaining: 0 }));
// The first `failures` checkpoints of the next workers fail as they do on a full disk.
const fullDisk = vi.hoisted(() => ({ failures: 0 }));
const fullDiskSource = (failures: number) => `
const { StatementSync } = require("node:sqlite");
const { get } = StatementSync.prototype;
let failures = ${failures};
StatementSync.prototype.get = function () {
  if (this.sourceSQL === "PRAGMA wal_checkpoint(PASSIVE)" && failures-- > 0)
    throw Object.assign(new Error("database or disk is full"), { errcode: 13 });
  return get.call(this);
};
`;
// When set, the next workers count here how often they flushed the database file themselves.
const flushes = vi.hoisted(() => ({ counter: undefined as Int32Array | undefined }));
const COUNT_FLUSHES_SOURCE = `{
  const fs = require("node:fs");
  const { fsyncSync } = fs;
  const { flushes } = require("node:worker_threads").workerData;
  fs.fsyncSync = (file) => {
    fsyncSync(file);
    Atomics.add(flushes, 0, 1);
  };
}
`;
const UNAVAILABLE_READER_SOURCE = `
const { parentPort } = require("node:worker_threads");
parentPort.postMessage({ type: "unavailable", message: "simulated open failure" });
parentPort.on("message", ({ id }) => {
  parentPort.postMessage({ id, error: { operation: "open", message: "database reader is unavailable" } });
});
`;

// Every database file this thread opened itself.
const openedHere = vi.hoisted((): Array<string> => []);
vi.mock("node:sqlite", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeSqlite>();
  class RecordedDatabase extends actual.DatabaseSync {
    constructor(...args: ConstructorParameters<typeof actual.DatabaseSync>) {
      super(...args);
      openedHere.push(String(args[0]));
    }
  }
  return { ...actual, DatabaseSync: RecordedDatabase };
});

vi.mock("node:worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeWorkerThreads>();
  class RecordedWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      super(
        ...((silentWorkers.on
          ? ["setInterval(() => {}, 1 << 30);", { eval: true }]
          : failingWorkers.message !== undefined
            ? [`throw new Error(${JSON.stringify(failingWorkers.message)});`, { eval: true }]
            : unavailableWorkers.remaining > 0 && unavailableWorkers.remaining-- > 0
              ? [UNAVAILABLE_READER_SOURCE, { eval: true }]
              : fullDisk.failures > 0
                ? [fullDiskSource(fullDisk.failures) + String(args[0]), args[1]]
                : flushes.counter !== undefined
                  ? [
                      COUNT_FLUSHES_SOURCE + String(args[0]),
                      {
                        ...args[1],
                        workerData: { ...args[1]?.workerData, flushes: flushes.counter },
                      },
                    ]
                  : args) as ConstructorParameters<typeof actual.Worker>),
      );
      startedWorkers.push(this);
    }
    override terminate() {
      // A "ready" already queued when termination starts reaches the parent before "exit".
      if (silentWorkers.readyOnTerminate) this.emit("message", { type: "ready" });
      return super.terminate();
    }
  }
  return { ...actual, Worker: RecordedWorker };
});

const withReaderClient = <A, E>(
  use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-reader-" });
    const filename = path.join(directory, "state.sqlite");
    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
      yield* sql`INSERT INTO entries VALUES ('first')`;
      return yield* use(sql);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, readerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const countEntries = (sql: SqlClient.SqlClient) =>
  Effect.map(
    sql<{ count: number }>`SELECT COUNT(*) AS count FROM entries`,
    (rows) => rows[0]?.count,
  );

const layer = it.layer(SqliteClient.layer({ filename: ":memory:" }));

it.effect("rolls back a failed COMMIT before another writer can use the connection", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE commit_probe (name TEXT)`;
    const run = NodeSqlite.StatementSync.prototype.run;
    let failCommit = true;
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        vi.spyOn(NodeSqlite.StatementSync.prototype, "run").mockImplementation(function (
          this: NodeSqlite.StatementSync,
          ...params
        ) {
          if (this.sourceSQL === "COMMIT" && failCommit) {
            failCommit = false;
            throw Object.assign(new Error("database or disk is full"), {
              code: "ERR_SQLITE_ERROR",
              errcode: 13,
            });
          }
          return run.apply(this, params);
        }),
      ),
      (spy) => Effect.sync(() => spy.mockRestore()),
    );
    const failed = yield* sql
      .withTransaction(sql`INSERT INTO commit_probe VALUES ('lost')`)
      .pipe(Effect.exit);
    assert.isTrue(Exit.isFailure(failed));
    assert.equal((yield* sql`SELECT * FROM commit_probe`).length, 0);
    yield* sql.withTransaction(sql`INSERT INTO commit_probe VALUES ('saved')`);
    assert.deepEqual([...(yield* sql`SELECT * FROM commit_probe`)], [{ name: "saved" }]);
  }).pipe(Effect.scoped, Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("ends a transaction whose fiber died before its COMMIT or ROLLBACK", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE leftover_probe (name TEXT)`;
    const run = NodeSqlite.StatementSync.prototype.run;
    let failEnd = true;
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        vi.spyOn(NodeSqlite.StatementSync.prototype, "run").mockImplementation(function (
          this: NodeSqlite.StatementSync,
          ...params
        ) {
          if (failEnd && (this.sourceSQL === "COMMIT" || this.sourceSQL === "ROLLBACK")) {
            if (this.sourceSQL === "ROLLBACK") failEnd = false;
            throw new RangeError("Maximum call stack size exceeded");
          }
          return run.apply(this, params);
        }),
      ),
      (spy) => Effect.sync(() => spy.mockRestore()),
    );
    const failed = yield* sql
      .withTransaction(sql`INSERT INTO leftover_probe VALUES ('lost')`)
      .pipe(Effect.exit);
    assert.isTrue(Exit.isFailure(failed));
    assert.isFalse(failEnd);
    yield* sql`INSERT INTO leftover_probe VALUES ('single')`;
    yield* sql.withTransaction(sql`INSERT INTO leftover_probe VALUES ('saved')`);
    assert.deepEqual(
      [...(yield* sql`SELECT * FROM leftover_probe`)],
      [{ name: "single" }, { name: "saved" }],
    );
  }).pipe(Effect.scoped, Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

it.effect.each([false, true])(
  "preserves SQLITE_FULL after an automatic rollback (nested: %s)",
  (nested) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE full_probe (data BLOB)`;
      const pages = yield* sql<{ page_count: number }>`PRAGMA page_count`;
      yield* sql.unsafe(`PRAGMA max_page_count = ${pages[0]!.page_count}`);
      const insert = sql`INSERT INTO full_probe VALUES (zeroblob(1000000))`;
      const error = yield* sql
        .withTransaction(nested ? sql.withTransaction(insert) : insert)
        .pipe(Effect.flip);
      assert.equal(error._tag, "SqlError");
      assert.equal(error.reason._tag, "UnknownError");
      assert.equal(Reflect.get(error.reason.cause as object, "errcode"), 13);
      yield* sql`PRAGMA max_page_count = 1000000`;
      yield* sql.withTransaction(insert);
      assert.equal((yield* sql`SELECT * FROM full_probe`).length, 1);
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

it.effect.each(["nested", "ordinary", "values", "direct"] as const)(
  "a lost transaction cannot save a later %s write or report a successful commit",
  (path) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE saved (id INTEGER PRIMARY KEY)`;
      const write = (id: number) => {
        if (path === "direct")
          return SqliteClient.direct(
            sql,
            (db) => db.run("INSERT OR ROLLBACK INTO saved VALUES (?)", id),
            asSqlError,
          ).pipe(Effect.asVoid);
        const statement = sql`INSERT OR ROLLBACK INTO saved VALUES (${id})`;
        if (path === "nested") return sql.withTransaction(statement).pipe(Effect.asVoid);
        return path === "values"
          ? statement.values.pipe(Effect.asVoid)
          : statement.pipe(Effect.asVoid);
      };
      const exit = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO saved VALUES (1)`;
            // Like SQLITE_FULL, OR ROLLBACK ends even the outer transaction.
            const error = yield* Effect.flip(write(1));
            assert.equal(yield* Effect.flip(write(2)), error);
          }),
        )
        .pipe(Effect.exit);
      const ids = sql<{ id: number }>`SELECT id FROM saved`.pipe(
        Effect.map((rows) => rows.map((row) => row.id)),
      );
      assert.deepEqual(yield* ids, []);
      assert.isTrue(Exit.hasFails(exit));
      // Catching a normal constraint violation leaves this transaction open.
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`INSERT INTO saved VALUES (3)`;
          yield* sql`INSERT INTO saved VALUES (3)`.pipe(Effect.flip);
          yield* write(4);
        }),
      );
      assert.deepEqual(yield* ids, [3, 4]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

layer("NodeSqliteClient", (it) => {
  it.effect("retries preparing a query after the missing schema becomes available", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const select = sql<{ name: string }>`SELECT name FROM created_after_prepare_failure`;
      const error = yield* select.pipe(Effect.flip);
      assert.equal(error._tag, "SqlError");
      assert.equal(error.reason.operation, "prepare");

      yield* sql`CREATE TABLE created_after_prepare_failure(name TEXT NOT NULL)`;
      yield* sql`INSERT INTO created_after_prepare_failure VALUES ('recovered')`;
      assert.deepEqual(yield* select, [{ name: "recovered" }]);
      assert.deepEqual(yield* select.values, [["recovered"]]);
    }),
  );

  it.effect("runs prepared queries and returns positional values", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* sql`CREATE TABLE entries(id INTEGER PRIMARY KEY, name TEXT NOT NULL)`;
      yield* sql`INSERT INTO entries(name) VALUES (${"alpha"}), (${"beta"})`;

      const rows = yield* sql<{ readonly id: number; readonly name: string }>`
      SELECT id, name FROM entries ORDER BY id
    `;
      assert.equal(rows.length, 2);
      assert.equal(rows[0]?.name, "alpha");
      assert.equal(rows[1]?.name, "beta");

      const values = yield* sql`SELECT id, name FROM entries ORDER BY id`.values;
      assert.equal(values.length, 2);
      assert.equal(values[0]?.[1], "alpha");
      assert.equal(values[1]?.[1], "beta");

      const unpreparedValues = yield* sql`SELECT id, name FROM entries ORDER BY id`
        .valuesUnprepared;
      assert.deepEqual(unpreparedValues, values);
    }),
  );

  it.effect("returns a typed failure when an unprepared statement cannot be prepared", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const error = yield* Effect.flip(sql.unsafe("SELECT FROM").unprepared);

      assert.equal(error._tag, "SqlError");
      assert.equal(error.reason.operation, "prepare");
    }),
  );

  it.effect("classifies constraint failures by their SQLite result code", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE constrained(name TEXT NOT NULL UNIQUE)`;
      yield* sql`INSERT INTO constrained VALUES ('taken')`;

      const duplicate = yield* sql`INSERT INTO constrained VALUES ('taken')`.pipe(Effect.flip);
      assert(duplicate.reason._tag === "UniqueViolation");
      assert.equal(duplicate.reason.constraint, "constrained.name");

      const missing = yield* sql`INSERT INTO constrained VALUES (NULL)`.pipe(Effect.flip);
      assert.equal(missing.reason._tag, "ConstraintError");
    }),
  );
});

const largeText = "x".repeat(64 * 1024 + 1);

it.effect("keeps large text and blob parameters off cached statements", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const statements: Array<NodeSqlite.StatementSync> = [];
    const all = NodeSqlite.StatementSync.prototype.all;
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        vi.spyOn(NodeSqlite.StatementSync.prototype, "all").mockImplementation(function (
          this: NodeSqlite.StatementSync,
          ...params
        ) {
          statements.push(this);
          return all.apply(this, params);
        }),
      ),
      (spy) => Effect.sync(() => spy.mockRestore()),
    );

    const small = "small";
    const queries = [
      (value: string | ArrayBufferView) => sql`SELECT length(${value}) AS size`,
      (value: string | ArrayBufferView) =>
        sql.unsafe("SELECT length($value) AS size", [{ $value: value }]),
      (value: string | ArrayBufferView) =>
        sql.unsafe("SELECT length($value) AS callable", [
          Object.assign(() => {}, { $value: value }),
        ]),
    ];
    const cached = new Set<NodeSqlite.StatementSync>();
    const large = new Set<NodeSqlite.StatementSync>();
    const largeBlobs = [
      new Uint8Array(64 * 1024 + 1),
      new DataView(new ArrayBuffer(64 * 1024 + 1)),
    ];
    for (const value of [small, largeText, ...largeBlobs, small]) {
      const expected = typeof value === "string" ? value.length : value.byteLength;
      for (const query of queries) {
        assert.deepEqual((yield* query(value)).map(Object.values), [[expected]]);
        assert.deepEqual(yield* query(value).values, [[expected]]);
        for (const statement of statements.splice(0)) {
          (value === small ? cached : large).add(statement);
        }
      }
    }

    // Small parameters keep reusing the one cached statement for each query.
    assert.equal(cached.size, queries.length);
    // Each large execution gets a statement that nothing holds on to afterwards.
    assert.equal(large.size, queries.length * 6);
    assert.isTrue(cached.isDisjointFrom(large));
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("reads integers on the values path as the caller asked, cached or not", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const value of ["small", largeText]) {
      const values = sql`SELECT 1 AS id, length(${value}) AS size`.values;
      assert.deepEqual(yield* values.pipe(Effect.provideService(SqlClient.SafeIntegers, true)), [
        [1n, BigInt(value.length)],
      ]);
      assert.deepEqual(yield* values, [[1, value.length]]);
    }
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("leaves a parameter it cannot measure for the statement to handle", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const detached = new DataView(new ArrayBuffer(8));
    structuredClone(detached.buffer, { transfer: [detached.buffer] });
    // What a detached view binds as varies by Node version; match the statement itself.
    const native = new NodeSqlite.DatabaseSync(":memory:");
    const expected = native.prepare("SELECT length(?) AS size").all(detached);
    native.close();
    assert.deepEqual(yield* sql`SELECT length(${detached}) AS size`, expected);

    const throwing = {
      get $value(): string {
        throw new Error("unreadable");
      },
    };
    const error = yield* sql.unsafe("SELECT length($value) AS size", [throwing]).pipe(Effect.flip);
    assert.equal(error.reason.operation, "execute");

    // Only the statement reads a getter, so it runs once as it would natively.
    let reads = 0;
    const counting = {
      get $value(): number {
        return ++reads;
      },
    };
    assert.deepEqual(yield* sql.unsafe("SELECT $value AS value", [counting]), [{ value: 1 }]);
    assert.equal(reads, 1);
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

const makeTempDatabase = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-transaction-" });
  const filename = path.join(directory, "state.sqlite");
  // node:sqlite connections fail a busy statement at once unless given a timeout.
  const other = yield* Effect.acquireRelease(
    Effect.sync(() => new NodeSqlite.DatabaseSync(filename)),
    (database) => Effect.sync(() => database.close()),
  );
  yield* Effect.sync(() => {
    other.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE counters(id INTEGER PRIMARY KEY, value INTEGER NOT NULL);
      INSERT INTO counters VALUES (1, 0);
    `);
  });
  return { filename, other };
});

it.effect("keeps another connection from committing between a transaction's read and write", () =>
  Effect.gen(function* () {
    const { filename, other } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const [row] = yield* sql<{ readonly value: number }>`
            SELECT value FROM counters WHERE id = 1
          `;
          // With a deferred BEGIN this commit lands and the write below fails
          // with SQLITE_BUSY_SNAPSHOT, which no busy timeout can wait out.
          yield* Effect.sync(() =>
            assert.throws(
              () => other.exec("UPDATE counters SET value = value + 1 WHERE id = 1"),
              /database is locked/,
            ),
          );
          yield* sql`UPDATE counters SET value = ${(row?.value ?? 0) + 10} WHERE id = 1`;
        }),
      );
      yield* Effect.sync(() => other.exec("UPDATE counters SET value = value + 1 WHERE id = 1"));
      assert.deepEqual(yield* sql`SELECT value FROM counters WHERE id = 1`.values, [[11]]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename })));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("reports a transaction blocked by another writer as a lock timeout", () =>
  Effect.gen(function* () {
    const { filename, other } = yield* makeTempDatabase;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA busy_timeout = 0`;
      const read = sql.withTransaction(sql`SELECT value FROM counters WHERE id = 1`.values);

      yield* Effect.sync(() => other.exec("BEGIN IMMEDIATE"));
      const error = yield* read.pipe(Effect.flip);
      assert.equal(error.reason._tag, "LockTimeoutError");

      yield* Effect.sync(() => other.exec("COMMIT"));
      assert.deepEqual(yield* read, [[0]]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename })));
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("returns a typed failure when the database cannot be opened", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      Layer.build(SqliteClient.layer({ filename: "\0" })).pipe(Effect.scoped),
    );

    assert.equal(error._tag, "SqlError");
    assert.equal(error.reason.operation, "open");
  }),
);

it.effect(
  "recovers a prepared query immediately after an exclusive database lock is released",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-prepare-" });
      const filename = path.join(directory, "state.sqlite");
      const blocker = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(filename)),
        (database) => Effect.sync(() => database.close()),
      );
      yield* Effect.sync(() => {
        blocker.exec("CREATE TABLE entries(value TEXT); INSERT INTO entries VALUES ('retained')");
      });
      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* Effect.sync(() => blocker.exec("BEGIN EXCLUSIVE"));
        const select = sql`SELECT value FROM entries`;
        const error = yield* select.values.pipe(Effect.flip);
        assert.equal(error._tag, "SqlError");
        assert.equal(error.reason.operation, "prepare");
        yield* Effect.sync(() => blocker.exec("ROLLBACK"));
        assert.deepEqual(yield* select.values, [["retained"]]);
        assert.deepEqual(yield* select, [{ value: "retained" }]);
      }).pipe(Effect.provide(SqliteClient.layer({ filename })));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("lets the writer commit while a read-only transaction is open", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const snapshotTaken = yield* Deferred.make<void>();
      const writer = yield* Effect.forkChild(
        Deferred.await(snapshotTaken).pipe(
          Effect.andThen(sql`INSERT INTO entries VALUES ('second')`),
        ),
      );
      const counts = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const before = yield* countEntries(sql);
            yield* Deferred.succeed(snapshotTaken, undefined);
            // Holding the writer lock here would deadlock this join.
            yield* Fiber.join(writer);
            const after = yield* countEntries(sql);
            return { before, after };
          }),
        )
        .pipe(SqliteClient.readOnly);

      // The reader keeps the snapshot it began with, and later reads see the commit.
      assert.deepEqual(counts, { before: 1, after: 1 });
      assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 2);
    }),
  ),
);

it.effect("gives a waiting read the reader before a loop of reads takes it back", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const inside = yield* Deferred.make<void>();
      let loopReads = 0;
      const loop = yield* Effect.forkChild(
        Effect.gen(function* () {
          for (let i = 0; i < 100; i++) {
            yield* sql
              .withTransaction(
                countEntries(sql).pipe(
                  Effect.andThen(i === 1 ? Deferred.succeed(inside, undefined) : Effect.void),
                ),
              )
              .pipe(SqliteClient.readOnly);
            loopReads++;
          }
        }),
      );
      // The loop holds the reader, so this read queues for it.
      yield* Deferred.await(inside);
      yield* sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly);
      const readsAhead = loopReads;
      yield* Fiber.interrupt(loop);
      // A loop's next read used to take the reader before the queued read woke,
      // so the queued read waited for the whole loop.
      assert.isAtMost(readsAhead, 3);
    }),
  ),
);

it.effect("reuses a worker query with different bindings and row formats", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const query = (name: string) => sql`SELECT name FROM entries WHERE name = ${name}`;
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            assert.deepEqual(yield* query("first"), [{ name: "first" }]);
            assert.deepEqual(yield* query("missing").values, []);
            assert.deepEqual(yield* query("first").values, [["first"]]);
            assert.deepEqual(yield* query("first"), [{ name: "first" }]);
          }),
        )
        .pipe(SqliteClient.readOnly);
    }),
  ),
);

it.effect("skips a canceled query before its first SQLite step and keeps the reader usable", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const reads = Effect.gen(function* () {
        const worker = startedWorkers.at(-1)!;
        // Hold delivery until the requester cancels. Stepping the query would raise integer overflow.
        const send = worker.postMessage.bind(worker);
        const posted = yield* Deferred.make<unknown>();
        const intercept = vi.spyOn(worker, "postMessage").mockImplementationOnce((message) => {
          Deferred.doneUnsafe(posted, Effect.succeed(message));
        });
        const queued = yield* Effect.forkChild(sql`SELECT abs(-9223372036854775808)`);
        const message = yield* Deferred.await(posted);
        intercept.mockRestore();
        yield* Fiber.interrupt(queued);
        const replies: number[] = [];
        const record = (reply: { rows?: readonly unknown[] }) =>
          replies.push(reply.rows?.length ?? -1);
        worker.prependListener("message", record);
        send(message);
        const count = yield* countEntries(sql).pipe(
          Effect.ensuring(Effect.sync(() => worker.off("message", record))),
        );
        assert.deepEqual(replies, [0, 1]);
        assert.equal(count, 1);
      });
      yield* sql.withTransaction(reads).pipe(SqliteClient.readOnly);
      yield* sql`INSERT INTO entries VALUES ('second')`;
      assert.equal(yield* sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly), 2);
    }),
  ),
);

it.effect("runs concurrent read-only transactions in parallel across lazy reader workers", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const startedBefore = startedWorkers.length;
      // Sequential reads reuse the first reader worker without spawning extras.
      assert.equal(yield* sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly), 1);
      assert.equal(yield* sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly), 1);
      assert.equal(startedWorkers.length, startedBefore + 1);

      // Holding one read-only transaction open lets a second concurrent read finish without waiting.
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const slowReader = yield* Effect.forkChild(
        sql
          .withTransaction(
            countEntries(sql).pipe(
              Effect.andThen(Deferred.succeed(held, undefined)),
              Effect.andThen(Deferred.await(release)),
            ),
          )
          .pipe(SqliteClient.readOnly),
      );
      yield* Deferred.await(held);
      // If all reads shared one worker, this would deadlock waiting on `slowReader`.
      const concurrentCount = yield* sql
        .withTransaction(countEntries(sql))
        .pipe(SqliteClient.readOnly);
      assert.equal(concurrentCount, 1);
      assert.equal(startedWorkers.length, startedBefore + 2);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(slowReader);
    }),
  ),
);

it.effect("serves waiting readers in FIFO order when the entire reader pool is busy", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-pool-fifo-" });
    const filename = path.join(directory, "state.sqlite");
    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
      yield* sql`INSERT INTO entries VALUES ('kept')`;
      // Warm slot 0.
      assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 1);

      const heldA = yield* Deferred.make<void>();
      const heldB = yield* Deferred.make<void>();
      const releaseA = yield* Deferred.make<void>();
      const releaseB = yield* Deferred.make<void>();
      const hold = (signal: Deferred.Deferred<void>, release: Deferred.Deferred<void>) =>
        Effect.forkChild(
          sql
            .withTransaction(
              countEntries(sql).pipe(
                Effect.andThen(Deferred.succeed(signal, undefined)),
                Effect.andThen(Deferred.await(release)),
              ),
            )
            .pipe(SqliteClient.readOnly),
        );
      const a = yield* hold(heldA, releaseA);
      const b = yield* hold(heldB, releaseB);
      yield* Deferred.await(heldA);
      yield* Deferred.await(heldB);

      const order: Array<string> = [];
      const firstEntered = yield* Deferred.make<void>();
      const first = yield* Effect.forkChild(
        sql
          .withTransaction(
            countEntries(sql).pipe(
              Effect.tap(() => Effect.sync(() => order.push("first"))),
              Effect.tap(() => Deferred.succeed(firstEntered, undefined)),
            ),
          )
          .pipe(SqliteClient.readOnly),
        { startImmediately: true },
      );
      const second = yield* Effect.forkChild(
        sql
          .withTransaction(
            countEntries(sql).pipe(Effect.tap(() => Effect.sync(() => order.push("second")))),
          )
          .pipe(SqliteClient.readOnly),
        { startImmediately: true },
      );
      yield* Deferred.succeed(releaseA, undefined);
      yield* Deferred.await(firstEntered);
      yield* Deferred.succeed(releaseB, undefined);
      yield* Fiber.join(a);
      yield* Fiber.join(b);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      assert.deepEqual(order, ["first", "second"]);
    }).pipe(
      Effect.provide(SqliteClient.layer({ filename, readerWorker: true, readerPoolSize: 2 })),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("keeps background reads behind the others and out of most reader workers", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-pool-background-" });
    const filename = path.join(directory, "state.sqlite");
    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
      yield* sql`INSERT INTO entries VALUES ('kept')`;
      const order: Array<string> = [];
      const read = (name: string, inside: Effect.Effect<void> = Effect.void) =>
        sql.withTransaction(
          countEntries(sql).pipe(
            Effect.andThen(Effect.sync(() => order.push(name))),
            Effect.andThen(inside),
          ),
        );
      const hold = (name: string, kind: typeof SqliteClient.readOnly) =>
        Effect.gen(function* () {
          const held = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const fiber = yield* Effect.forkChild(
            read(
              name,
              Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
            ).pipe(kind),
          );
          yield* Deferred.await(held);
          return Deferred.succeed(release, undefined).pipe(Effect.andThen(Fiber.join(fiber)));
        });

      const endSweep = yield* hold("sweep", SqliteClient.backgroundRead);
      const later = yield* Effect.forkChild(read("later sweep").pipe(SqliteClient.backgroundRead), {
        startImmediately: true,
      });
      // The second sweep waits for the first; other reads still find a worker.
      yield* read("chat").pipe(SqliteClient.readOnly);
      const endFirst = yield* hold("first", SqliteClient.readOnly);
      const endSecond = yield* hold("second", SqliteClient.readOnly);
      const queued = yield* Effect.forkChild(read("queued chat").pipe(SqliteClient.readOnly), {
        startImmediately: true,
      });
      // Every worker is busy. The freed one goes to the read that arrived after the sweep.
      yield* endSweep;
      yield* Fiber.join(queued);
      yield* Fiber.join(later);
      yield* endFirst;
      yield* endSecond;
      assert.deepEqual(order, ["sweep", "chat", "first", "second", "queued chat", "later sweep"]);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, readerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a read transaction waits for its rows alone, and once for reads made together", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      yield* countEntries(sql).pipe(SqliteClient.readOnly);
      const worker = startedWorkers.at(-1)!;
      const seen: Array<string> = [];
      const send = worker.postMessage.bind(worker);
      const spy = vi.spyOn(worker, "postMessage").mockImplementation((message) => {
        seen.push(message.sql.trim().split(/\s/)[0]);
        send(message);
      });
      const record = () => seen.push("answer");
      worker.prependListener("message", record);
      const counts = yield* sql
        .withTransaction(
          SqliteClient.readTogether({ first: countEntries(sql), second: countEntries(sql) }),
        )
        .pipe(
          SqliteClient.readOnly,
          Effect.ensuring(
            Effect.sync(() => {
              spy.mockRestore();
              worker.off("message", record);
            }),
          ),
        );
      assert.deepEqual(counts, { first: 1, second: 1 });
      assert.deepEqual(seen, ["BEGIN", "SELECT", "SELECT", "answer", "answer", "COMMIT"]);
      // The COMMIT nobody waited for ended the snapshot.
      yield* sql`INSERT INTO entries VALUES ('second')`;
      assert.equal(yield* sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly), 2);
    }),
  ),
);

it.effect("a read builds on the ids of the one before it without waiting for them", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      yield* sql`CREATE TABLE steps(id TEXT, parent TEXT, name TEXT NOT NULL)`;
      const long = "x".repeat(100_000);
      yield* sql`INSERT INTO steps VALUES ('b', 'root', 'second'), ('a', 'root', 'first'),
        ('c', NULL, 'alone'), (NULL, 'a', 'no id'), (${long}, 'b', 'long id')`;
      const read = Effect.gen(function* () {
        const steps = SqliteClient.keepRows(
          sql<{
            id: string | null;
            parent: string | null;
          }>`SELECT id, parent FROM steps ORDER BY name`,
        );
        const children = SqliteClient.keepRows(
          sql<{ id: string | null }>`SELECT id FROM steps
            WHERE parent IN (SELECT value FROM json_each(${steps.ids("id")})) ORDER BY id`,
        );
        return yield* SqliteClient.readTogether({
          steps: steps.read,
          parents: sql`SELECT key, value FROM json_each(${steps.ids("parent")})`,
          children: children.read,
          names: sql`SELECT name FROM steps
            WHERE id IN (SELECT value FROM json_each(${children.ids("id")}))`,
        });
      });
      yield* countEntries(sql).pipe(SqliteClient.readOnly);
      const worker = startedWorkers.at(-1)!;
      const seen: Array<string> = [];
      const send = worker.postMessage.bind(worker);
      const spy = vi.spyOn(worker, "postMessage").mockImplementation((message) => {
        seen.push(message.sql.trim().split(/\s/)[0]);
        send(message);
      });
      const record = () => seen.push("answer");
      worker.prependListener("message", record);
      const answer = yield* sql.withTransaction(read).pipe(
        SqliteClient.readOnly,
        Effect.ensuring(
          Effect.sync(() => {
            spy.mockRestore();
            worker.off("message", record);
          }),
        ),
      );
      assert.deepEqual(seen, [
        "BEGIN",
        ...Array.from({ length: 4 }, () => "SELECT"),
        ...Array.from({ length: 4 }, () => "answer"),
        "COMMIT",
      ]);
      assert.deepEqual(answer.steps.length, 5);
      assert.deepEqual(answer.parents, [
        { key: 0, value: "root" },
        { key: 1, value: "b" },
        { key: 2, value: "a" },
      ]);
      assert.deepEqual(answer.children, [{ id: null }, { id: long }]);
      assert.deepEqual(answer.names, [{ name: "long id" }]);
      // The writer fills them in as well.
      assert.deepEqual(yield* sql.withTransaction(read), answer);
    }),
  ),
);

it.effect("ids of a read from another transaction are refused", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const entries = SqliteClient.keepRows(sql<{ name: string }>`SELECT name FROM entries`);
      yield* sql.withTransaction(entries.read).pipe(SqliteClient.readOnly);
      const error = yield* sql
        .withTransaction(sql`SELECT value FROM json_each(${entries.ids("name")})`)
        .pipe(SqliteClient.readOnly, Effect.flip);
      assert.include(String(error.reason.cause), "has not run in this transaction");
    }),
  ),
);

it.effect("ids of a read last until its transaction is rolled back, not just a part of it", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const entries = SqliteClient.keepRows(sql<{ name: string }>`SELECT name FROM entries`);
      const names = sql<{ value: string }>`SELECT value FROM json_each(${entries.ids("name")})`;
      const exit = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* entries.read;
            yield* sql.withTransaction(Effect.fail("part")).pipe(Effect.ignore);
            assert.lengthOf(yield* names, 1);
            return yield* Effect.fail("all of it");
          }),
        )
        .pipe(SqliteClient.readOnly, Effect.exit);
      assert.deepEqual(exit, Exit.fail("all of it"));
      const error = yield* names.pipe(SqliteClient.readOnly, Effect.flip);
      assert.include(String(error.reason.cause), "has not run in this transaction");
    }),
  ),
);

it.effect("reads fail when the reader refused the transaction's BEGIN", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      yield* sql`BEGIN`.pipe(SqliteClient.readOnly);
      const error = yield* sql
        .withTransaction(countEntries(sql))
        .pipe(SqliteClient.readOnly, Effect.flip);
      assert.include(String(error.reason.cause), "cannot start a transaction within a transaction");
      yield* sql`ROLLBACK`.pipe(SqliteClient.readOnly);
      assert.equal(yield* sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly), 1);
    }),
  ),
);

it.effect("rejects a write in a read-only transaction", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const error = yield* sql
        .withTransaction(sql`INSERT INTO entries VALUES ('blocked')`)
        .pipe(SqliteClient.readOnly, Effect.flip);

      assert.equal(error._tag, "SqlError");
      assert.include(String(error.reason.cause), "readonly database");
      assert.equal(yield* countEntries(sql), 1);
    }),
  ),
);

it.effect("keeps the reader read-only even if a statement turns query_only off", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const error = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`PRAGMA query_only = OFF`;
            yield* sql`INSERT INTO entries VALUES ('blocked')`;
          }),
        )
        .pipe(SqliteClient.readOnly, Effect.flip);

      assert.equal(error._tag, "SqlError");
      assert.include(String(error.reason.cause), "readonly database");
      assert.equal(yield* countEntries(sql), 1);
    }),
  ),
);

it.effect("keeps read-only work inside a write transaction on the writer", () =>
  withReaderClient((sql) =>
    sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`INSERT INTO entries VALUES ('uncommitted')`;
        // Only the writer can see its own uncommitted row.
        const count = yield* sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly);
        assert.equal(count, 2);
      }),
    ),
  ),
);

it.effect("labels SQL spans with their connection and how long they waited for its lock", () => {
  const spans: Array<Tracer.NativeSpan> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  return withReaderClient((sql) =>
    Effect.gen(function* () {
      const held = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const holder = yield* Effect.forkChild(
        sql.withTransaction(
          Deferred.succeed(held, undefined).pipe(Effect.andThen(Deferred.await(release))),
        ),
      );
      yield* Deferred.await(held);
      // Each waiter runs until it blocks on the writer lock, before the clock moves.
      const statement = yield* Effect.forkChild(sql`SELECT 1`, { startImmediately: true });
      const transaction = yield* Effect.forkChild(sql.withTransaction(countEntries(sql)), {
        startImmediately: true,
      });
      yield* TestClock.adjust("25 millis");
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(holder);
      yield* Fiber.join(statement);
      yield* Fiber.join(transaction);
      yield* sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly);
    }),
  ).pipe(
    // The server turns this on, so a statement's span is current while it waits.
    Effect.provideService(Statement.SpanPropagationEnabled, true),
    Effect.withTracer(tracer),
    Effect.map(() => {
      // Statements inside a transaction reuse its connection, so only the
      // statements and transactions that took a lock are labeled.
      const labeled = spans
        .filter((span) => span.attributes.has("db.lock_wait_ms"))
        .map((span) => [
          span.name,
          span.attributes.get("db.connection"),
          span.attributes.get("db.lock_wait_ms"),
        ]);
      assert.deepStrictEqual(
        spans
          .filter((span) => span.name === "sqlite.statement.wait")
          .map((span) => span.attributes.get("db.connection")),
        ["writer"],
      );
      const waits = spans.filter((span) => span.name === "sqlite.transaction.wait");
      assert.deepStrictEqual(
        waits.map((span) => span.attributes.get("db.connection")),
        ["writer"],
      );
      assert.deepStrictEqual(labeled.slice(3), [
        ["sql.transaction", "writer", 0],
        ["sqlite", "writer", 25],
        ["sql.transaction", "writer", 25],
        ["sql.transaction", "reader", 0],
      ]);
    }),
  );
});

it.effect("labels only the span of the statement or transaction that took the lock", () => {
  const spans: Array<Tracer.NativeSpan> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      return span;
    },
  });
  return Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const transaction = sql.withTransaction(sql`SELECT 1`);
    yield* transaction;
    // Run again nested, the same Effect reuses the outer connection and takes no lock.
    yield* sql.withTransaction(transaction);
    // With tracing off, Statement does not make its span current.
    yield* sql`SELECT 2`.pipe(Effect.withTracerEnabled(false));
  }).pipe(
    Effect.withSpan("caller"),
    Effect.provide(SqliteClient.layer({ filename: ":memory:" })),
    Effect.provideService(Statement.SpanPropagationEnabled, true),
    Effect.withTracer(tracer),
    Effect.map(() => {
      assert.deepStrictEqual(
        spans
          .filter((span) => span.name === "caller" || span.name === "sql.transaction")
          .map((span) => [span.name, span.attributes.get("db.connection")]),
        [
          ["caller", undefined],
          ["sql.transaction", "writer"],
          ["sql.transaction", "writer"],
          ["sql.transaction", undefined],
        ],
      );
    }),
  );
});

it.effect("keeps large parameters off the reader worker's cached statements", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const read = (value: string) =>
        sql<{ size: number }>`SELECT length(${value}) AS size`.pipe(
          Effect.map((rows) => rows[0]?.size),
        );
      // Start the worker so its requests can be recorded.
      yield* countEntries(sql).pipe(SqliteClient.readOnly);
      const worker = startedWorkers.at(-1)!;
      const cached: Array<boolean> = [];
      const postMessage = worker.postMessage;
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          vi.spyOn(worker, "postMessage").mockImplementation(function (
            this: NodeWorkerThreads.Worker,
            message: { readonly cached: boolean },
          ) {
            cached.push(message.cached);
            return postMessage.call(this, message);
          }),
        ),
        (spy) => Effect.sync(() => spy.mockRestore()),
      );

      assert.equal(yield* read("small").pipe(SqliteClient.readOnly), 5);
      assert.equal(yield* read(largeText).pipe(SqliteClient.readOnly), largeText.length);
      assert.deepEqual(cached, [true, false]);
    }).pipe(Effect.scoped),
  ),
);

it.effect("fails a read-only transaction whose reader stops, then starts a new reader", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const startedBefore = startedWorkers.length;
      const error = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* countEntries(sql);
            yield* Effect.promise(() => startedWorkers.at(-1)!.terminate());
            return yield* countEntries(sql);
          }),
        )
        .pipe(SqliteClient.readOnly, Effect.flip);

      assert.equal(error._tag, "SqlError");
      assert.include(String(error.reason.cause), "Database reader exited");
      assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 1);
      assert.equal(startedWorkers.length, startedBefore + 2);
    }),
  ),
);

const workerExit = (worker: NodeWorkerThreads.Worker) =>
  Effect.promise(() => new Promise<void>((resolve) => worker.once("exit", () => resolve())));

const holdReadTransaction = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const held = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const fiber = yield* Effect.forkChild(
      sql
        .withTransaction(
          countEntries(sql).pipe(
            Effect.andThen(Deferred.succeed(held, undefined)),
            Effect.andThen(Deferred.await(release)),
          ),
        )
        .pipe(SqliteClient.readOnly),
    );
    yield* Deferred.await(held);
    return { release: Deferred.succeed(release, undefined), fiber };
  });

const withPoolClient = <A, E>(
  readerPoolSize: number,
  use: (sql: SqlClient.SqlClient) => Effect.Effect<A, E, SqlClient.SqlClient>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-pool-" });
    const filename = path.join(directory, "state.sqlite");
    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
      yield* sql`INSERT INTO entries VALUES ('first')`;
      return yield* use(sql);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, readerWorker: true, readerPoolSize })));
  }).pipe(
    Effect.scoped,
    Effect.provide(NodeServices.layer),
    Effect.ensuring(
      Effect.sync(() => {
        unavailableWorkers.remaining = 0;
      }),
    ),
  );

it.effect(
  "retires an extra reader that fails to start and keeps reading after the ready one exits",
  () =>
    withPoolClient(3, (sql) =>
      Effect.gen(function* () {
        assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 1);
        const ready = startedWorkers.at(-1)!;

        // Every ready reader is busy, so the next read starts an extra one, which fails.
        const holder = yield* holdReadTransaction(sql);
        unavailableWorkers.remaining = 1;
        const waiting = yield* Effect.forkChild(
          sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly),
          { startImmediately: true },
        );
        const failedExtra = startedWorkers.at(-1)!;
        assert.notStrictEqual(failedExtra, ready);
        // The failed start is terminated and its slot cleared, not left starting forever.
        yield* workerExit(failedExtra);
        yield* holder.release;
        yield* Fiber.join(holder.fiber);
        assert.equal(yield* Fiber.join(waiting), 1);

        // The only ready reader exits. The next reads start a new one instead of waiting forever.
        const startedBefore = startedWorkers.length;
        yield* Effect.promise(() => ready.terminate());
        assert.equal(yield* sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly), 1);
        assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 1);
        assert.equal(startedWorkers.length, startedBefore + 1);
      }),
    ),
);

it.effect("sends queued reads to the writer when every reader exits and the restart fails", () => {
  const { warnings, layer: logs } = captureWarnings();
  return withPoolClient(1, (sql) =>
    Effect.gen(function* () {
      assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 1);
      const ready = startedWorkers.at(-1)!;
      const holder = yield* holdReadTransaction(sql);
      // Both queue behind the held transaction: the pool has one slot.
      const queuedTransaction = yield* Effect.forkChild(
        sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly),
        { startImmediately: true },
      );
      const queuedStatement = yield* Effect.forkChild(
        countEntries(sql).pipe(SqliteClient.readOnly),
        { startImmediately: true },
      );

      unavailableWorkers.remaining = 1;
      const startedBefore = startedWorkers.length;
      yield* Effect.promise(() => ready.terminate());
      // The queued reads restart the reader once; that start fails, so they use the writer.
      assert.equal(yield* Fiber.join(queuedTransaction), 1);
      assert.equal(yield* Fiber.join(queuedStatement), 1);
      assert.equal(startedWorkers.length, startedBefore + 1);
      yield* holder.release;
      yield* Fiber.join(holder.fiber);

      assert.equal(yield* sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly), 1);
      assert.equal(startedWorkers.length, startedBefore + 1);
      assert.lengthOf(warnings, 1);
    }),
  ).pipe(Effect.provide(logs));
});

it.effect("gives queued reads the startup deadline when the restarted reader never opens", () =>
  withPoolClient(1, (sql) =>
    Effect.gen(function* () {
      assert.equal(yield* countEntries(sql).pipe(SqliteClient.readOnly), 1);
      const ready = startedWorkers.at(-1)!;
      const holder = yield* holdReadTransaction(sql);
      const counts = yield* silently(
        Effect.gen(function* () {
          const queued = yield* Effect.forkChild(
            sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly),
            { startImmediately: true },
          );
          yield* Effect.promise(() => ready.terminate());
          yield* Effect.yieldNow;
          // The restart never reports; at the deadline the queued read uses the writer.
          yield* TestClock.adjust("10 seconds");
          return yield* Fiber.join(queued);
        }),
      );
      assert.equal(counts, 1);
      yield* holder.release;
      yield* Fiber.join(holder.fiber);
    }),
  ),
);

it.effect("uses the writer for read-only work on an in-memory database", () =>
  Effect.gen(function* () {
    const startedBefore = startedWorkers.length;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE memory_entries(name TEXT NOT NULL)`;
    yield* sql`INSERT INTO memory_entries VALUES ('kept')`;

    const rows = yield* sql
      .withTransaction(sql<{ name: string }>`SELECT name FROM memory_entries`)
      .pipe(SqliteClient.readOnly);

    assert.deepEqual(rows, [{ name: "kept" }]);
    assert.equal(startedWorkers.length, startedBefore);
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:", readerWorker: true }))),
);

it.effect("keeps a nested transaction inside a read-only transaction on the reader", () =>
  withReaderClient((sql) =>
    Effect.gen(function* () {
      const snapshotTaken = yield* Deferred.make<void>();
      const writer = yield* Effect.forkChild(
        Deferred.await(snapshotTaken).pipe(
          Effect.andThen(sql`INSERT INTO entries VALUES ('second')`),
        ),
      );
      // Callers wrap a store read that opens its own transaction, as the
      // shell snapshot routes do around getShellSnapshot.
      const counts = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const outer = yield* countEntries(sql);
            yield* Deferred.succeed(snapshotTaken, undefined);
            yield* Fiber.join(writer);
            const nested = yield* sql.withTransaction(countEntries(sql));
            return { outer, nested };
          }),
        )
        .pipe(SqliteClient.readOnly);

      assert.deepEqual(counts, { outer: 1, nested: 1 });
    }),
  ),
);

const withFileClient = <A, E>(
  setup: (
    sql: SqlClient.SqlClient,
    filename: string,
  ) => Effect.Effect<A, E, SqlClient.SqlClient | FileSystem.FileSystem>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-reader-off-" });
    const filename = path.join(directory, "state.sqlite");
    return yield* Effect.gen(function* () {
      return yield* setup(yield* SqlClient.SqlClient, filename);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, readerWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("uses the writer when the reader cannot open the database", () =>
  withFileClient((sql, filename) =>
    Effect.gen(function* () {
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
      yield* sql`INSERT INTO entries VALUES ('kept')`;
      // The writer keeps its open file; a read-only open of the path now fails.
      yield* (yield* FileSystem.FileSystem).remove(filename);
      const startedBefore = startedWorkers.length;

      assert.equal(yield* sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly), 1);
      assert.equal(yield* sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly), 1);
      assert.equal(startedWorkers.length, startedBefore + 1);
    }),
  ),
);

it.effect("uses the writer for a database that is not in WAL mode", () =>
  withFileClient((sql) =>
    Effect.gen(function* () {
      yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
      const startedBefore = startedWorkers.length;

      // A write inside readOnly only succeeds on the writer: the reader is read-only.
      yield* sql
        .withTransaction(sql`INSERT INTO entries VALUES ('on the writer')`)
        .pipe(SqliteClient.readOnly);
      assert.equal(yield* sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly), 1);
      assert.equal(startedWorkers.length, startedBefore + 1);
    }),
  ),
);

const captureWarnings = () => {
  const warnings: Array<unknown> = [];
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Warn") warnings.push(message);
  });
  return { warnings, layer: Logger.layer([logger], { mergeWithExisting: false }) };
};

const silently = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      silentWorkers.on = true;
    }),
    () => effect,
    () =>
      Effect.sync(() => {
        silentWorkers.on = false;
        silentWorkers.readyOnTerminate = false;
      }),
  );

it.effect("turns the reader off when its worker never opens the database", () => {
  const { warnings, layer: logs } = captureWarnings();
  return withFileClient((sql) =>
    Effect.gen(function* () {
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
      yield* sql`INSERT INTO entries VALUES ('kept')`;
      const read = yield* silently(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly),
          );
          yield* Effect.yieldNow;
          yield* TestClock.adjust("10 seconds");
          return yield* Fiber.join(fiber);
        }),
      );

      assert.equal(read, 1);
      assert.equal(yield* sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly), 1);
      assert.lengthOf(warnings, 1);
    }),
  ).pipe(Effect.provide(logs));
});

it.effect("lets a read be cancelled while its worker is still starting", () =>
  withFileClient((sql) =>
    Effect.gen(function* () {
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
      yield* silently(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly),
          );
          yield* Effect.yieldNow;
          // Never returns if the wait for the worker were uninterruptible: the
          // test clock has not moved, so the startup deadline cannot fire.
          yield* Fiber.interrupt(fiber);
        }),
      );

      // The client stays usable: the next read waits out the deadline, then uses the writer.
      const next = yield* Effect.forkChild(
        sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust("10 seconds");
      assert.equal(yield* Fiber.join(next), 0);
    }),
  ),
);

it.effect("logs one warning when concurrent first reads find the reader unavailable", () => {
  const { warnings, layer: logs } = captureWarnings();
  return withFileClient((sql, filename) =>
    Effect.gen(function* () {
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
      yield* (yield* FileSystem.FileSystem).remove(filename);
      const startedBefore = startedWorkers.length;

      const counts = yield* Effect.all(
        [
          sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly),
          sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly),
        ],
        { concurrency: "unbounded" },
      );

      assert.deepEqual(counts, [0, 0]);
      assert.equal(startedWorkers.length, startedBefore + 1);
      assert.lengthOf(warnings, 1);
    }),
  ).pipe(Effect.provide(logs));
});

it.effect("does not hand out a worker that reports ready after another read timed it out", () =>
  withFileClient((sql) =>
    Effect.gen(function* () {
      yield* sql`PRAGMA journal_mode = WAL`;
      yield* sql`CREATE TABLE entries(name TEXT NOT NULL)`;
      yield* sql`INSERT INTO entries VALUES ('kept')`;
      const read = () => sql.withTransaction(countEntries(sql)).pipe(SqliteClient.readOnly);
      const counts = yield* silently(
        Effect.gen(function* () {
          const first = yield* Effect.forkChild(read());
          yield* Effect.yieldNow;
          yield* TestClock.adjust("5 seconds");
          const second = yield* Effect.forkChild(read());
          yield* Effect.yieldNow;
          // The first read reaches its deadline and retires the worker; the second
          // is still waiting when the worker's "ready" arrives, before it exits.
          silentWorkers.readyOnTerminate = true;
          yield* TestClock.adjust("5 seconds");
          return [yield* Fiber.join(first), yield* Fiber.join(second)];
        }),
      );

      assert.deepEqual(counts, [1, 1]);
    }),
  ),
);

const withCheckpointClient = <A, E>(
  use: (
    sql: SqlClient.SqlClient,
    filename: string,
  ) => Effect.Effect<A, E, SqlClient.SqlClient | FileSystem.FileSystem>,
  options?: { readonly workerFirst: boolean },
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-sqlite-checkpoint-" });
    const filename = path.join(directory, "state.sqlite");
    return yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      if (options?.workerFirst) yield* checkpointWorkerReply(startedWorkers.at(-1)!);
      yield* sql`PRAGMA journal_mode = WAL`;
      return yield* use(sql, filename);
    }).pipe(Effect.provide(SqliteClient.layer({ filename, checkpointWorker: true })));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

// Resolves once the worker has handled a request sent now, after every
// statement so far, with the WAL length it answers. Earlier requests from the writer reply with null.
const checkpointWorkerReply = (worker: NodeWorkerThreads.Worker) =>
  Effect.promise(
    () =>
      new Promise<number>((resolve, reject) => {
        const onExit = () => reject(new Error("Checkpoint worker exited before the barrier"));
        if (worker.threadId === -1) return onExit();
        const onReply = (reply: { readonly request: unknown; readonly log: number }) => {
          if (reply.request !== "barrier") return;
          worker.off("message", onReply);
          worker.off("error", reject);
          worker.off("exit", onExit);
          resolve(reply.log);
        };
        worker.once("error", reject);
        worker.once("exit", onExit);
        worker.on("message", onReply);
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
        worker.postMessage("barrier");
      }),
  );

it.effect("checkpoints the WAL on the worker instead of the writer", () =>
  withCheckpointClient((sql, filename) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const walSize = Effect.map(fs.stat(`${filename}-wal`), (info) => Number(info.size));
      const worker = startedWorkers.at(-1)!;
      const limit = 1024 * 1024;
      yield* sql.unsafe(`PRAGMA journal_size_limit = ${limit}`);
      const autocheckpoint = yield* sql<{
        readonly wal_autocheckpoint: number;
      }>`PRAGMA wal_autocheckpoint`;
      // Main-thread autocheckpoint is off while the checkpoint worker owns it.
      assert.equal(autocheckpoint[0]?.wal_autocheckpoint, 0);

      // About 1200 frames, past the 1000 that start a checkpoint.
      yield* sql`CREATE TABLE pages(payload BLOB)`;
      yield* sql`
        WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1200)
        INSERT INTO pages(payload) SELECT randomblob(4000) FROM n
      `;
      yield* checkpointWorkerReply(worker);
      const wal = yield* sql<{
        readonly log: number;
        readonly checkpointed: number;
      }>`PRAGMA wal_checkpoint(NOOP)`;
      assert.isAbove(wal[0]!.log, 1000);
      assert.equal(wal[0]!.checkpointed, wal[0]!.log);

      // Every frame is in the database, so the next commit restarts the WAL and
      // cuts the file back to the size limit.
      assert.isAbove(yield* walSize, limit);
      yield* sql`INSERT INTO pages(payload) VALUES (x'00')`;
      assert.isAtMost(yield* walSize, limit);
    }),
  ),
);

/** Calls `asked` when the client has the writer's lock and asks to start the WAL over. */
const onRestart = (worker: NodeWorkerThreads.Worker, asked: () => void) => {
  const post = worker.postMessage.bind(worker);
  worker.postMessage = ((message: unknown) => {
    if (message === "restart") asked();
    post(message);
  }) as typeof worker.postMessage;
};

it.effect("keeps the WAL short while writes never pause", () =>
  withCheckpointClient((sql, filename) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let restarts = 0;
      onRestart(startedWorkers.at(-1)!, () => {
        restarts += 1;
      });
      yield* sql`CREATE TABLE pages(id INTEGER PRIMARY KEY, payload BLOB)`;
      // Four writers without a pause, about 120 MB of frames.
      yield* Effect.forEach(
        [0, 1, 2, 3],
        () =>
          Effect.forEach(
            Arr.range(1, 300),
            () =>
              sql.withTransaction(sql`
                WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 25)
                INSERT INTO pages(payload) SELECT randomblob(4000) FROM n
              `),
            { discard: true },
          ),
        { concurrency: "unbounded", discard: true },
      );
      const wal = yield* fs.stat(`${filename}-wal`);
      // It starts over at about 32 MB, and grows until then by what a busy disk lets in.
      assert.isAbove(restarts, 0);
      assert.isBelow(Number(wal.size), 110 * 1024 * 1024);
      const rows = yield* sql<{ readonly count: number }>`SELECT count(*) AS count FROM pages`;
      assert.equal(rows[0]?.count, 30_000);
    }),
  ),
);

const addPages = (sql: SqlClient.SqlClient, count: number) => sql`
  WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
  INSERT INTO pages(payload) SELECT randomblob(4000) FROM n
`;

it.live("does not make writes wait for a reader that still needs the WAL", () =>
  withCheckpointClient((sql, filename) =>
    Effect.gen(function* () {
      const worker = startedWorkers.at(-1)!;
      let restarts = 0;
      onRestart(worker, () => {
        restarts += 1;
      });
      yield* sql`CREATE TABLE pages(id INTEGER PRIMARY KEY, payload BLOB)`;
      const reader = new NodeSqlite.DatabaseSync(filename, { readOnly: true });
      yield* Effect.addFinalizer(() => Effect.sync(() => reader.close()));
      reader.exec("BEGIN");
      reader.prepare("SELECT count(*) FROM pages").get();
      // Past the length that starts the WAL over, far from the one that forces it.
      for (let batch = 0; batch < 9; batch += 1) yield* addPages(sql, 1_000);
      yield* checkpointWorkerReply(worker);
      yield* checkpointWorkerReply(worker);
      assert.equal(restarts, 0);

      // No write before the restart: on a slow computer the worker can be through with the WAL by
      // then, and SQLite starts it over by itself.
      reader.exec("COMMIT");
      yield* checkpointWorkerReply(worker);
      yield* checkpointWorkerReply(worker);
      assert.isAbove(restarts, 0);
      // Until the next write there is nothing left to start over.
      assert.equal(yield* checkpointWorkerReply(worker), 0);
      yield* addPages(sql, 1);
      const { log } = reader.prepare("PRAGMA wal_checkpoint(NOOP)").get() as { log: number };
      assert.isBelow(log, 100);
    }).pipe(Effect.scoped),
  ),
);

it.live("flushes the database before it takes the writer to start the WAL over", () =>
  Effect.acquireUseRelease(
    Effect.sync(() => (flushes.counter = new Int32Array(new SharedArrayBuffer(4)))),
    (counter) =>
      withCheckpointClient((sql, filename) =>
        Effect.gen(function* () {
          const worker = startedWorkers.at(-1)!;
          const flushed: Array<number> = [];
          onRestart(worker, () => {
            flushed.push(Atomics.load(counter, 0));
          });
          yield* sql`CREATE TABLE pages(id INTEGER PRIMARY KEY, payload BLOB)`;
          // Without a reader SQLite can start the WAL over by itself on a busy computer.
          const reader = new NodeSqlite.DatabaseSync(filename, { readOnly: true });
          yield* Effect.addFinalizer(() => Effect.sync(() => reader.close()));
          reader.exec("BEGIN");
          reader.prepare("SELECT count(*) FROM pages").get();
          for (let batch = 0; batch < 9; batch += 1) yield* addPages(sql, 1_000);
          reader.exec("COMMIT");
          yield* checkpointWorkerReply(worker);
          yield* checkpointWorkerReply(worker);
          assert.isAbove(flushed[0] ?? 0, 0);
        }).pipe(Effect.scoped),
      ),
    () =>
      Effect.sync(() => {
        flushes.counter = undefined;
      }),
  ),
);

it.live("starts the WAL over under single writes that return rows", () =>
  withCheckpointClient((sql) =>
    Effect.gen(function* () {
      const worker = startedWorkers.at(-1)!;
      let restarts = 0;
      onRestart(worker, () => {
        restarts += 1;
      });
      yield* sql`CREATE TABLE pages(id INTEGER PRIMARY KEY, payload BLOB)`;
      // Past the length that starts it over. How far it grows until then depends on the disk.
      for (let i = 0; i < 60; i += 1) {
        yield* sql`INSERT INTO pages(payload) VALUES (zeroblob(1048576)) RETURNING id`;
        yield* Effect.yieldNow;
      }
      yield* checkpointWorkerReply(worker);
      yield* checkpointWorkerReply(worker);
      assert.isAbove(restarts, 0);
    }),
  ),
);

it.live("a script with nothing else open finishes its writes when the WAL starts over", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "sqlite-script-" });
    const script = path.join(directory, "script.mts");
    const module = (name: string) => JSON.stringify(import.meta.resolve(name));
    yield* fs.writeFileString(
      script,
      `import * as Effect from ${module("effect/Effect")};
      import * as SqlClient from ${module("effect/sql/SqlClient")};
      import * as SqliteClient from ${module("./nodeSqliteClient.ts")};
      const writes = Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql\`PRAGMA journal_mode = WAL\`;
        yield* sql\`CREATE TABLE pages(id INTEGER PRIMARY KEY, payload BLOB)\`;
        // Three times the length that starts it over.
        for (let i = 0; i < 100; i += 1) {
          yield* sql\`INSERT INTO pages(payload) VALUES (zeroblob(1048576))\`;
          yield* Effect.yieldNow;
        }
        console.log("finished");
      });
      await Effect.runPromise(writes.pipe(Effect.provide(SqliteClient.layer({
        filename: ${JSON.stringify(path.join(directory, "script.sqlite"))},
        checkpointWorker: true,
      }))));`,
    );
    const { status, stdout, stderr } = NodeChildProcess.spawnSync(process.execPath, [script], {
      encoding: "utf8",
    });
    assert.deepEqual({ status, stdout, stderr }, { status: 0, stdout: "finished\n", stderr: "" });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("lets writes continue when the worker stops during a WAL restart", () =>
  withCheckpointClient((sql) =>
    Effect.gen(function* () {
      yield* sql`CREATE TABLE pages(id INTEGER PRIMARY KEY, payload BLOB)`;
      const worker = startedWorkers.at(-1)!;
      const restart = { asked: false };
      const post = worker.postMessage.bind(worker);
      worker.postMessage = ((message: unknown) => {
        if (message === "restart") {
          restart.asked = true;
          void worker.terminate();
          return;
        }
        post(message);
      }) as typeof worker.postMessage;
      // How long the WAL gets depends on the disk, so the length is only claimed here.
      worker.emit("message", { request: null, log: 100_000, busy: false });
      assert.isTrue(restart.asked);
      yield* sql`INSERT INTO pages(payload) VALUES (x'00')`;
      const autocheckpoint = yield* sql<{
        readonly wal_autocheckpoint: number;
      }>`PRAGMA wal_autocheckpoint`;
      assert.equal(autocheckpoint[0]?.wal_autocheckpoint, 1000);
    }),
  ),
);

it.effect("keeps checkpointing on the worker after a full disk refused one", () => {
  const { warnings, layer: logs } = captureWarnings();
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      fullDisk.failures = 1;
    }),
    () =>
      withCheckpointClient((sql) =>
        Effect.gen(function* () {
          const worker = startedWorkers.at(-1)!;
          yield* sql`CREATE TABLE pages(payload BLOB)`;
          yield* sql`
            WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1200)
            INSERT INTO pages(payload) SELECT randomblob(4000) FROM n
          `;
          // One request is refused, the next one does the work.
          yield* checkpointWorkerReply(worker);
          yield* checkpointWorkerReply(worker);
          const wal = yield* sql<{
            readonly log: number;
            readonly checkpointed: number;
          }>`PRAGMA wal_checkpoint(NOOP)`;
          assert.isAbove(wal[0]!.log, 1000);
          assert.equal(wal[0]!.checkpointed, wal[0]!.log);
          const autocheckpoint = yield* sql<{
            readonly wal_autocheckpoint: number;
          }>`PRAGMA wal_autocheckpoint`;
          assert.equal(autocheckpoint[0]?.wal_autocheckpoint, 0);
          assert.lengthOf(warnings, 0);
        }),
      ),
    () =>
      Effect.sync(() => {
        fullDisk.failures = 0;
      }),
  ).pipe(Effect.provide(logs));
});

it.effect("hands checkpoints back to the writer when the worker stops", () =>
  withCheckpointClient((sql) =>
    Effect.gen(function* () {
      yield* Effect.promise(() => startedWorkers.at(-1)!.terminate());
      const autocheckpoint = yield* sql<{
        readonly wal_autocheckpoint: number;
      }>`PRAGMA wal_autocheckpoint`;
      assert.equal(autocheckpoint[0]?.wal_autocheckpoint, 1000);
    }),
  ),
);

it.effect("warns once and hands checkpoints back when the worker fails at startup", () => {
  const { warnings, layer: logs } = captureWarnings();
  const reason = "SQLite 3.50.4 has no NOOP checkpoint";
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      failingWorkers.message = reason;
    }),
    () =>
      withCheckpointClient((sql) =>
        Effect.gen(function* () {
          const worker = startedWorkers.at(-1)!;
          // threadId is -1 once the worker has exited and the client has seen "error" and "exit".
          if (worker.threadId !== -1) {
            yield* Effect.promise(() => new Promise((resolve) => worker.once("exit", resolve)));
          }
          const autocheckpoint = yield* sql<{
            readonly wal_autocheckpoint: number;
          }>`PRAGMA wal_autocheckpoint`;
          assert.equal(autocheckpoint[0]?.wal_autocheckpoint, 1000);
          assert.deepEqual(warnings, [
            [
              "SQLite checkpoint worker unavailable; checkpoints run on the main connection",
              { reason },
            ],
          ]);
        }),
      ),
    () =>
      Effect.sync(() => {
        failingWorkers.message = undefined;
      }),
  ).pipe(Effect.provide(logs));
});

it.effect("does not warn when the client stops its checkpoint worker", () => {
  const { warnings, layer: logs } = captureWarnings();
  return Effect.gen(function* () {
    yield* withCheckpointClient(() => Effect.void);
    assert.lengthOf(warnings, 0);
  }).pipe(Effect.provide(logs));
});

it("keeps only the slowest statement over the threshold until taken", () => {
  SqliteClient.takeSlowestStatement();
  SqliteClient.noteStatementTime({ sourceSQL: "SELECT 1" }, SqliteClient.SLOW_STATEMENT_MS - 1);
  assert.isUndefined(SqliteClient.takeSlowestStatement());
  SqliteClient.noteStatementTime({ sourceSQL: "SELECT slow" }, 300);
  SqliteClient.noteStatementTime({ sourceSQL: "SELECT slower" }, 900);
  SqliteClient.noteStatementTime({ sourceSQL: "SELECT less" }, 400);
  assert.deepEqual(SqliteClient.takeSlowestStatement(), { ms: 900, sql: "SELECT slower" });
  assert.isUndefined(SqliteClient.takeSlowestStatement());
});

it("never keeps literal values in recorded statement text", () => {
  assert.equal(
    SqliteClient.redactStatement(
      `SELECT *\n  FROM "orchestration_v2_turns"\n  WHERE body = 'it''s private' AND id = 123456 AND n < 999 AND v2024 = ?`,
    ),
    `SELECT * FROM "orchestration_v2_turns" WHERE body = ? AND id = ? AND n < 999 AND v2024 = ?`,
  );
  assert.equal(SqliteClient.redactStatement("SELECT 'cut off secret"), "SELECT ?");
  assert.lengthOf(SqliteClient.redactStatement(`SELECT ${"x, ".repeat(200)}1`), 160);
});

it.effect("records a slow statement on the main-thread connection", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    SqliteClient.takeSlowestStatement();
    // Two million rows took over 1 s under load and 150 ms on an idle machine, so the
    // work grows until one statement is slow whatever the machine is doing.
    let slowest = SqliteClient.takeSlowestStatement();
    for (let rows = 2_000_000; slowest === undefined && rows <= 512_000_000; rows *= 4) {
      yield* sql.unsafe(
        `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ${rows}) SELECT count(*) AS n FROM c`,
      );
      slowest = SqliteClient.takeSlowestStatement();
    }
    assert.isAtLeast(slowest?.ms ?? 0, SqliteClient.SLOW_STATEMENT_MS);
    assert.equal(
      slowest?.sql,
      "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ?) SELECT count(*) AS n FROM c",
    );
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

const asSqlError = (cause: unknown) => cause as SqlError.SqlError;
const addName = (db: SqliteClient.DirectSql, name: string) =>
  db.run("INSERT INTO names VALUES (?)", name).changes;
const withNames = <A, E>(
  use: (
    sql: SqlClient.SqlClient,
    names: Effect.Effect<ReadonlyArray<string>, SqlError.SqlError>,
  ) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE names(name TEXT NOT NULL UNIQUE)`;
    const names = Effect.map(sql<{ name: string }>`SELECT name FROM names ORDER BY rowid`, (rows) =>
      rows.map((row) => row.name),
    );
    return yield* use(sql, names);
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" })));

it.effect("direct statements belong to the transaction around them", () =>
  withNames((sql, names) =>
    Effect.gen(function* () {
      const add = (name: string) =>
        SqliteClient.direct(
          sql,
          (db) => {
            addName(db, name);
            return db.get<{ n: number }>("SELECT count(*) AS n FROM names")?.n;
          },
          asSqlError,
        );
      assert.equal(yield* sql.withTransaction(add("kept")), 1);
      yield* sql
        .withTransaction(
          add("undone").pipe(
            Effect.tap((count) => Effect.sync(() => assert.equal(count, 2))),
            Effect.andThen(Effect.fail("undo")),
          ),
        )
        .pipe(Effect.flip);
      assert.deepEqual(yield* names, ["kept"]);
    }),
  ),
);

it.effect("direct statements outside a transaction wait for the one that is open", () =>
  withNames((sql, names) =>
    Effect.gen(function* () {
      const open = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const owner = yield* sql
        .withTransaction(
          Deferred.succeed(open, undefined).pipe(
            Effect.andThen(Deferred.await(finish)),
            Effect.andThen(sql`INSERT INTO names VALUES ('first')`),
            Effect.andThen(Effect.fail("undo")),
          ),
        )
        .pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(open);
      const adding = yield* SqliteClient.direct(
        sql,
        (db) => addName(db, "second"),
        asSqlError,
      ).pipe(Effect.forkChild({ startImmediately: true }));
      assert.isUndefined(adding.pollUnsafe());
      yield* Deferred.succeed(finish, undefined);
      yield* Fiber.join(owner);
      assert.equal(yield* Fiber.join(adding), 1);
      // Not undone with the transaction it waited for.
      assert.deepEqual(yield* names, ["second"]);
    }),
  ),
);

it.effect("a failed direct statement stops the work and fails with its SqlError", () =>
  withNames((sql, names) =>
    Effect.gen(function* () {
      let reached = false;
      const error = yield* sql
        .withTransaction(
          SqliteClient.direct(
            sql,
            (db) => {
              addName(db, "twice");
              addName(db, "twice");
              reached = true;
            },
            asSqlError,
          ),
        )
        .pipe(Effect.flip);
      assert.isFalse(reached);
      assert.isTrue(SqlError.isSqlError(error));
      const missing = yield* SqliteClient.direct(
        sql,
        (db) => db.get("SELECT * FROM no_such_table"),
        asSqlError,
      ).pipe(Effect.flip);
      assert.include(missing.message, "prepare");
      assert.deepEqual(yield* names, []);
    }),
  ),
);

it.effect.each(["run", "get"] as const)(
  "a direct write outside a transaction starts a checkpoint when one is due (%s)",
  (method) =>
    withCheckpointClient(
      (sql) =>
        Effect.gen(function* () {
          const worker = startedWorkers.at(-1)!;
          // A barrier would request a checkpoint itself, masking a missed wake from the direct write.
          const replies = yield* Queue.unbounded<void>();
          worker.on("message", () => Queue.offerUnsafe(replies, undefined));
          yield* sql`CREATE TABLE pages(payload BLOB)`;
          yield* Queue.take(replies);
          yield* SqliteClient.direct(
            sql,
            (db) =>
              void db[method](`
            WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1200)
            INSERT INTO pages(payload) SELECT randomblob(4000) FROM n
            ${method === "get" ? "RETURNING rowid" : ""}
          `),
            asSqlError,
          );
          yield* Queue.take(replies);
          const wal = yield* sql<{
            readonly log: number;
            readonly checkpointed: number;
          }>`PRAGMA wal_checkpoint(NOOP)`;
          assert.isAbove(wal[0]!.log, 1000);
          assert.equal(wal[0]!.checkpointed, wal[0]!.log);
        }),
      // The worker may open a new database before the writer switches it to WAL.
      { workerFirst: true },
    ),
);

it.live("direct statements use the writer inside a read-only effect", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const filename = `${yield* fs.makeTempDirectoryScoped()}/direct.sqlite`;
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE TABLE names(name TEXT NOT NULL UNIQUE)`;
      const added = SqliteClient.direct(sql, (db) => addName(db, "one"), asSqlError);
      assert.equal(yield* SqliteClient.readOnly(added), 1);
    }).pipe(
      Effect.provide(SqliteClient.layer({ filename, readerWorker: true, checkpointWorker: true })),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live.each(["wal", "delete"])(
  "a read-only client with workers never opens the file on this thread (%s)",
  (mode) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const filename = `${directory}/another-program.db`;
      const program = new NodeSqlite.DatabaseSync(filename);
      program.exec(`PRAGMA journal_mode = ${mode}; CREATE TABLE entries(name TEXT NOT NULL);
        INSERT INTO entries VALUES ('first')`);
      program.close();
      openedHere.length = 0;

      const read = (file: string) =>
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          return {
            marked: yield* countEntries(sql).pipe(SqliteClient.readOnly),
            unmarked: yield* sql.withTransaction(countEntries(sql)),
          };
        }).pipe(
          Effect.provide(
            SqliteClient.layer({ filename: file, readonly: true, readerWorker: true }),
          ),
        );
      assert.deepEqual(yield* read(filename), { marked: 1, unmarked: 1 });
      const missing = yield* Effect.flip(read(`${directory}/missing.db`));
      assert.equal(missing._tag, "SqlError");
      assert.include(String(missing.reason.cause), "unable to open database file");
      assert.deepEqual(openedHere, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("rows keep their form when the same SQL is read as rows and as values at once", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const read = sql`SELECT 1 AS one`;
    const [rows] = yield* Effect.all(
      [
        Effect.forEach(Arr.range(1, 200), () => read),
        Effect.forEach(Arr.range(1, 200), () => read.values),
      ],
      { concurrency: 2 },
    ).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 7));
    assert.deepEqual(
      rows,
      Arr.makeBy(200, () => [{ one: 1 }]),
    );
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("a single write never lands inside somebody else's open transaction", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TABLE kept (id INTEGER PRIMARY KEY)`;
    yield* sql`CREATE TABLE undone (id INTEGER PRIMARY KEY)`;
    const total = 200;
    // Every few steps the scheduler lets another fiber go first, wherever that falls.
    const writer = yield* Effect.forEach(
      Arr.range(1, total),
      (id) => sql`INSERT INTO kept (id) VALUES (${id})`,
      { discard: true },
    ).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, 7), Effect.forkChild);
    const undoing = yield* Effect.forEach(
      Arr.range(1, total),
      (id) =>
        sql
          .withTransaction(
            sql`INSERT INTO undone (id) VALUES (${id})`.pipe(
              Effect.andThen(Effect.yieldNow),
              Effect.andThen(Effect.fail("undo" as const)),
            ),
          )
          .pipe(Effect.ignore),
      { discard: true },
    ).pipe(Effect.forkChild);
    yield* Fiber.join(writer);
    yield* Fiber.join(undoing);
    assert.deepEqual(yield* sql`SELECT COUNT(*) AS count FROM kept`, [{ count: total }]);
  }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:" }))),
);
