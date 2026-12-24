import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";

import { makeThreadReactionLine } from "./ThreadReactionLine.ts";

const big = ThreadId.make("thread:big");
const other = ThreadId.make("thread:other");

it.effect("runs a long line in order without piling up on the call stack", () =>
  Effect.gen(function* () {
    const react = makeThreadReactionLine();
    const gate = yield* Deferred.make<void>();
    const finished = yield* Deferred.make<void>();
    const ran: Array<number> = [];
    const count = 20_000;
    yield* react(big, Deferred.await(gate));
    for (let index = 0; index < count; index++) {
      yield* react(
        big,
        Effect.sync(() => {
          ran.push(index);
        }),
      );
    }
    yield* react(big, Deferred.succeed(finished, undefined));
    yield* Deferred.succeed(gate, undefined);
    yield* Deferred.await(finished);
    assert.deepStrictEqual(
      ran,
      Array.from({ length: count }, (_, index) => index),
    );
  }),
);

it.effect("one thread's waiting reaction does not hold up another thread", () =>
  Effect.gen(function* () {
    const react = makeThreadReactionLine();
    const gate = yield* Deferred.make<void>();
    const otherRan = yield* Deferred.make<void>();
    const bigRan = yield* Deferred.make<void>();
    yield* react(big, Deferred.await(gate));
    yield* react(big, Deferred.succeed(bigRan, undefined));
    yield* react(other, Deferred.succeed(otherRan, undefined));
    yield* Deferred.await(otherRan);
    assert.isFalse(yield* Deferred.isDone(bigRan));
    yield* Deferred.succeed(gate, undefined);
    yield* Deferred.await(bigRan);
  }),
);

it.effect("a reaction that dies lets the next one run", () =>
  Effect.gen(function* () {
    const react = makeThreadReactionLine();
    const ran = yield* Deferred.make<void>();
    yield* react(big, Effect.die("broken"));
    yield* react(big, Deferred.succeed(ran, undefined));
    yield* Deferred.await(ran);
  }),
);
