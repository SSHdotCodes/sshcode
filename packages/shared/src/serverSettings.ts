import type { ModelPreferences } from "@t3tools/contracts/settings";
import {
  DEFAULT_MODEL_BY_PROVIDER,
  DEFAULT_TEXT_GENERATION_MODEL,
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  defaultInstanceIdForDriver,
  isProviderAvailable,
  isUnconfiguredDefaultInstanceEnabled,
  resolveProjectProviderInstanceEnabled,
  resolveProviderInstanceEnabled,
  isProviderTextGenerationCapable,
  type ModelSelection,
  type ProjectId,
  type ProjectScopedServerSettingKey,
  type ProjectSettingsOverrides,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  ProviderInstanceId,
  type ProviderInstanceMutation,
  type ProviderRowEdit,
  REMEMBER_CHAT_RUNTIME_MODE,
  type ServerProvider,
  ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { deepMerge } from "./Struct.ts";
import { fromLenientJson } from "./schemaJson.ts";
import { createModelSelection, readCustomModelEntries } from "./model.ts";
import { mergeSharedChoices } from "./sharedChoices.ts";
import {
  getBackgroundActivityBaseProfile,
  normalizeBackgroundActivitySettings,
  normalizeServerBackgroundActivitySettings,
  resolveBackgroundActivitySettings,
} from "./backgroundActivitySettings.ts";

const ServerSettingsJson = fromLenientJson(ServerSettings);
const decodeServerSettingsJson = Schema.decodeUnknownOption(ServerSettingsJson);

function changedFields(
  before: Readonly<Record<string, unknown>>,
  after: Readonly<Record<string, unknown>>,
) {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter((key) => !Equal.equals(before[key], after[key]));
}

function changedRows<T>(
  before: readonly T[],
  after: readonly T[],
  key: (row: T) => string,
): ProviderRowEdit {
  const old = new Map(before.map((row) => [key(row), row]));
  const next = new Map(after.map((row) => [key(row), row]));
  return {
    added: [...next.keys()].filter((id) => !old.has(id)),
    changed: [...old.keys()].filter((id) => !Equal.equals(old.get(id), next.get(id))),
  };
}

// A linked variable is shown redacted but the editor sends just the link back.
function variableSetting(row: ProviderInstanceEnvironmentVariable) {
  return row.sharedKey === undefined ? row : { name: row.name, sharedKey: row.sharedKey };
}

function configEdit(before: unknown, after: unknown) {
  if (!Predicate.isObject(before) || !Predicate.isObject(after)) return {};
  const configFields = changedFields(before, after);
  if (!configFields.includes("customModels")) return { configFields };
  const original = readCustomModelEntries(before.customModels);
  const next = readCustomModelEntries(after.customModels);
  const previous = new Map(original.map((model) => [model.slug, model]));
  return {
    configFields,
    customModels: changedRows(original, next, (row) => row.slug),
    customModelFields: Object.fromEntries(
      next.flatMap((model) => {
        const old = previous.get(model.slug);
        if (!old) return [];
        const fields = (["name", "capabilities"] as const).filter(
          (key) => !Equal.equals(old[key], model[key]),
        );
        return fields.length ? [[model.slug, fields] as const] : [];
      }),
    ),
  };
}

/** Describe the edit from the copy the control showed, without sending a second copy of any keys. */
export function providerInstanceEdit(
  instanceId: ProviderInstanceId,
  previous: ProviderInstanceConfig | undefined,
  instance: ProviderInstanceConfig,
  existing = previous !== undefined,
): ProviderInstanceMutation {
  const fields = changedFields(previous ?? { driver: instance.driver }, instance);
  return {
    operation: "upsert",
    instanceId,
    instance,
    edit: {
      existing,
      fields,
      ...(fields.includes("environment")
        ? {
            environment: changedRows(
              (previous?.environment ?? []).map(variableSetting),
              (instance.environment ?? []).map(variableSetting),
              (row) => row.name,
            ),
          }
        : {}),
      ...(fields.includes("config")
        ? configEdit(previous?.config ?? {}, instance.config ?? {})
        : {}),
    },
  };
}

/** @deprecated Read `resolveProjectSettings(...).settings.enableAgentBrowserAccess`. */
export function resolveProjectAgentBrowserAccess(
  settings: Pick<
    ServerSettings,
    "enableAgentBrowserAccess" | "projectAgentBrowserAccessOverrides" | "projectSettingsOverrides"
  >,
  projectId: ProjectId,
): boolean {
  return (
    settings.projectSettingsOverrides[projectId]?.enableAgentBrowserAccess ??
    settings.projectAgentBrowserAccessOverrides[projectId] ??
    settings.enableAgentBrowserAccess
  );
}

/** @deprecated Read `resolveProjectSettings(...).settings.defaultAutoPull`. */
export function resolveProjectAutoPull(
  settings: Pick<
    ServerSettings,
    "defaultAutoPull" | "projectAutoPullOverrides" | "projectSettingsOverrides"
  >,
  projectId: ProjectId,
  legacyAutoPull: boolean | undefined,
): boolean {
  // Existing opt-ins stay enabled until explicitly overridden or reset.
  return (
    settings.projectSettingsOverrides[projectId]?.defaultAutoPull ??
    settings.projectAutoPullOverrides[projectId] ??
    (legacyAutoPull === true || settings.defaultAutoPull)
  );
}

export function isModelSelectionProviderEnabled(
  settings: ServerSettings,
  selection: ModelSelection,
): boolean {
  const instanceConfig = settings.providerInstances[selection.instanceId];
  if (instanceConfig !== undefined) {
    return resolveProviderInstanceEnabled(instanceConfig);
  }

  return isUnconfiguredDefaultInstanceEnabled(selection.instanceId);
}

/** The drivers that write titles and commit messages when the chosen one cannot, best first. */
export const TEXT_GENERATION_FALLBACK_DRIVERS: ReadonlyArray<ProviderDriverKind> = [
  "codex",
  "claudeAgent",
  "cursor",
  "grok",
  "muse",
  "pi",
  "opencode",
  "antigravity",
].map((driver) => ProviderDriverKind.make(driver));

/** A driver's cheap model for titles and commit messages. */
export const defaultTextGenerationModel = (driver: ProviderDriverKind): string =>
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[driver] ??
  DEFAULT_MODEL_BY_PROVIDER[driver] ??
  DEFAULT_TEXT_GENERATION_MODEL;

/**
 * The text generation model on the first instance `isEnabled` accepts: the
 * built-in default instances in preference order, then, when
 * `includeConfiguredInstances` is set, configured instances of those
 * drivers. `null` when none is.
 *
 * The model is the driver's cheap default, unless `defaultModelSelection`
 * (the thread default) is one of that instance's custom models. A custom
 * model usually means a backend that may refuse the built-in default, and
 * the thread default, with its options, is known to work there.
 *
 * `includeConfiguredInstances` is for the project-scoped caller only: a
 * project that disabled every built-in instance should still be able to
 * fall back to one it configured itself. The machine-level caller leaves it
 * unset, since widening the candidates there would change behavior for
 * every user regardless of project scope.
 */
export function fallbackTextGenerationModelSelection(
  providerInstances: ServerSettings["providerInstances"],
  isEnabled: (instanceId: ProviderInstanceId, driver: ProviderDriverKind) => boolean,
  options?: {
    readonly includeConfiguredInstances?: boolean;
    readonly defaultModelSelection?: ModelSelection | null;
  },
): ModelSelection | null {
  const candidates = [
    ...TEXT_GENERATION_FALLBACK_DRIVERS.map(
      (driver) => [defaultInstanceIdForDriver(driver), driver] as const,
    ),
    ...(options?.includeConfiguredInstances === true
      ? Object.entries(providerInstances).flatMap(([instanceId, instance]) =>
          TEXT_GENERATION_FALLBACK_DRIVERS.includes(instance.driver)
            ? [[ProviderInstanceId.make(instanceId), instance.driver] as const]
            : [],
        )
      : []),
  ];
  const match = candidates.find(([instanceId, driver]) => isEnabled(instanceId, driver));
  if (match === undefined) return null;
  const [instanceId, driver] = match;
  const threadDefault = options?.defaultModelSelection;
  const config = providerInstances[instanceId]?.config as { customModels?: unknown } | undefined;
  if (
    threadDefault?.instanceId === instanceId &&
    readCustomModelEntries(config?.customModels).some((entry) => entry.slug === threadDefault.model)
  ) {
    return threadDefault;
  }
  return { instanceId, model: defaultTextGenerationModel(driver) };
}

/**
 * True when a provider can take work now: turned on, installed, not refusing
 * a sign-in, and not a shadow of a driver this build lacks. Unknown auth and
 * warnings count, as they do for agent setup.
 */
export function isProviderReadyForWork(provider: ServerProvider): boolean {
  return (
    provider.enabled &&
    provider.installed &&
    isProviderAvailable(provider) &&
    provider.status !== "disabled" &&
    provider.status !== "error" &&
    provider.auth.status !== "unauthenticated"
  );
}

/**
 * A model for a feature that runs without the user choosing one (writing
 * titles, compiling workflows, the Models chat), from the providers this
 * machine actually has. The first `preferred` match on a ready provider wins;
 * otherwise each ready provider in built-in order offers its `byDriver` model,
 * then the model it marks default, then its first current model. `null` when
 * no provider is ready.
 */
export function readyProviderModelSelection(
  providers: ReadonlyArray<ServerProvider>,
  options?: {
    readonly preferred?: (model: ServerProvider["models"][number]) => boolean;
    readonly byDriver?: Partial<Record<ProviderDriverKind, string>>;
    readonly textGeneration?: boolean;
  },
): ModelSelection | null {
  const order = (provider: ServerProvider) => {
    const index = TEXT_GENERATION_FALLBACK_DRIVERS.indexOf(provider.driver);
    return index === -1 ? TEXT_GENERATION_FALLBACK_DRIVERS.length : index;
  };
  const ready = providers
    .filter(
      (provider) =>
        isProviderReadyForWork(provider) &&
        (options?.textGeneration !== true || isProviderTextGenerationCapable(provider)),
    )
    .map((provider, index) => ({ provider, index }))
    .sort((a, b) => order(a.provider) - order(b.provider) || a.index - b.index)
    .map(({ provider }) => provider);
  const current = (provider: ServerProvider) =>
    provider.models.filter((model) => model.isLegacy !== true);
  const preferred = options?.preferred;
  if (preferred !== undefined) {
    for (const provider of ready) {
      const model = current(provider).find(preferred);
      if (model !== undefined) return { instanceId: provider.instanceId, model: model.slug };
    }
  }
  for (const provider of ready) {
    const models = current(provider);
    const named = options?.byDriver?.[provider.driver];
    const model =
      (named === undefined ? undefined : models.find((entry) => entry.slug === named)) ??
      models.find((entry) => entry.isDefault === true) ??
      models[0];
    if (model !== undefined) return { instanceId: provider.instanceId, model: model.slug };
    // A harness that lists no models still runs its own default.
    const fallback = named ?? DEFAULT_MODEL_BY_PROVIDER[provider.driver];
    if (fallback !== undefined) return { instanceId: provider.instanceId, model: fallback };
  }
  return null;
}

/**
 * `projectId` has no default: a caller that forgets it would otherwise fall
 * back to the machine's own writer choice, silently ignoring a project that
 * turned the writer's instance off. Pass `null` explicitly outside a
 * project's scope.
 */
export function resolveSourceControlWriterModelSelection(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider> | undefined,
  projectId: ProjectId | null,
): ModelSelection {
  const selection = settings.sourceControlWriterModelSelection;
  if (
    !selection ||
    !resolveProjectProviderInstanceEnabled(settings, projectId, selection.instanceId)
  ) {
    return settings.textGenerationModelSelection;
  }
  if (providers === undefined) {
    return selection;
  }

  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  return provider?.enabled === true &&
    isProviderAvailable(provider) &&
    isProviderTextGenerationCapable(provider)
    ? selection
    : settings.textGenerationModelSelection;
}

/**
 * The model that writes review guides: its own setting when that provider can still run it,
 * otherwise whatever writes source control text.
 */
export function resolveReviewGuideModelSelection(
  settings: ServerSettings,
  providers: ReadonlyArray<ServerProvider> | undefined,
  projectId: ProjectId | null,
): ModelSelection {
  const selection = settings.reviewGuideModelSelection;
  if (
    selection &&
    resolveProjectProviderInstanceEnabled(settings, projectId, selection.instanceId)
  ) {
    const provider = providers?.find((candidate) => candidate.instanceId === selection.instanceId);
    if (
      providers === undefined ||
      (provider?.enabled === true &&
        isProviderAvailable(provider) &&
        isProviderTextGenerationCapable(provider))
    ) {
      return selection;
    }
  }
  return resolveSourceControlWriterModelSelection(settings, providers, projectId);
}

export interface PersistedServerObservabilitySettings {
  readonly otlpTracesUrl: string | undefined;
  readonly otlpMetricsUrl: string | undefined;
  readonly otlpLogsUrl: string | undefined;
}

function normalizePersistedServerSettingString(
  value: string | null | undefined,
): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function extractPersistedServerObservabilitySettings(input: {
  readonly observability?: {
    readonly otlpTracesUrl?: string;
    readonly otlpMetricsUrl?: string;
    readonly otlpLogsUrl?: string;
  };
}): PersistedServerObservabilitySettings {
  return {
    otlpTracesUrl: normalizePersistedServerSettingString(input.observability?.otlpTracesUrl),
    otlpMetricsUrl: normalizePersistedServerSettingString(input.observability?.otlpMetricsUrl),
    otlpLogsUrl: normalizePersistedServerSettingString(input.observability?.otlpLogsUrl),
  };
}

export function parsePersistedServerObservabilitySettings(
  raw: string,
): PersistedServerObservabilitySettings {
  const decoded = decodeServerSettingsJson(raw);
  if (Option.isSome(decoded)) {
    return extractPersistedServerObservabilitySettings(decoded.value);
  }
  return { otlpTracesUrl: undefined, otlpMetricsUrl: undefined, otlpLogsUrl: undefined };
}

function shouldReplaceTextGenerationModelSelection(
  patch: ServerSettingsPatch["textGenerationModelSelection"] | undefined,
): boolean {
  return Boolean(patch && (patch.instanceId !== undefined || patch.model !== undefined));
}

function mergeModelSelectionOptionsById(input: {
  current: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }> | undefined;
  patch: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }> | undefined;
}): Array<{ id: string; value: string | boolean }> | undefined {
  if (input.patch === undefined) {
    return input.current ? [...input.current] : undefined;
  }
  if (input.patch.length === 0) {
    return undefined;
  }

  const merged = new Map((input.current ?? []).map((selection) => [selection.id, selection.value]));
  for (const selection of input.patch) {
    merged.set(selection.id, selection.value);
  }
  return [...merged.entries()].map(([id, value]) => ({ id, value }));
}

