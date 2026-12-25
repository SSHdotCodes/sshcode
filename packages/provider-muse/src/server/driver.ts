import { ProviderDriverKind } from "@t3tools/contracts";
import { MuseSettings } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Crypto from "effect/Crypto";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { museUsageReader } from "./usage.ts";
import { makeMuseTextGeneration } from "./textGeneration.ts";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { makeMuseAdapterV2 } from "./adapter.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  checkMuseProviderStatus,
  makePendingMuseProvider,
  withMuseSignInRequired,
} from "./status.ts";
import { makeMuseAuth } from "./auth.ts";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import { enrichMuseSnapshot, latestMuseVersion, museMaintenance } from "./maintenance.ts";
import { makeMuseEnvironment } from "./sdk.ts";
import {
  type MuseAccountUsage,
  readMuseAccountUsage,
  recallMuseWeek,
  rememberMuseWeek,
} from "./usageLimits.ts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import {
  makeCachedProviderMaintenanceResolution,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";

const DRIVER_KIND = ProviderDriverKind.make("muse");
const decodeMuseSettings = Schema.decodeSync(MuseSettings);

export type MuseDriverEnv =
  | Crypto.Crypto
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | Path.Path
  | ProviderEventLoggers.ProviderEventLoggers;

export const MuseDriver: ProviderDriver<MuseSettings, MuseDriverEnv, Path.Path> = {
  driverKind: DRIVER_KIND,
  metadata: { displayName: "Muse Code", supportsMultipleInstances: true },
  usage: museUsageReader,
  configSchema: MuseSettings,
  defaultConfig: () => decodeMuseSettings({}),
  create: ({ instanceId, displayName, accentColor, environment, enabled, config }) =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const httpClient = yield* HttpClient.HttpClient;
      const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
      const host = yield* ProviderHost.ProviderHost;
      const eventLoggers = yield* ProviderEventLoggers.ProviderEventLoggers;
      const { cwd } = host.paths;
      const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
      const hostEnvironment = yield* HostProcess.Environment;
      // Drop an inherited META_API_KEY so Muse uses its login; an instance value still wins.
      const processEnvironment = yield* mergeProviderInstanceEnvironment(
        environment,
        makeMuseEnvironment(hostEnvironment),
      );
      const effectiveConfig = {
        ...config,
        enabled,
        binaryPath: expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
      } satisfies MuseSettings;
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
      const resolveInstallation = yield* makeCachedProviderMaintenanceResolution(
        resolveProviderMaintenanceCapabilitiesEffect(museMaintenance, {
          binaryPath: effectiveConfig.binaryPath,
          env: processEnvironment,
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      );
      const resolveMaintenance = (options?: { readonly fresh?: boolean }) =>
        Effect.gen(function* () {
          const capabilities = yield* resolveInstallation(options);
          // The maintenance runner requests fresh capabilities around an explicit update
          // and needs the native target version to verify that the command actually upgraded.
          const latestVersion = options?.fresh
            ? yield* latestMuseVersion(processEnvironment, { fresh: true }).pipe(
                Effect.provideService(HttpClient.HttpClient, httpClient),
                Effect.provideService(
                  ProviderLatestVersions.ProviderLatestVersions,
                  latestVersions,
                ),
              )
            : undefined;
          return latestVersion !== undefined ? { ...capabilities, latestVersion } : capabilities;
        });
      const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
      const home = processEnvironment.HOME || (yield* HostProcess.HomeDirectory);
      const authPath = path.resolve(
        cwd,
        processEnvironment.MUSE_AUTH_PATH ||
          path.join(
            processEnvironment.XDG_CONFIG_HOME || path.join(home, ".config"),
            "muse/auth.json",
          ),
      );
      // The last allowance Muse put numbers on; an unused window's week carries over from it.
      // One small file keeps the week across a restart.
      const weekFilePath = path.join(
        host.paths.providerStatusCacheDir,
        `muse-week-${instanceId.replace(/[^a-zA-Z0-9_-]/g, "_")}.json`,
      );
      let lastUsage: MuseAccountUsage | undefined = yield* fileSystem
        .readFileString(weekFilePath)
        .pipe(
          Effect.map(recallMuseWeek),
          Effect.orElseSucceed(() => undefined),
        );
      let savedWeekKey = lastUsage ? rememberMuseWeek(lastUsage)?.key : undefined;
      // Muse never says whose allowance it reports, so another sign-in starts without a week.
      const forgetWeek = Effect.suspend(() => {
        if (lastUsage === undefined) return Effect.void;
        lastUsage = undefined;
        savedWeekKey = undefined;
        return fileSystem.remove(weekFilePath, { force: true }).pipe(Effect.ignore);
      });
      const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<MuseSettings>>({
        resolveMaintenance,
        getSettings: snapshotSettings.getSettings,
        streamSettings: snapshotSettings.streamSettings,
        haveSettingsChanged: haveProviderSnapshotSettingsChanged,
        initialSnapshot: (settings) =>
          makePendingMuseProvider(settings.provider).pipe(Effect.map(stampIdentity)),
        signInFiles: [authPath],
        onSignInFilesChanged: forgetWeek,
        checkProvider: checkMuseProviderStatus(effectiveConfig, processEnvironment, cwd).pipe(
          // A plan's allowance is also the one sign-in signal Muse gives without a turn.
          Effect.flatMap((current) =>
            effectiveConfig.enabled && current.installed && current.status === "ready"
              ? readMuseAccountUsage(effectiveConfig, processEnvironment, cwd, lastUsage).pipe(
                  Effect.tap((usage) => {
                    if (usage.unused || usage.usageLimits.unavailable) return Effect.void;
                    lastUsage = usage;
                    const week = rememberMuseWeek(usage);
                    if (week === undefined || week.key === savedWeekKey) return Effect.void;
                    savedWeekKey = week.key;
                    return writeFileStringAtomically({
                      filePath: weekFilePath,
                      contents: week.contents,
                    }).pipe(Effect.ignore);
                  }),
                  Effect.map(({ tier, usageLimits, signedOut }) =>
                    signedOut
                      ? withMuseSignInRequired(current)
                      : {
                          ...current,
                          auth: tier
                            ? { ...current.auth, status: "authenticated" as const, label: tier }
                            : current.auth,
                          usageLimits,
                        },
                  ),
                )
              : Effect.succeed(current),
          ),
          Effect.tap(({ auth }) => (auth.status === "unauthenticated" ? forgetWeek : Effect.void)),
          Effect.map(stampIdentity),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
        enrichSnapshot: ({ settings, snapshot: currentSnapshot, publishSnapshot }) =>
          resolveMaintenance().pipe(
            Effect.flatMap((maintenanceCapabilities) =>
              enrichMuseSnapshot({
                snapshot: currentSnapshot,
                maintenanceCapabilities,
                enableProviderUpdateChecks: settings.enableProviderUpdateChecks,
                environment: processEnvironment,
              }),
            ),
            Effect.provideService(HttpClient.HttpClient, httpClient),
            Effect.provideService(ProviderLatestVersions.ProviderLatestVersions, latestVersions),
            Effect.flatMap(publishSnapshot),
          ),
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DRIVER_KIND,
              instanceId,
              detail: "SSHCode could not set up Muse Code. It tries again by itself.",
              cause,
            }),
        ),
      );
      const auth = yield* makeMuseAuth({
        instanceId,
        binaryPath: effectiveConfig.binaryPath,
        environment: processEnvironment,
        cwd,
        authPath,
        checkCanSignIn: snapshot.getSnapshot.pipe(
          Effect.map(
            (current) =>
              current.enabled && current.installed && current.setup?.canAuthenticate === true,
          ),
        ),
        refresh: snapshot.refresh,
      });
      const modelCatalog = snapshot.getSnapshot.pipe(Effect.map((current) => current.models));
      const orchestrationAdapter = yield* makeMuseAdapterV2({
        instanceId,
        settings: effectiveConfig,
        environment: processEnvironment,
        modelCatalog,
        ...(eventLoggers.native ? { nativeEventLogger: eventLoggers.native } : {}),
        continuationRequests,
      });
      const textGeneration = yield* makeMuseTextGeneration(effectiveConfig, {
        environment: processEnvironment,
        modelCatalog,
      });
      return {
        instanceId,
        driverKind: DRIVER_KIND,
        continuationIdentity,
        displayName,
        accentColor,
        enabled,
        snapshot,
        orchestrationAdapter,
        textGeneration,
        auth,
      } satisfies ProviderInstance;
    }),
};
