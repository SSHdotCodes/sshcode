// @effect-diagnostics nodeBuiltinImport:off -- node:sqlite blocks the thread it runs on, so it gets one of its own.
/**
 * Reads SQLite files that other programs own, such as an agent's conversation log, on one thread
 * of its own. Opening such a file waits for the disk, and in WAL mode it also creates and empties
 * the `-shm` file beside it; on the main thread that holds up every chat. A file stays open for a
 * few seconds after each read, so asking again about one that did not change needs no disk at all.
 */
import * as NodeWorkerThreads from "node:worker_threads";

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class SqliteFileReadError extends Schema.TaggedError<SqliteFileReadError>()(
  "SqliteFileReadError",
  { detail: Schema.String, notFound: Schema.optional(Schema.Boolean) },
) {
  override get message() {
    return `Could not read the database: ${this.detail}`;
  }
}

/** A file nobody asks about this long is closed; a thread without files ends later. */
const FILE_IDLE_MS = 6_000;
const THREAD_IDLE_MS = 60_000;

const workerSource = `
const { parentPort, workerData } = require("node:worker_threads");
const { lstatSync, statSync } = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
const files = new Map();
let idle;
const close = (filename) => {
  const file = files.get(filename);
  if (file === undefined) return;
  files.delete(filename);
  clearTimeout(file.timer);
  try { file.db.close(); } catch {}
};
const missingFile = (filename) => {
  try {
    lstatSync(filename);
    return false;
  } catch (error) {
    return error != null && error.code === "ENOENT";
  }
};
const open = (filename, noFollow) => {
  const stat = noFollow ? lstatSync(filename, { bigint: true }) : statSync(filename, { bigint: true });
  if (!stat.isFile()) {
    const error = new Error(stat.isSymbolicLink() ? "refusing symbolic link" : "not a regular file");
    error.code = "EINVAL";
    throw error;
  }
  const { dev, ino } = stat;
  const known = files.get(filename);
  if (known !== undefined) {
    if (known.dev === dev && known.ino === ino) {
      known.timer.refresh();
      return known;
    }
    // Another file took its place.
    close(filename);
  }
  const db = new DatabaseSync(filename, { readOnly: true, timeout: 250 });
  const file = { db, dev, ino, statements: new Map(), timer: setTimeout(close, workerData.fileIdleMs, filename) };
  files.set(filename, file);
  return file;
};
parentPort.on("message", ({ id, filename, sql, params, noFollow }) => {
  clearTimeout(idle);
  idle = setTimeout(() => parentPort.postMessage(null), workerData.threadIdleMs);
  if (filename === undefined) {
    for (const open of [...files.keys()]) close(open);
    parentPort.postMessage({ id, rows: [] });
    return;
  }
  try {
    const { db, statements } = open(filename, noFollow === true);
    let statement = statements.get(sql);
    if (statement === undefined) statements.set(sql, (statement = db.prepare(sql)));
    parentPort.postMessage({ id, rows: statement.all(...params) });
  } catch (error) {
    close(filename);
    const notFound =
      (error != null && error.code === "ENOENT") ||
      (error != null && error.errcode === 14 && missingFile(filename));
    parentPort.postMessage({
      id,
      detail: String((error && error.message) || error),
      ...(notFound ? { notFound: true } : {}),
    });
  }
});
`;

type Reply = { readonly id: number } & (
  | { readonly rows: ReadonlyArray<any> }
  | { readonly detail: string; readonly notFound?: true }
);

interface Reader {
  readonly worker: NodeWorkerThreads.Worker;
  readonly pending: Map<number, (reply: Reply) => void>;
}

let reader: Reader | undefined;
let nextId = 0;

const startReader = (): Reader => {
  const worker = new NodeWorkerThreads.Worker(workerSource, {
    eval: true,
    workerData: { fileIdleMs: FILE_IDLE_MS, threadIdleMs: THREAD_IDLE_MS },
  });
  const started: Reader = { worker, pending: new Map() };
  const stop = (detail: string) => {
    if (reader === started) reader = undefined;
    for (const [id, answer] of started.pending) answer({ id, detail });
    started.pending.clear();
  };
  worker.on("message", (reply: Reply | null) => {
    if (reply !== null) {
      const answer = started.pending.get(reply.id);
      started.pending.delete(reply.id);
      answer?.(reply);
    } else if (started.pending.size === 0) {
      stop("the thread ended");
      void worker.terminate();
    }
    // An idle reader must not keep the process alive.
    if (started.pending.size === 0) worker.unref();
  });
  worker.on("error", (cause) => stop(cause.message));
  worker.on("exit", (code) => stop(`the thread ended with code ${code}`));
  return started;
};

const ask = (request: {
  readonly filename?: string;
  readonly sql?: string;
  readonly params?: ReadonlyArray<string | number | null>;
  readonly noFollow?: boolean;
}) =>
  Effect.callback<ReadonlyArray<any>, SqliteFileReadError>((resume) => {
    const id = nextId++;
    try {
      reader ??= startReader();
    } catch (cause) {
      return resume(Effect.fail(new SqliteFileReadError({ detail: String(cause) })));
    }
    const { worker, pending } = reader;
    pending.set(id, (reply) =>
      resume(
        "rows" in reply
          ? Effect.succeed(reply.rows)
          : Effect.fail(
              new SqliteFileReadError({
                detail: reply.detail,
                ...(reply.notFound ? { notFound: true } : {}),
              }),
            ),
      ),
    );
    worker.ref();
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node workers do not accept a target origin.
    worker.postMessage({ id, ...request });
  });

/** The rows of one read-only statement in `filename`, which must exist. */
export const readSqliteFile = <Row extends object>(
  filename: string,
  sql: string,
  params: ReadonlyArray<string | number | null> = [],
  options?: { readonly noFollow?: boolean },
): Effect.Effect<ReadonlyArray<Row>, SqliteFileReadError> =>
  ask({ filename, sql, params, ...(options?.noFollow === true ? { noFollow: true } : {}) });

/** Closes every file at once, for a caller that needs them to be free. */
export const releaseSqliteFiles: Effect.Effect<void> = Effect.suspend(() =>
  reader === undefined ? Effect.void : Effect.ignore(ask({})),
);