/** Upsert each patched entry; `null` removes it. Entries the patch omits are untouched. */
function mergeSettingsEntries<Value>(
  current: Readonly<Record<string, Value>>,
  patch: Readonly<Record<string, Value | null>>,
): Record<string, Value> {
  const next = new Map(Object.entries(current));
  for (const [id, config] of Object.entries(patch)) {
    if (config === null) {
      next.delete(id);
    } else {
      next.set(id, config);
    }
  }
  return Object.fromEntries(next);
}

function mergeMcpServers(
  current: ServerSettings["mcpServers"],
  patch: NonNullable<ServerSettingsPatch["mcpServers"]>,
) {
  const next = new Map(Object.entries(current));
  for (const [name, config] of Object.entries(patch)) {
    if (config === null) {
      next.delete(name);
    } else if (config.only === undefined || config.only === "new") {
      next.set(name, { enabled: config.enabled, transport: config.transport });
    } else {
      const saved = current[config.from ?? name];
      if (saved)
        next.set(
          name,
          config.only === "none" ? saved : { ...saved, [config.only]: config[config.only] },
        );
    }
  }
  return Object.fromEntries(next);
}

function mergeProjectMcpServer(
  current: ProjectSettingsOverrides["mcpServers"],
  next: ProjectSettingsOverrides["mcpServers"],
  { name, from, only }: NonNullable<ServerSettingsPatch["projectMcpServerEdit"]>,
) {
  const servers = new Map(Object.entries(current ?? {}));
  const previous = servers.get(from ?? name);
  const desired = next?.[name];
  if (only === "inherited" && previous?.transport !== undefined) {
    return Object.fromEntries(servers);
  }
  if (from) servers.delete(from);
  if (!desired) servers.delete(name);
  else if (!only || only === "inherited") servers.set(name, desired);
  else if (previous) {
    servers.set(name, only === "none" ? previous : { ...previous, [only]: desired[only] });
  }
  return Object.fromEntries(servers);
}

