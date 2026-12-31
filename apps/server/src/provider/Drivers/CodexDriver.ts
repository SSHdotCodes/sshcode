/**
 * CodexDriver — first concrete `ProviderDriver` in the new per-instance model.
 *
 * A driver is a plain value (not a Context.Service) whose `create()` returns
 * one `ProviderInstance` bundling:
 *   - `snapshot`   — the live `ManagedServerProvider` for this instance;
 *   - `adapter`    — the Codex session/turn/approval runtime;
 *   - `textGeneration` — commit/PR/branch/title generation via `codex exec`.
 *
 * Each call to `create()` captures the `codexConfig` argument in closures
 * owned by the returned instance. Two instances created with different
 * `homePath`s (e.g. `codex_personal` + `codex_work`) therefore run with
 * fully independent Codex app-server processes and `CODEX_HOME`
 * environments — no shared mutable state.
 *
 * Resource lifecycle: `create()` runs in a scope handed in by the registry.
 * Closing that scope releases the adapter's child processes, the managed
 * snapshot's refresh fibre, and the text-generation binaries' transient
 * scratch files. The registry uses this to tear down an instance when its
 * `providerInstances` entry disappears or its config changes.
 *
 * @module provider/Drivers/CodexDriver
 */
import { CodexSettings, ProviderDriverKind, type ServerProvider } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { HttpClient } from "effect/http";
import { ChildProcessSpawner } from "effect/process";

import { makeCodexTextGeneration } from "../../textGeneration/CodexTextGeneration.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ServerConfig from "../../config.ts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import {
  createCodexAdapterV2,
  type CodexAdapterV2DriverEnv,
} from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import { ProviderDriverError } from "../Errors.ts";
import * as ResetCreditCoordinator from "../resetCreditCoordinator.ts";
import {
  checkCodexProviderStatus,
  makePendingCodexProvider,
  makeCodexSkillsProbe,
  withCodexAppServerClient,
} from "../CodexProvider.ts";
import { resolveCodexLaunchArgs } from "../codexLaunchArgs.ts";
import { codexLaunchArgsWithSharedSkills } from "../../sharedSkills/library.ts";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import { applyCodexModelCatalog } from "../codexModelCatalog.ts";
import { isProviderVersionTooOld } from "../ModelManifest.ts";
import type { ProviderDriver, ProviderInstance } from "@t3tools/provider-core/server/driver";
import { withInstanceIdentity } from "@t3tools/provider-core/server/instanceIdentity";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  makeCachedProviderMaintenanceResolution,
  makePackageManagedProviderMaintenanceResolver,
  normalizeCommandPath,
  resolveProviderMaintenanceCapabilitiesEffect,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  statBinaryFingerprint,
  statPathsFingerprint,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import { isUsageLimitReadingStale } from "../usageLimitFreshness.ts";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import {
  codexContinuationIdentity,
  codexSignInCommand,
  CODEX_SQLITE_RECOVERY_GUIDANCE,
  materializeCodexShadowHome,
  mergeCodexEnvironment,
  resolveCodexHomeLayout,
  withCodexSqliteHome,
} from "./CodexHomeLayout.ts";
import { makeManagedCodexProvider } from "./CodexManagedProvider.ts";
import { codexUsageReader } from "./codexUsage.ts";
import * as CodexInstallation from "../CodexInstallation.ts";
import { loadCodexHostBrowser } from "../CodexDeveloperInstructions.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
const decodeCodexSettings = Schema.decodeSync(CodexSettings);

const DRIVER_KIND = ProviderDriverKind.make("codex");
/** Bounded single-entry stat cache TTL for unchanged Codex binaries/auth/config with fresh limits. */
const CODEX_STAT_CACHE_MAX_AGE_MS = 30 * 60_000;
// The standalone installer lays out `<CODEX_HOME>/packages/standalone/…`;
// CODEX_HOME is not always `~/.codex`.
function isCodexStandaloneCommandPath(commandPath: string): boolean {
  return normalizeCommandPath(commandPath).includes("/packages/standalone/");
}

/**
 * `codex update` replaces the standalone tree under `CODEX_HOME`. That tree
 * lives in the shared home even when an auth-overlay shadow home is in use
 * (the overlay only carries auth and a few local entries), so the updater
 * runs against `sharedHomePath` rather than the instance's effective home.
 */
function makeCodexMaintenanceResolver(sharedHomePath: string) {
  return makePackageManagedProviderMaintenanceResolver({
    provider: DRIVER_KIND,
    npmPackageName: "@openai/codex",
    nativeUpdate: {
      args: ["update"],
      isCommandPath: isCodexStandaloneCommandPath,
      env: { CODEX_HOME: sharedHomePath },
    },
  });
}

