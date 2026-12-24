// @effect-diagnostics nodeBuiltinImport:off - Effect has no incremental digest or free-space query.
import * as EffectNodeStream from "@effect/platform-node/NodeStream";
import { ProviderDriverKind, type ProviderInstallState } from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import { resolveNodeExecutable, nodeRuntimeUnavailableMessage } from "@t3tools/shared/nodeRuntime";
import * as Cache from "effect/Cache";
import type {
  ProviderMaintenanceCapabilities,
  ProviderSourceCheck,
} from "@t3tools/provider-core/server/maintenance";
import * as Clock from "effect/Clock";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as EffectAcpErrors from "effect-acp/errors";

import { verifyMacNativeIdentity } from "./MacHarnessIdentity.ts";
import { selectManagedRelease } from "./managedRelease.ts";
import * as ServerConfig from "../config.ts";
import { openZipArchive } from "../zipArchive.ts";
import { managedReleaseRetention } from "./ManagedReleaseRetention.ts";
import { makeAntigravityAcpRuntime } from "./acp/AntigravityAcpSupport.ts";
import {
  antigravityLinuxCpuList,
  buildAntigravityAcpSpawnInput,
  prepareAntigravityProfile,
  type AntigravityLinuxCpuAffinity,
} from "./antigravityAuthSupport.ts";
import {
  resolveAntigravityReleaseAsset,
  checkAntigravityRelease,
  type AntigravityReleaseAsset,
} from "./antigravityRelease.ts";

const DRIVER = ProviderDriverKind.make("antigravity");
const DOWNLOAD_TIMEOUT = "45 minutes";
// The update runner's deadline outlasts the download's own budget, then unpacking and checks.
const UPDATE_TIMEOUT_MS = Duration.toMillis(DOWNLOAD_TIMEOUT) + 10 * 60_000;
const VALIDATION_TIMEOUT = "90 seconds";
const FREE_SPACE_MARGIN = 256 * 1024 * 1024;
const RECORD_MAX_BYTES = 8 * 1024;
const RELEASE_RECORD = ".install-complete.json";
const LARGE_PAGE_KERNEL_MESSAGE =
  "Google's linux-arm64 Antigravity runtime needs a kernel with 4 KiB memory pages, and this kernel uses larger pages (as on Asahi Linux or Raspberry Pi 5). Use a remote environment or a custom Antigravity executable.";

const ReleaseId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));
const ActiveRelease = Schema.Struct({ releaseId: ReleaseId });
const InstalledRelease = Schema.Struct({
  releaseId: ReleaseId,
  version: Schema.String,
  executable: Schema.Struct({ name: Schema.String, bytes: Schema.Number }),
  harness: Schema.NullOr(Schema.Struct({ name: Schema.String, bytes: Schema.Number })),
});
type InstalledRelease = typeof InstalledRelease.Type;
const encodeActiveRelease = Schema.encodeEffect(Schema.fromJsonString(ActiveRelease));
const encodeInstalledRelease = Schema.encodeEffect(Schema.fromJsonString(InstalledRelease));

export class AntigravityInstallationError extends Schema.TaggedError<AntigravityInstallationError>()(
  "AntigravityInstallationError",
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
const isInstallationError = Schema.is(AntigravityInstallationError);
const isAcpProcessExitedError = Schema.is(EffectAcpErrors.AcpProcessExitedError);

export interface AntigravityExecutable {
  readonly executablePath: string;
  /** Null for the `agy` CLI, which embeds the harness and runs as `agy acp`. */
  readonly harnessPath: string | null;
  readonly source: "override" | "managed" | "path";
  readonly version: string | null;
  readonly managedVersionDirectory: string | null;
  readonly linuxCpuAffinity?: AntigravityLinuxCpuAffinity;
}

interface AntigravityInstallationService {
  readonly managedDirectory: string;
  readonly resolve: (
    binaryPath?: string,
    environment?: NodeJS.ProcessEnv,
  ) => Effect.Effect<AntigravityExecutable, AntigravityInstallationError>;
  /** Hold the lease until the spawned process has exited. */
  readonly acquire: (
    binaryPath?: string,
    environment?: NodeJS.ProcessEnv,
  ) => Effect.Effect<AntigravityExecutable, AntigravityInstallationError, Scope.Scope>;
  readonly maintenance: (
    binaryPath?: string,
    environment?: NodeJS.ProcessEnv,
    options?: { readonly fresh?: boolean },
  ) => Effect.Effect<ProviderMaintenanceCapabilities>;
  readonly start: Effect.Effect<ProviderInstallState, AntigravityInstallationError>;
  readonly cancel: (
    operationId: string,
  ) => Effect.Effect<ProviderInstallState, AntigravityInstallationError>;
  readonly state: Effect.Effect<ProviderInstallState>;
  readonly changes: Stream.Stream<ProviderInstallState>;
  readonly remove: (
    protectedBinaryPaths?: ReadonlyArray<string>,
  ) => Effect.Effect<void, AntigravityInstallationError>;
}

export class AntigravityInstallation extends Context.Service<
  AntigravityInstallation,
  AntigravityInstallationService
>()("t3/provider/AntigravityInstallation") {
  static readonly layer = Layer.effect(
    AntigravityInstallation,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return yield* makeAntigravityInstallation({ baseDir: config.baseDir });
    }),
  );
}

export interface AntigravityInstallationOptions {
  readonly baseDir: string;
  readonly releaseAsset?: AntigravityReleaseAsset | null;
  /** Mac code signature and Team ID continuity; `verifyMacNativeIdentity` outside tests. */
  readonly verifyMacIdentity?: (
    installedPath: string,
    candidatePath: string,
    signal: AbortSignal,
  ) => Promise<"team" | "adhoc">;
  readonly validate?: (
    executable: AntigravityExecutable,
    expectedVersion: string,
  ) => Effect.Effect<void, AntigravityInstallationError, Scope.Scope>;
}

const installationError = (operation: string, detail: string, cause?: unknown) =>
  new AntigravityInstallationError({
    operation,
    detail,
    ...(cause === undefined ? {} : { cause }),
  });