/** Older clients replace whole project entries without knowing about the provider, MCP and skill maps. */
function mergeProjectSettingsOverridesPatch(
  settings: ServerSettings,
  patch: Readonly<Record<string, ProjectSettingsOverrides | null>>,
  {
    projectSettingsOverrideKeys: keys,
    projectProviderInstanceId: providerId,
    projectMcpServerEdit: mcpEdit,
    projectWorktreeRuleKeys,
    projectWorktreeRuleKeysByProject,
    projectWritingStyleKeys: styleKeys,
  }: ServerSettingsPatch,
): Record<string, ProjectSettingsOverrides> {
  const current: Readonly<Record<string, ProjectSettingsOverrides>> =
    settings.projectSettingsOverrides;
  const next = new Map(Object.entries(current));
  for (const [projectId, entry] of Object.entries(patch)) {
    if (keys !== undefined) {
      const ruleKeys =
        projectWorktreeRuleKeys ?? projectWorktreeRuleKeysByProject?.[projectId as ProjectId];
      // A second window may have edited another field since this entry was read.
      const merged: Record<string, unknown> = { ...next.get(projectId) };
      for (const key of keys) {
        if (key === "providerInstances" && providerId !== undefined) {
          const instances = { ...current[projectId]?.providerInstances };
          const choice = entry?.providerInstances?.[providerId];
          if (choice === undefined) delete instances[providerId];
          else instances[providerId] = choice;
          if (Object.keys(instances).length === 0) delete merged[key];
          else merged[key] = instances;
        } else if (key === "mcpServers" && mcpEdit) {
          merged[key] = mergeProjectMcpServer(
            current[projectId]?.mcpServers,
            entry?.mcpServers,
            mcpEdit,
          );
        } else if (key === "worktreeCleanup" && ruleKeys) {
          const policy = current[projectId]?.worktreeCleanup;
          // A stale rule cannot switch cleanup back on after a reset or a change to Off.
          if (policy?.mode === "custom" && entry?.worktreeCleanup?.mode === "custom") {
            merged[key] = {
              mode: "custom",
              rules: { ...policy.rules, ...Struct.pick(entry.worktreeCleanup.rules, ruleKeys) },
            };
          }
        } else if (
          key === "sourceControlWritingStyle" &&
          styleKeys &&
          entry?.sourceControlWritingStyle
        ) {
          merged[key] = {
            ...(current[projectId]?.sourceControlWritingStyle ??
              settings.sourceControlWritingStyle),
            ...Struct.pick(entry.sourceControlWritingStyle, styleKeys),
          };
        } else if (entry?.[key] === undefined) delete merged[key];
        else merged[key] = entry[key];
      }
      next.set(projectId, merged);
      continue;
    }
    if (entry === null) {
      next.delete(projectId);
      continue;
    }
    const stored = current[projectId];
    next.set(projectId, {
      ...(stored?.providerInstances !== undefined && {
        providerInstances: stored.providerInstances,
      }),
      ...(stored?.mcpServers !== undefined && { mcpServers: stored.mcpServers }),
      ...(stored?.disabledSkills !== undefined && { disabledSkills: stored.disabledSkills }),
      ...entry,
    });
  }
  return Object.fromEntries(next);
}

