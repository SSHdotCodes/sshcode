import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * Deletes run on the event loop's connection. One event's row sits in ten indexes, and freeing a
 * large payload reads the pages it overflowed into, so a batch is kept to a few milliseconds.
 */
const BATCH_ROWS = 50;
const BATCH_BYTES = 512 * 1024;

/** Real time, so a test clock never holds up a delete. */
const pause = (ms: number) =>
  Effect.callback<void>((resume) => {
    // @effect-diagnostics-next-line globalTimersInEffect:off -- See above.
    const timer = setTimeout(() => resume(Effect.void), ms);
    return Effect.sync(() => clearTimeout(timer));
  });

/**
 * Deletes these events from the log and returns how many were asked for. Between two batches the
 * event loop is left alone for as long as the last one took: thousands of events are deleted at a
 * time while chats are streaming.
 */
export const deleteEvents = Effect.fnUntraced(function* (
  events: ReadonlyArray<{ readonly sequence: number; readonly bytes: number }>,
) {
  const sql = yield* SqlClient.SqlClient;
  let batch: Array<number> = [];
  let bytes = 0;
  const flush = Effect.suspend(() =>
    batch.length === 0
      ? Effect.void
      : Effect.asVoid(sql`DELETE FROM orchestration_events WHERE sequence IN ${sql.in(batch)}`),
  );
  for (const event of events) {
    if (batch.length >= BATCH_ROWS || (batch.length > 0 && bytes + event.bytes > BATCH_BYTES)) {
      const startedAt = performance.now();
      yield* flush;
      batch = [];
      bytes = 0;
      yield* pause(performance.now() - startedAt);
    }
    batch.push(event.sequence);
    bytes += event.bytes;
  }
  yield* flush;
  return events.length;
});
