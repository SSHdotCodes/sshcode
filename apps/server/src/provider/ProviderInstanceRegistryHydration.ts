/**
 * ProviderInstanceRegistryHydration — derive a `ProviderInstanceConfigMap`
 * from `ServerSettings` and keep `ProviderInstanceRegistry` in sync with it.
 *
 * `settings.providerInstances` is the source of truth. Every built-in driver
 * with a default instance also runs at `defaultInstanceIdForDriver(kind)`
 * when that slot has no entry, using the driver's default config, so a fresh
 * install shows its built-in providers without writing settings first.
 *
 * Hot-reload
 * ----------
 * On layer build we:
 *   1. Read the current `ServerSettings` once and use it to seed the
 *      registry's initial state via `ProviderInstanceRegistry.layer`.
 *   2. Fork a daemon fiber (lifetime tied to the layer's scope) that
 *      acquires `ServerSettingsService.subscribeChanges` and calls
 *      `ProviderInstanceRegistryMutator.reconcile` on every emission.
 *
 * Failures inside the watcher are logged and swallowed so a single bad
 * settings emission cannot kill the registry. Unknown drivers and invalid
 * configs already round-trip through the registry's own "unavailable"
 * shadow bucket.
 *
 * @module provider/ProviderInstanceRegistryHydration
 */