/**
 * Derived views of `projectSettingsOverrides` for clients that still read
 * the legacy per-key maps. Recomputed on every patch and load so they
 * cannot drift from the generic record.
 */
export function deriveLegacyProjectOverrides(
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
): Pick<
  ServerSettings,
  "projectAgentBrowserAccessOverrides" | "projectAutoPullOverrides" | "projectScriptOverrides"
> {
  const projectAgentBrowserAccessOverrides: Record<string, boolean> = {};
  const projectAutoPullOverrides: Record<string, boolean> = {};
  const projectScriptOverrides: Record<string, ServerSettings["defaultProjectScripts"] | null> = {};
  for (const [projectId, entry] of Object.entries(settings.projectSettingsOverrides)) {
    if (entry.enableAgentBrowserAccess !== undefined) {
      projectAgentBrowserAccessOverrides[projectId] = entry.enableAgentBrowserAccess;
    }
    if (entry.defaultAutoPull !== undefined) {
      projectAutoPullOverrides[projectId] = entry.defaultAutoPull;
    }
    if (entry.defaultProjectScripts !== undefined) {
      projectScriptOverrides[projectId] = entry.defaultProjectScripts;
    }
  }
  return { projectAgentBrowserAccessOverrides, projectAutoPullOverrides, projectScriptOverrides };
}

