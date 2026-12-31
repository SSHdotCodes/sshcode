import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ConnectionCatalogDocument,
  UNREADABLE_CONNECTION_CATALOG_NOTICE,
} from "@t3tools/client-runtime/platform";
import { EnvironmentId, type PersistedSavedEnvironmentRecord } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";
import * as DesktopSavedEnvironments from "../settings/DesktopSavedEnvironments.ts";
import { SettingsRepairs } from "../settings/settingsFile.ts";
import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopConnectionCatalogStore from "./DesktopConnectionCatalogStore.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();
const decodeConnectionCatalog = Schema.decodeEffect(
  Schema.fromJsonString(ConnectionCatalogDocument),
);
const encodeLegacySavedEnvironments = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ version: Schema.Literal(1), records: Schema.Array(Schema.Unknown) }),
  ),
);
function layerSafeStorageFor(
  available: boolean | Ref.Ref<boolean>,
  failDecrypt: Ref.Ref<boolean> | null = null,
) {
  return Layer.succeed(ElectronSafeStorage.ElectronSafeStorage, {
    isEncryptionAvailable:
      typeof available === "boolean" ? Effect.succeed(available) : Ref.get(available),
    encryptString: (value) => Effect.succeed(textEncoder.encode(`encrypted:${value}`)),
    decryptString: (value) => {
      return Effect.gen(function* () {
        const decoded = textDecoder.decode(value);
        if (
          !decoded.startsWith("encrypted:") ||
          (failDecrypt !== null && (yield* Ref.get(failDecrypt)))
        ) {
          return yield* new ElectronSafeStorage.ElectronSafeStorageDecryptError({
            cause: new Error("invalid encrypted catalog"),
          });
        }
        return decoded.slice("encrypted:".length);
      });
    },
    selectedStorageBackend: Effect.succeedNone,
  } satisfies ElectronSafeStorage.ElectronSafeStorage["Service"]);
}

function layerFor(
  baseDir: string,
  encryptionAvailable: boolean | Ref.Ref<boolean> = true,
  failDecrypt: Ref.Ref<boolean> | null = null,
  fileSystemLayer: Layer.Layer<FileSystem.FileSystem> = NodeServices.layer,
) {
  const layerEnvironment = DesktopEnvironment.layer({
    dirname: "/repo/apps/desktop/src",
    homeDirectory: baseDir,
    platform: "darwin",
    processArch: "arm64",
    appVersion: "1.2.3",
    appPath: "/repo",
    isPackaged: true,
    resourcesPath: "/missing/resources",
    runningUnderArm64Translation: false,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({ T3CODE_HOME: baseDir })),
    ),
  );
  const layerSafeStorage = layerSafeStorageFor(encryptionAvailable, failDecrypt);
  const layerDependencies = Layer.mergeAll(
    layerEnvironment,
    layerSafeStorage,
    NodeServices.layer,
    fileSystemLayer,
  );
  const layerSavedEnvironments = DesktopSavedEnvironments.layer.pipe(
    Layer.provideMerge(layerDependencies),
  );

  return DesktopConnectionCatalogStore.layer.pipe(
    Layer.provideMerge(layerSavedEnvironments),
    Layer.provideMerge(layerDependencies),
  );
}

const withStore = <A, E, R>(
  effect: Effect.Effect<A, E, R | DesktopConnectionCatalogStore.DesktopConnectionCatalogStore>,
  encryptionAvailable: boolean | Ref.Ref<boolean> = true,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-desktop-connection-catalog-test-",
    });
    return yield* effect.pipe(Effect.provide(layerFor(baseDir, encryptionAvailable)));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped);

