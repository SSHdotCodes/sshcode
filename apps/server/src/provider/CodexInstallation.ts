// @effect-diagnostics nodeBuiltinImport:off - Effect has no incremental digest.
import { ProviderDriverKind, type ProviderInstallState } from "@t3tools/contracts";
import { cliArchiveTarCommand, parseChecksums } from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath, resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeCrypto from "node:crypto";
import * as ServerConfig from "../config.ts";
import { selectManagedRelease } from "./managedRelease.ts";
import * as ModelManifest from "./ModelManifest.ts";
import { managedReleaseRetention } from "./ManagedReleaseRetention.ts";
import { resolveProviderCompatibility } from "./providerCompatibility.ts";

const DRIVER = ProviderDriverKind.make("codex");
const STAGING_STALE_AFTER_MS = 24 * 60 * 60_000;
const UPDATE_CHECK_INTERVAL_MS = 60 * 60_000;
const UPDATE_CHECK_TIMEOUT = "20 seconds";
const UPSTREAM_LATEST_URL = "https://registry.npmjs.org/@openai/codex/latest";
const UPSTREAM_RELEASES_URL = "https://github.com/openai/codex/releases/download";
// An upstream release has no recorded size; current packages are about 160 MB.
const UPSTREAM_MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;
const Version = Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u));
const ActiveRelease = Schema.Struct({ version: Version });
const InstalledRelease = Schema.Struct({
  version: Version,
  target: Schema.String,
  sha256: Schema.String,
});
const PackageManifest = Schema.Struct({
  layoutVersion: Schema.Literal(1),
  version: Version,
  target: Schema.String,
  entrypoint: Schema.String,
});
const decodeVersion = Schema.decodeUnknownEffect(Version);
const decodeNpmLatest = Schema.decodeUnknownEffect(Schema.Struct({ version: Version }));
const encodeRecord = Schema.encodeEffect(Schema.fromJsonString(InstalledRelease));
const encodeActive = Schema.encodeEffect(Schema.fromJsonString(ActiveRelease));
export interface CodexReleaseAsset {
  readonly version: string;
  readonly target: string;
  readonly url: string;
  readonly sha256: string;
  readonly archiveBytes: number | null;
}
// Official complete packages retain the code-mode, search, and resource companions.
const RELEASES: Readonly<Record<string, CodexReleaseAsset>> = {
  "darwin-arm64": {
    version: "0.156.1",
    target: "aarch64-apple-darwin",
    url: "https://github.com/openai/codex/releases/download/rust-v0.156.1/codex-package-aarch64-apple-darwin.tar.gz",
    sha256: "fea42f9625091f011e38f059da974d52e57ba31831648bb1c7f0b1a385fde547",
    archiveBytes: 127394863,
  },
  "darwin-x64": {
    version: "0.156.1",
    target: "x86_64-apple-darwin",
    url: "https://github.com/openai/codex/releases/download/rust-v0.156.1/codex-package-x86_64-apple-darwin.tar.gz",
    sha256: "618dbcd55419fa041871f777a14b107ceb3fe2d339ef81e21e6ab5374420dc71",
    archiveBytes: 138670455,
  },
  "linux-arm64": {
    version: "0.156.1",
    target: "aarch64-unknown-linux-musl",
    url: "https://github.com/openai/codex/releases/download/rust-v0.156.1/codex-package-aarch64-unknown-linux-musl.tar.gz",
    sha256: "fdd47ed6aade0360796fd3f6f95a45096f327c15e19e8c7339f9dc5633041786",
    archiveBytes: 136933361,
  },
  "linux-x64": {
    version: "0.156.1",
    target: "x86_64-unknown-linux-musl",
    url: "https://github.com/openai/codex/releases/download/rust-v0.156.1/codex-package-x86_64-unknown-linux-musl.tar.gz",
    sha256: "8b711520beddf385467b8da4d2c93736637c6ba1e46811cf0d8606b7c490b6f6",
    archiveBytes: 145976992,
  },
  "win32-arm64": {
    version: "0.156.1",
    target: "aarch64-pc-windows-msvc",
    url: "https://github.com/openai/codex/releases/download/rust-v0.156.1/codex-package-aarch64-pc-windows-msvc.tar.gz",
    sha256: "85994caecdc7609c49fd585c1cdb5677fa9d0acbf789650cff23a13afc9505db",
    archiveBytes: 142037952,
  },
  "win32-x64": {
    version: "0.156.1",
    target: "x86_64-pc-windows-msvc",
    url: "https://github.com/openai/codex/releases/download/rust-v0.156.1/codex-package-x86_64-pc-windows-msvc.tar.gz",
    sha256: "a2e017db9807e6a2269a26fea0e1d9546469cef4d472a33016bc9f3ad7d3b733",
    archiveBytes: 153839991,
  },
};
export const resolveCodexReleaseAsset = (platform: NodeJS.Platform, arch: string) =>
  RELEASES[`${platform}-${arch}`] ?? null;
