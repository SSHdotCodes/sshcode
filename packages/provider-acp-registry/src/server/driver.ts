import {
  isModelScopeQwenInstanceId,
  MODELSCOPE_API_KEY_ENV,
  MODELSCOPE_FIXED_QWEN4_MAX_DISPLAY_NAME,
  MODELSCOPE_FIXED_QWEN4_MAX_MODEL_ID,
  MODELSCOPE_QWEN_HOME_DIR_NAME,
  officialAcpRegistryIconUrlForAgentId,
  ProviderDriverKind,
  resolveOfficialAcpRegistryIconUrl,
  TextGenerationError,
  type AcpRegistryOperationError,
  type AcpRegistryProbeAuthMethod,
  type AcpRegistryProbeModel,
  type CustomModelSetting,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { AcpRegistrySettings, isRegistryAcpInstance } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { AcpRegistryAdapterV2Driver, type AcpRegistryAdapterV2DriverEnv } from "./adapter.ts";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import { ProviderDriverError } from "@t3tools/provider-core/server/errors";
import { makeManagedServerProvider } from "@t3tools/provider-core/server/managedProvider";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import {
  defaultProviderContinuationIdentity,
  type ProviderDriver,
  type ProviderInstance,
} from "@t3tools/provider-core/server/driver";
import { providerModelsFromSettings } from "@t3tools/provider-core/server/snapshotProbe";
import {
  createProviderVersionAdvisory,
  makeCachedProviderMaintenanceResolution,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
  type ProviderSnapshotSettings,
} from "@t3tools/provider-core/server/snapshotSettings";
import {
  type AcpRegistryAvailableCommands,
  type AcpRegistryConfigurationProbe,
  type AcpRegistryConfigurationProbeResult,
  type AcpRegistryLiveConfiguration,
  type AcpRegistrySavedModelIds,
  deleteAcpRegistrySession,
  disableAcpRegistryProvider,
  isListedAcpRegistryModel,
  listAcpRegistrySessions,
  listAcpRegistryProviders,
  logoutAcpRegistry,
  probeAcpRegistryConfiguration,
  setAcpRegistryProvider,
} from "./probe.ts";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import * as AcpRegistryRuntimeCoordinator from "./AcpRegistryRuntimeCoordinator.ts";
import * as AcpRegistryAuth from "./auth.ts";
import * as AcpRegistryAuthenticationState from "./authenticationState.ts";
import { withDevinLightningSpeed, withoutDevinEffortSuffix } from "./devinAcp.ts";
import {
  makeDevinUsageLimitsProbe,
  readLatestDevinPlanFingerprint,
  resolveDevinCacheDir,
  resolveDevinCredentialsPath,
} from "./devinUsageLimits.ts";
import { readMistralUsageLimits } from "./mistralUsageLimits.ts";
import {
  ensureMiniMaxDataContributionOff,
  isMiniMaxCode,
  MINIMAX_API_KEY_ENV,
  MINIMAX_DATA_DIR_ENV,
  withMiniMaxEnvironment,
} from "./minimaxAcp.ts";
import { readMiniMaxUsageLimits } from "./minimaxUsageLimits.ts";
import {
  discoverModelScopeModels,
  MODELSCOPE_NOT_SET_UP_MESSAGE,
  ModelScopeEndpoints,
  readModelScopeUsageLimits,
  syncModelScopeQwenHomeSettings,
  type ModelScopeCatalogModel,
} from "./modelscope.ts";
import { makeAcpRegistryLearnedModelOptions } from "./learnedModelOptions.ts";
import { readVibeConfiguredAliases, withVibeConfiguredAliases } from "./vibeConfiguredAliases.ts";

const DRIVER_KIND = ProviderDriverKind.make("acpRegistry");
const decodeSettings = Schema.decodeSync(AcpRegistrySettings);
// How long a successful discovery probe stays valid. Periodic health
// refreshes reuse it instead of spawning a fresh disposable ACP session;
// failed or unauthenticated probes back off exponentially on background polls
// while explicit refresh clears the backoff immediately so a completed sign-in
// or recovery is detected on demand.
const PROBE_SUCCESS_TTL_MS = 2 * 60 * 60 * 1_000;
const PROBE_FAILURE_BACKOFF_BASE_MS = 60_000;
const PROBE_FAILURE_BACKOFF_MAX_MS = 15 * 60 * 1_000;
/** A check that failed this often in a row is the agent's state, no longer a check under way. */
const PROBE_FAILURES_UNTIL_SHOWN = 2;
const EMPTY_CAPABILITIES = createModelCapabilities({ optionDescriptors: [] });

const makeUnsupportedTextGeneration = (): ProviderTextGeneration => {
  const unsupported = (operation: string) =>
    Effect.fail(
      new TextGenerationError({
        operation,
        detail:
          "This agent cannot write titles and messages for SSHCode. Pick another model in Settings.",
      }),
    );
  return {
    generateCommitMessage: () => unsupported("generateCommitMessage"),
    generatePrContent: () => unsupported("generatePrContent"),
    generateBranchName: () => unsupported("generateBranchName"),
    generateThreadTitle: () => unsupported("generateThreadTitle"),
    generateChatTabs: () => unsupported("generateChatTabs"),
    generateReviewGuide: () => unsupported("generateReviewGuide"),
  };
};

function modelsFromDiscovery(
  discovery:
    | Pick<
        AcpRegistryLiveConfiguration,
        "models" | "currentModelId" | "configOptions" | "modelOptionIds"
      >
    | undefined,
  customModels: ReadonlyArray<CustomModelSetting>,
  previousModels: ReadonlyArray<ServerProviderModel> = [],
  hiddenModelPrefixes: ReadonlyArray<string> = [],
  defaultModelId: string | null | undefined = discovery?.currentModelId,
): ReadonlyArray<ServerProviderModel> {
  const advertised = discovery?.models ?? [];
  const discovered = advertised.filter((model) =>
    isListedAcpRegistryModel(model.id, hiddenModelPrefixes),
  );
  // Discovered session config options and modes drive the composer's generic
  // option controls per thread.
  const capabilities =
    discovery === undefined || discovery.configOptions.length === 0
      ? EMPTY_CAPABILITIES
      : createModelCapabilities({ optionDescriptors: discovery.configOptions });
  // Model-specific options describe only the session's current model; other
  // models keep the shared ones plus what an earlier session reported for them.
  const modelOptionIds = new Set(discovery?.modelOptionIds ?? []);
  const shared = (discovery?.configOptions ?? []).filter(
    (descriptor) => !modelOptionIds.has(descriptor.id),
  );
  const sharedIds = new Set(shared.map((descriptor) => descriptor.id));
  const capabilitiesFor = ({ id: slug, reasoningEffort, options }: AcpRegistryProbeModel) => {
    // A mode-only session update can arrive after a probe learned this model's effort.
    // Only a completed probe read or live model-specific options replace those choices.
    if (slug === discovery?.currentModelId && (options !== undefined || modelOptionIds.size > 0))
      return capabilities;
    // Options the probe read by switching to the model come first; then the levels a model
    // advertises replace the ones an earlier session reported.
    if (options !== undefined) {
      const optionDescriptors = [
        ...shared,
        ...options.filter((descriptor) => !sharedIds.has(descriptor.id)),
      ];
      return optionDescriptors.length === 0
        ? EMPTY_CAPABILITIES
        : createModelCapabilities({ optionDescriptors });
    }
    const own = (
      previousModels.find((model) => model.slug === slug)?.capabilities?.optionDescriptors ?? []
    ).filter(
      (descriptor) =>
        !sharedIds.has(descriptor.id) &&
        (reasoningEffort === undefined ||
          descriptor.type !== "select" ||
          descriptor.role !== "reasoning"),
    );
    const optionDescriptors = [...shared, ...own, ...(reasoningEffort ? [reasoningEffort] : [])];
    return optionDescriptors.length === 0
      ? EMPTY_CAPABILITIES
      : createModelCapabilities({ optionDescriptors });
  };
  // "Default" stands in for an agent that advertises no models. A catalog emptied by the
  // hidden prefixes gets none: picking it would run the very model that was hidden.
  const builtInModels: ReadonlyArray<ServerProviderModel> =
    advertised.length === 0
      ? [
          {
            slug: "default",
            name: "Default",
            isCustom: false,
            isDefault: true,
            capabilities,
          },
        ]
      : discovered.map((model) => ({
          slug: model.id,
          name: model.name,
          isCustom: false,
          ...(model.id === defaultModelId ? { isDefault: true } : {}),
          capabilities: capabilitiesFor(model),
        }));
  return providerModelsFromSettings(builtInModels, customModels, capabilities);
}

export function acpRegistrySnapshotReadiness(
  inspection:
    | AcpRegistrySupport.AcpRegistryInspection
    | { readonly status: "failed"; readonly message: string },
): Pick<ServerProvider, "installed" | "version" | "status" | "message"> {
  switch (inspection.status) {
    case "ready":
      return { installed: true, version: inspection.version, status: "ready" };
    case "unconfigured":
      return {
        installed: false,
        version: null,
        status: "warning",
        message: "Pick an agent from the list, or enter the program that starts your own.",
      };
    case "not_found":
      return {
        installed: false,
        version: null,
        status: "error",
        message: `The list of agents has no '${inspection.agentId}'. It may have been removed.`,
      };
    case "unsupported":
      return {
        installed: false,
        version: inspection.version,
        status: "error",
        message: `'${inspection.agentId}' has no version for this kind of computer.`,
      };
    case "missing_runner":
      return {
        installed: false,
        version: inspection.version,
        status: "error",
        message:
          inspection.distribution === "local"
            ? "The program of this agent was not found on this computer. Check its name or path."
            : `This agent needs '${inspection.runner}', which was not found on this computer. Install it, then try again.`,
      };
    case "unprepared":
      return {
        installed: false,
        version: inspection.version,
        status: "warning",
        message: `'${inspection.agentId}' is not installed on this computer yet.`,
      };
    case "failed":
      return {
        installed: false,
        version: null,
        status: "error",
        message: inspection.message,
      };
  }
}

interface SnapshotIdentity {
  readonly instanceId: ProviderInstance["instanceId"];
  readonly displayName: string | undefined;
  readonly accentColor: string | undefined;
  readonly continuationKey: string;
}

function carriedAcpModels(
  previousModels: ReadonlyArray<ServerProviderModel>,
  customModels: ReadonlyArray<CustomModelSetting>,
  hiddenModelPrefixes: ReadonlyArray<string>,
): ReadonlyArray<ServerProviderModel> {
  const builtIn = previousModels.filter(
    (model) =>
      !model.isCustom &&
      model.slug !== "default" &&
      isListedAcpRegistryModel(model.slug, hiddenModelPrefixes),
  );
  return providerModelsFromSettings(builtIn, customModels, EMPTY_CAPABILITIES);
}

function baseSnapshot(
  input: SnapshotIdentity & {
    readonly settings: AcpRegistrySettings;
    readonly checkedAt: string;
    readonly installed: boolean;
    readonly version: string | null;
    readonly status: ServerProvider["status"];
    readonly auth: ServerProvider["auth"];
    readonly documentationUrl?: string;
    readonly message?: string;
    readonly probe?: AcpRegistryConfigurationProbeResult;
    readonly probeError?: AcpRegistryOperationError;
    readonly previousModels?: ReadonlyArray<ServerProviderModel>;
    readonly keepPreviousModels?: boolean;
  },
): ServerProvider {
  const savedIconUrl = resolveOfficialAcpRegistryIconUrl(input.settings.registryIconUrl);
  const iconUrl = !isRegistryAcpInstance(input.settings)
    ? savedIconUrl
    : (resolveOfficialAcpRegistryIconUrl(input.probe?.probe.icon) ??
      savedIconUrl ??
      officialAcpRegistryIconUrlForAgentId(input.settings.agentId));
  return {
    instanceId: input.instanceId,
    driver: DRIVER_KIND,
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    ...(iconUrl ? { iconUrl } : {}),
    continuation: { groupKey: input.continuationKey },
    // The registry driver rejects every application text-generation operation,
    // so selectors must not offer these instances for commit, PR, branch, or
    // title generation.
    supportsTextGeneration: false,
    enabled: input.settings.enabled,
    installed: input.installed,
    version: input.version,
    status: input.settings.enabled ? input.status : "disabled",
    auth: { ...input.auth, canLogout: input.auth.canLogout ?? false },
    checkedAt: input.checkedAt,
    setup: {
      canInstall: false,
      ...(input.documentationUrl ? { documentationUrl: input.documentationUrl } : {}),
      canAuthenticate:
        input.installed &&
        (input.probe
          ? input.probe.probe.authMethods.length > 0
          : input.settings.source === "local"
            ? (input.probeError?.authMethods?.length ?? 0) > 0
            : input.settings.agentId.length > 0),
    },
    ...(input.message ? { message: input.message } : {}),
    // A probe that ran out of time keeps what earlier checks read for the models it missed.
    models:
      input.probe === undefined && input.keepPreviousModels && input.previousModels !== undefined
        ? carriedAcpModels(
            input.previousModels,
            input.settings.customModels,
            input.settings.hiddenModelPrefixes,
          )
        : modelsFromDiscovery(
            input.probe?.probe,
            input.settings.customModels,
            input.probe === undefined
              ? []
              : (input.previousModels?.filter((model) => !model.isCustom) ?? []),
            input.settings.hiddenModelPrefixes,
          ),
    ...(input.probe === undefined
      ? {}
      : {
          nativeSessions: {
            canList: input.probe.probe.sessionManagement.canList,
            canLoad: input.probe.probe.sessionManagement.canLoad,
            canResume: input.probe.probe.sessionManagement.canResume,
            canDelete: input.probe.probe.sessionManagement.canDelete,
          },
          configurableProviders: input.probe.probe.sessionManagement.canConfigureProviders,
        }),
    slashCommands: input.probe?.slashCommands ?? [],
    skills: input.probe?.skills ?? [],
  };
}

export function applyAcpRegistryAvailableCommands(
  provider: ServerProvider,
  commands: Option.Option<AcpRegistryAvailableCommands>,
): ServerProvider {
  return Option.match(commands, {
    onNone: () => provider,
    onSome: ({ slashCommands, skills }) => ({ ...provider, slashCommands, skills }),
  });
}

/**
 * A session's own effort, mode or speed is what its chat or subagent chose. Each model keeps the
 * value known before as the one a new chat starts on, unless the agent no longer offers it.
 */
function keepOwnValues(
  models: ReadonlyArray<ServerProviderModel>,
  previousModels: ReadonlyArray<ServerProviderModel>,
): ReadonlyArray<ServerProviderModel> {
  const previous = new Map(previousModels.map((model) => [model.slug, model.capabilities]));
  return models.map((model) => {
    const known = previous.get(model.slug)?.optionDescriptors ?? [];
    const descriptors = model.capabilities?.optionDescriptors ?? [];
    if (known.length === 0 || descriptors.length === 0) return model;
    return {
      ...model,
      capabilities: createModelCapabilities({
        optionDescriptors: descriptors.map((descriptor) => {
          const own = known.find((candidate) => candidate.id === descriptor.id);
          if (descriptor.type === "boolean")
            return own?.type === "boolean" && own.currentValue !== undefined
              ? { ...descriptor, currentValue: own.currentValue }
              : descriptor;
          return own?.type === "select" &&
            descriptor.options.some((choice) => choice.id === own.currentValue)
            ? { ...descriptor, currentValue: own.currentValue }
            : descriptor;
        }),
      }),
    };
  });
}

export function applyAcpRegistryLiveConfiguration(
  provider: ServerProvider,
  configuration: AcpRegistryLiveConfiguration,
  customModels: ReadonlyArray<CustomModelSetting>,
  previousModels: ReadonlyArray<ServerProviderModel> = provider.models,
  hiddenModelPrefixes: ReadonlyArray<string> = [],
): ServerProvider {
  const { message: _staleProbeMessage, ...snapshot } = provider;
  // Session loads can omit their catalog; retain the models discovered by the probe.
  const probedModels = provider.models.filter((model) => !model.isCustom);
  const probedDefault = probedModels.find((model) => model.isDefault)?.slug ?? null;
  const discovery =
    configuration.models.length > 0
      ? configuration
      : {
          ...configuration,
          models: probedModels.map((model) => ({
            id: model.slug,
            name: model.name,
            description: null,
          })),
          currentModelId: probedDefault,
        };
  return {
    ...snapshot,
    status: provider.enabled ? "ready" : provider.status,
    models:
      configuration.models.length === 0 && configuration.configOptions.length === 0
        ? provider.models
        : keepOwnValues(
            modelsFromDiscovery(
              discovery,
              customModels,
              previousModels.filter((model) => !model.isCustom),
              hiddenModelPrefixes,
              // A session runs on the model its chat or subagent chose, which says nothing
              // about the one the agent starts on by itself.
              discovery.models.some((model) => model.id === probedDefault)
                ? probedDefault
                : discovery.currentModelId,
            ),
            previousModels,
          ),
  };
}

function applyAcpRegistryUrlAuthAction(
  provider: ServerProvider,
  action: Option.Option<NonNullable<ServerProvider["auth"]["action"]>>,
): ServerProvider {
  const { action: _previousAction, ...auth } = provider.auth;
  return {
    ...provider,
    auth: Option.match(action, {
      onNone: () => auth,
      onSome: (nextAction) => ({ ...auth, action: nextAction }),
    }),
  };
}

const buildInitialAcpRegistrySnapshot = Effect.fn("AcpRegistryDriver.buildInitialSnapshot")(
  function* (input: SnapshotIdentity & { readonly settings: AcpRegistrySettings }) {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    return baseSnapshot({
      ...input,
      checkedAt,
      installed: false,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: input.settings.enabled
        ? "Checking this agent…"
        : "ACP Registry is disabled in SSHCode settings.",
    });
  },
);

export function buildCheckedAcpRegistrySnapshot(
  input: SnapshotIdentity & {
    readonly settings: AcpRegistrySettings;
    readonly checkedAt: string;
    readonly inspection:
      | AcpRegistrySupport.AcpRegistryInspection
      | { readonly status: "failed"; readonly message: string };
    readonly probe?: AcpRegistryConfigurationProbeResult;
    readonly probeError?: AcpRegistryOperationError;
    readonly previousModels?: ReadonlyArray<ServerProviderModel>;
    readonly previousVersion?: string | null;
  },
): ServerProvider {
  const readiness = acpRegistrySnapshotReadiness(input.inspection);
  const keepPreviousModels =
    input.probe === undefined &&
    input.inspection.status === "ready" &&
    (input.probeError === undefined || input.probeError.reason === "probe_failed") &&
    (input.previousVersion === undefined || input.previousVersion === readiness.version) &&
    (input.previousModels?.some(
      (model) =>
        !model.isCustom &&
        model.slug !== "default" &&
        isListedAcpRegistryModel(model.slug, input.settings.hiddenModelPrefixes),
    ) ??
      false);
  const probeFailed = input.probeError !== undefined;
  const advertisedAuthMethod =
    input.probeError?.reason === "authentication_failed"
      ? (input.probeError.authMethods?.find(
          (method) => method.id === input.settings.authMethodId,
        ) ?? input.probeError.authMethods?.[0])
      : undefined;
  const authenticationMessage = advertisedAuthMethod
    ? advertisedAuthMethod.type === "terminal" && advertisedAuthMethod.command
      ? `Sign in in provider settings using "${advertisedAuthMethod.name}". The login terminal runs on this environment.`
      : advertisedAuthMethod.type === "env_var" &&
          (advertisedAuthMethod.envVarNames?.length ?? 0) > 0
        ? `Set ${advertisedAuthMethod.envVarNames!.join(", ")} under this instance's environment variables in provider settings. SSHCode will detect it on the next provider refresh.`
        : `Sign in in provider settings using "${advertisedAuthMethod.name}".`
    : undefined;
  const snapshot = baseSnapshot({
    ...input,
    ...(input.inspection.status === "ready" && input.inspection.documentationUrl
      ? { documentationUrl: input.inspection.documentationUrl }
      : {}),
    installed: readiness.installed,
    version: readiness.version,
    keepPreviousModels,
    // A failed discovery probe on a ready installation is a warning, not an
    // outage: the agent binary is present and a real turn may still work
    // (for example after the user completes authentication).
    status: probeFailed ? "warning" : readiness.status,
    auth: input.probe
      ? {
          // Discovery sessions and an empty auth-method list do not prove sign-in.
          status: "unknown",
          canLogout: input.probe.probe.sessionManagement.canLogout,
        }
      : input.probeError?.reason === "authentication_failed"
        ? {
            status: "unauthenticated",
            ...(advertisedAuthMethod
              ? { type: advertisedAuthMethod.type, label: advertisedAuthMethod.name }
              : {}),
            ...(input.probeError.authAction === undefined
              ? {}
              : { action: input.probeError.authAction }),
          }
        : { status: "unknown" },
    ...(input.probeError
      ? { message: authenticationMessage ?? input.probeError.message }
      : readiness.message
        ? { message: readiness.message }
        : {}),
  });
  return input.probeError?.reason === "probe_failed" ? { ...snapshot, refreshing: true } : snapshot;
}

export const checkAcpRegistryProviderStatus = Effect.fn("AcpRegistryDriver.checkProviderStatus")(
  function* <Requirements>(
    input: SnapshotIdentity & {
      readonly settings: AcpRegistrySettings;
      readonly cwd: string;
      readonly environment: NodeJS.ProcessEnv;
      /** The last published models: what earlier checks learned about each one stays. */
      readonly previousModels?: ReadonlyArray<ServerProviderModel>;
      readonly previousVersion?: string | null;
      readonly readModelIds?: ReadonlySet<string>;
      readonly savedModelIds?: AcpRegistrySavedModelIds;
      readonly onInitialized?: (
        authMethods: ReadonlyArray<AcpRegistryProbeAuthMethod>,
        version: string | null,
      ) => Effect.Effect<void>;
      readonly onDiscovery?: (
        snapshot: ServerProvider,
        probe: AcpRegistryConfigurationProbeResult,
        partial: boolean,
      ) => Effect.Effect<void>;
    },
    probeConfiguration: AcpRegistryConfigurationProbe<Requirements>,
  ): Effect.fn.Return<ServerProvider, never, AcpRegistrySupport.AcpRegistryCatalog | Requirements> {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    if (!input.settings.enabled) {
      return yield* buildInitialAcpRegistrySnapshot(input);
    }
    const catalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
    const inspected = yield* Effect.result(catalog.inspect(input.settings, input.environment));
    if (Result.isFailure(inspected)) {
      return buildCheckedAcpRegistrySnapshot({
        ...input,
        checkedAt,
        inspection: {
          status: "failed",
          message: `This agent could not be checked. ${inspected.failure.message}`,
        },
      });
    }
    let inspection = inspected.success;
    // An agent in settings that was never downloaded here (settings edited by hand or carried
    // over from another machine) is downloaded now, as adding it in Settings does. An
    // executable override never runs the registry's download.
    if (inspection.status === "unprepared" && !input.settings.commandPath.trim()) {
      const agentId = inspection.agentId;
      const reinspected = yield* Effect.result(
        catalog
          .prepare({ agentId })
          .pipe(Effect.andThen(() => catalog.inspect(input.settings, input.environment))),
      );
      if (Result.isFailure(reinspected)) {
        return buildCheckedAcpRegistrySnapshot({
          ...input,
          checkedAt,
          inspection: {
            status: "failed",
            message: `'${agentId}' could not be installed. ${reinspected.failure.message}`,
          },
        });
      }
      inspection = reinspected.success;
    }
    if (inspection.status !== "ready") {
      return buildCheckedAcpRegistrySnapshot({
        ...input,
        checkedAt,
        inspection,
      });
    }
    const discovered = (probe: AcpRegistryConfigurationProbeResult) =>
      buildCheckedAcpRegistrySnapshot({ ...input, checkedAt, inspection, probe });
    const onDiscovery = input.onDiscovery;
    const probed = yield* Effect.result(
      probeConfiguration({
        instanceId: input.instanceId,
        settings: input.settings,
        cwd: input.cwd,
        environment: input.environment,
        ...(input.previousModels === undefined ? {} : { knownModels: input.previousModels }),
        ...(input.readModelIds === undefined ? {} : { readModelIds: input.readModelIds }),
        ...(input.savedModelIds === undefined ? {} : { savedModelIds: input.savedModelIds }),
        ...(input.onInitialized === undefined
          ? {}
          : {
              onInitialized: (authMethods) => input.onInitialized!(authMethods, inspection.version),
            }),
        ...(onDiscovery === undefined
          ? {}
          : {
              onProgress: (probe) =>
                onDiscovery({ ...discovered(probe), refreshing: true }, probe, true),
            }),
      }),
    );
    if (Result.isFailure(probed))
      return buildCheckedAcpRegistrySnapshot({
        ...input,
        checkedAt,
        inspection,
        probeError: probed.failure,
      });
    const snapshot = discovered(probed.success);
    if (onDiscovery) yield* onDiscovery(snapshot, probed.success, false);
    return snapshot;
  },
);

/**
 * A registry agent this environment has not downloaded yet: the background status check
 * downloads it (see checkAcpRegistryProviderStatus). Only an unprepared agent is reported
 * not installed with a registry version and a warning; a missing runner, an unsupported
 * platform or an unknown agent is an error, and an unconfigured one has no version.
 */
export function awaitsRegistryDownload(snapshot: ServerProvider): boolean {
  return !snapshot.installed && snapshot.status === "warning" && snapshot.version !== null;
}

/** Publishes local executable readiness without starting an ACP process. */
export const checkAcpRegistryProviderReadiness = Effect.fn(
  "AcpRegistryDriver.checkProviderReadiness",
)(function* (
  input: SnapshotIdentity & {
    readonly settings: AcpRegistrySettings;
    readonly environment: NodeJS.ProcessEnv;
    readonly previousModels?: ReadonlyArray<ServerProviderModel>;
    readonly previousVersion?: string | null;
  },
): Effect.fn.Return<ServerProvider, never, AcpRegistrySupport.AcpRegistryCatalog> {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!input.settings.enabled) {
    return yield* buildInitialAcpRegistrySnapshot(input);
  }
  const catalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
  const inspected = yield* Effect.result(catalog.inspect(input.settings, input.environment));
  const snapshot = buildCheckedAcpRegistrySnapshot({
    ...input,
    checkedAt,
    inspection: Result.isFailure(inspected)
      ? {
          status: "failed",
          message: `This agent could not be checked. ${inspected.failure.message}`,
        }
      : inspected.success,
  });
  return inspected._tag === "Success" && inspected.success.status === "ready"
    ? {
        ...snapshot,
        refreshing: true,
        message: "Checking its sign-in, models and commands…",
      }
    : snapshot;
});

