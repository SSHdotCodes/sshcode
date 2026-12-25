import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as PlatformError from "effect/PlatformError";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";

const layerServerConfig = () =>
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-secret-store-test-" });

const layerServerSecretStore = () => Layer.provide(ServerSecretStore.layer, layerServerConfig());

const layerPermissionDeniedFileSystem = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;

    return {
      ...fileSystem,
      readFile: (path) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: "readFile",
            pathOrDescriptor: path,
            description: "Permission denied while reading secret file.",
          }),
        ),
    } satisfies FileSystem.FileSystem;
  }),
).pipe(Layer.provide(NodeServices.layer));

const layerPermissionDeniedSecretStore = () =>
  ServerSecretStore.layer.pipe(
    Layer.provide(layerServerConfig()),
    Layer.provideMerge(layerPermissionDeniedFileSystem),
  );

const layerRenameFailureFileSystem = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;

    return {
      ...fileSystem,
      rename: (from, to) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: "rename",
            pathOrDescriptor: `${String(from)} -> ${String(to)}`,
            description: "Permission denied while persisting secret file.",
          }),
        ),
    } satisfies FileSystem.FileSystem;
  }),
).pipe(Layer.provide(NodeServices.layer));

const layerRenameFailureSecretStore = () =>
  ServerSecretStore.layer.pipe(
    Layer.provide(layerServerConfig()),
    Layer.provideMerge(layerRenameFailureFileSystem),
  );

const layerRemoveFailureFileSystem = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;

    return {
      ...fileSystem,
      remove: (path, options) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "FileSystem",
            method: "remove",
            pathOrDescriptor: String(path),
            description: `Permission denied while removing secret file.${options ? " options-set" : ""}`,
          }),
        ),
    } satisfies FileSystem.FileSystem;
  }),
).pipe(Layer.provide(NodeServices.layer));

const layerRemoveFailureSecretStore = () =>
  ServerSecretStore.layer.pipe(
    Layer.provide(layerServerConfig()),
    Layer.provideMerge(layerRemoveFailureFileSystem),
  );

const layerConcurrentReadMissFileSystem = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const readCountRef = yield* Ref.make(0);
    const readBarrier = yield* Deferred.make<void>();

    return {
      ...fileSystem,
      readFile: (path) =>
        /[\\/]session-signing-key\.bin$/.test(String(path))
          ? Ref.updateAndGet(readCountRef, (count) => count + 1).pipe(
              Effect.flatMap((count) => {
                if (count > 2) {
                  return fileSystem.readFile(path);
                }
                return Effect.gen(function* () {
                  if (count === 2) {
                    yield* Deferred.succeed(readBarrier, void 0);
                  }
                  yield* Deferred.await(readBarrier);
                  return yield* Effect.failCause(
                    Cause.fail(
                      PlatformError.systemError({
                        _tag: "NotFound",
                        module: "FileSystem",
                        method: "readFile",
                        pathOrDescriptor: String(path),
                        description: "Secret file does not exist yet.",
                      }),
                    ),
                  );
                });
              }),
            )
          : fileSystem.readFile(path),
    } satisfies FileSystem.FileSystem;
  }),
).pipe(Layer.provide(NodeServices.layer));

const layerConcurrentCreateSecretStore = () =>
  ServerSecretStore.layer.pipe(
    Layer.provide(layerServerConfig()),
    Layer.provideMerge(layerConcurrentReadMissFileSystem),
  );

