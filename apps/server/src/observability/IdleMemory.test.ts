import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as IdleMemory from "./IdleMemory.ts";

const mb = (value: number) => value * 1024 * 1024;

const start = (initial: { utilization: number; rssMb: number; afterMb: number }) =>
  Effect.gen(function* () {
    const state = { ...initial, collecting: false, rounds: 0, trims: 0 };
    yield* Layer.build(
      IdleMemory.layerWith({
        sample: Effect.sync(() => ({ utilization: state.utilization, rssBytes: mb(state.rssMb) })),
        setCollecting: (on) =>
          Effect.sync(() => {
            state.collecting = on;
            if (on) state.rounds += 1;
          }),
        trimNative: Effect.sync(() => {
          state.trims += 1;
          state.rssMb = state.afterMb;
        }),
      }),
    );
    return state;
  });

describe("IdleMemory", () => {
  it.effect("returns memory once the server is quiet, and again only after it has regrown", () =>
    Effect.gen(function* () {
      const state = yield* start({ utilization: 0.6, rssMb: 900, afterMb: 300 });
      yield* TestClock.adjust("5 minutes");
      assert.strictEqual(state.rounds, 0);

      state.utilization = 0.02;
      yield* TestClock.adjust("30 seconds");
      assert.deepInclude(state, { collecting: true, rounds: 1, trims: 0 });
      yield* TestClock.adjust("10 seconds");
      assert.deepInclude(state, { collecting: false, trims: 1, rssMb: 300 });

      state.rssMb = 350;
      yield* TestClock.adjust("20 minutes");
      assert.strictEqual(state.rounds, 1);

      state.rssMb = 420;
      yield* TestClock.adjust("1 minute");
      assert.strictEqual(state.rounds, 2);
    }),
  );

  it.effect("leaves at least five minutes between rounds in light use", () =>
    Effect.gen(function* () {
      const state = yield* start({ utilization: 0.1, rssMb: 900, afterMb: 900 });
      yield* TestClock.adjust("40 seconds");
      assert.strictEqual(state.rounds, 1);
      state.rssMb = 1200;
      yield* TestClock.adjust("4 minutes");
      assert.strictEqual(state.rounds, 1);
      yield* TestClock.adjust("1 minute");
      assert.strictEqual(state.rounds, 2);
    }),
  );

  it.effect("never leaves V8 in its saving mode when the server stops during a round", () =>
    Effect.gen(function* () {
      const state = yield* Effect.scoped(
        Effect.gen(function* () {
          const running = yield* start({ utilization: 0, rssMb: 900, afterMb: 300 });
          yield* TestClock.adjust("35 seconds");
          assert.isTrue(running.collecting);
          return running;
        }),
      );
      assert.deepInclude(state, { collecting: false, trims: 0 });
    }),
  );
});