const wrapFailure = (operation: string, detail: string) => (cause: unknown) =>
  isInstallationError(cause) ? cause : installationError(operation, detail, cause);

function executableNames(platform: NodeJS.Platform) {
  return platform === "win32"
    ? { executable: "agy_acp_server.exe", harness: "localharness_external.exe" }
    : { executable: "agy_acp_server.par", harness: "localharness_external" };
}

/** Antigravity CLI 1.5.0+ serves ACP itself (`agy acp`), so it has no `localharness_external` sibling. */
function isAntigravityCli(...candidates: ReadonlyArray<string>) {
  return candidates.some((candidate) =>
    /^(?:agy|antigravity)(?:\.(?:exe|cmd|bat))?$/iu.test(candidate.split(/[\\/]/u).at(-1) ?? ""),
  );
}

function isRunning(state: ProviderInstallState) {
  return (
    state.phase === "downloading" || state.phase === "extracting" || state.phase === "verifying"
  );
}

export const makeAntigravityInstallation = Effect.fn("AntigravityInstallation.make")(function* (
  options: AntigravityInstallationOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const crypto = yield* Crypto.Crypto;
  const http = yield* HttpClient.HttpClient;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serviceScope = yield* Effect.scope;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const environment = yield* HostProcess.Environment;
  const linuxCpuAffinity = yield* Effect.gen(function* () {
    if (platform !== "linux") return undefined;
    const status = yield* fs
      .readFileString("/proc/self/status")
      .pipe(Effect.orElseSucceed(() => undefined));
    const list = antigravityLinuxCpuList(status);
    if (!list) return undefined;
    const taskset = yield* resolveCommandPath("taskset", { env: environment });
    return taskset ? { taskset, list } : undefined;
  });
  const withCpuAffinity = (executable: AntigravityExecutable): AntigravityExecutable =>
    linuxCpuAffinity && executable.harnessPath !== null
      ? { ...executable, linuxCpuAffinity }
      : executable;
  const releaseAsset =
    options.releaseAsset === undefined
      ? resolveAntigravityReleaseAsset(platform, arch)
      : options.releaseAsset;
  const names = executableNames(platform);
  const managedDirectory = path.join(
    options.baseDir,
    "tools",
    "antigravity-acp",
    `${platform}-${arch}`,
  );
  const versionsDirectory = path.join(managedDirectory, "versions");
  const activePath = path.join(managedDirectory, "active.json");
  const gate = yield* Semaphore.make(1);
  const leases = new Map<string, number>();
  let running: { readonly operationId: string; readonly fiber: Fiber.Fiber<void> } | undefined;
  const state = yield* SubscriptionRef.make<ProviderInstallState>({
    driver: DRIVER,
    operationId: null,
    phase: "idle",
    downloadedBytes: 0,
    totalBytes: releaseAsset?.archiveBytes ?? null,
    version: releaseAsset?.version ?? null,
    installedVersion: null,
    canRemove: false,
    message: null,
  });

  const readRecord = Effect.fn("AntigravityInstallation.readRecord")(function* <A>(
    filePath: string,
    schema: Schema.Codec<A>,
  ) {
    const info = yield* fs.stat(filePath);
    if (info.type !== "File" || Number(info.size) > RECORD_MAX_BYTES) {
      return yield* installationError(
        "resolve",
        "The managed runtime record is invalid. Reinstall Antigravity.",
      );
    }
    const contents = yield* fs.readFileString(filePath);
    return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(contents);
  });

  const executableFile = Effect.fn("AntigravityInstallation.executableFile")(function* (
    filePath: string,
    bytes?: number,
  ) {
    const info = yield* fs.stat(filePath).pipe(Effect.option);
    return (
      Option.isSome(info) &&
      info.value.type === "File" &&
      (bytes === undefined || Number(info.value.size) === bytes) &&
      (platform === "win32" || (info.value.mode & 0o111) !== 0)
    );
  });

  const completedRelease = Effect.fn("AntigravityInstallation.completedRelease")(function* (
    releaseId: string,
  ) {
    const directory = path.join(versionsDirectory, releaseId);
    const record = yield* readRecord(path.join(directory, RELEASE_RECORD), InstalledRelease);
    if (
      record.releaseId !== releaseId ||
      record.executable.name !== (record.harness === null ? "agy" : names.executable) ||
      !Number.isSafeInteger(record.executable.bytes) ||
      record.executable.bytes <= 0 ||
      !record.version.trim() ||
      !(yield* executableFile(
        path.join(directory, record.executable.name),
        record.executable.bytes,
      )) ||
      (record.harness !== null &&
        (record.harness.name !== names.harness ||
          !Number.isSafeInteger(record.harness.bytes) ||
          record.harness.bytes <= 0 ||
          !(yield* executableFile(path.join(directory, names.harness), record.harness.bytes))))
    ) {
      return yield* installationError(
        "resolve",
        "The managed Antigravity runtime is incomplete. Reinstall it.",
      );
    }
    return {
      executablePath: path.join(directory, record.executable.name),
      harnessPath: record.harness === null ? null : path.join(directory, names.harness),
      source: "managed",
      version: record.version,
      managedVersionDirectory: directory,
    } satisfies AntigravityExecutable;
  });

  const retentionActive = () =>
    readRecord(activePath, ActiveRelease).pipe(
      Effect.map((active) => active.releaseId),
      Effect.orElseSucceed(() => null),
    );
  const retention = managedReleaseRetention({
    directory: managedDirectory,
    toolsDirectory: path.join(options.baseDir, "tools"),
    versionsDirectory,
    validName: Schema.is(ReleaseId),
    active: Effect.suspend(retentionActive),
    completed: (releaseId) =>
      completedRelease(releaseId).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      ),
  });
  const prune = retention.prune().pipe(
    Effect.asVoid,
    Effect.catch(() => Effect.logWarning("Could not prune unused Antigravity releases")),
  );

  const fromExternal = Effect.fn("AntigravityInstallation.fromExternal")(function* (
    candidate: string,
    source: "override" | "path",
  ) {
    if (!(yield* executableFile(candidate))) return null;
    const executablePath = yield* fs.realPath(candidate);
    // Keep launcher symlinks intact: version-manager shims dispatch by their invoked name.
    if (isAntigravityCli(candidate, executablePath)) {
      return {
        executablePath: candidate,
        harnessPath: null,
        source,
        version: null,
        managedVersionDirectory: null,
      } satisfies AntigravityExecutable;
    }
    const directory = path.dirname(executablePath);
    const harnessPath = path.join(directory, names.harness);
    if (!(yield* executableFile(harnessPath))) return null;
    const realVersions = yield* fs.realPath(versionsDirectory).pipe(Effect.option);
    if (
      Option.isSome(realVersions) &&
      path.dirname(directory) === realVersions.value &&
      /^[a-f0-9]{64}$/u.test(path.basename(directory))
    ) {
      const installed = yield* completedRelease(path.basename(directory));
      return { ...installed, executablePath, harnessPath, source } satisfies AntigravityExecutable;
    }
    return {
      executablePath,
      harnessPath,
      source,
      version: null,
      managedVersionDirectory: null,
    } satisfies AntigravityExecutable;
  });

  const commandPath = (command: string, env: NodeJS.ProcessEnv) =>
    resolveCommandPath(command, { env }).pipe(
      Effect.map((resolved) => (resolved === null ? null : path.resolve(resolved))),
      Effect.provideService(HostProcess.Platform, platform),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

  // Resolve per PATH entry so an executable without its harness falls through to later entries.
  const commandCandidates = Effect.fn("AntigravityInstallation.commandCandidates")(function* (
    command: string,
    processEnvironment = environment,
  ) {
    if (command.includes("/") || command.includes("\\")) {
      const resolved = yield* commandPath(command, processEnvironment);
      return resolved === null ? [] : [resolved];
    }
    // Copy only what the PATH search reads: copying process.env scans the environment per key.
    const searchEnvironment: NodeJS.ProcessEnv = {};
    let pathValue: string | undefined;
    if (platform === "win32") {
      const keys = Object.keys(processEnvironment);
      const pathKey = keys.findLast((key) => key.toUpperCase() === "PATH");
      pathValue = pathKey === undefined ? undefined : processEnvironment[pathKey];
      for (const key of keys) {
        if (key.toUpperCase() === "PATHEXT") searchEnvironment[key] = processEnvironment[key];
      }
    } else {
      pathValue = processEnvironment.PATH;
    }
    const candidates: string[] = [];
    for (const directory of (pathValue ?? "").split(platform === "win32" ? ";" : ":")) {
      const entry = directory.trim().replace(/^"|"$/gu, "");
      if (entry.length === 0) continue;
      const resolved = yield* commandPath(command, { ...searchEnvironment, PATH: entry });
      if (resolved !== null) candidates.push(resolved);
    }
    return candidates;
  });

  const resolve: AntigravityInstallationService["resolve"] = Effect.fn(
    "AntigravityInstallation.resolve",
  )(
    function* (binaryPath?: string, processEnvironment?: NodeJS.ProcessEnv) {
      const override = expandHomePath(binaryPath?.trim() ?? "", yield* HostProcess.HomeDirectory);
      if (override) {
        for (const candidate of yield* commandCandidates(override, processEnvironment)) {
          const selected = yield* fromExternal(candidate, "override");
          if (selected) return selected;
        }
        return yield* installationError(
          "resolve",
          "The custom Antigravity executable is missing or not executable, or it needs a localharness_external sibling. The agy CLI does not.",
        );
      }
      if (yield* fs.exists(activePath)) {
        const active = yield* readRecord(activePath, ActiveRelease);
        return yield* completedRelease(active.releaseId);
      }
      for (const candidate of yield* commandCandidates(names.executable, processEnvironment)) {
        const selected = yield* fromExternal(candidate, "path");
        if (selected) return selected;
      }
      return yield* installationError(
        "resolve",
        releaseAsset
          ? "Antigravity ACP runtime is not installed. Install it in this environment's provider settings or set a custom ACP executable path. The Antigravity app, IDE, and CLI are separate installations."
          : `Google does not publish an Antigravity runtime for ${platform}-${arch}. Use a supported environment or a custom executable.`,
      );
    },
    Effect.map(withCpuAffinity),
    Effect.mapError(
      wrapFailure(
        "resolve",
        "Could not read the Antigravity installation. Reinstall it or set a custom executable path.",
      ),
    ),
  );

  const acquire = (binaryPath?: string, processEnvironment?: NodeJS.ProcessEnv) =>
    Effect.acquireRelease(
      gate.withPermit(
        retention.withLock(
          Effect.gen(function* () {
            const executable = yield* resolve(binaryPath, processEnvironment);
            const directory = executable.managedVersionDirectory;
            const release = yield* retention.lease(directory);
            if (directory) leases.set(directory, (leases.get(directory) ?? 0) + 1);
            return { executable, release };
          }),
        ),
      ),
      ({ executable, release }) =>
        gate.withPermit(
          Effect.gen(function* () {
            yield* release();
            const directory = executable.managedVersionDirectory;
            if (!directory) return;
            const remaining = (leases.get(directory) ?? 1) - 1;
            if (remaining > 0) leases.set(directory, remaining);
            else leases.delete(directory);
            yield* retention.withLock(prune).pipe(Effect.ignore);
          }),
        ),
    ).pipe(
      Effect.map(({ executable }) => executable),
      Effect.mapError(wrapFailure("acquire", "Could not lease the Antigravity runtime.")),
    );

  const validate =
    options.validate ??
    Effect.fn("AntigravityInstallation.validate")(
      function* (executable: AntigravityExecutable, expectedVersion: string) {
        const validationScope = yield* Effect.scope;
        const profileDirectory = yield* Effect.acquireRelease(
          fs.makeTempDirectory({ prefix: "t3-antigravity-validate-" }),
          (directory) =>
            fs.remove(directory, { recursive: true, force: true }).pipe(
              // Windows may retain DLL handles briefly after taskkill returns.
              Effect.retry({
                times: platform === "win32" ? 10 : 0,
                schedule: Schedule.spaced("100 millis"),
                while: (error) =>
                  error.reason._tag === "PermissionDenied" ||
                  error.reason._tag === "Busy" ||
                  error.reason._tag === "Unknown",
              }),
              Effect.orDie,
            ),
        );
        const profile = yield* prepareAntigravityProfile({
          profileDirectory,
          platform,
          baseEnv: environment,
          // The profile is scoped, so it cleans up the unpack; a shallow
          // root keeps it under Windows' path limit.
          tempDirectory: profileDirectory,
        });
        const runtime = yield* makeAntigravityAcpRuntime({
          runtimeVersion: expectedVersion,
          spawn: buildAntigravityAcpSpawnInput({
            installation: withCpuAffinity(executable),
            profile,
            cwd: profileDirectory,
            baseEnv: environment,
          }),
          cwd: profileDirectory,
          childProcessSpawner:
            platform === "win32"
              ? ChildProcessSpawner.make(
                  Effect.fnUntraced(function* (command) {
                    const child = yield* spawner.spawn(command);
                    // Stop PyInstaller's tree before ACP closes its pipes. Once
                    // the launcher exits, taskkill cannot reach its children,
                    // which keep the executable and unpacked DLLs locked.
                    yield* Scope.addFinalizer(
                      validationScope,
                      child.kill({ forceKillAfter: "1 second" }).pipe(Effect.orDie),
                    );
                    return child;
                  }),
                )
              : spawner,
        });
        const initialized = yield* runtime.initialize();
        if (
          initialized.agentInfo?.name !==
            (executable.harnessPath === null ? "Antigravity ACP Server" : "antigravity-acp") ||
          initialized.agentInfo.version !== expectedVersion ||
          // Antigravity 1.1.1 can report 2 with the legacy ACP response shape.
          // The ACP client chooses the session wire format from that shape.
          (initialized.protocolVersion !== 1 && initialized.protocolVersion !== 2) ||
          initialized.agentCapabilities?.loadSession !== true ||
          !initialized.agentCapabilities.sessionCapabilities?.resume ||
          !initialized.agentCapabilities.auth?.logout ||
          !initialized.authMethods?.some((method) => method.id === "oauth-personal")
        ) {
          return yield* installationError(
            "verify",
            "The downloaded runtime did not identify as the expected Google Antigravity release.",
          );
        }
      },
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(Crypto.Crypto, crypto),
      Effect.mapError((cause) => {
        if (isInstallationError(cause)) return cause;
        const stderr = isAcpProcessExitedError(cause) ? (cause.stderr ?? "") : "";
        const detail = /\b(?:AF_INET6|enforce_kernel_ipv6_support)\b/.test(stderr)
          ? "Antigravity requires IPv6 socket support. Enable IPv6 in this environment. On WSL, remove ipv6.disable=1 from .wslconfig and run wsl --shutdown."
          : /page-size\.cc|Compile-time page size does not match/.test(stderr)
            ? LARGE_PAGE_KERNEL_MESSAGE
            : "The downloaded Antigravity runtime could not start in this environment.";
        return installationError("verify", detail, cause);
      }),
    );

  const verifyMacIdentity = options.verifyMacIdentity ?? verifyMacNativeIdentity;
  /**
   * Before a Mac candidate ever runs, each native file keeps the active release's signer
   * and Team ID (`verifyMacNativeIdentity`). A first install has nothing to compare.
   */
  const macContinuity = Effect.fn("AntigravityInstallation.macContinuity")(function* (
    candidate: { readonly executablePath: string; readonly harnessPath: string | null },
    releaseId: string,
  ) {
    if (platform !== "darwin") return [] as ReadonlyArray<ProviderSourceCheck>;
    const active = yield* readRecord(activePath, ActiveRelease).pipe(Effect.option);
    if (Option.isNone(active) || active.value.releaseId === releaseId)
      return [] as ReadonlyArray<ProviderSourceCheck>;
    const installed = yield* completedRelease(active.value.releaseId);
    const pairs: Array<readonly [string, string]> = [
      [installed.executablePath, candidate.executablePath],
    ];
    if (installed.harnessPath && candidate.harnessPath)
      pairs.push([installed.harnessPath, candidate.harnessPath]);
    const kinds: Array<"team" | "adhoc"> = [];
    for (const [before, after] of pairs)
      kinds.push(
        yield* Effect.tryPromise({
          try: (signal) => verifyMacIdentity(before, after, signal),
          catch: (cause) =>
            installationError(
              "verify",
              "The Antigravity update changed its Mac code signature or Team ID. The current runtime is unchanged.",
              cause,
            ),
        }),
      );
    return [kinds.includes("adhoc") ? "adhoc" : "team"] as ReadonlyArray<ProviderSourceCheck>;
  });

  const install = Effect.fn("AntigravityInstallation.install")(
    function* (asset: AntigravityReleaseAsset) {
      yield* resolveNodeExecutable("Antigravity", environment).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.provideService(HostProcess.Platform, platform),
        Effect.mapError((cause) =>
          installationError("verify", nodeRuntimeUnavailableMessage("Antigravity"), cause),
        ),
      );
      if (asset.harness && platform === "linux" && arch === "arm64") {
        const pageSize = yield* spawner
          .string(ChildProcess.make("getconf", ["PAGESIZE"], { stdin: "ignore", stderr: "ignore" }))
          .pipe(
            Effect.map((output) => Number(output.trim())),
            Effect.timeout("5 seconds"),
            Effect.orElseSucceed(() => Number.NaN),
          );
        if (pageSize > 4096) {
          return yield* installationError("download", LARGE_PAGE_KERNEL_MESSAGE);
        }
      }
      const report = (phase: ProviderInstallState["phase"], message: string | null) =>
        SubscriptionRef.update(state, (current) => ({ ...current, phase, message }));
      yield* fs.makeDirectory(versionsDirectory, { recursive: true });
      yield* SubscriptionRef.update(state, (current) => ({
        ...current,
        canRemove: true,
        version: asset.version,
        totalBytes: asset.archiveBytes,
      }));
      const destination = path.join(versionsDirectory, asset.sha256);
      const activate = Effect.fn("AntigravityInstallation.activate")(
        function* (publish: Effect.Effect<void, AntigravityInstallationError>) {
          const pointerDirectory = yield* fs.makeTempDirectoryScoped({
            directory: managedDirectory,
            prefix: "active.json.",
          });
          const pointerPath = path.join(pointerDirectory, "contents.tmp");
          yield* fs.writeFileString(
            pointerPath,
            yield* encodeActiveRelease({ releaseId: asset.sha256 }),
            { flag: "wx", mode: 0o600 },
          );
          yield* retention.withLock(
            Effect.gen(function* () {
              yield* publish;
              const previous = yield* retentionActive();
              yield* retention.rememberRollback(previous, asset.sha256);
              yield* fs.rename(pointerPath, activePath);
              yield* prune;
              // The pointer commits the install. Later temp cleanup cannot undo it.
              yield* SubscriptionRef.update(
                state,
                (current) =>
                  ({
                    ...current,
                    phase: "succeeded",
                    installedVersion: asset.version,
                    message: null,
                  }) satisfies ProviderInstallState,
              );
            }),
          );
        },
        Effect.scoped,
        Effect.mapError(
          wrapFailure(
            "activate",
            "Could not activate Antigravity. The previous runtime is unchanged. Check for locked files and try again.",
          ),
        ),
        Effect.uninterruptible,
      );

      const sha256File = (file: string) =>
        Effect.gen(function* () {
          const hash = NodeCrypto.createHash("sha256");
          yield* fs.stream(file).pipe(
            Stream.runForEach((chunk) =>
              Effect.sync(() => {
                hash.update(chunk);
              }),
            ),
          );
          return hash.digest("hex");
        });
      /**
       * Activates a release folder an earlier run left behind. Its record holds no vendor
       * digest, so a unified CLI must first match `verified`, a fresh vendor-checked copy.
       * Then it passes the Mac signer check before it runs.
       */
      const reuse = Effect.fn("AntigravityInstallation.reuse")(function* (verified: string | null) {
        yield* Effect.acquireRelease(retention.withLock(retention.lease(destination)), (release) =>
          release(),
        );
        const existing = yield* completedRelease(asset.sha256);
        if (existing.version !== asset.version) {
          return yield* installationError(
            "verify",
            "The existing managed release has the wrong version. Remove it before reinstalling.",
          );
        }
        yield* report("verifying", "Checking the installed runtime.");
        if (
          verified !== null &&
          (yield* sha256File(existing.executablePath)) !== (yield* sha256File(verified))
        )
          return yield* installationError(
            "verify",
            "The previously staged executable does not match the verified download.",
          );
        const identity = yield* macContinuity(existing, asset.sha256);
        yield* validate(existing, asset.version).pipe(
          Effect.scoped,
          Effect.timeout(VALIDATION_TIMEOUT),
        );
        yield* activate(Effect.void);
        return identity;
      });
      // A pinned two-file release has no vendor file digest. It is published only after the
      // pinned archive SHA-256, and Intel Macs re-sign it, so it cannot be compared to the zip.
      if (!asset.vendorSha512 && (yield* fs.exists(destination))) return yield* reuse(null);

      const available = yield* Effect.tryPromise(() =>
        NodeFSP.statfs(versionsDirectory, { bigint: true }),
      ).pipe(Effect.option);
      const required =
        (asset.archiveBytes ?? 1024 ** 3) +
        (asset.executable.bytes ?? 2 * 1024 ** 3) +
        (asset.harness === null ? 0 : (asset.harness.bytes ?? 2 * 1024 ** 3)) +
        FREE_SPACE_MARGIN;
      if (
        Option.isSome(available) &&
        available.value.bavail * available.value.bsize < BigInt(required)
      ) {
        return yield* installationError(
          "download",
          `Antigravity needs at least ${Math.ceil(required / 1024 / 1024)} MiB of free space to install.`,
        );
      }
      const staging = yield* fs.makeTempDirectoryScoped({
        directory: versionsDirectory,
        prefix: ".install-",
      });
      const archivePath = path.join(
        staging,
        asset.harness === null ? "download.tar.gz" : "download.zip",
      );
      const pairDirectory = path.join(staging, "runtime");
      yield* fs.makeDirectory(pairDirectory);
      const hash = NodeCrypto.createHash("sha256");
      const vendorHash = asset.vendorSha512 ? NodeCrypto.createHash("sha512") : null;
      let downloadedBytes = 0;
      let lastProgressAt = yield* Clock.currentTimeMillis;
      yield* Effect.gen(function* () {
        const response = yield* http
          .execute(HttpClientRequest.get(asset.url))
          .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
        // dl.google.com gzips the zip when the client accepts it, so
        // `content-length` is the encoded size. The decoded stream is still
        // checked against the pinned byte count and hash below.
        const contentLength = response.headers["content-length"];
        const contentEncoding = response.headers["content-encoding"]?.trim().toLowerCase();
        const identityBody = contentEncoding === undefined || contentEncoding === "identity";
        if (
          identityBody &&
          asset.archiveBytes !== null &&
          contentLength !== undefined &&
          Number(contentLength) !== asset.archiveBytes
        ) {
          return yield* installationError(
            "download",
            "The Antigravity download size did not match the pinned release.",
          );
        }
        yield* response.stream.pipe(
          Stream.tap((chunk) =>
            Effect.gen(function* () {
              downloadedBytes += chunk.byteLength;
              if (downloadedBytes > (asset.archiveBytes ?? 1024 ** 3)) {
                return yield* installationError(
                  "download",
                  "The Antigravity download exceeded the pinned release size.",
                );
              }
              hash.update(chunk);
              vendorHash?.update(chunk);
              const now = yield* Clock.currentTimeMillis;
              if (now - lastProgressAt >= 250 || downloadedBytes === asset.archiveBytes) {
                lastProgressAt = now;
                yield* SubscriptionRef.update(state, (current) => ({
                  ...current,
                  downloadedBytes,
                }));
              }
            }),
          ),
          Stream.run(fs.sink(archivePath, { flag: "wx", mode: 0o600 })),
        );
      }).pipe(
        Effect.timeout(DOWNLOAD_TIMEOUT),
        Effect.mapError((cause) =>
          HttpClientError.isHttpClientError(cause) || Cause.isTimeoutError(cause)
            ? installationError(
                "download",
                "Could not download Antigravity from Google. Check the network connection and any proxy settings, then try again.",
                cause,
              )
            : cause,
        ),
      );
      if (
        (asset.archiveBytes !== null && downloadedBytes !== asset.archiveBytes) ||
        hash.digest("hex") !== asset.sha256
      ) {
        return yield* installationError(
          "download",
          "The Antigravity download failed its size or SHA-256 check. Nothing was installed.",
        );
      }
      if (vendorHash && vendorHash.digest("hex") !== asset.vendorSha512) {
        return yield* installationError(
          "download",
          "The Antigravity download does not match Google's published SHA-512. Nothing was installed.",
        );
      }

      yield* report("extracting", "Extracting the verified runtime.");
      const harness = asset.harness;
      if (harness === null) {
        // Only stream the pinned member's bytes, never materialize any name
        // from the tarball. The child sees neither credentials nor TAR_OPTIONS.
        yield* Effect.gen(function* () {
          const child = yield* spawner.spawn(
            ChildProcess.make("/usr/bin/tar", ["-xOzf", archivePath, "antigravity"], {
              stdin: "ignore",
              stderr: "ignore",
              env: { PATH: "/usr/bin:/bin" },
              extendEnv: false,
            }),
          );
          let size = 0;
          yield* child.stdout.pipe(
            Stream.tap((chunk) => {
              size += chunk.byteLength;
              return size > 1024 ** 3
                ? installationError("extract", "Antigravity CLI is too large.")
                : Effect.void;
            }),
            Stream.run(
              fs.sink(path.join(pairDirectory, asset.executable.name), { flag: "wx", mode: 0o700 }),
            ),
          );
          if (size === 0 || (yield* child.exitCode) !== 0)
            return yield* installationError(
              "extract",
              "Cannot extract the verified Antigravity CLI.",
            );
        }).pipe(Effect.timeout("2 minutes"), Effect.scoped);
      } else
        yield* Effect.gen(function* () {
          const archive = yield* openZipArchive(archivePath, (detail, cause) =>
            installationError("extract", detail, cause),
          );
          if (archive.entryCount !== 2) {
            return yield* installationError(
              "extract",
              "The archive must contain exactly the Antigravity executable and its harness.",
            );
          }
          const seen = new Set<string>();
          for (;;) {
            const entry = yield* archive.next;
            if (!entry) break;
            const expected = [asset.executable, harness].find(
              (file) => file.name === entry.fileName,
            );
            const unixType = (entry.externalFileAttributes >>> 16) & 0o170000;
            if (
              !expected ||
              seen.has(entry.fileName) ||
              entry.fileName.includes("/") ||
              entry.fileName.includes("\\") ||
              (unixType !== 0 && unixType !== 0o100000) ||
              (entry.externalFileAttributes & 0x10) !== 0 ||
              (entry.generalPurposeBitFlag & 1) !== 0 ||
              ![0, 8].includes(entry.compressionMethod) ||
              (expected.bytes !== null && entry.uncompressedSize !== expected.bytes) ||
              entry.uncompressedSize <= 0 ||
              entry.uncompressedSize > 2 * 1024 ** 3
            ) {
              return yield* installationError(
                "extract",
                "The archive contains an unexpected, unsafe, or incorrectly sized member.",
              );
            }
            seen.add(entry.fileName);
            yield* Effect.gen(function* () {
              const readable = yield* archive.streamEntry(entry);
              let extractedBytes = 0;
              yield* EffectNodeStream.fromReadable<Uint8Array, AntigravityInstallationError>({
                evaluate: () => readable,
                onError: wrapFailure("extract", "Could not extract the Antigravity runtime."),
              }).pipe(
                Stream.tap((chunk) =>
                  Effect.gen(function* () {
                    extractedBytes += chunk.byteLength;
                    if (extractedBytes > entry.uncompressedSize) {
                      return yield* installationError(
                        "extract",
                        "An archive member exceeded its pinned size.",
                      );
                    }
                  }),
                ),
                Stream.run(
                  fs.sink(path.join(pairDirectory, entry.fileName), { flag: "wx", mode: 0o700 }),
                ),
              );
              if (extractedBytes !== entry.uncompressedSize) {
                return yield* installationError("extract", "An archive member was truncated.");
              }
            }).pipe(Effect.scoped);
          }
          if (!seen.has(asset.executable.name) || !seen.has(harness.name)) {
            return yield* installationError(
              "extract",
              "The archive is missing the Antigravity executable or its harness.",
            );
          }
        }).pipe(Effect.scoped);
      yield* fs.remove(archivePath);
      const executablePath = path.join(pairDirectory, asset.executable.name);
      const harnessPath = harness === null ? null : path.join(pairDirectory, harness.name);
      if (platform !== "win32") {
        yield* fs.chmod(executablePath, 0o755);
        if (harnessPath) yield* fs.chmod(harnessPath, 0o755);
      }
      // On every platform, only the earlier copy runs, once it matches these vendor-checked bytes.
      if (asset.vendorSha512 && (yield* fs.exists(destination)))
        return ["digest", ...(yield* reuse(executablePath))] as ReadonlyArray<ProviderSourceCheck>;
      // Checked before the Intel re-sign below and before anything runs the candidate.
      const identity = yield* macContinuity({ executablePath, harnessPath }, asset.sha256);
      if (harnessPath && platform === "darwin" && arch === "x64") {
        // Google signs the Intel build with the hardened runtime but no JIT entitlement, so
        // libffi's writable+executable trampolines spin forever. Re-sign ad hoc after the hash check.
        const exitCode = yield* spawner
          .spawn(
            ChildProcess.make(
              "/usr/bin/codesign",
              ["--force", "--sign", "-", executablePath, harnessPath],
              { stdout: "ignore", stderr: "ignore" },
            ),
          )
          .pipe(
            Effect.flatMap((child) => child.exitCode),
            Effect.scoped,
          );
        if (exitCode !== 0) {
          return yield* installationError(
            "extract",
            "Could not prepare the Antigravity runtime for this Mac. Check that codesign is available.",
          );
        }
      }
      yield* report("verifying", "Checking the downloaded runtime.");
      yield* validate(
        {
          executablePath,
          harnessPath,
          source: "managed",
          version: asset.version,
          managedVersionDirectory: pairDirectory,
        },
        asset.version,
      ).pipe(Effect.scoped, Effect.timeout(VALIDATION_TIMEOUT));
      const record: InstalledRelease = {
        releaseId: asset.sha256,
        version: asset.version,
        executable: {
          name: asset.executable.name,
          bytes: Number((yield* fs.stat(path.join(pairDirectory, asset.executable.name))).size),
        },
        harness:
          harness === null
            ? null
            : {
                name: harness.name,
                bytes: Number((yield* fs.stat(path.join(pairDirectory, harness.name))).size),
              },
      };
      yield* fs.writeFileString(
        path.join(pairDirectory, RELEASE_RECORD),
        yield* encodeInstalledRelease(record),
        { flag: "wx", mode: 0o600 },
      );
      yield* activate(
        fs.rename(pairDirectory, destination).pipe(
          Effect.catch((cause) =>
            completedRelease(asset.sha256).pipe(
              Effect.flatMap((existing) =>
                existing.version === asset.version
                  ? Effect.gen(function* () {
                      if (
                        asset.vendorSha512 &&
                        (yield* sha256File(existing.executablePath)) !==
                          (yield* sha256File(executablePath))
                      )
                        return yield* installationError(
                          "verify",
                          "The previously staged executable does not match the verified download.",
                        );
                      yield* macContinuity(existing, asset.sha256);
                      yield* validate(existing, asset.version).pipe(
                        Effect.scoped,
                        Effect.timeout(VALIDATION_TIMEOUT),
                      );
                    })
                  : Effect.fail(
                      installationError(
                        "activate",
                        "Another installation published a different Antigravity release.",
                      ),
                    ),
              ),
              Effect.mapError(() =>
                installationError(
                  "activate",
                  "Could not publish the Antigravity runtime. The previous release is unchanged. Try again.",
                  cause,
                ),
              ),
            ),
          ),
        ),
      );
      return ["digest", ...identity] as ReadonlyArray<ProviderSourceCheck>;
    },
    Effect.scoped,
    Effect.mapError(
      wrapFailure(
        "install",
        "Could not install Antigravity. Check free disk space and directory access, then try again.",
      ),
    ),
  );

  const reverify = Effect.gen(function* () {
    const executable = yield* Effect.acquireRelease(
      retention.withLock(
        Effect.gen(function* () {
          const active = yield* readRecord(activePath, ActiveRelease);
          const executable = yield* completedRelease(active.releaseId);
          const release = yield* retention.lease(executable.managedVersionDirectory);
          return { executable, release };
        }),
      ),
      ({ release }) => release(),
    ).pipe(Effect.map(({ executable }) => executable));
    yield* validate(executable, executable.version).pipe(
      Effect.scoped,
      Effect.timeout(VALIDATION_TIMEOUT),
    );
    yield* SubscriptionRef.update(
      state,
      (current) =>
        ({
          ...current,
          phase: "succeeded",
          source: "managed",
          version: executable.version,
          installedVersion: executable.version,
          executablePath: executable.executablePath,
          message: null,
        }) satisfies ProviderInstallState,
    );
  }).pipe(
    Effect.scoped,
    Effect.mapError(
      wrapFailure(
        "verify",
        "The installed Antigravity runtime could not start. Remove it and reinstall.",
      ),
    ),
  );

  const start = gate
    .withPermit(
      Effect.gen(function* () {
        const current = yield* SubscriptionRef.get(state);
        if (isRunning(current)) return current;
        if (!releaseAsset) {
          return yield* installationError(
            "start",
            `Google does not publish an Antigravity runtime for ${platform}-${arch}. Use a supported remote environment or a custom executable.`,
          );
        }
        const installedVersion = current.installedVersion;
        const release = selectManagedRelease(installedVersion, releaseAsset, null);
        const operationId = yield* crypto.randomUUIDv4();
        const next: ProviderInstallState = {
          ...current,
          operationId,
          phase: release ? "downloading" : "verifying",
          downloadedBytes: 0,
          totalBytes: release?.archiveBytes ?? null,
          version: release?.version ?? installedVersion,
          installedVersion: current.installedVersion,
          canRemove: current.canRemove,
          message: release
            ? "Downloading Google's official Antigravity runtime."
            : "Checking Antigravity.",
        };
        yield* SubscriptionRef.set(state, next);
        const work = (release ? Effect.asVoid(install(release)) : reverify).pipe(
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
                      ? "Installation cancelled. The previous runtime is unchanged."
                      : Option.isSome(error)
                        ? error.value.detail
                        : "Could not finish the Antigravity installation. Check disk space and directory access.",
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
    .pipe(Effect.mapError(wrapFailure("start", "Could not start the Antigravity installation.")));

  const latestReleaseCache = yield* Cache.make({
    capacity: 1,
    timeToLive: "1 hour",
    lookup: () =>
      checkAntigravityRelease(platform, arch).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
      ),
  });
  const maintenance: AntigravityInstallationService["maintenance"] = (
    binaryPath,
    processEnvironment,
    options,
  ) =>
    Effect.gen(function* () {
      // What this rollout's installer verified, once its update has run.
      let checks: ReadonlyArray<ProviderSourceCheck> = [];
      const manual: ProviderMaintenanceCapabilities = {
        provider: DRIVER,
        packageName: null,
        update: null,
        latestVersion: null,
      };
      const installed = yield* resolve(binaryPath, processEnvironment).pipe(Effect.option);
      if (Option.isNone(installed)) return manual;
      if (options?.fresh) yield* Cache.invalidate(latestReleaseCache, undefined);
      const latest = yield* Cache.get(latestReleaseCache, undefined);
      if (!latest) return manual;
      if (installed.value.source !== "managed" || binaryPath?.trim())
        return "refusal" in latest
          ? manual
          : {
              ...manual,
              latestVersion: latest.version,
              manualUpdateCommand: "https://antigravity.google/docs/ide/extensions",
            };
      return {
        ...manual,
        latestVersion: latest.version,
        installedVersion: installed.value.version,
        update: {
          ...(platform !== "win32"
            ? {
                allowDuringUse: true,
                installation: {
                  key: "antigravity",
                  entry: activePath,
                  root: path.join(managedDirectory, ".checked"),
                  sourceChecks: () => checks,
                  check: async (_path: string, version: string, signal: AbortSignal) => {
                    await Effect.runPromise(gate.withPermit(reverify), { signal });
                    const selected = await Effect.runPromise(SubscriptionRef.get(state), {
                      signal,
                    });
                    if (selected.installedVersion !== version)
                      throw new Error("Selected Antigravity release changed.");
                  },
                },
              }
            : {}),
          command: "Update Antigravity from Google's official registry",
          executable: "Antigravity",
          args: [],
          lockKey: `antigravity:${managedDirectory}`,
          timeoutMs: UPDATE_TIMEOUT_MS,
          run: gate.withPermit(
            Effect.gen(function* () {
              if (isRunning(yield* SubscriptionRef.get(state)))
                return yield* installationError(
                  "update",
                  "An Antigravity installation is already running.",
                );
              // install validates ACP initialize before atomically replacing active.json.
              // Existing sessions retain their leases and previous version directories.
              const current = yield* resolve(binaryPath, processEnvironment);
              if (
                current.source !== "managed" ||
                !selectManagedRelease(current.version, latest, null)
              )
                return;
              // Disagreeing Google sources fail here, before any download, so the rollout
              // records a source refusal and keeps the active release.
              if ("refusal" in latest) return yield* installationError("verify", latest.refusal);
              // A refused update keeps the active release and must not look like it is still running.
              checks = yield* install(latest).pipe(
                Effect.tapError((error) =>
                  SubscriptionRef.update(state, (current): ProviderInstallState =>
                    isRunning(current)
                      ? { ...current, phase: "failed", message: error.detail }
                      : current,
                  ),
                ),
              );
            }),
          ),
        },
      };
    }).pipe(
      Effect.orElseSucceed(() => ({
        provider: DRIVER,
        packageName: null,
        update: null,
        latestVersion: null,
      })),
    );

  const cancel = Effect.fn("AntigravityInstallation.cancel")(function* (operationId: string) {
    return yield* gate.withPermit(
      Effect.gen(function* () {
        const current = yield* SubscriptionRef.get(state);
        if (current.operationId !== operationId) {
          return yield* installationError(
            "cancel",
            "This installation is no longer current. Refresh its status before cancelling.",
          );
        }
        if (running?.operationId === operationId && isRunning(current)) {
          yield* Fiber.interrupt(running.fiber);
        }
        return yield* SubscriptionRef.get(state);
      }),
    );
  });

  const remove = Effect.fn("AntigravityInstallation.remove")(
    function* (protectedBinaryPaths: ReadonlyArray<string> = []) {
      yield* gate.withPermit(
        retention.withLock(
          Effect.gen(function* () {
            if (
              isRunning(yield* SubscriptionRef.get(state)) ||
              leases.size > 0 ||
              (yield* retention.hasLeases)
            ) {
              return yield* installationError(
                "remove",
                "Stop Antigravity sessions and sign-in flows before removing its managed runtime.",
              );
            }
            const realManaged = yield* fs.realPath(managedDirectory).pipe(Effect.option);
            if (Option.isSome(realManaged)) {
              for (const binaryPath of protectedBinaryPaths) {
                if (!binaryPath.trim()) continue;
                const selected = yield* resolve(binaryPath).pipe(Effect.option);
                if (Option.isSome(selected) && selected.value.managedVersionDirectory) {
                  return yield* installationError(
                    "remove",
                    "A provider instance has a custom path inside this managed runtime. Clear that path before removing it.",
                  );
                }
                const resolved = yield* fs.realPath(binaryPath).pipe(Effect.option);
                const candidate = Option.getOrElse(resolved, () => path.resolve(binaryPath));
                if (candidate.startsWith(`${realManaged.value}${path.sep}`)) {
                  return yield* installationError(
                    "remove",
                    "A provider instance has a custom path inside this managed runtime. Clear that path before removing it.",
                  );
                }
              }
            }
            yield* fs.remove(managedDirectory, { recursive: true, force: true });
            yield* SubscriptionRef.update(
              state,
              (current) =>
                ({
                  ...current,
                  operationId: null,
                  phase: "idle",
                  downloadedBytes: 0,
                  installedVersion: null,
                  canRemove: false,
                  message: null,
                }) satisfies ProviderInstallState,
            );
          }).pipe(Effect.uninterruptible),
        ),
      );
    },
    Effect.mapError(
      wrapFailure(
        "remove",
        "Could not remove the managed Antigravity runtime. Check for open processes and try again.",
      ),
    ),
  );

  yield* retention
    .withLock(
      Effect.gen(function* () {
        yield* prune;
        const canRemove = yield* fs.exists(managedDirectory);
        yield* SubscriptionRef.update(state, (current) => ({ ...current, canRemove }));
        if (!(yield* fs.exists(activePath))) return;
        const active = yield* readRecord(activePath, ActiveRelease);
        const installed = yield* completedRelease(active.releaseId);
        yield* SubscriptionRef.update(state, (current) => ({
          ...current,
          version:
            selectManagedRelease(installed.version, releaseAsset, null)?.version ??
            installed.version,
          installedVersion: installed.version,
        }));
      }),
    )
    .pipe(
      Effect.catch(() =>
        SubscriptionRef.update(
          state,
          (current) =>
            ({
              ...current,
              phase: "failed",
              message: "The managed Antigravity runtime is incomplete. Remove it and reinstall.",
            }) satisfies ProviderInstallState,
        ),
      ),
    );

  return AntigravityInstallation.of({
    managedDirectory,
    maintenance,
    resolve,
    acquire,
    start,
    cancel,
    state: SubscriptionRef.get(state),
    changes: SubscriptionRef.changes(state),
    remove,
  });
});