// Both callers read the empty secret before either repairs it, and the second removal of the
// secret file waits until the first caller has returned its key.
const layerConcurrentEmptyRepairFileSystem = (firstReturned: Deferred.Deferred<void>) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const readCountRef = yield* Ref.make(0);
      const removeCountRef = yield* Ref.make(0);
      const readBarrier = yield* Deferred.make<void>();
      const isSecretPath = (path: string) => /[\\/]session-signing-key\.bin$/.test(path);

      return {
        ...fileSystem,
        readFile: (path) =>
          isSecretPath(path)
            ? Ref.updateAndGet(readCountRef, (count) => count + 1).pipe(
                Effect.flatMap((count) =>
                  count > 2
                    ? fileSystem.readFile(path)
                    : Effect.gen(function* () {
                        if (count === 2) {
                          yield* Deferred.succeed(readBarrier, void 0);
                        }
                        yield* Deferred.await(readBarrier);
                        return yield* fileSystem.readFile(path);
                      }),
                ),
              )
            : fileSystem.readFile(path),
        remove: (path, options) =>
          isSecretPath(path)
            ? Ref.updateAndGet(removeCountRef, (count) => count + 1).pipe(
                Effect.flatMap((count) =>
                  count > 1 ? Deferred.await(firstReturned) : Effect.void,
                ),
                Effect.flatMap(() => fileSystem.remove(path, options)),
              )
            : fileSystem.remove(path, options),
      } satisfies FileSystem.FileSystem;
    }),
  ).pipe(Layer.provide(NodeServices.layer));

const layerConcurrentEmptyRepairSecretStore = (firstReturned: Deferred.Deferred<void>) =>
  ServerSecretStore.layer.pipe(
    Layer.provide(layerServerConfig()),
    Layer.provideMerge(layerConcurrentEmptyRepairFileSystem(firstReturned)),
  );

