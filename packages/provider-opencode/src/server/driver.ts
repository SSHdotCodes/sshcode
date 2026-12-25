import { TextGenerationError } from "@t3tools/contracts";
/**
 * OpenCodeDriver — `ProviderDriver` for the OpenCode runtime.
 *
 * Mirrors the Codex / Claude drivers: a plain value whose `create()`
 * bundles `snapshot` / `adapter` / `textGeneration` closures over the
 * per-instance `OpenCodeSettings`.
 *
 * Two instances with different `serverUrl`s therefore talk to independent
 * OpenCode servers; when no `serverUrl` is set, the adapter + text-generation
 * shares spin up their own scoped child processes, and those child
 * processes are released when the registry scope closes.
 *
 * @module provider/Drivers/OpenCodeDriver
 */
import { ProviderDriverKind } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { OpenCodeSettings } from "../settings.ts";
import { Integration } from "@opencode/schema/integration";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import { makeUnavailableUsageLimits } from "@t3tools/provider-core/server/usageLimits";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as OpenCode2TextGeneration from "./v2/textGeneration.ts";
import { makeOpenCodeTextGeneration } from "./textGeneration.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as OpenCodeAdapterV2 from "./adapter.ts";
import * as OpenCode2AdapterV2 from "./v2/adapter.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { openCodeUsageReader, type OpenCodeUsageReaderEnv } from "./usage.ts";
import { openCodeGoDatabaseFilename, readOpenCodeGoUsageLimits } from "./usageLimits.ts";
import { loadOpenCode2Catalog } from "./openCode2Catalog.ts";
import { openCodeApiKeyStoreId } from "./apiKeyStore.ts";
import {
  statBinaryFingerprint,
  statPathsFingerprint,
} from "@t3tools/provider-core/server/snapshotProbe";
import {
  checkOpenCodeProviderStatus,
  loadOpenCode2Workspace,
  makeOpenCode2ModelLoader,
  makePendingOpenCodeProvider,
  nameBrokenOpenCodeConfig,
  openCode2CommandsToServerProviderSlashCommands,
  openCode2SkillsToServerProviderSkills,
  openCodeSkillsToServerProviderSkills,
  openCodeCommandsToServerProviderSlashCommands,
} from "./status.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import {
  makeOpenCodeRuntimeProbe,
  probeOpenCodeRuntime,
  type ProbedOpenCode,
} from "./versionProbe.ts";
import * as OpenCodeServerOwner from "./OpenCodeServerOwner.ts";
import * as OpenCode2Client from "./v2/OpenCode2Client.ts";
import * as OpenCode2Server from "./v2/OpenCode2Server.ts";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  makeCachedProviderMaintenanceResolution,
  makeManualOnlyProviderMaintenanceCapabilities,
  makePackageManagedProviderMaintenanceResolver,
  normalizeCommandPath,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
const decodeOpenCodeSettings = Schema.decodeSync(OpenCodeSettings);

const DRIVER_KIND = ProviderDriverKind.make("opencode");

function isOpenCodeNativeCommandPath(commandPath: string): boolean {
  const normalized = normalizeCommandPath(commandPath);
  return (
    normalized.endsWith("/.opencode/bin/opencode") ||
    normalized.endsWith("/.opencode/bin/opencode.exe")
  );
}

/**
 * OpenCode 1.x ships as `opencode-ai` and 2.x as `@opencode/cli`. An install is
 * only ever updated within its own package: T3 never moves a 1.x install onto
 * 2.x or back, since 2.x converts the shared database in place.
 */
export const openCodeUpdateFor = (generation: ProbedOpenCode["generation"]) =>
  makePackageManagedProviderMaintenanceResolver({
    provider: DRIVER_KIND,
    npmPackageName: generation === "v2" ? "@opencode/cli" : "opencode-ai",
    nativeUpdate: {
      args: ["upgrade"],
      isCommandPath: isOpenCodeNativeCommandPath,
      requiresCommandPath: true,
    },
  });

