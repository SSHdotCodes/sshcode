import * as Duration from "effect/Duration";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as SqlError from "effect/sql/SqlError";

type ProviderStorageRetryMode = "bounded" | "until_available";

export const ProviderStorageRetry = Context.Reference<ProviderStorageRetryMode | null>(
  "t3/persistence/ProviderStorageRetry",
  { defaultValue: () => null },
);

function isStorageError(error: unknown, fullOnly: boolean): boolean {
  // SQL and persistence wrappers retain the driver's error. Inspect only fixed
  // codes, never messages (which can contain SQL or user data).
  let cause = error;
  for (let depth = 0; depth < 8 && Predicate.isObject(cause); depth++) {
    const result =
      "errcode" in cause && typeof cause.errcode === "number" ? cause.errcode & 0xff : undefined;
    const code = "code" in cause && typeof cause.code === "string" ? cause.code : undefined;
    if (result === 13 || code === "SQLITE_FULL") return true;
    // WAL creation and I/O can report CANTOPEN or IOERR when the volume fills. Another
    // process can hold the lock past the busy timeout, and a volume in trouble can turn
    // read-only for a while.
    if (
      !fullOnly &&
      (result === 5 ||
        result === 6 ||
        result === 8 ||
        result === 10 ||
        result === 14 ||
        code === "ENOSPC" ||
        code === "EDQUOT" ||
        code === "SQLITE_CANTOPEN" ||
        code?.startsWith("SQLITE_CANTOPEN_") ||
        code === "SQLITE_IOERR" ||
        code?.startsWith("SQLITE_IOERR_"))
    )
      return true;
    if (!fullOnly && SqlError.isSqlError(cause) && cause.reason._tag === "LockTimeoutError")
      return true;
    cause = SqlError.isSqlError(cause)
      ? cause.reason.cause
      : "cause" in cause
        ? cause.cause
        : undefined;
  }
  return false;
}

const isStorageCause = <E>(cause: Cause.Cause<E>, fullOnly: boolean) =>
  cause.reasons.length > 0 &&
  cause.reasons.every((reason) =>
    reason._tag === "Fail"
      ? isStorageError(reason.error, fullOnly)
      : reason._tag === "Die" && isStorageError(reason.defect, fullOnly),
  );

export const isProviderStorageFailure = <E>(cause: Cause.Cause<E>) => isStorageCause(cause, false);

/** Whether a caller in this mode waits for storage and tries again after `cause`. */
export const isStorageCauseFor = (
  mode: ProviderStorageRetryMode | null,
  cause: Cause.Cause<unknown>,
) => isStorageCause(cause, mode === null);

const DISK_FULL_DESCRIPTION = /\b(?:ENOSPC|EDQUOT|SQLITE_FULL)\b/u;

/** Whether a filesystem or SQLite write failed because the disk or quota is full. */
export function isDiskFullError(error: unknown): boolean {
  let cause: unknown = error;
  for (let depth = 0; depth < 8 && Predicate.isObject(cause); depth++) {
    if (Cause.isCause(cause)) {
      return (
        cause.reasons.length > 0 &&
        cause.reasons.every((reason) =>
          reason._tag === "Fail"
            ? isDiskFullError(reason.error)
            : reason._tag === "Die" && isDiskFullError(reason.defect),
        )
      );
    }
    const result =
      "errcode" in cause && typeof cause.errcode === "number" ? cause.errcode & 0xff : undefined;
    const code = "code" in cause && typeof cause.code === "string" ? cause.code : undefined;
    if (result === 13 || code === "ENOSPC" || code === "EDQUOT" || code === "SQLITE_FULL")
      return true;
    const description =
      "description" in cause && typeof cause.description === "string"
        ? cause.description
        : undefined;
    if (description !== undefined && DISK_FULL_DESCRIPTION.test(description)) return true;
    if ("reason" in cause && Predicate.isObject(cause.reason) && isDiskFullError(cause.reason))
      return true;
    cause = "cause" in cause ? cause.cause : undefined;
  }
  return false;
}

/** Whether SQLite could not write right now, for a reason that can pass: locked, full, unwritable. */
export const isStorageUnavailable = (error: unknown) => isStorageError(error, false);

/** How often a caller in this mode tries again, and how long it waits before each time. */
const retryPlan = (mode: ProviderStorageRetryMode | null) => ({
  times: mode === "bounded" ? 7 : Number.POSITIVE_INFINITY,
  // An unbounded wait can hold a chat's lock, and Stop with it: look again soon.
  delay: (retry: number) =>
    Duration.seconds(Math.min(2 ** Math.min(retry, 10), mode === "bounded" ? 30 : 5)),
});

/**
 * Repeats `attempt` while storage is unavailable and `may` allows one more. `retry` counts on, so
 * a caller that goes on elsewhere waits as long in sum as one that never moved.
 */