it.layer(NodeServices.layer)("ServerSecretStore.layer", (it) => {
  it.effect("returns Option.none when a secret file does not exist", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;

      const secret = yield* secretStore.get("missing-secret");

      assert.isTrue(Option.isNone(secret));
    }).pipe(Effect.provide(layerServerSecretStore())),
  );

  it.effect("signs pictures with a replaced key at once, whoever replaced it", () =>
    Effect.gen(function* () {
      const name = "asset-access-signing-key";
      const secretStore = yield* ServerSecretStore.ServerSecretStore;
      const fileSystem = yield* FileSystem.FileSystem;
      const first = yield* secretStore.getOrCreateRandom(name, 32);
      const kept = yield* secretStore.getOrCreateRandom(name, 32);
      assert.deepEqual(kept, first);
      // A caller that wipes its copy leaves the kept key alone.
      kept.fill(0);
      assert.deepEqual(yield* secretStore.getOrCreateRandom(name, 32), first);
      const file = `${secretStore.directory}/${name}.bin`;
      yield* fileSystem.writeFile(`${file}.next`, new Uint8Array(32).fill(7));
      yield* fileSystem.rename(`${file}.next`, file);
      assert.deepEqual(yield* secretStore.getOrCreateRandom(name, 32), new Uint8Array(32).fill(7));
      yield* fileSystem.remove(file);
      assert.isTrue(Option.isNone(yield* secretStore.get(name)));
    }).pipe(Effect.provide(layerServerSecretStore())),
  );

  it.effect("rejects names with path separators for every secret operation", () =>
    Effect.gen(function* () {
      const store = yield* ServerSecretStore.ServerSecretStore;
      const contents = new Uint8Array([1, 2, 3]);
      for (const name of ["nested/path", "nested\\path"]) {
        for (const effect of [
          store.get(name).pipe(Effect.asVoid),
          store.set(name, contents),
          store.create(name, contents),
          store.getOrCreateRandom(name, 8).pipe(Effect.asVoid),
          store.remove(name),
        ]) {
          assert.strictEqual((yield* effect.pipe(Effect.flip))._tag, "SecretStoreNameError");
        }
      }
    }).pipe(Effect.provide(layerServerSecretStore())),
  );

  it.effect("reuses an existing secret instead of regenerating it", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;

      const first = yield* secretStore.getOrCreateRandom("session-signing-key", 32);
      const second = yield* secretStore.getOrCreateRandom("session-signing-key", 32);

      assert.deepEqual(Array.from(second), Array.from(first));
    }).pipe(Effect.provide(layerServerSecretStore())),
  );

  it.effect("replaces an empty persisted secret with a fresh random one", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;
      yield* secretStore.set("session-signing-key", new Uint8Array());

      const secret = yield* secretStore.getOrCreateRandom("session-signing-key", 32);
      const persisted = yield* secretStore.get("session-signing-key");

      assert.equal(secret.byteLength, 32);
      assert.deepEqual(Array.from(Option.getOrThrow(persisted)), Array.from(secret));
    }).pipe(Effect.provide(layerServerSecretStore())),
  );

  it.effect("keeps the repaired secret when concurrent callers find it empty", () =>
    Effect.gen(function* () {
      const firstReturned = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        const secretStore = yield* ServerSecretStore.ServerSecretStore;
        yield* secretStore.set("session-signing-key", new Uint8Array());
        const getOrCreate = secretStore
          .getOrCreateRandom("session-signing-key", 32)
          .pipe(Effect.tap(() => Deferred.succeed(firstReturned, void 0)));

        const [first, second] = yield* Effect.all([getOrCreate, getOrCreate], {
          concurrency: "unbounded",
        });
        const persisted = Option.getOrThrow(yield* secretStore.get("session-signing-key"));

        assert.deepEqual(Array.from(first), Array.from(persisted));
        assert.deepEqual(Array.from(second), Array.from(persisted));
      }).pipe(Effect.provide(layerConcurrentEmptyRepairSecretStore(firstReturned)));
    }),
  );

  it.effect("returns the persisted secret when concurrent creators race", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;

      const [first, second] = yield* Effect.all(
        [
          secretStore.getOrCreateRandom("session-signing-key", 32),
          secretStore.getOrCreateRandom("session-signing-key", 32),
        ],
        { concurrency: "unbounded" },
      );
      const persisted = yield* secretStore.get("session-signing-key");
      const persistedBytes = Option.getOrThrow(persisted);

      assert.deepEqual(Array.from(first), Array.from(persistedBytes));
      assert.deepEqual(Array.from(second), Array.from(persistedBytes));
    }).pipe(Effect.provide(layerConcurrentCreateSecretStore())),
  );

  it.effect("does not expose an empty secret file while create is still writing bytes", () =>
    Effect.gen(function* () {
      const writeStarted = yield* Deferred.make<void>();
      const releaseWrite = yield* Deferred.make<void>();
      const layerPausedCreateFileSystem = Layer.effect(
        FileSystem.FileSystem,
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;

          return {
            ...fileSystem,
            open: (path, options) =>
              fileSystem.open(path, options).pipe(
                Effect.map((file) =>
                  options?.flag === "wx"
                    ? new Proxy(file, {
                        get: (target, prop) =>
                          prop === "writeAll"
                            ? (bytes: Uint8Array) =>
                                Deferred.succeed(writeStarted, void 0).pipe(
                                  Effect.andThen(Deferred.await(releaseWrite)),
                                  Effect.andThen(target.writeAll(bytes)),
                                )
                            : Reflect.get(target, prop, target),
                      })
                    : file,
                ),
              ),
          } satisfies FileSystem.FileSystem;
        }),
      ).pipe(Layer.provide(NodeServices.layer));

      yield* Effect.gen(function* () {
        const secretStore = yield* ServerSecretStore.ServerSecretStore;
        const expected = Uint8Array.from([10, 20, 30, 40]);
        const creating = yield* Effect.forkChild(
          secretStore.create("session-signing-key", expected),
        );
        yield* Deferred.await(writeStarted);

        assert.isTrue(Option.isNone(yield* secretStore.get("session-signing-key")));

        yield* Deferred.succeed(releaseWrite, void 0);
        yield* Fiber.join(creating);

        const persisted = Option.getOrThrow(yield* secretStore.get("session-signing-key"));
        assert.deepEqual(Array.from(persisted), Array.from(expected));
      }).pipe(
        Effect.provide(
          ServerSecretStore.layer.pipe(
            Layer.provide(layerServerConfig()),
            Layer.provideMerge(layerPausedCreateFileSystem),
          ),
        ),
      );
    }),
  );

  it.effect("creates a secret on a drive without hard links, and still never replaces one", () =>
    Effect.gen(function* () {
      const layerNoLinksFileSystem = Layer.effect(
        FileSystem.FileSystem,
        Effect.map(FileSystem.FileSystem, (fileSystem) => ({
          ...fileSystem,
          link: (_from: string, to: string) =>
            Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "FileSystem",
                method: "link",
                pathOrDescriptor: to,
              }),
            ),
        })),
      ).pipe(Layer.provide(NodeServices.layer));

      yield* Effect.gen(function* () {
        const secretStore = yield* ServerSecretStore.ServerSecretStore;
        const fileSystem = yield* FileSystem.FileSystem;
        const first = Uint8Array.from([1, 2, 3, 4]);
        yield* secretStore.create("session-signing-key", first);
        const again = yield* Effect.flip(
          secretStore.create("session-signing-key", Uint8Array.from([9, 9])),
        );
        assert.isTrue(ServerSecretStore.isSecretAlreadyExistsError(again));
        const persisted = Option.getOrThrow(yield* secretStore.get("session-signing-key"));
        assert.deepEqual(Array.from(persisted), Array.from(first));
        const names = yield* fileSystem.readDirectory(secretStore.directory ?? "");
        assert.deepEqual(names, ["session-signing-key.bin"]);
      }).pipe(
        Effect.provide(
          ServerSecretStore.layer.pipe(
            Layer.provide(layerServerConfig()),
            Layer.provideMerge(layerNoLinksFileSystem),
          ),
        ),
      );
    }),
  );

  // Windows refuses to flush a folder with EPERM, some mounted drives with EINVAL.
  it.effect("saves secrets where a folder cannot be flushed, and reports a disk that fails", () =>
    Effect.gen(function* () {
      const code = yield* Ref.make("EPERM");
      const layerNoFolderFlush = Layer.effect(
        FileSystem.FileSystem,
        Effect.map(FileSystem.FileSystem, (fileSystem) => ({
          ...fileSystem,
          open: (path: string, options?: Parameters<typeof fileSystem.open>[1]) =>
            Effect.map(fileSystem.open(path, options), (file) =>
              path.endsWith("secrets")
                ? new Proxy(file, {
                    get: (target, prop) =>
                      prop === "sync"
                        ? Effect.flatMap(Ref.get(code), (failure) =>
                            Effect.fail(
                              PlatformError.systemError({
                                _tag: "Unknown",
                                module: "FileSystem",
                                method: "sync",
                                pathOrDescriptor: path,
                                cause: Object.assign(new Error(failure), { code: failure }),
                              }),
                            ),
                          )
                        : Reflect.get(target, prop, target),
                  })
                : file,
            ),
        })),
      ).pipe(Layer.provide(NodeServices.layer));

      yield* Effect.gen(function* () {
        const secretStore = yield* ServerSecretStore.ServerSecretStore;
        const signingKey = yield* secretStore.getOrCreateRandom("signing-key", 32);
        assert.lengthOf(signingKey, 32);
        yield* Ref.set(code, "EINVAL");
        yield* secretStore.set("devices", Uint8Array.from([1, 2]), { durable: true });
        assert.deepEqual(Array.from(Option.getOrThrow(yield* secretStore.get("devices"))), [1, 2]);

        yield* Ref.set(code, "EIO");
        const failed = yield* Effect.flip(secretStore.create("proof", Uint8Array.from([1])));
        assert.instanceOf(failed, ServerSecretStore.SecretStorePersistError);
      }).pipe(
        Effect.provide(
          ServerSecretStore.layer.pipe(
            Layer.provide(layerServerConfig()),
            Layer.provideMerge(layerNoFolderFlush),
          ),
        ),
      );
    }),
  );

  // An agent program's renewed sign-in replaces the one it spent: an empty file signs it out.
  it.effect("a replaced secret is the old or the new one after a power cut, never empty", () =>
    Effect.gen(function* () {
      const flushed = new Set<string>();
      const atRisk = new Set<string>();
      const layerPowerCutFileSystem = Layer.effect(
        FileSystem.FileSystem,
        Effect.map(FileSystem.FileSystem, (fileSystem) => ({
          ...fileSystem,
          open: (path: string, options?: Parameters<typeof fileSystem.open>[1]) =>
            Effect.map(
              fileSystem.open(path, options),
              (file) =>
                new Proxy(file, {
                  get: (target, prop) =>
                    prop === "sync"
                      ? Effect.tap(target.sync, () => Effect.sync(() => flushed.add(path)))
                      : Reflect.get(target, prop, target),
                }),
            ),
          rename: (from: string, to: string) =>
            Effect.tap(fileSystem.rename(from, to), () =>
              Effect.sync(() => (flushed.has(from) ? atRisk.delete(to) : atRisk.add(to))),
            ),
        })),
      ).pipe(Layer.provide(NodeServices.layer));

      yield* Effect.gen(function* () {
        const secretStore = yield* ServerSecretStore.ServerSecretStore;
        const fileSystem = yield* FileSystem.FileSystem;
        yield* secretStore.set("provider-auth", Uint8Array.from([1, 1]));
        yield* secretStore.set("provider-auth", Uint8Array.from([2, 2]));
        // A renamed file whose contents never reached the disk comes back empty.
        for (const path of atRisk) yield* fileSystem.writeFile(path, new Uint8Array(0));
        const persisted = Option.getOrThrow(yield* secretStore.get("provider-auth"));
        assert.deepEqual(Array.from(persisted), [2, 2]);
      }).pipe(
        Effect.provide(
          ServerSecretStore.layer.pipe(
            Layer.provide(layerServerConfig()),
            Layer.provideMerge(layerPowerCutFileSystem),
          ),
        ),
      );
    }),
  );

  it.effect("uses restrictive permissions for the secret directory and files", () =>
    Effect.gen(function* () {
      const chmodCalls: Array<{ readonly path: string; readonly mode: number }> = [];
      const layerRecordingFileSystem = Layer.effect(
        FileSystem.FileSystem,
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;

          return {
            ...fileSystem,
            chmod: (path, mode) =>
              Effect.andThen(
                Effect.sync(() => chmodCalls.push({ path: String(path), mode })),
                fileSystem.chmod(path, mode),
              ),
          } satisfies FileSystem.FileSystem;
        }),
      ).pipe(Layer.provide(NodeServices.layer));

      yield* Effect.flatMap(ServerSecretStore.ServerSecretStore, (secretStore) =>
        secretStore.set("session-signing-key", Uint8Array.from([1, 2, 3])),
      ).pipe(
        Effect.provide(
          ServerSecretStore.layer.pipe(
            Layer.provide(layerServerConfig()),
            Layer.provideMerge(layerRecordingFileSystem),
          ),
        ),
      );

      assert.isTrue(
        chmodCalls.some((call) => call.mode === 0o700 && /[\\/]secrets$/.test(call.path)),
      );
      assert.isAtLeast(chmodCalls.filter((call) => call.mode === 0o600).length, 2);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("propagates read failures other than missing-file errors", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;

      const error = yield* Effect.flip(secretStore.getOrCreateRandom("session-signing-key", 32));

      assert.instanceOf(error, ServerSecretStore.SecretStoreReadError);
      assert.include(error.message, "Failed to read secret session-signing-key.");
      assert.instanceOf(error.cause, PlatformError.PlatformError);
      assert.equal((error.cause as PlatformError.PlatformError).reason._tag, "PermissionDenied");
    }).pipe(Effect.provide(layerPermissionDeniedSecretStore())),
  );

  it.effect("propagates write failures instead of treating them as success", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;

      const error = yield* Effect.flip(
        secretStore.set("session-signing-key", Uint8Array.from([1, 2, 3])),
      );

      assert.instanceOf(error, ServerSecretStore.SecretStorePersistError);
      assert.include(error.message, "Failed to persist secret session-signing-key.");
      assert.instanceOf(error.cause, PlatformError.PlatformError);
      assert.equal((error.cause as PlatformError.PlatformError).reason._tag, "PermissionDenied");
    }).pipe(Effect.provide(layerRenameFailureSecretStore())),
  );

  it.effect("propagates remove failures other than missing-file errors", () =>
    Effect.gen(function* () {
      const secretStore = yield* ServerSecretStore.ServerSecretStore;

      const error = yield* Effect.flip(secretStore.remove("session-signing-key"));

      assert.instanceOf(error, ServerSecretStore.SecretStoreRemoveError);
      assert.include(error.message, "Failed to remove secret session-signing-key.");
      assert.instanceOf(error.cause, PlatformError.PlatformError);
      assert.equal((error.cause as PlatformError.PlatformError).reason._tag, "PermissionDenied");
    }).pipe(Effect.provide(layerRemoveFailureSecretStore())),
  );
});
