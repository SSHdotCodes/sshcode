import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopConfig from "../../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopNetworkInterfaces from "../../backend/DesktopNetworkInterfaces.ts";
import * as DesktopServerExposure from "../../backend/DesktopServerExposure.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as DesktopLifecycle from "../../app/DesktopLifecycle.ts";
import { setTailscaleServeEnabled } from "./serverExposure.ts";

const lan = {
  en0: [
    {
      address: "192.168.1.44",
      family: "IPv4" as const,
      internal: false,
      netmask: "255.255.255.0",
      mac: "00:00:00:00:00:00",
      cidr: "192.168.1.44/24",
    },
  ],
} as unknown as DesktopNetworkInterfaces.NetworkInterfaces;

const run = <A, E>(
  use: (
    network: (interfaces: DesktopNetworkInterfaces.NetworkInterfaces) => void,
  ) => Effect.Effect<
    A,
    E,
    DesktopServerExposure.DesktopServerExposure | DesktopAppSettings.DesktopAppSettings
  >,
) =>
  Effect.gen(function* () {
    const baseDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const env = { T3CODE_HOME: baseDir };
    let interfaces: DesktopNetworkInterfaces.NetworkInterfaces = {};
    return yield* use((next) => (interfaces = next)).pipe(
      Effect.provide(
        DesktopServerExposure.layer.pipe(
          Layer.provideMerge(DesktopAppSettings.layer),
          Layer.provideMerge(NodeFileSystem.layer),
          Layer.provideMerge(NodeHttpClient.layerUndici),
          Layer.provideMerge(
            Layer.succeed(
              ChildProcessSpawner.ChildProcessSpawner,
              ChildProcessSpawner.make(() => Effect.die("no spawn")),
            ),
          ),
          Layer.provideMerge(
            Layer.succeed(DesktopNetworkInterfaces.DesktopNetworkInterfaces, {
              read: Effect.sync(() => interfaces),
            }),
          ),
          Layer.provideMerge(DesktopConfig.layerTest(env)),
          Layer.provideMerge(
            DesktopEnvironment.layer({
              dirname: "/repo/apps/desktop/src",
              homeDirectory: baseDir,
              platform: "darwin",
              processArch: "x64",
              appVersion: "1.2.3",
              appPath: "/repo",
              isPackaged: true,
              resourcesPath: "/missing/resources",
              runningUnderArm64Translation: false,
            }).pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest(env))),
            ),
          ),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

it.effect("Keep working gives back the setting itself, not what ran without a network", () =>
  run((network) =>
    Effect.gen(function* () {
      const exposure = yield* DesktopServerExposure.DesktopServerExposure;
      const settings = yield* DesktopAppSettings.DesktopAppSettings;
      yield* settings.setServerExposureMode("network-accessible");
      // Started without a network: runs local-only, and the choice stays for the next start.
      assert.equal((yield* exposure.configureFromSettings({ port: 4173 })).mode, "local-only");
      network(lan);
      yield* exposure.setMode("network-accessible", (restore) => restore.pipe(Effect.orDie));
      assert.equal((yield* settings.get).serverExposureMode, "network-accessible");
    }),
  ),
);

it.effect("Tailscale does not say off while the running server still serves it", () =>
  run(() =>
    Effect.gen(function* () {
      const exposure = yield* DesktopServerExposure.DesktopServerExposure;
      const settings = yield* DesktopAppSettings.DesktopAppSettings;
      yield* settings.setTailscaleServe({ enabled: true, port: Option.none() });
      yield* exposure.configureFromSettings({ port: 4173 });
      // The question about an unsaved drawing, answered with Keep working: nothing restarts.
      const turnOff = setTailscaleServeEnabled.handler({ enabled: false }).pipe(Effect.orDie);
      // The made-up restart needs none of the app's own services.
      // @effect-diagnostics-next-line unsafeEffectTypeAssertion:off
      yield* (turnOff as Effect.Effect<unknown>).pipe(
        Effect.provide(
          Layer.mock(DesktopLifecycle.DesktopLifecycle)({
            relaunch: (_reason, restore) => (restore ?? Effect.void).pipe(Effect.orDie),
          }),
        ),
      );
      assert.isTrue((yield* exposure.getState).tailscaleServeEnabled);
    }),
  ),
);
