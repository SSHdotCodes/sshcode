// @effect-diagnostics nodeBuiltinImport:off -- watches the messages of real worker threads.
import * as NodeWorkerThreads from "node:worker_threads";

import * as Effect from "effect/Effect";

/**
 * Calls `onRead` with each statement a database worker thread answers while the scope is open, and
 * its raw rows. Statements that run on the calling thread do not show up.
 */
export const watchSqliteWorkerReads = (
  onRead: (sql: string, rows: ReadonlyArray<Record<string, unknown>>) => void,
) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const { prototype } = NodeWorkerThreads.Worker;
      const { postMessage, emit } = prototype;
      const asked = new WeakMap<NodeWorkerThreads.Worker, Map<unknown, string>>();
      prototype.postMessage = function (message, ...rest) {
        if (typeof message?.sql === "string") {
          const statements = asked.get(this) ?? new Map<unknown, string>();
          asked.set(this, statements.set(message.id, message.sql));
        }
        return postMessage.call(this, message, ...(rest as []));
      };
      prototype.emit = function (this: NodeWorkerThreads.Worker, event: string, ...args: any[]) {
        const sql = event === "message" ? asked.get(this)?.get(args[0]?.id) : undefined;
        if (sql !== undefined && Array.isArray(args[0].rows)) onRead(sql, args[0].rows);
        return (emit as (...all: any[]) => boolean).call(this, event, ...args);
      } as typeof emit;
      return () => {
        prototype.postMessage = postMessage;
        prototype.emit = emit;
      };
    }),
    (restore) => Effect.sync(restore),
  );