/**
 * Rewrite a patch that still uses the legacy per-key project maps into
 * entries of `projectSettingsOverrides`, so older clients keep editing the
 * values the server actually reads. `null` in a legacy map clears that one
 * override.
 */
function translateLegacyProjectOverridePatch(
  current: Pick<ServerSettings, "projectSettingsOverrides">,
  patch: ServerSettingsPatch,
): ServerSettingsPatch {
  const {
    projectAgentBrowserAccessOverrides,
    projectAutoPullOverrides,
    projectScriptOverrides,
    ...rest
  } = patch;
  if (
    projectAgentBrowserAccessOverrides === undefined &&
    projectAutoPullOverrides === undefined &&
    projectScriptOverrides === undefined
  ) {
    return patch;
  }
  const currentEntries: Readonly<Record<string, ProjectSettingsOverrides>> =
    current.projectSettingsOverrides;
  const entries = new Map<string, ProjectSettingsOverrides | null>(
    Object.entries(rest.projectSettingsOverrides ?? {}),
  );
  // A canonical entry in the same patch is the newer representation; a legacy
  // map must not resurrect a key that entry deliberately omits.
  const canonicalProjectIds = new Set(Object.keys(rest.projectSettingsOverrides ?? {}));
  const applyKey = <K extends ProjectScopedServerSettingKey>(
    map: Readonly<Record<string, ProjectSettingsOverrides[K] | null>> | undefined,
    key: K,
  ) => {
    if (map === undefined) return;
    for (const [projectId, value] of Object.entries(map)) {
      if (canonicalProjectIds.has(projectId)) continue;
      const entry: ProjectSettingsOverrides = {
        ...(entries.get(projectId) ?? currentEntries[projectId] ?? {}),
      };
      if (value === null || value === undefined) {
        delete entry[key];
      } else {
        entry[key] = value;
      }
      entries.set(projectId, Object.keys(entry).length === 0 ? null : entry);
    }
  };
  applyKey(projectAgentBrowserAccessOverrides, "enableAgentBrowserAccess");
  applyKey(projectAutoPullOverrides, "defaultAutoPull");
  applyKey(projectScriptOverrides, "defaultProjectScripts");
  return {
    ...rest,
    projectSettingsOverrides: Object.fromEntries(entries),
  } as ServerSettingsPatch;
}

/** Apply the named edit to one computer's profile, including for clients preparing a full legacy write. */
export function applyBackgroundActivityPatch(
  current: ServerSettings["backgroundActivity"],
  patch: NonNullable<ServerSettingsPatch["backgroundActivity"]>,
): ServerSettings["backgroundActivity"] {
  const key = patch.edit;
  if (!key) return { ...current, ...patch };
  // A different window may have changed the profile or another interval since this editor opened.
  const overrides = { ...current.overrides };
  if (key !== "baseProfile") {
    const value = patch.overrides?.[key];
    if (value === undefined) delete overrides[key];
    else Object.assign(overrides, { [key]: value });
  }
  return {
    schemaVersion: 1,
    profile: "custom",
    baseProfile:
      (key === "baseProfile" ? patch.baseProfile : undefined) ??
      getBackgroundActivityBaseProfile(current),
    overrides,
  };
}