import {
  defaultInstanceIdForDriver,
  MODELSCOPE_API_KEY_ENV,
  MODELSCOPE_QWEN_DISPLAY_NAME,
  MODELSCOPE_QWEN_HOME_DIR_NAME,
  MODELSCOPE_QWEN_INSTANCE_ID,
  MODELSCOPE_SHARED_KEY_ID,
  ProviderDriverKind,
  providerInstanceConfigEnabledFlag,
  resolveProviderInstanceEnabled,
  SharedKeyId,
  type ProviderInstanceConfig,
  type ProviderInstanceConfigMap,
  type ProviderInstanceId,
  ServerSettings,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";

import * as Settings from "../serverSettings.ts";
import { findStepCodeBinary, StepCodeDriver } from "@t3tools/provider-pi/server";
import { BUILT_IN_DRIVERS, type BuiltInDriversEnv } from "./builtInDrivers.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderInstanceRegistryMutator from "./ProviderInstanceRegistryMutator.ts";
import * as ProviderOrchestrationAdapterInfrastructure from "./ProviderOrchestrationAdapterInfrastructure.ts";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as ProviderHostLive from "./ProviderHostLive.ts";
import type * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import type * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";

type ProviderInstanceRegistryHydrationEnv =
  | Exclude<
      BuiltInDriversEnv,
      | ProviderOrchestrationAdapterInfrastructure.ProviderOrchestrationAdapterInfrastructure
      | AcpRegistrySupport.AcpRegistryCatalog
      | ProviderHost.ProviderHost
    >
  | Settings.ServerSettingsService
  // Requirements of the `ProviderHost.ProviderHost` the drivers receive.
  | BackgroundPolicy.BackgroundPolicy
  | ServerConfig.ServerConfig;

/**
 * Built-in `Qwen Code · ModelScope` instance backed by its own isolated
 * `QWEN_HOME` and linked to the `modelscope` shared key. Stays not set up
 * until the user pastes the `modelscope` key in Settings.
 */
export function modelScopeBuiltInInstances(
  qwenHome: string,
): Readonly<Record<string, ProviderInstanceConfig>> {
  return {
    [MODELSCOPE_QWEN_INSTANCE_ID]: {
      driver: ProviderDriverKind.make("acpRegistry"),
      displayName: MODELSCOPE_QWEN_DISPLAY_NAME,
      enabled: true,
      trainsOnContent: true,
      hideLimitRing: true,
      config: {
        source: "registry",
        agentId: "qwen-code",
      },
      environment: [
        { name: "QWEN_HOME", value: qwenHome, sensitive: false },
        {
          name: MODELSCOPE_API_KEY_ENV,
          value: "",
          sensitive: true,
          sharedKey: SharedKeyId.make(MODELSCOPE_SHARED_KEY_ID),
        },
      ],
    },
  };
}

function resolveBuiltInEnvironment(
  environment: ProviderInstanceConfig["environment"],
  sharedKeys: ServerSettings["sharedKeys"],
): ProviderInstanceConfig["environment"] {
  if (environment === undefined) return undefined;
  let changed = false;
  const resolved = environment.map((variable) => {
    if (variable.sharedKey === undefined) return variable;
    const nextValue = sharedKeys[variable.sharedKey]?.value ?? "";
    if (nextValue === variable.value) return variable;
    changed = true;
    return { ...variable, value: nextValue };
  });
  return changed ? resolved : environment;
}

/**
 * Explicit `providerInstances` entries plus an implicit default instance for
 * each built-in driver whose default slot is empty. Pure so the hydration
 * rule can be tested without layers.
 */
export const deriveProviderInstanceConfigMap = (
  settings: ServerSettings,
  builtInInstances: Readonly<Record<string, ProviderInstanceConfig>> = {},
  includeDefaults = true,
): ProviderInstanceConfigMap => {
  const merged: Record<string, ProviderInstanceConfig> = { ...settings.providerInstances };

  for (const driver of includeDefaults ? BUILT_IN_DRIVERS : []) {
    if (driver.metadata.hasDefaultInstance === false) continue;
    const instanceId = defaultInstanceIdForDriver(driver.driverKind);
    if (instanceId in merged) continue;
    merged[instanceId] = { driver: driver.driverKind };
  }

  // Explicit settings take precedence over the built-in ModelScope instance.
  // Built-in ModelScope stays unregistered until the `modelscope` shared key exists so agents,
  // pickers, and account balancing see nothing for users who do not use it.
  for (const [instanceId, instance] of Object.entries(builtInInstances)) {
    if (instanceId in merged) continue;
    if (
      instanceId === MODELSCOPE_QWEN_INSTANCE_ID &&
      !(settings.sharedKeys[MODELSCOPE_SHARED_KEY_ID]?.value.trim() ?? "")
    ) {
      continue;
    }
    const environment = resolveBuiltInEnvironment(instance.environment, settings.sharedKeys);
    merged[instanceId] =
      environment === undefined || environment === instance.environment
        ? instance
        : { ...instance, environment };
  }

  // A project that turns an instance on needs it alive and probed even when
  // the machine itself has it off, or a thread in that project would route
  // to an instance nobody ever checked in on. Fold every project's
  // `providerInstances[id].enabled` overrides in: an instance already enabled
  // is untouched, and one absent from settings entirely (deleted) stays out.
  for (const overrides of Object.values(settings.projectSettingsOverrides)) {
    for (const [rawInstanceId, projectOverride] of Object.entries(
      overrides?.providerInstances ?? {},
    )) {
      if (projectOverride.enabled !== true) continue;
      const instanceId = rawInstanceId as ProviderInstanceId;
      const existing = merged[instanceId];
      if (existing === undefined || resolveProviderInstanceEnabled(existing)) continue;
      merged[instanceId] = {
        ...existing,
        enabled: true,
        ...(providerInstanceConfigEnabledFlag(existing.config) === false
          ? { config: { ...(existing.config as Record<string, unknown>), enabled: true } }
          : {}),
      };
    }
  }

  return merged as ProviderInstanceConfigMap;
};

const SETTINGS_REREAD_FIRST = "1 second";
const SETTINGS_REREAD = Schedule.min([
  Schedule.exponential("1 second"),
  Schedule.spaced("30 seconds"),
]);

/**
 * Layer that consumes `ProviderInstanceRegistryMutator` and forks a
 * settings-watcher fiber. The fiber's lifetime is tied to the enclosing
 * layer scope (process lifetime in production), so it is interrupted on
 * shutdown without leaking.
 *
 * Errors inside the watcher are logged and swallowed — the registry's own
 * "unavailable" bucket already absorbs unknown drivers and invalid
 * configs, so the only way the watcher could fail is a settings stream
 * tear-down, which logs and exits cleanly.
 */
export const layerSettingsWatcher = (
  builtInInstances: Readonly<Record<string, ProviderInstanceConfig>>,
  /** False when the registry started empty because the settings could not be read. */
  settingsWereRead = true,
) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const mutator = yield* ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator;
      const serverSettings = yield* Settings.ServerSettingsService;
      // A synchronous credential refresh can run ahead of queued settings notifications.
      // Read under the write lock so an older notification cannot restore an old key.
      const readAndReconcile = serverSettings.withSettingsSnapshot((current) =>
        mutator.reconcile(deriveProviderInstanceConfigMap(current, builtInInstances)),
      );
      const failed = Effect.catchCause((cause: Cause.Cause<never>) =>
        Effect.logError("ProviderInstanceRegistry reconcile failed", cause),
      );
      const scope = yield* Effect.scope;
      let tryingAgain = false;
      // The settings or a saved key could not be read just now: without another try, what the
      // user changed would wait for the next change.
      const tryAgain = Effect.suspend(() => {
        if (tryingAgain) return Effect.void;
        tryingAgain = true;
        return readAndReconcile.pipe(
          Effect.delay(SETTINGS_REREAD_FIRST),
          Effect.retry(SETTINGS_REREAD),
          Effect.ensuring(Effect.sync(() => (tryingAgain = false))),
          Effect.orDie,
          failed,
          Effect.forkIn(scope),
          Effect.asVoid,
        );
      });
      const reconcile = readAndReconcile.pipe(
        // Only which step failed: the cause belongs to a saved key.
        Effect.catch((error) =>
          Effect.logWarning("Could not read the provider settings. Trying again.", {
            operation: error.operation,
          }).pipe(Effect.andThen(tryAgain)),
        ),
        failed,
      );
      const settingsChanges = yield* serverSettings.subscribeChanges;
      yield* settingsChanges.pipe(
        Stream.runForEach(() => reconcile),
        Effect.forkScoped,
      );
      if (!settingsWereRead) yield* tryAgain;
    }),
  );