const repeatWhileUnavailable = <A, E, R>(
  attempt: Effect.Effect<A, Cause.Cause<E>, R>,
  mode: ProviderStorageRetryMode | null,
  state: { retry: number },
  may: () => boolean,
  pause: (delay: Duration.Duration) => Effect.Effect<void> = Effect.sleep,
): Effect.Effect<A, Cause.Cause<E>, R> => {
  const plan = retryPlan(mode);
  const once: Effect.Effect<A, Cause.Cause<E>, R> = Effect.catch(attempt, (cause) => {
    if (!isStorageCauseFor(mode, cause)) return Effect.fail(cause);
    const warned = Effect.logWarning(
      "SQLite storage is unavailable. Retaining the operation for retry.",
    );
    if (state.retry >= plan.times || !may()) return Effect.andThen(warned, Effect.fail(cause));
    return warned.pipe(
      Effect.andThen(Effect.suspend(() => pause(plan.delay(state.retry++)))),
      Effect.andThen(once),
    );
  });
  return once;
};

const retryStorageCause = <A, E, R>(
  effect: Effect.Effect<A, Cause.Cause<E>, R>,
  mode: ProviderStorageRetryMode | null,
) =>
  Effect.suspend(() => repeatWhileUnavailable(effect, mode, { retry: 0 }, () => true)).pipe(
    Effect.catch((cause) => Effect.failCause(cause)),
  );

/** Retry a rolled-back transaction, with no SQL lock held between attempts. */
export const retrySqliteFull = <A, E, R>(write: Effect.Effect<A, E, R>) =>
  retryStorageCause(write.pipe(Effect.sandbox), null);

/** Wrap the transaction's cause only. A post-commit failure must never repeat the write. */
export const retrySqliteTransaction = <A, E, R>(transaction: Effect.Effect<A, Cause.Cause<E>, R>) =>
  Effect.flatMap(ProviderStorageRetry, (mode) => retryStorageCause(transaction, mode));

/** Retries that keep the place in line: after one and after two more seconds. */
const RETRIES_IN_PLACE = 2;

/**
 * Like `retrySqliteTransaction`, for writes that wait in a line. A short storage problem does not
 * cost the place. A longer one does, so one chat's bad write cannot hold up every other chat.
 */
export const retrySqliteInLine = <A, E, R>(
  transaction: Effect.Effect<A, Cause.Cause<E>, R>,
  options: {
    /** Runs the attempts while the place is held. */
    readonly hold: (
      attempts: Effect.Effect<A, Cause.Cause<E>, R>,
    ) => Effect.Effect<A, Cause.Cause<E>, R>;
    /** False when a place must not be kept, because storage was away for long just now. */
    readonly patient: () => boolean;
    /** Storage stayed away for as long as a place is kept. */
    readonly gaveUpPlace: () => void;
    /** One attempt from a new place at the back. */
    readonly again: Effect.Effect<A, Cause.Cause<E>, R>;
    /** Done once the server stops: a wait ends then, and what still cannot be saved fails. */
    readonly stopping: Deferred.Deferred<void>;
  },
) =>
  Effect.flatMap(ProviderStorageRetry, (mode) => {
    const plan = retryPlan(mode);
    const state = { retry: 0 };
    const stopping = () => Deferred.isDoneUnsafe(options.stopping);
    const pause = (delay: Duration.Duration) =>
      Effect.raceFirst(Effect.sleep(delay), Deferred.await(options.stopping));
    return options
      .hold(
        repeatWhileUnavailable(
          transaction,
          mode,
          state,
          () => {
            if (stopping()) return false;
            if (state.retry < RETRIES_IN_PLACE) return options.patient();
            options.gaveUpPlace();
            return false;
          },
          pause,
        ),
      )
      .pipe(
        Effect.catch((cause) =>
          isStorageCauseFor(mode, cause) && state.retry < plan.times && !stopping()
            ? pause(plan.delay(state.retry++)).pipe(
                Effect.andThen(
                  repeatWhileUnavailable(options.again, mode, state, () => !stopping(), pause),
                ),
              )
            : Effect.fail(cause),
        ),
        Effect.catch((cause) => Effect.failCause(cause)),
      );
  });

/**
 * Where the caller waits for storage, repeat an operation whose reads can fail too. It must read
 * the state again each time: a failure after its commit repeats it as well.
 */
export const repeatUntilStorageAvailable = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
  Effect.flatMap(ProviderStorageRetry, (mode) =>
    mode === "until_available"
      ? retryStorageCause(operation.pipe(Effect.sandbox), mode)
      : operation,
  );

/** Retry the projection reads that precede a provider event's transaction. */
export const retryProviderStorageRead = <A, E, R>(read: Effect.Effect<A, E, R>) =>
  retryStorageCause(read.pipe(Effect.sandbox), "bounded");