/**
 * Services the driver needs to materialize an instance. Surfaced as the
 * driver's `R` so the registry layer aggregates these across every
 * registered driver and the runtime satisfies them once.
 */
export type CodexDriverEnv =
  | CodexAdapterV2DriverEnv
  | ProviderHost.ProviderHost
  | ChildProcessSpawner.ChildProcessSpawner
  | ResetCreditCoordinator.ResetCreditCoordinator
  | Crypto.Crypto
  | FileSystem.FileSystem
  | HttpClient.HttpClient
  | ProviderLatestVersions.ProviderLatestVersions
  | ModelCatalog.ModelCatalog
  | Path.Path
  | ProviderEventLoggers.ProviderEventLoggers
  | ServerConfig.ServerConfig
  | ServerSecretStore.ServerSecretStore
  | ServerEnvironment.ServerEnvironmentIdentity
  | CodexInstallation.CodexInstallation;

export const CodexDriver: ProviderDriver<CodexSettings, CodexDriverEnv, Path.Path> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Codex",
    supportsMultipleInstances: true,
  },
  configSchema: CodexSettings,
  defaultConfig: (): CodexSettings => decodeCodexSettings({}),
  usage: codexUsageReader,
  create: ({ instanceId, displayName, accentColor, environment, enabled, config }) =>
    Effect.gen(function* () {
      if (config.setupMode === "managed")
        return yield* makeManagedCodexProvider({
          instanceId,
          displayName,
          accentColor,
          environment,
          enabled,
          config,
        });
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const serverConfig = yield* ServerConfig.ServerConfig;
      const resetCreditCoordinator = yield* ResetCreditCoordinator.ResetCreditCoordinator;
      const fileSystem = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const httpClient = yield* HttpClient.HttpClient;
      const latestVersions = yield* ProviderLatestVersions.ProviderLatestVersions;
      const modelCatalog = yield* ModelCatalog.ModelCatalog;
      const currentCatalog = modelCatalog.current(DRIVER_KIND);
      const homeLayout = yield* resolveCodexHomeLayout(config);
      const processEnv = withCodexSqliteHome(homeLayout, yield* mergeCodexEnvironment(environment));
      const skillHome = processEnv.HOME?.trim() || (yield* HostProcess.HomeDirectory);
      const launchArgsFor = (launchArgs: string | undefined, env: NodeJS.ProcessEnv) =>
        codexLaunchArgsWithSharedSkills(
          launchArgs,
          env,
          skillHome,
          serverConfig.stateDir,
          resolveCodexLaunchArgs,
        );
      const continuationIdentity = codexContinuationIdentity(homeLayout);
      const stampIdentity = withInstanceIdentity({
        instanceId,
        driverKind: DRIVER_KIND,
        displayName,
        accentColor,
        continuationGroupKey: continuationIdentity.continuationKey,
      });
      yield* materializeCodexShadowHome(homeLayout).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DRIVER_KIND,
              instanceId,
              detail:
                cause._tag === "CodexShadowHomeSqliteRecoveryRequiredError"
                  ? CODEX_SQLITE_RECOVERY_GUIDANCE
                  : cause.message,
              cause,
            }),
        ),
      );
      const effectiveConfig = {
        ...config,
        enabled,
        binaryPath: expandHomePath(config.binaryPath, yield* HostProcess.HomeDirectory),
        homePath: homeLayout.effectiveHomePath ?? "",
      } satisfies CodexSettings;
      const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
        resolveProviderMaintenanceCapabilitiesEffect(
          makeCodexMaintenanceResolver(homeLayout.sharedHomePath),
          {
            binaryPath: effectiveConfig.binaryPath,
            env: processEnv,
          },
        ).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, pathService),
        ),
      );

      const liveUsageLimitsRef = yield* Ref.make<ServerProvider["usageLimits"]>(undefined);
      const orchestrationAdapter = yield* createCodexAdapterV2(
        {
          instanceId,
          displayName,
          accentColor,
          environment,
          enabled,
          config,
        },
        {
          onUsageLimits: (update) =>
            snapshot.applyUsageLimits(update).pipe(
              Effect.andThen(snapshot.getSnapshot),
              Effect.flatMap((current) => Ref.set(liveUsageLimitsRef, current.usageLimits)),
            ),
          getUsageLimits: Effect.suspend(() =>
            snapshot.getSnapshot.pipe(Effect.map((value) => value.usageLimits)),
          ),
          hostBrowser: loadCodexHostBrowser(homeLayout.sharedHomePath).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
          ),
        },
      ).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DRIVER_KIND,
              instanceId,
              detail:
                cause.detail === CODEX_SQLITE_RECOVERY_GUIDANCE
                  ? CODEX_SQLITE_RECOVERY_GUIDANCE
                  : "SSHCode could not set up Codex. It tries again by itself.",
              cause,
            }),
        ),
      );

      const signInHome =
        homeLayout.effectiveHomePath ??
        (processEnv.CODEX_HOME?.trim() || homeLayout.sharedHomePath);
      const statPaths = [
        pathService.join(signInHome, "auth.json"),
        // Without folders of its own, an instance reads the settings beside its sign-in.
        ...["config.toml", "AGENTS.md"].map((name) =>
          pathService.join(
            homeLayout.effectiveHomePath === undefined ? signInHome : homeLayout.sharedHomePath,
            name,
          ),
        ),
      ];
      // Bounded single-entry stat cache per instance: skips spawning `codex app-server`
      // on periodic checks when binary, auth, and config are unchanged and limits are fresh.
      const statCacheRef = yield* Ref.make<{
        readonly binaryFp: string;
        readonly filesFp: string;
        readonly probedAt: number;
        readonly draft: ServerProviderDraft;
      } | null>(null);
      const bypassStatCacheRef = yield* Ref.make(false);

      // Build a managed snapshot whose settings never change — mutations come
      // in as instance rebuilds from the registry rather than in-place
      // updates. Pre-provide `ChildProcessSpawner` so the check fits
      // `makeManagedServerProvider.checkProvider`'s `R = never`.
      // Kick the TTL-gated manifest refresh in the background and classify
      // with the in-memory manifest, so a slow or hung fetch never delays the
      // provider check. A refresh that lands mid-probe applies on the next one.
      const checkProvider = modelCatalog.refreshInBackground.pipe(
        Effect.andThen(
          Effect.gen(function* () {
            const bypass = yield* Ref.getAndSet(bypassStatCacheRef, false);
            const [binaryFp, filesFp, now] = yield* Effect.all([
              statBinaryFingerprint(effectiveConfig.binaryPath, processEnv),
              statPathsFingerprint(statPaths),
              Clock.currentTimeMillis,
            ]);
            const cached = bypass ? null : yield* Ref.get(statCacheRef);
            if (
              cached !== null &&
              binaryFp !== null &&
              filesFp !== null &&
              cached.binaryFp === binaryFp &&
              cached.filesFp === filesFp &&
              now - cached.probedAt < CODEX_STAT_CACHE_MAX_AGE_MS
            ) {
              const publishedLimits = yield* Ref.get(liveUsageLimitsRef);
              const limits = publishedLimits ?? cached.draft.usageLimits;
              const limitsFresh =
                limits?.unavailable?.reason === "unsupported" ||
                (limits !== undefined && !isUsageLimitReadingStale(DRIVER_KIND, limits, now));
              if (limitsFresh) {
                const catalog = yield* currentCatalog;
                const checkedAt = DateTime.formatIso(yield* DateTime.now);
                return stampIdentity(
                  applyCodexModelCatalog(
                    {
                      ...cached.draft,
                      checkedAt,
                      ...(limits ? { usageLimits: limits } : {}),
                    },
                    catalog,
                  ),
                );
              }
            }
            const [draft, catalog] = yield* Effect.all(
              [checkCodexProviderStatus(effectiveConfig, undefined, processEnv), currentCatalog],
              { concurrency: "unbounded" },
            );
            yield* Ref.set(liveUsageLimitsRef, draft.usageLimits);
            if (draft.status === "ready" && binaryFp !== null && filesFp !== null) {
              yield* Ref.set(statCacheRef, {
                binaryFp,
                filesFp,
                probedAt: yield* Clock.currentTimeMillis,
                draft,
              });
            } else {
              yield* Ref.set(statCacheRef, null);
            }
            return stampIdentity(applyCodexModelCatalog(draft, catalog));
          }),
        ),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, pathService),
      );
      const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
      const snapshot = yield* makeManagedServerProvider<ProviderSnapshotSettings<CodexSettings>>({
        resolveMaintenance,
        getSettings: snapshotSettings.getSettings,
        streamSettings: snapshotSettings.streamSettings,
        haveSettingsChanged: haveProviderSnapshotSettingsChanged,
        initialSnapshot: (settings) =>
          Effect.zipWith(
            makePendingCodexProvider(settings.provider),
            currentCatalog,
            (draft, catalog) => stampIdentity(applyCodexModelCatalog(draft, catalog)),
          ),
        checkProvider,
        isVersionTooOld: (version) => isProviderVersionTooOld("codex", version),
        signInFiles: [pathService.join(signInHome, "auth.json")],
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
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DRIVER_KIND,
              instanceId,
              detail: `SSHCode could not set up Codex. It tries again by itself. (${cause.message ?? String(cause)})`,
              cause,
            }),
        ),
      );
      const managedSnapshot = {
        ...snapshot,
        refresh: Ref.set(bypassStatCacheRef, true).pipe(Effect.andThen(snapshot.refresh)),
      };
      const signInCommand = yield* codexSignInCommand(signInHome);
      const textGeneration = yield* makeCodexTextGeneration(
        effectiveConfig,
        processEnv,
        snapshot.getSnapshot.pipe(Effect.map((value) => value.models)),
      );
      const probeSkills = yield* makeCodexSkillsProbe().pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const snapshotForCwd = Effect.fnUntraced(function* (cwd: string) {
        const machineSnapshot = yield* snapshot.getSnapshot;
        // A pending health check also reports installed: false. Let that first scan run.
        if (
          !effectiveConfig.enabled ||
          (!machineSnapshot.installed && machineSnapshot.status === "error")
        ) {
          return machineSnapshot;
        }
        const skills = yield* probeSkills({
          binaryPath: effectiveConfig.binaryPath,
          homePath: effectiveConfig.homePath,
          launchArgs: launchArgsFor(effectiveConfig.launchArgs, processEnv),
          cwd,
          environment: processEnv,
        }).pipe(
          Effect.timeout("20 seconds"),
          Effect.mapError(
            (cause) =>
              new ProviderDriverError({
                driver: DRIVER_KIND,
                instanceId,
                detail: "The Codex skills of this project could not be read. Try again.",
                cause,
              }),
          ),
        );
        return { ...machineSnapshot, skills };
      });

      // Redemption spends something on the user's account. It serialises on
      // the account (instances sharing a Codex home share the credit), keeps
      // one idempotency key until Codex reports an outcome, and is bounded so
      // a hung app-server cannot hold the account lock.
      // A shadow home or CODEX_HOME can name a different login even when chats are shared.
      const accountKey = `codex:${pathService.resolve(signInHome)}`;
      const consumeResetCredit: NonNullable<ProviderInstance["consumeResetCredit"]> = () =>
        resetCreditCoordinator
          .redeem(accountKey, (idempotencyKey) =>
            Effect.gen(function* () {
              const { client } = yield* withCodexAppServerClient({
                binaryPath: effectiveConfig.binaryPath,
                homePath: effectiveConfig.homePath,
                launchArgs: launchArgsFor(effectiveConfig.launchArgs, processEnv),
                // Account-level request; any directory serves, same as the status probe.
                cwd: process.cwd(),
                environment: processEnv,
              });
              const response = yield* client.request("account/rateLimitResetCredit/consume", {
                idempotencyKey,
              });
              return response.outcome;
            }).pipe(Effect.scoped, Effect.timeout("20 seconds")),
          )
          .pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.mapError(
              (cause) =>
                new ProviderDriverError({
                  driver: DRIVER_KIND,
                  instanceId,
                  detail: "Codex could not use the reset. Try again.",
                  cause,
                }),
            ),
            // The windows just changed; re-probe so the snapshot says so. A
            // failed probe republishes the pre-redemption limits rather than
            // marking them failed, so "confirmed" means `checkedAt` moved
            // past what was published before the redemption started. Only a
            // reset claims the limits changed, so only a reset reports an
            // unconfirmed refresh.
            Effect.tap((outcome) =>
              Effect.gen(function* () {
                const before = (yield* managedSnapshot.getSnapshot).usageLimits?.checkedAt;
                const refreshed = yield* managedSnapshot.refresh;
                const after = refreshed.usageLimits?.checkedAt;
                if (
                  outcome === "reset" &&
                  (after === undefined ||
                    after === before ||
                    refreshed.usageLimits?.unavailable?.reason === "probeFailed")
                ) {
                  return yield* new ProviderDriverError({
                    driver: DRIVER_KIND,
                    instanceId,
                    detail:
                      "The reset was applied, but Codex could not confirm the new limits. Refresh to check.",
                  });
                }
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
        snapshot: managedSnapshot,
        invalidateCaches: Ref.set(statCacheRef, null).pipe(
          Effect.andThen(Ref.set(liveUsageLimitsRef, undefined)),
          Effect.andThen(snapshot.invalidate ?? Effect.void),
        ),
        ...(processEnv.OPENAI_API_KEY?.trim() ? {} : { signInCommand }),
        snapshotForCwd,
        consumeResetCredit,
        orchestrationAdapter,
        textGeneration,
      } satisfies ProviderInstance;
    }),
};
