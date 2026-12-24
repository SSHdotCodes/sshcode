import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as AnswerSoon from "./answerSoon.ts";

const fixture = Effect.gen(function* () {
  const soon = yield* AnswerSoon.make<string, string>({
    within: "45 seconds",
    keep: Exit.isFailure,
    keepFor: "5 minutes",
  });
  let starts = 0;
  let stops = 0;
  const end = yield* Deferred.make<string, string>();
  const call = (version?: string) =>
    soon({
      key: "same",
      ...(version === undefined ? {} : { version }),
      work: Effect.suspend(() => {
        starts += 1;
        return Deferred.await(end);
      }).pipe(Effect.onInterrupt(() => Effect.sync(() => void (stops += 1)))),
      still: (ranMs) => Effect.succeed(`still ${ranMs / 1_000}`),
    });
  const callFor = (wait: "1 second" | "45 seconds", version?: string) =>
    Effect.gen(function* () {
      const fiber = yield* call(version).pipe(Effect.exit, Effect.forkChild);
      yield* TestClock.adjust(wait);
      return yield* Fiber.join(fiber);
    });
  return { call, callFor, end, starts: () => starts, stops: () => stops };
});

it.effect("answers in time, and the next call joins the same work", () =>
  Effect.gen(function* () {
    const { call, callFor, end, starts } = yield* fixture;
    expect(yield* callFor("45 seconds")).toEqual(Exit.succeed("still 45"));
    expect(yield* callFor("45 seconds")).toEqual(Exit.succeed("still 90"));
    const last = yield* call().pipe(Effect.forkChild);
    yield* TestClock.adjust("1 second");
    yield* Deferred.succeed(end, "done");
    expect(yield* Fiber.join(last)).toBe("done");
    expect(starts()).toBe(1);
  }),
);

it.effect("a failure between two calls is told, once; a result is not kept", () =>
  Effect.gen(function* () {
    const failed = yield* fixture;
    yield* failed.callFor("45 seconds");
    yield* Deferred.fail(failed.end, "no room");
    yield* TestClock.adjust("1 minute");
    expect(yield* Effect.exit(failed.call())).toEqual(Exit.fail("no room"));
    expect(failed.starts()).toBe(1);
    yield* Effect.exit(failed.call());
    expect(failed.starts()).toBe(2);

    const done = yield* fixture;
    yield* done.callFor("45 seconds");
    yield* Deferred.succeed(done.end, "done");
    yield* TestClock.adjust("1 second");
    yield* done.call();
    expect(done.starts()).toBe(2);
  }),
);

it.effect("an old failure is not told for a call made much later", () =>
  Effect.gen(function* () {
    const { call, callFor, end, starts } = yield* fixture;
    yield* callFor("45 seconds");
    yield* Deferred.fail(end, "no room");
    yield* TestClock.adjust("5 minutes");
    yield* Effect.exit(call());
    expect(starts()).toBe(2);
  }),
);

it.effect("a caller that leaves ends the work, unless another one waits for it", () =>
  Effect.gen(function* () {
    const { call, starts, stops } = yield* fixture;
    const first = yield* call().pipe(Effect.forkChild);
    const second = yield* call().pipe(Effect.forkChild);
    yield* TestClock.adjust("1 second");
    yield* Fiber.interrupt(first);
    expect(stops()).toBe(0);
    yield* Fiber.interrupt(second);
    expect(stops()).toBe(1);
    expect(starts()).toBe(1);
  }),
);

it.effect("a call about something newer replaces the running work", () =>
  Effect.gen(function* () {
    const { callFor, starts, stops } = yield* fixture;
    yield* callFor("45 seconds", "commit 1");
    expect(yield* callFor("45 seconds", "commit 2")).toEqual(Exit.succeed("still 45"));
    expect(starts()).toBe(2);
    expect(stops()).toBe(1);
  }),
);

it.effect("the work ends with the server", () =>
  Effect.gen(function* () {
    let stops = () => 0;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const made = yield* fixture;
        stops = made.stops;
        yield* made.callFor("45 seconds");
      }),
    );
    expect(stops()).toBe(1);
  }),
);