/**
 * Hydrate `ProviderInstanceRegistry` from `ServerSettings` and keep it in
 * sync with subsequent `streamChanges` emissions.
 *
 * The Layer's two halves:
 *   - `ProviderInstanceRegistry.layer` produces the registry +
 *     mutator from the initial config map. Its scope owns every
 *     per-instance child scope created during reconcile.
 *   - `SettingsWatcherLive` consumes the mutator, acquires its settings
 *     subscription before forking, and runs a daemon fiber in the same scope.
 *
 * Composing via `Layer.provideMerge` makes the watcher's deps available
 * from the mutable layer while still surfacing the registry as an output.
 * The mutator tag is technically also exposed; only this module imports
 * it, so the visibility leak is harmless in practice.
 */
export const layer: Layer.Layer<
  | ProviderInstanceRegistry.ProviderInstanceRegistry
  | ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
  never,
  ProviderInstanceRegistryHydrationEnv
> = Layer.unwrap(
  Effect.gen(function* () {
    const serverSettings = yield* Settings.ServerSettingsService;
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const initialSettings: ServerSettings | undefined = yield* serverSettings.getSettings.pipe(
      Effect.orElseSucceed(() => undefined),
    );
    const env = yield* HostProcess.Environment;
    // QA fixtures select their own binaries. Never launch a host CLI from them.
    const stepBinary =
      !env.T3CODE_QA_SANDBOX && !env.VITEST ? yield* findStepCodeBinary(env) : null;
    const builtInInstances = {
      ...modelScopeBuiltInInstances(path.join(config.stateDir, MODELSCOPE_QWEN_HOME_DIR_NAME)),
      ...(stepBinary
        ? {
            [StepCodeDriver.driverKind]: {
              driver: StepCodeDriver.driverKind,
              enabled: true,
              // Step Plan does not train general models on conversations by default.
              trainsOnContent: false,
            },
          }
        : {}),
    };
    const initialConfigMap =
      initialSettings === undefined
        ? ({} as ProviderInstanceConfigMap)
        : deriveProviderInstanceConfigMap(initialSettings, builtInInstances);

    const layerMutable = ProviderInstanceRegistry.layer({
      drivers: BUILT_IN_DRIVERS,
      configMap: initialConfigMap,
    }).pipe(
      Layer.provide(ProviderOrchestrationAdapterInfrastructure.layer),
      Layer.provide(AcpRegistrySupport.layerFromHost),
      Layer.provide(ProviderHostLive.layer),
    );

    return layerSettingsWatcher(builtInInstances, initialSettings !== undefined).pipe(
      Layer.provideMerge(layerMutable),
    );
  }),
) as Layer.Layer<
  | ProviderInstanceRegistry.ProviderInstanceRegistry
  | ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
  never,
  ProviderInstanceRegistryHydrationEnv
>;