type OpenCodeRuntimeProbe = Effect.Success<
  ReturnType<typeof makeOpenCodeRuntimeProbe<OpenCodeRuntime.OpenCodeRuntimeError>>
>;

/** Runs `v2` for a 2.x instance and `v1` otherwise; a failed probe keeps 1.x, whose checks report it. */
function byOpenCodeRuntime<A, E, R, PE>(
  probed: Effect.Effect<ProbedOpenCode | undefined, PE>,
  paths: { readonly v1: Effect.Effect<A, E, R>; readonly v2: Effect.Effect<A, E, R> },
): Effect.Effect<A, E, R> {
  return probed.pipe(
    Effect.orElseSucceed(() => undefined),
    Effect.flatMap((result) => (result?.generation === "v2" ? paths.v2 : paths.v1)),
  );
}

/**
 * Routes each adapter call to the runtime the instance's probe detected. Capability and selection
 * reads are hot, so they use the last successful probe (1.x before one lands) and never wait on a
 * slow server. Opening a session waits for a probe, so each server is spoken to in its own protocol.
 */
function selectOpenCodeRuntimeAdapter(input: {
  readonly probe: OpenCodeRuntimeProbe;
  readonly v1: ProviderAdapter.ProviderAdapterV2["Service"];
  readonly v2: ProviderAdapter.ProviderAdapterV2["Service"];
}): ProviderAdapter.ProviderAdapterV2["Service"] {
  const pick = <PE>(probed: Effect.Effect<ProbedOpenCode | undefined, PE>) =>
    byOpenCodeRuntime(probed, { v1: Effect.succeed(input.v1), v2: Effect.succeed(input.v2) });
  const hot = pick(Effect.map(input.probe.lastSuccess, Option.getOrUndefined));
  return {
    instanceId: input.v1.instanceId,
    driver: DRIVER_KIND,
    getCapabilities: () => Effect.flatMap(hot, (adapter) => adapter.getCapabilities()),
    planSelectionTransition: (transition) =>
      Effect.flatMap(hot, (adapter) => adapter.planSelectionTransition(transition)),
    openSession: (session) =>
      Effect.flatMap(pick(input.probe.get), (adapter) => adapter.openSession(session)),
    openSideChat: (sideInput) =>
      Effect.flatMap(pick(input.probe.get), (adapter) =>
        adapter.openSideChat === undefined
          ? Effect.fail(
              new ProviderAdapter.ProviderAdapterProtocolError({
                driver: DRIVER_KIND,
                detail: "This OpenCode runtime has no native session.generate side question API",
              }),
            )
          : adapter.openSideChat(sideInput),
      ),
  };
}

/** Text generation runs on the server the instance's probe detected, each in its own protocol. */
function selectOpenCodeRuntimeTextGeneration(
  probe: OpenCodeRuntimeProbe,
  v1: ProviderTextGeneration,
  v2: ProviderTextGeneration,
): ProviderTextGeneration {
  return {
    rewriteProse: (input) =>
      byOpenCodeRuntime(probe.get, {
        v1: v1.rewriteProse
          ? v1.rewriteProse(input)
          : Effect.fail(
              new TextGenerationError({
                operation: "rewriteProse",
                detail: "Casual voice is unavailable.",
              }),
            ),
        v2: v2.rewriteProse
          ? v2.rewriteProse(input)
          : Effect.fail(
              new TextGenerationError({
                operation: "rewriteProse",
                detail: "Casual voice is unavailable.",
              }),
            ),
      }),
    generateCommitMessage: (input) =>
      byOpenCodeRuntime(probe.get, {
        v1: v1.generateCommitMessage(input),
        v2: v2.generateCommitMessage(input),
      }),
    generatePrContent: (input) =>
      byOpenCodeRuntime(probe.get, {
        v1: v1.generatePrContent(input),
        v2: v2.generatePrContent(input),
      }),
    generateBranchName: (input) =>
      byOpenCodeRuntime(probe.get, {
        v1: v1.generateBranchName(input),
        v2: v2.generateBranchName(input),
      }),
    generateThreadTitle: (input) =>
      byOpenCodeRuntime(probe.get, {
        v1: v1.generateThreadTitle(input),
        v2: v2.generateThreadTitle(input),
      }),
    generateChatTabs: (input) =>
      byOpenCodeRuntime(probe.get, {
        v1: v1.generateChatTabs(input),
        v2: v2.generateChatTabs(input),
      }),
    generateReviewGuide: (input) =>
      byOpenCodeRuntime(probe.get, {
        v1: v1.generateReviewGuide(input),
        v2: v2.generateReviewGuide(input),
      }),
  };
}

