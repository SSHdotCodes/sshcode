import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

const allPermits = Number.MAX_SAFE_INTEGER;
const leases = new Map<
  string,
  { admission: Semaphore.Semaphore; permits: Semaphore.Semaphore; users: number }
>();

type Restore = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;

/**
 * Takes `n` permits, waiting interruptibly until they are free. A permit counts only once it is
 * taken in the uninterruptible caller, as in Effect's own `withPermits`, so an interrupt can never
 * land between taking a permit and the caller's release being in place.
 */
const takeWhenFree = (
  semaphore: Semaphore.Semaphore,
  n: number,
  restore: Restore,
): Effect.Effect<void> => {
  const attempt: Effect.Effect<void> = semaphore
    .takeIfAvailable(n)
    .pipe(
      Effect.flatMap((taken) =>
        taken
          ? Effect.void
          : restore(semaphore.withPermits(n)(Effect.void)).pipe(Effect.andThen(attempt)),
      ),
    );
  return attempt;
};

/** Checkout mutations need an exclusive lease. Startups can share a lease while they use it. */
export const withWorkspaceLease = <A, E, R>(
  cwd: string,
  effect: Effect.Effect<A, E, R>,
  mode: "exclusive" | "shared" = "exclusive",
): Effect.Effect<A, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const lease = leases.get(cwd) ?? {
        admission: Semaphore.makeUnsafe(1),
        permits: Semaphore.makeUnsafe(allPermits),
        users: 0,
      };
      leases.set(cwd, lease);
      lease.users++;
      return lease;
    }),
    (lease) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const permits = mode === "shared" ? 1 : allPermits;
          // Keep admission closed while an exclusive holder waits for existing readers.
          yield* takeWhenFree(lease.admission, 1, restore);
          yield* takeWhenFree(lease.permits, permits, restore).pipe(
            Effect.ensuring(lease.admission.release(1)),
          );
          return yield* restore(effect).pipe(Effect.ensuring(lease.permits.release(permits)));
        }),
      ),
    (lease) =>
      Effect.sync(() => {
        lease.users--;
        if (lease.users === 0) leases.delete(cwd);
      }),
  );
