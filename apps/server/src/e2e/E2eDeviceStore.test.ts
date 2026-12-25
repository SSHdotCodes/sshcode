import * as NodeServices from "@effect/platform-node/NodeServices";
import { nodeNoisePrimitives } from "@t3tools/shared/e2e/node";
import { generateKeyPair } from "@t3tools/shared/e2e/primitives";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Secrets from "../auth/ServerSecretStore.ts";
import * as Config from "../config.ts";
import * as Devices from "./E2eDeviceStore.ts";

const layer = Layer.mergeAll(
  NodeServices.layer,
  Config.layerTest(process.cwd(), { prefix: "t3-e2e-store-" }).pipe(
    Layer.provide(NodeServices.layer),
  ),
);
const withStore = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provide(Devices.layer.pipe(Layer.provide(Secrets.layer))));

const paths = Effect.gen(function* () {
  const config = yield* Config.ServerConfig;
  const path = yield* Path.Path;
  return {
    dir: config.secretsDir,
    static: path.join(config.secretsDir, "e2e-static-x25519.bin"),
    current: path.join(config.secretsDir, "e2e-devices.bin"),
    previous: path.join(config.secretsDir, "e2e-devices-prev.bin"),
  };
});

function publicKey() {
  const pair = generateKeyPair(nodeNoisePrimitives);
  pair.privateKey.fill(0);
  return pair.publicKey;
}

const add = (key = publicKey()) =>
  Effect.gen(function* () {
    const store = yield* Devices.E2eDeviceStore;
    return yield* store.addDevice(
      key,
      { label: "Test phone", kind: "ios", enrolledVia: "qr" },
      {
        hasLiveGrant: () => false,
      },
    );
  });

const seed = () => withStore(add());
const switched = "2026-01-01T00:00:00.000Z";

