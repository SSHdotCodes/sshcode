import {
  ACP_REGISTRY_MAX_AGENTS,
  ProviderDriverKind,
  AcpRegistryOperationError,
  AcpRegistryOperationErrorReason,
  TrimmedNonEmptyString,
  type AcpRegistryManagedBinaryUninstallInput,
  type AcpRegistryManagedBinaryUninstallResult,
  type AcpRegistryPrepareInput,
  type AcpRegistryPrepareResult,
  type AcpRegistrySearchInput,
  type AcpRegistrySearchResult,
  type AcpRegistryDistribution as AcpRegistryDistributionKind,
} from "@t3tools/contracts";
import type { AcpRegistryDistributionPreference } from "../settings.ts";
import type { AcpRegistrySettings } from "../settings.ts";
import { cliArchiveTarCommand } from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  pruneManagedToolVersions,
  scanManagedToolProcesses,
  type ManagedToolPruneResult,
} from "@t3tools/shared/managedToolRetention";
import {
  mergePathEntries,
  resolveSpawnCommand,
  SpawnExecutableResolution,
} from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Equal from "effect/Equal";
import {
  isVibePackageSpec,
  namesVibeLaunch,
  scriptStartsVibe,
  VIBE_AGENT_ID,
  vibeSessionLaunch,
} from "./vibeSession.ts";
export { vibeSessionLaunch } from "./vibeSession.ts";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as AcpRegistryRuntimeCoordinator from "./AcpRegistryRuntimeCoordinator.ts";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { sha256 } from "@noble/hashes/sha2";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import { withAnthropicClaudeOutputLimit } from "@t3tools/provider-core/server/instanceEnvironment";
import { npmNativeAddonScript } from "@t3tools/provider-core/server/HarnessNativeAddon";
import {
  npmRuntimes,
  onlyDropsArguments,
  pairedNpmAgent,
  verifiedNpmStage,
} from "./verifiedNpmStage.ts";
import type {
  ProviderMaintenanceCapabilities,
  ProviderSourceCheck,
} from "@t3tools/provider-core/server/maintenance";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";

const ACP_REGISTRY_URL = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";

const MAX_REGISTRY_BYTES = 1024 * 1024;
const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;
const MAX_COMMAND_OUTPUT_BYTES = 1024 * 1024;
// Install errors become the provider status message; npm and uv print the actionable error last.
const MAX_COMMAND_ERROR_TAIL_CHARS = 1_000;
// Archive listings can exceed the output of package-manager commands.
const MAX_ARCHIVE_LISTING_BYTES = 64 * 1024 * 1024;
const MAX_PACKAGE_MANIFEST_BYTES = 1024 * 1024;
// Older clients omit the limit and validate responses against a 20-agent cap.
const DEFAULT_SEARCH_LIMIT = 20;
const REGISTRY_REQUEST_TIMEOUT = "30 seconds";
// Searches reuse an index fetched this recently; prepare always fetches the latest.
const REGISTRY_SEARCH_MAX_AGE_MS = 5 * 60 * 1_000;
const ARCHIVE_REQUEST_TIMEOUT = "20 minutes";
const PACKAGE_INSTALL_TIMEOUT = "20 minutes";
const PACKAGE_QUERY_TIMEOUT = "30 seconds";
const NATIVE_ADDON_TIMEOUT = "2 minutes";

const BoundedAgentId = Schema.String.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[a-z0-9][a-z0-9._-]*$/u),
);
const isBoundedAgentId = Schema.is(BoundedAgentId);
const BoundedName = TrimmedNonEmptyString.check(Schema.isMaxLength(160));
// Versions become install directory names, so "." and ".." must not decode.
const BoundedVersion = TrimmedNonEmptyString.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._+-]*$/u),
);
const BoundedDescription = Schema.String.check(Schema.isMaxLength(1_024));
const BoundedMetadata = Schema.String.check(Schema.isMaxLength(256));
const BoundedArgument = Schema.String.check(Schema.isMaxLength(1_024));
const PackageCommandName = Schema.String.check(
  Schema.isMaxLength(128),
  Schema.isPattern(/^[a-z0-9][a-z0-9._-]*$/iu),
);
const isPackageCommandName = Schema.is(PackageCommandName);
const EXACT_RUNNER_VERSION = "v?[0-9]+\\.[0-9]+\\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)?";
const EXACT_NPX_PACKAGE = new RegExp(
  `^(?:@[^/@\\s]+/[^@\\s]+|[a-z0-9][a-z0-9._-]*)@${EXACT_RUNNER_VERSION}$`,
  "iu",
);
const EXACT_UVX_PACKAGE = new RegExp(`^[a-z0-9][a-z0-9._-]*(?:@|==)${EXACT_RUNNER_VERSION}$`, "iu");
const NpxPackage = Schema.String.check(
  Schema.isMaxLength(256),
  Schema.makeFilter(
    (value) =>
      EXACT_NPX_PACKAGE.test(value) || "ACP Registry npx packages must include an exact version.",
  ),
);
const UvxPackage = Schema.String.check(
  Schema.isMaxLength(256),
  Schema.makeFilter(
    (value) =>
      EXACT_UVX_PACKAGE.test(value) || "ACP Registry uvx packages must include an exact version.",
  ),
);
const HttpsUrl = Schema.String.check(
  Schema.isMaxLength(2_048),
  Schema.makeFilter((value) => {
    try {
      const url = new URL(value);
      return (
        (url.protocol === "https:" && url.username.length === 0 && url.password.length === 0) ||
        "ACP Registry URLs must use HTTPS without embedded credentials."
      );
    } catch {
      return "ACP Registry URLs must be valid absolute URLs.";
    }
  }),
);

const AcpRegistryPackageDistributionFields = {
  args: Schema.optionalKey(Schema.Array(BoundedArgument).check(Schema.isMaxLength(64))),
  env: Schema.optionalKey(Schema.Record(BoundedMetadata, BoundedArgument)),
} as const;
const AcpRegistryNpxDistribution = Schema.Struct({
  package: NpxPackage,
  ...AcpRegistryPackageDistributionFields,
});
const AcpRegistryUvxDistribution = Schema.Struct({
  package: UvxPackage,
  ...AcpRegistryPackageDistributionFields,
});

const AcpRegistryBinaryTarget = Schema.Struct({
  archive: HttpsUrl,
  cmd: BoundedArgument,
  sha256: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/iu))),
  args: Schema.optionalKey(Schema.Array(BoundedArgument).check(Schema.isMaxLength(64))),
  env: Schema.optionalKey(Schema.Record(BoundedMetadata, BoundedArgument)),
});

const AcpRegistryAgent = Schema.Struct({
  id: BoundedAgentId,
  name: BoundedName,
  version: BoundedVersion,
  description: BoundedDescription,
  authors: Schema.optionalKey(Schema.Array(BoundedMetadata).check(Schema.isMaxLength(16))),
  license: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
  website: Schema.optionalKey(HttpsUrl),
  repository: Schema.optionalKey(HttpsUrl),
  icon: Schema.optionalKey(HttpsUrl),
  distribution: Schema.Struct({
    binary: Schema.optionalKey(Schema.Record(Schema.String, AcpRegistryBinaryTarget)),
    npx: Schema.optionalKey(AcpRegistryNpxDistribution),
    uvx: Schema.optionalKey(AcpRegistryUvxDistribution),
  }),
});
export type AcpRegistryAgent = typeof AcpRegistryAgent.Type;

const ActiveAcpRegistryAgent = Schema.Struct({
  ...AcpRegistryAgent.fields,
  rollbackVersion: Schema.optionalKey(BoundedVersion),
});
const decodeActiveAgent = Schema.decodeUnknownEffect(Schema.fromJsonString(ActiveAcpRegistryAgent));
const encodeActiveAgent = Schema.encodeEffect(Schema.fromJsonString(ActiveAcpRegistryAgent));

const NpmPackageManifest = Schema.Struct({
  name: Schema.String,
  version: Schema.String,
  bin: Schema.Union([BoundedArgument, Schema.Record(PackageCommandName, BoundedArgument)]),
});

const AcpRegistryPackageInstallReceipt = Schema.Struct({
  agentId: BoundedAgentId,
  agentVersion: BoundedVersion,
  distribution: Schema.Literals(["npx", "uvx"]),
  packageSpec: Schema.String,
  managerPath: Schema.String,
  binDirectory: Schema.String,
  executablePath: Schema.String,
  packageRoot: Schema.optional(Schema.String),
  packageVersion: Schema.optional(Schema.String),
});
type AcpRegistryPackageInstallReceipt = typeof AcpRegistryPackageInstallReceipt.Type;

const AcpRegistryIndexEnvelope = Schema.Struct({
  version: BoundedVersion,
  agents: Schema.Array(Schema.Unknown).check(Schema.isMaxLength(ACP_REGISTRY_MAX_AGENTS)),
});
export interface AcpRegistryIndex {
  readonly version: string;
  readonly agents: ReadonlyArray<AcpRegistryAgent>;
}

const decodeRegistryIndexEnvelope = Schema.decodeUnknownEffect(AcpRegistryIndexEnvelope);
const decodeRegistryAgent = Schema.decodeUnknownOption(AcpRegistryAgent);
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

/** Read a recently fetched entry from disk without making a registry request. */
export const readFreshAcpRegistryAgent = Effect.fn("readFreshAcpRegistryAgent")(function* (
  cacheDir: string,
  agentId: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const registry = path.join(cacheDir, "acp-registry", "registry.json");
  return yield* Effect.gen(function* () {
    const info = yield* fs.stat(registry);
    if (info.type !== "File" || info.size > MAX_REGISTRY_BYTES || Option.isNone(info.mtime)) return;
    const age = (yield* Clock.currentTimeMillis) - info.mtime.value.getTime();
    if (age < 0 || age >= REGISTRY_SEARCH_MAX_AGE_MS) return;
    const envelope = yield* fs
      .readFileString(registry)
      .pipe(Effect.flatMap(decodeJson), Effect.flatMap(decodeRegistryIndexEnvelope));
    for (const candidate of envelope.agents) {
      const agent = decodeRegistryAgent(candidate);
      if (Option.isSome(agent) && agent.value.id === agentId) return agent.value;
    }
  }).pipe(Effect.orElseSucceed(() => undefined));
});

const decodeNpmPackageManifest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(NpmPackageManifest),
);
const decodePackageInstallReceipt = Schema.decodeUnknownOption(
  Schema.fromJsonString(AcpRegistryPackageInstallReceipt),
);
const encodePackageInstallReceipt = Schema.encodeSync(
  Schema.fromJsonString(AcpRegistryPackageInstallReceipt),
);
/** Qwen Code's npm launcher pin, `QWEN_CODE_MANAGED_NPM_PIN`. */
const encodeQwenManagedNpmPin = Schema.encodeSync(
  Schema.fromJsonString(
    Schema.Struct({ bootstrap: Schema.String, version: Schema.Null, updateRoot: Schema.String }),
  ),
);
const decodeHttpsUrl = Schema.decodeUnknownEffect(HttpsUrl);
const decodeBoundedAgentId = Schema.decodeUnknownEffect(BoundedAgentId);

export const AcpRegistryErrorReason = AcpRegistryOperationErrorReason;
export type AcpRegistryErrorReason = typeof AcpRegistryErrorReason.Type;

