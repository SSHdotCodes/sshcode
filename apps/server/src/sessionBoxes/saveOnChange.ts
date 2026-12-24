import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Queue from "effect/Queue";

/**
 * Keeps a small state file up to date: call the returned function after each change. Saves
 * run in the background and coalesce; closing the scope writes a change still waiting. A save
 * that fails (a full disk) is tried again after a minute, so a restart doesn't lose the change.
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
  yield* Effect.suspend(() =>
    dirty ? Queue.take(saves).pipe(Effect.timeoutOption("1 minute")) : Queue.take(saves),
  ).pipe(Effect.andThen(flush), Effect.forever, Effect.forkScoped);
  return () => {
    dirty = true;
    Queue.offerUnsafe(saves, undefined);
  };
});
