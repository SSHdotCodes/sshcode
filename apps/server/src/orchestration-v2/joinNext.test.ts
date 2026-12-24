import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";

import * as JoinNext from "./joinNext.ts";

/** A read that ends when the test says so and answers how many reads began before it. */
const makeSlowRead = Effect.gen(function* () {
  const begun = yield* Queue.unbounded<{
    readonly key: string;
    readonly finish: Deferred.Deferred<void, string>;
  }>();
  let reads = 0;
  const read = yield* JoinNext.makeRead((key) =>
    Effect.gen(function* () {
      reads += 1;
      const answer = reads;
      const finish = yield* Deferred.make<void, string>();
      yield* Queue.offer(begun, { key, finish });
      yield* Deferred.await(finish);
      return answer;
    }),
  );
  return { begun, read };
});

it.effect("callers that arrive together share one read; later ones never get its answer", () =>
  Effect.gen(function* () {
    const { begun, read } = yield* makeSlowRead;
    const together = yield* Effect.all(
      Array.from({ length: 60 }, () => read("a")),
      { concurrency: "unbounded" },
    ).pipe(Effect.forkChild);
    const first = yield* Queue.take(begun);
    const late = yield* Effect.all([read("a"), read("a")], { concurrency: "unbounded" }).pipe(
      Effect.forkChild,
    );
    const elsewhere = yield* read("b").pipe(Effect.forkChild);
    // Another key does not wait for the first.
    const other = yield* Queue.take(begun);
    assert.strictEqual(other.key, "b");
    yield* Deferred.succeed(first.finish, undefined);
    assert.deepStrictEqual(new Set(yield* Fiber.join(together)), new Set([1]));
    yield* Deferred.succeed((yield* Queue.take(begun)).finish, undefined);
    assert.deepStrictEqual(yield* Fiber.join(late), [3, 3]);
    yield* Deferred.succeed(other.finish, undefined);
    assert.strictEqual(yield* Fiber.join(elsewhere), 2);
  }).pipe(Effect.scoped),
);

it.effect("each caller gets the shared error, and an interrupted one takes nobody with it", () =>
  Effect.gen(function* () {
    const { begun, read } = yield* makeSlowRead;
    const callers = yield* Effect.forEach([0, 1, 2], () => read("a").pipe(Effect.forkChild));
    const shared = yield* Queue.take(begun);
    yield* Fiber.interrupt(callers[0]!);
    yield* Deferred.fail(shared.finish, "no repository");
    for (const caller of callers.slice(1)) {
      assert.deepStrictEqual(yield* Fiber.await(caller), Exit.fail("no repository"));
    }

    // The last caller to leave ends the read, and the next caller gets a new one.
    const alone = yield* read("a").pipe(Effect.forkChild);
    yield* Queue.take(begun);
    yield* Fiber.interrupt(alone);
    const next = yield* read("a").pipe(Effect.forkChild);
    yield* Deferred.succeed((yield* Queue.take(begun)).finish, undefined);
    assert.strictEqual(yield* Fiber.join(next), 3);
  }).pipe(Effect.scoped),
);

it.effect("a caller is told when the scope closes, also before the work took its first step", () =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const read = yield* JoinNext.makeRead(() => Effect.never).pipe(Scope.provide(scope));
    const waiting = yield* read("a").pipe(Effect.forkChild({ startImmediately: true }));
    yield* Scope.close(scope, Exit.void);
    assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(waiting)));
    const late = yield* read("a").pipe(Effect.forkChild);
    assert.isTrue(Exit.hasInterrupts(yield* Fiber.await(late)));
  }),
);

it.effect("work that fails before it begins still says it served several", () =>
  Effect.gen(function* () {
    const join = yield* JoinNext.make<void, void, string>(() =>
      Effect.andThen(Effect.yieldNow, Effect.fail("gone")),
    );
    const outcomes = yield* Effect.all([join("a", undefined), join("a", undefined)], {
      concurrency: "unbounded",
    });
    for (const outcome of outcomes)
      assert.deepStrictEqual(outcome, { exit: Exit.fail("gone"), shared: true });
  }).pipe(Effect.scoped),
);
