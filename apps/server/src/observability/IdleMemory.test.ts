// @effect-diagnostics nodeBuiltinImport:off - The flags a round sets are V8's own.
import * as NodeModule from "node:module";

import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as IdleMemory from "./IdleMemory.ts";

const mb = (value: number) => value * 1024 * 1024;

/** `gainsMb` is what each collection of a round takes off V8's memory; later ones find nothing. */
const start = (initial: {
  utilization: number;
  rssMb: number;
  afterMb: number;
  gainsMb?: ReadonlyArray<number>;
}) =>
  Effect.gen(function* () {
    const state = {
      collections: 0,
      collecting: false,
      rounds: 0,
      trims: 0,
      heapMb: 700,
      usedMb: 200,
      ...initial,
    };
    let gains = [...(initial.gainsMb ?? [])];
    yield* Layer.build(
      IdleMemory.layerWith({
        sample: Effect.sync(() => ({
          utilization: state.utilization,
          rssBytes: mb(state.rssMb),
          heapBytes: mb(state.heapMb),
          usedHeapBytes: mb(state.usedMb),
        })),
        setCollecting: (on) =>
          Effect.sync(() => {
            state.collecting = on;
            if (on) state.rounds += 1;
          }),
        startCollection: Effect.sync(() => {
          assert.isTrue(state.collecting);
          state.collections += 1;
          state.heapMb -= gains.shift() ?? 0;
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
      yield* TestClock.adjust("10 minutes");
      assert.strictEqual(state.rounds, 1);

      state.rssMb = 420;
      yield* TestClock.adjust("1 minute");
      assert.strictEqual(state.rounds, 2);
    }),
  );

  it.effect("collects again while that returns memory, and stops once it no longer does", () =>
    Effect.gen(function* () {
      const state = yield* start({
        utilization: 0.02,
        rssMb: 900,
        afterMb: 300,
        // One can come back late, so a single empty one is not the end.
        gainsMb: [40, 47, 2, 48, 46],
      });
      yield* TestClock.adjust("30 seconds");
      assert.strictEqual(state.collections, 1);
      yield* TestClock.adjust("20 seconds");
      assert.deepInclude(state, { collecting: false, collections: 7, trims: 1 });
    }),
  );

  it.effect("ends a round as soon as there is work", () =>
    Effect.gen(function* () {
      const state = yield* start({
        utilization: 0.02,
        rssMb: 900,
        afterMb: 300,
        gainsMb: Array.from({ length: 12 }, () => 47),
      });
      yield* TestClock.adjust("34 seconds");
      assert.deepInclude(state, { collecting: true, collections: 3 });
      state.utilization = 0.9;
      yield* TestClock.adjust("20 seconds");
      assert.deepInclude(state, { collecting: false, collections: 3 });
    }),
  );

  it.effect("does not take its own collections for work", () =>
    Effect.gen(function* () {
      const state = yield* start({
        utilization: 0.02,
        rssMb: 900,
        afterMb: 300,
        gainsMb: Array.from({ length: 5 }, () => 47),
      });
      yield* TestClock.adjust("30 seconds");
      state.utilization = 0.45;
      yield* TestClock.adjust("20 seconds");
      assert.deepInclude(state, { collecting: false, collections: 7, trims: 1 });
    }),
  );

  it.effect("returns the memory that a collection of V8's own emptied", () =>
    Effect.gen(function* () {
      const state = yield* start({ utilization: 0.02, rssMb: 900, afterMb: 500 });
      yield* TestClock.adjust("6 minutes");
      assert.strictEqual(state.rounds, 1);

      // The process got smaller, but by less than what is no longer in use.
      Object.assign(state, { rssMb: 450, usedMb: 60, afterMb: 350 });
      yield* TestClock.adjust("1 minute");
      assert.deepInclude(state, { rounds: 2, rssMb: 350 });
      yield* TestClock.adjust("8 minutes");
      assert.strictEqual(state.rounds, 2);
    }),
  );

  it.effect("looks for dropped data every quarter hour, though nothing has grown", () =>
    Effect.gen(function* () {
      const state = yield* start({ utilization: 0.02, rssMb: 900, afterMb: 900 });
      yield* TestClock.adjust("14 minutes");
      assert.strictEqual(state.rounds, 1);
      yield* TestClock.adjust("2 minutes");
      assert.deepInclude(state, { rounds: 2, collections: 4 });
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
          yield* TestClock.adjust("31 seconds");
          assert.isTrue(running.collecting);
          return running;
        }),
      );
      assert.deepInclude(state, { collecting: false, trims: 0 });
    }),
  );

  // V8 compares its running collections with this count and ends the process when they are more.
  // Lowered during its second collection, that is a server that dies while it is quiet.
  it.effect("never changes how many collections V8 allows itself", () =>
    Effect.gen(function* () {
      const flags: Array<string> = [];
      const v8 = process.getBuiltinModule("node:v8");
      const spy = vi.spyOn(v8, "setFlagsFromString").mockImplementation((flag) => {
        flags.push(flag);
      });
      NodeModule.syncBuiltinESMExports();
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          spy.mockRestore();
          NodeModule.syncBuiltinESMExports();
        }),
      );
      const host = IdleMemory.makeNodeHost("linux");
      yield* host.setCollecting(true);
      yield* host.setCollecting(false);
      assert.deepEqual(flags, ["--optimize-for-size", "--no-optimize-for-size"]);
    }),
  );
});