export class AcpRegistryError extends Schema.TaggedError<AcpRegistryError>()("AcpRegistryError", {
  reason: AcpRegistryErrorReason,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

export function toAcpRegistryOperationError(error: AcpRegistryError): AcpRegistryOperationError {
  return new AcpRegistryOperationError({
    reason: error.reason,
    message: error.detail,
    cause: error,
  });
}

const isAcpRegistryError = Schema.is(AcpRegistryError);

export type AcpRegistryPlatformTarget =
  | "darwin-aarch64"
  | "darwin-x86_64"
  | "linux-aarch64"
  | "linux-x86_64"
  | "windows-aarch64"
  | "windows-x86_64";

export function resolveAcpRegistryPlatformTarget(
  platform: NodeJS.Platform,
  architecture: NodeJS.Architecture,
): AcpRegistryPlatformTarget | undefined {
  const os =
    platform === "darwin"
      ? "darwin"
      : platform === "linux"
        ? "linux"
        : platform === "win32"
          ? "windows"
          : undefined;
  const arch = architecture === "arm64" ? "aarch64" : architecture === "x64" ? "x86_64" : undefined;
  return os && arch ? (`${os}-${arch}` as AcpRegistryPlatformTarget) : undefined;
}

function resolveAcpRegistryPlatformTargetCandidates(
  platformTarget: AcpRegistryPlatformTarget | undefined,
): ReadonlyArray<AcpRegistryPlatformTarget> {
  if (platformTarget === undefined) return [];
  // Windows 11 on ARM executes windows-x86_64 binaries under Prism emulation
  // when an agent does not publish a native windows-aarch64 binary.
  if (platformTarget === "windows-aarch64") {
    return ["windows-aarch64", "windows-x86_64"];
  }
  return [platformTarget];
}

interface ExactPackageSpec {
  readonly name: string;
  readonly version: string;
}

function parseNpxPackageSpec(packageSpec: string): ExactPackageSpec {
  const separator = packageSpec.lastIndexOf("@");
  return {
    name: packageSpec.slice(0, separator),
    version: packageSpec.slice(separator + 1).replace(/^v/iu, ""),
  };
}

function parseUvxPackageSpec(packageSpec: string): ExactPackageSpec {
  const equalsSeparator = packageSpec.lastIndexOf("==");
  const separator = equalsSeparator >= 0 ? equalsSeparator : packageSpec.lastIndexOf("@");
  const separatorLength = equalsSeparator >= 0 ? 2 : 1;
  return {
    name: packageSpec.slice(0, separator),
    version: packageSpec.slice(separator + separatorLength).replace(/^v/iu, ""),
  };
}

function packageManagerFor(distribution: AcpRegistryDistributionKind): "npm" | "uv" | undefined {
  return distribution === "npx" ? "npm" : distribution === "uvx" ? "uv" : undefined;
}

function packageCommandCandidates(
  agent: AcpRegistryAgent,
  packageName: string,
): ReadonlyArray<string> {
  const unscopedPackageName = packageName.split("/").pop() ?? packageName;
  return Array.from(
    new Set(
      [agent.id, unscopedPackageName, unscopedPackageName.replace(/-acp$/u, "")].filter(
        isPackageCommandName,
      ),
    ),
  );
}

function readEnvironmentPath(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform !== "win32") return environment.PATH;
  return (
    environment.PATH ??
    Object.entries(environment).find(([key]) => key.toLowerCase() === "path")?.[1]
  );
}

// Windows env keys are case-insensitive, and an inherited NPM_CONFIG_PREFIX would win over ours.
function withoutNpmPrefix(
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  if (platform !== "win32") return environment;
  return Object.fromEntries(
    Object.entries(environment).filter(([key]) => key.toLowerCase() !== "npm_config_prefix"),
  );
}

function withPreferredPath(
  environment: NodeJS.ProcessEnv,
  directory: string,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  return {
    ...environment,
    PATH: mergePathEntries(directory, readEnvironmentPath(environment, platform), platform),
  };
}

/**
 * Directories exposing installed ACP Registry commands. The integrated
 * terminal appends them to PATH so managed package commands and
 * managed binary agents are both available by name. Best effort: unreadable
 * directories resolve to no entries.
 */
export const acpRegistryManagedBinaryDirectories = Effect.fn("acpRegistryManagedBinaryDirectories")(
  function* (input: {
    readonly cacheDir: string;
    readonly toolsDir: string;
    readonly platform: NodeJS.Platform;
    readonly architecture: NodeJS.Architecture;
  }): Effect.fn.Return<ReadonlyArray<string>, never, FileSystem.FileSystem | Path.Path> {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const target = resolveAcpRegistryPlatformTarget(input.platform, input.architecture);
    const registryDirectory = path.join(input.cacheDir, "acp-registry");
    const installsDirectory = input.toolsDir;

    const packageReceiptsDirectory = path.join(registryDirectory, "package-installs");
    const listDirectories = (directory: string) =>
      fileSystem.readDirectory(directory).pipe(Effect.orElseSucceed((): Array<string> => []));
    const directories: Array<string> = [];

    for (const receiptFile of (yield* listDirectories(packageReceiptsDirectory)).toSorted()) {
      const receipt = yield* fileSystem
        .readFileString(path.join(packageReceiptsDirectory, receiptFile))
        .pipe(
          Effect.map(decodePackageInstallReceipt),
          Effect.orElseSucceed(() => Option.none()),
        );
      if (
        Option.isSome(receipt) &&
        receipt.value.binDirectory ===
          path.join(
            installsDirectory,
            receipt.value.agentId,
            encodeURIComponent(receipt.value.agentVersion),
            receipt.value.distribution === "npx" ? "npm" : "python",
            ...(receipt.value.distribution === "npx" && input.platform === "win32" ? [] : ["bin"]),
          ) &&
        path.dirname(receipt.value.executablePath) === receipt.value.binDirectory &&
        (yield* fileSystem
          .exists(receipt.value.executablePath)
          .pipe(Effect.orElseSucceed(() => false)))
      ) {
        directories.push(receipt.value.binDirectory);
      }
    }

    if (target === undefined) return Array.from(new Set(directories));
    const cachedAgents = yield* fileSystem
      .readFileString(path.join(registryDirectory, "registry.json"))
      .pipe(
        Effect.flatMap(decodeJson),
        Effect.flatMap(decodeRegistryIndexEnvelope),
        Effect.map((envelope) =>
          envelope.agents.flatMap((candidate) => {
            const decoded = decodeRegistryAgent(candidate);
            return Option.isSome(decoded) ? [decoded.value] : [];
          }),
        ),
        Effect.orElseSucceed((): ReadonlyArray<AcpRegistryAgent> => []),
      );
    const cachedAgentByInstall = new Map(
      // Install directories are named by the URI-encoded version.
      cachedAgents.map(
        (agent) => [`${agent.id}\0${encodeURIComponent(agent.version)}`, agent] as const,
      ),
    );
    for (const agent of (yield* listDirectories(installsDirectory)).toSorted()) {
      const versions = (yield* listDirectories(path.join(installsDirectory, agent))).toSorted(
        (left, right) => right.localeCompare(left, undefined, { numeric: true }),
      );
      for (const version of versions) {
        for (const candidateTarget of resolveAcpRegistryPlatformTargetCandidates(target)) {
          const installRoot = path.join(installsDirectory, agent, version, candidateTarget);
          if (yield* fileSystem.exists(installRoot).pipe(Effect.orElseSucceed(() => false))) {
            const binaryTarget = cachedAgentByInstall.get(`${agent}\0${version}`)?.distribution
              .binary?.[candidateTarget];
            const commandSegments =
              binaryTarget === undefined
                ? undefined
                : normalizeRegistryCommandPath(binaryTarget.cmd);
            const directory =
              commandSegments === undefined
                ? installRoot
                : path.join(installRoot, ...commandSegments.slice(0, -1));
            if (yield* fileSystem.exists(directory).pipe(Effect.orElseSucceed(() => false))) {
              directories.push(directory);
            }
          }
        }
      }
    }
    return Array.from(new Set(directories));
  },
);

export interface ResolvedAcpRegistryDistribution {
  readonly kind: AcpRegistryDistributionKind;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string>>;
  readonly binaryTarget?: typeof AcpRegistryBinaryTarget.Type;
  readonly packageName?: string;
}

export function resolveAcpRegistryDistribution(input: {
  readonly agent: AcpRegistryAgent;
  readonly preference: AcpRegistryDistributionPreference;
  readonly platformTarget: AcpRegistryPlatformTarget | undefined;
}): ResolvedAcpRegistryDistribution | undefined {
  const { agent, platformTarget } = input;
  const binary = resolveAcpRegistryPlatformTargetCandidates(platformTarget)
    .map((candidate) => agent.distribution.binary?.[candidate])
    .find((entry) => entry !== undefined);
  const candidates: ReadonlyArray<AcpRegistryDistributionKind> =
    input.preference === "auto" ? ["binary", "npx", "uvx"] : [input.preference];

  for (const kind of candidates) {
    if (kind === "binary" && binary) {
      return {
        kind,
        args: binary.args ?? [],
        env: binary.env ?? {},
        binaryTarget: binary,
      };
    }
    if (kind === "npx" && agent.distribution.npx) {
      return {
        kind,
        args: agent.distribution.npx.args ?? [],
        env: agent.distribution.npx.env ?? {},
        packageName: agent.distribution.npx.package,
      };
    }
    if (kind === "uvx" && agent.distribution.uvx) {
      return {
        kind,
        args: agent.distribution.uvx.args ?? [],
        env: agent.distribution.uvx.env ?? {},
        packageName: agent.distribution.uvx.package,
      };
    }
  }
  return undefined;
}

export interface ResolvedAcpRegistryAgent {
  readonly agent?: AcpRegistryAgent;
  readonly distribution: AcpRegistryDistributionKind | "local";
  readonly spawn: AcpSessionRuntime.AcpSpawnInput;
  /** Keep terminal sign-in instructions on the human-facing launcher. */
  readonly launcher?: AcpSessionRuntime.AcpSpawnInput;
  /** Mistral Vibe, started so model picks stay in the session. Never switch its model to probe. */
  readonly vibeSession?: true;
}

export type AcpRegistryInspection =
  | { readonly status: "unconfigured" }
  | { readonly status: "not_found"; readonly agentId: string }
  | {
      readonly status: "unsupported";
      readonly agentId: string;
      readonly version: string;
    }
  | {
      readonly status: "missing_runner";
      readonly agentId: string;
      readonly version: string;
      readonly distribution: AcpRegistryDistributionKind;
      readonly runner: string;
    }
  | {
      readonly status: "missing_runner";
      readonly version: null;
      readonly distribution: "local";
    }
  | {
      readonly status: "unprepared";
      readonly agentId: string;
      readonly version: string;
      readonly distribution: "binary";
    }
  | {
      readonly status: "ready";
      readonly agentId: string;
      readonly version: string | null;
      readonly distribution: AcpRegistryDistributionKind | "local";
      readonly documentationUrl?: string;
    };

export class AcpRegistryCatalog extends Context.Service<
  AcpRegistryCatalog,
  {
    readonly search: (
      input: AcpRegistrySearchInput,
    ) => Effect.Effect<AcpRegistrySearchResult, AcpRegistryError>;
    readonly prepare: (
      input: AcpRegistryPrepareInput,
    ) => Effect.Effect<AcpRegistryPrepareResult, AcpRegistryError>;
    readonly maintenance: (
      settings: AcpRegistrySettings,
      environment?: NodeJS.ProcessEnv,
    ) => Effect.Effect<ProviderMaintenanceCapabilities, AcpRegistryError>;
    readonly inspect: (
      settings: AcpRegistrySettings,
      environment?: NodeJS.ProcessEnv,
    ) => Effect.Effect<AcpRegistryInspection, AcpRegistryError>;
    readonly resolve: (
      settings: AcpRegistrySettings,
      cwd: string,
      environment?: NodeJS.ProcessEnv,
      options?: {
        /**
         * For a session that is starting: wait while the command is a dangling link, which is
         * what a CLI that is updating itself looks like, instead of failing the start.
         */
        readonly waitForSelfUpdate?: boolean;
      },
    ) => Effect.Effect<ResolvedAcpRegistryAgent, AcpRegistryError, Scope.Scope>;
    readonly pruneManagedVersions: (
      dryRun?: boolean,
    ) => Effect.Effect<ReadonlyArray<readonly [string, ManagedToolPruneResult]>>;
    readonly uninstallManagedBinary: (
      input: AcpRegistryManagedBinaryUninstallInput,
    ) => Effect.Effect<AcpRegistryManagedBinaryUninstallResult, AcpRegistryError>;
  }
>()("@t3tools/provider-acp-registry/server/AcpRegistrySupport/AcpRegistryCatalog") {}

const layer = (options: AcpRegistryCatalogOptions) =>
  Layer.effect(AcpRegistryCatalog, makeAcpRegistryCatalog(options));

/**
 * The server-lifetime catalog, with the runtime coordinator built alongside
 * it so setup, snapshots, and turn launch share one of each. Its cache lives
 * in the host's provider status cache and installed agents under the T3
 * home's `tools` directory.
 */
export const layerFromHost = Layer.merge(
  Layer.unwrap(
    Effect.gen(function* () {
      const { paths } = yield* ProviderHost.ProviderHost;
      const path = yield* Path.Path;
      return layer({
        cacheDir: paths.providerStatusCacheDir,
        toolsDir: path.join(paths.baseDir, "tools"),
      });
    }),
  ),
  AcpRegistryRuntimeCoordinator.layer,
);

export interface AcpRegistryCatalogOptions {
  readonly cacheDir: string;
  readonly toolsDir: string;
  readonly registryUrl?: string;
  readonly validateUpdate?: (
    spawn: AcpSessionRuntime.AcpSpawnInput,
  ) => Effect.Effect<void, AcpRegistryError>;
  /** Offline tests replace the npm registry check for Qwen and MiniMax updates. */
  readonly npmTrustScript?: string;
}

const INSTALL_LOCK_RETRY_COUNT = 300;
const INSTALL_LOCK_RETRY_DELAY = "100 millis";
const INSTALL_LOCK_STALE_MS = 5 * 60 * 1_000;
const INSTALL_LOCK_REFRESH = "1 minute";
const PREPARED_BINARY_RESERVATION_MS = 30 * 1_000;

function isAlreadyExists(error: PlatformError.PlatformError): boolean {
  return error.reason._tag === "AlreadyExists";
}

function normalizeRegistryCommandPath(command: string): ReadonlyArray<string> | undefined {
  const normalized = command.trim().replaceAll("\\", "/").replace(/^\.\//u, "");
  const segments = normalized.split("/").filter((segment) => segment.length > 0);
  if (
    segments.length === 0 ||
    normalized.startsWith("/") ||
    /^[a-zA-Z]:/u.test(normalized) ||
    segments.some((segment) => segment === "." || segment === "..")
  ) {
    return undefined;
  }
  return segments;
}

function validateArchiveEntries(output: string): boolean {
  return output
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .every((entry) => entry === "./" || normalizeRegistryCommandPath(entry) !== undefined);
}

type ArchiveKind = "raw" | "tar_bz2" | "tar_gz" | "zip";

function archiveKind(url: string): ArchiveKind {
  const pathname = new URL(url).pathname.toLowerCase();
  if (pathname.endsWith(".tar.gz") || pathname.endsWith(".tgz")) return "tar_gz";
  if (pathname.endsWith(".tar.bz2") || pathname.endsWith(".tbz2")) return "tar_bz2";
  if (pathname.endsWith(".zip")) return "zip";
  return "raw";
}

function archiveFileName(kind: ArchiveKind): string {
  switch (kind) {
    case "tar_gz":
      return "agent.tar.gz";
    case "tar_bz2":
      return "agent.tar.bz2";
    case "zip":
      return "agent.zip";
    case "raw":
      return "agent.bin";
  }
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function searchRank(agent: AcpRegistryAgent, query: string): number | undefined {
  const normalized = query.trim().toLowerCase();
  if (normalized.length === 0) return 100;

  const id = agent.id.toLowerCase();
  const name = agent.name.toLowerCase();
  const authors = (agent.authors ?? []).join(" ").toLowerCase();
  const description = agent.description.toLowerCase();
  const terms = normalized.split(/\s+/u);
  if (id === normalized || name === normalized) return 0;
  if (id.startsWith(normalized) || name.startsWith(normalized)) return 10;

  const identityTokens = `${id} ${name}`.split(/[^a-z0-9]+/u).filter(Boolean);
  if (terms.every((term) => identityTokens.some((token) => token.startsWith(term)))) return 20;
  if (terms.every((term) => id.includes(term) || name.includes(term))) return 30;
  if (terms.every((term) => authors.includes(term))) return 40;
  if (terms.every((term) => `${id} ${name} ${authors} ${description}`.includes(term))) return 50;
  return undefined;
}

/** How long a starting session waits for a self-updating CLI's dangling launcher link. */
const SELF_UPDATE_POLL = Duration.seconds(2);
const SELF_UPDATE_WAIT_ATTEMPTS = 150;

export const makeAcpRegistryCatalog = Effect.fn("AcpRegistryCatalog.make")(function* (
  input: AcpRegistryCatalogOptions,
): Effect.fn.Return<
  AcpRegistryCatalog["Service"],
  never,
  | ChildProcessSpawner.ChildProcessSpawner
  | Crypto.Crypto
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | Path.Path
  | ProviderHost.ProviderHost
> {
  const crypto = yield* Crypto.Crypto;
  const sha256Hex = (data: Uint8Array) =>
    crypto.digest("SHA-256", data).pipe(Effect.map(Hex.encode), Effect.orDie);
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const httpClient = yield* HttpClient.HttpClient;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { settings: hostSettings, paths: hostPaths } = yield* ProviderHost.ProviderHost;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const hostEnvironment = yield* HostProcess.Environment;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const resolveExecutable = yield* SpawnExecutableResolution;
  const platformTarget = resolveAcpRegistryPlatformTarget(platform, architecture);
  const registryUrl = input.registryUrl ?? ACP_REGISTRY_URL;
  const registryDirectory = path.join(input.cacheDir, "acp-registry");
  const registryCachePath = path.join(registryDirectory, "registry.json");
  const installsDirectory = input.toolsDir;
  const activeAgentsDirectory = path.join(registryDirectory, "active-agents");
  const agentInstallRoot = (agent: AcpRegistryAgent) =>
    path.join(installsDirectory, agent.id, encodeURIComponent(agent.version));
  const packageInstallRoot = (agent: AcpRegistryAgent, distribution: "npx" | "uvx") =>
    path.join(agentInstallRoot(agent), distribution === "npx" ? "npm" : "python");
  const packageBinDirectory = (agent: AcpRegistryAgent, distribution: "npx" | "uvx") =>
    distribution === "npx" && platform === "win32"
      ? packageInstallRoot(agent, distribution)
      : path.join(packageInstallRoot(agent, distribution), "bin");
  const isSamePath = Effect.fn("AcpRegistryCatalog.isSamePath")(function* (
    left: string,
    right: string,
  ) {
    const normalize = (value: string) =>
      platform === "win32" ? path.resolve(value).toLowerCase() : path.resolve(value);
    if (normalize(left) === normalize(right)) return true;
    const leftReal = yield* fileSystem.realPath(left).pipe(Effect.option);
    const rightReal = yield* fileSystem.realPath(right).pipe(Effect.option);
    return (
      Option.isSome(leftReal) &&
      Option.isSome(rightReal) &&
      normalize(leftReal.value) === normalize(rightReal.value)
    );
  });
  const packageReceiptsDirectory = path.join(registryDirectory, "package-installs");
  // The Qwen launcher an enrolled remote host installs and updates itself. Mirrors
  // `enrolledHost` and `identifyInstalledHarness` in apps/server.
  const remoteManagedQwen =
    platform === "linux" &&
    hostEnvironment.T3CODE_REMOTE_MACHINE === "1" &&
    !hostEnvironment.T3CODE_QA_SANDBOX &&
    path.isAbsolute(homeDirectory) &&
    hostPaths.stateDir ===
      path.join(homeDirectory, ".local", "share", "sshcode", "data", "userdata")
      ? path.join(homeDirectory, ".local/share/sshcode/providers/node_modules/.bin/qwen")
      : undefined;
  /**
   * Qwen Code's npm launcher runs a build its own updater recorded for the
   * launcher's real path instead of its package. SSHCode verifies and selects
   * managed releases itself, so it passes the launcher's pin: `version: null`
   * keeps this package, nested `qwen` calls inherit it, and Qwen's own downloads
   * go to a private root. A pin naming another file is ignored by that file.
   */
  const pinManagedQwen = Effect.fn("AcpRegistryCatalog.pinManagedQwen")(function* (
    environment: NodeJS.ProcessEnv,
    command: string,
  ) {
    const bootstrap = yield* fileSystem.realPath(command).pipe(
      Effect.mapError(
        (cause) =>
          new AcpRegistryError({
            reason: "runner_unavailable",
            detail: "Could not locate the managed Qwen Code launcher.",
            cause,
          }),
      ),
    );
    return {
      ...environment,
      QWEN_CODE_MANAGED_NPM_PIN: encodeQwenManagedNpmPin({
        bootstrap,
        version: null,
        updateRoot: path.join(hostPaths.stateDir, "qwen-code-updates"),
      }),
    };
  });
  const registryRef = yield* Ref.make<AcpRegistryIndex | undefined>(undefined);
  // When the network last served registryRef; unset while it holds the disk cache.
  const registryFetchedAtMs = yield* Ref.make<number | undefined>(undefined);
  const registryRevision = yield* Ref.make(0);
  const registrySemaphore = yield* Semaphore.make(1);
  // Long installs must only block operations on the same agent.
  const installPermits = new Map<string, Semaphore.Semaphore>();
  const withInstallPermit = (agentId: string) => {
    const permit = installPermits.get(agentId) ?? Semaphore.makeUnsafe(1);
    installPermits.set(agentId, permit);
    return permit.withPermits(1);
  };
  const preparedBinaryReservations = yield* Ref.make<ReadonlyMap<string, number>>(new Map());
  const activeInstalls = new Map<string, number>();
  const installKey = (agentId: string, versionDirectory: string) =>
    `${agentId}/${versionDirectory}`;
  const leaseInstall = (agent: AcpRegistryAgent) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const key = installKey(agent.id, encodeURIComponent(agent.version));
        activeInstalls.set(key, (activeInstalls.get(key) ?? 0) + 1);
        return key;
      }),
      (key) =>
        Effect.sync(() => {
          const count = activeInstalls.get(key) ?? 0;
          if (count <= 1) activeInstalls.delete(key);
          else activeInstalls.set(key, count - 1);
        }),
    );

  const managerBinDirectory = Effect.fn("AcpRegistryCatalog.managerBinDirectory")(function* (
    runner: string,
  ) {
    const linkedTarget = yield* fileSystem.readLink(runner).pipe(Effect.option);
    if (Option.isNone(linkedTarget)) return path.dirname(runner);
    const target = path.isAbsolute(linkedTarget.value)
      ? linkedTarget.value
      : path.resolve(path.dirname(runner), linkedTarget.value);
    // Some service installs expose npm/uv through a wrapper symlink into the
    // actual toolchain bin directory. Do not mistake npm's internal
    // `npm-cli.js` directory for the global command directory.
    return path.basename(target) === path.basename(runner)
      ? path.dirname(target)
      : path.dirname(runner);
  });

  const reservePreparedBinary = Effect.fn("AcpRegistryCatalog.reservePreparedBinary")(function* (
    agentId: string,
  ) {
    const now = yield* Clock.currentTimeMillis;
    yield* Ref.update(preparedBinaryReservations, (current) => {
      const next = new Map(Array.from(current).filter(([, expiresAt]) => expiresAt > now));
      next.set(agentId, now + PREPARED_BINARY_RESERVATION_MS);
      return next;
    });
  });

  const consumePreparedBinaryReservation = (agentId: string) =>
    Ref.update(preparedBinaryReservations, (current) => {
      if (!current.has(agentId)) return current;
      const next = new Map(current);
      next.delete(agentId);
      return next;
    });

  const hasPreparedBinaryReservation = Effect.fn("AcpRegistryCatalog.hasPreparedBinaryReservation")(
    function* (agentId: string) {
      const now = yield* Clock.currentTimeMillis;
      return yield* Ref.modify(preparedBinaryReservations, (current) => {
        const expiresAt = current.get(agentId);
        if (expiresAt === undefined || expiresAt <= now) {
          if (expiresAt === undefined) return [false, current] as const;
          const next = new Map(current);
          next.delete(agentId);
          return [false, next] as const;
        }
        return [true, current] as const;
      });
    },
  );

  const assertHttpsUrl = Effect.fn("AcpRegistryCatalog.assertHttpsUrl")(function* (
    value: string,
    detail: string,
  ) {
    const valid = yield* decodeHttpsUrl(value).pipe(Effect.option);
    if (Option.isNone(valid)) {
      return yield* new AcpRegistryError({ reason: "registry_unavailable", detail });
    }
    return value;
  });

  const decodeRegistryText = Effect.fn("AcpRegistryCatalog.decodeRegistryText")(function* (
    text: string,
  ) {
    const decoded = yield* decodeJson(text).pipe(
      Effect.mapError(
        (cause) =>
          new AcpRegistryError({
            reason: "registry_unavailable",
            detail: "ACP Registry returned invalid JSON.",
            cause,
          }),
      ),
    );
    const envelope = yield* decodeRegistryIndexEnvelope(decoded).pipe(
      Effect.mapError(
        (cause) =>
          new AcpRegistryError({
            reason: "registry_unavailable",
            detail: "ACP Registry returned an invalid index.",
            cause,
          }),
      ),
    );
    const agents = envelope.agents.flatMap((candidate) => {
      const decodedAgent = decodeRegistryAgent(candidate);
      return Option.isSome(decodedAgent) ? [decodedAgent.value] : [];
    });
    const discarded = envelope.agents.length - agents.length;
    if (discarded > 0) {
      yield* Effect.logWarning("ignored invalid ACP Registry entries", { discarded });
    }
    return { version: envelope.version, agents } satisfies AcpRegistryIndex;
  });

  const readCachedRegistry = fileSystem
    .readFileString(registryCachePath)
    .pipe(Effect.flatMap(decodeRegistryText), Effect.option);

  const writeRegistryCache = (text: string) =>
    crypto.randomUUIDv4().pipe(
      Effect.flatMap((id) => {
        const temporaryPath = `${registryCachePath}.${process.pid}-${id}.tmp`;
        return fileSystem
          .makeDirectory(registryDirectory, { recursive: true })
          .pipe(
            Effect.andThen(fileSystem.writeFileString(temporaryPath, text)),
            Effect.andThen(fileSystem.rename(temporaryPath, registryCachePath)),
            Effect.ensuring(fileSystem.remove(temporaryPath, { force: true }).pipe(Effect.ignore)),
          );
      }),
      Effect.ignore,
    );

  const fetchRegistry = Effect.fn("AcpRegistryCatalog.fetchRegistry")(function* () {
    yield* assertHttpsUrl(registryUrl, "ACP Registry index URL must use HTTPS.");
    const response = yield* httpClient.execute(HttpClientRequest.get(registryUrl)).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.mapError(
        (cause) =>
          new AcpRegistryError({
            reason: "registry_unavailable",
            detail: `Could not fetch ACP Registry index from ${registryUrl}.`,
            cause,
          }),
      ),
      Effect.timeoutOrElse({
        duration: REGISTRY_REQUEST_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new AcpRegistryError({
              reason: "registry_unavailable",
              detail: "Timed out fetching ACP Registry index.",
            }),
          ),
      }),
    );
    const collected = yield* collectUint8StreamText({
      stream: response.stream,
      maxBytes: MAX_REGISTRY_BYTES + 1,
    }).pipe(
      Effect.mapError(
        (cause) =>
          new AcpRegistryError({
            reason: "registry_unavailable",
            detail: "Could not read ACP Registry response body.",
            cause,
          }),
      ),
      Effect.timeoutOrElse({
        duration: REGISTRY_REQUEST_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new AcpRegistryError({
              reason: "registry_unavailable",
              detail: "Timed out reading ACP Registry response body.",
            }),
          ),
      }),
    );
    if (collected.truncated || collected.bytes > MAX_REGISTRY_BYTES) {
      return yield* new AcpRegistryError({
        reason: "registry_unavailable",
        detail: `ACP Registry index exceeds ${MAX_REGISTRY_BYTES} bytes.`,
      });
    }
    if (collected.invalidUtf8) {
      return yield* new AcpRegistryError({
        reason: "registry_unavailable",
        detail: "ACP Registry index is not valid UTF-8.",
      });
    }
    const registry = yield* decodeRegistryText(collected.text);
    yield* writeRegistryCache(collected.text);
    return registry;
  });

  // Registry refreshes describe available releases, never the executable selected
  // for a turn. Keep its full distribution descriptor across server restarts.
  const activeAgentPath = (id: string) => path.join(activeAgentsDirectory, `${id}.json`);
  const readActiveAgent = (id: string) =>
    Effect.gen(function* () {
      const file = activeAgentPath(id);
      if (!(yield* fileSystem.exists(file)))
        return Option.none<typeof ActiveAcpRegistryAgent.Type>();
      const stat = yield* fileSystem.stat(file);
      if (Number(stat.size) > MAX_REGISTRY_BYTES)
        return yield* new AcpRegistryError({
          reason: "install_failed",
          detail: "The selected ACP agent record is too large.",
        });
      const agent = yield* fileSystem.readFileString(file).pipe(Effect.flatMap(decodeActiveAgent));
      if (agent.id !== id)
        return yield* new AcpRegistryError({
          reason: "install_failed",
          detail: "Invalid selected ACP agent record.",
        });
      return Option.some(agent);
    }).pipe(
      Effect.mapError((cause) =>
        isAcpRegistryError(cause)
          ? cause
          : new AcpRegistryError({
              reason: "install_failed",
              detail:
                "Could not read the selected ACP agent. Prepare it again in provider settings.",
              cause,
            }),
      ),
    );
  const saveActiveAgent = (agent: AcpRegistryAgent) =>
    Effect.gen(function* () {
      const previous = yield* readActiveAgent(agent.id);
      const rollbackVersion = Option.isSome(previous)
        ? previous.value.version === agent.version
          ? previous.value.rollbackVersion
          : previous.value.version
        : undefined;
      yield* fileSystem.makeDirectory(activeAgentsDirectory, { recursive: true });
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        directory: activeAgentsDirectory,
        prefix: ".active-",
      });
      const temporary = path.join(directory, "agent.json");
      yield* fileSystem.writeFileString(
        temporary,
        yield* encodeActiveAgent({
          ...agent,
          ...(rollbackVersion === undefined ? {} : { rollbackVersion }),
        }),
      );
      yield* fileSystem.rename(temporary, activeAgentPath(agent.id));
    }).pipe(
      Effect.scoped,
      Effect.mapError(
        (cause) =>
          new AcpRegistryError({
            reason: "install_failed",
            detail: "Could not select the installed ACP Registry release.",
            cause,
          }),
      ),
    );
  const pruneAgent = (agentId: string, processes = scanManagedToolProcesses, dryRun = false) =>
    Effect.gen(function* () {
      const selected = yield* readActiveAgent(agentId);
      if (Option.isNone(selected)) return null;
      const active = selected.value;
      const layout = [
        ["npm", ...(platform === "win32" ? ["node_modules"] : ["bin"])],
        ["python", "bin"],
        ...resolveAcpRegistryPlatformTargetCandidates(platformTarget).map((target) => [target]),
      ];
      return yield* pruneManagedToolVersions({
        toolsDirectory: installsDirectory,
        versionsDirectory: path.join(installsDirectory, agentId),
        current: encodeURIComponent(active.version),
        rollback:
          active.rollbackVersion === undefined
            ? undefined
            : encodeURIComponent(active.rollbackVersion),
        isVersion: (name) => /^[A-Za-z0-9][A-Za-z0-9._%+-]*$/u.test(name),
        completed: (_name, directory) =>
          Effect.gen(function* () {
            // Legacy installs do not have per-version receipts. A published
            // platform tree or populated managed bin directory identifies them.
            const rootEntries = yield* fileSystem.readDirectory(directory);
            if (rootEntries.some((entry) => entry.endsWith(".lock"))) return false;
            for (const segments of layout) {
              const candidate = path.join(directory, ...segments);
              const entries = yield* fileSystem
                .readDirectory(candidate)
                .pipe(Effect.orElseSucceed(() => []));
              if (entries.length > 0) return true;
            }
            return false;
          }).pipe(Effect.orElseSucceed(() => false)),
        leased: (name) => Effect.sync(() => activeInstalls.has(installKey(agentId, name))),
        processes,
        dryRun,
        stillCurrent: readActiveAgent(agentId).pipe(
          Effect.map(
            (latest) =>
              Option.isSome(latest) &&
              latest.value.version === active.version &&
              latest.value.rollbackVersion === active.rollbackVersion,
          ),
          Effect.orElseSucceed(() => false),
        ),
      });
    }).pipe(
      Effect.catch(() =>
        Effect.logDebug("Could not prune managed ACP Registry releases").pipe(Effect.as(null)),
      ),
    );

  const pruneManagedVersions: AcpRegistryCatalog["Service"]["pruneManagedVersions"] = (dryRun) =>
    Effect.gen(function* () {
      const processes = yield* Effect.cached(scanManagedToolProcesses);
      const filenames = yield* fileSystem
        .readDirectory(activeAgentsDirectory)
        .pipe(Effect.orElseSucceed(() => []));
      const results: Array<readonly [string, ManagedToolPruneResult]> = [];
      for (const filename of filenames) {
        if (!filename.endsWith(".json")) continue;
        const agentId = filename.slice(0, -5);
        if (!isBoundedAgentId(agentId)) continue;
        const result = yield* withInstallPermit(agentId)(pruneAgent(agentId, processes, dryRun));
        if (result !== null) results.push([agentId, result]);
      }
      return results;
    });

  const selectedAgent = (registry: AcpRegistryIndex, id: string) =>
    Effect.gen(function* () {
      const active = yield* readActiveAgent(id);
      return Option.isSome(active) ? active.value : yield* findAgent(registry, id);
    });

  const refreshRegistry = Effect.fn("AcpRegistryCatalog.refreshRegistry")(function* () {
    const observedRevision = yield* Ref.get(registryRevision);
    return yield* registrySemaphore.withPermits(1)(
      Effect.gen(function* () {
        const currentRevision = yield* Ref.get(registryRevision);
        const current = yield* Ref.get(registryRef);
        if (current !== undefined && currentRevision !== observedRevision) return current;

        const previous = current ?? Option.getOrUndefined(yield* readCachedRegistry);
        for (const agent of previous?.agents ?? []) {
          if (
            !(yield* fileSystem
              .exists(activeAgentPath(agent.id))
              .pipe(Effect.orElseSucceed(() => false))) &&
            (yield* fileSystem
              .exists(agentInstallRoot(agent))
              .pipe(Effect.orElseSucceed(() => false)))
          ) {
            yield* saveActiveAgent(agent);
          }
        }
        const { registry, fetched } = yield* fetchRegistry().pipe(
          Effect.map((registry) => ({ registry, fetched: true })),
          Effect.catch((networkError) =>
            readCachedRegistry.pipe(
              Effect.flatMap(
                Option.match({
                  onNone: () => Effect.fail(networkError),
                  onSome: (registry) => Effect.succeed({ registry, fetched: false }),
                }),
              ),
            ),
          ),
        );
        yield* Ref.set(registryRef, registry);
        yield* Ref.set(registryFetchedAtMs, fetched ? yield* Clock.currentTimeMillis : undefined);
        yield* Ref.update(registryRevision, (revision) => revision + 1);
        return registry;
      }),
    );
  });

  const recentRegistry = Effect.fn("AcpRegistryCatalog.recentRegistry")(function* () {
    const current = yield* Ref.get(registryRef);
    const fetchedAtMs = yield* Ref.get(registryFetchedAtMs);
    const now = yield* Clock.currentTimeMillis;
    // A clock moved back makes the stamp untrustworthy, so it counts as stale.
    if (
      current !== undefined &&
      fetchedAtMs !== undefined &&
      now >= fetchedAtMs &&
      now - fetchedAtMs < REGISTRY_SEARCH_MAX_AGE_MS
    ) {
      return current;
    }
    return yield* refreshRegistry();
  });

  const loadCachedRegistry = Effect.fn("AcpRegistryCatalog.loadCachedRegistry")(function* () {
    const current = yield* Ref.get(registryRef);
    if (current !== undefined) return current;

    const cached = yield* readCachedRegistry;
    if (Option.isNone(cached)) {
      return yield* new AcpRegistryError({
        reason: "registry_unavailable",
        detail: "No valid cached ACP Registry index is available.",
      });
    }
    yield* Ref.set(registryRef, cached.value);
    return cached.value;
  });

  const loadRegistry = Effect.fn("AcpRegistryCatalog.loadRegistry")(function* () {
    return yield* loadCachedRegistry().pipe(Effect.catch(() => refreshRegistry()));
  });

  const runCommand = Effect.fn("AcpRegistryCatalog.runCommand")(function* (
    command: string,
    args: ReadonlyArray<string>,
    options: {
      readonly cwd?: string;
      readonly env?: NodeJS.ProcessEnv;
      readonly timeout?: Duration.Input;
      readonly truncatedOutputReason?: AcpRegistryErrorReason;
      readonly maxStdoutBytes?: number;
    } = {},
  ) {
    const collect = Effect.gen(function* () {
      const resolved = yield* resolveSpawnCommand(
        command,
        args,
        options.env === undefined ? {} : { env: options.env },
      );
      const child = yield* spawner.spawn(
        ChildProcess.make(resolved.command, resolved.args, {
          ...(options.cwd ? { cwd: options.cwd } : {}),
          ...(options.env === undefined ? {} : { env: options.env }),
          shell: resolved.shell,
        }),
      );
      yield* Effect.addFinalizer(() => child.kill().pipe(Effect.ignore));
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          collectUint8StreamText({
            stream: child.stdout,
            maxBytes: options.maxStdoutBytes ?? MAX_COMMAND_OUTPUT_BYTES,
          }),
          child.stderr.pipe(
            Stream.decodeText(),
            Stream.runFold(
              () => "",
              (tail, text) => `${tail}${text}`.slice(-MAX_COMMAND_ERROR_TAIL_CHARS),
            ),
          ),
          child.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      if (Number(exitCode) !== 0) {
        return yield* new AcpRegistryError({
          reason: "install_failed",
          detail: `ACP Registry install command '${command}' exited with code ${Number(exitCode)}: ${stderr.trim()}`,
        });
      }
      // Archive listings feed validateArchiveEntries; a truncated listing would let
      // unvalidated entries past the traversal check, so oversized output is fatal.
      if (stdout.truncated) {
        return yield* new AcpRegistryError({
          reason: options.truncatedOutputReason ?? "archive_invalid",
          detail: `ACP Registry install command '${command}' produced more output than expected.`,
        });
      }
      return stdout.text;
    });
    const scoped = collect.pipe(
      Effect.scoped,
      Effect.mapError((cause) =>
        isAcpRegistryError(cause)
          ? cause
          : new AcpRegistryError({
              reason: "install_failed",
              detail: `Could not run ACP Registry install command '${command}'.`,
              cause,
            }),
      ),
    );
    return yield* options.timeout === undefined
      ? scoped
      : scoped.pipe(
          Effect.timeoutOrElse({
            duration: options.timeout,
            orElse: () =>
              Effect.fail(
                new AcpRegistryError({
                  reason: "install_failed",
                  detail: `Timed out running ACP Registry install command '${command}'.`,
                }),
              ),
          }),
        );
  });

  const packageReceiptPath = (agentId: string, distribution: "npx" | "uvx", managerPath: string) =>
    sha256Hex(new TextEncoder().encode(`${distribution}\0${managerPath}`)).pipe(
      Effect.map((digest) =>
        path.join(packageReceiptsDirectory, `${agentId}-${digest.slice(0, 16)}.json`),
      ),
    );

  const readPackageReceipt = Effect.fn("AcpRegistryCatalog.readPackageReceipt")(function* (
    agent: AcpRegistryAgent,
    distribution: "npx" | "uvx",
    packageSpec: string,
    managerPath: string,
  ) {
    const receipt = yield* fileSystem
      .readFileString(yield* packageReceiptPath(agent.id, distribution, managerPath))
      .pipe(
        Effect.map(decodePackageInstallReceipt),
        Effect.orElseSucceed(() => Option.none()),
      );
    if (
      Option.isNone(receipt) ||
      receipt.value.agentId !== agent.id ||
      receipt.value.agentVersion !== agent.version ||
      receipt.value.distribution !== distribution ||
      receipt.value.packageSpec !== packageSpec ||
      receipt.value.managerPath !== managerPath ||
      receipt.value.binDirectory !== packageBinDirectory(agent, distribution) ||
      path.dirname(receipt.value.executablePath) !== receipt.value.binDirectory
    ) {
      return Option.none<AcpRegistryPackageInstallReceipt>();
    }
    const executableExists = yield* fileSystem
      .exists(receipt.value.executablePath)
      .pipe(Effect.orElseSucceed(() => false));
    if (!executableExists) return Option.none<AcpRegistryPackageInstallReceipt>();

    if (distribution === "npx") {
      const packageIdentity = parseNpxPackageSpec(packageSpec);
      if (receipt.value.packageRoot === undefined || receipt.value.packageVersion === undefined) {
        return Option.none<AcpRegistryPackageInstallReceipt>();
      }
      const manifest = yield* fileSystem
        .readFileString(path.join(receipt.value.packageRoot, "package.json"))
        .pipe(Effect.flatMap(decodeNpmPackageManifest), Effect.option);
      if (
        Option.isNone(manifest) ||
        manifest.value.name !== packageIdentity.name ||
        manifest.value.version !== packageIdentity.version ||
        receipt.value.packageVersion !== packageIdentity.version
      ) {
        return Option.none<AcpRegistryPackageInstallReceipt>();
      }
    }
    return receipt;
  });

  const writePackageReceipt = Effect.fn("AcpRegistryCatalog.writePackageReceipt")(
    function* (receipt: AcpRegistryPackageInstallReceipt) {
      const receiptPath = yield* packageReceiptPath(
        receipt.agentId,
        receipt.distribution,
        receipt.managerPath,
      );
      const temporaryPath = `${receiptPath}.${process.pid}.tmp`;
      yield* fileSystem.makeDirectory(packageReceiptsDirectory, { recursive: true });
      yield* fileSystem.remove(temporaryPath, { force: true });
      yield* fileSystem.writeFileString(temporaryPath, `${encodePackageInstallReceipt(receipt)}\n`);
      yield* fileSystem.remove(receiptPath, { force: true });
      yield* fileSystem.rename(temporaryPath, receiptPath);
    },
    Effect.mapError((cause) =>
      isAcpRegistryError(cause)
        ? cause
        : new AcpRegistryError({
            reason: "install_failed",
            detail: "Could not record the globally installed ACP Registry command.",
            cause,
          }),
    ),
  );

  const parsePackageManagerPath = Effect.fn("AcpRegistryCatalog.parsePackageManagerPath")(
    function* (managerPath: string, output: string) {
      const lines = output
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      if (lines.length !== 1 || !path.isAbsolute(lines[0]!)) {
        return yield* new AcpRegistryError({
          reason: "install_failed",
          detail: `ACP Registry package manager '${managerPath}' returned an invalid global path.`,
        });
      }
      return lines[0]!;
    },
  );

  const npmCommandName = (
    agent: AcpRegistryAgent,
    packageName: string,
    manifest: typeof NpmPackageManifest.Type,
  ): string | undefined => {
    const packageBaseName = packageName.split("/").pop() ?? packageName;
    if (typeof manifest.bin === "string") return packageBaseName;
    const entries = Object.entries(manifest.bin).toSorted(([left], [right]) =>
      compareText(left, right),
    );
    if (entries.length === 1) return entries[0]![0];
    if (manifest.bin[packageBaseName] !== undefined) return packageBaseName;
    if (manifest.bin[agent.id] !== undefined) return agent.id;
    return new Set(entries.map(([, commandPath]) => commandPath)).size === 1
      ? entries[0]?.[0]
      : undefined;
  };

  const discoverNpmGlobalPackage = Effect.fn("AcpRegistryCatalog.discoverNpmGlobalPackage")(
    function* (
      agent: AcpRegistryAgent,
      packageSpec: string,
      managerPath: string,
      managedPrefix: string,
      environment: NodeJS.ProcessEnv,
    ) {
      const packageIdentity = parseNpxPackageSpec(packageSpec);
      const commandOptions = {
        env: environment,
        timeout: PACKAGE_QUERY_TIMEOUT,
        truncatedOutputReason: "install_failed" as const,
      } as const;
      const prefixArgs = ["--prefix", managedPrefix];
      const globalRoot = yield* runCommand(
        managerPath,
        ["root", "--global", ...prefixArgs],
        commandOptions,
      ).pipe(Effect.flatMap((output) => parsePackageManagerPath(managerPath, output)));
      const globalPrefix = yield* runCommand(
        managerPath,
        ["prefix", "--global", ...prefixArgs],
        commandOptions,
      ).pipe(Effect.flatMap((output) => parsePackageManagerPath(managerPath, output)));
      if (!(yield* isSamePath(globalPrefix, managedPrefix))) {
        return yield* new AcpRegistryError({
          reason: "install_failed",
          detail: `'${managerPath}' reported global prefix ${globalPrefix} instead of T3's managed prefix ${managedPrefix}. It may be a shim that ignores --prefix; put a real npm first on PATH.`,
        });
      }
      const packageRoot = path.join(globalRoot, ...packageIdentity.name.split("/"));
      const manifestPath = path.join(packageRoot, "package.json");
      const manifestInfo = yield* fileSystem.stat(manifestPath).pipe(Effect.option);
      if (Option.isNone(manifestInfo) || manifestInfo.value.size > MAX_PACKAGE_MANIFEST_BYTES) {
        return Option.none<AcpRegistryPackageInstallReceipt>();
      }
      const manifest = yield* fileSystem
        .readFileString(manifestPath)
        .pipe(Effect.flatMap(decodeNpmPackageManifest), Effect.option);
      if (
        Option.isNone(manifest) ||
        manifest.value.name !== packageIdentity.name ||
        manifest.value.version !== packageIdentity.version
      ) {
        return Option.none<AcpRegistryPackageInstallReceipt>();
      }
      const commandName = npmCommandName(agent, packageIdentity.name, manifest.value);
      if (commandName === undefined) return Option.none<AcpRegistryPackageInstallReceipt>();
      const binDirectory = platform === "win32" ? globalPrefix : path.join(globalPrefix, "bin");
      const executablePath = resolveExecutable(
        path.join(binDirectory, commandName),
        platform,
        environment,
      );
      return executablePath === undefined
        ? Option.none<AcpRegistryPackageInstallReceipt>()
        : Option.some<AcpRegistryPackageInstallReceipt>({
            agentId: agent.id,
            agentVersion: agent.version,
            distribution: "npx" as const,
            packageSpec,
            managerPath,
            binDirectory,
            executablePath,
            packageRoot,
            packageVersion: manifest.value.version,
          });
    },
  );

  const discoverUvGlobalPackage = Effect.fn("AcpRegistryCatalog.discoverUvGlobalPackage")(
    function* (
      agent: AcpRegistryAgent,
      packageSpec: string,
      managerPath: string,
      environment: NodeJS.ProcessEnv,
    ) {
      const packageIdentity = parseUvxPackageSpec(packageSpec);
      const installedTools = yield* runCommand(managerPath, ["tool", "list"], {
        env: environment,
        timeout: PACKAGE_QUERY_TIMEOUT,
        truncatedOutputReason: "install_failed",
      });
      const normalizedPackageName = packageIdentity.name.toLowerCase().replace(/[._-]+/gu, "-");
      const exactVersionInstalled = installedTools.split(/\r?\n/u).some((line) => {
        const match = /^(\S+) v(\S+)(?:\s|$)/u.exec(line);
        return (
          match?.[1]?.toLowerCase().replace(/[._-]+/gu, "-") === normalizedPackageName &&
          match[2] === packageIdentity.version
        );
      });
      if (!exactVersionInstalled) return Option.none<AcpRegistryPackageInstallReceipt>();
      const binDirectory = yield* runCommand(managerPath, ["tool", "dir", "--bin"], {
        env: environment,
        timeout: PACKAGE_QUERY_TIMEOUT,
        truncatedOutputReason: "install_failed",
      }).pipe(Effect.flatMap((output) => parsePackageManagerPath(managerPath, output)));
      const commandEnvironment = withPreferredPath(environment, binDirectory, platform);
      const executablePath = packageCommandCandidates(agent, packageIdentity.name)
        .map((candidate) => resolveExecutable(candidate, platform, commandEnvironment))
        .find((candidate): candidate is string => candidate !== undefined);
      return executablePath === undefined
        ? Option.none<AcpRegistryPackageInstallReceipt>()
        : Option.some<AcpRegistryPackageInstallReceipt>({
            agentId: agent.id,
            agentVersion: agent.version,
            distribution: "uvx" as const,
            packageSpec,
            managerPath,
            binDirectory,
            executablePath,
            packageVersion: packageIdentity.version,
          });
    },
  );

  /**
   * Fetches the database part an installed release lacks because it was staged before the stage
   * did so. Such a release starts, then fails every chat, and as the newest one it is never
   * replaced. When the fetch fails the agent still starts and says itself what is missing.
   */
  const completePairedRuntime = Effect.fn("AcpRegistryCatalog.completePairedRuntime")(
    function* (receipt: AcpRegistryPackageInstallReceipt, environment: NodeJS.ProcessEnv) {
      const { name } = parseNpxPackageSpec(receipt.packageSpec);
      const runtime = npmRuntimes[name];
      if (runtime === undefined || receipt.packageRoot === undefined) return;
      const modules = path.join(receipt.packageRoot, ...name.split("/").map(() => ".."));
      const addon = path.join(modules, "better-sqlite3");
      if (
        !(yield* fileSystem.exists(path.join(addon, "package.json"))) ||
        (yield* fileSystem.exists(path.join(addon, "build/Release/better_sqlite3.node")))
      )
        return;
      const node = resolveExecutable("node", platform, environment);
      if (node === undefined) return;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-acp-native-addon-" });
      yield* runCommand(
        node,
        ["--input-type=module", "-e", npmNativeAddonScript, modules, runtime.name],
        {
          cwd,
          env: { HOME: cwd, PATH: environment.PATH, TMPDIR: cwd },
          timeout: NATIVE_ADDON_TIMEOUT,
        },
      );
    },
    Effect.scoped,
    Effect.catch((cause) =>
      Effect.logWarning("Could not fetch the database part of an installed ACP agent", { cause }),
    ),
  );

  const ensureGlobalPackage = Effect.fn("AcpRegistryCatalog.ensureGlobalPackage")(function* (
    agent: AcpRegistryAgent,
    distribution: "npx" | "uvx",
    packageSpec: string,
    environment: NodeJS.ProcessEnv,
  ) {
    const managerName = packageManagerFor(distribution)!;
    const managerPath = resolveExecutable(managerName, platform, environment);
    if (managerPath === undefined) {
      return yield* new AcpRegistryError({
        reason: "runner_unavailable",
        detail: `ACP Registry agent ${agent.id} requires '${managerName}', but it is not available on this environment's PATH.`,
      });
    }
    const receipt = yield* readPackageReceipt(agent, distribution, packageSpec, managerPath);
    if (Option.isSome(receipt) && distribution === "npx") {
      yield* completePairedRuntime(receipt.value, environment);
      return receipt.value;
    }

    const packageRoot = packageInstallRoot(agent, distribution);
    yield* fileSystem.makeDirectory(packageRoot, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new AcpRegistryError({
            reason: "install_failed",
            detail: `Could not create the managed install directory for ${agent.id}.`,
            cause,
          }),
      ),
    );
    const packageEnvironment =
      distribution === "npx"
        ? { ...withoutNpmPrefix(environment, platform), npm_config_prefix: packageRoot }
        : {
            ...environment,
            UV_TOOL_DIR: packageRoot,
            UV_TOOL_BIN_DIR: packageBinDirectory(agent, distribution),
          };
    if (Option.isSome(receipt)) {
      const installed = yield* discoverUvGlobalPackage(
        agent,
        packageSpec,
        managerPath,
        packageEnvironment,
      );
      if (Option.isSome(installed)) return installed.value;
    }

    const discover =
      distribution === "npx"
        ? () =>
            discoverNpmGlobalPackage(
              agent,
              packageSpec,
              managerPath,
              packageRoot,
              packageEnvironment,
            )
        : () => discoverUvGlobalPackage(agent, packageSpec, managerPath, packageEnvironment);
    const existing = yield* discover();
    if (Option.isSome(existing)) {
      yield* writePackageReceipt(existing.value);
      return existing.value;
    }

    const managerDirectory = yield* managerBinDirectory(managerPath);
    const installEnvironment = withPreferredPath(packageEnvironment, managerDirectory, platform);
    if (distribution === "npx") {
      yield* runCommand(
        managerPath,
        ["install", "--global", packageSpec, "--prefix", packageRoot],
        {
          env: installEnvironment,
          timeout: PACKAGE_INSTALL_TIMEOUT,
          truncatedOutputReason: "install_failed",
        },
      );
    } else {
      yield* runCommand(managerPath, ["tool", "install", "--force", packageSpec], {
        env: installEnvironment,
        timeout: PACKAGE_INSTALL_TIMEOUT,
        truncatedOutputReason: "install_failed",
      });
    }

    if (distribution === "npx") {
      const installed = yield* discoverNpmGlobalPackage(
        agent,
        packageSpec,
        managerPath,
        packageRoot,
        packageEnvironment,
      );
      if (Option.isNone(installed)) {
        return yield* new AcpRegistryError({
          reason: "install_failed",
          detail: `ACP Registry installed ${packageSpec}, but could not resolve its global command.`,
        });
      }
      yield* writePackageReceipt(installed.value);
      return installed.value;
    }

    const installed = yield* discoverUvGlobalPackage(
      agent,
      packageSpec,
      managerPath,
      packageEnvironment,
    );
    if (Option.isNone(installed)) {
      return yield* new AcpRegistryError({
        reason: "install_failed",
        detail: `ACP Registry installed ${packageSpec}, but could not resolve its global command.`,
      });
    }
    yield* writePackageReceipt(installed.value);
    return installed.value;
  });

  const acquireInstallLock = Effect.fn("AcpRegistryCatalog.acquireInstallLock")(function* (
    lockPath: string,
  ) {
    for (let attempt = 0; attempt < INSTALL_LOCK_RETRY_COUNT; attempt += 1) {
      const acquired = yield* Effect.acquireRelease(
        fileSystem.writeFileString(lockPath, "", { flag: "wx" }),
        () => fileSystem.remove(lockPath, { force: true }).pipe(Effect.ignore),
      ).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          isAlreadyExists(error) ? Effect.succeed(false) : Effect.fail(error),
        ),
      );
      if (acquired) {
        // A download holds the lock far past its stale age. Keep it fresh so another
        // process never takes a live install's lock and replaces its tree.
        yield* Effect.sleep(INSTALL_LOCK_REFRESH).pipe(
          Effect.andThen(Clock.currentTimeMillis),
          Effect.flatMap((now) =>
            // @effect-diagnostics-next-line globalDate:off -- utimes takes JS Date values.
            fileSystem.utimes(lockPath, new Date(now), new Date(now)),
          ),
          Effect.ignore,
          Effect.forever,
          Effect.forkScoped,
        );
        return;
      }
      const now = yield* Clock.currentTimeMillis;
      const lockInfo = yield* fileSystem.stat(lockPath).pipe(Effect.option);
      const mtime = Option.flatMap(lockInfo, (info) => info.mtime);
      if (Option.isSome(mtime) && now - mtime.value.getTime() > INSTALL_LOCK_STALE_MS) {
        yield* fileSystem.remove(lockPath, { force: true });
        continue;
      }
      yield* Effect.sleep(INSTALL_LOCK_RETRY_DELAY);
    }
    return yield* new AcpRegistryError({
      reason: "install_failed",
      detail: `Timed out waiting for ACP Registry install lock ${lockPath}.`,
    });
  });

  const assertExecutableInRoot = Effect.fn("AcpRegistryCatalog.assertExecutableInRoot")(function* (
    root: string,
    executablePath: string,
    options?: { readonly makeExecutable?: boolean },
  ) {
    const rootRealPath = yield* fileSystem.realPath(root);
    const executableRealPath = yield* fileSystem.realPath(executablePath);
    const relative = path.relative(rootRealPath, executableRealPath);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      return yield* new AcpRegistryError({
        reason: "archive_invalid",
        detail: "ACP Registry archive command resolves outside its installation directory.",
      });
    }
    // chmod follows symlinks, so only change the mode once the real path is known to be inside.
    if (options?.makeExecutable && platform !== "win32") {
      yield* fileSystem.chmod(executableRealPath, 0o755);
    }
    const info = yield* fileSystem.stat(executableRealPath);
    const hasExecutableMode = platform === "win32" || (info.mode & 0o111) !== 0;
    if (info.type !== "File" || !hasExecutableMode) {
      return yield* new AcpRegistryError({
        reason: "archive_invalid",
        detail: "ACP Registry archive command is not a regular executable file.",
      });
    }
    return executableRealPath;
  });

  const binaryPaths = (agent: AcpRegistryAgent, target: typeof AcpRegistryBinaryTarget.Type) => {
    const commandSegments = normalizeRegistryCommandPath(target.cmd);
    const matchedPlatformTarget =
      resolveAcpRegistryPlatformTargetCandidates(platformTarget).find(
        (candidate) => agent.distribution.binary?.[candidate] === target,
      ) ?? platformTarget;
    if (matchedPlatformTarget === undefined || commandSegments === undefined) return undefined;
    const installRoot = path.join(agentInstallRoot(agent), matchedPlatformTarget);
    return {
      commandSegments,
      installRoot,
      platformTarget: matchedPlatformTarget,
      executablePath: path.join(installRoot, ...commandSegments),
    };
  };

  const installBinary = Effect.fn("AcpRegistryCatalog.installBinary")(function* (
    agent: AcpRegistryAgent,
    target: typeof AcpRegistryBinaryTarget.Type,
  ) {
    if (platformTarget === undefined) {
      return yield* new AcpRegistryError({
        reason: "unsupported_platform",
        detail: `ACP Registry does not support platform ${platform}-${architecture}.`,
      });
    }
    const paths = binaryPaths(agent, target);
    if (paths === undefined) {
      return yield* new AcpRegistryError({
        reason: "archive_invalid",
        detail: `ACP Registry agent ${agent.id} declares an unsafe command path '${target.cmd}'.`,
      });
    }
    const { commandSegments, installRoot, executablePath } = paths;
    if (yield* fileSystem.exists(executablePath).pipe(Effect.orElseSucceed(() => false))) {
      return yield* assertExecutableInRoot(installRoot, executablePath).pipe(
        Effect.mapError((cause) =>
          isAcpRegistryError(cause)
            ? cause
            : new AcpRegistryError({
                reason: "install_failed",
                detail: `Could not validate cached ACP Registry agent ${agent.id}.`,
                cause,
              }),
        ),
      );
    }

    yield* fileSystem.makeDirectory(path.dirname(installRoot), { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new AcpRegistryError({
            reason: "install_failed",
            detail: `Could not create ACP Registry cache for ${agent.id}.`,
            cause,
          }),
      ),
    );
    const lockPath = `${installRoot}.lock`;
    return yield* Effect.gen(function* () {
      yield* acquireInstallLock(lockPath).pipe(
        Effect.mapError((cause) =>
          isAcpRegistryError(cause)
            ? cause
            : new AcpRegistryError({
                reason: "install_failed",
                detail: `Could not acquire install lock for ACP Registry agent ${agent.id}.`,
                cause,
              }),
        ),
      );
      if (yield* fileSystem.exists(executablePath).pipe(Effect.orElseSucceed(() => false))) {
        return yield* assertExecutableInRoot(installRoot, executablePath);
      }
      const temporaryRoot = yield* fileSystem.makeTempDirectoryScoped({
        directory: path.dirname(installRoot),
        prefix: `.${agent.id}-install-`,
      });
      const extractionRoot = path.join(temporaryRoot, "extracted");
      yield* fileSystem.makeDirectory(extractionRoot, { recursive: true });
      const kind = archiveKind(target.archive);
      const archivePath = path.join(temporaryRoot, archiveFileName(kind));
      const response = yield* httpClient.execute(HttpClientRequest.get(target.archive)).pipe(
        Effect.flatMap(HttpClientResponse.filterStatusOk),
        Effect.mapError(
          (cause) =>
            new AcpRegistryError({
              reason: "download_failed",
              detail: `Could not download ACP Registry agent ${agent.id} ${agent.version}.`,
              cause,
            }),
        ),
        Effect.timeoutOrElse({
          duration: ARCHIVE_REQUEST_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new AcpRegistryError({
                reason: "download_failed",
                detail: `Timed out downloading ACP Registry agent ${agent.id} ${agent.version}.`,
              }),
            ),
        }),
      );
      // Hash while streaming: archives can be up to MAX_ARCHIVE_BYTES, and
      // Effect's Crypto only digests a whole buffer.
      const hash = sha256.create();
      let downloadedBytes = 0;
      yield* response.stream.pipe(
        Stream.tap((chunk) => {
          if (downloadedBytes + chunk.byteLength > MAX_ARCHIVE_BYTES) {
            return Effect.fail(
              new AcpRegistryError({
                reason: "archive_invalid",
                detail: `ACP Registry agent ${agent.id} archive exceeds ${MAX_ARCHIVE_BYTES} bytes.`,
              }),
            );
          }
          downloadedBytes += chunk.byteLength;
          hash.update(chunk);
          return Effect.void;
        }),
        Stream.run(fileSystem.sink(archivePath)),
        Effect.mapError((cause) =>
          isAcpRegistryError(cause)
            ? cause
            : new AcpRegistryError({
                reason: "download_failed",
                detail: `Could not save ACP Registry agent ${agent.id} ${agent.version}.`,
                cause,
              }),
        ),
        Effect.timeoutOrElse({
          duration: ARCHIVE_REQUEST_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new AcpRegistryError({
                reason: "download_failed",
                detail: `Timed out reading ACP Registry agent ${agent.id} download.`,
              }),
            ),
        }),
      );
      if (target.sha256 !== undefined) {
        const actual = Hex.encode(hash.digest());
        if (actual !== target.sha256.toLowerCase()) {
          return yield* new AcpRegistryError({
            reason: "checksum_mismatch",
            detail: `ACP Registry agent ${agent.id} download did not match its declared SHA-256.`,
          });
        }
      }

      if (kind === "raw") {
        const targetPath = path.join(extractionRoot, ...commandSegments);
        yield* fileSystem.makeDirectory(path.dirname(targetPath), { recursive: true });
        yield* fileSystem.rename(archivePath, targetPath);
      } else {
        // The new Windows ARM fallback must extract x64 ZIPs even when Git's GNU tar wins PATH.
        // Keep archive selection for existing native distributions unchanged in this PR.
        const tarCommand =
          platformTarget === "windows-aarch64" &&
          paths.platformTarget === "windows-x86_64" &&
          kind === "zip"
            ? cliArchiveTarCommand(platform, hostEnvironment)
            : "tar";
        const listArgs =
          kind === "tar_gz"
            ? ["-tzf", archivePath]
            : kind === "tar_bz2"
              ? ["-tjf", archivePath]
              : platform === "win32"
                ? ["-tf", archivePath]
                : undefined;
        const listingOptions = { maxStdoutBytes: MAX_ARCHIVE_LISTING_BYTES };
        const entries =
          listArgs === undefined
            ? yield* runCommand("unzip", ["-Z1", archivePath], listingOptions)
            : yield* runCommand(tarCommand, listArgs, listingOptions);
        if (!validateArchiveEntries(entries)) {
          return yield* new AcpRegistryError({
            reason: "archive_invalid",
            detail: `ACP Registry agent ${agent.id} archive contains an unsafe path.`,
          });
        }
        if (kind === "zip" && platform !== "win32") {
          yield* runCommand("unzip", ["-q", archivePath, "-d", extractionRoot]);
        } else {
          const extractFlag = kind === "tar_gz" ? "-xzf" : kind === "tar_bz2" ? "-xjf" : "-xf";
          yield* runCommand(tarCommand, [extractFlag, archivePath, "-C", extractionRoot]);
        }
      }

      const stagedExecutable = path.join(extractionRoot, ...commandSegments);
      if (!(yield* fileSystem.exists(stagedExecutable).pipe(Effect.orElseSucceed(() => false)))) {
        return yield* new AcpRegistryError({
          reason: "archive_invalid",
          detail: `ACP Registry archive for ${agent.id} did not contain '${target.cmd}'.`,
        });
      }
      yield* assertExecutableInRoot(extractionRoot, stagedExecutable, { makeExecutable: true });
      yield* fileSystem.remove(installRoot, { recursive: true, force: true });
      yield* fileSystem.rename(extractionRoot, installRoot);
      return yield* assertExecutableInRoot(installRoot, executablePath);
    }).pipe(
      Effect.scoped,
      Effect.mapError((cause) =>
        isAcpRegistryError(cause)
          ? cause
          : new AcpRegistryError({
              reason: "install_failed",
              detail: `Could not install ACP Registry agent ${agent.id}.`,
              cause,
            }),
      ),
    );
  });

  const findAgent = Effect.fn("AcpRegistryCatalog.findAgent")(function* (
    registry: AcpRegistryIndex,
    agentId: string,
  ) {
    const agent = registry.agents.find((candidate) => candidate.id === agentId.trim());
    if (agent === undefined) {
      return yield* new AcpRegistryError({
        reason: "agent_not_found",
        detail: `ACP Registry does not contain agent '${agentId.trim()}'.`,
      });
    }
    return agent;
  });

  const compatibleDistribution = Effect.fn("AcpRegistryCatalog.compatibleDistribution")(function* (
    agent: AcpRegistryAgent,
    preference: AcpRegistryDistributionPreference,
  ) {
    const distribution = resolveAcpRegistryDistribution({
      agent,
      preference,
      platformTarget,
    });
    if (distribution === undefined) {
      return yield* new AcpRegistryError({
        reason: platformTarget === undefined ? "unsupported_platform" : "unsupported_distribution",
        detail: `ACP Registry agent ${agent.id} has no ${preference === "auto" ? "compatible" : preference} distribution for ${platform}-${architecture}.`,
      });
    }
    return distribution;
  });

  const search: AcpRegistryCatalog["Service"]["search"] = (input) =>
    Effect.gen(function* () {
      const registry = yield* recentRegistry();
      const ranked = registry.agents.flatMap((agent) => {
        const distribution = resolveAcpRegistryDistribution({
          agent,
          preference: "auto",
          platformTarget,
        });
        const rank = searchRank(agent, input.query);
        const packageManager =
          distribution === undefined ? undefined : packageManagerFor(distribution.kind);
        const packageManagerAvailable =
          packageManager === undefined ||
          resolveExecutable(packageManager, platform, hostEnvironment) !== undefined;
        return distribution === undefined || rank === undefined || !packageManagerAvailable
          ? []
          : [{ agent, distribution, rank }];
      });
      ranked.sort(
        (left, right) =>
          left.rank - right.rank ||
          compareText(left.agent.name.toLowerCase(), right.agent.name.toLowerCase()) ||
          compareText(left.agent.id, right.agent.id),
      );
      const limit = input.limit ?? DEFAULT_SEARCH_LIMIT;
      return {
        agents: ranked.slice(0, limit).map(({ agent, distribution }) => ({
          id: agent.id,
          name: agent.name,
          version: agent.version,
          description: agent.description,
          authors: agent.authors ?? [],
          license: agent.license ?? null,
          website: agent.website ?? null,
          repository: agent.repository ?? null,
          icon: agent.icon ?? null,
          distribution: distribution.kind,
          integrity:
            distribution.kind === "binary" && distribution.binaryTarget?.sha256 !== undefined
              ? "sha256"
              : "registry",
        })),
      } satisfies AcpRegistrySearchResult;
    });

  const prepare: AcpRegistryCatalog["Service"]["prepare"] = (input) =>
    Effect.gen(function* () {
      const registry = yield* refreshRegistry();
      const agent = yield* findAgent(registry, input.agentId);
      const distribution = yield* compatibleDistribution(agent, "auto");
      yield* withInstallPermit(agent.id)(
        Effect.gen(function* () {
          if (distribution.kind === "binary") {
            // Only an explicit command override opts into a PATH installation.
            yield* installBinary(agent, distribution.binaryTarget!);
            yield* reservePreparedBinary(agent.id);
          } else {
            yield* ensureGlobalPackage(
              agent,
              distribution.kind,
              distribution.packageName!,
              hostEnvironment,
            );
          }
          yield* saveActiveAgent(agent);
          yield* pruneAgent(agent.id);
        }),
      );
      return {
        agentId: agent.id,
        version: agent.version,
        distribution: distribution.kind,
        prepared: true,
      } satisfies AcpRegistryPrepareResult;
    });

  const validateLocalExecutable = (command: string) =>
    platform === "win32" && /\.(?:cmd|bat)$/iu.test(command)
      ? Effect.fail(
          new AcpRegistryError({
            reason: "runner_unavailable",
            detail:
              "Local ACP commands launch without a shell. For a Windows batch wrapper, configure the underlying executable (for example node.exe) and pass the script path as an argument.",
          }),
        )
      : Effect.void;

  const inspect: AcpRegistryCatalog["Service"]["inspect"] = (settings, environment) =>
    Effect.gen(function* () {
      if (settings.source === "local") {
        const command = settings.commandPath.trim();
        if (!command) return { status: "unconfigured" } as const;
        const executable = resolveExecutable(command, platform, environment ?? hostEnvironment);
        if (executable !== undefined) yield* validateLocalExecutable(executable);
        return executable === undefined
          ? ({
              status: "missing_runner",
              version: null,
              distribution: "local",
            } as const)
          : ({ status: "ready", agentId: command, version: null, distribution: "local" } as const);
      }
      const agentId = settings.agentId.trim();
      if (agentId.length === 0) return { status: "unconfigured" } as const;
      const commandOverride = settings.commandPath.trim();
      const active = yield* readActiveAgent(agentId);
      // A CLI already on disk can be used without preparing the managed agent.
      // Load its registry arguments when this environment has no cached index yet.
      const agent = Option.isSome(active)
        ? active.value
        : (yield* commandOverride ? loadRegistry() : loadCachedRegistry()).agents.find(
            (candidate) => candidate.id === agentId,
          );
      if (agent === undefined) return { status: "not_found", agentId } as const;
      const documentationUrl = agent.website ?? agent.repository;
      const distribution = resolveAcpRegistryDistribution({
        agent,
        preference: settings.distribution,
        platformTarget,
      });
      if (distribution === undefined) {
        return { status: "unsupported", agentId, version: agent.version } as const;
      }

      if (commandOverride.length > 0) {
        const available =
          resolveExecutable(commandOverride, platform, environment ?? hostEnvironment) !==
          undefined;
        return available
          ? ({
              status: "ready",
              agentId,
              // The catalog version does not describe an overridden executable.
              version: null,
              distribution: distribution.kind,
              ...(documentationUrl ? { documentationUrl } : {}),
            } as const)
          : ({
              status: "missing_runner",
              agentId,
              version: agent.version,
              distribution: distribution.kind,
              runner: commandOverride,
            } as const);
      }

      if (distribution.kind === "binary") {
        return yield* withInstallPermit(agent.id)(
          Effect.gen(function* () {
            const paths = binaryPaths(agent, distribution.binaryTarget!);
            if (paths === undefined) {
              return { status: "unsupported", agentId, version: agent.version } as const;
            }
            yield* consumePreparedBinaryReservation(agent.id);
            const exists = yield* fileSystem
              .exists(paths.executablePath)
              .pipe(Effect.orElseSucceed(() => false));
            if (!exists) {
              return {
                status: "unprepared",
                agentId,
                version: agent.version,
                distribution: "binary",
              } as const;
            }
            yield* assertExecutableInRoot(paths.installRoot, paths.executablePath).pipe(
              Effect.mapError((cause) =>
                isAcpRegistryError(cause)
                  ? cause
                  : new AcpRegistryError({
                      reason: "install_failed",
                      detail: `Could not validate cached ACP Registry agent ${agent.id}.`,
                      cause,
                    }),
              ),
            );
            return {
              status: "ready",
              agentId,
              version: agent.version,
              distribution: "binary",
              ...(documentationUrl ? { documentationUrl } : {}),
            } as const;
          }),
        );
      }

      const runner = packageManagerFor(distribution.kind)!;
      const available =
        resolveExecutable(runner, platform, environment ?? hostEnvironment) !== undefined;
      return available
        ? ({
            status: "ready",
            agentId,
            version: agent.version,
            distribution: distribution.kind,
            ...(documentationUrl ? { documentationUrl } : {}),
          } as const)
        : ({
            status: "missing_runner",
            agentId,
            version: agent.version,
            distribution: distribution.kind,
            runner,
          } as const);
    });

  // Devin's CLI repoints its `current` link before the new version has finished unpacking, so
  // its launcher is a dangling link for a minute or two (seen 2026-11-27, about 3 minutes).
  const isDanglingLink = Effect.fn("AcpRegistryCatalog.isDanglingLink")(function* (file: string) {
    const link = yield* fileSystem.readLink(file).pipe(Effect.option);
    if (Option.isNone(link)) return false;
    return !(yield* fileSystem.exists(file).pipe(Effect.orElseSucceed(() => false)));
  });
  const resolveThroughSelfUpdate = Effect.fn("AcpRegistryCatalog.resolveThroughSelfUpdate")(
    function* (executable: string, environment: NodeJS.ProcessEnv, wait: boolean) {
      const found = resolveExecutable(executable, platform, environment);
      if (found !== undefined || !wait) return found;
      const candidates = path.isAbsolute(executable)
        ? [executable]
        : (environment.PATH ?? "")
            .split(platform === "win32" ? ";" : ":")
            .filter((directory) => directory.length > 0)
            .map((directory) => path.join(directory, executable));
      for (let attempt = 0; attempt < SELF_UPDATE_WAIT_ATTEMPTS; attempt++) {
        let updating = false;
        for (const candidate of candidates) updating ||= yield* isDanglingLink(candidate);
        if (!updating) return undefined;
        yield* Effect.sleep(SELF_UPDATE_POLL);
        const ready = resolveExecutable(executable, platform, environment);
        if (ready !== undefined) return ready;
      }
      return undefined;
    },
  );

  const resolveLauncher: AcpRegistryCatalog["Service"]["resolve"] = (
    settings,
    cwd,
    environment,
    options,
  ) =>
    Effect.gen(function* () {
      const waitForSelfUpdate = options?.waitForSelfUpdate === true;
      if (settings.source === "local") {
        const executable = settings.commandPath.trim();
        if (!executable) {
          return yield* new AcpRegistryError({
            reason: "agent_not_configured",
            detail: "Local ACP provider requires an executable.",
          });
        }
        const env = environment ?? hostEnvironment;
        const command = yield* resolveThroughSelfUpdate(executable, env, waitForSelfUpdate);
        if (command === undefined) {
          return yield* new AcpRegistryError({
            reason: "runner_unavailable",
            detail: "Local ACP executable is not available on this environment's PATH.",
          });
        }
        yield* validateLocalExecutable(command);
        // Paired remote sessions run the managed Qwen as this exact local command.
        const managedQwen =
          platform !== "win32" &&
          settings.agentId.trim() === "qwen-code" &&
          remoteManagedQwen !== undefined &&
          executable === remoteManagedQwen;
        return {
          distribution: "local",
          spawn: {
            command,
            args: settings.commandArgs,
            cwd,
            env: managedQwen ? yield* pinManagedQwen(env, command) : env,
            shell: false,
          },
        } satisfies ResolvedAcpRegistryAgent;
      }
      const agentId = settings.agentId.trim();
      if (agentId.length === 0) {
        return yield* new AcpRegistryError({
          reason: "agent_not_configured",
          detail: "ACP Registry provider requires a registry agent ID.",
        });
      }
      return yield* withInstallPermit(agentId)(
        Effect.gen(function* () {
          const registry = yield* loadRegistry();
          const active = yield* readActiveAgent(agentId);
          const agent = Option.isSome(active) ? active.value : yield* findAgent(registry, agentId);
          const distribution = yield* compatibleDistribution(agent, settings.distribution);

          let command: string;
          let args: ReadonlyArray<string>;
          let commandBinDirectory: string | undefined;
          const effectiveEnvironment = environment ?? hostEnvironment;
          const commandOverride = settings.commandPath.trim();
          if (commandOverride.length > 0) {
            const resolvedOverride = yield* resolveThroughSelfUpdate(
              commandOverride,
              effectiveEnvironment,
              waitForSelfUpdate,
            );
            if (resolvedOverride === undefined) {
              return yield* new AcpRegistryError({
                reason: "runner_unavailable",
                detail: `ACP Registry agent ${agent.id} requires '${commandOverride}', but it is not available on this provider instance's PATH.`,
              });
            }
            command = resolvedOverride;
            args = distribution.args;
          } else if (distribution.kind === "npx" || distribution.kind === "uvx") {
            const installed = yield* ensureGlobalPackage(
              agent,
              distribution.kind,
              distribution.packageName!,
              effectiveEnvironment,
            );
            command = installed.executablePath;
            args = distribution.args;
            commandBinDirectory = installed.binDirectory;
          } else {
            const target = distribution.binaryTarget!;
            command = yield* installBinary(agent, target);
            yield* consumePreparedBinaryReservation(agent.id);
            args = distribution.args;
          }

          if (!commandOverride) {
            if (Option.isNone(active)) {
              yield* saveActiveAgent(agent);
              yield* pruneAgent(agent.id);
            }
            // Hold the exact release from resolution until the provider's runtime
            // stops, even when a shell wrapper or interpreter changes its argv.
            yield* leaseInstall(agent);
          }

          const baseSpawnEnvironment = {
            ...effectiveEnvironment,
            ...distribution.env,
          };
          // The official ACP wrapper forwards its environment to the Claude Agent SDK.
          const claudeEnvironment =
            !commandOverride &&
            agent.id === "claude-acp" &&
            agent.repository === "https://github.com/agentclientprotocol/claude-agent-acp"
              ? withAnthropicClaudeOutputLimit(baseSpawnEnvironment)
              : baseSpawnEnvironment;
          const commandEnvironment =
            commandBinDirectory === undefined
              ? claudeEnvironment
              : withPreferredPath(claudeEnvironment, commandBinDirectory, platform);
          // Only SSHCode's own Qwen releases: never a custom or standalone command.
          const managedQwen =
            agent.id === "qwen-code" &&
            platform !== "win32" &&
            (commandOverride.length > 0
              ? commandOverride === remoteManagedQwen
              : distribution.kind === "npx");
          const spawnEnvironment = managedQwen
            ? yield* pinManagedQwen(commandEnvironment, command)
            : commandEnvironment;

          return {
            agent,
            distribution: distribution.kind,
            spawn: {
              command,
              args,
              cwd,
              env: spawnEnvironment,
            },
          } satisfies ResolvedAcpRegistryAgent;
        }),
      );
    });

  /** A launcher small enough to be a script, by its real path. Missing or binary is undefined. */
  const readLauncherScript = (command: string) =>
    Effect.gen(function* () {
      const file = yield* fileSystem.realPath(command);
      const info = yield* fileSystem.stat(file);
      if (info.type !== "File" || Number(info.size) > 4096) return undefined;
      return { file, script: yield* fileSystem.readFileString(file) };
    }).pipe(Effect.orElseSucceed(() => undefined));

  // Both local and registry commands go through this path, including resumed
  // sessions and symlinks selected by the harness updater. Vibe is recognized by
  // what launches, so a local or renamed agent gets the same config.toml protection.
  const resolve: AcpRegistryCatalog["Service"]["resolve"] = (settings, cwd, environment, options) =>
    Effect.gen(function* () {
      const resolved = yield* resolveLauncher(settings, cwd, environment, options);
      const launcher = resolved.spawn;
      const vibe =
        settings.agentId.trim() === VIBE_AGENT_ID ||
        resolved.agent?.id === VIBE_AGENT_ID ||
        (resolved.distribution === "uvx" &&
          isVibePackageSpec(resolved.agent?.distribution.uvx?.package)) ||
        namesVibeLaunch(launcher.command, launcher.args);
      const launcherScript = yield* readLauncherScript(launcher.command);
      if (!vibe && !(launcherScript && scriptStartsVibe(launcherScript.script))) return resolved;
      const unavailable = () =>
        new AcpRegistryError({
          reason: "runner_unavailable",
          detail: "Use the managed Vibe Python launcher so SSHCode can protect config.toml.",
        });
      if (launcherScript === undefined) return yield* unavailable();
      const launch = yield* Effect.try({
        try: () => vibeSessionLaunch(launcherScript.file, launcherScript.script, launcher.args),
        catch: unavailable,
      });
      return {
        ...resolved,
        launcher,
        spawn: { ...launcher, ...launch },
        vibeSession: true,
      } satisfies ResolvedAcpRegistryAgent;
    });

  const maintenance: AcpRegistryCatalog["Service"]["maintenance"] = (settings, environment) =>
    Effect.gen(function* () {
      const manual: ProviderMaintenanceCapabilities = {
        provider: ProviderDriverKind.make("acpRegistry"),
        packageName: null,
        update: null,
        latestVersion: null,
      };
      // Overrides (including patched Kimi launchers) do not run registry binaries.
      if (
        !settings.enabled ||
        settings.source === "local" ||
        settings.commandPath.trim() ||
        !settings.agentId.trim()
      )
        return manual;
      const registry = yield* loadRegistry();
      const current = yield* withInstallPermit(settings.agentId)(
        Effect.gen(function* () {
          const selected = yield* selectedAgent(registry, settings.agentId);
          // Preserve the inode that identifies a checked release and its Undo.
          if (Option.isNone(yield* readActiveAgent(selected.id))) yield* saveActiveAgent(selected);
          return selected;
        }),
      );
      const refreshed = yield* refreshRegistry();
      const latest = yield* findAgent(refreshed, settings.agentId);
      const distribution = resolveAcpRegistryDistribution({
        agent: latest,
        preference: settings.distribution,
        platformTarget,
      });
      const latestVersion = latest.version;
      if (!distribution)
        return {
          ...manual,
          latestVersion,
          manualUpdateCommand:
            latest.website ?? latest.repository ?? "Review this agent in ACP Registry settings.",
        };
      let checkedSource: ReadonlyArray<ProviderSourceCheck> = [];
      const update = Effect.gen(function* () {
        checkedSource = [];
        // Re-read official metadata at click time.
        const next = yield* findAgent(yield* refreshRegistry(), settings.agentId);
        if (next.version !== latestVersion)
          return yield* new AcpRegistryError({
            reason: "install_failed",
            detail: "This release changed. Check for updates again.",
          });
        const selected = yield* compatibleDistribution(next, settings.distribution);
        // A verified npm release this attempt published but has not selected.
        let published: string | undefined;
        yield* withInstallPermit(settings.agentId)(
          Effect.gen(function* () {
            const active = yield* readActiveAgent(next.id);
            const installedVersion = Option.isSome(active) ? active.value.version : current.version;
            if (compareSemverVersions(installedVersion, next.version) >= 0) return;
            let command: string;
            let commandBinDirectory: string | undefined;
            const pinned = pairedNpmAgent(next.id);
            if (pinned && platform !== "win32") {
              // Neither a registry edit nor a cached older distribution can
              // turn an approved package update into an arbitrary new runner.
              const refuse = () =>
                new AcpRegistryError({
                  reason: "install_failed",
                  detail:
                    "Could not verify the npm publisher, repository and package for this release.",
                });
              const prior = Option.isSome(active) ? active.value : current;
              const env = environment ?? hostEnvironment;
              const manager = resolveExecutable("npm", platform, env);
              const node = resolveExecutable("node", platform, env);
              if (
                !manager ||
                !node ||
                selected.kind !== "npx" ||
                !selected.packageName ||
                selected.packageName !== pinned.name + "@" + next.version ||
                prior.distribution.npx?.package !== pinned.name + "@" + prior.version ||
                next.repository !== prior.repository ||
                !onlyDropsArguments(
                  next.distribution.npx?.args ?? [],
                  prior.distribution.npx?.args ?? [],
                ) ||
                !Equal.equals(next.distribution.npx?.env ?? {}, prior.distribution.npx?.env ?? {})
              )
                return yield* refuse();
              const root = packageInstallRoot(next, "npx");
              const stage = Effect.gen(function* () {
                yield* fileSystem.makeDirectory(path.dirname(root), {
                  recursive: true,
                  mode: 0o700,
                });
                const cwd = yield* fileSystem.makeTempDirectoryScoped({
                  directory: path.dirname(root),
                  prefix: ".verify-",
                });
                return yield* runCommand(
                  node,
                  [
                    "--input-type=module",
                    "-e",
                    verifiedNpmStage(input.npmTrustScript),
                    manager,
                    pinned.name,
                    pinned.bin,
                    next.version,
                    prior.version,
                    packageInstallRoot(prior, "npx"),
                    root,
                  ],
                  {
                    cwd,
                    env: { HOME: cwd, PATH: env.PATH, TMPDIR: cwd },
                    timeout: PACKAGE_INSTALL_TIMEOUT,
                    maxStdoutBytes: 32,
                  },
                );
              });
              const proof = yield* stage.pipe(Effect.scoped, Effect.mapError(refuse));
              // The stage only renames into an absent or empty root, so it is ours now.
              published = root;
              if (proof !== "provenance" && proof !== "npm") return yield* refuse();
              checkedSource = [proof];
              const installed = yield* discoverNpmGlobalPackage(
                next,
                selected.packageName,
                manager,
                root,
                {
                  ...withoutNpmPrefix(env, platform),
                  npm_config_prefix: root,
                },
              );
              if (Option.isNone(installed)) return yield* refuse();
              yield* writePackageReceipt(installed.value);
              command = installed.value.executablePath;
              commandBinDirectory = installed.value.binDirectory;
            } else if (selected.kind === "binary") {
              if (!selected.binaryTarget?.sha256)
                return yield* new AcpRegistryError({
                  reason: "install_failed",
                  detail: "This registry release has no SHA-256 checksum. Update it manually.",
                });
              command = yield* installBinary(next, selected.binaryTarget);
            } else {
              const installed = yield* ensureGlobalPackage(
                next,
                selected.kind,
                selected.packageName!,
                environment ?? hostEnvironment,
              );
              command = installed.executablePath;
              commandBinDirectory = installed.binDirectory;
            }
            const baseEnv = { ...(environment ?? hostEnvironment), ...selected.env };
            const cleanEnv = Object.fromEntries(
              Object.entries(baseEnv).filter(
                ([key]) => !key.toUpperCase().startsWith("T3_ACP_MCP_"),
              ),
            );
            const commandEnv = commandBinDirectory
              ? withPreferredPath(cleanEnv, commandBinDirectory, platform)
              : cleanEnv;
            const spawn = {
              command,
              args: selected.args,
              env:
                pinned && platform !== "win32" && next.id === "qwen-code"
                  ? yield* pinManagedQwen(commandEnv, command)
                  : commandEnv,
              extendEnv: false,
            };
            if (input.validateUpdate) {
              yield* input.validateUpdate(spawn);
            } else {
              yield* Effect.gen(function* () {
                const cwd = yield* fileSystem.makeTempDirectoryScoped({
                  prefix: "t3-acp-update-check-",
                });
                const runtime = yield* AcpSessionRuntime.make({
                  spawn: { ...spawn, cwd },
                  cwd,
                  clientInfo: { name: "t3-code-provider-update", version: "0.0.0" },
                  clientCapabilities: {
                    fs: { readTextFile: false, writeTextFile: false },
                    terminal: false,
                  },
                });
                yield* runtime.initialize();
              }).pipe(
                Effect.scoped,
                Effect.timeout("60 seconds"),
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Effect.provideService(Crypto.Crypto, crypto),
                Effect.mapError(
                  (cause) =>
                    new AcpRegistryError({
                      reason: "install_failed",
                      detail:
                        "The updated ACP agent could not start. The previous release is still selected.",
                      cause,
                    }),
                ),
              );
            }
            yield* saveActiveAgent(next);
            yield* pruneAgent(next.id);
          }).pipe(
            // The previous release stays selected. Removing only this attempt's
            // unselected copy lets the same release be staged again.
            Effect.onError(() => {
              const copy = published;
              if (copy === undefined) return Effect.void;
              return readActiveAgent(next.id).pipe(
                Effect.flatMap((active) =>
                  Option.isSome(active) && active.value.version === next.version
                    ? Effect.void
                    : fileSystem.remove(copy, { recursive: true }),
                ),
                Effect.ignore,
              );
            }),
          ),
        );
      });
      const command = `Update ${latest.name} from ACP Registry`;
      if (distribution.kind === "binary" && !distribution.binaryTarget?.sha256) {
        return {
          ...manual,
          latestVersion,
          manualUpdateCommand:
            latest.website ?? latest.repository ?? "Review this agent in ACP Registry settings.",
        };
      }
      return {
        ...manual,
        latestVersion,
        installedVersion: current.version,
        update: {
          ...(platform !== "win32" && ["qwen-code", "minimax-code"].includes(settings.agentId)
            ? {
                allowDuringUse: true,
                installation: {
                  key: settings.agentId,
                  sourceChecks: () => checkedSource,
                  root: path.join(activeAgentsDirectory, ".checked"),
                  entry: activeAgentPath(settings.agentId),
                  // update() initializes ACP before atomically publishing the exact
                  // checked distribution. Read the selected record again afterwards.
                  check: async (_path: string, version: string, signal: AbortSignal) => {
                    const selected = await Effect.runPromise(readActiveAgent(settings.agentId), {
                      signal,
                    });
                    if (Option.isNone(selected) || selected.value.version !== version)
                      throw new Error("Selected ACP release changed.");
                  },
                },
              }
            : {}),
          command,
          executable: "ACP Registry",
          args: [latest.name],
          lockKey: `acp-registry:${input.toolsDir}:${settings.agentId}`,
          env: environment ?? hostEnvironment,
          run: update,
        },
      };
    });

  const uninstallManagedBinary: AcpRegistryCatalog["Service"]["uninstallManagedBinary"] = (input) =>
    hostSettings
      .withSnapshot((settings) =>
        withInstallPermit(input.agentId)(
          Effect.gen(function* () {
            const safeAgentId = yield* decodeBoundedAgentId(input.agentId).pipe(
              Effect.mapError(
                (cause) =>
                  new AcpRegistryError({
                    reason: "install_failed",
                    detail: "ACP Registry managed binary uninstall received an invalid agent ID.",
                    cause,
                  }),
              ),
            );
            const isReferenced = Object.values(settings.providerInstances).some((instance) => {
              if (
                instance.driver !== "acpRegistry" ||
                instance.config === null ||
                typeof instance.config !== "object"
              )
                return false;
              const config = instance.config as Record<string, unknown>;
              return (
                config.source !== "local" &&
                typeof config.agentId === "string" &&
                config.agentId.trim() === safeAgentId
              );
            });
            if (isReferenced) {
              yield* consumePreparedBinaryReservation(safeAgentId);
              return { agentId: safeAgentId, removed: false };
            }
            if (yield* hasPreparedBinaryReservation(safeAgentId)) {
              return { agentId: safeAgentId, removed: false };
            }
            const agentRoot = path.join(installsDirectory, safeAgentId);
            const existed = yield* fileSystem.exists(agentRoot).pipe(
              Effect.mapError(
                (cause) =>
                  new AcpRegistryError({
                    reason: "install_failed",
                    detail: `Could not inspect the managed binary cache for ACP Registry agent ${safeAgentId}.`,
                    cause,
                  }),
              ),
            );
            if (!existed) return { agentId: safeAgentId, removed: false };

            let removed = false;
            yield* Effect.gen(function* () {
              for (const version of yield* fileSystem.readDirectory(agentRoot)) {
                const versionRoot = path.join(agentRoot, version);
                for (const entry of yield* fileSystem.readDirectory(versionRoot)) {
                  if (!/^(?:darwin|linux|windows)-(?:aarch64|x86_64)$/u.test(entry)) continue;
                  yield* fileSystem.remove(path.join(versionRoot, entry), {
                    recursive: true,
                    force: true,
                  });
                  removed = true;
                }
                if ((yield* fileSystem.readDirectory(versionRoot)).length === 0)
                  yield* fileSystem.remove(versionRoot, { recursive: true });
              }
              if ((yield* fileSystem.readDirectory(agentRoot)).length === 0)
                yield* fileSystem.remove(agentRoot, { recursive: true });
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new AcpRegistryError({
                    reason: "install_failed",
                    detail: `Could not remove managed binaries for ACP Registry agent ${safeAgentId}.`,
                    cause,
                  }),
              ),
            );
            return { agentId: safeAgentId, removed };
          }),
        ),
      )
      .pipe(
        Effect.catchTags({
          ServerSettingsError: (cause) =>
            new AcpRegistryError({
              reason: "install_failed",
              detail:
                "Could not read provider settings while checking managed ACP binary references.",
              cause,
            }),
        }),
      );

  return AcpRegistryCatalog.of({
    search,
    maintenance,
    prepare,
    inspect,
    resolve,
    uninstallManagedBinary,
    pruneManagedVersions,
  });
});
