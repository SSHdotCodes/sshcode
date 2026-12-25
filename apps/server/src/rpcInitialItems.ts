import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

/** A request-owned prefix, consumed once before its RPC's live stream. */
export function rpcInitialItems<A>(items: ReadonlyArray<A>): Stream.Stream<A> {
  let pending: ReadonlyArray<A> | undefined = items;
  return Stream.unwrap(
    Effect.sync(() => {
      const initial = pending;
      // concat keeps its initial stream definition alive during the live tail.
      // That definition must no longer own delivered snapshots or replay rows.
      pending = undefined;
      return initial === undefined ? Stream.empty : Stream.fromIterable(initial);
    }),
  );
}

/**
 * The state, then the state again after changes. Listening starts before the first read: the
 * next pull waits for the client's ack, and a change until then would not show until another.
 */
export const stateAfterChanges = <A, E, R, E2, R2>(
  state: Effect.Effect<A, E, R>,
  changes: Stream.Stream<unknown, E2, R2>,
): Stream.Stream<A, E | E2, R | R2> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const changed = yield* Queue.sliding<void, E2 | Cause.Done>(1);
      yield* changes.pipe(
        Stream.runForEach(() => Queue.offer(changed, undefined)),
        Effect.onExit((exit) =>
          Exit.isFailure(exit) ? Queue.failCause(changed, exit.cause) : Queue.end(changed),
        ),
        Effect.forkScoped({ startImmediately: true }),
      );
      return Stream.concat(
        Stream.fromEffect(state),
        Stream.fromQueue(changed).pipe(Stream.mapEffect(() => state)),
      );
    }),
  );