export type OpenCodeDriverEnv =
  | OpenCodeAdapterV2.OpenCodeAdapterV2DriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | Crypto.Crypto
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | OpenCodeRuntime.OpenCodeRuntime
  | Path.Path;

export const OpenCodeDriver: ProviderDriver<
  OpenCodeSettings,
  OpenCodeDriverEnv,
  OpenCodeUsageReaderEnv
> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "OpenCode",
    supportsMultipleInstances: true,
  },
  configSchema: OpenCodeSettings,
  defaultConfig: (): OpenCodeSettings => decodeOpenCodeSettings({}),
  usage: openCodeUsageReader,
  create: ({ instanceId, displayName, accentColor, environment, enabled, config }) =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const openCodeRuntime = yield* OpenCodeRuntime.OpenCodeRuntime;
      const httpClient = yield* HttpClient.HttpClient;
      const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
      const crypto = yield* Crypto.Crypto;
      const host = yield* ProviderHost.ProviderHost;
      const processEnv = yield* mergeProviderInstanceEnvironment(environment);
      const continuationIdentity = defaultProviderContinuationIdentity({
        driverKind: DRIVER_KIND,
        instanceId,
      });
      const stampIdentity = withInstanceIdentity({
        instanceId,
        driverKind: DRIVER_KIND,
        displayName,
        accentColor,
        continuationGroupKey: continuationIdentity.continuationKey,
      });
      const effectiveConfig = { ...config, enabled } satisfies OpenCodeSettings;
      const isLocalBinary = effectiveConfig.serverUrl.trim().length === 0;
      const home = processEnv.HOME || processEnv.USERPROFILE || (yield* HostProcess.HomeDirectory);
      const binaryStatKey = isLocalBinary
        ? statBinaryFingerprint(effectiveConfig.binaryPath, processEnv).pipe(
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, pathService),
          )
        : undefined;
      const runtimeProbe = yield* makeOpenCodeRuntimeProbe(
        probeOpenCodeRuntime(effectiveConfig, processEnv).pipe(
          Effect.provideService(HttpClient.HttpClient, httpClient),
          Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, openCodeRuntime),
        ),
        binaryStatKey ? { statKey: binaryStatKey } : undefined,
      );
      // Updates follow the installed package, which the version probe names. An
      // unknown version offers no package update, since a guess could move a
      // 2.x install onto 1.x's package or the reverse. A disabled instance never
      // runs its binary, so it has no version and offers no update.
      const noUpdate = makeManualOnlyProviderMaintenanceCapabilities({
        provider: DRIVER_KIND,
        packageName: null,
      });
      const maintenanceFor = (probed: typeof runtimeProbe.get) =>
        probed.pipe(
          Effect.option,
          Effect.flatMap((result) =>
            // A self-built binary stays as built: its own `upgrade` fails, and a
            // stock install over it would drop its patches.
            Option.isNone(result) || result.value.customBuild
              ? Effect.succeed(noUpdate)
              : resolveProviderMaintenanceCapabilitiesEffect(
                  openCodeUpdateFor(result.value.generation),
                  {
                    binaryPath: effectiveConfig.binaryPath,
                    env: processEnv,
                  },
                ),
          ),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, pathService),
        );
      const cachedMaintenance = yield* makeCachedProviderMaintenanceResolution(
        maintenanceFor(runtimeProbe.get),
      );
      // A fresh read (an update about to run, or a manual refresh) re-probes, so
      // a binary replaced by the other major version gets its own package.
      const resolveMaintenance = (options?: { readonly fresh?: boolean }) =>
        !effectiveConfig.enabled
          ? Effect.succeed(noUpdate)
          : options?.fresh === true
            ? runtimeProbe.invalidate.pipe(
                Effect.andThen(runtimeProbe.refresh),
                Effect.ignore,
                Effect.andThen(cachedMaintenance({ fresh: true })),
              )
            : cachedMaintenance();
      // Use the inventory the picker already loads. Only 1.x chat servers
      // started here can take a per-process output limit.
      const outputLimits =
        isLocalBinary && processEnv.OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX === undefined
          ? new Map<string, number>()
          : undefined;
      const openCodeV1Adapter = yield* OpenCodeAdapterV2.OpenCodeAdapterV2Driver.create({
        instanceId,
        displayName,
        accentColor,
        environment,
        enabled,
        config,
        outputLimits,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DRIVER_KIND,
              instanceId,
              detail: "SSHCode could not set up OpenCode. It tries again by itself.",
              cause,
            }),
        ),
      );
      // One OpenCode 2 server per instance, spawned on first use or reached at `serverUrl`.
      const openCode2Server = yield* OpenCode2Server.make({
        binaryPath: effectiveConfig.binaryPath,
        serverUrl: effectiveConfig.serverUrl,
        serverPassword: effectiveConfig.serverPassword,
        directory: host.paths.cwd,
        environment: processEnv,
        // Read at spawn, including after idle expiry. A shared server keeps its
        // setting until it exits so a toggle cannot interrupt another thread.
        disableBackgroundCompaction: Effect.gen(function* () {
          const runtime = yield* runtimeProbe.lastSuccess;
          if (Option.isNone(runtime) || compareSemverVersions(runtime.value.version, "2.3.1") < 0) {
            return false;
          }
          return !(yield* host.settings.get).backgroundCompactionEnabled;
        }).pipe(Effect.orElseSucceed(() => true)),
      }).pipe(
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, openCodeRuntime),
        Effect.provideService(
          OpenCode2Client.OpenCode2Client,
          yield* OpenCode2Client.make.pipe(
            Effect.provideService(HttpClient.HttpClient, httpClient),
          ),
        ),
      );
      const orchestrationAdapter = selectOpenCodeRuntimeAdapter({
        probe: runtimeProbe,
        v1: openCodeV1Adapter,
        v2: yield* OpenCode2AdapterV2.make(instanceId).pipe(
          Effect.provideService(OpenCode2Server.OpenCode2Server, openCode2Server),
        ),
      });
      let catalogGeneration = 0;
      const configDir = pathService.resolve(
        host.paths.cwd,
        processEnv.XDG_CONFIG_HOME || pathService.join(home, ".config"),
        "opencode",
      );
      const configFiles = [
        pathService.join(configDir, "opencode.json"),
        pathService.join(configDir, "opencode.jsonc"),
        ...(processEnv.OPENCODE_CONFIG?.trim()
          ? [pathService.resolve(host.paths.cwd, processEnv.OPENCODE_CONFIG.trim())]
          : []),
        pathService.join(host.paths.cwd, "opencode.json"),
        pathService.join(host.paths.cwd, "opencode.jsonc"),
      ];
      const openCode2CatalogStatKey =
        isLocalBinary && binaryStatKey !== undefined
          ? Effect.gen(function* () {
              const binaryFp = yield* binaryStatKey;
              if (binaryFp === null) return null;
              const probed = Option.getOrUndefined(yield* runtimeProbe.lastSuccess);
              const dbFilename = openCodeGoDatabaseFilename({
                environment: processEnv,
                ...(probed?.channel === undefined ? {} : { channel: probed.channel }),
              });
              if (dbFilename === undefined) return null;
              const dataDir = pathService.resolve(
                host.paths.cwd,
                processEnv.XDG_DATA_HOME || pathService.join(home, ".local", "share"),
                "opencode",
              );
              const dbPath = pathService.resolve(dataDir, dbFilename);
              const paths = [
                dbPath,
                `${dbPath}-wal`,
                pathService.join(dataDir, "auth.json"),
                pathService.join(configDir, "config.json"),
                ...configFiles,
              ];
              const filesFp = yield* statPathsFingerprint(paths).pipe(
                Effect.provideService(FileSystem.FileSystem, fileSystem),
              );
              return filesFp === null ? null : `${catalogGeneration}:${binaryFp}:${filesFp}`;
            })
          : undefined;
      const loadOpenCode2Models = yield* makeOpenCode2ModelLoader(
        openCode2Server.withConnection(({ client, external }) =>
          loadOpenCode2Catalog(client, external ? undefined : host.paths.cwd),
        ),
        // The same instance on the same OpenCode keeps its last list when a
        // settings change rebuilds it.
        {
          key: [instanceId, effectiveConfig.binaryPath, effectiveConfig.serverUrl].join("\n"),
          ...(openCode2CatalogStatKey ? { statKey: openCode2CatalogStatKey } : {}),
        },
      );
      // A 2.x server lists skills and commands per directory, so one server
      // answers every workspace. Its event stream says when a directory it had
      // not served yet finished scanning.
      const scannedDirectories = new WeakMap<OpenCode2Client.OpenCode2Api["client"], Set<string>>();
      const listOpenCode2Workspace = (cwd: string) =>
        openCode2Server.withConnection(({ client, events }) =>
          Effect.gen(function* () {
            const directory = pathService.resolve(cwd);
            const location = { directory };
            const seen = scannedDirectories.get(client) ?? new Set<string>();
            scannedDirectories.set(client, seen);
            const scanned = yield* Deferred.make<void>();
            const pending = new Set(["command.updated", "skill.updated"]);
            const stream = seen.has(directory) ? Option.none() : yield* events.pipe(Effect.option);
            if (stream._tag === "Some") {
              yield* stream.value.pipe(
                Stream.runForEach((event) =>
                  "location" in event &&
                  event.location?.directory === directory &&
                  pending.delete(event.type) &&
                  pending.size === 0
                    ? Deferred.succeed(scanned, undefined)
                    : Effect.void,
                ),
                Effect.ignore,
                Effect.forkScoped,
              );
            }
            const workspace = yield* loadOpenCode2Workspace(
              Effect.all(
                {
                  skills: client.skill.list({ location }).pipe(Effect.map((list) => list.data)),
                  commands: client.command.list({ location }).pipe(Effect.map((list) => list.data)),
                },
                { concurrency: "unbounded" },
              ),
              Deferred.await(scanned),
              stream._tag === "None",
            );
            if (stream._tag === "Some") seen.add(directory);
            return workspace;
          }).pipe(Effect.scoped),
        );
      const serverOwner = yield* OpenCodeServerOwner.make({
        binaryPath: effectiveConfig.binaryPath,
        directory: host.paths.cwd,
        ...(effectiveConfig.serverPassword
          ? { serverPassword: effectiveConfig.serverPassword }
          : {}),
        environment: processEnv,
      });
      const textGeneration = selectOpenCodeRuntimeTextGeneration(
        runtimeProbe,
        yield* makeOpenCodeTextGeneration(effectiveConfig).pipe(
          Effect.provideService(OpenCodeServerOwner.OpenCodeServerOwner, serverOwner),
        ),
        yield* OpenCode2TextGeneration.make().pipe(
          Effect.provideService(OpenCode2Server.OpenCode2Server, openCode2Server),
        ),
      );

      const legacyUsageLimits = (probed?: ProbedOpenCode) =>
        readOpenCodeGoUsageLimits({
          enabled: effectiveConfig.enabled,
          serverUrl: effectiveConfig.serverUrl,
          environment: processEnv,
          ...(probed === undefined
            ? {}
            : {
                generation: probed.generation,
                ...(probed.channel === undefined ? {} : { channel: probed.channel }),
              }),
        });
      // This cache belongs to this instance, not a version shared by other servers.
      let unsupportedUsageVersion: string | undefined;
      const checkUsageLimits = Effect.gen(function* () {
        // The status check just probed this instance. A failed check must not start another probe.
        const probed = Option.getOrUndefined(yield* runtimeProbe.lastSuccess);
        if (
          !effectiveConfig.enabled ||
          probed?.generation !== "v2" ||
          probed.version === unsupportedUsageVersion
        )
          return yield* legacyUsageLimits(probed);
        const limits = yield* openCode2Server.withConnection((connection) =>
          connection.usageLimits(connection.external ? undefined : host.paths.cwd),
        );
        if (limits === undefined) unsupportedUsageVersion = probed.version;
        if (limits !== undefined && !limits.unavailable && limits.windows.length > 0) return limits;
        // No endpoint, no Console workspace signed in, or a workspace with no plan of its
        // own: a Go plan read from local credentials still counts, so limits shown today
        // do not vanish. The workspace's usage link is kept beside them.
        const legacy = yield* legacyUsageLimits(probed);
        if (legacy === undefined || legacy.unavailable || legacy.windows.length === 0)
          return limits ?? legacy;
        return limits?.externalUsage === undefined
          ? legacy
          : { ...legacy, externalUsage: limits.externalUsage };
      }).pipe(
        // Startup and both usage readers have their own deadlines. A cold
        // server must get its startup budget before the usage request begins.
        Effect.orElseSucceed(() => undefined),
        Effect.flatMap((limits) =>
          limits === undefined
            ? Effect.map(DateTime.now, (now) =>
                makeUnavailableUsageLimits({
                  checkedAt: DateTime.formatIso(now),
                  reason: "probeFailed",
                  message: "OpenCode could not read workspace usage.",
                }),
              )
            : Effect.succeed(limits),
        ),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
        Effect.provideService(HttpClient.HttpClient, httpClient),
        Effect.provideService(Crypto.Crypto, crypto),
      );
      const checkProvider = checkOpenCodeProviderStatus(
        effectiveConfig,
        host.paths.cwd,
        runtimeProbe.refresh,
        loadOpenCode2Models,
        outputLimits,
      ).pipe(
        Effect.flatMap((provider) =>
          runtimeProbe.lastSuccess.pipe(
            Effect.flatMap((probed) =>
              isLocalBinary && Option.getOrUndefined(probed)?.generation === "v2"
                ? nameBrokenOpenCodeConfig(provider, configFiles)
                : Effect.succeed(provider),
            ),
          ),
        ),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.map(stampIdentity),
        Effect.provideService(OpenCodeServerOwner.OpenCodeServerOwner, serverOwner),
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, openCodeRuntime),
      );
      // NOTE: the local branch intentionally uses the shared SDK server
      // instead of `opencode debug skill` (loadSkillsFromCli). The CLI writes
      // its full JSON inventory to stdout, but the Bun-compiled binary does
      // not flush more than one 64KB pipe buffer to a non-TTY stdout, so the
      // piped output arrives truncated and unparseable — which degrades to an
      // empty skill list and poisons the workspace snapshot the `$` picker
      // reads. The SDK `app.skills` endpoint honors the per-request directory
      // and returns complete results regardless of size.
      const loadWorkspaceInventory = (
        client: Parameters<typeof OpenCodeRuntime.loadOpenCodeCommands>[0],
      ) =>
        Effect.all(
          {
            skills: openCodeRuntime.loadOpenCodeSkills(client),
            commandInventory: OpenCodeRuntime.loadOpenCodeCommands(client).pipe(
              Effect.timeoutOption("10 seconds"),
              Effect.map((result) => ({
                commands: Option.getOrElse(result, () => []),
                slashCommandsPending: Option.isNone(result),
              })),
              // A timeout should allow a fresh scan. Other SDK failures follow provider health.
              Effect.orElseSucceed(() => ({ commands: [], slashCommandsPending: undefined })),
            ),
          },
          { concurrency: "unbounded" },
        );
      const withOpenCode1Client = <A, E, R>(
        cwd: string,
        use: (
          client: ReturnType<typeof openCodeRuntime.createOpenCodeSdkClient>,
        ) => Effect.Effect<A, E, R>,
      ) =>
        effectiveConfig.serverUrl.trim().length > 0
          ? Effect.scoped(
              Effect.gen(function* () {
                const server = yield* openCodeRuntime.connectToOpenCodeServer({
                  binaryPath: effectiveConfig.binaryPath,
                  directory: cwd,
                  serverUrl: effectiveConfig.serverUrl,
                  ...(effectiveConfig.serverPassword
                    ? { serverPassword: effectiveConfig.serverPassword }
                    : {}),
                  environment: processEnv,
                });
                const client = openCodeRuntime.createOpenCodeSdkClient({
                  baseUrl: server.url,
                  directory: cwd,
                  ...(effectiveConfig.serverPassword
                    ? { serverPassword: effectiveConfig.serverPassword }
                    : {}),
                });
                return yield* use(client);
              }),
            )
          : serverOwner.withServer((server) =>
              use(
                openCodeRuntime.createOpenCodeSdkClient({
                  baseUrl: server.url,
                  directory: cwd,
                  ...(server.serverPassword !== undefined
                    ? { serverPassword: server.serverPassword }
                    : {}),
                }),
              ),
            );
      const loadWorkspaceForCwd = (cwd: string) => withOpenCode1Client(cwd, loadWorkspaceInventory);
      const invalidateCaches = Effect.sync(() => {
        catalogGeneration += 1;
        outputLimits?.clear();
      }).pipe(
        Effect.andThen(runtimeProbe.invalidate),
        Effect.andThen(Effect.all([serverOwner.retire, openCode2Server.retire], { discard: true })),
      );
      const identifyApiKeyStore = (probed: ProbedOpenCode) =>
        openCodeApiKeyStoreId({
          instanceId,
          runtime: probed,
          binaryPath: effectiveConfig.binaryPath,
          serverUrl: effectiveConfig.serverUrl,
          directory: host.paths.cwd,
          environment: processEnv,
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, pathService),
          Effect.provideService(Crypto.Crypto, crypto),
        );
      const apiKeyStoreId = runtimeProbe.get.pipe(
        Effect.flatMap(identifyApiKeyStore),
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DRIVER_KIND,
              instanceId,
              detail: "The saved OpenCode keys could not be found. Try again.",
              cause,
            }),
        ),
      );
      const replaceApiKey = Effect.fn("OpenCodeDriver.replaceApiKey")(
        function* (providerId: string, value: string) {
          // A credential write must identify the runtime rather than fall back to 1.x.
          const probed = yield* runtimeProbe.get;
          yield* identifyApiKeyStore(probed);
          if (probed.generation === "v2") {
            // Creating a credential activates it without listing existing secrets. OpenCode 2
            // keeps older accounts available and selects this one ahead of environment keys.
            yield* openCode2Server.withConnection(({ client }) =>
              client.credential
                .create({
                  integrationID: Integration.ID.make(providerId),
                  value: { type: "key", key: value },
                  activate: true,
                })
                .pipe(Effect.asVoid),
            );
          } else {
            yield* withOpenCode1Client(host.paths.cwd, (client) =>
              Effect.tryPromise(() =>
                client.auth.set(
                  { providerID: providerId, auth: { type: "api", key: value } },
                  { throwOnError: true },
                ),
              ).pipe(Effect.asVoid),
            );
          }
          yield* invalidateCaches;
        },
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DRIVER_KIND,
              instanceId,
              detail: "The OpenCode API key could not be saved. Try again.",
              cause,
            }),
        ),
      );

      const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
      const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<OpenCodeSettings>>(
        {
          resolveMaintenance,
          getSettings: snapshotSettings.getSettings,
          streamSettings: snapshotSettings.streamSettings,
          haveSettingsChanged: haveProviderSnapshotSettingsChanged,
          checkProviderOnSettingsChange: () => false,
          // Limits ride on the checks that already run; a ready instance is not
          // probed on a timer unless its list is one a slow check kept.
          refreshOnInterval: (snapshot) =>
            snapshot.enabled && snapshot.installed && snapshot.auth.status === "unknown",
          initialSnapshot: (settings) =>
            makePendingOpenCodeProvider(settings.provider).pipe(Effect.map(stampIdentity)),
          checkProvider,
          checkUsageLimits,
          enrichSnapshot: ({ settings, snapshot, publishSnapshot }) =>
            resolveMaintenance().pipe(
              Effect.flatMap((maintenanceCapabilities) =>
                enrichProviderSnapshotWithVersionAdvisory(snapshot, maintenanceCapabilities, {
                  enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
                }),
              ),
              Effect.provideService(HttpClient.HttpClient, httpClient),
              Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
              Effect.flatMap((enrichedSnapshot) => publishSnapshot(enrichedSnapshot)),
            ),
        },
      ).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DRIVER_KIND,
              instanceId,
              detail: `SSHCode could not set up OpenCode. It tries again by itself. (${cause.message ?? String(cause)})`,
              cause,
            }),
        ),
      );

      return {
        instanceId,
        driverKind: DRIVER_KIND,
        continuationIdentity,
        displayName,
        accentColor,
        enabled,
        snapshot,
        snapshotForCwd: (cwd) =>
          !effectiveConfig.enabled
            ? snapshot.getSnapshot
            : byOpenCodeRuntime(runtimeProbe.get, {
                v2: Effect.all([
                  snapshot.getSnapshot,
                  listOpenCode2Workspace(cwd).pipe(
                    Effect.timeout("20 seconds"),
                    Effect.mapError(
                      (cause) =>
                        new ProviderDriverError({
                          driver: DRIVER_KIND,
                          instanceId,
                          detail:
                            "The OpenCode commands and skills of this project could not be read. Try again.",
                          cause,
                        }),
                    ),
                  ),
                ]).pipe(
                  Effect.map(([machineSnapshot, { skills, commands }]) => ({
                    ...machineSnapshot,
                    skills: openCode2SkillsToServerProviderSkills(skills),
                    slashCommands: openCode2CommandsToServerProviderSlashCommands(commands),
                  })),
                ),
                v1: Effect.all([
                  snapshot.getSnapshot,
                  loadWorkspaceForCwd(cwd).pipe(Effect.timeout("20 seconds")),
                ]).pipe(
                  Effect.map(([machineSnapshot, { skills, commandInventory }]) => ({
                    ...machineSnapshot,
                    skills: openCodeSkillsToServerProviderSkills(skills),
                    slashCommands: openCodeCommandsToServerProviderSlashCommands(
                      commandInventory.commands,
                    ),
                    slashCommandsPending: commandInventory.slashCommandsPending,
                  })),
                  Effect.mapError(
                    (cause) =>
                      new ProviderDriverError({
                        driver: DRIVER_KIND,
                        instanceId,
                        detail:
                          "The OpenCode commands and skills of this project could not be read. Try again.",
                        cause,
                      }),
                  ),
                ),
              }),
        orchestrationAdapter,
        textGeneration,
        replaceApiKey,
        apiKeyStoreId,
        // A model added to OpenCode's config shows only on a server started after it.
        invalidateCaches,
      } satisfies ProviderInstance;
    }),
};
