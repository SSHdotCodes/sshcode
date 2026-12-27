import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as Semaphore from "effect/Semaphore";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import {
  CLI_RELEASE_ARCHIVE_SHA256_ENV,
  CLI_RELEASE_BASE_URL_ENV,
  CLI_RELEASE_CHECKSUMS_FILE,
  CLI_RELEASE_CHECKSUMS_SIGNATURE_FILE,
  CLI_RELEASE_MAX_REDIRECTS,
  CLI_RELEASE_PUBLIC_KEY_ENV,
  cliArchiveFileName,
  cliArchivePlatformKey,
  cliArchiveTarCommand,
  cliReleaseDownloadBaseUrl,
  cliReleaseTagUrl,
  isExactCliReleaseVersion,
  normalizeCliReleaseBaseUrl,
  normalizeSha256Hex,
  parseChecksums,
  parseCliReleaseArchiveSha256Env,
  parseCliReleaseMetadataDigests,
  parseEd25519PublicKeyPem,
  resolveCliReleaseArchiveSha256ForPlatform,
  resolveEffectiveCliReleasePublicKeys,
  validateCliReleaseRedirectUrl,
  verifyCliReleaseChecksumsSignature,
} from "@t3tools/shared/cliRelease";

import * as ProcessRunner from "../processRunner.ts";

/**
 * A pinned runtime is an exact sshcode release archive unpacked into
 * <baseDir>/runtime/versions/<version>: the self-contained executable, the
 * web client, and the native packages beside it. The boot service points its
 * unit or launch agent at the executable, and server self-update installs the
 * target version here before switching over. The runtime never depends on a
 * Node or npm on the machine. SSHCode publishes no npm package: the `sshcode` name on
 * npm is not ours, so nothing may tell people to install or run it from there.
 */
const decodeReleaseMetadata = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const PINNED_RUNTIME_DIR = "runtime";
const PINNED_RUNTIME_INSTALL_TIMEOUT = Duration.minutes(10);
const PINNED_RUNTIME_ARCHIVE_FILE = "t3-runtime-archive";
// Boot-service setup and remote update can construct separate layers. Serialize
// the complete install transaction across every caller in this process.
const pinnedRuntimeInstallLock = Semaphore.makeUnsafe(1);

export interface PinnedRuntimePaths {
  readonly versionDir: string;
  /** The executable. Its existence is what marks a runtime as present. */
  readonly entryPath: string;
  readonly sentinelPath: string;
}

/** The exact command that runs a pinned runtime. */
export function pinnedRuntimeCommand(paths: PinnedRuntimePaths): {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
} {
  return { command: paths.entryPath, args: [] };
}

export function pinnedRuntimeVersionsDir(path: Path.Path, baseDir: string): string {
  return path.join(baseDir, PINNED_RUNTIME_DIR, "versions");
}

export function pinnedRuntimePaths(
  path: Path.Path,
  baseDir: string,
  version: string,
  platform: NodeJS.Platform,
): PinnedRuntimePaths {
  const versionDir = path.join(pinnedRuntimeVersionsDir(path, baseDir), version);
  return {
    versionDir,
    entryPath: path.join(versionDir, platform === "win32" ? "sshcode.exe" : "sshcode"),
    sentinelPath: path.join(versionDir, ".install-complete"),
  };
}

export class PinnedRuntimeInstallError extends Schema.TaggedError<PinnedRuntimeInstallError>()(
  "PinnedRuntimeInstallError",
  {
    step: Schema.String,
    exitCode: Schema.optional(Schema.Number),
    stdoutLength: Schema.optional(Schema.Number),
    stderrLength: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.exitCode === undefined
      ? `Pinned runtime install failed while ${this.step}.`
      : `Pinned runtime install failed while ${this.step} (exit code ${this.exitCode}).`;
  }
}

