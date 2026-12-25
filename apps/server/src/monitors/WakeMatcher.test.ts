import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import * as WakeMatcher from "./WakeMatcher.ts";

it.live("matches JavaScript regexes off the event loop", () =>
  Effect.gen(function* () {
    const match = yield* WakeMatcher.make("^ready|done$");
    expect(yield* match(["not yet", "ready now", "all done"])).toEqual(["ready now", "all done"]);
    expect(yield* match(["still waiting"])).toEqual([]);
  }).pipe(Effect.scoped),
);

it.live("matches each state of a line that a progress bar redraws", () =>
  Effect.gen(function* () {
    const match = yield* WakeMatcher.make("^(?:50%|step 5)$");
    const lines = ["10%\r50%\r100%", "10%\r   \rstep 5", "10%\r20%"];
    expect(yield* match(lines)).toEqual(lines.slice(0, 2));
  }).pipe(Effect.scoped),
);

it.live("terminates catastrophic backtracking within the match deadline", () =>
  Effect.gen(function* () {
    const match = yield* WakeMatcher.make("(a+)+$");
    const failure = yield* match([`${"a".repeat(8_000)}!`]).pipe(Effect.flip);
    expect(failure.reason).toBe("match");
    // A new matcher still works after the stuck worker is terminated.
    const next = yield* WakeMatcher.make("ready");
    expect(yield* next(["ready"])).toEqual(["ready"]);
  }).pipe(Effect.scoped),
);

it.live("an answer that came while the server stood still counts", () =>
  Effect.gen(function* () {
    const match = yield* WakeMatcher.make("ready");
    // Go on in the phase of the event loop after which timers come first.
    yield* Effect.yieldNow;
    const matching = yield* match(["ready"]).pipe(Effect.forkChild({ startImmediately: true }));
    const until = performance.now() + 2_200;
    while (performance.now() < until);
    expect(yield* Fiber.join(matching)).toEqual(["ready"]);
  }).pipe(Effect.scoped),
);
