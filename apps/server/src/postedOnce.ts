import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

const REMEMBERED_POSTS = 1_000;

/**
 * Posts, or makes, once per `clientRequestId`. A client whose connection broke on the way sends
 * the same request again and gets what became of the first one, so that one is finished even
 * though nobody waits for it any more. A refused one is forgotten: the next try is a new one.
 * Kept in memory, so a restart of the server forgets it too. Make one per service, whose
 * operations all answer with an `A`.
 */
export function makePostedOnce<E, A = void>() {
  const posts = new Map<string, Deferred.Deferred<A, E>>();
  return <I extends { readonly clientRequestId?: string }>(
    operation: string,
    post: (input: I) => Effect.Effect<A, E>,
  ): ((input: I) => Effect.Effect<A, E>) =>
    (input) =>
      Effect.suspend(() => {
        if (input.clientRequestId === undefined) return post(input);
        const key = `${operation}:${input.clientRequestId}`;
        const earlier = posts.get(key);
        if (earlier !== undefined) return Deferred.await(earlier);
        const answer = Deferred.makeUnsafe<A, E>();
        const oldest = posts.size >= REMEMBERED_POSTS ? posts.keys().next().value : undefined;
        if (oldest !== undefined) posts.delete(oldest);
        posts.set(key, answer);
        return post(input).pipe(
          Effect.onExit((exit) => {
            if (Exit.isFailure(exit)) posts.delete(key);
            return Deferred.done(answer, exit);
          }),
          Effect.uninterruptible,
        );
      });
}