export class CodexInstallationError extends Schema.TaggedError<CodexInstallationError>()(
  "CodexInstallationError",
  {
    operation: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return this.detail;
  }
}
const isInstallationError = Schema.is(CodexInstallationError);
const installationError = (operation: string, detail: string, cause?: unknown) =>
  new CodexInstallationError({ operation, detail, ...(cause === undefined ? {} : { cause }) });
const wrapFailure = (operation: string, detail: string) => (cause: unknown) =>
  isInstallationError(cause) ? cause : installationError(operation, detail, cause);
export interface CodexExecutable {
  readonly executablePath: string;
  readonly source: "managed" | "local";
  readonly version: string;
  readonly managedVersionDirectory: string | null;
}
interface CodexInstallationService {
  readonly managedDirectory: string;
  readonly resolve: () => Effect.Effect<CodexExecutable, CodexInstallationError>;
  readonly acquire: () => Effect.Effect<CodexExecutable, CodexInstallationError, Scope.Scope>;
  readonly start: Effect.Effect<ProviderInstallState, CodexInstallationError>;
  readonly cancel: (
    operationId: string,
  ) => Effect.Effect<ProviderInstallState, CodexInstallationError>;
  readonly state: Effect.Effect<ProviderInstallState>;
  readonly changes: Stream.Stream<ProviderInstallState>;
  /**
   * Looks up OpenAI's newest Codex release, at most hourly, and offers it
   * through `state.version` when it is newer than the managed install.
   */
  readonly checkForUpdate: Effect.Effect<void>;
  readonly remove: (
    protectedBinaryPaths?: ReadonlyArray<string>,
  ) => Effect.Effect<void, CodexInstallationError>;
}
export class CodexInstallation extends Context.Service<
  CodexInstallation,
  CodexInstallationService
>()("t3/provider/CodexInstallation") {
  static readonly layer = Layer.effect(
    CodexInstallation,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return yield* makeCodexInstallation({ baseDir: config.baseDir });
    }),
  );
}
export interface CodexInstallationOptions {
  readonly baseDir: string;
  readonly releaseAsset?: CodexReleaseAsset | null;
  readonly validate?: (
    executable: CodexExecutable,
    expectedVersion: string,
  ) => Effect.Effect<void, CodexInstallationError, Scope.Scope>;
}
const isRunning = (state: ProviderInstallState) =>
  ["downloading", "extracting", "verifying"].includes(state.phase);
