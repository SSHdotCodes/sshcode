/**
 * Port of `@effect/sql-sqlite-node` that uses the native `node:sqlite`
 * bindings instead of `better-sqlite3`.
 *
 * @module SqliteClient
 */
import * as NodeSqlite from "node:sqlite";
import * as NodeWorkerThreads from "node:worker_threads";

import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import { identity } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Context from "effect/Context";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as Reactivity from "effect/reactivity/Reactivity";
import * as Client from "effect/sql/SqlClient";
import type { Connection } from "effect/sql/SqlConnection";
import { SqlError, classifySqliteError } from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";

const ATTR_DB_SYSTEM_NAME = "db.system.name";

export interface SqliteClientConfig {
  readonly filename: string;
  readonly readonly?: boolean | undefined;
  readonly allowExtension?: boolean | undefined;
  readonly prepareCacheSize?: number | undefined;
  readonly prepareCacheTTL?: Duration.Input | undefined;
  readonly spanAttributes?: Record<string, unknown> | undefined;
  readonly transformResultNames?: ((str: string) => string) | undefined;
  readonly transformQueryNames?: ((str: string) => string) | undefined;
  /**
   * Run transactions marked with `readOnly` on read-only connections in worker
   * threads, so long reads block neither the event loop, writes, nor other
   * concurrent reads. Ignored for in-memory databases, which a second
   * connection cannot share. With `readonly` the workers do all reads and the
   * main thread never opens the file, for databases that belong to others.
   */
  readonly readerWorker?: boolean | undefined;
  /**
   * Maximum number of concurrent read-only WAL worker connections when
   * `readerWorker` is enabled. Extra workers start lazily only when existing
   * readers are busy. Default 3.
   */
  readonly readerPoolSize?: number | undefined;
  /** How long a reader worker may take to open the database before reads use the writer. Default 10 seconds. */
  readonly readerStartupTimeout?: Duration.Input | undefined;
  /**
   * Run WAL checkpoints on a read-write connection in a worker thread, so
   * copying pages into the database and syncing it never block the event loop.
   * Ignored for in-memory databases.
   */
  readonly checkpointWorker?: boolean | undefined;
  /** Gets the writer's database right after it opened, before anything else uses it. */
  readonly onOpen?: ((database: NodeSqlite.DatabaseSync) => void) | undefined;
}

/**
 * Set by `readOnly`. A top-level transaction started while it is true runs on
 * the reader worker when the client has one, and on the writer otherwise.
 */
const ReadOnly = Context.Reference<boolean>("@t3tools/shared/nodeSqliteClient/ReadOnly", {
  defaultValue: () => false,
});

/**
 * Marks the SQL in `effect` as read-only. Wrap the whole transaction, as in
 * `sql.withTransaction(reads).pipe(readOnly)`. Inside an open write
 * transaction the reads keep using the writer, and a write attempted on the
 * reader fails with "attempt to write a readonly database".
 */
export const readOnly = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.provideService(effect, ReadOnly, true);

/**
 * Runs reads that need nothing from each other. A reader worker is asked all of them at once and
 * answers in order, so on a busy server they wait for the event loop once instead of once each.
 * The writer answers in place and would gain nothing, so there they run one after the other.
 */
export const readTogether = <
  const Reads extends
    | ReadonlyArray<Effect.Effect<any, any, any>>
    | Readonly<Record<string, Effect.Effect<any, any, any>>>,
>(
  reads: Reads,
): Effect.All.Return<Reads, { readonly concurrency: "unbounded" }> =>
  Effect.withFiber((fiber) =>
    Effect.all(reads as ReadonlyArray<Effect.Effect<unknown>>, {
      concurrency: Context.get(fiber.context, ReadOnly) ? "unbounded" : 1,
    }),
  ) as unknown as Effect.All.Return<Reads, { readonly concurrency: "unbounded" }>;

/** The ids an earlier read found, where a statement's parameter stands. */
class IdsOf {
  readonly read: Kept;
  readonly column: string;
  constructor(read: Kept, column: string) {
    this.read = read;
    this.column = column;
  }
}

/** Set by `keepRows`. The writer notes the rows here; a reader worker keeps them itself. */
interface Kept {
  readonly id: number;
  rows?: ReadonlyArray<Readonly<Record<string, unknown>>>;
}
const KeepRows = Context.Reference<Kept | undefined>("@t3tools/shared/nodeSqliteClient/KeepRows", {
  defaultValue: () => undefined,
});
let nextKeptId = 0;

/**
 * Lets reads of one `readTogether` build on each other. `ids(column)` is a parameter for
 * `json_each(?)` with what `read` found in that column, each value once and in order, without
 * NULLs. The reader worker fills it in itself, so what needs the ids does not wait for an answer
 * with them first. Pass `read`, one statement, in front of what uses its ids, in one transaction.
 */
export const keepRows = <A, E, R>(read: Effect.Effect<A, E, R>) => {
  const kept: Kept = { id: nextKeptId++ };
  return {
    read: Effect.provideService(read, KeepRows, kept),
    // Statements take plain values only as far as the types know.
    ids: (column: string) => new IdsOf(kept, column) as unknown as string,
  };
};

const NO_KEPT_ROWS = "The read these ids come from has not run in this transaction";

const withIds = (params: ReadonlyArray<unknown>): ReadonlyArray<unknown> =>
  params.some((param) => param instanceof IdsOf)
    ? params.map((param) => {
        if (!(param instanceof IdsOf)) return param;
        if (param.read.rows === undefined) throw new Error(NO_KEPT_ROWS);
        const ids = new Set(param.read.rows.map((row) => row[param.column]));
        ids.delete(null);
        return JSON.stringify([...ids]);
      })
    : params;

/** Set by `backgroundRead`. */
const BackgroundRead = Context.Reference<boolean>(
  "@t3tools/shared/nodeSqliteClient/BackgroundRead",
  { defaultValue: () => false },
);

/**
 * `readOnly` for reads nobody is waiting for, such as periodic sweeps. They
 * go behind every other read and never take the last `FOREGROUND_READERS`
 * workers, so a slow sweep cannot hold up a chat being opened or started.
 */
export const backgroundRead = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.provideService(readOnly(effect), BackgroundRead, true);

/**
 * Statements as plain calls. Each stays prepared under its text, so pass fixed SQL with `?` for
 * every value. A failed statement throws its `SqlError`.
 */
export interface DirectSql {
  readonly run: (
    sql: string,
    ...params: ReadonlyArray<NodeSqlite.SQLInputValue>
  ) => { readonly changes: number; readonly insertedRowId: number };
  /** The first row, if there is one. */
  readonly get: <Row extends object>(
    sql: string,
    ...params: ReadonlyArray<NodeSqlite.SQLInputValue>
  ) => Row | undefined;
}

/**
 * An Effect function together with the plain code that does the same inside a direct write, and
 * throws what the Effect would fail with. They belong together: a caller that replaces the
 * function, as tests do to make it fail, must not have the plain form go around it.
 */
export type WithDirect<F, Now> = F & { readonly now?: Now };
export const withDirect = <F extends (...args: never) => unknown, Now>(
  run: F,
  now: Now,
): WithDirect<F, Now> => Object.assign(run, { now });

/** A connection that also runs plain statements: the writer. */
interface DirectConnection extends Connection {
  readonly direct?: DirectSql;
}

/**
 * Runs `work` on the writer without a fiber step per statement. For writes made of many small
 * statements, where those steps cost as much as SQLite itself. Inside a transaction `work` is
 * part of it. Outside one it waits for its turn, and each statement commits by itself. Whatever
 * `work` throws goes through `wordError`. Nothing else runs until `work` returns: keep it short.
 */
export const direct = <A, E>(
  sql: Client.SqlClient,
  work: (db: DirectSql) => A,
  wordError: (cause: unknown) => E,
): Effect.Effect<A, E> => {
  const runOn = (connection: DirectConnection) =>
    Effect.suspend((): Effect.Effect<A, E> => {
      if (connection.direct === undefined) {
        return Effect.fail(wordError(new Error("Direct statements need the writer connection.")));
      }
      try {
        return Effect.succeed(work(connection.direct));
      } catch (cause) {
        return Effect.fail(wordError(cause));
      }
    });
  return Effect.withFiber((fiber) => {
    const transaction = Context.getOption(fiber.context, sql.transactionService);
    return Option.isSome(transaction)
      ? runOn(transaction.value[0])
      : Effect.scoped(
          // `readOnly` around it would hand out a reader, which takes no plain statements.
          Effect.flatMap(
            Effect.provideService(Effect.mapError(sql.reserve, wordError), ReadOnly, false),
            runOn,
          ),
        );
  });
};

/**
 * Which connection ran the SQL, and how long it waited for that connection's
 * lock. The wait is time queued behind other SQL, not time the event loop was
 * blocked.
 */
interface Acquired {
  readonly connection: "writer" | "reader";
  readonly lockWaitMs: number;
}

