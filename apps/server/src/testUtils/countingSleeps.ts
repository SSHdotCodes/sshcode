import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

/**
 * Counts how often anything in `effect` goes to sleep on the test clock. Each sleep is
 * one timer, so it is also one time a real server would be woken. Step the clock one
 * second at a time: a jump of a minute lets a loop that sleeps again run only once.
 */
export const countingSleeps =
  (sleeps: { count: number }) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.flatMap(Clock.clockWith(Effect.succeed), (clock) =>
      Effect.provideService(
        effect,
        Clock.Clock,
        Object.assign(Object.create(clock) as Clock.Clock, {
          sleep: (duration: Parameters<Clock.Clock["sleep"]>[0]) => {
            sleeps.count += 1;
            return clock.sleep(duration);
          },
        }),
      ),
    );
