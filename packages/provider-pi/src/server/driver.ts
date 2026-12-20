/**
 * PiDriver — v1 `ProviderDriver` for the Pi coding agent, composing the
 * orchestrator-v2 adapter (`PiAdapterV2`), the snapshot/probe layer
 * (`PiProvider`), and Pi-backed text generation.
 *
 * Pi state (sessions, settings, extensions, auth) lives in the user's own
 * `~/.pi/agent`, so continuation identity uses the default instance grouping.
 */
import { type ProviderDriverKind, type ServerProvider } from "@t3tools/contracts";
import { PiSettings, StepCodeSettings } from "../settings.ts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Crypto from "effect/Crypto";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import {
  findStepCodeBinary,
  PI_FLAVOR,
  STEP_CODE_FLAVOR,
  stepCodeAuthPath,
  type PiFlavor,
} from "./flavor.ts";
import { makeStepCodeAuth, readStepCodeAccount } from "./stepCodeAccount.ts";
import { piUsageReader, type PiUsageReaderEnv } from "./usage.ts";
import { makePiTextGeneration } from "./textGeneration.ts";
import { makePiAdapterDriver, type PiAdapterV2DriverEnv } from "./adapter.ts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import {
  buildInitialPiProviderSnapshot,
  checkPiProviderStatus,
  discoverPiCommandsForCwd,
  enrichPiSnapshot,
} from "./status.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import {
  PROVIDER_STAT_CACHE_MAX_AGE_MS,
  statBinaryFingerprint,
  statPathsFingerprint,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import {
  makeCachedProviderMaintenanceResolution,
  makeManualOnlyProviderMaintenanceCapabilities,
  makePackageManagedProviderMaintenanceResolver,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";

const UPDATE = makePackageManagedProviderMaintenanceResolver({
  provider: PI_FLAVOR.kind,
  npmPackageName: "@earendil-works/pi-coding-agent",
  // Pi's updater covers its own installer and npm, pnpm, yarn, and bun globals.
  nativeUpdate: { args: ["update", "--self"] },
});

export type PiDriverEnv =
  | PiAdapterV2DriverEnv
  | Crypto.Crypto
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | Path.Path;

const withInstanceIdentity =
  (input: {
    readonly instanceId: ProviderInstance["instanceId"];
    readonly driverKind: ProviderDriverKind;
    readonly displayName: string | undefined;
    readonly accentColor: string | undefined;
    readonly continuationGroupKey: string;
  }) =>
  (snapshot: ServerProviderDraft): ServerProvider => ({
    ...snapshot,
    instanceId: input.instanceId,
    driver: input.driverKind,
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    continuation: { groupKey: input.continuationGroupKey },
  });

function makePiDriver(
  flavor: PiFlavor,
  configSchema: typeof PiSettings,
): ProviderDriver<PiSettings, PiDriverEnv, PiUsageReaderEnv> {
  const driverKind = flavor.kind;
  const adapterDriver = makePiAdapterDriver(flavor, configSchema);
  const decodeSettings = Schema.decodeSync(configSchema);
  return {
    driverKind,
    metadata: {
      displayName: flavor.label,
      ...(flavor === STEP_CODE_FLAVOR ? { hasDefaultInstance: false } : {}),
      supportsMultipleInstances: true,
    },
    ...(flavor === PI_FLAVOR ? { usage: piUsageReader } : {}),
    configSchema,
    defaultConfig: (): PiSettings => decodeSettings({}),
    create: ({ instanceId, displayName, accentColor, environment, enabled, config }) =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const httpClient = yield* HttpClient.HttpClient;
        const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
        const host = yield* ProviderHost.ProviderHost;
        // Extensions run session_start in Pi's cwd, including during machine-wide health probes.
        const probeCwd = pathService.join(
          host.paths.providerStatusCacheDir,
          `${flavor.command}-status-probe`,
        );
        const processEnv = yield* mergeProviderInstanceEnvironment(environment);
        const continuationIdentity = defaultProviderContinuationIdentity({
          driverKind,
          instanceId,
        });
        const stamp = withInstanceIdentity({
          driverKind,
          instanceId,
          displayName,
          accentColor,
          continuationGroupKey: continuationIdentity.continuationKey,
        });
        const stepCode = flavor === STEP_CODE_FLAVOR;
        const stampIdentity: typeof stamp = (draft) =>
          stamp(
            stepCode && draft.enabled && draft.installed && draft.version !== null
              ? { ...draft, setup: { canAuthenticate: true, canInstall: false } }
              : draft,
          );
        const binaryPath =
          flavor === STEP_CODE_FLAVOR && config.binaryPath === flavor.command
            ? ((yield* findStepCodeBinary(processEnv)) ?? config.binaryPath)
            : config.binaryPath;
        const effectiveConfig = { ...config, enabled, binaryPath } satisfies PiSettings;
        const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
          flavor === STEP_CODE_FLAVOR
            ? Effect.succeed(
                makeManualOnlyProviderMaintenanceCapabilities({
                  provider: driverKind,
                  packageName: null,
                }),
              )
            : resolveProviderMaintenanceCapabilitiesEffect(UPDATE, {
                binaryPath: effectiveConfig.binaryPath,
                env: processEnv,
              }).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, pathService),
              ),
        );

        const orchestrationAdapter = yield* adapterDriver
          .create({
            instanceId,
            displayName,
            accentColor,
            environment,
            enabled,
            config: effectiveConfig,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ProviderDriverError({
                  driver: driverKind,
                  instanceId,
                  detail: `Failed to build ${flavor.label} orchestration adapter.`,
                  cause,
                }),
            ),
          );
        const textGeneration = yield* makePiTextGeneration(effectiveConfig, processEnv, flavor);

        const account = {
          binaryPath: binaryPath || flavor.command,
          environment: processEnv,
          cwd: probeCwd,
        };
        const home =
          processEnv.HOME || processEnv.USERPROFILE || (yield* HostProcess.HomeDirectory);
        const authPath = stepCode ? stepCodeAuthPath(processEnv, home, pathService) : undefined;
        // Pi reads models.json, auth.json and settings.json on start: changes show up within one poll.
        const agentDir = processEnv.PI_CODING_AGENT_DIR;
        const resolvedAgentDir = stepCode
          ? undefined
          : agentDir
            ? expandHomePath(agentDir, home)
            : pathService.join(home, ".pi", "agent");
        const watchedFiles = (
          stepCode
            ? [authPath]
            : resolvedAgentDir
              ? [
                  pathService.join(resolvedAgentDir, "models.json"),
                  pathService.join(resolvedAgentDir, "auth.json"),
                  pathService.join(resolvedAgentDir, "settings.json"),
                ]
              : []
        ).filter((file): file is string => file !== undefined);
        const statPaths = (
          stepCode
            ? [authPath]
            : resolvedAgentDir
              ? [
                  pathService.join(resolvedAgentDir, "models.json"),
                  pathService.join(resolvedAgentDir, "auth.json"),
                  pathService.join(resolvedAgentDir, "settings.json"),
                  pathService.join(resolvedAgentDir, "extensions"),
                  pathService.join(resolvedAgentDir, "skills"),
                  pathService.join(resolvedAgentDir, "prompts"),
                ]
              : []
        ).filter((file): file is string => file !== undefined);
        const statusStatKey = Effect.gen(function* () {
          const binaryFp = yield* statBinaryFingerprint(
            effectiveConfig.binaryPath || flavor.command,
            processEnv,
          );
          if (binaryFp === null) return null;
          const filesFp = yield* statPathsFingerprint(statPaths);
          return filesFp === null ? null : `${binaryFp}|${filesFp}`;
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, pathService),
        );

        let cachedStatus:
          | {
              readonly fingerprint: string;
              readonly probedAt: number;
              readonly draft: ServerProviderDraft;
            }
          | undefined;
        let canReadStepCodeUsageLimits = false;
        let skipNextStepCodeEnrichmentUsageProbe = false;

        const checkProvider = Effect.gen(function* () {
          // Read stat before probing so a write during the probe invalidates the next check.
          const fingerprint = yield* statusStatKey;
          const now = yield* Clock.currentTimeMillis;
          const draft =
            fingerprint !== null &&
            cachedStatus !== undefined &&
            cachedStatus.fingerprint === fingerprint &&
            now - cachedStatus.probedAt < PROVIDER_STAT_CACHE_MAX_AGE_MS
              ? {
                  ...cachedStatus.draft,
                  checkedAt: DateTime.formatIso(yield* DateTime.now),
                }
              : yield* fileSystem.makeDirectory(probeCwd, { recursive: true }).pipe(
                  Effect.ignore,
                  Effect.andThen(checkPiProviderStatus(effectiveConfig, processEnv, probeCwd, flavor)),
                  Effect.tap((freshDraft) =>
                    Effect.sync(() => {
                      if (
                        fingerprint !== null &&
                        freshDraft.status !== "error" &&
                        !freshDraft.refreshing
                      ) {
                        cachedStatus = { fingerprint, probedAt: now, draft: freshDraft };
                      } else {
                        cachedStatus = undefined;
                      }
                    }),
                  ),
                );
          canReadStepCodeUsageLimits =
            stepCode && effectiveConfig.enabled && draft.auth.status === "authenticated";
          if (!canReadStepCodeUsageLimits) {
            return draft;
          }
          const { planLabel, usageLimits } = yield* readStepCodeAccount(account, draft.checkedAt);
          skipNextStepCodeEnrichmentUsageProbe = true;
          return {
            ...draft,
            auth: planLabel ? { ...draft.auth, label: planLabel } : draft.auth,
            usageLimits,
          };
        }).pipe(
          Effect.map(stampIdentity),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        );
        const checkUsageLimits = stepCode
          ? Effect.gen(function* () {
              if (skipNextStepCodeEnrichmentUsageProbe) {
                skipNextStepCodeEnrichmentUsageProbe = false;
                return undefined;
              }
              if (!canReadStepCodeUsageLimits) return undefined;
              const checkedAt = DateTime.formatIso(yield* DateTime.now);
              return (yield* readStepCodeAccount(account, checkedAt)).usageLimits;
            }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
          : undefined;

        const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
        const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<PiSettings>>({
          resolveMaintenance,
          getSettings: snapshotSettings.getSettings,
          streamSettings: snapshotSettings.streamSettings,
          haveSettingsChanged: haveProviderSnapshotSettingsChanged,
          initialSnapshot: (settings) =>
            buildInitialPiProviderSnapshot(settings.provider, flavor).pipe(
              Effect.map(stampIdentity),
            ),
          checkProvider,
          ...(checkUsageLimits === undefined ? {} : { checkUsageLimits }),
          ...(watchedFiles.length > 0 ? { signInFiles: watchedFiles } : {}),
          enrichSnapshot: ({ settings, snapshot: currentSnapshot, publishSnapshot }) =>
            resolveMaintenance().pipe(
              Effect.flatMap((maintenanceCapabilities) =>
                enrichPiSnapshot({
                  snapshot: currentSnapshot,
                  maintenanceCapabilities,
                  enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
                  publishSnapshot,
                }),
              ),
              Effect.provideService(HttpClient.HttpClient, httpClient),
              Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
            ),
        }).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderDriverError({
                driver: driverKind,
                instanceId,
                detail: `Failed to build ${flavor.label} snapshot.`,
                cause,
              }),
          ),
        );

        const auth =
          authPath === undefined
            ? undefined
            : yield* makeStepCodeAuth({
                ...account,
                instanceId,
                authPath,
                checkCanSignIn: snapshot.getSnapshot.pipe(
                  Effect.map(
                    (current) =>
                      current.enabled &&
                      current.installed &&
                      current.setup?.canAuthenticate === true,
                  ),
                ),
                refresh: snapshot.refresh,
              }).pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderDriverError({
                      driver: driverKind,
                      instanceId,
                      detail: "Failed to build Step Code sign-in.",
                      cause,
                    }),
                ),
              );

        return {
          instanceId,
          driverKind,
          continuationIdentity,
          displayName,
          accentColor,
          enabled,
          snapshot,
          // Forced refreshes (model picker, a sign-in failure) must probe, not reuse the stat cache.
          invalidateCaches: Effect.sync(() => {
            cachedStatus = undefined;
          }),
          snapshotForCwd: (workspaceCwd) =>
            !effectiveConfig.enabled
              ? snapshot.getSnapshot
              : Effect.all([
                  snapshot.getSnapshot,
                  discoverPiCommandsForCwd(effectiveConfig, processEnv, workspaceCwd, flavor).pipe(
                    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
                    Effect.mapError(
                      (cause) =>
                        new ProviderDriverError({
                          driver: driverKind,
                          instanceId,
                          detail: `Failed to discover ${flavor.label} workspace commands.`,
                          cause,
                        }),
                    ),
                  ),
                ]).pipe(
                  Effect.map(([machineSnapshot, commands]) => ({
                    ...machineSnapshot,
                    ...commands,
                  })),
                ),
          orchestrationAdapter,
          textGeneration,
          ...(auth ? { auth, signInCommand: "step login" } : {}),
        } satisfies ProviderInstance;
      }),
  };
}

export const PiDriver = makePiDriver(PI_FLAVOR, PiSettings);
export const StepCodeDriver = makePiDriver(STEP_CODE_FLAVOR, StepCodeSettings);
