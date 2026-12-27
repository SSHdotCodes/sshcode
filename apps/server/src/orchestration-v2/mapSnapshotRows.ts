import * as Effect from "effect/Effect";

export const SNAPSHOT_BATCH_SIZE = 32;

// Even on fast rows, let other requests through at least once per 1,024 rows. Several
// short passes (project, encode, copy) can otherwise add up to a long pause.
export const shouldYieldSnapshot = (rows: number, start: number) =>
  rows % SNAPSHOT_BATCH_SIZE === 0 && (rows % 1024 === 0 || performance.now() - start >= 3);

// Only for rows already read, outside the transaction. A command's output can take much
// longer to check than a message, so check elapsed time between small groups of rows.
export const mapSnapshotRows = Effect.fnUntraced(function* <A, B>(
  rows: ReadonlyArray<A>,
  project: (row: A) => B,
) {
  const result: Array<B> = [];
  let start = performance.now();
  for (const row of rows) {
    result.push(project(row));
    if (shouldYieldSnapshot(result.length, start)) {
      yield* Effect.yieldNow;
      start = performance.now();
    }
  }
  return result;
});
