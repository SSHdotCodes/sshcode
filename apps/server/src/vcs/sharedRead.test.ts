import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";

import * as SharedRead from "./sharedRead.ts";

/** A read that reports the state it began with, and ends when its gate opens. */
const makeReads = Effect.gen(function* () {
  const shared = yield* SharedRead.make<string, string>();
  const gates: Array<Deferred.Deferred<void, string>> = [];
  let state = "initial";
  const read = Effect.gen(function* () {
    const gate = yield* Deferred.make<void, string>();
    const began = state;
    gates.push(gate);
    yield* Deferred.await(gate);
    return began;
  });
  return {
    gates,
    change: (next: string) => {
      state = next;
    },
    ask: (key = "folder") => Effect.forkChild(shared(key, read), { startImmediately: true }),
  };
});

it.effect("callers during a read share the next one, which sees what they changed", () =>
  Effect.gen(function* () {
    const reads = yield* makeReads;
    const first = yield* reads.ask();
    reads.change("edited");
    const rest = yield* Effect.all(Array.from({ length: 5 }, () => reads.ask()));
    const elsewhere = yield* reads.ask("other folder");
    expect(reads.gates).toHaveLength(2);
    yield* Deferred.succeed(reads.gates[1]!, undefined);
    expect(yield* Fiber.join(elsewhere)).toBe("edited");

    yield* Deferred.succeed(reads.gates[0]!, undefined);
    expect(yield* Fiber.join(first)).toBe("initial");
    yield* Effect.yieldNow;
    expect(reads.gates).toHaveLength(3);
    // Asked after the shared read began, so it must not settle for that one.
    reads.change("edited again");
    const late = yield* reads.ask();
    yield* Deferred.succeed(reads.gates[2]!, undefined);
    expect(yield* Effect.forEach(rest, Fiber.join)).toEqual(Array(5).fill("edited"));
    yield* Effect.yieldNow;
    expect(reads.gates).toHaveLength(4);
    yield* Deferred.succeed(reads.gates[3]!, undefined);
    expect(yield* Fiber.join(late)).toBe("edited again");
  }),
);

it.effect("an interrupted caller leaves the read to the others", () =>
  Effect.gen(function* () {
    const reads = yield* makeReads;
    const first = yield* reads.ask();
    const second = yield* reads.ask();
    const third = yield* reads.ask();
    yield* Deferred.succeed(reads.gates[0]!, undefined);
    yield* Fiber.join(first);
    yield* Effect.yieldNow;
    expect(reads.gates).toHaveLength(2);
    yield* Fiber.interrupt(second);
    yield* Effect.yieldNow;
    expect(reads.gates).toHaveLength(3);
    yield* Deferred.succeed(reads.gates[2]!, undefined);
    expect(yield* Fiber.join(third)).toBe("initial");
  }),
);

it.effect("a failed read fails those who shared it, and the next caller reads again", () =>
  Effect.gen(function* () {
    const reads = yield* makeReads;
    const first = yield* reads.ask();
    const sharing = yield* Effect.all([reads.ask(), reads.ask()]);
    yield* Deferred.succeed(reads.gates[0]!, undefined);
    yield* Fiber.join(first);
    yield* Effect.yieldNow;
    yield* Deferred.fail(reads.gates[1]!, "index locked");
    for (const fiber of sharing) {
      expect(yield* Fiber.await(fiber)).toEqual(Exit.fail("index locked"));
    }
    const next = yield* reads.ask();
    yield* Deferred.succeed(reads.gates[2]!, undefined);
    expect(yield* Fiber.join(next)).toBe("initial");
  }),
);
