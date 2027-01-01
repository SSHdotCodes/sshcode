import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

const QUIET_MS = 60 * 60_000;

/**
 * For background work that is tried again and again and passes over its failures. The first failure
 * in a row is logged, and the first success after it, so work that never gets anywhere can be seen
 * without a line for each try. Work that fails every other time is named once an hour. Make one per
 * kind of work, outside its loop.
 */
export const logFailureStreak = (message: string) => {
  let failures = 0;
  let loggedAt = Number.NEGATIVE_INFINITY;
  let logged = false;
  return <A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    work.pipe(
      Effect.tapError((error) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) => {
          failures++;
          if (logged || now - loggedAt < QUIET_MS) return Effect.void;
          logged = true;
          loggedAt = now;
          return Effect.logWarning(message, { error });
        }),
      ),
      Effect.tap(() =>
        Effect.suspend(() => {
          const failed = failures;
          const wasLogged = logged;
          failures = 0;
          logged = false;
          return wasLogged
            ? Effect.logInfo(`${message}: works again`, { failures: failed })
            : Effect.void;
        }),
      ),
    );
};
