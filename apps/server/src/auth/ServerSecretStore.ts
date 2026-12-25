// @effect-diagnostics nodeBuiltinImport:off - Nanosecond file times tell a replaced key from the kept one.
import * as NodeFSP from "node:fs/promises";

import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";

/** Signs the link of every picture shown, so it is read far more often than any other secret. */
const PICTURE_SIGNING_KEY = "asset-access-signing-key";

const secretStoreErrorContext = {
  resource: Schema.String,
  cause: Schema.Defect(),
};

export class SecretStoreSecureError extends Schema.TaggedError<SecretStoreSecureError>()(
  "SecretStoreSecureError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to secure ${this.resource}.`;
  }
}

export class SecretStoreNameError extends Schema.TaggedError<SecretStoreNameError>()(
  "SecretStoreNameError",
  {},
) {
  override get message(): string {
    return "A secret name must be a single filename.";
  }
}

export class SecretStoreReadError extends Schema.TaggedError<SecretStoreReadError>()(
  "SecretStoreReadError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to read ${this.resource}.`;
  }
}

export class SecretStoreTemporaryPathError extends Schema.TaggedError<SecretStoreTemporaryPathError>()(
  "SecretStoreTemporaryPathError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to create temporary path for ${this.resource}.`;
  }
}

export class SecretStorePersistError extends Schema.TaggedError<SecretStorePersistError>()(
  "SecretStorePersistError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to persist ${this.resource}.`;
  }
}

export class SecretStoreRandomGenerationError extends Schema.TaggedError<SecretStoreRandomGenerationError>()(
  "SecretStoreRandomGenerationError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to generate random bytes for ${this.resource}.`;
  }
}

export class SecretStoreConcurrentReadError extends Schema.TaggedError<SecretStoreConcurrentReadError>()(
  "SecretStoreConcurrentReadError",
  {
    resource: Schema.String,
  },
) {
  override get message(): string {
    return `Failed to read ${this.resource} after concurrent creation.`;
  }
}

export class SecretStoreRemoveError extends Schema.TaggedError<SecretStoreRemoveError>()(
  "SecretStoreRemoveError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to remove ${this.resource}.`;
  }
}

export class SecretStoreDecodeError extends Schema.TaggedError<SecretStoreDecodeError>()(
  "SecretStoreDecodeError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to decode ${this.resource}.`;
  }
}

export class SecretStoreEncodeError extends Schema.TaggedError<SecretStoreEncodeError>()(
  "SecretStoreEncodeError",
  {
    ...secretStoreErrorContext,
  },
) {
  override get message(): string {
    return `Failed to encode ${this.resource}.`;
  }
}

export const SecretStoreError = Schema.Union([
  SecretStoreSecureError,
  SecretStoreNameError,
  SecretStoreReadError,
  SecretStoreTemporaryPathError,
  SecretStorePersistError,
  SecretStoreRandomGenerationError,
  SecretStoreConcurrentReadError,
  SecretStoreRemoveError,
  SecretStoreDecodeError,
  SecretStoreEncodeError,
]);
export type SecretStoreError = typeof SecretStoreError.Type;
export const isSecretStoreError = Schema.is(SecretStoreError);

const isPlatformError = (value: unknown): value is PlatformError.PlatformError =>
  Predicate.isTagged(value, "PlatformError");

export const isSecretAlreadyExistsError = (error: SecretStoreError): boolean =>
  "cause" in error && isPlatformError(error.cause) && error.cause.reason._tag === "AlreadyExists";