it.effect("loads v2, persists policy markers and allow-lists, and prunes expired credentials", () =>
  Effect.gen(function* () {
    const p = yield* paths;
    const fs = yield* FileSystem.FileSystem;
    yield* TestClock.setTime(Date.parse(switched));
    yield* withStore(
      Effect.gen(function* () {
        const store = yield* Devices.E2eDeviceStore;
        expect(yield* store.requireState).toBe("off");
        yield* store.updatePolicy(() => ({
          require: true,
          requireOnAt: switched,
          revokedAt: switched,
          notValidBefore: switched,
        }));
        yield* store.setPlainSession("stay", {
          id: "stay",
          kind: "cloud-cli",
          label: "fixture",
          issuedAt: switched,
          expiresAt: null,
        });
        yield* store.setPlainLink("leave", {
          id: "leave",
          subject: "fixture",
          issuedAt: switched,
          expiresAt: "2026-01-01T00:01:00.000Z",
        });
      }),
    );
    expect((yield* fs.stat(p.current)).mode & 0o777).toBe(0o600);
    expect((yield* fs.stat(p.previous)).mode & 0o777).toBe(0o600);
    expect((yield* fs.stat(p.static)).mode & 0o777).toBe(0o600);
    expect((yield* fs.stat(p.dir)).mode & 0o777).toBe(0o700);
    yield* withStore(
      Effect.gen(function* () {
        const store = yield* Devices.E2eDeviceStore;
        const state = yield* store.state;
        expect(state.status).toBe("normal");
        if (state.status === "locked") return yield* Effect.die("unexpected locked fixture");
        expect(state.document).toMatchObject({
          v: 2,
          generation: 4,
          requireOnAt: switched,
          revokedAt: switched,
          notValidBefore: switched,
          plainSessions: [{ id: "stay" }],
          plainLinks: [{ id: "leave" }],
        });
        yield* TestClock.adjust("1 minute");
        yield* store.prunePlaintext;
        yield* store.setPlainSession("stay", null);
        const next = yield* store.state;
        expect(next).toMatchObject({
          document: { generation: 6, plainSessions: [], plainLinks: [] },
        });
      }),
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("serializes concurrent writers without losing devices or generations", () =>
  Effect.gen(function* () {
    const keys = Array.from({ length: 12 }, publicKey);
    const devices = yield* withStore(
      Effect.forEach(keys, (key) => add(key), { concurrency: "unbounded" }),
    );
    expect(new Set(devices.map((device) => device.id)).size).toBe(keys.length);
    yield* withStore(
      Effect.gen(function* () {
        const store = yield* Devices.E2eDeviceStore;
        const state = yield* store.state;
        expect(state).toMatchObject({ document: { generation: keys.length + 1 } });
        expect((yield* Effect.forEach(keys, store.findDevice)).map((device) => device?.id)).toEqual(
          devices.map((device) => device.id),
        );
      }),
    );
  }).pipe(Effect.provide(layer)),
);

const checkpoints = [
  "current temp write",
  "current file fsync",
  "current rename",
  "current directory fsync",
  "backup temp write",
  "backup file fsync",
  "backup rename",
  "backup directory fsync",
] as const;

const lossCases = [...checkpoints, "no failure" as const].map((checkpoint, index) => ({
  checkpoint,
  calls: checkpoints.slice(0, index + 1),
  currentGeneration: index < 2 ? 4 : 5,
  backupGeneration: index < 6 ? 4 : 5,
}));

it.effect.each(lossCases)(
  "an acknowledged removal survives a later write interrupted after $checkpoint",
  ({ checkpoint, calls, currentGeneration, backupGeneration }) =>
    Effect.gen(function* () {
      const removedKey = publicKey();
      const pendingKey = publicKey();
      const pending = yield* withStore(
        Effect.gen(function* () {
          const store = yield* Devices.E2eDeviceStore;
          const removed = yield* add(removedKey);
          const pending = yield* add(pendingKey);
          expect(yield* store.removeDevice(removed.id)).toBe(true);
          return pending;
        }),
      );
      const p = yield* paths;
      const fs = yield* FileSystem.FileSystem;
      expect(yield* fs.readFileString(p.previous)).toBe(yield* fs.readFileString(p.current));
      const observed: string[] = [];
      const step = (name: string) =>
        Effect.sync(() => observed.push(name)).pipe(
          Effect.andThen(name === checkpoint ? Effect.die("simulated power loss") : Effect.void),
        );
      let target: "current" | "backup" = "current";
      const injected: FileSystem.FileSystem = {
        ...fs,
        open: (file, options) =>
          fs.open(file, options).pipe(
            Effect.map((handle) => {
              if (file === p.dir)
                return {
                  ...handle,
                  sync: handle.sync.pipe(Effect.andThen(step(`${target} directory fsync`))),
                };
              if (!file.endsWith(".tmp")) return handle;
              expect(options).toMatchObject({ flag: "wx", mode: 0o600 });
              const copy = file.startsWith(`${p.previous.slice(0, -4)}.`) ? "backup" : "current";
              return {
                ...handle,
                writeAll: (bytes) =>
                  handle.writeAll(bytes).pipe(Effect.andThen(step(`${copy} temp write`))),
                sync: handle.sync.pipe(Effect.andThen(step(`${copy} file fsync`))),
              };
            }),
          ),
        rename: (from, to) => {
          target = to === p.previous ? "backup" : "current";
          return fs.rename(from, to).pipe(Effect.andThen(step(`${target} rename`)));
        },
      };
      const removal = yield* withStore(
        Effect.flatMap(Devices.E2eDeviceStore, (store) => store.removeDevice(pending.id)),
      ).pipe(Effect.provideService(FileSystem.FileSystem, injected), Effect.exit);
      if (checkpoint === "no failure")
        expect(removal).toMatchObject({ _tag: "Success", value: true });
      else expect(removal._tag).toBe("Failure");
      expect(observed).toEqual(calls);
      const main = yield* fs.readFileString(p.current);
      const previous = yield* fs.readFileString(p.previous);
      expect(JSON.parse(main)).toMatchObject({
        v: 2,
        generation: currentGeneration,
        devices: currentGeneration === 4 ? [pending] : [],
      });
      expect(JSON.parse(previous)).toMatchObject({
        v: 2,
        generation: backupGeneration,
        devices: backupGeneration === 4 ? [pending] : [],
      });
      if (currentGeneration === backupGeneration) expect(previous).toBe(main);

      yield* fs.writeFileString(p.current, "{");
      yield* withStore(
        Effect.gen(function* () {
          const store = yield* Devices.E2eDeviceStore;
          expect((yield* store.state).status).toBe("degraded");
          expect(yield* store.findDevice(removedKey)).toBeUndefined();
          expect((yield* store.findDevice(pendingKey))?.id).toBe(
            backupGeneration === 4 ? pending.id : undefined,
          );
        }),
      );
      expect(yield* fs.readFileString(p.previous)).toBe(yield* fs.readFileString(p.current));
    }).pipe(Effect.provide(layer)),
);

// A Mac with a full disk refused every phone until it was restarted, because one new login could
// not be saved, and told its owner to reset the keys.
it.effect("a full disk refuses a new login or device and leaves the others connected", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    let full: "no" | "at once" | "after the first file" = "no";
    let renamed = 0;
    const noSpace = (file: string) =>
      Effect.fail(
        PlatformError.systemError({
          _tag: "Unknown",
          module: "FileSystem",
          method: "open",
          description: "ENOSPC: no space left on device",
          pathOrDescriptor: file,
        }),
      );
    const disk: FileSystem.FileSystem = {
      ...fs,
      open: (file, options) =>
        file.endsWith(".tmp") &&
        (full === "at once" || (full === "after the first file" && renamed > 0))
          ? noSpace(file)
          : fs.open(file, options),
      rename: (from, to) =>
        Effect.andThen(
          fs.rename(from, to),
          Effect.sync(() => void renamed++),
        ),
    };
    const login = (id: string) => ({ ...fixtureSession, id });
    yield* withStore(
      Effect.gen(function* () {
        const store = yield* Devices.E2eDeviceStore;
        const key = publicKey();
        const device = yield* add(key);
        yield* store.updatePolicy(() => ({ require: true, requireOnAt: switched }));
        yield* store.setPlainSession("kept", login("kept"));
        const socket = yield* Effect.forkChild(store.awaitInvalidation(device.id), {
          startImmediately: true,
        });

        full = "at once";
        expect((yield* Effect.flip(store.setPlainSession("new", login("new")))).reason).toBe(
          "persist",
        );
        expect((yield* Effect.flip(add())).reason).toBe("persist");
        expect(yield* store.requireState).toBe("on");
        expect((yield* store.findDevice(key))?.id).toBe(device.id);
        expect(yield* store.state).toMatchObject({
          document: { plainSessions: [{ id: "kept" }], devices: [{ id: device.id }] },
        });
        expect(socket.pollUnsafe()).toBeUndefined();

        full = "no";
        yield* store.setPlainSession("new", login("new"));

        // A removal that can't be saved still shuts everyone out.
        full = "at once";
        expect((yield* Effect.flip(store.removeDevice(device.id))).reason).toBe("persist");
        expect(yield* store.requireState).toBe("locked");
        expect(yield* Fiber.join(socket)).toBe("server-error");
        // The saved settings are fine, and a reset would forget every phone.
        expect((yield* Effect.flip(store.removeDevice(device.id))).message).toContain(
          "Restart SSHCode; if that doesn't help, reset",
        );
      }),
    ).pipe(Effect.provideService(FileSystem.FileSystem, disk));

    // So does a write that got as far as replacing the settings but not their backup.
    full = "no";
    yield* withStore(
      Effect.gen(function* () {
        const store = yield* Devices.E2eDeviceStore;
        expect(yield* store.requireState).toBe("on");
        renamed = 0;
        full = "after the first file";
        yield* Effect.flip(add());
        expect(yield* store.requireState).toBe("locked");
      }),
    ).pipe(Effect.provideService(FileSystem.FileSystem, disk));
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "locks on a failed write that replaces an existing plain entry or finds a different file at the same generation",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const p = yield* paths;
      let full = false;
      const noSpace = (file: string) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "Unknown",
            module: "FileSystem",
            method: "open",
            description: "ENOSPC: no space left on device",
            pathOrDescriptor: file,
          }),
        );
      const disk: FileSystem.FileSystem = {
        ...fs,
        open: (file, options) =>
          full && file.endsWith(".tmp") ? noSpace(file) : fs.open(file, options),
      };

      // Case 1: replacing an existing plain session (e.g. shortening its expiry) is not purely adding.
      yield* withStore(
        Effect.gen(function* () {
          const store = yield* Devices.E2eDeviceStore;
          yield* add();
          yield* store.updatePolicy(() => ({ require: true, requireOnAt: switched }));
          yield* store.setPlainSession("kept", {
            ...fixtureSession,
            id: "kept",
            expiresAt: "2099-01-01T00:00:00.000Z",
          });
          full = true;
          expect(
            (yield* Effect.flip(
              store.setPlainSession("kept", {
                ...fixtureSession,
                id: "kept",
                expiresAt: "2026-01-01T00:00:00.000Z",
              }),
            )).reason,
          ).toBe("persist");
          expect(yield* store.requireState).toBe("locked");
        }),
      ).pipe(Effect.provideService(FileSystem.FileSystem, disk));

      // Case 2: a failed add must still lock if the file on disk differs from memory at the same generation.
      full = false;
      yield* withStore(
        Effect.gen(function* () {
          const store = yield* Devices.E2eDeviceStore;
          const onDisk = JSON.parse(yield* fs.readFileString(p.current)) as {
            devices: unknown[];
          };
          const altered = JSON.stringify({ ...onDisk, devices: [] });
          yield* fs.writeFileString(p.current, altered);
          yield* fs.chmod(p.current, 0o600);
          full = true;
          expect((yield* Effect.flip(add())).reason).toBe("persist");
          expect(yield* store.requireState).toBe("locked");
        }),
      ).pipe(Effect.provideService(FileSystem.FileSystem, disk));
    }).pipe(Effect.provide(layer)),
);

