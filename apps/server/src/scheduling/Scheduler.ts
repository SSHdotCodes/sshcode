import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { forkParked } from "../serverActivation.ts";

/**
 * Whether work last done at `lastMs` is due again. Work done in the future is from before
 * the computer's clock was set back, and would otherwise stop until the clock caught up.
 */
export const intervalPassed = (lastMs: number, nowMs: number, intervalMs: number) =>
  Math.abs(nowMs - lastMs) >= intervalMs;

/** Sources load due work from their durable state; registration owns its execution lifetime. */
export class Scheduler extends Context.Service<
  Scheduler,
  {
    readonly register: <E, R>(
      name: string,
      runDueWork: Effect.Effect<void, E, R>,
    ) => Effect.Effect<void, never, R | Scope.Scope>;
  }
>()("t3/scheduling/Scheduler") {}

const make = Effect.fnUntraced(function* (every: Duration.Input) {
  const sources = yield* Ref.make(new Map<symbol, Effect.Effect<void>>());
  const register: Scheduler["Service"]["register"] = Effect.fn("Scheduler.register")(function* <
    E,
    R,
  >(name: string, runDueWork: Effect.Effect<void, E, R>) {
    const scope = yield* Effect.scope;
    const context = yield* Effect.context<R>();
    const permit = yield* Semaphore.make(1);
    const run = runDueWork.pipe(
      Effect.provideContext(context),
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("Scheduler source failed", { source: name, cause }),
      ),
      permit.withPermitsIfAvailable(1),
      Effect.forkIn(scope),
      Effect.asVoid,
    );
    const id = Symbol(name);
    yield* Effect.acquireRelease(
      Ref.update(sources, (current) => new Map(current).set(id, run)),
      () =>
        Ref.update(sources, (current) => {
          const next = new Map(current);
          next.delete(id);
          return next;
        }),
    );
    // Due work waits for startup recovery, which would cancel runs it started.
    yield* forkParked(run);
  });
  const tick = Ref.get(sources).pipe(
    Effect.flatMap((current) => Effect.forEach(current.values(), (run) => run, { discard: true })),
  );
  // One clock for all due-work sources. A slow source cannot block another
  // source or overlap itself, and no extra missed-tick backlog is queued.
  yield* forkParked(Effect.sleep(every).pipe(Effect.andThen(tick), Effect.forever));
  return Scheduler.of({ register });
});

/** Tests that let days pass look less often: the clock stops for every look. */
export const layerEvery = (every: Duration.Input) => Layer.effect(Scheduler, make(every));

export const layer = layerEvery("5 seconds");