export function applyServerSettingsPatch(
  current: ServerSettings,
  rawPatch: ServerSettingsPatch,
): ServerSettings {
  const patch = translateLegacyProjectOverridePatch(current, rawPatch);
  const selectionPatch = patch.textGenerationModelSelection;
  const {
    dismissAccountTipForThread,
    rememberChatRuntimeMode: runtimeModePick,
    accountTipDismissedThreads,
    migrateModelPreferences,
    setModelFavorites,
    moveModelFavorite,
    setModelsHidden,
    setProviderModelOrder,
    providerModelPreferences,
    automaticGitFetchInterval,
    providerHealthRefreshInterval,
    backgroundActivityProfile,
    backgroundActivity,
    worktreeCleanup: worktreeCleanupPatch,
    // Merged by when each choice was made; deepMerge would mix two devices' ring lists.
    sharedChoices: sharedChoicesPatch,
    // Merged per entry below; its `null` removals must not reach deepMerge.
    usageLimitSources: usageLimitSourcesPatch,
    sharedKeys: sharedKeysPatch,
    sourceControlHosts: sourceControlHostsPatch,
    usagePriceOverrides: usagePriceOverridesPatch,
    usagePlanPrices: usagePlanPricesPatch,
    announcedResets: announcedResetsPatch,
    usageModelAliases: usageModelAliasesPatch,
    mcpServers: mcpServersPatch,
    disabledSkills: disabledSkillsPatch,
    disabledSkillName,
    // Entry replacement: deepMerge would keep keys the client meant to clear.
    projectSettingsOverrides: projectSettingsOverridesPatch,
    projectSettingsOverrideKeys: _overrideKeys,
    projectWorktreeRuleKeys: _ruleKeys,
    projectWorktreeRuleKeysByProject: _projectRuleKeys,
    projectWritingStyleKeys: _styleKeys,
    projectProviderInstanceId: _projectProvider,
    projectMcpServerEdit: _mcpEdit,
    // Only says what the editor showed.
    expectedDeviceHosts: _expectedDeviceHosts,
    // Whole-object replacement. Decoding defaults make a partial policy look
    // complete, and deepMerge would keep tool keys Enable all meant to clear.
    // Clients send the policy they want stored.
    modelRankings: modelRankingsPatch,
    agentToolPolicy: agentToolPolicyPatch,
    computerUse: computerUsePatch,
    // Already translated into `projectSettingsOverrides` above; the legacy
    // maps are derived views and must never be merged directly.
    projectAgentBrowserAccessOverrides: _legacyBrowserAccess,
    projectAutoPullOverrides: _legacyAutoPull,
    projectScriptOverrides: _legacyScripts,
    ...patchForMerge
  } = patch;
  const currentBackgroundActivity = normalizeServerBackgroundActivitySettings(current);
  const backgroundActivityPatch =
    backgroundActivityProfile !== undefined
      ? {
          schemaVersion: 1 as const,
          profile:
            automaticGitFetchInterval !== undefined || providerHealthRefreshInterval !== undefined
              ? ("custom" as const)
              : backgroundActivityProfile,
          ...(automaticGitFetchInterval !== undefined || providerHealthRefreshInterval !== undefined
            ? { baseProfile: backgroundActivityProfile }
            : {}),
          overrides: {
            ...(automaticGitFetchInterval !== undefined ? { automaticGitFetchInterval } : {}),
            ...(providerHealthRefreshInterval !== undefined
              ? { providerHealthRefreshInterval }
              : {}),
          },
        }
      : automaticGitFetchInterval !== undefined || providerHealthRefreshInterval !== undefined
        ? {
            schemaVersion: 1 as const,
            profile: "custom" as const,
            baseProfile: getBackgroundActivityBaseProfile(currentBackgroundActivity),
            overrides: {
              ...(currentBackgroundActivity.profile === "custom"
                ? currentBackgroundActivity.overrides
                : {}),
              ...(automaticGitFetchInterval !== undefined ? { automaticGitFetchInterval } : {}),
              ...(providerHealthRefreshInterval !== undefined
                ? { providerHealthRefreshInterval }
                : {}),
            },
          }
        : undefined;
  const initialFavorites =
    patch.favorites ?? current.favorites ?? migrateModelPreferences?.favorites ?? null;
  let favorites =
    setModelFavorites?.reduce((current, change) => {
      const exists = current.some(
        (favorite) => favorite.provider === change.provider && favorite.model === change.model,
      );
      return change.favorite
        ? exists
          ? current
          : [...current, { provider: change.provider, model: change.model }]
        : current.filter(
            (favorite) => favorite.provider !== change.provider || favorite.model !== change.model,
          );
    }, initialFavorites ?? []) ?? initialFavorites;
  if (moveModelFavorite && favorites) {
    const same = (
      a: NonNullable<typeof favorites>[number],
      b: NonNullable<typeof favorites>[number],
    ) => a.provider === b.provider && a.model === b.model;
    const shown = favorites.filter((favorite) =>
      moveModelFavorite.shown.some((candidate) => same(candidate, favorite)),
    );
    const from = shown.findIndex((favorite) => same(favorite, moveModelFavorite.from));
    const to = shown.findIndex((favorite) => same(favorite, moveModelFavorite.to));
    if (from !== -1 && to !== -1 && from !== to) {
      // Use the direction in the picker's original list. A second delivery
      // after the same drag arrived by sync must not move it back again.
      const before = moveModelFavorite.shown;
      const movedDown =
        before.findIndex((favorite) => same(favorite, moveModelFavorite.from)) <
        before.findIndex((favorite) => same(favorite, moveModelFavorite.to));
      const [moved] = shown.splice(from, 1);
      const anchor = from < to ? to - 1 : to;
      shown.splice(anchor + (movedDown ? 1 : 0), 0, moved!);
      let index = 0;
      favorites = favorites.map((favorite) =>
        moveModelFavorite.shown.some((candidate) => same(candidate, favorite))
          ? shown[index++]!
          : favorite,
      );
    }
  }
  const initialModelPreferences =
    providerModelPreferences ??
    current.providerModelPreferences ??
    migrateModelPreferences?.providerModelPreferences ??
    null;
  let nextModelPreferences = initialModelPreferences;
  for (const change of setModelsHidden ?? []) {
    const preferences = nextModelPreferences?.[change.provider] ?? {
      hiddenModels: [],
      modelOrder: [],
    };
    const hiddenModels = preferences.hiddenModels.filter((model) => model !== change.model);
    if (change.hidden) hiddenModels.push(change.model);
    nextModelPreferences = {
      ...nextModelPreferences,
      [change.provider]: { ...preferences, hiddenModels },
    };
  }
  if (setProviderModelOrder) {
    const preferences = nextModelPreferences?.[setProviderModelOrder.provider] ?? {
      hiddenModels: [],
      modelOrder: [],
    };
    nextModelPreferences = {
      ...nextModelPreferences,
      [setProviderModelOrder.provider]: {
        ...preferences,
        modelOrder: [...setProviderModelOrder.modelOrder],
      },
    };
  }
  const next = deepMerge(current, patchForMerge);
  let disabledSkills = disabledSkillsPatch ?? current.disabledSkills;
  if (disabledSkillsPatch && disabledSkillName) {
    const matches = (name: string) => name.toLowerCase() === disabledSkillName.toLowerCase();
    disabledSkills = disabledSkillsPatch.some(matches)
      ? current.disabledSkills.some(matches)
        ? current.disabledSkills
        : [...current.disabledSkills, disabledSkillName]
      : current.disabledSkills.filter((name) => !matches(name));
  }
  let projectSettingsOverrides = next.projectSettingsOverrides;
  if (projectSettingsOverridesPatch !== undefined) {
    projectSettingsOverrides = Object.fromEntries(
      Object.entries(
        mergeProjectSettingsOverridesPatch(next, projectSettingsOverridesPatch, patch),
      ).filter(([, entry]) => Object.keys(entry).length > 0),
    );
  }
  const rememberChatRuntimeMode = REMEMBER_CHAT_RUNTIME_MODE ? runtimeModePick : undefined;
  const runtimeProjectId = rememberChatRuntimeMode?.projectId;
  if (rememberChatRuntimeMode && runtimeProjectId !== undefined) {
    const override = projectSettingsOverrides[runtimeProjectId];
    // Keep the current project's explicit default in step with the chat picker.
    if (override?.defaultRuntimeMode !== undefined) {
      projectSettingsOverrides = {
        ...projectSettingsOverrides,
        [runtimeProjectId]: { ...override, defaultRuntimeMode: rememberChatRuntimeMode.mode },
      };
    }
  }
  const nextWithReplacementsBase = {
    ...next,
    projectSettingsOverrides,
    defaultRuntimeMode: rememberChatRuntimeMode?.mode ?? next.defaultRuntimeMode,
    ...(dismissAccountTipForThread === undefined && accountTipDismissedThreads === undefined
      ? {}
      : {
          // Older clients send their recent dismissals as a list. Missing IDs may still
          // belong to open chats or have been closed on another device.
          accountTipDismissedThreads: [
            ...new Set([
              ...current.accountTipDismissedThreads,
              ...(accountTipDismissedThreads ?? []),
              ...(dismissAccountTipForThread === undefined ? [] : [dismissAccountTipForThread]),
            ]),
          ],
        }),
    favorites,
    providerModelPreferences: nextModelPreferences,
    ...(sharedChoicesPatch === undefined
      ? {}
      : { sharedChoices: mergeSharedChoices(current.sharedChoices, sharedChoicesPatch) }),
    // A seed fills only an unset switch: a choice already saved, or in this patch, wins.
    ...(next.autoModelEnabled === undefined &&
    migrateModelPreferences?.autoModelEnabled !== undefined
      ? { autoModelEnabled: migrateModelPreferences.autoModelEnabled }
      : {}),
    ...(worktreeCleanupPatch === undefined
      ? {}
      : {
          worktreeCleanup:
            worktreeCleanupPatch?.mode === "custom"
              ? {
                  mode: "custom" as const,
                  rules: {
                    worktreeKeepWhen: next.storageCleanup.worktreeKeepWhen,
                    worktreeAfterDays: next.storageCleanup.worktreeAfterDays,
                    worktreeSettledAfterDays: next.storageCleanup.worktreeSettledAfterDays,
                    worktreeOnMerge: next.storageCleanup.worktreeOnMerge,
                    worktreeOnDelete: next.storageCleanup.worktreeOnDelete,
                    worktreeUnchanged: next.storageCleanup.worktreeUnchanged,
                    ...(current.worktreeCleanup?.mode === "custom"
                      ? current.worktreeCleanup.rules
                      : {}),
                    ...worktreeCleanupPatch.rules,
                  },
                }
              : worktreeCleanupPatch,
        }),
    backgroundActivity: backgroundActivity
      ? applyBackgroundActivityPatch(currentBackgroundActivity, backgroundActivity)
      : (backgroundActivityPatch ?? currentBackgroundActivity),
    ...(patch.providerInstances !== undefined
      ? { providerInstances: patch.providerInstances }
      : {}),
    ...(modelRankingsPatch !== undefined ? { modelRankings: modelRankingsPatch } : {}),
    ...(agentToolPolicyPatch !== undefined ? { agentToolPolicy: agentToolPolicyPatch } : {}),
    ...(computerUsePatch !== undefined ? { computerUse: computerUsePatch } : {}),
    ...(patch.worktreesDirectory !== undefined &&
    patch.worktreesDirectory !== current.worktreesDirectory
      ? {
          previousWorktreesDirectories: [
            ...current.previousWorktreesDirectories.filter(
              (directory) => directory !== patch.worktreesDirectory,
            ),
            ...(current.worktreesDirectory !== "" &&
            !current.previousWorktreesDirectories.includes(current.worktreesDirectory)
              ? [current.worktreesDirectory]
              : []),
          ],
        }
      : {}),
    // Per host, a patched field replaces the saved one: deepMerge would keep a cleared account pin.
    ...(sourceControlHostsPatch !== undefined
      ? {
          sourceControlHosts: {
            ...current.sourceControlHosts,
            ...Object.fromEntries(
              Object.entries(sourceControlHostsPatch).map(([kind, fields]) => [
                kind,
                { ...current.sourceControlHosts[kind], ...fields },
              ]),
            ),
          },
        }
      : {}),
    ...(patch.defaultModelSelection !== undefined
      ? { defaultModelSelection: patch.defaultModelSelection }
      : {}),
    ...(patch.defaultProjectScripts !== undefined
      ? { defaultProjectScripts: patch.defaultProjectScripts }
      : {}),
    ...(usageLimitSourcesPatch !== undefined
      ? {
          usageLimitSources: mergeSettingsEntries(
            current.usageLimitSources,
            usageLimitSourcesPatch,
          ),
        }
      : {}),
    ...(sharedKeysPatch !== undefined
      ? { sharedKeys: mergeSettingsEntries(current.sharedKeys, sharedKeysPatch) }
      : {}),
    ...(usagePriceOverridesPatch !== undefined
      ? {
          usagePriceOverrides: mergeSettingsEntries(
            current.usagePriceOverrides,
            usagePriceOverridesPatch,
          ),
        }
      : {}),
    ...(usagePlanPricesPatch !== undefined
      ? { usagePlanPrices: mergeSettingsEntries(current.usagePlanPrices, usagePlanPricesPatch) }
      : {}),
    ...(announcedResetsPatch !== undefined
      ? { announcedResets: mergeSettingsEntries(current.announcedResets, announcedResetsPatch) }
      : {}),
    ...(usageModelAliasesPatch !== undefined
      ? {
          usageModelAliases: mergeSettingsEntries(
            current.usageModelAliases,
            usageModelAliasesPatch,
          ),
        }
      : {}),
    // A transport is replaced whole, so clearing a variable removes it.
    ...(mcpServersPatch !== undefined
      ? { mcpServers: mergeMcpServers(current.mcpServers, mcpServersPatch) }
      : {}),
    disabledSkills,
    ...(patch.sourceControlWriterModelSelection !== undefined
      ? { sourceControlWriterModelSelection: patch.sourceControlWriterModelSelection }
      : {}),
    ...(patch.reviewGuideModelSelection !== undefined
      ? { reviewGuideModelSelection: patch.reviewGuideModelSelection }
      : {}),
    ...(patch.handoffBriefModelSelection !== undefined
      ? { handoffBriefModelSelection: patch.handoffBriefModelSelection }
      : {}),
    ...(automaticGitFetchInterval !== undefined ? { automaticGitFetchInterval } : {}),
    ...(providerHealthRefreshInterval !== undefined ? { providerHealthRefreshInterval } : {}),
  };
  const normalizedBackgroundActivity = normalizeBackgroundActivitySettings(
    nextWithReplacementsBase.backgroundActivity,
  );
  const resolvedBackgroundActivity = resolveBackgroundActivitySettings(
    normalizedBackgroundActivity,
  );
  const nextWithReplacements = {
    ...nextWithReplacementsBase,
    ...deriveLegacyProjectOverrides(nextWithReplacementsBase),
    backgroundActivity: normalizedBackgroundActivity,
    automaticGitFetchInterval: resolvedBackgroundActivity.automaticGitFetchInterval,
    providerHealthRefreshInterval: resolvedBackgroundActivity.providerHealthRefreshInterval,
    backgroundActivityProfile: resolvedBackgroundActivity.profile,
  };
  if (!selectionPatch) {
    return nextWithReplacements;
  }

  const instanceId = selectionPatch.instanceId ?? current.textGenerationModelSelection.instanceId;
  const model = selectionPatch.model ?? current.textGenerationModelSelection.model;
  const options = shouldReplaceTextGenerationModelSelection(selectionPatch)
    ? selectionPatch.options
    : mergeModelSelectionOptionsById({
        current: current.textGenerationModelSelection.options,
        patch: selectionPatch.options,
      });

  return {
    ...nextWithReplacements,
    textGenerationModelSelection: createModelSelection(instanceId, model, options),
  };
}