const annotateAcquired = (span: Tracer.AnySpan | undefined, acquired: Acquired | undefined) => {
  if (span?._tag !== "Span" || acquired === undefined) return;
  span.attribute("db.connection", acquired.connection);
  span.attribute("db.lock_wait_ms", acquired.lockWaitMs);
};

/**
 * How a transaction waits for the writer. The caller's own rule applies by default. One that must
 * not be stopped once it has begun, but may give up before, passes its `restore`.
 */
export const WriterWait = Context.Reference<
  (<A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>) | undefined
>("@t3tools/shared/nodeSqliteClient/WriterWait", { defaultValue: () => undefined });

/**
 * Provided by the client's `withTransaction`. Effect acquires a transaction's
 * connection before it makes the `sql.transaction` span current, so the acquire
 * leaves its result here and the transaction body puts it on the span.
 */
const TransactionAcquire = Context.Reference<{ acquired?: Acquired } | undefined>(
  "@t3tools/shared/nodeSqliteClient/TransactionAcquire",
  { defaultValue: () => undefined },
);

export class UnsupportedNodeSqliteVersionError extends Schema.TaggedError<UnsupportedNodeSqliteVersionError>()(
  "UnsupportedNodeSqliteVersionError",
  {
    nodeVersion: Schema.String,
    requirement: Schema.String,
  },
) {
  override get message(): string {
    return `Node.js ${this.nodeVersion} is missing required node:sqlite APIs. Upgrade to ${this.requirement}.`;
  }
}

export class UnsupportedNodeSqliteOperationError extends Schema.TaggedError<UnsupportedNodeSqliteOperationError>()(
  "UnsupportedNodeSqliteOperationError",
  {},
) {
  override get message(): string {
    return "Node SQLite does not support executeStream.";
  }
}

/**
 * Verify that the current Node.js version includes the `node:sqlite` APIs
 * used by `NodeSqliteClient` — specifically `StatementSync.columns()` (added
 * in Node 22.16.0 / 23.11.0).
 *
 * @see https://github.com/nodejs/node/pull/57490
 */
const checkNodeSqliteCompat = () => {
  const parts = process.versions.node.split(".").map(Number);
  const major = parts[0] ?? 0;
  const minor = parts[1] ?? 0;
  const supported = (major === 22 && minor >= 16) || (major === 23 && minor >= 11) || major >= 24;

  if (!supported) {
    return Effect.die(
      new UnsupportedNodeSqliteVersionError({
        nodeVersion: process.versions.node,
        requirement: "Node.js >=22.16, >=23.11, or >=24",
      }),
    );
  }
  return Effect.void;
};

/**
 * `node:sqlite` reports the SQLite result code as `errcode`, while
 * `classifySqliteError` reads `errno`. Copy it across so busy, locked and
 * constraint failures get their own reasons instead of `UnknownError`.
 */
const classifyError = (cause: unknown, message: string, operation: string) => {
  if (
    Predicate.hasProperty(cause, "errcode") &&
    typeof cause.errcode === "number" &&
    !Predicate.hasProperty(cause, "errno")
  ) {
    Object.assign(cause, { errno: cause.errcode });
  }
  return classifySqliteError(cause, { message, operation });
};

/**
 * SQLite keeps its copy of a statement's text and blob parameters until the
 * statement is bound again or finalized, and `node:sqlite` cannot clear them.
 * A cached statement would hold its last payload for as long as it stays
 * cached, so executions binding more than this many string code units and
 * blob bytes, or a named parameter behind a getter, get a throwaway statement
 * instead.
 */
const LARGE_BINDING_SIZE = 64 * 1024;

// `node:sqlite` binds buffer views as blobs, but not raw ArrayBuffers.
const isBlob = (value: unknown): value is ArrayBufferView => ArrayBuffer.isView(value);

const bindingSize = (value: unknown): number => {
  if (typeof value === "string") {
    return value.length;
  }
  return isBlob(value) ? value.byteLength : 0;
};

/** A synchronous statement this slow blocked the event loop worth naming. */
export const SLOW_STATEMENT_MS = 250;

/** The slowest blocking statement since the last take: time and redacted text. */
export interface SlowStatement {
  readonly ms: number;
  readonly sql: string;
}

let slowestStatement: SlowStatement | undefined;

/**
 * Statement text safe to record: whitespace collapsed, string literals and
 * numbers over 3 digits replaced by `?`, at most 160 characters. Statements
 * bind their values, so this only guards against values inlined in SQL.
 */
