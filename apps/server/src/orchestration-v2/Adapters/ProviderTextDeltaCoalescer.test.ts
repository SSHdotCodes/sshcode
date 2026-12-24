import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  makeProviderTextDeltaCoalescer,
  type ProviderTextDeltaUpdate,
} from "./ProviderTextDeltaCoalescer.ts";

const turnId = "turn-1";
const collect = (beforeEmit: (update: ProviderTextDeltaUpdate) => Effect.Effect<void>) =>
  Effect.gen(function* () {
    const updates: Array<ProviderTextDeltaUpdate> = [];
    const deltas = yield* makeProviderTextDeltaCoalescer({
      flushIntervalMs: 50,
      emit: (update) =>
        Effect.andThen(
          beforeEmit(update),
          Effect.sync(() => void updates.push(update)),
        ),
    });
    return { updates, deltas };
  });
const texts = (updates: ReadonlyArray<ProviderTextDeltaUpdate>) =>
  updates.map((update) => `${update.itemId}:${update.text}${update.completed ? "." : ""}`);

it.effect("sends the whole text so far once per interval", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { updates, deltas } = yield* collect(() => Effect.void);
      yield* deltas.append({ turnId, itemId: "a", delta: "one" });
      yield* deltas.append({ turnId, itemId: "a", delta: " two" });
      yield* deltas.append({ turnId, itemId: "b", delta: "x" });
      yield* TestClock.adjust("49 millis");
      assert.deepEqual(texts(updates), []);
      yield* TestClock.adjust("1 millis");
      assert.deepEqual(texts(updates), ["a:one two", "b:x"]);
      // Nothing new, nothing sent.
      yield* TestClock.adjust("200 millis");
      assert.lengthOf(updates, 2);
      yield* deltas.append({ turnId, itemId: "a", delta: " three" });
      yield* TestClock.adjust("50 millis");
      assert.deepEqual(texts(updates).slice(2), ["a:one two three"]);
    }),
  ),
);

it.effect("keeps text that arrives while an update is being sent", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const sending = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const { updates, deltas } = yield* collect(() =>
        Effect.andThen(Deferred.succeed(sending, undefined), Deferred.await(release)),
      );
      yield* deltas.append({ turnId, itemId: "a", delta: "one" });
      yield* TestClock.adjust("50 millis");
      yield* Deferred.await(sending);
      const late = yield* deltas
        .append({ turnId, itemId: "a", delta: " two" })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(late);
      yield* TestClock.adjust("50 millis");
      assert.deepEqual(texts(updates), ["a:one", "a:one two"]);
    }),
  ),
);

it.effect("ends an item with its text and starts it afresh afterwards", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { updates, deltas } = yield* collect(() => Effect.void);
      yield* deltas.append({ turnId, itemId: "a", delta: "draft" });
      assert.strictEqual(yield* deltas.complete({ turnId, itemId: "a" }), "draft");
      assert.strictEqual(
        yield* deltas.complete({ turnId, itemId: "b", finalText: "given" }),
        "given",
      );
      assert.strictEqual(yield* deltas.complete({ turnId, itemId: "c", emitEmpty: false }), "");
      yield* TestClock.adjust("50 millis");
      assert.deepEqual(texts(updates), ["a:draft.", "b:given."]);
      yield* deltas.append({ turnId, itemId: "a", delta: "new" });
      yield* TestClock.adjust("50 millis");
      assert.deepEqual(texts(updates).slice(2), ["a:new"]);
    }),
  ),
);

it.effect("ends every item of one turn, and only that turn", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { updates, deltas } = yield* collect(() => Effect.void);
      yield* deltas.append({ turnId, itemId: "a", delta: "kept" });
      yield* deltas.append({ turnId, itemId: "b", delta: "dropped" });
      yield* deltas.append({ turnId: "turn-2", itemId: "a", delta: "other" });
      yield* deltas.reset(turnId, "a");
      yield* deltas.append({ turnId, itemId: "a", delta: "again" });
      yield* deltas.flushTurn(turnId, (itemId) => itemId === "b");
      assert.deepEqual(
        updates.map(({ itemId, text, discarded }) => [itemId, text, discarded === true]),
        [
          ["a", "again", false],
          ["b", "", true],
        ],
      );
      yield* TestClock.adjust("50 millis");
      assert.deepEqual(texts(updates).slice(2), ["a:other"]);
    }),
  ),
);
