import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Effect from "effect/Effect";
import type * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import type * as Scope from "effect/Scope";

/** How shared work ended, and whether it served more than one caller. */
export interface JoinedOutcome<A, E> {
  readonly exit: Exit.Exit<A, E>;
  readonly shared: boolean;
}

/**
 * Lets callers that want the same thing at the same time have it done once. A caller joins only
 * work that has not begun: whoever asks while it runs gets the next one, so nobody is handed an
 * answer from before they asked.
 *
 * The work belongs to none of its callers. One that is interrupted just leaves; the work ends
 * early only when the last one does. How it failed is reported to each caller, who decides.
 *
 * It runs in the trace of the caller that asked first.
 *
 * `run` calls `begin` when the work really starts. From then on nobody can join, and it answers
 * what the callers that did join asked for.
 */
export const make = <Item, A, E>(
  run: (key: string, begin: Effect.Effect<ReadonlyArray<Item>>) => Effect.Effect<A, E>,
): Effect.Effect<
  (key: string, item: Item) => Effect.Effect<JoinedOutcome<A, E>>,
  never,
  Scope.Scope
> =>
  Effect.gen(function* () {
    interface Group {
      readonly items: Map<symbol, Item>;
      shared: boolean;
      worker: Fiber.Fiber<A, E> | undefined;
    }
    const scope = yield* Effect.scope;
    /** At most one per key: the group whose work has not begun. */
    const open = new Map<string, Group>();
    const close = (key: string, group: Group) => {
      if (open.get(key) === group) open.delete(key);
    };

    const start = (key: string, group: Group) =>
      run(
        key,
        Effect.sync(() => {
          close(key, group);
          group.shared = group.items.size > 1;
          return [...group.items.values()];
        }),
      ).pipe(
        Effect.interruptible,
        Effect.forkIn(scope),
        // Seen by the fiber and not by the work: a closing scope can end it before its first step,
        // and its callers must still hear of it.
        Effect.tap((worker) =>
          Effect.sync(() =>
            worker.addObserver(() => {
              close(key, group);
              group.shared ||= group.items.size > 1;
            }),
          ),
        ),
      );

    return (key, item) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          let group = open.get(key);
          if (group === undefined) {
            group = { items: new Map(), shared: false, worker: undefined };
            open.set(key, group);
          }
          const joined = group;
          const caller = Symbol(key);
          joined.items.set(caller, item);
          const worker = (joined.worker ??= yield* start(key, joined));
          const exit = yield* restore(Fiber.await(worker)).pipe(
            Effect.onInterrupt(() => {
              joined.items.delete(caller);
              if (joined.items.size > 0) return Effect.void;
              // Closed before it is stopped, so a new caller cannot join work that is ending.
              close(key, joined);
              return Fiber.interrupt(worker);
            }),
          );
          return { exit, shared: joined.shared };
        }),
      );
  });

/**
 * A read whose callers share the next run of it, one run per key at a time. Everyone who shares
 * a run gets its result or its error, exactly as if they had read for themselves.
 */
export const makeRead = <A, E>(
  read: (key: string) => Effect.Effect<A, E>,
): Effect.Effect<(key: string) => Effect.Effect<A, E>, never, Scope.Scope> =>
  Effect.gen(function* () {
    const locks = yield* KeyedLock.make<string>();
    const join = yield* make<void, A, E>((key, begin) =>
      // Callers that arrive together, such as sixty delegations in one step, all get in.
      locks.withLock(key, Effect.yieldNow.pipe(Effect.andThen(begin), Effect.andThen(read(key)))),
    );
    return (key) => join(key, undefined).pipe(Effect.flatMap(({ exit }) => exit));
  });
