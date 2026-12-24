import type { ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

/**
 * Runs each thread's reactions in the background, in the order they were asked for. A reaction
 * waiting on one thread's lock does not hold up another thread's.
 */
export const makeThreadReactionLine = () => {
  const tails = new Map<ThreadId, Deferred.Deferred<void>>();
  return Effect.fnUntraced(function* <R>(
    threadId: ThreadId,
    reaction: Effect.Effect<void, never, R>,
  ) {
    const done = yield* Deferred.make<void>();
    const previous = tails.get(threadId);
    tails.set(threadId, done);
    yield* (
      previous === undefined
        ? reaction
        : // Finishing a reaction wakes the next one inside its own call stack. Archiving a chat
          // queues thousands, and without the yield they overflow the stack: that kills a
          // reaction in the middle of a transaction, and no later write can start.
          Deferred.await(previous).pipe(Effect.andThen(Effect.yieldNow), Effect.andThen(reaction))
    ).pipe(
      Effect.ensuring(
        Effect.suspend(() => {
          if (tails.get(threadId) === done) tails.delete(threadId);
          return Deferred.succeed(done, undefined);
        }),
      ),
      Effect.forkDetach,
    );
  });
};
