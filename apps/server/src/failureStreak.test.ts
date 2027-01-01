import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as TestClock from "effect/testing/TestClock";

import { logFailureStreak } from "./failureStreak.ts";

it.effect("says once that background work fails, and once that it works again", () => {
  const lines: unknown[] = [];
  const logger = Logger.make(({ logLevel, message }) => void lines.push([logLevel, message]));
  return Effect.gen(function* () {
    const streak = logFailureStreak("could not tidy up");
    const fail = streak(Effect.fail("disk")).pipe(Effect.ignore);
    const work = streak(Effect.succeed(1));
    const warning = ["Warn", ["could not tidy up", { error: "disk" }]];
    yield* work;
    yield* Effect.all([fail, fail, fail, work, work]);
    expect(lines).toEqual([warning, ["Info", ["could not tidy up: works again", { failures: 3 }]]]);
    // Failing every other time, as on a full disk, is not worth a line each time.
    yield* Effect.all([fail, work, fail, work]);
    expect(lines).toHaveLength(2);
    yield* TestClock.adjust("1 hour");
    yield* Effect.all([fail, fail]);
    expect(lines.slice(2)).toEqual([warning]);
  }).pipe(Effect.provide(Logger.layer([logger])));
});