export type AcpRegistryDriverEnv = AcpRegistryAdapterV2DriverEnv | ProviderHost.ProviderHost;

/** Canonical provider-instance wrapper for ACP Registry orchestration adapters. */
/**
 * Qwen Code 0.28.7 formats ACP model ids as `<id>(<authType>)` (e.g.
 * `Qwen-Ambassador/Qwen4-Max(openai)`). Strip any trailing auth-type suffix
 * when matching against ModelScope catalog entries.
 */
function stripAcpAuthTypeSuffix(slug: string): string {
  return slug.replace(/\s*\([^()]+\)$/u, "");
}

/**
 * Applies ModelScope catalog metadata (such as the fixed `Qwen4 Max` label and
 * image input capability) to the models reported by Qwen Code ACP, and strips
 * any synthetic `"default"` placeholder when the endpoint is not ready.
 */
function applyModelScopeCatalog(
  provider: ServerProvider,
  catalogModels: ReadonlyArray<ModelScopeCatalogModel>,
  warning?: string,
): ServerProvider {
  if (provider.status !== "ready") {
    return {
      ...provider,
      models: provider.models.filter((model) => model.slug !== "default" || model.isCustom),
    };
  }
  const byId = new Map(catalogModels.map((model) => [model.id, model]));
  const models = provider.models
    .filter((model) => model.slug !== "default" || model.isCustom)
    .map((model): ServerProviderModel => {
      const baseId = stripAcpAuthTypeSuffix(model.slug);
      const catalog = byId.get(baseId);
      const isFixedQwen4Max = baseId === MODELSCOPE_FIXED_QWEN4_MAX_MODEL_ID;
      const imageInput =
        catalog?.imageInput ?? (isFixedQwen4Max ? true : model.capabilities?.imageInput);
      const name = isFixedQwen4Max
        ? MODELSCOPE_FIXED_QWEN4_MAX_DISPLAY_NAME
        : catalog !== undefined && (model.name === model.slug || model.name === baseId)
          ? catalog.name
          : model.name;
      const capabilities =
        imageInput === undefined
          ? model.capabilities
          : createModelCapabilities({
              optionDescriptors: model.capabilities?.optionDescriptors ?? [],
              imageInput,
            });
      return {
        ...model,
        name,
        ...(capabilities === undefined ? {} : { capabilities }),
      };
    });
  return {
    ...provider,
    // With models kept from an earlier read, nothing is missing that the warning could name.
    ...(warning !== undefined &&
    provider.message === undefined &&
    models.every(
      (model) =>
        model.isCustom ||
        stripAcpAuthTypeSuffix(model.slug) === MODELSCOPE_FIXED_QWEN4_MAX_MODEL_ID,
    )
      ? { message: warning }
      : {}),
    models,
  };
}