export const redactStatement = (sql: string): string =>
  sql
    .replace(/\s+/g, " ")
    .trim()
    // An unterminated literal runs to the end, so a cut never leaks its tail.
    .replace(/'(?:[^']|'')*(?:'|$)/g, "?")
    .replace(/\b\d{4,}(?:\.\d+)?\b/g, "?")
    .slice(0, 160);

/**
 * Records a main-thread statement's wall time. Allocates only for a statement
 * slower than SLOW_STATEMENT_MS and slower than the one already held.
 */
export const noteStatementTime = (statement: { readonly sourceSQL: string }, ms: number) => {
  if (ms < SLOW_STATEMENT_MS || (slowestStatement !== undefined && ms <= slowestStatement.ms))
    return;
  slowestStatement = { ms, sql: redactStatement(statement.sourceSQL) };
};

/**
 * Hands over the slowest statement that ran on the main thread since the
 * previous call, so the event loop monitor can name the query behind a stall.
 */
export const takeSlowestStatement = (): SlowStatement | undefined => {
  const taken = slowestStatement;
  slowestStatement = undefined;
  return taken;
};

const hasLargeBinding = (params: ReadonlyArray<unknown>): boolean => {
  try {
    let size = 0;
    for (const param of params) {
      if (
        (typeof param === "object" || typeof param === "function") &&
        param !== null &&
        !isBlob(param)
      ) {
        // `node:sqlite` takes named parameters as one object, callable or not.
        // Read data properties only: calling a getter here would run it twice.
        for (const property of Object.values(Object.getOwnPropertyDescriptors(param))) {
          if (!property.enumerable) continue;
          if (!("value" in property)) return true;
          size += bindingSize(property.value);
        }
      } else {
        size += bindingSize(param);
      }
    }
    return size > LARGE_BINDING_SIZE;
  } catch {
    // A parameter that cannot be measured is left for the statement to report.
    return true;
  }
};

// Evaluated source instead of a worker file, so the reader also starts from
// bundles and single-executable builds that have no module file on disk.
const readerWorkerSource = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
let db;
try {
  // A read-only open cannot be undone by SQL, unlike PRAGMA query_only.
  const next = new DatabaseSync(workerData.filename, {
    readOnly: true,
    allowExtension: workerData.allowExtension,
  });
  next.exec("PRAGMA busy_timeout = 5000;");
  // Without WAL a reader's shared lock blocks the writer's commits, so refuse.
  const mode = String(next.prepare("PRAGMA journal_mode").get().journal_mode).toLowerCase();
  if (mode !== "wal" && !workerData.anyJournalMode) throw new Error("database uses journal_mode " + mode + ", not wal");
  db = next;
  parentPort.postMessage({ type: "ready" });
} catch (error) {
  parentPort.postMessage({ type: "unavailable", message: String(error && error.message ? error.message : error) });
}
const statements = new Map();
const prepare = (sql, cached) => {
  if (!cached) return { statement: db.prepare(sql) };
  const entry = statements.get(sql) ?? { statement: db.prepare(sql) };
  statements.delete(sql);
  if (statements.size >= workerData.prepareCacheSize) statements.delete(statements.keys().next().value);
  statements.set(sql, entry);
  return entry;
};
// Why the BEGIN nobody waited for was refused. What follows it must not run outside a snapshot.
let refused;
// The rows of reads that later ones of the same transaction build on.
const kept = new Map();
const idsOf = ({ read, column }) => {
  const rows = kept.get(read.id);
  if (rows === undefined) throw new Error(${JSON.stringify(NO_KEPT_ROWS)});
  const ids = new Set(rows.map((row) => row[column]));
  ids.delete(null);
  return JSON.stringify([...ids]);
};
parentPort.on("message", ({ id, sql, params, idsAt, keep, cached, values, raw, safeIntegers, canceled, unanswered, endsTransaction }) => {
  if (unanswered) {
    refused = undefined;
    kept.clear();
    try {
      db.exec(sql);
    } catch (error) {
      if (!endsTransaction) refused = error;
      else try { db.exec("ROLLBACK"); } catch {}
    }
    return;
  }
  // A savepoint's rollback would be inside the transaction, which goes on.
  const rollsBack = endsTransaction && /^\\s*ROLLBACK\\s*$/i.test(sql);
  if (rollsBack) kept.clear();
  let operation = "open";
  try {
    if (db === undefined) throw new Error("database reader is unavailable");
    if (refused !== undefined) {
      operation = "execute";
      if (!endsTransaction) throw refused;
      // The transaction that never began is over.
      if (rollsBack) refused = undefined;
      parentPort.postMessage({ id, rows: [] });
      return;
    }
    operation = "prepare";
    const entry = prepare(sql, cached);
    const { statement } = entry;
    operation = "execute";
    statement.setReadBigInts(safeIntegers);
    entry.hasRows ??= statement.columns().length > 0;
    if (entry.hasRows) {
      // An aggregate can scan the entire table before producing its first row.
      if (Atomics.load(canceled, 0)) {
        parentPort.postMessage({ id, rows: [] });
        return;
      }
      statement.setReturnArrays(values);
      for (const at of idsAt) {
        params[at] = idsOf(params[at]);
        // A statement holds on to its last parameters, however large.
        if (params[at].length > ${LARGE_BINDING_SIZE}) statements.delete(sql);
      }
      const rows = statement.all(...params);
      if (keep !== undefined) kept.set(keep, rows);
      parentPort.postMessage({ id, rows });
    } else {
      const result = statement.run(...params);
      parentPort.postMessage({ id, rows: raw ? result : [] });
    }
  } catch (error) {
    parentPort.postMessage({
      id,
      error: {
        operation,
        message: String(error && error.message ? error.message : error),
        code: error && error.code,
        errcode: error && error.errcode,
        errstr: error && error.errstr,
      },
    });
  }
});
`;

interface ReaderRequest {
  readonly sql: string;
  readonly params: ReadonlyArray<unknown>;
  readonly cached: boolean;
  readonly values: boolean;
  readonly raw: boolean;
}

type ReaderStartup =
  | { readonly type: "ready" }
  | { readonly type: "unavailable"; readonly message: string };

type ReaderReply =
  | { readonly id: number; readonly rows: ReadonlyArray<any> }
  | {
      readonly id: number;
      readonly error: {
        readonly operation: "open" | "prepare" | "execute";
        readonly message: string;
        readonly code?: unknown;
        readonly errcode?: unknown;
        readonly errstr?: unknown;
      };
    };

const readerFailureMessages = {
  open: "Failed to open database",
  prepare: "Failed to prepare statement",
  execute: "Failed to execute statement",
} as const;

const failed = (cause: unknown, message: string, operation: string) =>
  new SqlError({ reason: classifyError(cause, message, operation) });

// COMMIT, ROLLBACK and ROLLBACK TO SAVEPOINT. On a reader they change nothing,
// so they succeed once the worker is gone instead of failing the cleanup.
const endsReadTransaction = (sql: string) => /^\s*ROLLBACK\b|^\s*COMMIT\b/i.test(sql);

/**
 * One connection's lock, taken in arrival order. Effect's Semaphore wakes a
 * waiter on a later tick, so a fiber that frees it and reads again at once
 * takes it first, and a loop of reads kept every queued read waiting until the
 * loop ended. Here a free lock goes to the oldest waiter.
 */
interface ConnectionLock {
  /** Takes the lock when it is free and nobody is waiting for it. */
  readonly takeIfAvailable: () => boolean;
  /**
   * Waits for the lock behind earlier waiters, then takes it. Run it where a
   * taken lock cannot be interrupted, with `restore` for the wait alone.
   */
  readonly take: (
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
  ) => Effect.Effect<void>;
  readonly release: Effect.Effect<void>;
}

const makeConnectionLock = (): ConnectionLock => {
  let held = false;
  const waiting: Array<{ wake: () => void }> = [];
  const wakeFirst = () => {
    if (!held) waiting[0]?.wake();
  };
  const leave = (waiter: { wake: () => void }) => {
    const index = waiting.indexOf(waiter);
    if (index === -1) return;
    waiting.splice(index, 1);
    if (index === 0) wakeFirst();
  };
  const takeIfAvailable = () => {
    if (held || waiting.length > 0) return false;
    held = true;
    return true;
  };
  const take: ConnectionLock["take"] = (restore) =>
    Effect.suspend(() => {
      if (takeIfAvailable()) return Effect.void;
      const waiter = { wake: () => {} };
      waiting.push(waiter);
      const turn = Effect.callback<void>((resume) => {
        if (!held && waiting[0] === waiter) return resume(Effect.void);
        waiter.wake = () => resume(Effect.void);
        return Effect.sync(() => {
          waiter.wake = () => {};
        });
      });
      // Only the wait is interruptible; the lock is taken after it, so an
      // interrupted waiter only leaves the line and passes the turn on.
      const takeTurn: Effect.Effect<void> = Effect.flatMap(restore(turn), () => {
        if (held || waiting[0] !== waiter) return takeTurn;
        waiting.shift();
        held = true;
        return Effect.void;
      });
      return takeTurn.pipe(Effect.onInterrupt(() => Effect.sync(() => leave(waiter))));
    });
  return {
    takeIfAvailable,
    take,
    release: Effect.sync(() => {
      held = false;
      wakeFirst();
    }),
  };
};

const DEFAULT_READER_POOL_SIZE = 3;
const FOREGROUND_READERS = 2;

interface ReaderSlotWorker {
  readonly worker: NodeWorkerThreads.Worker;
  readonly connection: Connection;
  /** Started while no worker had shown that the database supports WAL readers. */
  readonly verifying: boolean;
  /** Resolves once startup is decided: true when this worker serves reads. */
  readonly settled: Promise<boolean>;
  phase: "starting" | "ready" | "retired";
}

interface ReaderSlot {
  held: boolean;
  instance: ReaderSlotWorker | undefined;
}

interface ReaderLease {
  readonly connection: Connection;
  readonly release: Effect.Effect<void>;
}

interface ReaderWaiter {
  wake: () => void;
}

/**
 * Pool of read-only WAL worker connections, taken in FIFO arrival order, with
 * a line of their own for background reads. The first worker verifies that the
 * database supports WAL readers; until one has,
 * only that one starts, so a database that cannot use them falls back to the
 * writer after one attempt and one warning. Extra workers (up to
 * `readerPoolSize`) start only when every ready worker is busy.
 *
 * Every worker's startup is settled in one place, with the startup deadline: a
 * worker that reports unavailable, misses the deadline or exits is terminated
 * and its slot cleared. When no worker is ready or starting and reads are
 * queued, the pool starts one for them; if that fails, the reader turns off
 * for the life of the client and every queued read uses the writer.
 *
 * Each worker gets its own `Connection`, so a transaction stays on the worker
 * it began on: once that worker exits, its statements fail rather than
 * silently continuing outside the transaction on a replacement.
 */
const makeReaderPool = Effect.fnUntraced(function* (options: SqliteClientConfig) {
  const poolSize = Math.max(1, Math.floor(options.readerPoolSize ?? DEFAULT_READER_POOL_SIZE));
  const slots: Array<ReaderSlot> = Array.from({ length: poolSize }, () => ({
    held: false,
    instance: undefined,
  }));
  const waiting: Array<ReaderWaiter> = [];
  const waitingBackground: Array<ReaderWaiter> = [];
  const isQueued = () => waiting.length > 0 || waitingBackground.length > 0;
  const backgroundLimit = Math.max(1, poolSize - FOREGROUND_READERS);
  let heldInBackground = 0;
  const startupTimeout = Duration.fromInputUnsafe(
    options.readerStartupTimeout ?? Duration.seconds(10),
  );
  // Worker events arrive outside any fiber; this keeps the client's clock and loggers.
  const context = yield* Effect.context<never>();
  const runFork = Effect.runForkWith(context);
  const clock = Context.get(context, Clock.Clock);
  let unavailable = false;
  let unavailableReason = "";
  let closed = false;
  let verifiedReady = false;
  // After an extra worker fails to start, contention does not respawn one at once.
  let extraStartsBlockedUntil = Number.NEGATIVE_INFINITY;
  let nextRequestId = 0;

  const pickReadyIdleSlot = (): ReaderSlot | undefined =>
    slots.find((slot) => !slot.held && slot.instance?.phase === "ready");
  const isStarting = () => slots.some((slot) => slot.instance?.phase === "starting");
  const hasLiveWorker = () => slots.some((slot) => slot.instance !== undefined);
  const backgroundMayRead = () => waiting.length === 0 && heldInBackground < backgroundLimit;
  const wakeFirst = () => {
    if (pickReadyIdleSlot() === undefined) return;
    if (backgroundMayRead()) waitingBackground[0]?.wake();
    else waiting[0]?.wake();
  };
  // Woken waiters see the reader is off or closed and leave for the writer. A
  // copy, because a waiter that resumes at once removes itself from the line.
  const wakeAll = () => {
    for (const waiter of [...waiting, ...waitingBackground]) waiter.wake();
  };
  const remove = (line: Array<ReaderWaiter>, waiter: ReaderWaiter) => {
    const index = line.indexOf(waiter);
    if (index !== -1) line.splice(index, 1);
    return index;
  };
  const leave = (line: Array<ReaderWaiter>, waiter: ReaderWaiter) => {
    if (remove(line, waiter) === 0) wakeFirst();
  };
  const blockExtraStarts = () => {
    extraStartsBlockedUntil = clock.currentTimeMillisUnsafe() + Duration.toMillis(startupTimeout);
  };

  /** Terminates a worker and frees its slot for a new one. */
  const retire = (slot: ReaderSlot, instance: ReaderSlotWorker) => {
    instance.phase = "retired";
    if (slot.instance === instance) slot.instance = undefined;
    void instance.worker.terminate();
  };

  const turnOff = (reason: string) => {
    if (unavailable || closed) return;
    unavailable = true;
    unavailableReason = reason;
    verifiedReady = false;
    // Before the waiters resume, so the warning precedes their reads on the writer.
    // A read-only client has no writer: its reads fail with the reason instead.
    if (options.readonly !== true) {
      runFork(
        Effect.logWarning("SQLite reader worker unavailable; reads use the main connection", {
          reason,
        }),
      );
    }
    // Held workers finish their transaction first; release retires them.
    for (const slot of slots) {
      if (!slot.held && slot.instance !== undefined) retire(slot, slot.instance);
    }
    wakeAll();
  };

  const pickEmptySlot = (): ReaderSlot | undefined =>
    slots.find((slot) => !slot.held && slot.instance === undefined) ??
    slots.find((slot) => slot.instance === undefined);

  /**
   * With reads queued and no worker ready or starting, nothing would ever wake
   * them: start a worker that verifies the database again, or turn the reader off.
   */
  const ensureWorkerForWaiters = () => {
    if (closed || unavailable || hasLiveWorker()) return;
    verifiedReady = false;
    if (!isQueued()) return;
    const slot = pickEmptySlot();
    if (slot === undefined) return;
    try {
      startWorker(slot, true);
    } catch (cause) {
      turnOff(String(cause));
    }
  };

  const settleStartup = (
    slot: ReaderSlot,
    instance: ReaderSlotWorker,
    startup: Option.Option<ReaderStartup>,
    settle: (ready: boolean) => void,
  ) => {
    if (instance.phase !== "starting" || slot.instance !== instance) return settle(false);
    if (Option.isSome(startup) && startup.value.type === "ready") {
      if (closed || unavailable) {
        retire(slot, instance);
        return settle(false);
      }
      instance.phase = "ready";
      verifiedReady = true;
      settle(true);
      return wakeFirst();
    }
    // Unavailable, timed out, or exited before it was ready.
    retire(slot, instance);
    settle(false);
    if (closed) return;
    const reason =
      Option.isSome(startup) && startup.value.type === "unavailable"
        ? startup.value.message
        : `worker did not open the database within ${Duration.toMillis(startupTimeout)} ms`;
    if (instance.verifying || (!hasLiveWorker() && isQueued())) return turnOff(reason);
    blockExtraStarts();
    // Nobody is waiting: the next acquire verifies a new worker.
    if (!hasLiveWorker()) verifiedReady = false;
  };

  const startWorker = (slot: ReaderSlot, verifying: boolean): ReaderSlotWorker => {
    if (closed) throw new Error("database reader pool is closed");
    const worker = new NodeWorkerThreads.Worker(readerWorkerSource, {
      eval: true,
      workerData: {
        filename: options.filename,
        allowExtension: options.allowExtension ?? false,
        prepareCacheSize: options.prepareCacheSize ?? 200,
        anyJournalMode: options.readonly === true,
      },
    });
    let announce: (startup: ReaderStartup) => void = () => {};
    const started = new Promise<ReaderStartup>((resolve) => {
      announce = resolve;
    });
    let settle: (ready: boolean) => void = () => {};
    const settled = new Promise<boolean>((resolve) => {
      settle = resolve;
    });
    let stoppedMessage: string | undefined;
    const pending = new Map<
      number,
      { readonly endsTransaction: boolean; readonly resume: (reply: ReaderReply) => void }
    >();
    const stop = (message: string) => {
      stoppedMessage = message;
      // A worker still starting is settled as a failed startup by its watcher.
      announce({ type: "unavailable", message });
      if (instance.phase === "ready") {
        retire(slot, instance);
        ensureWorkerForWaiters();
      }
      for (const [id, request] of pending) {
        request.resume(
          request.endsTransaction
            ? { id, rows: [] }
            : { id, error: { operation: "execute", message } },
        );
      }
      pending.clear();
    };
    worker.on("message", (reply: ReaderReply | ReaderStartup) => {
      if ("type" in reply) {
        announce(reply);
        // An idle reader must not keep the process alive.
        if (pending.size === 0) worker.unref();
        return;
      }
      const request = pending.get(reply.id);
      if (request === undefined) return;
      pending.delete(reply.id);
      if (pending.size === 0) worker.unref();
      request.resume(reply);
    });
    worker.on("error", (cause) => stop(`Database reader failed: ${cause.message}`));
    worker.on("exit", (code) => stop(`Database reader exited with code ${code}`));

    /**
     * Asks for nothing back. Every answer of a reader waits for the event loop, 20 to 40 ms on a
     * busy server, and a read transaction's BEGIN and COMMIT say nothing its statements don't:
     * those run after a BEGIN in the same worker, and fail when it was refused.
     */
    const tell = (sql: "BEGIN" | "COMMIT") =>
      Effect.suspend(() => {
        const endsTransaction = sql === "COMMIT";
        if (stoppedMessage !== undefined && !endsTransaction) {
          return Effect.fail(
            failed(new Error(stoppedMessage), readerFailureMessages.execute, "execute"),
          );
        }
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
        worker.postMessage({ sql, unanswered: true, endsTransaction });
        return Effect.succeed([]);
      });

    const request = (input: ReaderRequest) =>
      Effect.withFiber<ReadonlyArray<any>, SqlError>((fiber) => {
        const endsTransaction = endsReadTransaction(input.sql);
        if (stoppedMessage !== undefined) {
          return endsTransaction
            ? Effect.succeed([])
            : Effect.fail(
                failed(new Error(stoppedMessage), readerFailureMessages.execute, "execute"),
              );
        }
        const safeIntegers = Boolean(Context.get(fiber.context, Client.SafeIntegers));
        return Effect.callback<ReadonlyArray<any>, SqlError>((resume) => {
          const id = nextRequestId++;
          pending.set(id, {
            endsTransaction,
            resume: (reply) => {
              if ("rows" in reply) {
                resume(Effect.succeed(reply.rows));
                return;
              }
              const { operation, message, ...codes } = reply.error;
              resume(
                Effect.fail(
                  failed(
                    Object.assign(new Error(message), codes),
                    readerFailureMessages[operation],
                    operation,
                  ),
                ),
              );
            },
          });
          if (pending.size === 1) worker.ref();
          const idsAt = input.params.flatMap((param, at) => (param instanceof IdsOf ? [at] : []));
          // The worker's statement cache would pin large parameters the same way.
          const cached = input.cached && !hasLargeBinding(input.params);
          const canceled = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
          const keep = Context.get(fiber.context, KeepRows)?.id;
          const message = { id, safeIntegers, ...input, idsAt, keep, cached, canceled };
          // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
          worker.postMessage({ ...message, endsTransaction });
          return Effect.sync(() => {
            Atomics.store(canceled, 0, 1);
          });
        });
      });

    const connection = identity<Connection>({
      execute(sql, params, rowTransform) {
        const effect = request({ sql, params, cached: true, values: false, raw: false });
        return rowTransform ? Effect.map(effect, rowTransform) : effect;
      },
      executeRaw(sql, params) {
        return request({ sql, params, cached: true, values: false, raw: true });
      },
      executeValues(sql, params) {
        return request({ sql, params, cached: true, values: true, raw: false });
      },
      executeValuesUnprepared(sql, params) {
        return request({ sql, params: params ?? [], cached: false, values: true, raw: false });
      },
      executeUnprepared(sql, params, rowTransform) {
        // A read-only connection rejects BEGIN IMMEDIATE and BEGIN EXCLUSIVE,
        // and a deferred BEGIN is all a read snapshot needs.
        if (/^\s*BEGIN\b/i.test(sql)) return tell("BEGIN");
        if (/^\s*COMMIT\s*$/i.test(sql)) return tell("COMMIT");
        // A ROLLBACK waits: after a cancelled read the worker can still be in that statement.
        const effect = request({
          sql,
          params: params ?? [],
          cached: false,
          values: false,
          raw: false,
        });
        return rowTransform ? Effect.map(effect, rowTransform) : effect;
      },
      executeStream(_sql, _params) {
        return Stream.die(new UnsupportedNodeSqliteOperationError());
      },
    });
    const instance: ReaderSlotWorker = {
      worker,
      connection,
      verifying,
      settled,
      phase: "starting",
    };
    slot.instance = instance;
    // The deadline runs whether or not anyone waits, so a stuck start never
    // holds its slot, or blocks other starts, for good.
    runFork(
      Effect.timeoutOption(
        Effect.promise(() => started),
        startupTimeout,
      ).pipe(
        Effect.flatMap((startup) =>
          Effect.sync(() => settleStartup(slot, instance, startup, settle)),
        ),
      ),
    );
    return instance;
  };

  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      closed = true;
      const workers = slots.flatMap((slot) => {
        const instance = slot.instance;
        if (instance === undefined) return [];
        instance.phase = "retired";
        slot.instance = undefined;
        return [instance.worker];
      });
      wakeAll();
      await Promise.all(workers.map((worker) => worker.terminate()));
    }),
  );

  /**
   * Whether reads can use the pool, waiting for a worker to verify WAL readers
   * when none has yet (concurrent first callers share one start). False means
   * reads use the writer.
   */
  const ensureAvailable: Effect.Effect<boolean> = Effect.suspend(() => {
    if (unavailable || closed) return Effect.succeed(false);
    if (verifiedReady) return Effect.succeed(true);
    let verifier = slots.find(
      (slot) => slot.instance?.verifying === true && slot.instance.phase === "starting",
    )?.instance;
    if (verifier === undefined) {
      const slot = pickEmptySlot();
      if (slot === undefined) return Effect.succeed(false);
      try {
        verifier = startWorker(slot, true);
      } catch (cause) {
        turnOff(String(cause));
        return Effect.succeed(false);
      }
    }
    const { settled } = verifier;
    // SqlClient acquires transaction connections uninterruptibly. Waiting for the
    // worker happens before any lock is taken, so let a cancelled request leave.
    return Effect.interruptible(Effect.promise(() => settled));
  });

  const maybeWarmExtraSlot = () => {
    if (closed || unavailable || !verifiedReady || isStarting()) return;
    if (clock.currentTimeMillisUnsafe() < extraStartsBlockedUntil) return;
    const emptySlot = slots.find((slot) => !slot.held && slot.instance === undefined);
    if (emptySlot === undefined) return;
    try {
      startWorker(emptySlot, false);
    } catch {
      // Existing ready workers keep serving reads.
      blockExtraStarts();
    }
  };

  const lease = (
    slot: ReaderSlot,
    instance: ReaderSlotWorker,
    background: boolean,
  ): ReaderLease => {
    slot.held = true;
    if (background) heldInBackground += 1;
    let released = false;
    return {
      connection: instance.connection,
      release: Effect.sync(() => {
        if (released) return;
        released = true;
        slot.held = false;
        if (background) heldInBackground -= 1;
        if ((unavailable || closed) && slot.instance === instance) retire(slot, instance);
        wakeFirst();
      }),
    };
  };

  /** Takes a ready idle reader when nobody is waiting ahead of this caller. */
  const takeSlotIfAvailable = (background: boolean): ReaderLease | undefined => {
    if (unavailable || closed || waiting.length > 0) return undefined;
    if (background && (waitingBackground.length > 0 || !backgroundMayRead())) return undefined;
    const slot = pickReadyIdleSlot();
    return slot?.instance === undefined ? undefined : lease(slot, slot.instance, background);
  };

  /**
   * Waits in FIFO order for a ready reader, starting an extra worker when every
   * ready one is busy, so the caller gets whichever frees first: a warm worker
   * finishing its read, or the new one. Undefined when the reader turned off or
   * closed while waiting: the caller uses the writer.
   */
  const takeSlot = (
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
    background: boolean,
  ): Effect.Effect<ReaderLease | undefined> =>
    Effect.suspend(() => {
      if (unavailable || closed) return Effect.succeed(undefined);
      const immediate = takeSlotIfAvailable(background);
      if (immediate !== undefined) return Effect.succeed(immediate);
      if (!background || backgroundMayRead()) maybeWarmExtraSlot();
      const line = background ? waitingBackground : waiting;
      const waiter: ReaderWaiter = { wake: () => {} };
      line.push(waiter);
      ensureWorkerForWaiters();
      const isTurn = () => line[0] === waiter && (!background || backgroundMayRead());
      const turn = Effect.callback<void>((resume) => {
        if (unavailable || closed || (isTurn() && pickReadyIdleSlot() !== undefined)) {
          return resume(Effect.void);
        }
        waiter.wake = () => resume(Effect.void);
        return Effect.sync(() => {
          waiter.wake = () => {};
        });
      });
      const takeTurn: Effect.Effect<ReaderLease | undefined> = Effect.flatMap(restore(turn), () => {
        if (unavailable || closed) {
          remove(line, waiter);
          return Effect.succeed(undefined);
        }
        if (!isTurn()) return takeTurn;
        const slot = pickReadyIdleSlot();
        if (slot?.instance === undefined) return takeTurn;
        line.shift();
        const taken = lease(slot, slot.instance, background);
        // Another ready slot may also be free for the next queued waiter.
        wakeFirst();
        return Effect.succeed(taken);
      });
      return takeTurn.pipe(Effect.onInterrupt(() => Effect.sync(() => leave(line, waiter))));
    });

  return {
    ensureAvailable,
    unavailableReason: () => unavailableReason,
    takeSlotIfAvailable,
    takeSlot,
  };
});

// SQLite's default wal_autocheckpoint, in WAL frames (pages).
const CHECKPOINT_FRAMES = 1000;
// How long writes must pause before the worker checkpoints the rest of a long WAL.
const CHECKPOINT_IDLE_MS = 100;
// Writes with no pause never reach that, so the worker also finishes the rest this often.
const CHECKPOINT_CATCHUP_MS = 250;
// The WAL only starts over once every frame is checkpointed. Under writes with no pause a few
// frames are always new, so a WAL this long (about 32 MB) is finished while the writer waits its
// turn off the main thread. Without this the file would grow until the disk is full.
const RESTART_FRAMES = 8 * CHECKPOINT_FRAMES;
// Up to here a restart is only tried when no reader is in its way: every write waits meanwhile.
const LONGEST_FRAMES = 2 * RESTART_FRAMES;
// How long a try waits for a reader still using the WAL, and how long until the next one when
// one kept it. A WAL of LONGEST_FRAMES waits the longer time, and then leaves the writer alone.
const RESTART_TRY = { waitMs: 5, retryMs: 50 };
const RESTART_FORCED = { waitMs: 50, retryMs: 1000 };

// Each message asks the worker to checkpoint if CHECKPOINT_FRAMES frames are
// waiting, and it replies with the same request and the WAL's length when done, or 0 when starting
// the WAL over would not work now. "restart" asks it to finish the WAL
// and wait for its readers, so the next write starts the file over; the caller holds the writer
// lock, because a write during that would block the main thread. PASSIVE never blocks writers.
// NOOP only counts frames. SQLite before 3.51 reads NOOP as PASSIVE and would checkpoint
// on every request, so the worker refuses to start there and the writer keeps checkpointing.
const checkpointWorkerSource = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const { fsyncSync, openSync } = require("node:fs");
const db = new DatabaseSync(workerData.filename);
// Opening the WAL can race the writer's first commit, even on the version query.
db.exec("PRAGMA busy_timeout = 5000;");
const version = db.prepare("SELECT sqlite_version() AS version").get().version;
const [major, minor] = version.split(".").map(Number);
if (major < 3 || (major === 3 && minor < 51)) throw new Error("SQLite " + version + " has no NOOP checkpoint");
// macOS fsync() does not flush the drive cache; F_FULLFSYNC does. Other platforms ignore this.
db.exec("PRAGMA checkpoint_fullfsync = ON;");
const frames = db.prepare("PRAGMA wal_checkpoint(NOOP)");
const checkpoint = db.prepare("PRAGMA wal_checkpoint(PASSIVE)");
const restart = db.prepare("PRAGMA wal_checkpoint(RESTART)");
db.exec("PRAGMA busy_timeout = " + workerData.forced.waitMs + ";");
let lastCheckpointAt = 0;
let nextRestartAt = 0;
// The WAL keeps its length until the write that starts it over.
let restartedLog = 0;
// A full disk refuses a checkpoint without harm: its frames stay in the WAL, and the next request
// tries again. Ending here would leave every checkpoint to the writer until the server restarts.
const attempt = (statement) => {
  try {
    return statement.get();
  } catch (error) {
    if (![10, 13].includes(error.errcode & 0xff)) throw error;
    return { busy: 1, log: 0, checkpointed: 0 };
  }
};
const readFrames = () => {
  const counts = attempt(frames);
  if (counts.log !== -1) return counts;
  // This connection can open before the writer enables WAL on a new database.
  // Checkpoint pragmas alone never see the change. Read the database header first.
  attempt(db.prepare("PRAGMA data_version"));
  return attempt(frames);
};
const finish = () => {
  const { log, checkpointed } = readFrames();
  if (log >= workerData.frames && checkpointed < log) {
    attempt(checkpoint);
    lastCheckpointAt = Date.now();
  }
};
// SQLite flushes the database only when a checkpoint reaches the WAL's end, which under constant
// writes is during the restart. Flushing tens of megabytes is most of a restart's time, so that
// happens here first, while others write. SQLite still flushes what it needs to itself.
// The file stays open for good: closing it would drop SQLite's locks on it in this process.
let database;
const flushDatabase = () => {
  try {
    database ??= openSync(workerData.filename, "r+");
    fsyncSync(database);
    return true;
  } catch {
    return false;
  }
};
// Leaves a restart as little as possible. The second round takes what was written during the
// first. False when a reader still needs what the WAL would drop.
const prepareRestart = () => {
  for (let round = 0; round < 2; round += 1) {
    const { busy, log, checkpointed } = attempt(checkpoint);
    if (busy !== 0 || checkpointed < log || !flushDatabase()) return false;
  }
  return true;
};
let idle;
parentPort.on("message", (request) => {
  const { log, checkpointed } = readFrames();
  if (request === "restart") {
    const { waitMs, retryMs } = log >= workerData.longestFrames ? workerData.forced : workerData.try;
    db.exec("PRAGMA busy_timeout = " + waitMs + ";");
    if (attempt(restart).busy === 0) restartedLog = log;
    else nextRestartAt = performance.now() + retryMs;
    parentPort.postMessage({ request, log: 0 });
    return;
  }
  const now = Date.now();
  if (
    log - checkpointed >= workerData.frames ||
    (log >= workerData.frames && checkpointed < log && now - lastCheckpointAt >= workerData.catchupMs)
  ) {
    attempt(checkpoint);
    lastCheckpointAt = Date.now();
  }
  const canRestart =
    log >= workerData.restartFrames &&
    log !== restartedLog &&
    performance.now() >= nextRestartAt &&
    (prepareRestart() || log >= workerData.longestFrames);
  clearTimeout(idle);
  idle = setTimeout(finish, workerData.idleMs);
  parentPort.postMessage({ request, log: canRestart ? log : 0 });
});
`;

interface CheckpointReply {
  readonly request: unknown;
  readonly log: number;
}

/**
 * Moves the writer's WAL checkpoints to a worker. Call the returned function
 * after a write commits on the writer. While the worker runs, main-thread
 * autocheckpoint is disabled so COMMIT never stalls on fsync/checkpoint work;
 * `lock` lets the worker start a long WAL over between two writes.
 * If the worker cannot start, fails or exits, the writer goes back to SQLite's
 * default and one warning says why.
 */
const startCheckpointWorker = Effect.fnUntraced(function* (
  filename: string,
  writer: NodeSqlite.DatabaseSync,
  lock: ConnectionLock,
) {
  const warn = (reason: string) =>
    Effect.logWarning(
      "SQLite checkpoint worker unavailable; checkpoints run on the main connection",
      { reason },
    );
  let worker: NodeWorkerThreads.Worker;
  try {
    worker = new NodeWorkerThreads.Worker(checkpointWorkerSource, {
      eval: true,
      workerData: {
        filename,
        frames: CHECKPOINT_FRAMES,
        idleMs: CHECKPOINT_IDLE_MS,
        catchupMs: CHECKPOINT_CATCHUP_MS,
        restartFrames: RESTART_FRAMES,
        longestFrames: LONGEST_FRAMES,
        try: RESTART_TRY,
        forced: RESTART_FORCED,
      },
      // Node would close the worker's database file when the worker ends; see `flushDatabase`.
      trackUnmanagedFds: false,
    });
  } catch (cause) {
    // No worker threads here: the writer keeps checkpointing.
    yield* warn(String(cause));
    return undefined;
  }
  writer.exec("PRAGMA wal_autocheckpoint = 0;");
  // Worker events arrive outside any fiber; this keeps the client's loggers.
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  let stopped = false;
  let checking = false;
  let checkAgain = false;
  let restarting = false;
  let finishRestart: (() => void) | undefined;
  const restartWal = Effect.uninterruptibleMask((restore) =>
    Effect.andThen(
      lock.take(restore),
      Effect.callback<void>((resume) => {
        if (stopped) return resume(Effect.void);
        finishRestart = () => {
          worker.unref();
          resume(Effect.void);
        };
        // The writer waits for this answer. With nothing else open, as in a script, Node would end
        // the process instead, in the middle of its writes.
        worker.ref();
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
        worker.postMessage("restart");
      }).pipe(
        Effect.andThen(lock.release),
        Effect.andThen(
          Effect.sync(() => {
            finishRestart = undefined;
            restarting = false;
            nextCheck();
          }),
        ),
      ),
    ),
  );
  const handBack = (reason: string) => {
    if (stopped) return;
    stopped = true;
    try {
      writer.exec(`PRAGMA wal_autocheckpoint = ${CHECKPOINT_FRAMES};`);
    } catch {
      // The writer is already closed.
    }
    // After the setting: a waiting write goes on at once.
    finishRestart?.();
    runFork(warn(reason));
  };
  // A worker that throws, such as on SQLite before 3.51, emits "error" before "exit".
  worker.on("error", (cause) => handBack(cause.message));
  worker.on("exit", (code) => handBack(`exited with code ${code}`));
  yield* Effect.addFinalizer(() =>
    Effect.promise(() => {
      // A normal shutdown: the writer closes next, so there is nothing to hand back or report.
      stopped = true;
      finishRestart?.();
      return worker.terminate();
    }),
  );

  // At most one request is in flight. A statement that runs during it asks for
  // one more check, so the frames of a last commit before idle still get one.
  const check = () => {
    if (stopped) return;
    if (checking || restarting) {
      checkAgain = true;
      return;
    }
    checking = true;
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
    worker.postMessage(null);
  };
  const nextCheck = () => {
    if (!checkAgain) return;
    checkAgain = false;
    check();
  };
  worker.on("message", (reply: CheckpointReply) => {
    if (reply.request === "restart") {
      finishRestart?.();
      return;
    }
    checking = false;
    // A check queued ahead of the restart would keep the writer waiting for it.
    if (reply.log >= RESTART_FRAMES) {
      restarting = true;
      runFork(restartWal);
      return;
    }
    nextCheck();
  });
  // After the listeners: adding a "message" listener refs the worker again.
  // A checkpoint in progress must not keep the process alive.
  worker.unref();
  return check;
});

const make = Effect.fn("makeWithDatabase")(function* (
  options: SqliteClientConfig,
): Effect.fn.Return<Client.SqlClient, SqlError, Scope.Scope | Reactivity.Reactivity> {
  yield* checkNodeSqliteCompat();

  const compiler = Statement.makeCompilerSqlite(options.transformQueryNames);
  const isFileDatabase = options.filename !== ":memory:" && options.filename !== "";
  const transformRows = options.transformResultNames
    ? Statement.defaultTransforms(options.transformResultNames).array
    : undefined;

  const writerLock = makeConnectionLock();
  /**
   * Ends a transaction whose fiber died without its COMMIT or ROLLBACK (a stack overflow in the
   * middle of it did that). Left open, it takes every later write along: BEGIN fails, and single
   * statements join a transaction that never commits, until the server restarts. Only whoever
   * holds the lock for a transaction of their own may call it, before it begins or after it ended.
   */
  let rollBackLeftover: Effect.Effect<void> = Effect.void;
  const makeConnection = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const db = yield* Effect.try({
      try: () => {
        const database = new NodeSqlite.DatabaseSync(options.filename, {
          readOnly: options.readonly ?? false,
          allowExtension: options.allowExtension ?? false,
        });
        options.onOpen?.(database);
        return database;
      },
      catch: (cause) =>
        new SqlError({
          reason: classifyError(cause, "Failed to open database", "open"),
        }),
    });
    // SQLite may roll back the whole transaction on a statement error. If the
    // caller catches it, a later SAVEPOINT could start a new transaction and
    // COMMIT could report success for writes already lost. Keep the original
    // failure until the outer transaction gives up the writer.
    let began = false;
    let rolledBack: SqlError | undefined;
    const statementFailure = (cause: unknown, operation: "prepare" | "execute" = "execute") => {
      const error = failed(cause, readerFailureMessages[operation], operation);
      if (began && db.isTransaction === false) rolledBack = error;
      return error;
    };
    rollBackLeftover = Effect.suspend(() => {
      began = false;
      rolledBack = undefined;
      if (db.isTransaction !== true) return Effect.void;
      return Effect.try({
        try: () => db.exec("ROLLBACK"),
        catch: (cause) =>
          new SqlError({
            reason: classifyError(cause, "Failed to roll back a leftover transaction", "rollback"),
          }),
      }).pipe(
        Effect.andThen(Effect.logError("Rolled back a database transaction that never ended.")),
        Effect.catch((error) =>
          Effect.logError("Could not roll back a transaction that never ended.", error),
        ),
      );
    });
    yield* Scope.addFinalizer(
      scope,
      Effect.try({
        try: () => db.close(),
        catch: (cause) =>
          new SqlError({
            reason: classifyError(cause, "Failed to close database", "close"),
          }),
      }).pipe(Effect.orDie),
    );
    // Started after the close finalizer, so the worker stops before the writer closes.
    const checkpoint =
      options.checkpointWorker && isFileDatabase
        ? yield* startCheckpointWorker(options.filename, db, writerLock)
        : undefined;

    const statementReaderCache = new WeakMap<NodeSqlite.StatementSync, boolean>();
    const hasRows = (statement: NodeSqlite.StatementSync): boolean => {
      const cached = statementReaderCache.get(statement);
      if (cached !== undefined) {
        return cached;
      }
      const value = statement.columns().length > 0;
      statementReaderCache.set(statement, value);
      return value;
    };

    // A statement that returns rows can still write: `INSERT ... RETURNING`, or `WITH` before one.
    const writeCache = new WeakMap<NodeSqlite.StatementSync, boolean>();
    const mayWrite = (statement: NodeSqlite.StatementSync): boolean => {
      let writes = writeCache.get(statement);
      if (writes === undefined) {
        writes = !/^\s*(?:SELECT|PRAGMA|EXPLAIN|VALUES)\b/i.test(statement.sourceSQL);
        writeCache.set(statement, writes);
      }
      return writes;
    };

    const prepare = (sql: string) =>
      Effect.try({
        try: () => db.prepare(sql),
        catch: (cause) =>
          new SqlError({
            reason: classifyError(cause, "Failed to prepare statement", "prepare"),
          }),
      });

    const prepareCache = yield* Cache.makeWith(prepare, {
      capacity: options.prepareCacheSize ?? 200,
      // A transient prepare failure must not outlive the lock or missing schema.
      timeToLive: (exit) =>
        Exit.isSuccess(exit) ? (options.prepareCacheTTL ?? Duration.minutes(10)) : Duration.zero,
    });

    const statementFor = (sql: string, params: ReadonlyArray<unknown>) =>
      hasLargeBinding(params) ? prepare(sql) : Cache.get(prepareCache, sql);

    /**
     * Runs a statement of its own that found somebody else's transaction open. Inside it, the
     * statement would be undone together with that transaction, after its caller was told it worked.
     */
    const afterTransaction = <A>(run: Effect.Effect<A, SqlError>): Effect.Effect<A, SqlError> =>
      Effect.uninterruptibleMask((restore) =>
        Effect.andThen(writerLock.take(restore), Effect.ensuring(run, writerLock.release)),
      );

    /**
     * `alone`: the statement is no part of a transaction. It got this connection while none was
     * open, but its fiber may have let another go first since, so it looks again as it runs.
     */
    const runStatement = (
      statement: NodeSqlite.StatementSync,
      params: ReadonlyArray<unknown>,
      raw: boolean,
      alone: boolean,
    ): Effect.Effect<ReadonlyArray<any>, SqlError> =>
      Effect.withFiber<ReadonlyArray<any>, SqlError>((fiber) => {
        if (alone && (db.isTransaction || rolledBack)) {
          return afterTransaction(runStatement(statement, params, raw, false));
        }
        if (rolledBack) return Effect.fail(rolledBack);
        const startedAt = performance.now();
        try {
          statement.setReadBigInts(Boolean(Context.get(fiber.context, Client.SafeIntegers)));
          if (hasRows(statement)) {
            const rows = statement.all(...(withIds(params) as any));
            const kept = Context.get(fiber.context, KeepRows);
            if (kept !== undefined) kept.rows = rows as NonNullable<Kept["rows"]>;
            if (!db.isTransaction && mayWrite(statement)) checkpoint?.();
            return Effect.succeed(rows);
          }
          const result = statement.run(...(params as any));
          if (!db.isTransaction) checkpoint?.();
          return Effect.succeed(raw ? (result as unknown as ReadonlyArray<any>) : []);
        } catch (cause) {
          return Effect.fail(statementFailure(cause));
        } finally {
          // Failures count too: a busy timeout blocks the loop before it throws.
          noteStatementTime(statement, performance.now() - startedAt);
        }
      });

    // Its own statements: the Effects above may switch theirs to big integers.
    const directStatements = new Map<string, NodeSqlite.StatementSync>();
    const directly = <A>(
      sql: string,
      params: ReadonlyArray<NodeSqlite.SQLInputValue>,
      use: (statement: NodeSqlite.StatementSync) => A,
    ): A => {
      if (rolledBack) throw rolledBack;
      let operation: "prepare" | "execute" = "prepare";
      let statement = directStatements.get(sql);
      const startedAt = performance.now();
      try {
        if (statement === undefined || hasLargeBinding(params)) {
          const prepared = db.prepare(sql);
          if (statement === undefined && !hasLargeBinding(params)) {
            directStatements.set(sql, prepared);
          }
          statement = prepared;
        }
        operation = "execute";
        return use(statement);
      } catch (cause) {
        throw statementFailure(cause, operation);
      } finally {
        if (statement !== undefined) noteStatementTime(statement, performance.now() - startedAt);
      }
    };
    const direct: DirectSql = {
      run: (sql, ...params) =>
        directly(sql, params, (statement) => {
          const { changes, lastInsertRowid } = statement.run(...params);
          if (!db.isTransaction) checkpoint?.();
          return { changes: Number(changes), insertedRowId: Number(lastInsertRowid) };
        }),
      get: <Row extends object>(sql: string, ...params: ReadonlyArray<NodeSqlite.SQLInputValue>) =>
        directly(sql, params, (statement) => {
          const row = statement.get(...params) as Row | undefined;
          if (!db.isTransaction && mayWrite(statement)) checkpoint?.();
          return row;
        }),
    };

    const runStatementValues = (
      statement: NodeSqlite.StatementSync,
      params: ReadonlyArray<unknown>,
      alone: boolean,
    ): Effect.Effect<ReadonlyArray<ReadonlyArray<unknown>>, SqlError> =>
      Effect.withFiber<ReadonlyArray<ReadonlyArray<unknown>>, SqlError>((fiber) => {
        if (alone && (db.isTransaction || rolledBack)) {
          return afterTransaction(runStatementValues(statement, params, false));
        }
        if (rolledBack) return Effect.fail(rolledBack);
        const startedAt = performance.now();
        try {
          statement.setReadBigInts(Boolean(Context.get(fiber.context, Client.SafeIntegers)));
          if (!hasRows(statement)) {
            statement.run(...(params as any));
            if (!db.isTransaction) checkpoint?.();
            return Effect.succeed([]);
          }
          statement.setReturnArrays(true);
          try {
            // Safe to cast to array after we've setReturnArrays(true)
            const rows = statement.all(...(params as any)) as unknown as ReadonlyArray<
              ReadonlyArray<unknown>
            >;
            if (!db.isTransaction && mayWrite(statement)) checkpoint?.();
            return Effect.succeed(rows);
          } finally {
            // In the same step: another fiber may read this cached statement as rows next.
            statement.setReturnArrays(false);
          }
        } catch (cause) {
          return Effect.fail(statementFailure(cause));
        } finally {
          noteStatementTime(statement, performance.now() - startedAt);
        }
      });

    const connectionFor = (alone: boolean) => {
      const run = (sql: string, params: ReadonlyArray<unknown>, raw = false) =>
        Effect.flatMap(statementFor(sql, params), (s) => runStatement(s, params, raw, alone));

      return identity<DirectConnection>({
        direct,
        execute(sql, params, rowTransform) {
          return rowTransform ? Effect.map(run(sql, params), rowTransform) : run(sql, params);
        },
        executeRaw(sql, params) {
          return run(sql, params, true);
        },
        executeValues(sql, params) {
          return Effect.flatMap(statementFor(sql, params), (statement) =>
            runStatementValues(statement, params, alone),
          );
        },
        executeValuesUnprepared(sql, params) {
          return Effect.flatMap(prepare(sql), (statement) =>
            runStatementValues(statement, params ?? [], alone),
          );
        },
        executeUnprepared(sql, params, rowTransform) {
          const effect = Effect.suspend(() => {
            // SQLITE_FULL can roll back the transaction itself. Effect still
            // runs its rollback finalizer; a second ROLLBACK would replace the
            // original storage error with a defect and prevent safe retries.
            // `=== false`, not falsy: a runtime without `isTransaction` must still roll back.
            if (/^\s*ROLLBACK\b/i.test(sql) && db.isTransaction === false) {
              return Effect.succeed([]);
            }
            if (!alone && /^\s*BEGIN\b/i.test(sql)) began = true;
            return prepare(sql).pipe(
              Effect.flatMap((statement) => runStatement(statement, params ?? [], false, alone)),
              Effect.catchTags({
                SqlError: (error) =>
                  // A failed COMMIT can leave the transaction open. Clean it up
                  // while this connection is still exclusively owned, before a
                  // caller retries or the next writer acquires it.
                  // The COMMIT's own error is the one to report, whatever the cleanup does.
                  /^\s*COMMIT\b/i.test(sql) && db.isTransaction === true
                    ? run("ROLLBACK", []).pipe(Effect.ignore, Effect.andThen(Effect.fail(error)))
                    : Effect.fail(error),
              }),
            );
          });
          return rowTransform ? Effect.map(effect, rowTransform) : effect;
        },
        executeStream(_sql, _params) {
          return Stream.die(new UnsupportedNodeSqliteOperationError());
        },
      });
    };
    return { transaction: connectionFor(false), statement: connectionFor(true) };
  });

  const readersOnly = options.readonly === true && options.readerWorker === true && isFileDatabase;
  // Opening a file waits for its disk, even when no statement ever runs on this connection.
  const connections = readersOnly ? undefined : yield* makeConnection;
  const readerPool =
    options.readerWorker && isFileDatabase ? yield* makeReaderPool(options) : undefined;

  const writer =
    connections === undefined
      ? undefined
      : { name: "writer" as const, lock: writerLock, ...connections };
  const noWriter = Effect.suspend(() =>
    Effect.fail(
      failed(new Error(readerPool?.unavailableReason()), readerFailureMessages.open, "open"),
    ),
  );

  const acquired = (name: Acquired["connection"], clock: Clock.Clock, start: bigint): Acquired => ({
    connection: name,
    lockWaitMs: Number((clock.monotonicTimeNanosUnsafe() - start) / 1000n) / 1000,
  });

  const acquireWriterStatement =
    writer === undefined
      ? noWriter
      : Effect.withFiber<Connection>((fiber) => {
          if (!fiber.getRef(References.TracerEnabled)) {
            return Effect.uninterruptibleMask((restore) =>
              Effect.as(
                Effect.andThen(writer.lock.take(restore), writer.lock.release),
                writer.statement,
              ),
            );
          }
          const clock = fiber.getRef(Clock.Clock);
          const start = clock.monotonicTimeNanosUnsafe();
          const span = fiber.getRef(Statement.SpanPropagationEnabled)
            ? Context.getOrUndefined(fiber.context, Tracer.ParentSpan)
            : undefined;
          const use = Effect.sync(() => {
            annotateAcquired(span, acquired(writer.name, clock, start));
            return writer.statement;
          });
          return Effect.uninterruptibleMask((restore) =>
            Effect.suspend(() =>
              writer.lock.takeIfAvailable()
                ? Effect.void
                : writer.lock.take(restore).pipe(
                    Effect.withSpan("sqlite.statement.wait", {
                      attributes: { "db.connection": writer.name },
                    }),
                  ),
            ).pipe(Effect.andThen(Effect.ensuring(use, writer.lock.release))),
          );
        });

  const acquireWriterTransaction =
    writer === undefined
      ? noWriter
      : Effect.uninterruptibleMask((restore) => {
          const fiber = Fiber.getCurrent()!;
          const scope = Context.getUnsafe(fiber.context, Scope.Scope);
          const clock = fiber.getRef(Clock.Clock);
          const start = clock.monotonicTimeNanosUnsafe();
          const wait = fiber.getRef(WriterWait) ?? restore;
          const acquire = Effect.suspend(() =>
            writer.lock.takeIfAvailable()
              ? Effect.void
              : writer.lock.take(wait).pipe(
                  Effect.withSpan("sqlite.transaction.wait", {
                    attributes: { "db.connection": writer.name },
                  }),
                ),
          );
          return Effect.as(
            Effect.tap(acquire, () => {
              const pending = fiber.getRef(TransactionAcquire);
              if (pending !== undefined) pending.acquired = acquired(writer.name, clock, start);
              return Effect.andThen(
                Scope.addFinalizer(scope, Effect.ensuring(rollBackLeftover, writer.lock.release)),
                rollBackLeftover,
              );
            }),
            writer.transaction,
          );
        });

  // A statement holds a slot only while it waits out open transactions. An
  // undefined connection from the reader means it turned off: use the writer.
  const acquirer = Effect.withFiber<Connection, SqlError>((fiber) => {
    if (readerPool === undefined || !(readersOnly || Context.get(fiber.context, ReadOnly))) {
      return acquireWriterStatement;
    }
    return Effect.flatMap(readerPool.ensureAvailable, (available) => {
      if (!available) return acquireWriterStatement;
      const background = Context.get(fiber.context, BackgroundRead);
      if (!fiber.getRef(References.TracerEnabled)) {
        return Effect.uninterruptibleMask((restore) =>
          Effect.flatMap(readerPool.takeSlot(restore, background), (lease) =>
            lease === undefined ? Effect.undefined : Effect.as(lease.release, lease.connection),
          ),
        ).pipe(
          Effect.flatMap((connection) =>
            connection === undefined ? acquireWriterStatement : Effect.succeed(connection),
          ),
        );
      }
      const clock = fiber.getRef(Clock.Clock);
      const start = clock.monotonicTimeNanosUnsafe();
      const span = fiber.getRef(Statement.SpanPropagationEnabled)
        ? Context.getOrUndefined(fiber.context, Tracer.ParentSpan)
        : undefined;
      return Effect.uninterruptibleMask((restore) =>
        Effect.suspend(() => {
          const immediate = readerPool.takeSlotIfAvailable(background);
          return immediate !== undefined
            ? Effect.succeed(immediate)
            : readerPool.takeSlot(restore, background).pipe(
                Effect.withSpan("sqlite.statement.wait", {
                  attributes: { "db.connection": "reader" },
                }),
              );
        }).pipe(
          Effect.flatMap((lease) => {
            if (lease === undefined) return Effect.undefined;
            const use = Effect.sync(() => {
              annotateAcquired(span, acquired("reader", clock, start));
              return lease.connection;
            });
            return Effect.ensuring(use, lease.release);
          }),
        ),
      ).pipe(
        Effect.flatMap((connection) =>
          connection === undefined ? acquireWriterStatement : Effect.succeed(connection),
        ),
      );
    });
  });

  const transactionAcquirer = Effect.withFiber<Connection, SqlError, Scope.Scope>((fiber) => {
    if (readerPool === undefined || !(readersOnly || Context.get(fiber.context, ReadOnly))) {
      return acquireWriterTransaction;
    }
    return Effect.flatMap(readerPool.ensureAvailable, (available) => {
      if (!available) return acquireWriterTransaction;
      const background = Context.get(fiber.context, BackgroundRead);
      return Effect.uninterruptibleMask((restore) => {
        const scope = Context.getUnsafe(fiber.context, Scope.Scope);
        const clock = fiber.getRef(Clock.Clock);
        const start = clock.monotonicTimeNanosUnsafe();
        const acquireSlot = Effect.suspend(() => {
          const immediate = readerPool.takeSlotIfAvailable(background);
          return immediate !== undefined
            ? Effect.succeed(immediate)
            : readerPool.takeSlot(restore, background).pipe(
                Effect.withSpan("sqlite.transaction.wait", {
                  attributes: { "db.connection": "reader" },
                }),
              );
        });
        return acquireSlot.pipe(
          Effect.flatMap((lease) => {
            if (lease === undefined) return acquireWriterTransaction;
            const pending = fiber.getRef(TransactionAcquire);
            if (pending !== undefined) pending.acquired = acquired("reader", clock, start);
            return Effect.as(Scope.addFinalizer(scope, lease.release), lease.connection);
          }),
        );
      });
    });
  });

  const client = yield* Client.make({
    acquirer,
    compiler,
    transactionAcquirer,
    // A deferred BEGIN only takes the write lock at the first write. If another
    // process commits after this transaction's first read, that write fails at
    // once with SQLITE_BUSY_SNAPSHOT, which busy_timeout cannot wait out. Taking
    // the lock up front makes it wait instead, at the cost of serializing
    // read-only transactions behind other processes' writers. Read-only
    // connections cannot write, so they keep the deferred BEGIN.
    beginTransaction: options.readonly === true ? "BEGIN" : "BEGIN IMMEDIATE",
    spanAttributes: [
      ...(options.spanAttributes ? Object.entries(options.spanAttributes) : []),
      [ATTR_DB_SYSTEM_NAME, "sqlite"],
    ],
    transformRows,
  });
  const withTransaction = client.withTransaction;
  return Object.assign(client, {
    // Each run gets its own holder, so a reused transaction Effect never
    // carries an earlier run's attributes.
    withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.suspend(() => {
        const pending: { acquired?: Acquired } = {};
        // The body runs with the `sql.transaction` span current. A nested
        // transaction acquires nothing, so its span gets no attributes.
        const body = Effect.withFiber<A, E, R>((fiber) => {
          annotateAcquired(
            Context.getOrUndefined(fiber.context, Tracer.ParentSpan),
            pending.acquired,
          );
          return effect;
        });
        return withTransaction(body).pipe(Effect.provideService(TransactionAcquire, pending));
      }),
  });
});

export const layer = (config: SqliteClientConfig): Layer.Layer<Client.SqlClient, SqlError> =>
  Layer.effect(Client.SqlClient, make(config)).pipe(Layer.provide(Reactivity.layer));
