import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

/**
 * Shares reads of the same thing between callers who need its state as of now or later: one
 * read runs per key, and everyone who asks while it runs shares the next one. So each caller
 * gets the outcome of a read that began after it asked, and sixty agents finishing in one
 * folder cost two reads instead of sixty.
 *
 * An interrupted caller takes no one else with it: the next in line reads for the rest.
 */
export const make = <A, E>() =>
  Effect.gen(function* () {
    const locks = yield* KeyedLock.make<string>();
    const callers = new Map<
      string,
      { count: number; last?: { readonly startedAt: number; readonly exit: Exit.Exit<A, E> } }
    >();
    let clock = 0;

    return <R>(key: string, read: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.suspend(() => {
        const askedAt = ++clock;
        const entry = callers.get(key) ?? { count: 0 };
        callers.set(key, entry);
        entry.count++;
        return locks
          .withLock(
            key,
            Effect.suspend((): Effect.Effect<A, E, R> => {
              if (entry.last !== undefined && entry.last.startedAt > askedAt) {
                return entry.last.exit;
              }
              const startedAt = ++clock;
              return read.pipe(
                Effect.onExit((exit) =>
                  Effect.sync(() => {
                    if (!Exit.hasInterrupts(exit)) entry.last = { startedAt, exit };
                  }),
                ),
              );
            }),
          )
          .pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (--entry.count === 0) callers.delete(key);
              }),
            ),
          );
      });
  });