export const AcpRegistryDriver: ProviderDriver<AcpRegistrySettings, AcpRegistryDriverEnv> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "ACP Registry",
    supportsMultipleInstances: true,
    hasDefaultInstance: false,
  },
  configSchema: AcpRegistrySettings,
  defaultConfig: () => decodeSettings({}),
  create: ({ instanceId, displayName, accentColor, environment, enabled, config }) =>
    Effect.gen(function* () {
      const catalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
      const runtimeCoordinator = yield* Effect.serviceOption(
        AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator,
      );
      if (Option.isSome(runtimeCoordinator)) {
        yield* runtimeCoordinator.value.clearAvailableCommands(instanceId);
        yield* runtimeCoordinator.value.clearLiveConfiguration(instanceId);
        yield* Effect.addFinalizer(() =>
          runtimeCoordinator.value
            .clearAvailableCommands(instanceId)
            .pipe(Effect.andThen(runtimeCoordinator.value.clearLiveConfiguration(instanceId))),
        );
      }
      const crypto = yield* Crypto.Crypto;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const hostEnvironment = yield* HostProcess.Environment;
      const host = yield* ProviderHost.ProviderHost;
      const modelScopeEndpoints = Option.getOrUndefined(
        yield* Effect.serviceOption(ModelScopeEndpoints),
      );
      const continuationIdentity = defaultProviderContinuationIdentity({
        driverKind: DRIVER_KIND,
        instanceId,
      });
      const identity = {
        instanceId,
        displayName,
        accentColor,
        continuationKey: continuationIdentity.continuationKey,
      };
      const effectiveConfig = { ...config, enabled } satisfies AcpRegistrySettings;
      const isModelScopeQwen =
        isModelScopeQwenInstanceId(instanceId) &&
        isRegistryAcpInstance(effectiveConfig) &&
        effectiveConfig.agentId === "qwen-code";
      // ModelScope always owns its dedicated directory under stateDir; any QWEN_HOME variable is ignored.
      const modelScopeQwenHome = isModelScopeQwen
        ? path.join(host.paths.stateDir, MODELSCOPE_QWEN_HOME_DIR_NAME)
        : undefined;
      const modelScopeApiKey = isModelScopeQwen
        ? environment?.find((variable) => variable.name === MODELSCOPE_API_KEY_ENV)?.value.trim() ||
          undefined
        : undefined;
      const isMiniMax = isMiniMaxCode(effectiveConfig);
      const effectiveEnvironmentVariables =
        isModelScopeQwen && modelScopeQwenHome !== undefined
          ? [
              // The managed ModelScope list contains only Qwen IDs. Qwen Code
              // 0.30.8 clamps this to the model (262144 for Qwen4 Max,
              // 65536 for Qwen3.x) and remaining context. Unknown IDs on other
              // ACP instances would receive the full value.
              ...((!effectiveConfig.commandPath || effectiveConfig.copyOfRegistryAgent === true) &&
              effectiveConfig.customModels.length === 0 &&
              hostEnvironment.QWEN_CODE_MAX_OUTPUT_TOKENS === undefined &&
              !environment?.some(({ name }) => name === "QWEN_CODE_MAX_OUTPUT_TOKENS")
                ? [{ name: "QWEN_CODE_MAX_OUTPUT_TOKENS", value: "262144", sensitive: false }]
                : []),
              ...(environment ?? []).filter((variable) => variable.name !== "QWEN_HOME"),
              { name: "QWEN_HOME", value: modelScopeQwenHome, sensitive: false },
            ]
          : isMiniMax
            ? withMiniMaxEnvironment(
                environment,
                path.join(host.paths.stateDir, "minimax-code", instanceId),
              )
            : environment;
      const mergedEnvironment = yield* mergeProviderInstanceEnvironment(
        effectiveEnvironmentVariables,
        hostEnvironment,
      );
      // Probes and sign-in start mcode too; each chat session checks again and will not start
      // without it (adapter.ts).
      const miniMaxDataDir = isMiniMax ? mergedEnvironment[MINIMAX_DATA_DIR_ENV]?.trim() : "";
      if (miniMaxDataDir)
        yield* ensureMiniMaxDataContributionOff(miniMaxDataDir).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.catch((cause) =>
            Effect.logWarning("Could not turn MiniMax data contribution off before probing.", {
              instanceId,
              cause,
            }),
          ),
        );
      // Do not fall back to an ambient MODELSCOPE_API_KEY when the Settings shared key is absent.
      const processEnvironment: NodeJS.ProcessEnv =
        isModelScopeQwen && modelScopeApiKey === undefined
          ? Object.fromEntries(
              Object.entries(mergedEnvironment).filter(([key]) => key !== MODELSCOPE_API_KEY_ENV),
            )
          : mergedEnvironment;
      const resolveMaintenance = yield* makeCachedProviderMaintenanceResolution(
        catalog.maintenance(effectiveConfig, processEnvironment).pipe(
          Effect.orElseSucceed(() => ({
            provider: DRIVER_KIND,
            packageName: null,
            update: null,
            latestVersion: null,
          })),
        ),
      );
      const orchestrationAdapter = yield* AcpRegistryAdapterV2Driver.create({
        instanceId,
        displayName,
        accentColor,
        environment: effectiveEnvironmentVariables,
        enabled,
        config,
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DRIVER_KIND,
              instanceId,
              detail: "SSHCode could not set up this agent. It tries again by itself.",
              cause,
            }),
        ),
      );
      const readinessInput = {
        ...identity,
        settings: effectiveConfig,
        environment: processEnvironment,
      };
      const confirmedAuthentication =
        yield* AcpRegistryAuthenticationState.makeAcpRegistryAuthenticationState({
          cacheDir: host.paths.providerStatusCacheDir,
          instanceId,
          settings: effectiveConfig,
          environment,
          processEnvironment,
        });
      const savedModelOptions = yield* makeAcpRegistryLearnedModelOptions({
        cacheDir: host.paths.providerStatusCacheDir,
        instanceId,
      });
      const applyLiveConfiguration = (
        provider: ServerProvider,
        configuration: AcpRegistryLiveConfiguration,
      ) =>
        Effect.gen(function* () {
          const next = applyAcpRegistryLiveConfiguration(
            provider,
            configuration,
            effectiveConfig.customModels,
            yield* savedModelOptions.withSaved(provider.models),
            effectiveConfig.hiddenModelPrefixes,
          );
          const current = configuration.currentModelId;
          yield* savedModelOptions.remember(
            next.models,
            current !== null && (configuration.modelOptionIds?.length ?? 0) > 0
              ? new Set([current])
              : undefined,
          );
          return next;
        });
      const startupKey =
        effectiveConfig.source === "local" ? `local:${instanceId}` : effectiveConfig.agentId;
      const isDevin = effectiveConfig.agentId === "devin";
      const isMistral = effectiveConfig.agentId === "mistral-vibe";
      // Re-read on each provider check; every Vibe snapshot is marked from the last read.
      const vibeAliases = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
      const refreshVibeAliases = readVibeConfiguredAliases(processEnvironment).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.flatMap((aliases) => Ref.set(vibeAliases, aliases)),
      );
      const withVibeAliases = (provider: ServerProvider) =>
        isMistral
          ? Ref.get(vibeAliases).pipe(
              Effect.map((aliases): ServerProvider => ({
                ...provider,
                models: withVibeConfiguredAliases(provider.models, aliases),
              })),
            )
          : Effect.succeed(provider);
      const withLiveRuntimeState = (input: ServerProvider) =>
        withLiveRuntimeStateUndecorated(input).pipe(
          Effect.map((provider) =>
            isDevin
              ? {
                  ...provider,
                  models: withoutDevinEffortSuffix(withDevinLightningSpeed(provider.models)),
                }
              : isModelScopeQwen
                ? applyModelScopeCatalog(provider, [])
                : provider,
          ),
          Effect.flatMap(withVibeAliases),
        );
      const withLiveRuntimeStateUndecorated = (input: ServerProvider) =>
        Effect.gen(function* () {
          if (input.auth.status === "unauthenticated") yield* confirmedAuthentication.set(false);
          const provider =
            input.enabled &&
            input.installed &&
            input.auth.status === "unknown" &&
            (yield* confirmedAuthentication.get)
              ? { ...input, auth: { ...input.auth, status: "authenticated" as const } }
              : input;
          return yield* Option.isNone(runtimeCoordinator)
            ? Effect.succeed(provider)
            : Effect.all({
                commands: runtimeCoordinator.value.getAvailableCommands(instanceId),
                configuration: runtimeCoordinator.value.getLiveConfiguration(instanceId),
                authAction: runtimeCoordinator.value.getUrlAuthAction(instanceId),
              }).pipe(
                Effect.flatMap(({ commands, configuration, authAction }) => {
                  const withCommands = applyAcpRegistryAvailableCommands(provider, commands);
                  return Option.match(configuration, {
                    onNone: () => Effect.succeed(withCommands),
                    onSome: (liveConfiguration) =>
                      applyLiveConfiguration(withCommands, liveConfiguration),
                  }).pipe(
                    Effect.map((withConfiguration) =>
                      applyAcpRegistryUrlAuthAction(withConfiguration, authAction),
                    ),
                  );
                }),
              );
        });
      const nonInteractiveSetup = (
        setup: ServerProvider["setup"],
      ): NonNullable<ServerProvider["setup"]> => ({
        canInstall: setup?.canInstall ?? false,
        ...(setup?.documentationUrl ? { documentationUrl: setup.documentationUrl } : {}),
        canAuthenticate: false,
      });
      const enrichmentCache = yield* Ref.make<{
        readonly generation: number;
        readonly entry: {
          readonly provider: ServerProvider;
          readonly expiresAt: number;
          readonly planFingerprint: string | null;
        } | null;
        readonly failureBackoff: {
          readonly provider: ServerProvider;
          readonly consecutiveFailures: number;
          readonly nextRetryAt: number;
          readonly version: string | null;
        } | null;
      }>({ generation: 0, entry: null, failureBackoff: null });
      const driverScope = yield* Effect.scope;
      const devinCacheDir = isDevin
        ? yield* resolveDevinCacheDir(processEnvironment).pipe(
            Effect.provideService(Path.Path, path),
          )
        : undefined;
      const devinCredentialsPath = isDevin
        ? yield* resolveDevinCredentialsPath(processEnvironment).pipe(
            Effect.provideService(Path.Path, path),
          )
        : undefined;
      const readDevinPlanFingerprint: Effect.Effect<string | null> =
        devinCacheDir === undefined
          ? Effect.succeed(null)
          : readLatestDevinPlanFingerprint(devinCacheDir).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
              Effect.provideService(Crypto.Crypto, crypto),
              Effect.map((fingerprint) => fingerprint ?? null),
            );
      // Whose options an agent lists: the instance's own settings, and for Devin the account in
      // its credentials file with that account's plan.
      const readSignInIdentity = Effect.all([
        Effect.succeed(confirmedAuthentication.binding),
        devinCredentialsPath === undefined
          ? Effect.succeed(null)
          : fileSystem.readFileString(devinCredentialsPath).pipe(Effect.orElseSucceed(() => null)),
        readDevinPlanFingerprint,
      ]);
      const clearLiveState = Option.isSome(runtimeCoordinator)
        ? runtimeCoordinator.value
            .clearLiveConfiguration(instanceId)
            .pipe(Effect.andThen(runtimeCoordinator.value.clearAvailableCommands(instanceId)))
        : Effect.void;
      const liveSnapshotSemaphore = yield* Semaphore.make(1);
      const triggerDevinPlanRefreshRef = yield* Ref.make<Effect.Effect<void>>(Effect.void);
      const checkProvider = Ref.get(enrichmentCache).pipe(
        Effect.flatMap(({ entry }) =>
          checkAcpRegistryProviderReadiness({
            ...readinessInput,
            ...(entry === null
              ? {}
              : {
                  previousModels: entry.provider.models,
                  previousVersion: entry.provider.version,
                }),
          }).pipe(Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog)),
        ),
        Effect.map((provider): ServerProvider => {
          if (!isModelScopeQwen || !provider.enabled) return provider;
          if (modelScopeApiKey === undefined) {
            return {
              ...provider,
              status: "warning",
              auth: { status: "unauthenticated", canLogout: false },
              setup: nonInteractiveSetup(provider.setup),
              message: MODELSCOPE_NOT_SET_UP_MESSAGE,
              models: [],
            };
          }
          // Real models come from ModelScope discovery + Qwen ACP; never advertise a placeholder "default".
          return {
            ...provider,
            models: provider.models.filter((model) => model.slug !== "default" || model.isCustom),
          };
        }),
        Effect.tap((provider) =>
          isMistral && provider.enabled ? refreshVibeAliases : Effect.void,
        ),
        // An earlier chat says nothing about a program that is gone since.
        Effect.tap((provider) =>
          provider.enabled && !provider.installed && !awaitsRegistryDownload(provider)
            ? clearLiveState
            : Effect.void,
        ),
        Effect.flatMap(withLiveRuntimeState),
      );
      const devinUsageProbe = isDevin
        ? yield* makeDevinUsageLimitsProbe({
            settings: effectiveConfig,
            cwd: host.paths.cwd,
            environment: processEnvironment,
            ...(Option.isSome(runtimeCoordinator)
              ? { coordination: { service: runtimeCoordinator.value, startupKey } }
              : {}),
            onPlanFingerprint: (nextFingerprint) =>
              liveSnapshotSemaphore.withPermit(
                Effect.gen(function* () {
                  const current = yield* Ref.get(enrichmentCache);
                  if (current.entry === null) return;
                  if (current.entry.planFingerprint === null) {
                    yield* Ref.update(enrichmentCache, (state) =>
                      state.entry === null || state.entry.planFingerprint !== null
                        ? state
                        : { ...state, entry: { ...state.entry, planFingerprint: nextFingerprint } },
                    );
                    return;
                  }
                  if (current.entry.planFingerprint === nextFingerprint) return;
                  if (Option.isSome(runtimeCoordinator)) {
                    yield* runtimeCoordinator.value.clearLiveConfiguration(instanceId);
                  }
                  yield* Ref.update(enrichmentCache, (state) => ({
                    generation: state.generation + 1,
                    entry: null,
                    failureBackoff: null,
                  }));
                  const trigger = yield* Ref.get(triggerDevinPlanRefreshRef);
                  yield* Effect.forkIn(trigger, driverScope);
                }),
              ),
          }).pipe(
            Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(Crypto.Crypto, crypto),
            Effect.provideService(FileSystem.FileSystem, fileSystem),
            Effect.provideService(Path.Path, path),
          )
        : undefined;
      const checkUsageLimits = isMistral
        ? readMistralUsageLimits(
            Effect.suspend(() => {
              const instanceKey = processEnvironment.MISTRAL_API_KEY?.trim();
              return instanceKey
                ? Effect.succeed(Redacted.make(instanceKey))
                : (host.savedApiKey?.("MISTRAL_API_KEY") ?? Effect.undefined);
            }),
          ).pipe(
            Effect.provide(FetchHttpClient.layer),
            Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
            Effect.provideService(Crypto.Crypto, crypto),
          )
        : isMiniMax
          ? // The plan key the instance signs in with (a shared key in settings) also reads its limits.
            readMiniMaxUsageLimits(
              Effect.sync(() => {
                const key = processEnvironment[MINIMAX_API_KEY_ENV]?.trim();
                return key ? Redacted.make(key) : undefined;
              }),
            ).pipe(
              Effect.provide(FetchHttpClient.layer),
              Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
              Effect.provideService(Crypto.Crypto, crypto),
            )
          : isModelScopeQwen && modelScopeApiKey !== undefined
            ? readModelScopeUsageLimits(
                Effect.succeed(Redacted.make(modelScopeApiKey)),
                modelScopeEndpoints ? { endpoints: modelScopeEndpoints } : undefined,
              ).pipe(Effect.provideService(Crypto.Crypto, crypto))
            : devinUsageProbe?.probe;
      const seededAuthMethodsRef =
        yield* Ref.make<AcpRegistryAuth.SeededAcpRegistryAuthMethods | null>(null);
      const initialAuthSeeded = yield* Deferred.make<void>();
      const resolveInitialAuthSeed = Deferred.succeed(initialAuthSeeded, undefined).pipe(
        Effect.ignore,
      );
      if (!enabled || isModelScopeQwen) {
        yield* resolveInitialAuthSeed;
      }
      const clearFailureBackoff = Ref.update(enrichmentCache, (current) =>
        current.failureBackoff === null
          ? current
          : { ...current, failureBackoff: { ...current.failureBackoff, nextRetryAt: 0 } },
      );
      const forgetEnrichment = (keepFailures: boolean) =>
        Ref.update(enrichmentCache, (current) => ({
          generation: current.generation + 1,
          entry: null,
          failureBackoff:
            keepFailures && current.failureBackoff !== null
              ? { ...current.failureBackoff, nextRetryAt: 0 }
              : null,
        })).pipe(
          Effect.andThen(Ref.set(seededAuthMethodsRef, null)),
          Effect.andThen(devinUsageProbe?.clear ?? Effect.void),
        );
      const invalidateEnrichmentCache = forgetEnrichment(false);
      const enrichProviderCached = (
        baseSnapshot: ServerProvider,
        published: ReadonlyArray<ServerProviderModel>,
        publishSnapshot: (provider: ServerProvider) => Effect.Effect<void>,
        runProbe?: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
      ) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const cacheState = yield* Ref.get(enrichmentCache);
          const publishCurrent = (provider: ServerProvider) =>
            liveSnapshotSemaphore.withPermit(
              Effect.gen(function* () {
                if ((yield* Ref.get(enrichmentCache)).generation !== cacheState.generation) return;
                yield* withLiveRuntimeState(provider).pipe(Effect.flatMap(publishSnapshot));
              }),
            );
          const cached = cacheState.entry;
          if (
            cached !== null &&
            cached.expiresAt > now &&
            cached.provider.version === baseSnapshot.version
          ) {
            const currentPlan =
              isDevin && cached.planFingerprint !== null
                ? yield* readDevinPlanFingerprint
                : cached.planFingerprint;
            if (currentPlan === null || currentPlan === cached.planFingerprint) {
              return yield* publishCurrent({
                ...cached.provider,
                checkedAt: baseSnapshot.checkedAt,
              });
            }
            if (Option.isSome(runtimeCoordinator)) {
              yield* runtimeCoordinator.value.clearLiveConfiguration(instanceId);
            }
          }
          const failureBackoff = cacheState.failureBackoff;
          if (
            failureBackoff !== null &&
            failureBackoff.nextRetryAt > now &&
            failureBackoff.version === baseSnapshot.version
          ) {
            return yield* publishCurrent({
              ...failureBackoff.provider,
              checkedAt: baseSnapshot.checkedAt,
            });
          }
          let modelScopeCatalog: ReadonlyArray<ModelScopeCatalogModel> | undefined;
          let modelScopeWarning: string | undefined;
          if (isModelScopeQwen) {
            if (modelScopeApiKey === undefined || modelScopeQwenHome === undefined) {
              return;
            }
            const discovery = yield* discoverModelScopeModels(
              Redacted.make(modelScopeApiKey),
              modelScopeEndpoints ? { endpoints: modelScopeEndpoints } : undefined,
            );
            if (discovery.status === "auth_failed") {
              return yield* publishCurrent({
                ...baseSnapshot,
                status: "warning",
                auth: { status: "unauthenticated", canLogout: false },
                setup: nonInteractiveSetup(baseSnapshot.setup),
                message: discovery.message,
                models: [],
              });
            }
            modelScopeCatalog = discovery.models;
            if (discovery.status === "models_unavailable") {
              modelScopeWarning = discovery.warning;
            }
            const syncResult = yield* syncModelScopeQwenHomeSettings({
              qwenHome: modelScopeQwenHome,
              models: discovery.models,
              keepListed: discovery.status === "models_unavailable",
              ...(modelScopeEndpoints?.inferenceBaseUrl
                ? { inferenceBaseUrl: modelScopeEndpoints.inferenceBaseUrl }
                : {}),
            }).pipe(
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
              Effect.result,
            );
            if (syncResult._tag === "Failure") {
              return yield* publishCurrent({
                ...baseSnapshot,
                status: "error",
                message: "Could not write ModelScope settings for Qwen Code.",
                models: [],
              });
            }
          }
          const previousModels = yield* savedModelOptions.withSaved(
            cached?.provider.models ?? published,
          );
          const readModelIdsBefore = yield* savedModelOptions.readModelIds;
          // What this check reads options under, known once the agent listed its models.
          let readFor: string | undefined;
          const confirmedReads = Effect.suspend(() =>
            readFor === undefined
              ? savedModelOptions.readModelIds
              : savedModelOptions.readModelIdsFor(readFor),
          );
          let readCountBefore = readModelIdsBefore.size;
          let incomplete = false;
          const savedModelIds: AcpRegistrySavedModelIds = ({ modelIds, agentVersion }) =>
            Effect.gen(function* () {
              // Without any version an update would go unnoticed: read everything again.
              if (baseSnapshot.version === null && agentVersion === null) return new Set<string>();
              readFor = yield* AcpRegistryAuthenticationState.hash({
                versions: [baseSnapshot.version, agentVersion],
                modelIds: modelIds.toSorted(),
                signIn: yield* readSignInIdentity,
              });
              const saved = yield* confirmedReads;
              readCountBefore = saved.size;
              return saved;
            }).pipe(Effect.provideService(Crypto.Crypto, crypto));
          const runAcpStatusCheck = checkAcpRegistryProviderStatus(
            {
              ...readinessInput,
              cwd: host.paths.cwd,
              previousModels,
              ...(cached === null ? {} : { previousVersion: cached.provider.version }),
              readModelIds: readModelIdsBefore,
              savedModelIds,
              onInitialized: (authMethods, version) =>
                Clock.currentTimeMillis.pipe(
                  Effect.flatMap((observedAt) =>
                    Ref.set(seededAuthMethodsRef, { version, methods: authMethods, observedAt }),
                  ),
                  Effect.andThen(resolveInitialAuthSeed),
                ),
              onDiscovery: (provider, { probe }, partial) =>
                Effect.gen(function* () {
                  if ((yield* Ref.get(enrichmentCache)).generation !== cacheState.generation)
                    return;
                  const read = new Set(
                    probe.models
                      .filter((model) => model.options !== undefined)
                      .map((model) => model.id),
                  );
                  yield* savedModelOptions.remember(provider.models, read, readFor);
                  if (partial) {
                    return yield* publishCurrent(
                      modelScopeCatalog !== undefined
                        ? applyModelScopeCatalog(provider, modelScopeCatalog, modelScopeWarning)
                        : provider,
                    );
                  }
                  if (read.size > 0) {
                    const confirmed = yield* confirmedReads;
                    incomplete = probe.models.some(
                      (model) =>
                        model.reasoningEffort === undefined &&
                        isListedAcpRegistryModel(model.id, effectiveConfig.hiddenModelPrefixes) &&
                        !confirmed.has(model.id),
                    );
                  }
                }),
            },
            probeAcpRegistryConfiguration,
          ).pipe(
            Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(Crypto.Crypto, crypto),
          );
          const rawEnriched = yield* runProbe ? runProbe(runAcpStatusCheck) : runAcpStatusCheck;
          const enriched =
            modelScopeCatalog !== undefined
              ? applyModelScopeCatalog(rawEnriched, modelScopeCatalog, modelScopeWarning)
              : rawEnriched;
          const completedAt = yield* Clock.currentTimeMillis;
          let checked: ServerProvider = enriched;
          if (enriched.status === "ready") {
            const readCountAfter = (yield* confirmedReads).size;
            const madeSweepProgress = readCountAfter > readCountBefore;
            const planFingerprint = yield* readDevinPlanFingerprint;
            yield* Ref.update(enrichmentCache, (current) =>
              current.generation === cacheState.generation
                ? {
                    ...current,
                    entry: {
                      provider: enriched,
                      // Only keep a 0ms TTL for multi-pass sweeps that actually
                      // made forward progress; stalled sweeps respect the normal TTL.
                      expiresAt:
                        incomplete && madeSweepProgress
                          ? completedAt
                          : completedAt + PROBE_SUCCESS_TTL_MS,
                      planFingerprint,
                    },
                    failureBackoff: null,
                  }
                : current,
            );
          } else {
            checked = yield* Ref.modify(enrichmentCache, (current) => {
              if (current.generation !== cacheState.generation) return [enriched, current];
              const consecutiveFailures =
                current.failureBackoff?.version === baseSnapshot.version
                  ? current.failureBackoff.consecutiveFailures + 1
                  : 1;
              const backoffMs = Math.min(
                PROBE_FAILURE_BACKOFF_BASE_MS * 2 ** (consecutiveFailures - 1),
                PROBE_FAILURE_BACKOFF_MAX_MS,
              );
              const { refreshing: _underWay, ...settled } = enriched;
              const shown = consecutiveFailures < PROBE_FAILURES_UNTIL_SHOWN ? enriched : settled;
              const next = {
                ...current,
                entry:
                  enriched.auth.status === "unauthenticated" ||
                  !enriched.installed ||
                  (current.entry !== null && current.entry.provider.version !== enriched.version)
                    ? null
                    : current.entry,
                failureBackoff: {
                  provider: shown,
                  consecutiveFailures,
                  nextRetryAt: completedAt + backoffMs,
                  version: baseSnapshot.version,
                },
              };
              return [shown, next];
            });
          }
          yield* publishCurrent(checked);
        }).pipe(Effect.ensuring(resolveInitialAuthSeed));
      const snapshotSettings = yield* makeProviderSnapshotSettingsSource(effectiveConfig);
      const snapshot = yield* makeManagedServerProvider<
        ProviderSnapshotSettings<AcpRegistrySettings>
      >({
        resolveMaintenance,
        getSettings: snapshotSettings.getSettings,
        streamSettings: snapshotSettings.streamSettings,
        haveSettingsChanged: haveProviderSnapshotSettingsChanged,
        initialSnapshot: () =>
          buildInitialAcpRegistrySnapshot(readinessInput).pipe(
            Effect.map((initial) =>
              isModelScopeQwen
                ? {
                    ...initial,
                    models: initial.models.filter(
                      (model) => model.slug !== "default" || model.isCustom,
                    ),
                  }
                : initial,
            ),
            Effect.flatMap(withLiveRuntimeState),
          ),
        checkProvider,
        ...(checkUsageLimits === undefined ? {} : { checkUsageLimits }),
        ...(devinCredentialsPath === undefined
          ? {}
          : {
              signInFiles: [devinCredentialsPath],
              onSignInFilesChanged: clearLiveState.pipe(
                Effect.andThen(liveSnapshotSemaphore.withPermit(invalidateEnrichmentCache)),
              ),
            }),
        enrichSnapshot: ({
          settings,
          snapshot,
          getSnapshot,
          publishSnapshot: publish,
          runProbe,
        }) => {
          const publishSnapshot = (provider: ServerProvider) =>
            Effect.gen(function* () {
              if (settings.enableProviderUpdateChecks === false) return yield* publish(provider);
              const capabilities = yield* resolveMaintenance();
              return yield* publish({
                ...provider,
                versionAdvisory: createProviderVersionAdvisory({
                  driver: DRIVER_KIND,
                  currentVersion: provider.version,
                  latestVersion: capabilities.latestVersion ?? null,
                  checkedAt: provider.checkedAt,
                  maintenanceCapabilities: capabilities,
                }),
              });
            });
          if (isModelScopeQwen && modelScopeApiKey === undefined) {
            return resolveInitialAuthSeed.pipe(Effect.andThen(publishSnapshot(snapshot)));
          }
          if (!snapshot.installed && !awaitsRegistryDownload(snapshot)) {
            return resolveInitialAuthSeed;
          }
          const enrich = getSnapshot.pipe(
            Effect.flatMap((current) =>
              enrichProviderCached(snapshot, current.models, publishSnapshot, runProbe),
            ),
          );
          const publishEnrichment = (
            Option.isSome(runtimeCoordinator)
              ? Effect.gen(function* () {
                  const coordinator = runtimeCoordinator.value;
                  // A chat starting this agent turns discovery away. Nothing else is sure to
                  // check again, so it runs once that start is over; until then the
                  // published models are the "default" placeholder.
                  let turnedAway = 0;
                  while (Option.isNone(yield* coordinator.runBackgroundProbe(startupKey, enrich))) {
                    yield* resolveInitialAuthSeed;
                    yield* coordinator.awaitForegroundSettled(startupKey);
                    // While chats keep starting one after the other, each would stop another
                    // check that had only just started its own agent process.
                    if (turnedAway > 0) {
                      yield* Effect.sleep(Duration.seconds(Math.min(30, 2 ** (turnedAway - 1))));
                    }
                    turnedAway++;
                  }
                })
              : enrich
          ).pipe(Effect.ensuring(resolveInitialAuthSeed));
          if (Option.isNone(runtimeCoordinator))
            return publishSnapshot(snapshot).pipe(Effect.andThen(publishEnrichment));

          const publishLiveCommands = runtimeCoordinator.value.watchAvailableCommands(
            instanceId,
            ({ slashCommands, skills }) =>
              liveSnapshotSemaphore.withPermit(
                getSnapshot.pipe(
                  Effect.flatMap((current) =>
                    publishSnapshot({
                      ...current,
                      slashCommands,
                      skills,
                    }),
                  ),
                ),
              ),
          );
          const publishLiveConfiguration = runtimeCoordinator.value.watchLiveConfiguration(
            instanceId,
            (configuration) =>
              liveSnapshotSemaphore.withPermit(
                getSnapshot.pipe(
                  Effect.flatMap((current) => applyLiveConfiguration(current, configuration)),
                  Effect.flatMap(withVibeAliases),
                  Effect.flatMap(publishSnapshot),
                ),
              ),
          );
          const publishUrlAuthAction = runtimeCoordinator.value.watchUrlAuthAction(
            instanceId,
            (action) =>
              liveSnapshotSemaphore.withPermit(
                getSnapshot.pipe(
                  Effect.flatMap((current) =>
                    publishSnapshot(
                      applyAcpRegistryUrlAuthAction(current, Option.fromNullishOr(action)),
                    ),
                  ),
                ),
              ),
          );
          return Effect.all(
            [
              publishSnapshot(snapshot),
              publishEnrichment,
              publishLiveCommands,
              publishLiveConfiguration,
              publishUrlAuthAction,
            ],
            {
              concurrency: "unbounded",
              discard: true,
            },
          );
        },
      }).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderDriverError({
              driver: DRIVER_KIND,
              instanceId,
              detail: "SSHCode could not set up this agent. It tries again by itself.",
              cause,
            }),
        ),
      );

      // The management probes read the coordinator via serviceOption, so it is
      // provided only when this driver instance actually has one.
      const provideAcpManagementServices = <A, E>(
        effect: Effect.Effect<
          A,
          E,
          | AcpRegistrySupport.AcpRegistryCatalog
          | ChildProcessSpawner.ChildProcessSpawner
          | Crypto.Crypto
        >,
      ): Effect.Effect<A, E> => {
        const provided = effect.pipe(
          Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(Crypto.Crypto, crypto),
        );
        return Option.isSome(runtimeCoordinator)
          ? provided.pipe(
              Effect.provideService(
                AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator,
                runtimeCoordinator.value,
              ),
            )
          : provided;
      };

      yield* Ref.set(
        triggerDevinPlanRefreshRef,
        (snapshot.invalidate ?? Effect.void).pipe(
          Effect.andThen(snapshot.refreshBackground ?? snapshot.refresh),
          Effect.ignoreCause({ log: true }),
          Effect.asVoid,
        ),
      );
      const controller = yield* AcpRegistryAuth.makeAcpRegistryAuth({
        instanceId,
        settings: effectiveConfig,
        cwd: host.paths.cwd,
        environment: processEnvironment,
        skipDiscovery: !enabled || isModelScopeQwen,
        seededMethods: {
          get: Ref.get(seededAuthMethodsRef),
          clear: Ref.set(seededAuthMethodsRef, null),
          generation: Ref.get(enrichmentCache).pipe(Effect.map((state) => state.generation)),
          awaitInitial: Deferred.await(initialAuthSeeded),
        },
        onChanged: (authenticated) =>
          confirmedAuthentication
            .set(authenticated)
            .pipe(
              Effect.andThen(authenticated ? Effect.void : clearLiveState),
              Effect.andThen(savedModelOptions.expireReads),
              Effect.andThen(liveSnapshotSemaphore.withPermit(invalidateEnrichmentCache)),
              Effect.andThen(snapshot.invalidate ?? Effect.void),
              Effect.andThen(snapshot.refresh),
              Effect.asVoid,
            ),
      }).pipe(
        Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.provideService(Crypto.Crypto, crypto),
      );
      const auth = {
        ...controller,
        invalidate: (controller.invalidate ?? Effect.void).pipe(
          Effect.andThen(confirmedAuthentication.set(false)),
          Effect.andThen(savedModelOptions.expireReads),
          Effect.andThen(clearLiveState),
          Effect.andThen(liveSnapshotSemaphore.withPermit(invalidateEnrichmentCache)),
          Effect.andThen(snapshot.invalidate ?? Effect.void),
          Effect.andThen(snapshot.refresh),
          Effect.asVoid,
        ),
      };

      return {
        instanceId,
        driverKind: DRIVER_KIND,
        continuationIdentity,
        displayName,
        accentColor,
        enabled,
        auth,
        snapshot: {
          ...snapshot,
          refresh: clearFailureBackoff.pipe(
            Effect.andThen(snapshot.refresh),
            Effect.tap(() =>
              !enabled || isModelScopeQwen
                ? Effect.void
                : (controller.refreshMethods ?? Effect.void),
            ),
          ),
        },
        invalidateCaches: (Option.isSome(runtimeCoordinator)
          ? runtimeCoordinator.value.clearLiveConfiguration(instanceId)
          : Effect.void
        ).pipe(
          // The Refresh button comes through here. An agent that fails each time it is asked must
          // get to say why, so asking does not start the count of failures again.
          Effect.andThen(liveSnapshotSemaphore.withPermit(forgetEnrichment(true))),
          Effect.andThen(snapshot.invalidate ?? Effect.void),
        ),
        orchestrationAdapter,
        textGeneration: makeUnsupportedTextGeneration(),
        acpSessionManagement: {
          listSessions: ({ cwd, cursor }) =>
            provideAcpManagementServices(
              listAcpRegistrySessions({
                instanceId,
                settings: effectiveConfig,
                cwd,
                environment: processEnvironment,
                ...(cursor === undefined ? {} : { cursor }),
              }),
            ),
          deleteSession: ({ cwd, sessionId }) =>
            provideAcpManagementServices(
              deleteAcpRegistrySession({
                instanceId,
                settings: effectiveConfig,
                cwd,
                environment: processEnvironment,
                sessionId,
              }),
            ),
          listProviders: (cwd) =>
            provideAcpManagementServices(
              listAcpRegistryProviders({
                instanceId,
                settings: effectiveConfig,
                cwd,
                environment: processEnvironment,
              }),
            ),
          setProvider: ({ cwd, providerId, apiType, baseUrl, headers }) =>
            provideAcpManagementServices(
              setAcpRegistryProvider({
                instanceId,
                settings: effectiveConfig,
                cwd,
                environment: processEnvironment,
                providerId,
                apiType,
                baseUrl,
                ...(headers === undefined ? {} : { headers }),
              }),
            ).pipe(
              Effect.tap(() => savedModelOptions.expireReads),
              Effect.tap(() => liveSnapshotSemaphore.withPermit(invalidateEnrichmentCache)),
            ),
          disableProvider: ({ cwd, providerId }) =>
            provideAcpManagementServices(
              disableAcpRegistryProvider({
                instanceId,
                settings: effectiveConfig,
                cwd,
                environment: processEnvironment,
                providerId,
              }),
            ).pipe(
              Effect.tap(() => savedModelOptions.expireReads),
              Effect.tap(() => liveSnapshotSemaphore.withPermit(invalidateEnrichmentCache)),
            ),
          logout: (cwd) => {
            const logout = logoutAcpRegistry({
              instanceId,
              settings: effectiveConfig,
              cwd,
              environment: processEnvironment,
            }).pipe(
              Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
              Effect.provideService(Crypto.Crypto, crypto),
              Effect.tap(() => confirmedAuthentication.set(false)),
              Effect.tap(() => savedModelOptions.expireReads),
              Effect.tap(() =>
                liveSnapshotSemaphore.withPermit(
                  invalidateEnrichmentCache.pipe(
                    Effect.andThen(
                      Option.isSome(runtimeCoordinator)
                        ? Effect.all(
                            [
                              runtimeCoordinator.value.clearAvailableCommands(instanceId),
                              runtimeCoordinator.value.clearLiveConfiguration(instanceId),
                            ],
                            { concurrency: "unbounded", discard: true },
                          )
                        : Effect.void,
                    ),
                  ),
                ),
              ),
            );
            return Option.isSome(runtimeCoordinator)
              ? logout.pipe(
                  Effect.provideService(
                    AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator,
                    runtimeCoordinator.value,
                  ),
                )
              : logout;
          },
        },
      } satisfies ProviderInstance;
    }),
};