describe("DesktopConnectionCatalogStore", () => {
  it.effect("persists, reads, and clears an encrypted connection catalog", () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
        const catalog = '{"schemaVersion":1,"targets":[]}';

        assert.isTrue(yield* store.set(catalog));
        assert.deepStrictEqual(yield* store.get, Option.some(catalog));

        yield* store.clear;
        assert.deepStrictEqual(yield* store.get, Option.none());
      }),
    ),
  );

  it.effect("does not persist when secure storage is unavailable", () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
        assert.isFalse(yield* store.set("{}"));
        assert.deepStrictEqual(yield* store.get, Option.none());
      }),
      false,
    ),
  );

  it.effect("migrates legacy relay, SSH, bearer profile, and credential data", () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const records: readonly PersistedSavedEnvironmentRecord[] = [
          {
            environmentId: EnvironmentId.make("relay-environment"),
            label: "Relay",
            httpBaseUrl: "https://relay.example.com/",
            wsBaseUrl: "wss://relay.example.com/",
            createdAt: "2026-06-01T00:00:00.000Z",
            lastConnectedAt: null,
            relayManaged: { relayUrl: "https://relay-control.example.com/" },
          },
          {
            environmentId: EnvironmentId.make("ssh-environment"),
            label: "SSH",
            httpBaseUrl: "http://127.0.0.1:41773/",
            wsBaseUrl: "ws://127.0.0.1:41773/",
            createdAt: "2026-06-02T00:00:00.000Z",
            lastConnectedAt: null,
            desktopSsh: {
              alias: "devbox",
              hostname: "devbox.example.com",
              username: "julius",
              port: 22,
            },
          },
          {
            environmentId: EnvironmentId.make("bearer-environment"),
            label: "Bearer",
            httpBaseUrl: "https://bearer.example.com/",
            wsBaseUrl: "wss://bearer.example.com/",
            createdAt: "2026-06-03T00:00:00.000Z",
            lastConnectedAt: null,
          },
        ];
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(
          environment.savedEnvironmentRegistryPath,
          yield* encodeLegacySavedEnvironments({
            version: 1,
            records: records.map((record) =>
              record.environmentId === "bearer-environment"
                ? {
                    ...record,
                    encryptedBearerToken: Base64.encode(
                      textEncoder.encode("encrypted:legacy-token"),
                    ),
                  }
                : record,
            ),
          }),
        );

        const migrated = yield* store.get;
        assert.isTrue(Option.isSome(migrated));
        if (Option.isNone(migrated)) {
          return;
        }
        const catalog = yield* decodeConnectionCatalog(migrated.value);

        assert.deepInclude(catalog.targets[0], {
          _tag: "RelayConnectionTarget",
          environmentId: EnvironmentId.make("relay-environment"),
          label: "Relay",
        });
        assert.deepInclude(catalog.targets[1], {
          _tag: "SshConnectionTarget",
          environmentId: EnvironmentId.make("ssh-environment"),
          label: "SSH",
          connectionId: "ssh:ssh-environment",
        });
        assert.deepInclude(catalog.targets[2], {
          _tag: "BearerConnectionTarget",
          environmentId: EnvironmentId.make("bearer-environment"),
          label: "Bearer",
          connectionId: "bearer:bearer-environment",
        });
        assert.deepInclude(catalog.profiles[0], {
          _tag: "SshConnectionProfile",
          connectionId: "ssh:ssh-environment",
          environmentId: EnvironmentId.make("ssh-environment"),
          label: "SSH",
          target: {
            alias: "devbox",
            hostname: "devbox.example.com",
            username: "julius",
            port: 22,
          },
        });
        assert.deepInclude(catalog.profiles[1], {
          _tag: "BearerConnectionProfile",
          connectionId: "bearer:bearer-environment",
          environmentId: EnvironmentId.make("bearer-environment"),
          label: "Bearer",
          httpBaseUrl: "https://bearer.example.com/",
          wsBaseUrl: "wss://bearer.example.com/",
        });
        assert.equal(catalog.credentials.length, 1);
        assert.equal(catalog.credentials[0]?.connectionId, "bearer:bearer-environment");
        assert.equal(catalog.credentials[0]?.credential._tag, "BearerConnectionCredential");
        if (catalog.credentials[0]?.credential._tag === "BearerConnectionCredential") {
          assert.equal(catalog.credentials[0].credential.token, "legacy-token");
        }

        yield* fileSystem.writeFileString(
          environment.savedEnvironmentRegistryPath,
          '{"version":1,"records":[]}',
        );
        assert.deepEqual(yield* store.get, migrated);
      }),
    ),
  );

  it.effect("surfaces malformed catalog documents without deleting them", () =>
    withStore(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
        const catalogPath = path.join(environment.stateDir, "connection-catalog.json");
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(catalogPath, "{not-json");

        const error = yield* store.get.pipe(Effect.flip);
        assert.instanceOf(
          error,
          DesktopConnectionCatalogStore.DesktopConnectionCatalogStoreDocumentDecodeError,
        );
        assert.equal(error.catalogPath, catalogPath);
        assert.exists(error.cause);
        assert.equal(yield* fileSystem.readFileString(catalogPath), "{not-json");
      }),
    ),
  );

  it.effect("opens a window without the other computers when their list cannot be read", () =>
    withStore(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
        const repairs = yield* SettingsRepairs;
        const catalogPath = path.join(environment.stateDir, "connection-catalog.json");
        const undecryptable = `{"version":1,"encryptedCatalog":"${Base64.encode("another key")}"}`;
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });

        for (const contents of ["{not-json", undecryptable]) {
          yield* fileSystem.writeFileString(catalogPath, contents);
          assert.deepStrictEqual(yield* store.getForWindow, Option.none());
          assert.equal(yield* fileSystem.readFileString(catalogPath), contents);
        }
        const told = yield* Ref.getAndSet(repairs, []);
        assert.lengthOf(told, 1);
        assert.equal(told[0], UNREADABLE_CONNECTION_CATALOG_NOTICE);
        assert.notInclude(told[0], catalogPath);

        // A computer added now is saved, and what could not be read stays beside it.
        const emptyCatalog = JSON.stringify({
          schemaVersion: 1,
          targets: [],
          profiles: [],
          credentials: [],
          remoteDpopTokens: [],
          disabledEnvironmentIds: [],
        });
        assert.isTrue(yield* store.set(emptyCatalog));
        assert.deepStrictEqual(yield* store.getForWindow, Option.some(emptyCatalog));
        const kept = (yield* fileSystem.readDirectory(environment.stateDir)).filter((name) =>
          name.startsWith("connection-catalog.damaged-"),
        );
        assert.lengthOf(kept, 1);
        assert.equal(
          yield* fileSystem.readFileString(path.join(environment.stateDir, kept[0]!)),
          undecryptable,
        );
      }),
    ),
  );

  // What the window saves then is made from an empty list, so it must not replace the full one.
  it.effect("keeps a list the window could not get, also when it can be read again by then", () =>
    Effect.gen(function* () {
      const keychainOpen = yield* Ref.make(true);
      yield* withStore(
        Effect.gen(function* () {
          const environment = yield* DesktopEnvironment.DesktopEnvironment;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
          const catalogPath = path.join(environment.stateDir, "connection-catalog.json");
          const keptAside = Effect.gen(function* () {
            const names = yield* fileSystem.readDirectory(environment.stateDir);
            const kept = names.filter((name) => name.startsWith("connection-catalog.damaged-"));
            return yield* Effect.forEach(kept, (name) =>
              fileSystem.readFileString(path.join(environment.stateDir, name)),
            );
          });

          const catalogWith = (...names: ReadonlyArray<string>) =>
            JSON.stringify({
              schemaVersion: 1,
              targets: names.map((name) => ({
                _tag: "RelayConnectionTarget",
                environmentId: name,
                label: name,
              })),
              profiles: [],
              credentials: [],
              remoteDpopTokens: [],
              disabledEnvironmentIds: [],
            });

          yield* store.set(catalogWith("first"));
          const first = yield* fileSystem.readFileString(catalogPath);
          yield* fileSystem.writeFileString(catalogPath, "{not-json");
          assert.deepStrictEqual(yield* store.getForWindow, Option.none());
          yield* fileSystem.writeFileString(catalogPath, first);
          yield* store.set(catalogWith("second"));
          assert.deepStrictEqual(yield* keptAside, [first]);

          // The window has what is saved now, so the next saves replace it.
          yield* store.set(catalogWith("second", "third"));
          assert.lengthOf(yield* keptAside, 1);

          // The Mac asks for the keychain: refused at first, allowed later.
          const second = yield* fileSystem.readFileString(catalogPath);
          yield* Ref.set(keychainOpen, false);
          assert.deepStrictEqual(yield* store.getForWindow, Option.none());
          yield* Ref.set(keychainOpen, true);
          // Two at once in the same instant as the copy above: neither replaces what was kept.
          yield* Effect.all([store.set(catalogWith("fourth")), store.set(catalogWith("fourth"))], {
            concurrency: "unbounded",
          });
          assert.sameMembers([...(yield* keptAside)], [first, second]);

          // Nothing is left to keep once the list was cleared.
          yield* fileSystem.writeFileString(catalogPath, "{not-json");
          assert.deepStrictEqual(yield* store.getForWindow, Option.none());
          yield* store.clear;
          assert.isTrue(yield* store.set(catalogWith("fifth")));
          assert.isTrue(yield* store.set(catalogWith("sixth")));
          assert.lengthOf(yield* keptAside, 2);
        }),
        keychainOpen,
      );
    }),
  );

  it.effect("keeps the encrypted original when saving over fields from a newer version", () =>
    withStore(
      Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
        const catalog = {
          schemaVersion: 1,
          targets: [{ _tag: "RelayConnectionTarget", environmentId: "desk", label: "Desk" }],
          profiles: [],
          credentials: [],
          remoteDpopTokens: [],
        };
        const future = JSON.stringify({ ...catalog, groups: [["desk"]] });
        yield* store.set(future);
        const read = (name: string) =>
          fileSystem.readFileString(path.join(environment.stateDir, name));
        const original = yield* read("connection-catalog.json");
        assert.deepStrictEqual(yield* store.getForWindow, Option.some(future));
        yield* store.set(JSON.stringify({ ...catalog, disabledEnvironmentIds: ["desk"] }));
        const copies = (yield* fileSystem.readDirectory(environment.stateDir)).filter((name) =>
          name.startsWith("connection-catalog.damaged-"),
        );
        assert.deepStrictEqual(yield* Effect.forEach(copies, read), [original]);
      }),
    ),
  );

  it.effect("keeps the original if a window closes while the replacement rename completes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "desktop-catalog-" });
      const renamed = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const delayed = Layer.succeed(FileSystem.FileSystem, {
        ...fs,
        rename: (from, to) =>
          fs
            .rename(from, to)
            .pipe(
              Effect.andThen(Deferred.succeed(renamed, undefined)),
              Effect.andThen(Deferred.await(finish)),
            ),
      });
      yield* Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
        const dir = environment.stateDir;
        yield* fs.makeDirectory(dir, { recursive: true });
        yield* fs.writeFileString(path.join(dir, "connection-catalog.json"), "{partial");
        const writing = yield* store.set('{"schemaVersion":1,"targets":[]}').pipe(Effect.forkChild);
        yield* Deferred.await(renamed);
        const closing = yield* Fiber.interrupt(writing).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.succeed(finish, undefined);
        yield* Fiber.join(closing);
        assert.deepStrictEqual(yield* store.get, Option.some('{"schemaVersion":1,"targets":[]}'));
        const kept = (yield* fs.readDirectory(dir)).filter((name) =>
          name.startsWith("connection-catalog.damaged-"),
        );
        assert.lengthOf(kept, 1);
        assert.equal(yield* fs.readFileString(path.join(dir, kept[0]!)), "{partial");
      }).pipe(Effect.provide(layerFor(baseDir, true, null, delayed)));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("leaves an unreadable list where it is while a new one can't be saved", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-connection-catalog-test-",
      });
      const full = Layer.succeed(FileSystem.FileSystem, {
        ...fileSystem,
        writeFileString: (file, ...rest) =>
          file.endsWith(".tmp")
            ? Effect.fail(
                PlatformError.systemError({
                  _tag: "Unknown",
                  module: "FileSystem",
                  method: "writeFileString",
                  description: "disk full",
                  pathOrDescriptor: file,
                }),
              )
            : fileSystem.writeFileString(file, ...rest),
      });
      yield* Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
        const catalogPath = path.join(environment.stateDir, "connection-catalog.json");
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(catalogPath, "{not-json");
        assert.deepStrictEqual(yield* store.getForWindow, Option.none());
        yield* Effect.flip(store.set('{"schemaVersion":1,"targets":[]}'));
        assert.equal(yield* fileSystem.readFileString(catalogPath), "{not-json");
        const names = yield* fileSystem.readDirectory(environment.stateDir);
        assert.lengthOf(
          names.filter((name) => name.startsWith("connection-catalog.")),
          1,
        );
      }).pipe(Effect.provide(layerFor(baseDir, true, null, full)));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("surfaces catalog filesystem failures instead of treating them as missing", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const baseFileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* baseFileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-connection-catalog-test-",
      });
      const permissionError = PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "FileSystem",
        method: "readFileString",
        pathOrDescriptor: path.join(baseDir, "userdata", "connection-catalog.json"),
      });
      const layerFileSystem = Layer.succeed(
        FileSystem.FileSystem,
        FileSystem.makeNoop({
          readFileString: () => Effect.fail(permissionError),
        }),
      );
      const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore.pipe(
        Effect.provide(layerFor(baseDir, true, null, layerFileSystem)),
      );

      const error = yield* store.get.pipe(Effect.flip);
      assert.instanceOf(
        error,
        DesktopConnectionCatalogStore.DesktopConnectionCatalogStoreReadError,
      );
      assert.equal(error.catalogPath, path.join(baseDir, "userdata", "connection-catalog.json"));
      assert.strictEqual(error.cause, permissionError);
      assert.equal(
        error.message,
        "The list of your computers could not be read. Quit SSHCode and open it again.",
      );
      assert.notEqual(error.message, permissionError.message);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("reports the failed catalog write operation and path", () =>
    Effect.gen(function* () {
      const baseFileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* baseFileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-connection-catalog-test-",
      });
      const permissionError = PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "FileSystem",
        method: "makeDirectory",
        pathOrDescriptor: path.join(baseDir, "userdata"),
      });
      const layerFileSystem = Layer.succeed(
        FileSystem.FileSystem,
        FileSystem.makeNoop({
          makeDirectory: () => Effect.fail(permissionError),
        }),
      );
      const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore.pipe(
        Effect.provide(layerFor(baseDir, true, null, layerFileSystem)),
      );

      const error = yield* store.set("{}").pipe(Effect.flip);
      assert.instanceOf(
        error,
        DesktopConnectionCatalogStore.DesktopConnectionCatalogStoreWriteError,
      );
      assert.equal(error.operation, "create-directory");
      assert.equal(error.path, path.join(baseDir, "userdata"));
      assert.strictEqual(error.cause, permissionError);
      assert.equal(
        error.message,
        "The list of your computers could not be saved. Check that the disk is not full, then try again.",
      );
      assert.notEqual(error.message, permissionError.message);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect("reports the legacy migration stage", () =>
    withStore(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(environment.savedEnvironmentRegistryPath, "{not-json");

        const error = yield* store.get.pipe(Effect.flip);
        assert.instanceOf(
          error,
          DesktopConnectionCatalogStore.DesktopConnectionCatalogStoreMigrationError,
        );
        assert.equal(error.operation, "read-legacy-registry");
        assert.equal(error.catalogPath, path.join(environment.stateDir, "connection-catalog.json"));
        assert.instanceOf(
          error.cause,
          DesktopSavedEnvironments.DesktopSavedEnvironmentsDocumentDecodeError,
        );
        const registryError =
          error.cause as DesktopSavedEnvironments.DesktopSavedEnvironmentsDocumentDecodeError;
        assert.exists(registryError.cause);
        assert.equal(
          error.message,
          `Legacy desktop saved-environment migration failed during read-legacy-registry into ${path.join(environment.stateDir, "connection-catalog.json")}.`,
        );
        assert.notEqual(error.message, registryError.message);
      }),
    ),
  );

  it.effect("reports invalid encrypted catalog data without exposing it", () =>
    withStore(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        const fileSystem = yield* FileSystem.FileSystem;
        const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
        const catalogPath = path.join(environment.stateDir, "connection-catalog.json");
        yield* fileSystem.makeDirectory(environment.stateDir, { recursive: true });
        yield* fileSystem.writeFileString(catalogPath, '{"version":1,"encryptedCatalog":"%%%"}\n');

        const error = yield* store.get.pipe(Effect.flip);
        assert.instanceOf(
          error,
          DesktopConnectionCatalogStore.DesktopConnectionCatalogStoreDecodeError,
        );
        assert.equal(error.resource, "encryptedCatalog");
        assert.equal(error.catalogPath, catalogPath);
        assert.exists(error.cause);
        assert.equal(
          error.message,
          "The list of your computers could not be read. Quit SSHCode and open it again.",
        );
        assert.notInclude(error.message, "%%%");
      }),
    ),
  );

  it.effect("surfaces a catalog that can no longer be decrypted without deleting it", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-connection-catalog-test-",
      });
      const failDecrypt = yield* Ref.make(false);
      const layer = layerFor(baseDir, true, failDecrypt);
      const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore.pipe(
        Effect.provide(layer),
      );

      assert.isTrue(yield* store.set('{"schemaVersion":1,"targets":[]}'));
      yield* Ref.set(failDecrypt, true);
      const error = yield* store.get.pipe(Effect.flip);
      assert.instanceOf(
        error,
        DesktopConnectionCatalogStore.DesktopConnectionCatalogStoreProtectionError,
      );
      assert.equal(error.operation, "decrypt-catalog");
      assert.equal(error.catalogPath, path.join(baseDir, "userdata", "connection-catalog.json"));
      assert.instanceOf(error.cause, ElectronSafeStorage.ElectronSafeStorageDecryptError);
      const decryptError = error.cause as ElectronSafeStorage.ElectronSafeStorageDecryptError;
      assert.instanceOf(decryptError.cause, Error);
      assert.equal(decryptError.cause.message, "invalid encrypted catalog");
      assert.equal(
        error.message,
        "The list of your computers is locked with a key of this computer, and the key did not answer. Unlock your keychain, then try again.",
      );
      assert.notEqual(error.message, decryptError.message);
      yield* Ref.set(failDecrypt, false);
      assert.deepStrictEqual(yield* store.get, Option.some('{"schemaVersion":1,"targets":[]}'));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "writes the connection catalog with user-private POSIX permissions",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-desktop-connection-catalog-mode-",
        });
        const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore.pipe(
          Effect.provide(layerFor(baseDir)),
        );

        assert.isTrue(yield* store.set('{"schemaVersion":1,"targets":[]}'));
        const stateDir = path.join(baseDir, "userdata");
        const catalogPath = path.join(stateDir, "connection-catalog.json");
        const dirInfo = yield* fileSystem.stat(stateDir);
        const fileInfo = yield* fileSystem.stat(catalogPath);
        assert.equal(dirInfo.mode & 0o777, 0o700);
        assert.equal(fileInfo.mode & 0o777, 0o600);
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect(
    "refuses a decrypted catalog whose contents are damaged, keeps it aside on next save, and shows one plain sentence",
    () =>
      withStore(
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const environment = yield* DesktopEnvironment.DesktopEnvironment;
          const fileSystem = yield* FileSystem.FileSystem;
          const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
          const repairs = yield* SettingsRepairs;
          yield* Ref.set(repairs, []);
          const catalogPath = path.join(environment.stateDir, "connection-catalog.json");

          // Valid outer encryption wrapping damaged inner catalog JSON.
          assert.isTrue(yield* store.set("{not-json"));
          const rawOnDisk = yield* fileSystem.readFileString(catalogPath);

          assert.deepStrictEqual(yield* store.getForWindow, Option.none());
          assert.equal(yield* fileSystem.readFileString(catalogPath), rawOnDisk);

          const told = yield* Ref.getAndSet(repairs, []);
          assert.lengthOf(told, 1);
          assert.notInclude(told[0], catalogPath);
          assert.match(told[0]!, /^[^.]+\.$/);

          // A real save preserves the damaged encrypted file aside before replacing it.
          const empty = JSON.stringify({
            schemaVersion: 1,
            targets: [],
            profiles: [],
            credentials: [],
            remoteDpopTokens: [],
            disabledEnvironmentIds: [],
          });
          assert.isTrue(yield* store.set(empty));
          const kept = (yield* fileSystem.readDirectory(environment.stateDir)).filter((name) =>
            name.startsWith("connection-catalog.damaged-"),
          );
          assert.lengthOf(kept, 1);
          assert.equal(
            yield* fileSystem.readFileString(path.join(environment.stateDir, kept[0]!)),
            rawOnDisk,
          );
        }),
      ),
  );
});