export const makeCodexInstallation = Effect.fn("makeCodexInstallation")(function* (
  options: CodexInstallationOptions,
) {
  const manifestService = yield* ModelManifest.ModelManifest;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const crypto = yield* Crypto.Crypto;
  const http = yield* HttpClient.HttpClient;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serviceScope = yield* Effect.scope;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const arch = yield* HostProcess.Architecture;
  const asset =
    options.releaseAsset === undefined
      ? resolveCodexReleaseAsset(platform, arch)
      : options.releaseAsset;
  const managedDirectory = path.join(options.baseDir, "tools", "codex");
  const activePath = path.join(managedDirectory, "active.json");
  const executableName = platform === "win32" ? "codex.exe" : "codex";
  const gate = yield* Semaphore.make(1);
  const updateCheckGate = yield* Semaphore.make(1);
  let leases = 0;
  let running: { readonly operationId: string; readonly fiber: Fiber.Fiber<void> } | undefined;
  let upstream: CodexReleaseAsset | null = null;
  let upstreamCheckedAt: number | null = null;

  // A local Codex is used as is, so only a managed install is ever updated.
  const managedVersion = (current: ProviderInstallState) =>
    current.source === "managed" ? current.installedVersion : null;
  // What `start` installs next. Clients compare `version` with
  // `installedVersion` to offer an update.
  const offer = (installedVersion: string | null) => {
    const release = selectManagedRelease(installedVersion, asset, upstream);
    return {
      version: release?.version ?? installedVersion,
      totalBytes: release?.archiveBytes ?? null,
    };
  };

  const state = yield* SubscriptionRef.make<ProviderInstallState>({
    driver: DRIVER,
    operationId: null,
    phase: "idle",
    downloadedBytes: 0,
    ...offer(null),
    installedVersion: null,
    executablePath: null,
    canRemove: false,
    message: null,
  });
  const readRecord = Effect.fn("CodexInstallation.readRecord")(function* <A>(
    file: string,
    schema: Schema.Codec<A>,
  ) {
    const info = yield* fs.stat(file);
    if (info.type !== "File" || Number(info.size) > 8192)
      return yield* installationError(
        "resolve",
        "The installed Codex could not be read. Remove it, then install it again.",
      );
    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(
      yield* fs.readFileString(file),
    );
  });
  const fromDirectory = Effect.fn("CodexInstallation.fromDirectory")(function* (
    directory: string,
    version: string,
    target: string,
  ) {
    const manifest = yield* readRecord(path.join(directory, "codex-package.json"), PackageManifest);
    if (
      manifest.version !== version ||
      manifest.target !== target ||
      manifest.entrypoint !== `bin/${executableName}`
    )
      return yield* installationError(
        "verify",
        "The download is not the Codex version that was asked for, so it was not installed.",
      );
    for (const name of [
      `bin/${executableName}`,
      `bin/codex-code-mode-host${platform === "win32" ? ".exe" : ""}`,
      `codex-path/rg${platform === "win32" ? ".exe" : ""}`,
    ]) {
      const info = yield* fs.stat(path.join(directory, name));
      if (
        info.type !== "File" ||
        Number(info.size) === 0 ||
        (platform !== "win32" && (info.mode & 0o111) === 0)
      )
        return yield* installationError(
          "verify",
          "The installed Codex is not complete. Remove it, then install it again.",
        );
    }
    return {
      executablePath: path.join(directory, "bin", executableName),
      source: "managed",
      version,
      managedVersionDirectory: directory,
    } satisfies CodexExecutable;
  });
  const completedRelease = Effect.fn("CodexInstallation.completedRelease")(function* (
    version: string,
  ) {
    yield* decodeVersion(version);
    const directory = path.join(managedDirectory, version);
    const record = yield* readRecord(
      path.join(directory, ".install-complete.json"),
      InstalledRelease,
    );
    if (record.version !== version)
      return yield* installationError(
        "resolve",
        "The installed Codex is not the version it should be. Remove it, then install it again.",
      );
    return yield* fromDirectory(directory, version, record.target);
  });
  const retentionActive = () =>
    readRecord(activePath, ActiveRelease).pipe(
      Effect.map((active) => active.version),
      Effect.orElseSucceed(() => null),
    );
  const retention = managedReleaseRetention({
    directory: managedDirectory,
    toolsDirectory: path.join(options.baseDir, "tools"),
    versionsDirectory: managedDirectory,
    validName: Schema.is(Version),
    active: Effect.suspend(retentionActive),
    completed: (version) =>
      completedRelease(version).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      ),
  });
  const prune = retention.prune().pipe(
    Effect.asVoid,
    Effect.catch(() => Effect.logWarning("Could not prune unused Codex releases")),
  );
  const compatibility = Effect.fn("CodexInstallation.compatibility")(function* (version: string) {
    const manifest = yield* manifestService.current;
    return (
      resolveProviderCompatibility(manifest.compatibility, DRIVER, version) ??
      resolveProviderCompatibility(
        ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
        DRIVER,
        version,
      )
    );
  });
  const isSupported = (version: string) =>
    compatibility(version).pipe(Effect.map((advisory) => advisory?.status === "supported"));
  // Forgets what the manifest withdrew after it was seen. Managed resolution
  // refuses a withdrawn install, so the pin replaces it rather than a re-check.
  const keptInstall = Effect.fn("CodexInstallation.keptInstall")(function* (
    installedVersion: string | null,
  ) {
    if (upstream && !(yield* isSupported(upstream.version))) upstream = null;
    return installedVersion !== null && (yield* isSupported(installedVersion))
      ? installedVersion
      : null;
  });
  // npm names the latest stable release; its GitHub release lists the package
  // checksums, so an upstream update stays SHA-256 verified.
  const lookupUpstream = Effect.gen(function* () {
    if (!asset) return null;
    const latest = yield* http
      .execute(HttpClientRequest.get(UPSTREAM_LATEST_URL))
      .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
    const { version } = yield* latest.json.pipe(Effect.flatMap(decodeNpmLatest));
    // Managed resolution refuses anything else, so offering it would break sessions.
    if (!(yield* isSupported(version))) return null;
    const releaseUrl = `${UPSTREAM_RELEASES_URL}/rust-v${version}`;
    const checksums = yield* http
      .execute(HttpClientRequest.get(`${releaseUrl}/codex-package_SHA256SUMS`))
      .pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) => response.text),
      );
    const fileName = `codex-package-${asset.target}.tar.gz`;
    const sha256 = parseChecksums(checksums).get(fileName);
    if (!sha256) return null;
    return {
      version,
      target: asset.target,
      url: `${releaseUrl}/${fileName}`,
      sha256,
      archiveBytes: null,
    } satisfies CodexReleaseAsset;
  });
  // A check already in flight covers concurrent subscribers, including when it fails.
  const checkForUpdate = updateCheckGate
    .withPermitsIfAvailable(1)(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        if (upstreamCheckedAt === null || now - upstreamCheckedAt >= UPDATE_CHECK_INTERVAL_MS) {
          // A failed lookup counts too, and keeps whatever release was offered before.
          upstreamCheckedAt = now;
          upstream = yield* lookupUpstream.pipe(
            Effect.timeout(UPDATE_CHECK_TIMEOUT),
            Effect.orElseSucceed(() => upstream),
          );
        }
        // A running install already published the release it is installing.
        yield* SubscriptionRef.updateEffect(state, (current) =>
          isRunning(current)
            ? Effect.succeed(current)
            : keptInstall(managedVersion(current)).pipe(
                Effect.map((kept) => ({ ...current, ...offer(kept) })),
              ),
        );
      }),
    )
    .pipe(Effect.ignore);
  const resolveManaged = Effect.fn("CodexInstallation.resolveManaged")(
    function* () {
      const active = yield* readRecord(activePath, ActiveRelease);
      const executable = yield* completedRelease(active.version);
      const advisory = yield* compatibility(executable.version);
      if (advisory?.status !== "supported")
        return yield* installationError("resolve", advisory?.message ?? "Update Codex to go on.");
      return executable;
    },
    Effect.mapError(
      wrapFailure(
        "resolve",
        "Codex is not installed in SSHCode. Install it in Settings › Providers.",
      ),
    ),
  );
  const acquire = Effect.fn("CodexInstallation.acquire")(
    function* () {
      const acquired = yield* Effect.acquireRelease(
        gate.withPermit(
          retention.withLock(
            Effect.gen(function* () {
              const executable = yield* resolve();
              const release = yield* retention.lease(executable.managedVersionDirectory);
              leases += 1;
              return { executable, release };
            }),
          ),
        ),
        ({ release }) =>
          Effect.gen(function* () {
            yield* release();
            leases -= 1;
            yield* retention.withLock(prune).pipe(Effect.ignore);
          }),
      );
      return acquired.executable;
    },
    Effect.mapError(wrapFailure("acquire", "The installed Codex could not be opened. Try again.")),
  );
  const runCommand = Effect.fn("CodexInstallation.runCommand")(function* (
    command: string,
    args: ReadonlyArray<string>,
  ) {
    const resolved = yield* resolveSpawnCommand(command, args).pipe(
      Effect.provideService(HostProcess.Platform, platform),
    );
    const child = yield* spawner.spawn(
      ChildProcess.make(resolved.command, resolved.args, {
        shell: resolved.shell,
        // The server starts only once a local Codex has answered or was ended.
        forceKillAfter: "1 second",
      }),
    );
    const [output, , exitCode] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.runDrain),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    if (exitCode !== 0)
      return yield* installationError(
        "verify",
        "The downloaded Codex could not be unpacked or started. Try again.",
      );
    return output;
  }, Effect.scoped);
  const localCache = new Map<
    string,
    { fingerprint: string; executable: CodexExecutable | null; retryAt?: number }
  >();
  const resolveLocal = Effect.fn("CodexInstallation.resolveLocal")(
    function* () {
      const executablePath = yield* resolveCommandPath("codex", { env: environment }).pipe(
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      if (executablePath === null) return null;
      // Keep launcher symlinks intact: version-manager shims dispatch by their invoked name.
      const realExecutablePath = yield* fs.realPath(executablePath);
      // A PATH entry pointing into T3's download remains a managed installation.
      const realManaged = yield* fs.realPath(managedDirectory).pipe(Effect.option);
      if (
        realExecutablePath.startsWith(
          `${Option.getOrElse(realManaged, () => managedDirectory)}${path.sep}`,
        )
      )
        return null;
      const info = yield* fs.stat(executablePath);
      const fingerprint = `${realExecutablePath}:${info.size}:${Option.getOrUndefined(info.mtime)?.getTime()}:${Option.getOrUndefined(info.ino)}`;
      const now = yield* Clock.currentTimeMillis;
      let probed = localCache.get(executablePath);
      if (probed?.fingerprint !== fingerprint || (probed.retryAt ?? Infinity) <= now) {
        probed = yield* Effect.gen(function* () {
          const output = yield* runCommand(executablePath, ["--version"]);
          const version = /^codex-cli (\d+\.\d+\.\d+)$/u.exec(output.trim())?.[1];
          if (!version) return { fingerprint, executable: null };
          yield* runCommand(executablePath, ["app-server", "--help"]);
          return {
            fingerprint,
            executable: {
              executablePath,
              source: "local",
              version,
              managedVersionDirectory: null,
            } satisfies CodexExecutable,
          };
        }).pipe(
          Effect.timeout("5 seconds"),
          // No answer may only mean a busy computer, so it is asked again.
          Effect.orElseSucceed(() => ({ fingerprint, executable: null, retryAt: now + 60_000 })),
        );
        localCache.set(executablePath, probed);
      }
      const { executable } = probed;
      if (!executable) return null;
      // Cache executable probes, but reclassify against the current manifest on every resolve.
      const advisory = yield* compatibility(executable.version);
      return advisory?.status === "supported" ? executable : null;
    },
    Effect.orElseSucceed(() => null),
  );
  const resolve = Effect.fn("CodexInstallation.resolve")(function* () {
    const local = yield* resolveLocal();
    return local ?? (yield* resolveManaged());
  });
  const reuseLocal = Effect.fn("CodexInstallation.reuseLocal")(function* () {
    const local = yield* resolveLocal();
    if (!local) return false;
    yield* SubscriptionRef.update(
      state,
      (current) =>
        ({
          ...current,
          phase: "succeeded",
          source: "local",
          operationId: null,
          installedVersion: local.version,
          executablePath: local.executablePath,
          downloadedBytes: 0,
          totalBytes: null,
          message: null,
        }) satisfies ProviderInstallState,
    );
    return true;
  });
  const validate =
    options.validate ??
    Effect.fn("CodexInstallation.validate")(
      function* (executable: CodexExecutable, version: string) {
        const output = yield* runCommand(executable.executablePath, ["--version"]);
        if (output.trim() !== `codex-cli ${version}`)
          return yield* installationError(
            "verify",
            "The download is not the Codex version that was asked for, so it was not installed.",
          );
      },
      Effect.mapError(
        wrapFailure("verify", "The downloaded Codex does not start on this computer."),
      ),
    );
  const install = Effect.fn("CodexInstallation.install")(
    function* (release: CodexReleaseAsset) {
      const ensureEligible = Effect.fn("CodexInstallation.ensureEligible")(function* () {
        if (release.version !== asset?.version && !(yield* isSupported(release.version))) {
          return yield* installationError(
            "verify",
            "This Codex release was withdrawn. Check for updates and try again.",
          );
        }
      });
      yield* decodeVersion(release.version);
      yield* fs.makeDirectory(managedDirectory, { recursive: true });
      yield* SubscriptionRef.update(state, (current) => ({ ...current, canRemove: true }));
      const destination = path.join(managedDirectory, release.version);
      const activate = Effect.fn("CodexInstallation.activate")(
        function* (publish: Effect.Effect<void, PlatformError>) {
          const temporary = yield* fs.makeTempDirectoryScoped({
            directory: managedDirectory,
            prefix: ".active-",
          });
          const pointer = path.join(temporary, "active.json");
          yield* fs.writeFileString(pointer, yield* encodeActive({ version: release.version }), {
            mode: 0o600,
            flag: "wx",
          });
          yield* retention.withLock(
            Effect.gen(function* () {
              yield* publish;
              const executable = yield* completedRelease(release.version);
              const previous = yield* retentionActive();
              yield* retention.rememberRollback(previous, release.version);
              yield* ensureEligible();
              yield* fs.rename(pointer, activePath);
              yield* prune;
              yield* SubscriptionRef.update(
                state,
                (current) =>
                  ({
                    ...current,
                    ...offer(release.version),
                    phase: "succeeded",
                    source: "managed",
                    installedVersion: release.version,
                    executablePath: executable.executablePath,
                    message: null,
                  }) satisfies ProviderInstallState,
              );
            }),
          );
        },
        Effect.scoped,
        Effect.uninterruptible,
      );
      // A version folder cut off while it was removed or damaged since: nothing starts from it, so
      // it only stood in the way of installing that version again.
      const complete = yield* completedRelease(release.version).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          error._tag === "PlatformError" && error.reason._tag !== "NotFound"
            ? Effect.fail(error)
            : Effect.succeed(false),
        ),
      );
      if (!complete) {
        yield* retention.withLock(
          Effect.gen(function* () {
            if (yield* retention.hasLeases) return;
            yield* fs.remove(destination, { recursive: true, force: true });
          }),
        );
      }
      if (yield* fs.exists(destination)) {
        yield* Effect.acquireRelease(retention.withLock(retention.lease(destination)), (release) =>
          release(),
        );
        const existing = yield* completedRelease(release.version);
        const record = yield* readRecord(
          path.join(destination, ".install-complete.json"),
          InstalledRelease,
        );
        if (record.sha256 !== release.sha256 || record.target !== release.target)
          return yield* installationError(
            "verify",
            "The installed Codex differs from the official one. Remove it, then install it again.",
          );
        yield* ensureEligible();
        yield* validate(existing, release.version).pipe(
          Effect.scoped,
          Effect.timeout("90 seconds"),
        );
        yield* activate(Effect.void);
        return;
      }
      const staging = yield* fs.makeTempDirectoryScoped({
        directory: managedDirectory,
        prefix: ".install-",
      });
      const archivePath = path.join(staging, "download.tar.gz");
      const runtime = path.join(staging, "runtime");
      yield* fs.makeDirectory(runtime);
      const hash = NodeCrypto.createHash("sha256");
      const maxArchiveBytes = release.archiveBytes ?? UPSTREAM_MAX_ARCHIVE_BYTES;
      let downloadedBytes = 0;
      let lastProgressAt = yield* Clock.currentTimeMillis;
      yield* http.execute(HttpClientRequest.get(release.url)).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.flatMap((response) =>
          response.stream.pipe(
            Stream.tap((chunk) =>
              Effect.gen(function* () {
                downloadedBytes += chunk.byteLength;
                if (downloadedBytes > maxArchiveBytes)
                  return yield* installationError(
                    "download",
                    "The Codex download is not the expected file, so nothing was installed.",
                  );
                hash.update(chunk);
                const now = yield* Clock.currentTimeMillis;
                if (now - lastProgressAt >= 250 || downloadedBytes === release.archiveBytes) {
                  lastProgressAt = now;
                  yield* SubscriptionRef.update(state, (current) => ({
                    ...current,
                    downloadedBytes,
                  }));
                }
              }),
            ),
            Stream.run(fs.sink(archivePath, { flag: "wx", mode: 0o600 })),
          ),
        ),
        Effect.timeout("45 minutes"),
        Effect.mapError((cause) =>
          HttpClientError.isHttpClientError(cause) || Cause.isTimeoutError(cause)
            ? installationError(
                "download",
                "Could not download Codex from GitHub. Check the network connection and any proxy settings, then try again.",
                cause,
              )
            : cause,
        ),
      );
      if (
        (release.archiveBytes !== null && downloadedBytes !== release.archiveBytes) ||
        hash.digest("hex") !== release.sha256
      )
        return yield* installationError(
          "download",
          "The Codex download is damaged or not the expected file (SHA-256), so nothing was installed. Try again.",
        );
      yield* SubscriptionRef.update(
        state,
        (current) =>
          ({
            ...current,
            phase: "extracting",
            message: "Extracting Codex.",
          }) satisfies ProviderInstallState,
      );
      // Bare `tar` on Windows can resolve to Git's MSYS tar, which reads `C:\...` as a remote host.
      const tarCommand = cliArchiveTarCommand(platform, environment);
      const entries = (yield* runCommand(tarCommand, ["-tzf", archivePath])).trim().split(/\r?\n/u);
      const types = (yield* runCommand(tarCommand, ["-tvzf", archivePath])).trim().split(/\r?\n/u);
      if (
        entries.length > 10000 ||
        entries.length !== types.length ||
        types.some((line) => !["-", "d"].includes(line[0] ?? "")) ||
        entries.some((entry) => {
          const parts = entry.replace(/\/$/u, "").split("/");
          return (
            !entry ||
            entry.includes("\\") ||
            entry.startsWith("/") ||
            parts.some((part) => part === ".." || part === "." || part === "" || part.includes(":"))
          );
        })
      )
        return yield* installationError(
          "extract",
          "The Codex download holds files that do not belong there, so nothing was installed.",
        );
      // The archive is the expected one and was just listed, so what fails now is writing it out.
      yield* runCommand(tarCommand, ["-xzf", archivePath, "-C", runtime]).pipe(
        Effect.mapError((cause) =>
          installationError(
            "extract",
            "The Codex download could not be unpacked. Check that the disk is not full, then try again.",
            cause,
          ),
        ),
      );
      yield* SubscriptionRef.update(
        state,
        (current) =>
          ({
            ...current,
            phase: "verifying",
            message: "Checking Codex.",
          }) satisfies ProviderInstallState,
      );
      const executable = yield* fromDirectory(runtime, release.version, release.target);
      yield* ensureEligible();
      yield* validate(executable, release.version).pipe(
        Effect.scoped,
        Effect.timeout("90 seconds"),
      );
      yield* fs.writeFileString(
        path.join(runtime, ".install-complete.json"),
        yield* encodeRecord({
          version: release.version,
          target: release.target,
          sha256: release.sha256,
        }),
        { flag: "wx", mode: 0o600 },
      );
      // On Windows, Defender and kernel process rundown can briefly hold the
      // verified codex.exe handle open right after `--version` exits.
      const renameRuntime = fs.rename(runtime, destination);
      yield* activate(
        platform === "win32"
          ? renameRuntime.pipe(Effect.retry({ times: 10, schedule: Schedule.spaced("100 millis") }))
          : renameRuntime,
      );
    },
    Effect.scoped,
    Effect.mapError(
      wrapFailure(
        "install",
        "Codex could not be installed. Check that the disk is not full and SSHCode may write to its folder, then try again.",
      ),
    ),
  );
  // Nothing newer is known, so "reinstall" re-checks the active runtime rather
  // than replacing it with an older pinned release.
  const reverify = Effect.fn("CodexInstallation.reverify")(
    function* () {
      const executable = yield* Effect.acquireRelease(
        retention.withLock(
          Effect.gen(function* () {
            const active = yield* readRecord(activePath, ActiveRelease);
            const executable = yield* completedRelease(active.version);
            const release = yield* retention.lease(executable.managedVersionDirectory);
            return { executable, release };
          }),
        ),
        ({ release }) => release(),
      ).pipe(Effect.map(({ executable }) => executable));
      yield* validate(executable, executable.version).pipe(
        Effect.scoped,
        Effect.timeout("90 seconds"),
      );
      const kept = yield* keptInstall(executable.version);
      if (kept === null) {
        yield* SubscriptionRef.update(state, (current) => ({ ...current, ...offer(kept) }));
        return yield* installationError(
          "verify",
          "This Codex release was withdrawn. Check for updates and try again.",
        );
      }
      yield* SubscriptionRef.update(
        state,
        (current) =>
          ({
            ...current,
            ...offer(kept),
            phase: "succeeded",
            source: "managed",
            installedVersion: executable.version,
            executablePath: executable.executablePath,
            message: null,
          }) satisfies ProviderInstallState,
      );
    },
    Effect.scoped,
    Effect.mapError(
      wrapFailure(
        "verify",
        "The installed Codex does not start. Remove it, then install it again.",
      ),
    ),
  );
  const start = gate
    .withPermit(
      Effect.gen(function* () {
        const current = yield* SubscriptionRef.get(state);
        if (isRunning(current)) return current;
        if (yield* reuseLocal()) return yield* SubscriptionRef.get(state);
        const installedVersion = yield* keptInstall(managedVersion(current));
        const release = selectManagedRelease(installedVersion, asset, upstream);
        if (!release && installedVersion === null) {
          return yield* installationError(
            "start",
            `OpenAI has no Codex for this kind of computer (${platform}-${arch}). Use another computer, or set the path of your own program in Settings › Providers.`,
          );
        }
        const operationId = yield* crypto.randomUUIDv4();
        const next: ProviderInstallState = {
          ...current,
          operationId,
          phase: release ? "downloading" : "verifying",
          downloadedBytes: 0,
          ...offer(installedVersion),
          installedVersion: current.installedVersion,
          canRemove: current.canRemove,
          message: release ? "Downloading Codex." : "Checking Codex.",
        };
        yield* SubscriptionRef.set(state, next);
        const work = (release ? install(release) : reverify()).pipe(
          Effect.onExit((exit) =>
            Exit.isFailure(exit)
              ? SubscriptionRef.update(state, (value) => {
                  if (value.operationId !== operationId || value.phase === "succeeded")
                    return value;
                  const error = Cause.findErrorOption(exit.cause);
                  const cancelled = Cause.hasInterruptsOnly(exit.cause);
                  return {
                    ...value,
                    phase: cancelled ? "cancelled" : "failed",
                    message: cancelled
                      ? "The installation was stopped. The version from before is still used."
                      : Option.isSome(error)
                        ? error.value.detail
                        : "The installation of Codex did not finish. Check that the disk is not full, then try again.",
                  } satisfies ProviderInstallState;
                })
              : Effect.void,
          ),
          Effect.ignoreCause,
          Effect.ensuring(
            Effect.sync(() => {
              if (running?.operationId === operationId) running = undefined;
            }),
          ),
        );
        const fiber = yield* Effect.forkIn(Effect.interruptible(work), serviceScope);
        running = { operationId, fiber };
        return next;
      }).pipe(Effect.uninterruptible),
    )
    .pipe(Effect.mapError(wrapFailure("start", "Could not start the Codex installation.")));

  const cancel = Effect.fn("CodexInstallation.cancel")(function* (operationId: string) {
    return yield* gate.withPermit(
      Effect.gen(function* () {
        const current = yield* SubscriptionRef.get(state);
        if (current.operationId !== operationId) {
          return yield* installationError(
            "cancel",
            "This installation has already ended. Reload the page to see how it went.",
          );
        }
        if (running?.operationId === operationId && isRunning(current)) {
          yield* Fiber.interrupt(running.fiber);
        }
        return yield* SubscriptionRef.get(state);
      }),
    );
  });

  const remove = Effect.fn("CodexInstallation.remove")(
    function* (protectedBinaryPaths: ReadonlyArray<string> = []) {
      yield* gate.withPermit(
        retention.withLock(
          Effect.gen(function* () {
            if (
              isRunning(yield* SubscriptionRef.get(state)) ||
              leases > 0 ||
              (yield* retention.hasLeases)
            ) {
              return yield* installationError(
                "remove",
                "Codex is still in use. Stop its chats and sign-ins, then remove it.",
              );
            }
            const realManaged = yield* fs.realPath(managedDirectory).pipe(Effect.option);
            if (Option.isSome(realManaged)) {
              for (const binary of protectedBinaryPaths) {
                const resolved = yield* fs.realPath(binary).pipe(Effect.option);
                const candidate = Option.getOrElse(resolved, () => path.resolve(binary));
                if (candidate.startsWith(`${realManaged.value}${path.sep}`))
                  return yield* installationError(
                    "remove",
                    "Another account uses a path inside this installation. Clear that path, then remove it.",
                  );
              }
            }
            yield* fs.remove(managedDirectory, { recursive: true, force: true });
            yield* SubscriptionRef.update(
              state,
              (current) =>
                ({
                  ...current,
                  ...offer(null),
                  operationId: null,
                  phase: "idle",
                  downloadedBytes: 0,
                  installedVersion: null,
                  executablePath: null,
                  source: null,
                  canRemove: false,
                  message: null,
                }) satisfies ProviderInstallState,
            );
            yield* reuseLocal();
          }).pipe(Effect.uninterruptible),
        ),
      );
    },
    Effect.mapError(
      wrapFailure(
        "remove",
        "Codex could not be removed. Stop the programs that use it, then try again.",
      ),
    ),
  );

  yield* retention
    .withLock(
      Effect.gen(function* () {
        yield* prune;
        // Clear staging directories left behind by an interrupted install so they
        // neither leak disk nor make an otherwise empty runtime look removable. Two
        // servers can share a home, and writes below a staging directory do not
        // refresh its mtime, so only directories far older than any real install
        // (download is capped at 45 minutes) are treated as abandoned.
        if (yield* fs.exists(managedDirectory)) {
          const entries = yield* fs
            .readDirectory(managedDirectory)
            .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
          const now = yield* Clock.currentTimeMillis;
          for (const entry of entries) {
            if (!entry.startsWith(".install-") && !entry.startsWith(".active-")) continue;
            const target = path.join(managedDirectory, entry);
            const info = yield* fs.stat(target).pipe(Effect.option);
            if (Option.isNone(info)) continue;
            const modifiedAt = Option.match(info.value.mtime, {
              onNone: () => now,
              onSome: (date) => date.getTime(),
            });
            if (now - modifiedAt < STAGING_STALE_AFTER_MS) continue;
            yield* fs.remove(target, { recursive: true, force: true }).pipe(Effect.ignore);
          }
        }
      }),
    )
    // Tidying needs the lock, and with it room on the disk. What is installed does not.
    .pipe(Effect.catch((cause) => Effect.logWarning("Could not tidy up Codex releases", cause)));
  yield* Effect.gen(function* () {
    // The empty root itself stays: deleting it could race another server
    // creating a staging directory inside. An unreadable root stays removable.
    const canRemove = (yield* fs.exists(managedDirectory).pipe(Effect.orElseSucceed(() => false)))
      ? yield* fs.readDirectory(managedDirectory).pipe(
          Effect.map((remaining) => remaining.length > 0),
          Effect.orElseSucceed(() => true),
        )
      : false;
    yield* SubscriptionRef.update(state, (current) => ({ ...current, canRemove }));
    if (yield* reuseLocal()) return;
    if (!(yield* fs.exists(activePath))) return;
    const active = yield* readRecord(activePath, ActiveRelease);
    const installed = yield* completedRelease(active.version);
    const kept = yield* keptInstall(installed.version);
    yield* SubscriptionRef.update(
      state,
      (current) =>
        ({
          ...current,
          ...offer(kept),
          installedVersion: installed.version,
          executablePath: installed.executablePath,
          source: "managed",
        }) satisfies ProviderInstallState,
    );
  }).pipe(
    Effect.catch(() =>
      SubscriptionRef.update(
        state,
        (current) =>
          ({
            ...current,
            phase: "failed",
            message: "The installed Codex is not complete. Remove it, then install it again.",
          }) satisfies ProviderInstallState,
      ),
    ),
  );

  return CodexInstallation.of({
    managedDirectory,
    resolve,
    acquire,
    start,
    cancel,
    state: SubscriptionRef.get(state),
    changes: SubscriptionRef.changes(state),
    checkForUpdate,
    remove,
  });
});