export class ServerSecretStore extends Context.Service<
  ServerSecretStore,
  {
    /** File-backed stores expose their directory for cross-process credential leases. */
    readonly directory?: string;
    /** Monotonic counter bumped on local mutations so callers can invalidate secret caches. */
    readonly version?: () => number;
    readonly get: (
      name: string,
      options?: { readonly privateMaxBytes: number },
    ) => Effect.Effect<Option.Option<Uint8Array>, SecretStoreError>;
    /**
     * After a power cut the secret is the old or the new one, never an empty file. `durable: true`
     * returns only once it would be the new one. `durable: false` promises nothing, for values
     * written with every request that may be lost.
     */
    readonly set: (
      name: string,
      value: Uint8Array,
      options?: { readonly durable: boolean },
    ) => Effect.Effect<void, SecretStoreError>;
    readonly create: (name: string, value: Uint8Array) => Effect.Effect<void, SecretStoreError>;
    readonly getOrCreateRandom: (
      name: string,
      bytes: number,
    ) => Effect.Effect<Uint8Array, SecretStoreError>;
    readonly remove: (name: string) => Effect.Effect<void, SecretStoreError>;
  }
>()("t3/auth/ServerSecretStore") {}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const crypto = yield* Crypto.Crypto;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const serverConfig = yield* ServerConfig.ServerConfig;

  yield* fileSystem.makeDirectory(serverConfig.secretsDir, { recursive: true });
  yield* fileSystem.chmod(serverConfig.secretsDir, 0o700).pipe(
    Effect.mapError(
      (cause) =>
        new SecretStoreSecureError({
          resource: `secrets directory ${serverConfig.secretsDir}`,
          cause,
        }),
    ),
  );

  const resolveSecretPath = (name: string) =>
    /[/\\\0]/.test(name) || (path.sep === "\\" && name.includes(":"))
      ? Effect.fail(new SecretStoreNameError())
      : Effect.succeed(path.join(serverConfig.secretsDir, `${name}.bin`));
  // A secret renamed or linked into the folder is there after a power cut only once the folder is
  // on the disk too. Windows (EPERM) and some mounted drives (EINVAL) cannot flush a folder; the
  // secret itself is stored by then.
  const syncSecretsDir = Effect.scoped(
    Effect.flatMap(
      fileSystem.open(serverConfig.secretsDir, { flag: "r" }),
      (directory) => directory.sync,
    ),
  ).pipe(
    Effect.catchIf(
      ({ reason: { cause } }) =>
        Predicate.hasProperty(cause, "code") && (cause.code === "EPERM" || cause.code === "EINVAL"),
      () => Effect.void,
    ),
  );
  const emptySecretRepair = yield* Semaphore.make(1);
  let mutationVersion = 0;
  const bumpVersion = () => {
    mutationVersion += 1;
  };
  const isMissingOrNonEmpty = (secret: Option.Option<Uint8Array>) =>
    Option.isNone(secret) || secret.value.byteLength > 0;

  const readPrivate = (secretPath: string, maxBytes: number) =>
    Effect.scoped(
      Effect.gen(function* () {
        const denied = PlatformError.systemError({
          _tag: "PermissionDenied",
          module: "FileSystem",
          method: "read",
          pathOrDescriptor: secretPath,
        });
        // A FIFO must never reach open(), and an existing broken symlink isn't a missing secret.
        const entry = yield* fileSystem.stat(secretPath).pipe(
          Effect.catchIf(
            (cause) => cause.reason._tag === "NotFound",
            (cause) =>
              fileSystem
                .readDirectory(serverConfig.secretsDir)
                .pipe(
                  Effect.flatMap((names) =>
                    Effect.fail(names.includes(path.basename(secretPath)) ? denied : cause),
                  ),
                ),
          ),
        );
        if (entry.type !== "File") return yield* denied;
        const file = yield* fileSystem.open(secretPath, { flag: "r", noFollow: true });
        const info = yield* file.stat;
        const uid = process.getuid?.();
        if (
          info.type !== "File" ||
          (info.mode & 0o7777) !== 0o600 ||
          (uid !== undefined && Option.getOrUndefined(info.uid) !== uid) ||
          info.size > BigInt(maxBytes)
        ) {
          return yield* denied;
        }
        const bytes = new Uint8Array(Number(info.size));
        return yield* Effect.gen(function* () {
          let offset = 0;
          while (offset < bytes.length) {
            const read = yield* file.read(bytes.subarray(offset));
            if (read === 0) {
              return yield* PlatformError.systemError({
                _tag: "Unknown",
                module: "FileSystem",
                method: "read",
                pathOrDescriptor: secretPath,
              });
            }
            offset += read;
          }
          return bytes;
        }).pipe(Effect.onError(() => Effect.sync(() => bytes.fill(0))));
      }),
    );

  // Kept only while its file is unchanged, so a key replaced by any process counts at once.
  let pictureKey: { readonly stamp: string; readonly value: Uint8Array } | undefined;
  const fileStamp = (secretPath: string) =>
    Effect.tryPromise(() => NodeFSP.stat(secretPath, { bigint: true })).pipe(
      Effect.map((info) => `${info.dev}:${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`),
      Effect.orElseSucceed(() => undefined),
    );

  const get: ServerSecretStore["Service"]["get"] = (name, options) =>
    Effect.gen(function* () {
      const secretPath = yield* resolveSecretPath(name);
      const stamp =
        name === PICTURE_SIGNING_KEY && !options ? yield* fileStamp(secretPath) : undefined;
      if (stamp !== undefined && pictureKey?.stamp === stamp) {
        return Option.some(Uint8Array.from(pictureKey.value));
      }
      const read = options
        ? readPrivate(secretPath, options.privateMaxBytes)
        : fileSystem.readFile(secretPath).pipe(Effect.map((bytes) => Uint8Array.from(bytes)));
      const secret = yield* read.pipe(
        Effect.asSome,
        Effect.catch((cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeedNone
            : Effect.fail(
                new SecretStoreReadError({
                  resource: `secret ${name}`,
                  cause,
                }),
              ),
        ),
      );
      if (stamp !== undefined && Option.isSome(secret)) {
        pictureKey = { stamp, value: Uint8Array.from(secret.value) };
      }
      return secret;
    }).pipe(Effect.withSpan("ServerSecretStore.get"));

  const set: ServerSecretStore["Service"]["set"] = (name, value, options) =>
    Effect.gen(function* () {
      const secretPath = yield* resolveSecretPath(name);
      return yield* crypto.randomUUIDv4().pipe(
        Effect.mapError(
          (cause) =>
            new SecretStoreTemporaryPathError({
              resource: `secret ${name}`,
              cause,
            }),
        ),
        Effect.flatMap((uuid) => {
          const tempPath = `${options?.durable ? secretPath.slice(0, -4) : secretPath}.${uuid}.tmp`;
          return Effect.gen(function* () {
            yield* Effect.scoped(
              Effect.gen(function* () {
                const file = yield* fileSystem.open(tempPath, { flag: "wx", mode: 0o600 });
                yield* fileSystem.chmod(tempPath, 0o600);
                yield* file.writeAll(value);
                if (options?.durable !== false) yield* file.sync;
              }),
            );
            if (options?.durable) {
              yield* fileSystem.rename(tempPath, secretPath);
              bumpVersion();
              yield* syncSecretsDir;
              return;
            }
            yield* fileSystem.rename(tempPath, secretPath);
            yield* fileSystem.chmod(secretPath, 0o600);
            bumpVersion();
          }).pipe(
            Effect.catch((cause) =>
              fileSystem.remove(tempPath).pipe(
                Effect.ignore,
                Effect.flatMap(() =>
                  Effect.fail(
                    new SecretStorePersistError({
                      resource: `secret ${name}`,
                      cause,
                    }),
                  ),
                ),
              ),
            ),
          );
        }),
      );
    }).pipe(Effect.withSpan("ServerSecretStore.set"));

  const create: ServerSecretStore["Service"]["create"] = (name, value) =>
    Effect.gen(function* () {
      const secretPath = yield* resolveSecretPath(name);
      const uuid = yield* crypto.randomUUIDv4().pipe(
        Effect.mapError(
          (cause) =>
            new SecretStoreTemporaryPathError({
              resource: `secret ${name}`,
              cause,
            }),
        ),
      );
      const tempPath = `${secretPath}.${uuid}.tmp`;
      const writeNew = (path: string) =>
        Effect.scoped(
          Effect.gen(function* () {
            const file = yield* fileSystem.open(path, {
              flag: "wx",
              mode: 0o600,
            });
            yield* fileSystem.chmod(path, 0o600);
            yield* file.writeAll(value);
            yield* file.sync;
          }),
        );
      return yield* Effect.gen(function* () {
        yield* writeNew(tempPath);
        // Publish the completed file without exposing an empty or partial secret on disk,
        // and fail with AlreadyExists if another caller created it first. Some mounted
        // drives have no hard links; there the secret is written in place.
        yield* fileSystem
          .link(tempPath, secretPath)
          .pipe(
            Effect.catch((cause) =>
              cause.reason._tag === "AlreadyExists" ? Effect.fail(cause) : writeNew(secretPath),
            ),
          );
        bumpVersion();
        yield* syncSecretsDir;
      }).pipe(
        Effect.ensuring(fileSystem.remove(tempPath).pipe(Effect.ignore)),
        Effect.mapError(
          (cause) =>
            new SecretStorePersistError({
              resource: `secret ${name}`,
              cause,
            }),
        ),
      );
    });

  const getOrCreateRandom: ServerSecretStore["Service"]["getOrCreateRandom"] = (name, bytes) =>
    get(name).pipe(
      // Older builds could persist a 0-byte secret, which is never a usable key. Re-read under
      // the permit, and keep it until an interrupted removal settles, so a caller that saw the
      // empty file cannot remove a key another caller created.
      Effect.filterOrElse(isMissingOrNonEmpty, () =>
        emptySecretRepair.withPermits(1)(
          get(name).pipe(
            Effect.filterOrElse(isMissingOrNonEmpty, () =>
              remove(name).pipe(Effect.as(Option.none<Uint8Array>())),
            ),
            Effect.uninterruptible,
          ),
        ),
      ),
      Effect.flatMap(
        Option.match({
          onSome: Effect.succeed,
          onNone: () =>
            crypto.randomBytes(bytes).pipe(
              Effect.mapError(
                (cause) =>
                  new SecretStoreRandomGenerationError({
                    resource: `secret ${name}`,
                    cause,
                  }),
              ),
              Effect.flatMap((generated) =>
                create(name, generated).pipe(
                  Effect.as(Uint8Array.from(generated)),
                  Effect.catchIf(isSecretStoreError, (error) =>
                    isSecretAlreadyExistsError(error)
                      ? get(name).pipe(
                          Effect.flatMap(
                            Option.match({
                              onSome: Effect.succeed,
                              onNone: () =>
                                Effect.fail(
                                  new SecretStoreConcurrentReadError({
                                    resource: `secret ${name}`,
                                  }),
                                ),
                            }),
                          ),
                        )
                      : Effect.fail(error),
                  ),
                ),
              ),
            ),
        }),
      ),
      Effect.withSpan("ServerSecretStore.getOrCreateRandom"),
    );

  const remove: ServerSecretStore["Service"]["remove"] = (name) =>
    Effect.gen(function* () {
      const secretPath = yield* resolveSecretPath(name);
      return yield* fileSystem.remove(secretPath).pipe(
        Effect.tap(() => Effect.sync(bumpVersion)),
        Effect.catch((cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.void
            : Effect.fail(
                new SecretStoreRemoveError({
                  resource: `secret ${name}`,
                  cause,
                }),
              ),
        ),
      );
    }).pipe(Effect.withSpan("ServerSecretStore.remove"));

  return ServerSecretStore.of({
    directory: serverConfig.secretsDir,
    version: () => mutationVersion,
    get,
    set,
    create,
    getOrCreateRandom,
    remove,
  });
});

export const layer = Layer.effect(ServerSecretStore, make);
