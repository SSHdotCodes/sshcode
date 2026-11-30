// Review 1 of t3/push-e2e-devices: an acknowledged removal must never come back.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { nodeNoisePrimitives } from "@t3tools/shared/e2e/node";
import { generateKeyPair } from "@t3tools/shared/e2e/primitives";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import * as Secrets from "../auth/ServerSecretStore.ts";
import * as Config from "../config.ts";
import * as Devices from "./E2eDeviceStore.ts";

const layer = Layer.mergeAll(
  NodeServices.layer,
  Config.layerTest(process.cwd(), { prefix: "t3-e2e-store-review-" }).pipe(
    Layer.provide(NodeServices.layer),
  ),
);
const withStore = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provide(Devices.layer.pipe(Layer.provide(Secrets.layer))));

const paths = Effect.gen(function* () {
  const config = yield* Config.ServerConfig;
  const path = yield* Path.Path;
  return { current: path.join(config.secretsDir, "e2e-devices.bin") };
});

function publicKey() {
  const pair = generateKeyPair(nodeNoisePrimitives);
  pair.privateKey.fill(0);
  return pair.publicKey;
}

const add = (label: string, key = publicKey()) =>
  Effect.gen(function* () {
    const store = yield* Devices.E2eDeviceStore;
    const device = yield* store.addDevice(
      key,
      { label, kind: "ios", enrolledVia: "qr" },
      { hasLiveGrant: () => false },
    );
    return { device, key };
  });

// Enroll a phone and a laptop, then remove the phone (stolen) and get the acknowledgement.
const enrollThenRemoveStolenPhone = withStore(
  Effect.gen(function* () {
    const store = yield* Devices.E2eDeviceStore;
    const stolen = yield* add("Stolen phone");
    yield* add("Laptop");
    expect(yield* store.removeDevice(stolen.device.id)).toBe(true);
    expect(yield* store.findDevice(stolen.key)).toBeUndefined();
    return stolen.key;
  }),
);

const stolenKeyIsEnrolled = (key: Uint8Array) =>
  withStore(
    Effect.gen(function* () {
      const store = yield* Devices.E2eDeviceStore;
      const state = yield* store.state;
      if (state.status === "locked") return false;
      return (yield* store.findDevice(key)) !== undefined;
    }),
  );

it.effect("an acknowledged removal stays removed when the current file is later damaged", () =>
  Effect.gen(function* () {
    const key = yield* enrollThenRemoveStolenPhone;
    const p = yield* paths;
    const fs = yield* FileSystem.FileSystem;
    // Any damage to the current file alone: a torn sector, a bad restore, an editor.
    yield* fs.writeFileString(p.current, "{");
    yield* fs.chmod(p.current, 0o600);
    expect(yield* stolenKeyIsEnrolled(key)).toBe(false);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "a transient read error on the current file never rolls back an acknowledged removal",
  () =>
    Effect.gen(function* () {
      const key = yield* enrollThenRemoveStolenPhone;
      const p = yield* paths;
      const fs = yield* FileSystem.FileSystem;
      // One start where reading the current file fails once (EIO, EMFILE, ...). The file is fine.
      const flaky: FileSystem.FileSystem = {
        ...fs,
        open: (file, options) =>
          file === p.current && options?.flag === "r"
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "FileSystem",
                  method: "open",
                  pathOrDescriptor: file,
                }),
              )
            : fs.open(file, options),
      };
      yield* withStore(Effect.void).pipe(Effect.provideService(FileSystem.FileSystem, flaky));
      // The next ordinary start, with nothing wrong on disk, must still not know the stolen phone.
      expect(yield* stolenKeyIsEnrolled(key)).toBe(false);
    }).pipe(Effect.provide(layer)),
);