export class PinnedRuntimePreflightBlockedError extends Schema.TaggedError<PinnedRuntimePreflightBlockedError>()(
  "PinnedRuntimePreflightBlockedError",
  {
    version: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export type PinnedRuntimeProgress =
  | { readonly stage: "download"; readonly received: number; readonly total: number | undefined }
  | { readonly stage: "verify" | "extract" | "validate" | "cached" };

/**
 * Installs the sshcode release archive for `version` into the pinned runtime
 * directory unless a complete install is already there, and returns its
 * paths. The sentinel is written only after extraction and validation
 * succeed; checking the entry file alone is not enough, since tar writes the
 * executable before the last native package and a killed install leaves a
 * plausible-looking but broken tree behind.
 */

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

interface PinnedRuntimeInstallInput {
  readonly baseDir: string;
  readonly version: string;
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
  readonly runner: ProcessRunner.ProcessRunner["Service"];
  readonly validate: (
    paths: PinnedRuntimePaths,
  ) => Effect.Effect<void, PinnedRuntimeInstallError | PinnedRuntimePreflightBlockedError>;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly httpClient: HttpClient.HttpClient;
  readonly releaseBaseUrl?: string | undefined;
  /**
   * Explicit trusted publisher SHA-256 hex digest for the target archive.
   * Overrides `T3CODE_RELEASE_ARCHIVE_SHA256`. When set, both the archive and
   * `SHA256SUMS` must match it offline.
   */
  readonly expectedArchiveSha256?: string | undefined;
  /**
   * Trusted Ed25519 SPKI PEM public keys used to verify `SHA256SUMS.sig`.
   * Overrides `T3CODE_RELEASE_PUBLIC_KEY` and `CLI_RELEASE_TRUSTED_PUBLIC_KEYS`.
   */
  readonly trustedPublicKeys?: ReadonlyArray<string> | undefined;
  /** Environment map used to resolve operator release pins; defaults to `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly onProgress?: (progress: PinnedRuntimeProgress) => void;
}

const sha256Hex = (bytes: Uint8Array, step: string) =>
  Effect.tryPromise({
    try: () => {
      const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
      copy.set(bytes);
      return crypto.subtle.digest("SHA-256", copy);
    },
    catch: (cause) => new PinnedRuntimeInstallError({ step, cause }),
  }).pipe(Effect.map((digest) => Hex.encode(new Uint8Array(digest))));

const fetchReleaseAsset = Effect.fn("cloud.pinned_runtime.fetch_release_asset")(function* (input: {
  readonly httpClient: HttpClient.HttpClient;
  readonly url: string;
  readonly initialBaseUrl: string;
  readonly mode: "download" | "metadata";
  readonly step: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly onProgress?: ((progress: PinnedRuntimeProgress) => void) | undefined;
}) {
  // The install lock is held for the whole transaction, so a stalled download
  // must fail rather than block every other caller. Every hop disables
  // automatic redirects so protocol downgrades and untrusted origins fail closed.
  return yield* Effect.gen(function* () {
    let currentUrl = input.url;
    for (let redirects = 0; ; redirects += 1) {
      let request = HttpClientRequest.get(currentUrl);
      if (input.headers !== undefined) {
        for (const [name, value] of Object.entries(input.headers)) {
          request = HttpClientRequest.setHeader(request, name, value);
        }
      }
      const response = yield* input.httpClient.execute(request).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.mapError((cause) => new PinnedRuntimeInstallError({ step: input.step, cause })),
      );

      if (REDIRECT_STATUSES.has(response.status)) {
        if (redirects >= CLI_RELEASE_MAX_REDIRECTS) {
          return yield* new PinnedRuntimeInstallError({
            step: `${input.step} (too many redirects)`,
          });
        }
        const location = response.headers["location"];
        if (location === undefined || location.trim().length === 0) {
          return yield* new PinnedRuntimeInstallError({
            step: `${input.step} (redirect missing location)`,
          });
        }
        currentUrl = yield* Effect.try({
          try: () =>
            validateCliReleaseRedirectUrl({
              currentUrl,
              location,
              initialBaseUrl: input.initialBaseUrl,
              mode: input.mode,
            }),
          catch: (cause) =>
            new PinnedRuntimeInstallError({ step: `${input.step} (unsafe redirect)`, cause }),
        });
        continue;
      }

      const ok = yield* HttpClientResponse.filterStatusOk(response).pipe(
        Effect.mapError((cause) => new PinnedRuntimeInstallError({ step: input.step, cause })),
      );

      if (input.onProgress === undefined) {
        const buffer = yield* ok.arrayBuffer.pipe(
          Effect.mapError((cause) => new PinnedRuntimeInstallError({ step: input.step, cause })),
        );
        return new Uint8Array(buffer);
      }

      const onProgress = input.onProgress;
      const length = Number(ok.headers["content-length"]);
      const total = Number.isFinite(length) && length > 0 ? length : undefined;
      let received = 0;
      onProgress({ stage: "download", received, total });
      const chunks = yield* ok.stream.pipe(
        Stream.tap((chunk) =>
          Effect.sync(() => {
            received += chunk.byteLength;
            onProgress({ stage: "download", received, total });
          }),
        ),
        Stream.runCollect,
        Effect.mapError((cause) => new PinnedRuntimeInstallError({ step: input.step, cause })),
      );
      // A completed chunked response finally gives us its total size.
      if (total === undefined && received > 0) {
        onProgress({ stage: "download", received, total: received });
      }
      const bytes = new Uint8Array(received);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return bytes;
    }
  }).pipe(
    Effect.timeoutOrElse({
      duration: PINNED_RUNTIME_INSTALL_TIMEOUT,
      orElse: () =>
        Effect.fail(new PinnedRuntimeInstallError({ step: `${input.step} (timed out)` })),
    }),
  );
});

/**
 * Downloads the release archive for this platform, verifies it against both
 * `SHA256SUMS` and an independent trusted publisher digest or Ed25519
 * signature, and unpacks it so the executable sits directly in the staging
 * directory. Only `tar` is required on the host; every supported OS ships one
 * that reads gzip and zip.
 */
const installFromArchive = Effect.fn("cloud.pinned_runtime.install_archive")(function* (
  input: PinnedRuntimeInstallInput,
  stagingDir: string,
) {
  const { fs, path } = input;
  const platformKey = cliArchivePlatformKey(input.platform, input.arch);
  if (platformKey === undefined) {
    return yield* new PinnedRuntimeInstallError({
      step: `selecting a sshcode release archive for ${input.platform}-${input.arch}`,
    });
  }
  const env = input.env ?? process.env;
  const normalizedBaseUrl = yield* Effect.try({
    try: () => normalizeCliReleaseBaseUrl(input.releaseBaseUrl ?? env[CLI_RELEASE_BASE_URL_ENV]),
    catch: (cause) =>
      new PinnedRuntimeInstallError({ step: "validating the t3 release origin", cause }),
  });
  const baseUrl = yield* Effect.try({
    try: () => cliReleaseDownloadBaseUrl(input.version, normalizedBaseUrl),
    catch: (cause) =>
      new PinnedRuntimeInstallError({ step: "validating the t3 release origin", cause }),
  });

  let pinnedExpected: string | undefined;
  if (input.expectedArchiveSha256 !== undefined) {
    const normalized = normalizeSha256Hex(input.expectedArchiveSha256);
    if (normalized === null) {
      return yield* new PinnedRuntimeInstallError({
        step: "validating the trusted t3 release archive digest",
      });
    }
    pinnedExpected = normalized;
  } else {
    const envPin = yield* Effect.try({
      try: () => parseCliReleaseArchiveSha256Env(env[CLI_RELEASE_ARCHIVE_SHA256_ENV]),
      catch: (cause) =>
        new PinnedRuntimeInstallError({
          step: "validating the trusted t3 release archive digest",
          cause,
        }),
    });
    if (envPin !== undefined) {
      const resolved = resolveCliReleaseArchiveSha256ForPlatform(envPin, platformKey);
      if (resolved === undefined) {
        return yield* new PinnedRuntimeInstallError({
          step: `finding a trusted ${CLI_RELEASE_ARCHIVE_SHA256_ENV} digest for ${platformKey}`,
        });
      }
      pinnedExpected = resolved;
    }
  }

  const effectiveTrustedPublicKeys = yield* Effect.try({
    try: () =>
      resolveEffectiveCliReleasePublicKeys({
        normalizedBaseUrl,
        explicitPublicKeys: input.trustedPublicKeys,
        envPublicKeyRaw: env[CLI_RELEASE_PUBLIC_KEY_ENV],
      }),
    catch: (cause) =>
      new PinnedRuntimeInstallError({
        step: "validating the trusted t3 release public key",
        cause,
      }),
  });
  for (const key of effectiveTrustedPublicKeys) {
    if (parseEd25519PublicKeyPem(key) === null) {
      return yield* new PinnedRuntimeInstallError({
        step: "validating the trusted t3 release public key",
      });
    }
  }

  const httpClient = input.httpClient;
  const fileName = cliArchiveFileName(input.version, platformKey);

  input.onProgress?.({ stage: "download", received: 0, total: undefined });
  const checksumsBytes = yield* fetchReleaseAsset({
    httpClient,
    url: `${baseUrl}/${CLI_RELEASE_CHECKSUMS_FILE}`,
    initialBaseUrl: normalizedBaseUrl,
    mode: "download",
    step: "downloading the sshcode release checksums",
  });
  const checksums = parseChecksums(new TextDecoder().decode(checksumsBytes));
  const checksumsExpected = checksums.get(fileName);
  if (checksumsExpected === undefined) {
    return yield* new PinnedRuntimeInstallError({
      step: `finding ${fileName} in the sshcode release checksums`,
    });
  }

  // Establish an independent trusted publisher digest before downloading or
  // extracting the archive. Same-origin SHA256SUMS alone is never trusted.
  let trustedExpected: string;
  if (pinnedExpected !== undefined) {
    if (checksumsExpected !== pinnedExpected) {
      return yield* new PinnedRuntimeInstallError({
        step: "verifying the t3 release checksums against the trusted publisher digest",
      });
    }
    trustedExpected = pinnedExpected;
  } else if (effectiveTrustedPublicKeys.length > 0) {
    const signatureBytes = yield* fetchReleaseAsset({
      httpClient,
      url: `${baseUrl}/${CLI_RELEASE_CHECKSUMS_SIGNATURE_FILE}`,
      initialBaseUrl: normalizedBaseUrl,
      mode: "download",
      step: "downloading the t3 release checksums signature",
    });
    const verified = yield* Effect.tryPromise({
      try: () =>
        verifyCliReleaseChecksumsSignature({
          checksumsBytes,
          signatureBytes,
          trustedPublicKeys: effectiveTrustedPublicKeys,
        }),
      catch: (cause) =>
        new PinnedRuntimeInstallError({
          step: "verifying the t3 release checksums signature",
          cause,
        }),
    });
    if (!verified) {
      return yield* new PinnedRuntimeInstallError({
        step: "verifying the t3 release checksums signature",
      });
    }
    trustedExpected = checksumsExpected;
  } else {
    const metadataBytes = yield* fetchReleaseAsset({
      httpClient,
      url: cliReleaseTagUrl(input.version),
      initialBaseUrl: normalizedBaseUrl,
      mode: "metadata",
      step: "downloading the t3 release publisher metadata",
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "sshcode-t3-runtime-installer",
      },
    });
    const metadataPayload = yield* decodeReleaseMetadata(
      new TextDecoder().decode(metadataBytes),
    ).pipe(
      Effect.mapError(
        (cause) =>
          new PinnedRuntimeInstallError({
            step: "parsing the t3 release publisher metadata",
            cause,
          }),
      ),
    );
    const apiDigests = parseCliReleaseMetadataDigests(metadataPayload, input.version);
    const apiArchiveDigest = apiDigests.get(fileName);
    if (apiArchiveDigest === undefined) {
      return yield* new PinnedRuntimeInstallError({
        step: `verifying ${fileName} against the trusted publisher release metadata`,
      });
    }
    const apiChecksumsDigest = apiDigests.get(CLI_RELEASE_CHECKSUMS_FILE);
    if (apiChecksumsDigest !== undefined) {
      const actualChecksumsDigest = yield* sha256Hex(
        checksumsBytes,
        "verifying the t3 release checksums against the trusted publisher metadata",
      );
      if (actualChecksumsDigest !== apiChecksumsDigest) {
        return yield* new PinnedRuntimeInstallError({
          step: "verifying the t3 release checksums against the trusted publisher metadata",
        });
      }
    }
    if (checksumsExpected !== apiArchiveDigest) {
      return yield* new PinnedRuntimeInstallError({
        step: "verifying the t3 release checksums against the trusted publisher digest",
      });
    }
    trustedExpected = apiArchiveDigest;
  }

  const archive = yield* fetchReleaseAsset({
    httpClient,
    url: `${baseUrl}/${fileName}`,
    initialBaseUrl: normalizedBaseUrl,
    mode: "download",
    step: "downloading the sshcode release archive",
    onProgress: input.onProgress,
  });
  input.onProgress?.({ stage: "verify" });
  const actualHex = yield* sha256Hex(archive, "verifying the t3 release archive");
  if (actualHex !== checksumsExpected || actualHex !== trustedExpected) {
    return yield* new PinnedRuntimeInstallError({
      step: "verifying the sshcode release archive checksum",
    });
  }

  const archivePath = path.join(stagingDir, PINNED_RUNTIME_ARCHIVE_FILE);
  yield* fs
    .writeFile(archivePath, archive)
    .pipe(
      Effect.mapError(
        (cause) =>
          new PinnedRuntimeInstallError({ step: "writing the sshcode release archive", cause }),
      ),
    );
  input.onProgress?.({ stage: "extract" });
  const extractStep = "extracting the sshcode release archive";
  // The archive wraps everything in one directory named after its stem;
  // strip it so the executable lands at <versionDir>/t3.
  yield* input.runner
    .run({
      command: cliArchiveTarCommand(input.platform, process.env),
      args: ["-xf", archivePath, "-C", stagingDir, "--strip-components=1"],
      timeout: PINNED_RUNTIME_INSTALL_TIMEOUT,
    })
    .pipe(
      Effect.mapError((cause) => new PinnedRuntimeInstallError({ step: extractStep, cause })),
      Effect.filterOrFail(
        (result) => result.code === 0,
        (result) =>
          new PinnedRuntimeInstallError({
            step: extractStep,
            exitCode: Number(result.code),
            stdoutLength: result.stdout.length,
            stderrLength: result.stderr.length,
          }),
      ),
    );
  yield* fs.remove(archivePath, { force: true }).pipe(Effect.ignore);
});

const installPinnedRuntime = Effect.fn("cloud.pinned_runtime.ensure_installed")(function* (
  input: PinnedRuntimeInstallInput,
) {
  if (!isExactCliReleaseVersion(input.version)) {
    return yield* new PinnedRuntimeInstallError({
      step: `validating t3 release version '${input.version}'`,
    });
  }
  const { fs } = input;
  const paths = pinnedRuntimePaths(input.path, input.baseDir, input.version, input.platform);
  const [versionDirExists, entryExists, sentinel] = yield* Effect.all([
    fs.exists(paths.versionDir),
    fs.exists(paths.entryPath),
    fs.readFileString(paths.sentinelPath).pipe(Effect.option),
  ]).pipe(
    Effect.mapError(
      (cause) => new PinnedRuntimeInstallError({ step: "checking the pinned runtime", cause }),
    ),
  );
  const alreadyPinned =
    entryExists && Option.isSome(sentinel) && sentinel.value.trim() === input.version;
  if (alreadyPinned) {
    input.onProgress?.({ stage: "cached" });
    yield* input.validate(paths);
    return paths;
  }
  if (versionDirExists) {
    yield* fs.remove(paths.versionDir, { recursive: true, force: true }).pipe(
      Effect.mapError(
        (cause) =>
          new PinnedRuntimeInstallError({
            step: "removing an incomplete pinned runtime",
            cause,
          }),
      ),
    );
  }

  const versionsDir = input.path.dirname(paths.versionDir);
  yield* fs.makeDirectory(versionsDir, { recursive: true }).pipe(
    Effect.mapError(
      (cause) =>
        new PinnedRuntimeInstallError({
          step: "preparing the pinned runtime directory",
          cause,
        }),
    ),
  );
  const stagingDir = yield* fs
    .makeTempDirectory({
      directory: versionsDir,
      prefix: ".staging-",
    })
    .pipe(
      Effect.mapError(
        (cause) =>
          new PinnedRuntimeInstallError({
            step: "preparing the pinned runtime directory",
            cause,
          }),
      ),
    );
  const stagingPaths: PinnedRuntimePaths = {
    versionDir: stagingDir,
    entryPath: input.path.join(stagingDir, input.path.relative(paths.versionDir, paths.entryPath)),
    sentinelPath: input.path.join(stagingDir, ".install-complete"),
  };

  return yield* Effect.gen(function* () {
    yield* installFromArchive(input, stagingDir);

    input.onProgress?.({ stage: "validate" });
    yield* input.validate(stagingPaths);
    yield* fs
      .writeFileString(stagingPaths.sentinelPath, `${input.version}\n`)
      .pipe(
        Effect.mapError(
          (cause) =>
            new PinnedRuntimeInstallError({ step: "recording the completed install", cause }),
        ),
      );
    const published = yield* fs.rename(stagingDir, paths.versionDir).pipe(
      Effect.as(true),
      Effect.catch((cause) =>
        Effect.all([
          fs.exists(paths.entryPath),
          fs.readFileString(paths.sentinelPath).pipe(Effect.option),
        ]).pipe(
          Effect.mapError(
            (checkCause) =>
              new PinnedRuntimeInstallError({
                step: "checking a concurrently published pinned runtime",
                cause: checkCause,
              }),
          ),
          Effect.flatMap(([publishedEntryExists, publishedSentinel]) =>
            publishedEntryExists &&
            Option.isSome(publishedSentinel) &&
            publishedSentinel.value.trim() === input.version
              ? Effect.succeed(false)
              : Effect.fail(
                  new PinnedRuntimeInstallError({
                    step: "publishing the pinned runtime",
                    cause,
                  }),
                ),
          ),
        ),
      ),
    );
    if (!published) yield* input.validate(paths);
    return paths;
  }).pipe(
    Effect.ensuring(fs.remove(stagingDir, { recursive: true, force: true }).pipe(Effect.ignore)),
  );
});

/** Runs without an install of this process adding or replacing a version meanwhile. */
export const withoutPinnedRuntimeInstalls = pinnedRuntimeInstallLock.withPermit;

export const ensurePinnedRuntimeInstalled = (input: PinnedRuntimeInstallInput) =>
  pinnedRuntimeInstallLock.withPermit(installPinnedRuntime(input));
