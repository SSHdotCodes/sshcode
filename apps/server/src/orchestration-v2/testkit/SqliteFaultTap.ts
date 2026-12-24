// @effect-diagnostics nodeBuiltinImport:off - Test-only hook on node:sqlite itself.
import * as NodeSqlite from "node:sqlite";

/**
 * Watches one test database from inside node:sqlite, below every service, so a test
 * sees each write exactly as SQLite committed it.
 */
export interface SqliteTap {
  /** Runs right after a write transaction (or a lone write) commits, before anything else can run. */
  onCommit?: ((sql: string) => void) | undefined;
  /**
   * Runs before each statement. Return an error to make SQLite refuse it. `wrote` tells
   * whether the open transaction changed anything.
   */
  refuse?: ((sql: string, wrote: () => boolean) => Error | undefined) | undefined;
  /** How many statements were refused. */
  refused: number;
}

const taps = new Map<string, SqliteTap>();
let installed = false;

/** An error shaped like the ones node:sqlite throws, by SQLite result code. */
export function sqliteError(errcode: number, errstr: string): Error {
  return Object.assign(new Error(errstr), { code: "ERR_SQLITE_ERROR", errcode, errstr });
}
export const sqliteBusy = () => sqliteError(5, "database is locked");
export const sqliteFull = () => sqliteError(13, "database or disk is full");
export const sqliteReadOnly = () => sqliteError(8, "attempt to write a readonly database");
export const sqliteIoError = () => sqliteError(10, "disk I/O error");

const autoRollback = new WeakSet<Error>();
const rollingBack = (error: Error) => {
  autoRollback.add(error);
  return error;
};
const WRITES = /^\s*(INSERT|UPDATE|DELETE|REPLACE)\b/i;
const COMMITS = /^\s*COMMIT\b/i;
/** Ways storage fails for a while. Reads keep working, as they do on a full or locked disk. */
export const storageFaults = {
  // SQLite refuses BEGIN IMMEDIATE already, but here reads share the writer's connection.
  busy: (sql: string) => (WRITES.test(sql) ? sqliteBusy() : undefined),
  full: (sql: string) => (WRITES.test(sql) ? sqliteFull() : undefined),
  "full-at-commit": (sql: string, wrote: () => boolean) =>
    COMMITS.test(sql) && wrote() ? sqliteFull() : undefined,
  "full-rolled-back": (sql: string, wrote: () => boolean) =>
    WRITES.test(sql) || (COMMITS.test(sql) && wrote()) ? rollingBack(sqliteFull()) : undefined,
  "read-only": (sql: string) => (WRITES.test(sql) ? sqliteReadOnly() : undefined),
  "io-error": (sql: string) => (WRITES.test(sql) ? sqliteIoError() : undefined),
} satisfies Record<string, NonNullable<SqliteTap["refuse"]>>;
export type StorageFault = keyof typeof storageFaults;

function install() {
  if (installed) return;
  installed = true;
  const prototype = NodeSqlite.DatabaseSync.prototype;
  const prepare = prototype.prepare;
  prototype.prepare = function (this: NodeSqlite.DatabaseSync, ...args) {
    const statement = Reflect.apply(prepare, this, args) as NodeSqlite.StatementSync;
    const tap = taps.get(this.location() ?? "");
    if (tap === undefined) return statement;
    const sql = args[0];
    const changes = Reflect.apply(prepare, this, [
      "SELECT total_changes() AS total",
    ]) as NodeSqlite.StatementSync;
    const total = () => Number((changes.get() as { total: number | bigint }).total);
    const wrap =
      <Args extends Array<never>, Result>(run: (...input: Args) => Result) =>
      (...input: Args): Result => {
        const before = lastTotal.get(this) ?? 0;
        const refused = tap.refuse?.(sql, () => total() !== before);
        if (refused !== undefined) {
          tap.refused += 1;
          // SQLite may have ended the transaction itself by the time it reports a full disk.
          if (autoRollback.has(refused) && this.isTransaction)
            (Reflect.apply(prepare, this, ["ROLLBACK"]) as NodeSqlite.StatementSync).run();
          throw refused;
        }
        const result = Reflect.apply(run, statement, input) as Result;
        if (!this.isTransaction) {
          const after = total();
          lastTotal.set(this, after);
          // A rollback counts its changes too.
          if (after !== before && !/^\s*ROLLBACK\b/i.test(sql)) tap.onCommit?.(sql);
        }
        return result;
      };
    statement.all = wrap(statement.all) as typeof statement.all;
    statement.run = wrap(statement.run) as typeof statement.run;
    statement.get = wrap(statement.get) as typeof statement.get;
    return statement;
  } as typeof prepare;
}

const lastTotal = new WeakMap<NodeSqlite.DatabaseSync, number>();

/** Attach to the database at `path` before it opens. Returns the detach. */
export function tapSqlite(path: string, tap: SqliteTap): () => void {
  install();
  taps.set(path, tap);
  return () => {
    taps.delete(path);
  };
}
