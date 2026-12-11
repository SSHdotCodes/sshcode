import { it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import { expect } from "vite-plus/test";

import * as DesktopBackendManager from "../../backend/DesktopBackendManager.ts";
import * as DesktopBackendPool from "../../backend/DesktopBackendPool.ts";
import { installLocalEnvironmentBootstrapsBroadcast } from "./localEnvironmentBootstraps.ts";

const stubPrimary: DesktopBackendManager.DesktopBackendInstance = {
  id: DesktopBackendManager.PRIMARY_INSTANCE_ID,
  label: Effect.succeed("This Mac"),
  start: Effect.void,
  stop: () => Effect.void,
  currentConfig: Effect.succeed(Option.none()),
  snapshot: Effect.succeed({
    desiredRunning: true,
    ready: true,
    activePid: Option.none(),
    restartAttempt: 0,
    restartScheduled: false,
  }),
  waitForReady: () => Effect.succeed(true),
};

it.effect("broadcasts local environment bootstrap changes when the backend pool updates", () =>
  Effect.gen(function* () {
    const events = yield* PubSub.unbounded<void>();
    const secondBroadcast = yield* Deferred.make<void>();
    let broadcasts = 0;

    yield* installLocalEnvironmentBootstrapsBroadcast({
      broadcast: () => {
        broadcasts += 1;
        if (broadcasts === 2) {
          Deferred.doneUnsafe(secondBroadcast, Effect.void);
        }
      },
    }).pipe(
      Effect.provide(
        DesktopBackendPool.layerTest([stubPrimary], {
          topologyChanges: Stream.fromPubSub(events),
        }),
      ),
    );

    // Let the forked Stream.fromPubSub subscriber attach before publishing.
    yield* Effect.yieldNow;
    yield* PubSub.publish(events, undefined);
    yield* PubSub.publish(events, undefined);
    yield* Deferred.await(secondBroadcast);

    expect(broadcasts).toBe(2);
  }),
);

it.effect(
  "isolates per-window send failures and keeps broadcasting subsequent topology updates",
  () =>
    Effect.gen(function* () {
      const events = yield* PubSub.unbounded<void>();
      const secondDelivered = yield* Deferred.make<void>();
      let healthyDeliveries = 0;

      const throwingWindow = {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          send: () => {
            throw new Error("Render frame was disposed");
          },
        },
      };
      const destroyedWindow = {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => true,
          send: () => {
            throw new Error("Should skip destroyed webContents");
          },
        },
      };
      const healthyWindow = {
        isDestroyed: () => false,
        webContents: {
          isDestroyed: () => false,
          send: () => {
            healthyDeliveries += 1;
            if (healthyDeliveries === 2) {
              Deferred.doneUnsafe(secondDelivered, Effect.void);
            }
          },
        },
      };

      yield* installLocalEnvironmentBootstrapsBroadcast({
        getWindows: () => [throwingWindow, destroyedWindow, healthyWindow],
      }).pipe(
        Effect.provide(
          DesktopBackendPool.layerTest([stubPrimary], {
            topologyChanges: Stream.fromPubSub(events),
          }),
        ),
      );

      yield* Effect.yieldNow;
      yield* PubSub.publish(events, undefined);
      yield* PubSub.publish(events, undefined);
      yield* Deferred.await(secondDelivered);

      expect(healthyDeliveries).toBe(2);
    }),
);
