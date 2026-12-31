import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as Semaphore from "effect/Semaphore";

export interface KeyedLock<Key> {
  /** Runs `effect` once no other holder of `key` is running. Queued waiters go first-in, first-out. */
  readonly withLock: <A, E, R>(key: Key, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  /** The keys someone holds or waits on right now. */
  readonly activeKeys: Effect.Effect<ReadonlyArray<Key>>;
}

interface LockEntry {
  readonly semaphore: Semaphore.Semaphore;
  readonly users: number;
}

/**
 * Mutual exclusion per key. A key's lock exists only while someone holds or
 * waits on it, so locks for keys that come and go never accumulate. Not
 * reentrant: taking a key while already holding it deadlocks.
 *
 * Keys compare like `Map` keys (by value for strings and numbers). The lock is
 * not tied to a scope, so it keeps working for as long as anyone references it.
 */
export const make = <Key>(waitSpan?: string): Effect.Effect<KeyedLock<Key>> =>
  Effect.gen(function* () {
    const locks = yield* Ref.make<ReadonlyMap<Key, LockEntry>>(new Map());

    const acquire = (key: Key) =>
      Effect.flatMap(Semaphore.make(1), (candidate) =>
        Ref.modify(locks, (current) => {
          const existing = current.get(key);
          const semaphore = existing?.semaphore ?? candidate;
          const next = new Map(current);
          next.set(key, { semaphore, users: (existing?.users ?? 0) + 1 });
          return [{ semaphore, contended: existing !== undefined }, next] as const;
        }),
      );

    const release = (key: Key) =>
      Ref.update(locks, (current) => {
        const existing = current.get(key);
        if (existing === undefined) return current;
        const next = new Map(current);
        if (existing.users === 1) {
          next.delete(key);
        } else {
          next.set(key, { ...existing, users: existing.users - 1 });
        }
        return next;
      });

    return {
      withLock: (key, effect) =>
        Effect.acquireUseRelease(
          acquire(key),
          ({ semaphore, contended }) =>
            waitSpan === undefined || !contended
              ? semaphore.withPermit(effect)
              : Effect.useSpan(waitSpan, (span) =>
                  // withPermit installs the release before cancellation can reach the new holder.
                  // End the wait span here, or on exit if we were cancelled while still waiting.
                  semaphore.withPermit(
                    Effect.gen(function* () {
                      const timed = yield* References.TracerTimingEnabled;
                      span.end(timed ? yield* Clock.currentTimeNanos : 0n, Exit.void);
                      return yield* effect;
                    }),
                  ),
                ),
          () => release(key),
        ),
      activeKeys: Effect.map(Ref.get(locks), (current) => Array.from(current.keys())),
    } satisfies KeyedLock<Key>;
  });