/** `knows`: a copy that can still be read says whether require mode was on. */
const damageCases = [
  { condition: "missing", previous: true, expected: "degraded", knows: true },
  { condition: "unreadable", previous: true, expected: "locked", knows: true },
  { condition: "corrupt", previous: true, expected: "degraded", knows: true },
  { condition: "missing", previous: false, expected: "locked", knows: false },
  { condition: "unreadable", previous: false, expected: "locked", knows: false },
  { condition: "corrupt", previous: false, expected: "locked", knows: false },
  { condition: "newer version", previous: true, expected: "locked", knows: true },
  // A newer build's copy is not used, but what it says about require mode is.
  { condition: "newer version", previous: false, expected: "locked", knows: true },
] as const;
const recoveryCases = damageCases.flatMap((damage) => [
  { ...damage, requireOn: true },
  { ...damage, requireOn: false },
]);
const fixtureSession = {
  id: "session",
  kind: "fixture",
  label: "Fixture",
  issuedAt: switched,
  expiresAt: null,
};

// Bug covered (security review F3): a damaged file turned require mode on by itself. Since the
// encrypted socket is served to every install, that locked owners who never chose require mode
// out of their own server. Damage keeps require mode as it was, and never turns it off.
it.effect.each(recoveryCases)(
  "S1 $condition store with previous=$previous and require=$requireOn starts $expected with require unchanged",
  ({ condition, previous, expected, knows, requireOn }) =>
    Effect.gen(function* () {
      const original = yield* seed();
      const p = yield* paths;
      const fs = yield* FileSystem.FileSystem;
      yield* withStore(
        Effect.gen(function* () {
          const store = yield* Devices.E2eDeviceStore;
          yield* store.updatePolicy(() => ({
            ...(requireOn ? { require: true, requireOnAt: switched } : {}),
            plainSessions: [fixtureSession],
          }));
        }),
      );
      const old = yield* fs.readFileString(p.previous);
      expect(JSON.parse(old)).toMatchObject({ require: requireOn });
      if (!previous) yield* fs.remove(p.previous);
      if (condition === "missing") yield* fs.remove(p.current);
      if (condition === "corrupt") yield* fs.writeFileString(p.current, "broken JSON");
      if (condition === "newer version") {
        yield* fs.writeFileString(p.current, JSON.stringify({ v: 3, require: requireOn }));
      }
      const injected: FileSystem.FileSystem =
        condition === "unreadable"
          ? {
              ...fs,
              open: (file, options) =>
                file === p.current && options?.flag === "r"
                  ? Effect.fail(
                      PlatformError.systemError({
                        _tag: "PermissionDenied",
                        module: "FileSystem",
                        method: "open",
                        pathOrDescriptor: file,
                      }),
                    )
                  : fs.open(file, options),
            }
          : fs;
      const before = yield* fs.readFileString(p.current).pipe(Effect.option);
      const backupBefore = yield* fs.readFileString(p.previous).pipe(Effect.option);
      const staticBefore = yield* fs.readFile(p.static);
      yield* withStore(
        Effect.gen(function* () {
          const store = yield* Devices.E2eDeviceStore;
          const state = yield* store.state;
          expect(state.status).toBe(expected);
          if (state.status === "locked") {
            expect(yield* store.requireState).toBe("locked");
            // Only what a readable copy said: no copy, no claim that require mode was on.
            expect(state.requireWasOn).toBe(requireOn && knows);
            const denied = yield* store
              .withIdentity((identity) => identity.publicKey())
              .pipe(Effect.flip);
            expect(denied.reason).toBe("locked");
          } else if (requireOn) {
            // The lost copy's allow-list is unknown, so nothing issued before now stays valid.
            expect(yield* store.requireState).toBe("on");
            expect(state).toMatchObject({
              require: true,
              document: {
                require: true,
                requireOnAt: switched,
                notValidBefore: expect.any(String),
                plainSessions: [],
                plainLinks: [],
                devices: [original],
              },
            });
            expect(state.notice).toContain("signed out");
          } else {
            expect(yield* store.requireState).toBe("off");
            expect(state).toMatchObject({
              require: false,
              document: {
                require: false,
                requireOnAt: null,
                notValidBefore: null,
                plainSessions: [fixtureSession],
                devices: [original],
              },
            });
            expect(state.notice).not.toContain("signed out");
          }
        }),
      ).pipe(Effect.provideService(FileSystem.FileSystem, injected));
      if (expected === "degraded") {
        expect(yield* fs.readFileString(p.previous)).toBe(yield* fs.readFileString(p.current));
      } else {
        expect(yield* fs.readFileString(p.current).pipe(Effect.option)).toEqual(before);
        expect(yield* fs.readFileString(p.previous).pipe(Effect.option)).toEqual(backupBefore);
      }
      expect(nodeNoisePrimitives.equal(staticBefore, yield* fs.readFile(p.static))).toBe(true);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "loads the legacy current file and rejects an unmarked backup containing a removed device",
  () =>
    Effect.gen(function* () {
      const removedKey = publicKey();
      const removed = yield* withStore(add(removedKey));
      const p = yield* paths;
      const fs = yield* FileSystem.FileSystem;
      const legacy = (encoded: string) => {
        const doc = JSON.parse(encoded) as { recoveryVersion?: number };
        delete doc.recoveryVersion;
        return JSON.stringify(doc);
      };
      const previous = legacy(yield* fs.readFileString(p.previous));
      yield* withStore(
        Effect.flatMap(Devices.E2eDeviceStore, (store) => store.removeDevice(removed.id)),
      );
      yield* fs.writeFileString(p.current, legacy(yield* fs.readFileString(p.current)));
      yield* fs.writeFileString(p.previous, previous);
      yield* withStore(
        Effect.gen(function* () {
          const store = yield* Devices.E2eDeviceStore;
          expect((yield* store.state).status).toBe("normal");
          expect(yield* store.findDevice(removedKey)).toBeUndefined();
        }),
      );

      yield* fs.writeFileString(p.current, "{");
      yield* withStore(
        Effect.gen(function* () {
          const store = yield* Devices.E2eDeviceStore;
          expect(yield* store.requireState).toBe("locked");
        }),
      );
      expect(yield* fs.readFileString(p.current)).toBe("{");
      expect(yield* fs.readFileString(p.previous)).toBe(previous);
    }).pipe(Effect.provide(layer)),
);

it.effect.each(["missing", "unreadable", "both documents bad"] as const)(
  "S1 %s with an existing identity or device list locks without rewriting",
  (fault) =>
    Effect.gen(function* () {
      yield* seed();
      const p = yield* paths;
      const fs = yield* FileSystem.FileSystem;
      if (fault === "missing") yield* fs.remove(p.static);
      if (fault === "unreadable") yield* fs.chmod(p.static, 0o644);
      if (fault === "both documents bad") {
        yield* fs.writeFileString(p.current, "broken current");
        yield* fs.writeFileString(p.previous, "broken previous");
      }
      const snapshot = yield* Effect.forEach([p.static, p.current, p.previous], (file) =>
        fs.readFile(file).pipe(Effect.option),
      );
      yield* withStore(
        Effect.gen(function* () {
          const store = yield* Devices.E2eDeviceStore;
          expect(yield* store.requireState).toBe("locked");
          // Require mode was never on here, so the lock refuses no login (`E2eRequire.policyOf`).
          expect(yield* store.state).toMatchObject({ status: "locked", requireWasOn: false });
        }),
      );
      expect(
        yield* Effect.forEach([p.static, p.current, p.previous], (file) =>
          fs.readFile(file).pipe(Effect.option),
        ),
      ).toEqual(snapshot);
    }).pipe(Effect.provide(layer)),
);

it.effect("removal invalidates a live device and subsequent handshakes cannot find its key", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* Devices.E2eDeviceStore;
      const key = publicKey();
      const device = yield* add(key);
      const invalidated = yield* Effect.forkChild(store.awaitInvalidation(device.id));
      expect(yield* store.removeDevice(device.id)).toBe(true);
      expect(yield* Fiber.join(invalidated)).toBe("device-removed");
      expect(yield* store.findDevice(key)).toBeUndefined();
      expect(yield* store.removeDevice(device.id)).toBe(false);
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect("publishes S2 device and policy notices for committed state", () =>
  withStore(
    Effect.gen(function* () {
      const store = yield* Devices.E2eDeviceStore;
      const events = yield* store.changes.pipe(
        Stream.take(5),
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );
      const device = yield* add();
      yield* store.updatePolicy(() => ({
        require: true,
        requireOnAt: switched,
        allowedWebOrigins: ["https://fixture.example"],
      }));
      yield* store.removeDevice(device.id);
      yield* store.reset;
      expect(yield* Fiber.join(events)).toMatchObject([
        { t: "devices-changed", change: "added", deviceId: device.id },
        { t: "devices-changed", change: "require-on" },
        { t: "devices-changed", change: "web-origin-added", label: "https://fixture.example" },
        { t: "devices-changed", change: "removed", deviceId: device.id },
        { t: "devices-changed", change: "reset" },
      ]);
      // No device is left that could connect encrypted, so the reset ends require mode too.
      expect(yield* store.state).toMatchObject({
        require: false,
        document: { requireOnAt: null, devices: [] },
      });
    }),
  ).pipe(Effect.provide(layer)),
);

it.effect.each([true, false])(
  "explicit reset of a locked store creates a new key and leaves require mode off (it was on: %s)",
  (requireOn) =>
    Effect.gen(function* () {
      yield* seed();
      const p = yield* paths;
      const fs = yield* FileSystem.FileSystem;
      if (requireOn) {
        yield* withStore(
          Effect.flatMap(Devices.E2eDeviceStore, (store) =>
            store.updatePolicy(() => ({ require: true, requireOnAt: "2025-06-01T00:00:00.000Z" })),
          ),
        );
      }
      yield* fs.remove(p.static);
      yield* TestClock.setTime(Date.parse(switched));
      yield* withStore(
        Effect.gen(function* () {
          const store = yield* Devices.E2eDeviceStore;
          expect(yield* store.requireState).toBe("locked");
          expect(yield* fs.exists(p.static)).toBe(false);
          yield* store.reset;
          // The reset removes every device that could connect encrypted. Require mode left on (or,
          // F3, turned on for an owner who never had it) would refuse every login from then on.
          expect(yield* store.requireState).toBe("off");
          expect(yield* store.state).toMatchObject({
            document: { requireOnAt: null, notValidBefore: null, devices: [] },
          });
          expect(yield* fs.exists(p.static)).toBe(true);
        }),
      );
    }).pipe(Effect.provide(layer)),
);

it("never issues a device ID that would read as a command-line flag", () => {
  // 0xf8 leads to "-" in base64url; the third draw does not.
  const draws = [0xf8, 0xfb, 0x00];
  const id = Devices.newDeviceId((size) => new Uint8Array(size).fill(draws.shift() ?? 0x01));
  expect(id.startsWith("-")).toBe(false);
  expect(id).toMatch(Devices.deviceIdPattern);
  expect(draws).toEqual([]);
});
