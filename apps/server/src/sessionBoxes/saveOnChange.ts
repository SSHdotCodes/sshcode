import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";

/**
 * Keeps a small state file up to date: call the returned function after each change. Saves
 * run in the background and coalesce; closing the scope writes a change still waiting. A save
 * that fails (a full disk) is tried again after a minute, so a restart doesn't lose the change.
 *
 * Each save writes the whole file, which takes longer with every chat ever made. A change that
 * happens all the time and that a crash may lose passes `canWait`: it is written with the next
 * change, or within the minute.
 */
export const saveOnChange = Effect.fn("saveOnChange")(function* <E>(options: {
  readonly file: string;
  /** Names the contents in the log, as in "Could not save chat tabs." */
  readonly what: string;
  readonly encode: Effect.Effect<string, E>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const saves = yield* Queue.sliding<void>(1);
  let dirty = false;
  const flush = Effect.gen(function* () {
    if (!dirty) return;
    dirty = false;
    yield* fs.writeFileString(`${options.file}.tmp`, yield* options.encode, { mode: 0o600 });
    yield* fs.rename(`${options.file}.tmp`, options.file);
  }).pipe(
    Effect.catchCause((cause) => {
      dirty = true;
      return Effect.logWarning(`Could not save ${options.what}.`, { cause });
    }),
    Effect.uninterruptible,
  );
  yield* Effect.addFinalizer(() => flush);
  yield* Queue.take(saves).pipe(
    Effect.timeoutOption("1 minute"),
    Effect.andThen(flush),
    Effect.forever,
    Effect.forkScoped,
  );
  return (options?: { readonly canWait?: boolean }) => {
    dirty = true;
    if (options?.canWait !== true) Queue.offerUnsafe(saves, undefined);
  };
});
