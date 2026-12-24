import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";

/** Under the 60 seconds after which common MCP clients give a silent call up. */
export const ANSWER_WITHIN = Duration.seconds(45);

interface Work<A, E> {
  readonly version: string;
  readonly fiber: Fiber.Fiber<A, E>;
  readonly startedAt: number;
  waiting: number;
  endedAt: number | undefined;
}

/**
 * Long work for callers that must not hang. A call waits `within` for it, then gets the `still`
 * answer while the work goes on; the next call with the same key joins it instead of starting it
 * again. An end nobody was there for is kept for that next call if `keep` says so: a failure, say,
 * that starting over would only hide.
 *
 * A caller that leaves before its answer (Stop) ends the work, unless another still waits for it.
 * A call with another `version` replaces work that is about something out of date.
 */
export const make = <A, E>(options: {
  readonly within?: Duration.Input;
  readonly keep: (exit: Exit.Exit<A, E>) => boolean;
  readonly keepFor: Duration.Input;
}): Effect.Effect<
  <R>(call: {
    readonly key: string;
    readonly version?: string;
    readonly work: Effect.Effect<A, E, R>;
    readonly still: (ranMs: number) => Effect.Effect<A, E, R>;
  }) => Effect.Effect<A, E, R>,
  never,
  Scope.Scope
> =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const starting = yield* KeyedLock.make<string>();
    const works = new Map<string, Work<A, E>>();
    const within = Duration.fromInputUnsafe(options.within ?? ANSWER_WITHIN);
    const keepForMs = Duration.toMillis(Duration.fromInputUnsafe(options.keepFor));

    const drop = (key: string, work: Work<A, E>) => {
      if (works.get(key) === work) works.delete(key);
    };

    /** The running work, or new work, with the caller counted as waiting for it. */
    const join = <R>(key: string, version: string, run: Effect.Effect<A, E, R>) =>
      starting.withLock(
        key,
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          for (const [other, work] of works)
            if (work.endedAt !== undefined && now - work.endedAt >= keepForMs) works.delete(other);
          const known = works.get(key);
          if (known !== undefined && known.version === version) {
            known.waiting += 1;
            return known;
          }
          if (known !== undefined) {
            drop(key, known);
            yield* Fiber.interrupt(known.fiber);
          }
          let endedAt = now;
          const fiber = yield* run.pipe(
            Effect.interruptible,
            Effect.onExit(() =>
              Clock.currentTimeMillis.pipe(Effect.map((ended) => void (endedAt = ended))),
            ),
            Effect.forkIn(scope),
          );
          const work: Work<A, E> = {
            version,
            fiber,
            startedAt: now,
            waiting: 1,
            endedAt: undefined,
          };
          works.set(key, work);
          fiber.addObserver((exit) => {
            work.endedAt = endedAt;
            if (work.waiting > 0 || !options.keep(exit)) drop(key, work);
          });
          return work;
        }),
      );

    return ({ key, version = "", work: run, still }) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const work = yield* join(key, version, run);
          const answer = yield* restore(
            Fiber.await(work.fiber).pipe(Effect.timeoutOption(within)),
          ).pipe(
            Effect.onInterrupt(() => {
              work.waiting -= 1;
              if (work.waiting > 0) return Effect.void;
              drop(key, work);
              return Fiber.interrupt(work.fiber);
            }),
          );
          work.waiting -= 1;
          // It may have ended in the same instant the wait did.
          const exit = Option.getOrUndefined(answer) ?? work.fiber.pollUnsafe();
          if (exit !== undefined) {
            drop(key, work);
            return yield* exit;
          }
          return yield* restore(still((yield* Clock.currentTimeMillis) - work.startedAt));
        }),
      );
  });
