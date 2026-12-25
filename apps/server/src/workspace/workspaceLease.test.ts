import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { withWorkspaceLease } from "./workspaceLease.ts";

describe("withWorkspaceLease", () => {
  it.live("lets shared holders overlap", () =>
    Effect.gen(function* () {
      const cwd = "/lease-test/shared";
      const bothIn = yield* Deferred.make<void>();
      let inside = 0;
      const holder = withWorkspaceLease(
        cwd,
        Effect.gen(function* () {
          inside++;
          if (inside === 2) yield* Deferred.succeed(bothIn, undefined);
          yield* Deferred.await(bothIn);
          inside--;
        }),
        "shared",
      );
      yield* Effect.all([holder, holder], { concurrency: 2 }).pipe(Effect.timeout("30 seconds"));
      expect(inside).toBe(0);
    }),
  );

  it.live("an exclusive holder waits for shared holders and keeps new ones out", () =>
    Effect.gen(function* () {
      const cwd = "/lease-test/exclusive";
      const releaseShared = yield* Deferred.make<void>();
      const order: Array<string> = [];
      const shared = yield* withWorkspaceLease(
        cwd,
        Effect.sync(() => order.push("shared-1")).pipe(
          Effect.andThen(Deferred.await(releaseShared)),
        ),
        "shared",
      ).pipe(Effect.forkChild);
      yield* Effect.sleep("20 millis");
      const exclusive = yield* withWorkspaceLease(
        cwd,
        Effect.sync(() => order.push("exclusive")),
      ).pipe(Effect.forkChild);
      yield* Effect.sleep("20 millis");
      const lateShared = yield* withWorkspaceLease(
        cwd,
        Effect.sync(() => order.push("shared-2")),
        "shared",
      ).pipe(Effect.forkChild);
      yield* Effect.sleep("20 millis");
      expect(order).toEqual(["shared-1"]);
      yield* Deferred.succeed(releaseShared, undefined);
      yield* Fiber.join(shared);
      yield* Fiber.join(exclusive);
      yield* Fiber.join(lateShared);
      expect(order).toEqual(["shared-1", "exclusive", "shared-2"]);
    }),
  );

  it.live("an interrupted waiter gives back everything it held", () =>
    Effect.gen(function* () {
      const cwd = "/lease-test/interrupt";
      const releaseShared = yield* Deferred.make<void>();
      const shared = yield* withWorkspaceLease(cwd, Deferred.await(releaseShared), "shared").pipe(
        Effect.forkChild,
      );
      yield* Effect.sleep("20 millis");
      // Waits for the shared holder while holding admission; interrupting it must reopen admission.
      const exclusive = yield* withWorkspaceLease(cwd, Effect.void).pipe(Effect.forkChild);
      yield* Effect.sleep("20 millis");
      yield* Fiber.interrupt(exclusive);
      yield* withWorkspaceLease(cwd, Effect.void, "shared").pipe(Effect.timeout("30 seconds"));
      yield* Deferred.succeed(releaseShared, undefined);
      yield* Fiber.join(shared);
      yield* withWorkspaceLease(cwd, Effect.void).pipe(Effect.timeout("30 seconds"));
    }),
  );

  it.live("random interrupts during contention never leave the checkout locked", () =>
    Effect.gen(function* () {
      const cwd = "/lease-test/stress";
      const fibers = yield* Effect.forEach(
        Array.from({ length: 200 }, (_, index) => index),
        (index) =>
          withWorkspaceLease(cwd, Effect.yieldNow, index % 5 === 0 ? "exclusive" : "shared").pipe(
            Effect.forkChild,
          ),
      );
      yield* Effect.forEach(
        fibers.filter((_, index) => index % 3 === 0),
        (fiber) => Fiber.interrupt(fiber),
      );
      yield* Effect.forEach(fibers, (fiber) => Fiber.await(fiber));
      yield* withWorkspaceLease(cwd, Effect.void).pipe(Effect.timeout("30 seconds"));
      yield* withWorkspaceLease(cwd, Effect.void, "shared").pipe(Effect.timeout("30 seconds"));
    }),
  );
});