/** Resolve legacy local preferences only until the environment has a saved value. */
export function resolveModelPreferences(
  settings: Pick<ServerSettings, "favorites" | "providerModelPreferences">,
  legacy: Partial<ModelPreferences> = {},
): ModelPreferences {
  return {
    favorites: settings.favorites ?? legacy.favorites ?? [],
    providerModelPreferences:
      settings.providerModelPreferences ?? legacy.providerModelPreferences ?? {},
  };
}

/** Empty legacy values do not claim ownership before another client can migrate its saved list. */
export function modelPreferencesMigrationPatch(
  settings: Pick<ServerSettings, "favorites" | "providerModelPreferences">,
  legacy: Partial<ModelPreferences>,
): ServerSettingsPatch | null {
  const favorites =
    settings.favorites === null && (legacy.favorites?.length ?? 0) > 0
      ? legacy.favorites
      : undefined;
  const providerModelPreferences =
    settings.providerModelPreferences === null &&
    Object.keys(legacy.providerModelPreferences ?? {}).length > 0
      ? legacy.providerModelPreferences
      : undefined;
  return favorites === undefined && providerModelPreferences === undefined
    ? null
    : {
        migrateModelPreferences: {
          ...(favorites === undefined ? {} : { favorites }),
          ...(providerModelPreferences === undefined ? {} : { providerModelPreferences }),
        },
      };
}

/** Whether settings already hold a change, so applying it again would do nothing. */
export function settingsShowPatch(settings: ServerSettings, patch: ServerSettingsPatch): boolean {
  const patched: Readonly<Record<string, unknown>> = applyServerSettingsPatch(settings, patch);
  const saved: Readonly<Record<string, unknown>> = settings;
  return Object.keys(patch).every(
    (key) => JSON.stringify(patched[key]) === JSON.stringify(saved[key]),
  );
}
