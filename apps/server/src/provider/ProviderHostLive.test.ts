import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProviderHostLive from "./ProviderHostLive.ts";

const layerBaseDeps = Layer.mergeAll(
  ServerConfig.layerTest(process.cwd(), { prefix: "provider-host-live-" }),
  ServerSettings.layerTest(),
  Layer.mock(BackgroundPolicy.BackgroundPolicy)({
    shouldRunScopeWork: () => Effect.succeed(true),
  }),
  Layer.mock(ServerSecretStore.ServerSecretStore)({}),
  Layer.succeed(HostProcess.Environment, {}),
  NodeCrypto.layer,
).pipe(Layer.provideMerge(NodeServices.layer));

describe("ProviderHostLive", () => {
  it.effect("starts agent checks one after another once a start's turns had time to begin", () =>
    Effect.gen(function* () {
      const releasedAfter = (hasSavedStatuses: boolean) =>
        Effect.gen(function* () {
          const activation = yield* Deferred.make<void>();
          const ready = yield* ProviderHostLive.spreadStartupChecks(
            Deferred.await(activation),
            Effect.succeed(hasSavedStatuses),
          );
          const released: number[] = [];
          let startedAt = 0;
          const wait = ready.pipe(
            Effect.andThen(Clock.currentTimeMillis),
            Effect.map((at) => released.push(at - startedAt)),
          );
          yield* Effect.all([wait, wait, wait], { concurrency: "unbounded" }).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          yield* TestClock.adjust("1 minute");
          assert.deepEqual(released, []);
          startedAt = yield* Clock.currentTimeMillis;
          yield* Deferred.succeed(activation, undefined);
          yield* TestClock.adjust("5 seconds");
          // An agent added later is checked at once.
          startedAt = yield* Clock.currentTimeMillis;
          yield* wait;
          return released;
        });
      assert.deepEqual(yield* releasedAfter(true), [2_000, 2_400, 2_800, 0]);
      // The very first start has no saved status to show meanwhile.
      assert.deepEqual(yield* releasedAfter(false), [0, 0, 0, 0]);
    }),
  );

  it.effect("gates initial provider probes behind ServerActivation until the server is ready", () =>
    Effect.gen(function* () {
      const activation = yield* Deferred.make<void>();
      const host = yield* ProviderHost.ProviderHost.pipe(
        Effect.provide(
          ProviderHostLive.layer.pipe(
            Layer.provide(layerBaseDeps),
            Layer.provide(Layer.succeed(ServerActivation, Deferred.await(activation))),
          ),
        ),
      );
      assert.isDefined(host.initialProbeReady);
      const released = yield* Deferred.make<void>();
      const probe = yield* host.initialProbeReady!.pipe(
        Effect.andThen(Deferred.succeed(released, undefined)),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;
      assert.isFalse(yield* Deferred.isDone(released));
      yield* Deferred.succeed(activation, undefined);
      yield* Fiber.join(probe);
      assert.isTrue(yield* Deferred.isDone(released));
    }).pipe(Effect.scoped),
  );

  it.effect("leaves initialProbeReady unset when ServerActivation is absent", () =>
    Effect.gen(function* () {
      const host = yield* ProviderHost.ProviderHost.pipe(
        Effect.provide(ProviderHostLive.layer.pipe(Layer.provide(layerBaseDeps))),
      );
      assert.isUndefined(host.initialProbeReady);
      assert.isUndefined(host.machineInstructions);
      assert.isDefined(host.withBackgroundProbePermit);
      assert.isDefined(host.nextPeriodicProbeOffsetFraction);
    }),
  );

  it.effect("caps concurrent background probes and spreads periodic offsets", () =>
    Effect.gen(function* () {
      const limit = ProviderHostLive.makeBackgroundProbeLimiter(2);
      let active = 0;
      let peak = 0;
      const gates = yield* Effect.all(Array.from({ length: 5 }, () => Deferred.make<void>()));
      const started = yield* Effect.all(Array.from({ length: 5 }, () => Deferred.make<void>()));
      const fibers = yield* Effect.all(
        gates.map((gate, i) =>
          limit(
            Effect.gen(function* () {
              active += 1;
              if (active > peak) peak = active;
              yield* Deferred.succeed(started[i]!, undefined);
              yield* Deferred.await(gate);
              active -= 1;
            }),
          ).pipe(Effect.forkChild({ startImmediately: true })),
        ),
      );
      yield* Deferred.await(started[0]!);
      yield* Deferred.await(started[1]!);
      yield* Effect.yieldNow;
      assert.strictEqual(peak, 2);
      assert.isFalse(yield* Deferred.isDone(started[2]!));
      for (const gate of gates) yield* Deferred.succeed(gate, undefined);
      for (const fiber of fibers) yield* Fiber.join(fiber);
      assert.strictEqual(peak, 2);

      const nextOffset = ProviderHostLive.makePeriodicProbeOffsetAssigner();
      const offsets = Array.from({ length: 10 }, () => nextOffset());
      assert.strictEqual(offsets[0], 0);
      assert.strictEqual(new Set(offsets).size, 10);
      for (const offset of offsets) {
        assert.isAtLeast(offset, 0);
        assert.isBelow(offset, 1);
      }
      const sorted = [...offsets].sort((a, b) => a - b);
      const maxGap = Math.max(...sorted.slice(1).map((v, i) => v - sorted[i]!));
      assert.isBelow(maxGap, 0.25);
    }),
  );
});
