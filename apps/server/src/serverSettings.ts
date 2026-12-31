/**
 * ServerSettings - Server-authoritative settings service.
 *
 * Owns persistence, validation, and change notification of settings that affect
 * server-side behavior (binary paths, streaming mode, env mode, custom models,
 * text generation model selection).
 *
 * Follows the same pattern as `keybindings.ts`: JSON file + Cache + PubSub +
 * Semaphore + FileSystem.watch for concurrency and external edit detection.
 *
 * @module ServerSettings
 */
import {
  AgentToolPolicy,
  AgentToolProviderPolicy,
  DEFAULT_RUNTIME_MODE,
  DEFAULT_SERVER_SETTINGS,
  HeavySlots,
  isUnconfiguredDefaultInstanceEnabled,
  ModelSelection,
  ModelRankings,
  ModelRankingsSaveError,
  ProjectId,
  ProjectScript,
  ProjectSettingsOverrides,
  ProviderInstanceConfig,
  type ProviderInstanceMutation,
  type ProviderRowEdit,
  defaultInstanceIdForDriver,
  isProviderDriverKind,
  ProviderDriverKind,
  ProviderInstanceId,
  REMEMBER_CHAT_RUNTIME_MODE,
  resolveProviderInstanceEnabled,
  ResponseStreamingMode,
  RuntimeMode,
  ServerSettings,
  ServerSettingsError,
  type ServerSettingsPatch,
  McpServerName,
  McpServerConfig,
  McpServerProjectOverride,
} from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Equal from "effect/Equal";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as SchemaTransformation from "effect/SchemaTransformation";
import * as Semaphore from "effect/Semaphore";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as SqlClient from "effect/sql/SqlClient";
import { unknownSharedChoices } from "@t3tools/shared/sharedChoices";
import { migrateModelRankings } from "@t3tools/shared/modelRankings";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { defaultHeavySlots } from "./heavy/slots.ts";
import * as ServerConfig from "./config.ts";
import { openWatchFiles } from "./watchFiles.ts";
import { type DeepPartial, deepMerge } from "@t3tools/shared/Struct";
import {
  formatSchemaError,
  schemaErrorFields,
  fromJsonStringPretty,
  fromLenientJson,
} from "@t3tools/shared/schemaJson";
import {
  applyServerSettingsPatch,
  deriveLegacyProjectOverrides,
  fallbackTextGenerationModelSelection,
  isModelSelectionProviderEnabled,
} from "@t3tools/shared/serverSettings";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import {
  readSecretFieldValues,
  sourceControlHostSecretName,
} from "./sourceControl/sourceControlHostSecrets.ts";

import {
  mapSettingsSecrets,
  resolveSharedKeyLinks,
  SECRET_REDACTED,
  type SettingsSecret,
} from "./settingsSecrets.ts";

export {
  resolveReviewGuideModelSelection,
  resolveSourceControlWriterModelSelection,
} from "@t3tools/shared/serverSettings";

const machineSettingsDefaults = { ...DEFAULT_SERVER_SETTINGS, heavySlots: defaultHeavySlots };
const encodeServerSettings = Schema.encodeEffect(ServerSettings);
const encodeSparseServerSettings = Schema.encodeUnknownEffect(ServerSettings);
const encodeSettingsFile = Schema.encodeUnknownEffect(fromJsonStringPretty(Schema.Unknown));
const decodeServerSettings = Schema.decodeUnknownEffect(ServerSettings);
const decodeLegacyWorkflowsBeta = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ workflowsBeta: Schema.optional(Schema.Boolean) })),
);

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Fold the legacy in-config `enabled` flag into the envelope-level
 * `ProviderInstanceConfig.enabled` and strip it from the config blob, so
 * explicit provider instances carry exactly one enabled flag. Old settings
 * files can hold both flags with conflicting values; an explicit false on
 * either side wins so a user's disable is never silently undone. Runs on
 * every load and update — the file converges on the next write.
 */
const foldProviderInstanceEnabledFlags = (settings: ServerSettings): ServerSettings => {
  let changed = false;
  const providerInstances: Record<string, ProviderInstanceConfig> = {};
  for (const [instanceId, instance] of Object.entries(settings.providerInstances)) {
    const config = instance.config;
    // Only fold boolean flags: a malformed `enabled` (e.g. `"false"`) must
    // stay in the blob so driver schema validation flags it instead of the
    // fold silently repairing the config.
    if (
      config === null ||
      typeof config !== "object" ||
      Array.isArray(config) ||
      typeof (config as { readonly enabled?: unknown }).enabled !== "boolean"
    ) {
      providerInstances[instanceId] = instance;
      continue;
    }
    const { enabled: configEnabled, ...restConfig } = config as Record<string, unknown> & {
      readonly enabled: boolean;
    };
    const resolved =
      instance.enabled === false || configEnabled === false
        ? false
        : (instance.enabled ?? configEnabled);
    changed = true;
    providerInstances[instanceId] = {
      ...instance,
      enabled: resolved,
      config: restConfig,
    } satisfies ProviderInstanceConfig;
  }
  if (!changed) {
    return settings;
  }
  return {
    ...settings,
    providerInstances: providerInstances as ServerSettings["providerInstances"],
  };
};

const normalizeServerSettings = (
  settings: ServerSettings,
): Effect.Effect<ServerSettings, ServerSettingsError> =>
  encodeServerSettings(settings).pipe(
    Effect.flatMap(decodeServerSettings),
    Effect.map(foldProviderInstanceEnabledFlags),
    Effect.map((next) => ({
      ...next,
      modelRankings: migrateModelRankings(next.modelRankings, next.providerInstances),
    })),
    Effect.map((next) => ({ ...next, ...deriveLegacyProjectOverrides(next) })),
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath: "<memory>",
          operation: "normalize",
          cause,
        }),
    ),
  );

export function redactServerSettingsForClient(settings: ServerSettings): ServerSettings {
  const redacted = mapSettingsSecrets(settings, (secret) =>
    secret.sensitive
      ? { value: "", redacted: secret.redacted || secret.value.length > 0 }
      : { value: secret.value, redacted: false },
  );
  // Without an invitation host or dialer, clients must omit the switch even for older settings.
  const { remoteLinks: _remoteLinks, ...available } = redacted;
  return available;
}

function applyEditedFields(
  current: Readonly<Record<string, unknown>>,
  next: Readonly<Record<string, unknown>>,
  fields: readonly string[],
) {
  const changed = new Set(fields);
  return Object.fromEntries([
    ...Object.entries(current).filter(([key]) => !changed.has(key)),
    ...Object.entries(next).filter(([key]) => changed.has(key)),
  ]);
}

function applyEditedRows<T>(
  current: readonly T[],
  next: readonly T[],
  edit: ProviderRowEdit,
  key: (row: T) => string,
  merge: (before: T, after: T) => T = (_, after) => after,
) {
  const changed = new Set(edit.changed);
  const added = new Set(edit.added);
  const replacements = new Map(next.map((row) => [key(row), row]));
  const rows: T[] = [];
  for (const row of current) {
    const id = key(row);
    added.delete(id);
    if (!changed.has(id)) rows.push(row);
    else if (replacements.has(id)) rows.push(merge(row, replacements.get(id)!));
  }
  for (const row of next) if (added.delete(key(row))) rows.push(row);
  return rows;
}

function modelSlug(row: unknown): string {
  const slug = isSettingsObject(row) ? row.slug : row;
  return typeof slug === "string" ? slug.trim() : "";
}

function applyProviderEdit(
  current: ProviderInstanceConfig | undefined,
  { instance, edit }: Extract<ProviderInstanceMutation, { operation: "upsert" }>,
): ProviderInstanceConfig {
  if (!edit || !current) return instance;
  const updated = applyEditedFields(current, instance, edit.fields);
  if (edit.environment && edit.fields.includes("environment")) {
    const rows = applyEditedRows(
      current.environment ?? [],
      instance.environment ?? [],
      edit.environment,
      (row) => row.name,
    );
    if (rows.length > 0 || instance.environment !== undefined) updated.environment = rows;
  }
  if (edit.configFields && edit.fields.includes("config")) {
    const before = isSettingsObject(current.config) ? current.config : {};
    const after = isSettingsObject(instance.config) ? instance.config : {};
    const config = applyEditedFields(before, after, edit.configFields);
    if (edit.customModels && edit.configFields.includes("customModels")) {
      config.customModels = applyEditedRows(
        Array.isArray(before.customModels) ? before.customModels : [],
        Array.isArray(after.customModels) ? after.customModels : [],
        edit.customModels,
        modelSlug,
        (saved, desired) => {
          const slug = modelSlug(saved);
          const fields = edit.customModelFields;
          if (!fields || !Object.hasOwn(fields, slug)) return desired;
          const merged = applyEditedFields(
            isSettingsObject(saved) ? saved : { slug },
            isSettingsObject(desired) ? desired : { slug },
            fields[slug]!,
          );
          return Object.keys(merged).length === 1 ? slug : merged;
        },
      );
    }
    if (Object.keys(config).length > 0 || instance.config !== undefined) updated.config = config;
  }
  return { ...updated, driver: current.driver };
}

export function applyProviderInstanceMutation(
  settings: ServerSettings,
  mutation: ProviderInstanceMutation,
): ServerSettings {
  const providerInstances = { ...settings.providerInstances };
  if (mutation.operation === "upsert") {
    providerInstances[mutation.instanceId] = applyProviderEdit(
      providerInstances[mutation.instanceId],
      mutation,
    );
  } else if (mutation.operation === "create") {
    providerInstances[mutation.instanceId] = mutation.instance;
  } else {
    delete providerInstances[mutation.instanceId];
  }
  return { ...settings, providerInstances };
}

// A rename removes the old name and adds the new one together. If another
// window took the new name, dropping the old one would lose its value.
function variableNameTaken(
  current: ProviderInstanceConfig,
  mutation: Extract<ProviderInstanceMutation, { operation: "upsert" }>,
) {
  const added = mutation.edit?.environment?.added;
  if (!added?.length) return false;
  const saved = new Map(current.environment?.map((row) => [row.name, row]));
  const next = new Map(mutation.instance.environment?.map((row) => [row.name, row]));
  return added.some((id) => {
    const taken = saved.get(id);
    const wanted = next.get(id);
    if (!taken) return false;
    // A stored secret cannot be compared with a typed one, and the same save may come twice.
    if (taken.sensitive && wanted?.sensitive && !wanted.valueRedacted) return false;
    return (
      taken.value !== wanted?.value ||
      taken.sensitive !== wanted.sensitive ||
      taken.sharedKey !== wanted.sharedKey
    );
  });
}

function ensureProviderInstanceMutationAllowed(
  settings: ServerSettings,
  mutation: ProviderInstanceMutation,
  settingsPath: string,
): Effect.Effect<void, ServerSettingsError> {
  const current = settings.providerInstances[mutation.instanceId];
  if (
    mutation.operation === "upsert" &&
    mutation.edit &&
    (current
      ? current.driver !== mutation.instance.driver || variableNameTaken(current, mutation)
      : mutation.edit.existing)
  ) {
    return Effect.fail(
      new ServerSettingsError({
        settingsPath,
        operation: "edit-provider-instance",
        providerInstanceId: mutation.instanceId,
      }),
    );
  }
  if (mutation.operation === "create" && current !== undefined) {
    return Effect.fail(
      new ServerSettingsError({
        settingsPath,
        operation: "create-provider-instance",
        providerInstanceId: mutation.instanceId,
      }),
    );
  }
  return Effect.void;
}

const sameModelRankings = Schema.toEquivalence(ModelRankings);

// Transports always supply this guard. Trusted internal writes can omit it.
type ModelRankingsWriteGuard = { readonly expectedModelRankings: ModelRankings | undefined };

/** Run inside the settings write lock, against the latest persisted settings. */
const ensureModelRankingsBase = (
  current: ServerSettings,
  patch: ServerSettingsPatch,
  guard: ModelRankingsWriteGuard | undefined,
): Effect.Effect<void, ModelRankingsSaveError> => {
  if (patch.modelRankings === undefined || guard === undefined) return Effect.void;
  const expected = guard.expectedModelRankings;
  if (expected === undefined)
    return Effect.fail(new ModelRankingsSaveError({ reason: "base-required" }));
  return sameModelRankings(current.modelRankings, expected)
    ? Effect.void
    : Effect.fail(new ModelRankingsSaveError({ reason: "conflict" }));
};

export class ServerSettingsService extends Context.Service<
  ServerSettingsService,
  {
    /** Start the settings runtime and attach file watching. */
    readonly start: Effect.Effect<void, ServerSettingsError>;

    /** Await settings runtime readiness. */
    readonly ready: Effect.Effect<void, ServerSettingsError>;

    /** File-backed settings can catch up on an outside edit when a window returns. */
    readonly checkForFileChanges?: Effect.Effect<void>;

    /** Read the current settings. */
    readonly getSettings: Effect.Effect<ServerSettings, ServerSettingsError>;

    /**
     * Settings read without provider secrets, so a secret read never fails it: instance
     * enablement (config flags, project overrides), the levels that shape agent rules, and the
     * remote links switch.
     */
    readonly getProviderPolicy: Effect.Effect<
      Pick<
        ServerSettings,
        | "providerInstances"
        | "projectSettingsOverrides"
        | "subagentGrading"
        | "agentBehavior"
        | "modelRankings"
        | "remoteLinks"
        | "announcedResets"
      >,
      ServerSettingsError
    >;

    /** Patch settings and persist. Returns the new full settings object. */
    readonly updateSettings: (
      patch: ServerSettingsPatch,
      guard?: ModelRankingsWriteGuard,
    ) => Effect.Effect<ServerSettings, ServerSettingsError | ModelRankingsSaveError>;

    /** Derive a secret-aware patch while holding the settings write lock. */
    readonly modifySettings: <E>(
      update: (current: ServerSettings) => Effect.Effect<ServerSettingsPatch, E>,
    ) => Effect.Effect<ServerSettings, E | ServerSettingsError | ModelRankingsSaveError>;

    /** Apply a patch and one provider-instance mutation against the same latest settings snapshot. */
    readonly updateProviderInstance: (
      mutation: ProviderInstanceMutation,
      patch?: ServerSettingsPatch,
      guard?: ModelRankingsWriteGuard & {
        /** End this account's sessions only on explicit deletion, after the save. */
        readonly onRemoved?: (id: ProviderInstanceId) => Effect.Effect<void, Error>;
      },
    ) => Effect.Effect<ServerSettings, ServerSettingsError | ModelRankingsSaveError>;

    /** Run an effect against a settings snapshot while settings writes are paused. */
    readonly withSettingsSnapshot: <A, E, R>(
      use: (settings: ServerSettings) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | ServerSettingsError, R>;

    /** Stream of settings change events. */
    readonly streamChanges: Stream.Stream<ServerSettings>;

    /**
     * Acquire a settings change subscription synchronously in the current
     * fiber. Use this before reading a snapshot when changes between the
     * snapshot and a lazily started stream must not be lost.
     */
    readonly subscribeChanges: Effect.Effect<Stream.Stream<ServerSettings>, never, Scope.Scope>;
  }
>()("t3/serverSettings/ServerSettingsService") {
  /** @deprecated Import and use `layerTest` from this module. */
  static readonly layerTest = (overrides: DeepPartial<ServerSettings> = {}) => layerTest(overrides);
}

function mcpEditConflicts(current: ServerSettings, patch: ServerSettingsPatch) {
  for (const [name, change] of Object.entries(patch.mcpServers ?? {})) {
    if (!change) continue;
    const saved = Object.hasOwn(current.mcpServers, name) ? current.mcpServers[name] : undefined;
    if (change.from) {
      if (patch.mcpServers?.[change.from] !== null) return true;
      if (saved) {
        // The same save may come twice: its rename is done then, and changes nothing more.
        if (
          Object.hasOwn(current.mcpServers, change.from) ||
          !Equal.equals(saved.transport, change.transport)
        )
          return true;
        continue;
      }
    }
    if (change.only === "new") {
      if (
        saved &&
        (saved.enabled !== change.enabled || !Equal.equals(saved.transport, change.transport))
      )
        return true;
    } else if (change.only && !Object.hasOwn(current.mcpServers, change.from ?? name)) return true;
  }
  const edit = patch.projectMcpServerEdit;
  if (!edit || !patch.projectSettingsOverrideKeys?.includes("mcpServers")) return false;
  const { name, from, only } = edit;
  return Object.entries(patch.projectSettingsOverrides ?? {}).some(([id, entry]) => {
    const servers = current.projectSettingsOverrides[id as ProjectId]?.mcpServers;
    const previous = servers?.[from ?? name];
    const desired = entry?.mcpServers?.[name];
    if (from) {
      const taken = servers?.[name];
      if (!desired || (previous && taken)) return true;
      // Renamed already, or the project went back to the environment's choice meanwhile.
      if (!previous)
        return taken
          ? !Equal.equals(taken.transport, desired.transport)
          : desired.transport !== undefined;
    }
    if (only === "inherited") return previous?.transport !== undefined;
    if (only)
      return !previous || !desired || Boolean(previous.transport) !== Boolean(desired.transport);
    return previous && desired && !Equal.equals(previous, desired);
  });
}

/** Stamp explicit choices under the settings write lock, including a reset to the default. */
function applySettingsPatch(current: ServerSettings, patch: ServerSettingsPatch) {
  if (mcpEditConflicts(current, patch)) {
    return Effect.fail(
      new ServerSettingsError({ settingsPath: "<memory>", operation: "normalize" }),
    );
  }
  const { expectedDeviceHosts, ...changes } = patch;
  if (expectedDeviceHosts && changes.deviceHosts) {
    const byId = (hosts: ServerSettings["deviceHosts"]) =>
      new Map(hosts.map((host) => [host.id, host]));
    const before = byId(expectedDeviceHosts);
    const desired = byId(changes.deviceHosts);
    const saved = byId(current.deviceHosts);
    for (const id of new Set([...before.keys(), ...desired.keys()])) {
      const value = desired.get(id);
      if (Equal.equals(before.get(id), value) || Equal.equals(saved.get(id), value)) continue;
      if (!Equal.equals(saved.get(id), before.get(id))) {
        return Effect.fail(
          new ServerSettingsError({ settingsPath: "<memory>", operation: "edit-device-host" }),
        );
      }
      if (value) saved.set(id, value);
      else saved.delete(id);
    }
    changes.deviceHosts = [...saved.values()];
  }
  const next = applyServerSettingsPatch(current, changes);
  if (patch.chatListTabsEnabled === undefined && patch.agentBehavior === undefined)
    return Effect.succeed(next);
  return Clock.currentTimeMillis.pipe(
    Effect.map((now) => ({
      ...next,
      ...(patch.chatListTabsEnabled === undefined
        ? {}
        : { chatListTabsChangedAt: Math.max(now, (current.chatListTabsChangedAt ?? 0) + 1) }),
      ...(patch.agentBehavior === undefined
        ? {}
        : { agentBehaviorChangedAt: Math.max(now, (current.agentBehaviorChangedAt ?? 0) + 1) }),
    })),
  );
}

const makeTest = (overrides: DeepPartial<ServerSettings> = {}) =>
  Effect.gen(function* () {
    const { automaticGitFetchInterval, providerHealthRefreshInterval, ...overridesForMerge } =
      overrides;
    const merged = deepMerge(machineSettingsDefaults, overridesForMerge);
    const initialSettings = yield* normalizeServerSettings({
      ...merged,
      ...(automaticGitFetchInterval !== undefined
        ? { automaticGitFetchInterval: automaticGitFetchInterval as Duration.Duration }
        : {}),
      ...(providerHealthRefreshInterval !== undefined
        ? { providerHealthRefreshInterval: providerHealthRefreshInterval as Duration.Duration }
        : {}),
    });
    const currentSettingsRef = yield* Ref.make<ServerSettings>(initialSettings);
    const writeSemaphore = yield* Semaphore.make(1);
    const getSettings = Ref.get(currentSettingsRef).pipe(Effect.map(resolveTextGenerationProvider));

    const updateTestSettings = <E>(
      update: (current: ServerSettings) => Effect.Effect<ServerSettings, E>,
    ): Effect.Effect<ServerSettings, E | ServerSettingsError> =>
      writeSemaphore.withPermits(1)(
        Ref.get(currentSettingsRef).pipe(
          Effect.flatMap(update),
          Effect.flatMap(normalizeServerSettings),
          Effect.tap((nextSettings) => Ref.set(currentSettingsRef, nextSettings)),
          Effect.map(resolveTextGenerationProvider),
        ),
      );

    return {
      start: Effect.void,
      ready: Effect.void,
      getSettings,
      getProviderPolicy: Ref.get(currentSettingsRef),
      updateSettings: (patch, guard) =>
        updateTestSettings((currentSettings) =>
          ensureModelRankingsBase(currentSettings, patch, guard).pipe(
            Effect.andThen(() => applySettingsPatch(currentSettings, patch)),
          ),
        ),
      modifySettings: (update) =>
        updateTestSettings((current) =>
          update(current).pipe(Effect.flatMap((patch) => applySettingsPatch(current, patch))),
        ),
      updateProviderInstance: (mutation, patch = {}, guard) =>
        updateTestSettings((currentSettings) =>
          Effect.gen(function* () {
            yield* ensureModelRankingsBase(currentSettings, patch, guard);
            yield* ensureProviderInstanceMutationAllowed(
              currentSettings,
              mutation,
              "test settings",
            );
            const patched = yield* applySettingsPatch(currentSettings, patch);
            return applyProviderInstanceMutation(patched, mutation);
          }),
        ),
      withSettingsSnapshot: (use) =>
        writeSemaphore.withPermits(1)(getSettings.pipe(Effect.flatMap(use))),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.succeed(Stream.empty),
    } satisfies ServerSettingsService["Service"];
  });

export const layerTest = (overrides: DeepPartial<ServerSettings> = {}) =>
  Layer.effect(ServerSettingsService, makeTest(overrides));

// Migrate saved token delivery without accepting it in settings writes or
// letting one retired value reset the rest of the environment's settings.
const PersistedResponseStreamingMode = Schema.Union([
  ResponseStreamingMode,
  Schema.Literal("token"),
]).pipe(
  Schema.decodeTo(
    ResponseStreamingMode,
    SchemaTransformation.transform({
      decode: (mode) => (mode === "token" ? "paragraph" : mode),
      encode: (mode) => mode,
    }),
  ),
);
const PersistedServerSettings = Schema.Struct({
  ...ServerSettings.fields,
  heavySlots: Schema.optionalKey(HeavySlots),
  defaultRuntimeMode: Schema.optionalKey(RuntimeMode),
  responseStreamingMode: PersistedResponseStreamingMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("paragraph" as const)),
  ),
  projectSettingsOverrides: Schema.Record(
    ProjectId,
    Schema.Struct({
      ...ProjectSettingsOverrides.fields,
      responseStreamingMode: Schema.optionalKey(PersistedResponseStreamingMode),
    }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
});
const decodeSettingsJson = Schema.decodeUnknownExit(fromLenientJson(Schema.Unknown));
const decodePersistedSettings = Schema.decodeUnknownExit(PersistedServerSettings);
const decodeAgentToolMap = Schema.decodeUnknownExit(Schema.Record(Schema.String, Schema.Boolean));
const decodeAgentToolProviderPolicy = Schema.decodeUnknownExit(AgentToolProviderPolicy);
const validProviderInstanceId = Schema.is(ProviderInstanceId);
const isSettingsObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  Predicate.isObject(value) && !Array.isArray(value);
const PERSISTED_SETTING_KEYS = new Set(Object.keys(PersistedServerSettings.fields));
const IGNORED_TOP_LEVEL_KEYS = new Set([
  "mcpServerIssues",
  "providers",
  "bitbucket",
  "github",
  "__proto__",
  "constructor",
  "prototype",
]);
// Forward-compatible fields decode newer choices as unset. Keep the originals on
// disk just like unknown keys, including during migrations on the first read.
function collectUnknownSettings(
  original: unknown,
  decoded: typeof PersistedServerSettings.Type,
): UnreadableSetting[] {
  const unknown: UnreadableSetting[] = [];
  if (!isSettingsObject(original)) return unknown;
  for (const [key, raw] of Object.entries(original)) {
    if (IGNORED_TOP_LEVEL_KEYS.has(key)) continue;
    if (
      !PERSISTED_SETTING_KEYS.has(key) ||
      ((key === "environmentIcon" ||
        key === "defaultThreadEnvMode" ||
        key === "worktreeSubmodules") &&
        raw !== null &&
        decoded[key] === null)
    )
      unknown.push({ key, raw, unknown: true });
  }
  for (const item of unknownSharedChoices(original.sharedChoices)) {
    unknown.push({ key: "sharedChoices", ...item, unknown: true });
  }
  const projects = original.projectSettingsOverrides;
  if (!isSettingsObject(projects)) return unknown;
  for (const [entry, project] of Object.entries(projects)) {
    const readable = decoded.projectSettingsOverrides[entry as ProjectId];
    if (!isSettingsObject(project) || !readable) continue;
    for (const [field, raw] of Object.entries(project)) {
      if (IGNORED_TOP_LEVEL_KEYS.has(field)) continue;
      if (
        !Object.hasOwn(ProjectSettingsOverrides.fields, field) ||
        ((field === "worktreeSubmodules" || field === "disabledSkills") &&
          readable[field] === undefined)
      )
        unknown.push({ key: "projectSettingsOverrides", entry, field, raw, unknown: true });
    }
  }
  return unknown;
}

const decodeServerSettingsJsonExit = (raw: string, dropped: DroppedMcpEntry[]) => {
  const parsed = decodeSettingsJson(raw);
  if (parsed._tag === "Failure") return parsed;
  const file = readMcpServerSnippets(parsed.value, dropped);
  const decoded = decodePersistedSettings(file);
  if (decoded._tag === "Success")
    return {
      _tag: "Success" as const,
      value: decoded.value,
      unknown: collectUnknownSettings(parsed.value, decoded.value),
    };
  if (!isSettingsObject(file) || !isSettingsObject(parsed.value)) return decoded;
  const { readable, unreadable } = splitReadableSettings(file, parsed.value);
  const partial = decodePersistedSettings(readable);
  return partial._tag === "Failure"
    ? decoded
    : {
        _tag: "Success" as const,
        value: partial.value,
        unreadable,
        unknown: collectUnknownSettings(parsed.value, partial.value),
        failure: decoded,
      };
};

/**
 * A value in settings.json this build cannot read, such as one a newer build wrote. The setting
 * has its safe fallback meanwhile, and a save puts the value back unless it replaces that setting.
 */
interface UnreadableSetting {
  readonly key: string;
  /** One entry of a keyed map; every other entry still counts. */
  readonly entry?: string;
  readonly raw: unknown;
  /** One field of a project entry or an individual Overview mark. */
  readonly field?: string;
  /** Unknown key or choice kept across saves for rollback safety. */
  readonly unknown?: boolean;
}

/**
 * What a project keeps of a setting beside one that cannot be read. A value that allows more than
 * the machine does is left out: the part that cannot be read may have limited it.
 */
function projectSettingWithoutWiderAccess(key: string, value: unknown): unknown {
  switch (key) {
    case "defaultRuntimeMode":
      return value === "approval-required" ? value : undefined;
    case "enableAgentBrowserAccess":
    case "enableAgentDeviceAccess":
    case "continueThreadsAfterServerUpdate":
      return value === false ? value : undefined;
    case "providerInstances":
    case "mcpServers": {
      if (!isSettingsObject(value)) return undefined;
      const off = Object.entries(value).filter(
        ([, entry]) => isSettingsObject(entry) && entry.enabled === false,
      );
      return off.length > 0 ? Object.fromEntries(off) : undefined;
    }
    default:
      return value;
  }
}

/** What a power cut can leave of a file: no bytes, or only zeros. */
const isBlankSettingsFile = (raw: string) => raw.replaceAll("\0", "").trim() === "";
/** In use while the file is blank, but never saved: it is not the user's choice. */
const BLANK_FILE_STAND_INS: readonly UnreadableSetting[] = [
  { key: "continueThreadsAfterServerUpdate", raw: undefined },
];

/** Maps whose entries say nothing about each other. */
const SETTINGS_WITH_OWN_ENTRIES = new Set([
  "providerInstances",
  "providerModelPreferences",
  "projectSettingsOverrides",
  "sharedKeys",
  "usageLimitSources",
  "usagePriceOverrides",
  "usagePlanPrices",
  "announcedResets",
  "usageModelAliases",
  "sourceControlHosts",
  "sharedChoices",
]);

function splitReadableSettings(
  file: Readonly<Record<string, unknown>>,
  original: Readonly<Record<string, unknown>>,
) {
  const reads = (key: string, value: unknown) =>
    decodePersistedSettings({ [key]: value })._tag === "Success";
  const unreadable: UnreadableSetting[] = [];
  const readable = Object.entries(file).flatMap(([key, value]) => {
    if (!PERSISTED_SETTING_KEYS.has(key)) return [];
    if (reads(key, value)) return [[key, value] as const];
    const raw = original[key];
    if (!SETTINGS_WITH_OWN_ENTRIES.has(key) || !isSettingsObject(value) || !isSettingsObject(raw)) {
      unreadable.push({ key, raw });
      if (!Array.isArray(value)) return [];
      const items = value.filter((item) => reads(key, [item]));
      return items.length > 0 && reads(key, items) ? [[key, items] as const] : [];
    }
    const entries = Object.entries(value).flatMap(([entry, item]) => {
      if (reads(key, { [entry]: item })) return [[entry, item] as const];
      unreadable.push({ key, entry, raw: raw[entry] });
      if (key !== "projectSettingsOverrides" || !isSettingsObject(item)) return [];
      const fields = Object.entries(item).flatMap(([field, setting]) => {
        const kept = projectSettingWithoutWiderAccess(field, setting);
        return kept !== undefined && reads(key, { [entry]: { [field]: kept } })
          ? [[field, kept] as const]
          : [];
      });
      return fields.length > 0 ? [[entry, Object.fromEntries(fields)] as const] : [];
    });
    return [[key, Object.fromEntries(entries)] as const];
  });
  return { readable: Object.fromEntries(readable), unreadable };
}

/** Salvage readable tool restrictions if top-level enablement is not disabled/corrupt; else fail closed. */
function failClosedAgentToolPolicy(raw: unknown): AgentToolPolicy {
  const closed: AgentToolPolicy = { enabled: false, tools: {}, providers: {} };
  if (!isSettingsObject(raw)) return closed;
  if (raw.enabled !== undefined && raw.enabled !== true) return closed;
  let tools: Record<string, boolean> = {};
  if (raw.tools !== undefined) {
    const decodedTools = decodeAgentToolMap(raw.tools);
    if (decodedTools._tag === "Failure") return closed;
    tools = { ...decodedTools.value };
  }
  const providers: Record<ProviderInstanceId, typeof AgentToolProviderPolicy.Type> = {};
  if (raw.providers !== undefined) {
    if (!isSettingsObject(raw.providers)) return closed;
    for (const [id, entry] of Object.entries(raw.providers)) {
      if (!validProviderInstanceId(id)) continue;
      const decodedProvider = decodeAgentToolProviderPolicy(entry);
      if (decodedProvider._tag === "Success") providers[id] = decodedProvider.value;
    }
  }
  return { enabled: raw.enabled ?? true, tools, providers };
}

const DEFAULT_ENABLED_BUILTIN_INSTANCES: ReadonlyArray<ProviderInstanceId> = [
  "codex",
  "claudeAgent",
  "stepCode",
].map((id) => ProviderInstanceId.make(id));

function standInDisabledInstance(id: string): ProviderInstanceConfig {
  return {
    driver: ProviderDriverKind.make(isProviderDriverKind(id) ? id : "pi"),
    enabled: false,
  };
}

/**
 * Apply fail-closed in-memory values for unreadable permission/sharing settings so a newer or
 * malformed value never widens access. Stand-ins are recorded in `later` so unrelated saves
 * restore the original disk values without persisting any stand-in.
 */
function applyFailClosedUnreadableSettings(
  initial: ServerSettings,
  unreadable: readonly UnreadableSetting[],
  later: string[],
): ServerSettings {
  const overrides: Record<string, unknown> = {};
  const providerInstances = { ...initial.providerInstances };
  let instancesChanged = false;
  const disableInstance = (id: ProviderInstanceId) => {
    providerInstances[id] = standInDisabledInstance(id);
    instancesChanged = true;
  };
  for (const item of unreadable) {
    if (item.unknown) continue;
    switch (item.key) {
      case "defaultRuntimeMode":
        overrides.defaultRuntimeMode = "approval-required";
        break;
      case "enableAgentBrowserAccess":
        overrides.enableAgentBrowserAccess = false;
        break;
      case "autoModelDecision":
        overrides.autoModelDecision = false;
        break;
      case "confineManagedTunnel":
        overrides.confineManagedTunnel = true;
        break;
      case "e2eSocket":
        overrides.e2eSocket = true;
        break;
      case "continueThreadsAfterServerUpdate":
        overrides.continueThreadsAfterServerUpdate = false;
        later.push("continueThreadsAfterServerUpdate");
        break;
      case "agentToolPolicy":
        overrides.agentToolPolicy = failClosedAgentToolPolicy(item.raw);
        break;
      case "projectSettingsOverrides": {
        overrides.continueThreadsAfterServerUpdate = false;
        later.push("continueThreadsAfterServerUpdate");
        const raw = item.raw;
        if (
          item.entry === undefined ||
          !isSettingsObject(raw) ||
          (Object.hasOwn(raw, "enableAgentBrowserAccess") && raw.enableAgentBrowserAccess !== true)
        ) {
          overrides.enableAgentBrowserAccess = false;
          later.push("enableAgentBrowserAccess");
        }
        if (
          item.entry === undefined ||
          !isSettingsObject(raw) ||
          (Object.hasOwn(raw, "defaultRuntimeMode") && raw.defaultRuntimeMode !== "full-access")
        ) {
          overrides.defaultRuntimeMode = "approval-required";
          later.push("defaultRuntimeMode");
        }
        break;
      }
      case "providerInstances": {
        if (item.entry === undefined) {
          for (const id of DEFAULT_ENABLED_BUILTIN_INSTANCES) disableInstance(id);
        } else {
          const instanceId = ProviderInstanceId.make(item.entry);
          if (
            isUnconfiguredDefaultInstanceEnabled(instanceId) &&
            !(isSettingsObject(item.raw) && item.raw.enabled === true)
          ) {
            disableInstance(instanceId);
          }
        }
        break;
      }
    }
  }
  if (!instancesChanged && Object.keys(overrides).length === 0) return initial;
  return {
    ...initial,
    ...overrides,
    ...(instancesChanged ? { providerInstances } : {}),
  } as ServerSettings;
}

function patchTouchesKey(
  key: string,
  entry: string | undefined,
  patch: Readonly<Record<string, unknown>>,
): boolean {
  const named = (entries: unknown) =>
    entry !== undefined && isSettingsObject(entries) && Object.hasOwn(entries, entry);
  if (entry === undefined) {
    if (Object.hasOwn(patch, key)) return true;
    if (key === "defaultRuntimeMode") return patch.rememberChatRuntimeMode !== undefined;
    if (key === "favorites")
      return (
        patch.setModelFavorites !== undefined ||
        patch.moveModelFavorite !== undefined ||
        (isSettingsObject(patch.migrateModelPreferences) &&
          patch.migrateModelPreferences.favorites !== undefined)
      );
    if (key === "providerModelPreferences")
      return (
        patch.setModelsHidden !== undefined ||
        patch.setProviderModelOrder !== undefined ||
        (isSettingsObject(patch.migrateModelPreferences) &&
          patch.migrateModelPreferences.providerModelPreferences !== undefined)
      );
    if (key === "autoModelEnabled")
      return (
        isSettingsObject(patch.migrateModelPreferences) &&
        patch.migrateModelPreferences.autoModelEnabled !== undefined
      );
    if (key === "accountTipDismissedThreads") return patch.dismissAccountTipForThread !== undefined;
    return false;
  }
  if (named(patch[key])) return true;
  if (key === "projectSettingsOverrides") {
    return (
      named(patch.projectAgentBrowserAccessOverrides) ||
      named(patch.projectAutoPullOverrides) ||
      named(patch.projectScriptOverrides)
    );
  }
  return false;
}

/** Whether a save left a setting it could not read alone. */
function stillUnreadable(
  { key, entry, field }: UnreadableSetting,
  patch: Readonly<Record<string, unknown>>,
  current: Readonly<Record<string, unknown>>,
  updated: Readonly<Record<string, unknown>>,
  mutation?: ProviderInstanceMutation,
): boolean {
  if (entry === undefined) {
    return !patchTouchesKey(key, undefined, patch) && Equal.equals(current[key], updated[key]);
  }
  if (field !== undefined) {
    const changes = isSettingsObject(patch[key]) ? patch[key][entry] : undefined;
    if (changes === undefined) return true;
    if (key === "projectSettingsOverrides" && Array.isArray(patch.projectSettingsOverrideKeys))
      return !patch.projectSettingsOverrideKeys.includes(field);
    return isSettingsObject(changes) && !Object.hasOwn(changes, field);
  }
  if (key === "providerInstances" && mutation?.instanceId === entry) return false;
  const currentEntry = isSettingsObject(current[key]) ? current[key][entry] : undefined;
  const updatedEntry = isSettingsObject(updated[key]) ? updated[key][entry] : undefined;
  // The readable part of the entry, or its stand-in, is in use.
  if (currentEntry !== undefined) return Equal.equals(currentEntry, updatedEntry);
  const named = (entries: unknown) => isSettingsObject(entries) && Object.hasOwn(entries, entry);
  return !patchTouchesKey(key, entry, patch) && !named(updated[key]);
}

function restoreUnreadable(file: unknown, unreadable: readonly UnreadableSetting[]): unknown {
  if (!unreadable.length || !isSettingsObject(file)) return file;
  const restored: Record<string, unknown> = { ...file };
  for (const [key, items] of Map.groupBy(unreadable, (item) => item.key)) {
    const whole = items.find((item) => item.entry === undefined);
    if (whole) {
      restored[key] = whole.raw;
      continue;
    }
    const existing = restored[key];
    const entries = new Map(Object.entries(isSettingsObject(existing) ? existing : {}));
    for (const { entry, field, raw } of items) {
      if (entry === undefined) continue;
      const current = entries.get(entry);
      entries.set(
        entry,
        field === undefined ? raw : { ...(isSettingsObject(current) ? current : {}), [field]: raw },
      );
    }
    restored[key] = Object.fromEntries(entries);
  }
  return withoutUndefined(restored);
}
// Keep the initialized value explicit even when it matches this build's default.
const sparseServerSettingsDefaults = REMEMBER_CHAT_RUNTIME_MODE
  ? { ...DEFAULT_SERVER_SETTINGS, defaultRuntimeMode: undefined }
  : DEFAULT_SERVER_SETTINGS;
/**
 * The retired `providers.<kind>` map, read without its old schemas. Before
 * `providerInstances` existed each built-in driver had one blob there; it
 * now only feeds `migrateLegacyProviderSettings`.
 */
const LegacyProviderSettingsJson = fromLenientJson(
  Schema.Struct({
    providers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    // Retired for `sourceControlHosts`; read only by `migrateLegacySourceControlSettings`.
    bitbucket: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
    github: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  }),
);
const decodeLegacyProviderSettingsJsonExit = Schema.decodeUnknownExit(LegacyProviderSettingsJson);

/** The secret store names the retired `bitbucket` and `github` keys kept their tokens under. */
const LEGACY_BITBUCKET_SECRET_NAMES: Readonly<Record<string, string>> = {
  accessToken: "bitbucket-access-token",
  apiToken: "bitbucket-api-token",
};
function readMcpServerSnippet(entry: unknown): unknown {
  if (!Predicate.isObject(entry) || "transport" in entry) return entry;
  const variables = (values: unknown) =>
    Predicate.isObject(values)
      ? Object.entries(values).map(([name, value]) => ({ name, value }))
      : values;
  // Most programs write `disabled`; an explicit `enabled` wins.
  const enabled =
    "enabled" in entry
      ? { enabled: entry.enabled }
      : entry.disabled === true
        ? { enabled: false }
        : {};
  if (typeof entry.command === "string") {
    const { args, env } = entry;
    const transport = { type: "stdio", command: entry.command, args, env: variables(env) };
    return { ...enabled, transport: withoutUndefined(transport) };
  }
  // Google's docs and some editors write `serverUrl`, Gemini's docs write `httpUrl`.
  const url = [entry.url, entry.serverUrl, entry.httpUrl].find(Predicate.isString);
  if (typeof url === "string") {
    const { oauth } = entry;
    const transport = {
      type: "http",
      url,
      headers: variables(entry.headers),
      oauth:
        Predicate.isObject(oauth) && typeof oauth.clientSecret === "string"
          ? { ...oauth, clientSecret: { value: oauth.clientSecret } }
          : oauth,
    };
    return { ...enabled, transport: withoutUndefined(transport) };
  }
  return entry;
}

const withoutUndefined = (value: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined));

// Raw entries travel only from a disk read to its corresponding disk write.
interface DroppedMcpEntry {
  readonly projectId: string | undefined;
  readonly name: string | null; // null means the map itself was malformed.
  readonly reason: string;
  readonly raw: unknown;
}

const mcpIssue = ({ projectId, name, reason }: DroppedMcpEntry) => ({
  name: name ?? "mcpServers",
  reason,
  ...(projectId !== undefined && { projectId }),
});

function withMcpIssues(
  settings: ServerSettings,
  dropped: readonly DroppedMcpEntry[],
): ServerSettings {
  const { mcpServerIssues: _previous, ...effective } = settings;
  return dropped.length ? { ...effective, mcpServerIssues: dropped.map(mcpIssue) } : effective;
}

function restoreMcpEntries(
  file: typeof ServerSettings.Encoded,
  dropped: readonly DroppedMcpEntry[],
): unknown {
  if (!dropped.length) return file;
  let servers: unknown = file.mcpServers;
  const projects = new Map<string, Record<string, unknown>>(
    Object.entries(file.projectSettingsOverrides ?? {}),
  );
  for (const [id, entries] of Map.groupBy(dropped, (entry) => entry.projectId)) {
    const project = id === undefined ? undefined : projects.get(id);
    const valid = id === undefined ? servers : project?.mcpServers;
    const restored =
      entries[0]?.name === null
        ? entries[0].raw
        : {
            ...Object.fromEntries(
              entries.flatMap((entry) => (entry.name === null ? [] : [[entry.name, entry.raw]])),
            ),
            ...(Predicate.isObject(valid) && valid),
          };
    if (id === undefined) servers = restored;
    else projects.set(id, { ...project, mcpServers: restored });
  }
  return {
    ...file,
    ...(servers !== undefined && { mcpServers: servers }),
    ...(projects.size && { projectSettingsOverrides: Object.fromEntries(projects) }),
  };
}

function stillDropped(entry: DroppedMcpEntry, patch: ServerSettingsPatch): boolean {
  if (
    entry.projectId !== undefined &&
    patch.projectMcpServerEdit &&
    entry.name !== patch.projectMcpServerEdit.name &&
    entry.name !== patch.projectMcpServerEdit.from
  )
    return true;
  if (
    entry.projectId !== undefined &&
    patch.projectSettingsOverrideKeys &&
    !patch.projectSettingsOverrideKeys.includes("mcpServers")
  )
    return true;
  const project =
    entry.projectId === undefined
      ? undefined
      : patch.projectSettingsOverrides?.[entry.projectId as ProjectId];
  if (project === null) return false;
  const changes = entry.projectId === undefined ? patch.mcpServers : project?.mcpServers;
  return changes === undefined || (entry.name !== null && !Object.hasOwn(changes, entry.name));
}
/** Names the fields to look at, on one line; the wrong values themselves are never repeated. */
const mcpEntryProblem = (cause: Parameters<typeof schemaErrorFields>[0]) => {
  const fields = schemaErrorFields(cause);
  return `Some of its fields are missing or wrong${fields && ` (${fields})`}.`;
};
const validServerName = Schema.is(McpServerName);
const decodeServer = Schema.decodeUnknownExit(McpServerConfig);
const decodeProjectServer = Schema.decodeUnknownExit(McpServerProjectOverride);
function readMcpServerSnippets(file: unknown, dropped: DroppedMcpEntry[]): unknown {
  if (!Predicate.isObject(file)) return file;
  const servers = (value: unknown, projectId?: string) => {
    if (value === undefined) return undefined;
    if (!Predicate.isObject(value) || Array.isArray(value)) {
      dropped.push({ name: null, reason: "This is not a list of servers.", raw: value, projectId });
      return {};
    }
    return Object.fromEntries(
      Object.entries(value).flatMap(([name, raw]) => {
        if (!validServerName(name)) {
          dropped.push({
            name,
            reason: "This name is not allowed, or SSHCode uses it itself.",
            raw,
            projectId,
          });
          return [];
        }
        const entry = readMcpServerSnippet(raw);
        if (
          projectId !== undefined &&
          Predicate.isObject(entry) &&
          !("transport" in entry) &&
          (typeof entry.enabled !== "boolean" ||
            Object.keys(entry).some((key) => key !== "enabled"))
        ) {
          dropped.push({
            name,
            reason: "It has no command or web address.",
            raw,
            projectId,
          });
          return [];
        }
        const decoded = (projectId === undefined ? decodeServer : decodeProjectServer)(entry);
        if (decoded._tag === "Failure") {
          dropped.push({ name, reason: mcpEntryProblem(decoded.cause), raw, projectId });
          return [];
        }
        return [[name, decoded.value] as const];
      }),
    );
  };
  const projects = file.projectSettingsOverrides;
  return withoutUndefined({
    ...file,
    mcpServerIssues: undefined,
    mcpServers: servers(file.mcpServers),
    projectSettingsOverrides: Predicate.isObject(projects)
      ? Object.fromEntries(
          Object.entries(projects).map(([id, overrides]) => [
            id,
            Predicate.isObject(overrides) && overrides.mcpServers !== undefined
              ? { ...overrides, mcpServers: servers(overrides.mcpServers, id) }
              : overrides,
          ]),
        )
      : projects,
  });
}

const legacyGitHubTokenSecretName = (host: string) =>
  `github-token-${Buffer.from(host.trim().toLowerCase(), "utf8").toString("base64url")}`;

/**
 * Folds the retired `bitbucket` and `github` keys into `sourceControlHosts`, unless the new key
 * already holds that host. Returns the secret store entries to copy to their new names.
 */
function migrateLegacySourceControlSettings(
  settings: ServerSettings,
  legacy: {
    readonly bitbucket?: Readonly<Record<string, unknown>> | undefined;
    readonly github?: Readonly<Record<string, unknown>> | undefined;
  },
): {
  readonly settings: ServerSettings;
  readonly secretMoves: ReadonlyArray<{ readonly from: string; readonly to: string }>;
} {
  const sourceControlHosts = { ...settings.sourceControlHosts };
  const secretMoves: Array<{ readonly from: string; readonly to: string }> = [];
  if (legacy.bitbucket !== undefined && sourceControlHosts.bitbucket === undefined) {
    sourceControlHosts.bitbucket = legacy.bitbucket;
    for (const [field, from] of Object.entries(LEGACY_BITBUCKET_SECRET_NAMES)) {
      if (legacy.bitbucket[field] !== SECRET_REDACTED) continue;
      secretMoves.push({
        from,
        to: sourceControlHostSecretName({ kind: "bitbucket", field, serverHost: null }),
      });
    }
  }
  if (legacy.github !== undefined && sourceControlHosts.github === undefined) {
    sourceControlHosts.github = legacy.github;
    for (const [serverHost, value] of readSecretFieldValues(legacy.github.tokens)) {
      if (serverHost === null || value !== SECRET_REDACTED) continue;
      secretMoves.push({
        from: legacyGitHubTokenSecretName(serverHost),
        to: sourceControlHostSecretName({ kind: "github", field: "tokens", serverHost }),
      });
    }
  }
  return { settings: { ...settings, sourceControlHosts }, secretMoves };
}

// Drivers that start disabled, so a session in the history means the user
// turned them on before the instance kept an explicit flag.
const HISTORY_RESTORED_DRIVERS: ReadonlySet<ProviderDriverKind> = new Set(
  ["cursor", "grok", "opencode"].map((driver) => ProviderDriverKind.make(driver)),
);

/**
 * Move each customized legacy `providers.<kind>` blob into the driver's
 * default `providerInstances` slot. An explicit instance already in that slot
 * wins. Blobs that match a fresh install (empty, or only an `enabled` flag
 * equal to the driver default) carry nothing and are dropped.
 *
 * A cursor/grok/opencode slot without an `enabled` flag is enabled when
 * provider history shows the driver was used, which is how those drivers
 * were opted into before they had an explicit flag. Callers run this only
 * while the settings file still has the retired map, so it happens once.
 */
function migrateLegacyProviderSettings(
  settings: ServerSettings,
  legacyProviders: Readonly<Record<string, unknown>>,
  providerHistory: ReadonlyArray<{
    readonly providerName: string;
    readonly providerInstanceId: string | null;
  }>,
): ServerSettings {
  // History rows are raw SQL text; compare them as strings.
  const usedProviders = new Set<string>(providerHistory.map(({ providerName }) => providerName));
  const usedProviderInstances = new Set<string>(
    providerHistory.map(
      ({ providerName, providerInstanceId }) => providerInstanceId ?? providerName,
    ),
  );

  const providerInstances: Record<ProviderInstanceId, ProviderInstanceConfig> = {};
  for (const [instanceId, instance] of Object.entries(settings.providerInstances) as Array<
    [ProviderInstanceId, ProviderInstanceConfig]
  >) {
    providerInstances[instanceId] =
      instance.enabled === undefined &&
      HISTORY_RESTORED_DRIVERS.has(instance.driver) &&
      usedProviderInstances.has(instanceId)
        ? { ...instance, enabled: true }
        : instance;
  }

  // History restores a never-configured cursor/grok/opencode slot too.
  const legacyEntries = new Map(Object.entries(legacyProviders));
  for (const driver of HISTORY_RESTORED_DRIVERS) {
    if (!legacyEntries.has(driver)) legacyEntries.set(driver, {});
  }
  for (const [kind, blob] of legacyEntries) {
    if (!isProviderDriverKind(kind) || blob === null || typeof blob !== "object") continue;
    if (Array.isArray(blob)) continue;
    const driver = kind;
    const instanceId = defaultInstanceIdForDriver(driver);
    if (Object.hasOwn(providerInstances, instanceId)) continue;

    const { enabled: rawEnabled, ...config } = blob as Record<string, unknown>;
    const explicitEnabled = typeof rawEnabled === "boolean" ? rawEnabled : undefined;
    const enabled =
      explicitEnabled ??
      (HISTORY_RESTORED_DRIVERS.has(driver) && usedProviders.has(driver) ? true : undefined);
    const driverDefault = resolveProviderInstanceEnabled({ driver, config: {} });
    if (Object.keys(config).length === 0 && (enabled === undefined || enabled === driverDefault)) {
      continue;
    }
    providerInstances[instanceId] = {
      driver,
      ...(enabled === undefined ? {} : { enabled }),
      config,
    } satisfies ProviderInstanceConfig;
  }

  return {
    ...settings,
    providerInstances,
  };
}

const ACP_REGISTRY_DRIVER = ProviderDriverKind.make("acpRegistry");

/** ACP Registry instances reject every application text-generation operation. */
function selectionSupportsTextGeneration(
  settings: ServerSettings,
  selection: ModelSelection,
): boolean {
  return settings.providerInstances[selection.instanceId]?.driver !== ACP_REGISTRY_DRIVER;
}

function resolveTextGenerationProvider(settings: ServerSettings): ServerSettings {
  return isModelSelectionProviderEnabled(settings, settings.textGenerationModelSelection) &&
    selectionSupportsTextGeneration(settings, settings.textGenerationModelSelection)
    ? settings
    : fallbackTextGenerationProvider(settings);
}

function fallbackTextGenerationProvider(settings: ServerSettings): ServerSettings {
  // A slot without an explicit instance uses its driver's default enabled state.
  const fallback = fallbackTextGenerationModelSelection(
    settings.providerInstances,
    (instanceId, driver) =>
      resolveProviderInstanceEnabled(
        settings.providerInstances[instanceId] ?? { driver, config: {} },
      ),
    { defaultModelSelection: settings.defaultModelSelection },
  );
  return fallback === null ? settings : { ...settings, textGenerationModelSelection: fallback };
}

// Values under these keys are compared as a whole — never stripped field-by-field.
const ATOMIC_SETTINGS_KEYS: ReadonlySet<string> = new Set([
  "backgroundActivity",
  "automaticGitFetchInterval",
  "providerHealthRefreshInterval",
  "sourceControlWriterModelSelection",
  "reviewGuideModelSelection",
  "textGenerationModelSelection",
  "pullRequestMergeMethod",
]);

function stripDefaultServerSettings(current: unknown, defaults: unknown): unknown | undefined {
  if (Array.isArray(current) || Array.isArray(defaults)) {
    return Equal.equals(current, defaults) ? undefined : current;
  }

  if (
    current !== null &&
    defaults !== null &&
    typeof current === "object" &&
    typeof defaults === "object"
  ) {
    const currentRecord = current as Record<string, unknown>;
    const defaultsRecord = defaults as Record<string, unknown>;
    const next: Record<string, unknown> = {};

    for (const key of Object.keys(currentRecord)) {
      if (ATOMIC_SETTINGS_KEYS.has(key)) {
        if (!Equal.equals(currentRecord[key], defaultsRecord[key])) {
          next[key] = currentRecord[key];
        }
      } else {
        const stripped = stripDefaultServerSettings(currentRecord[key], defaultsRecord[key]);
        if (stripped !== undefined) {
          next[key] = stripped;
        }
      }
    }

    return Object.keys(next).length > 0 ? next : undefined;
  }

  return Object.is(current, defaults) ? undefined : current;
}

const decodeProjectScriptsJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(ProjectScript)),
);
const decodeModelSelectionJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.NullOr(ModelSelection)),
);

interface LegacyProjectSettingsRow {
  readonly projectId: string;
  readonly defaultModelSelection: string | null;
  readonly defaultThreadEnvMode: string | null;
  readonly autoPull: number;
  readonly scripts: string;
}

/**
 * One-time fold of the legacy per-project fields into `projectSettingsOverrides`:
 * the three `project*Overrides` maps and the settings columns on the project
 * aggregate. Keys already present in the generic record win. Marked with
 * `projectSettingsFolded` so a later reset in the UI survives restarts.
 */
function foldLegacyProjectSettings(
  settings: ServerSettings,
  rows: ReadonlyArray<LegacyProjectSettingsRow>,
): ServerSettings {
  if (settings.projectSettingsFolded) return settings;
  // Nothing to fold yet (fresh install): leave the marker off so the file
  // stays sparse, and check again on the next load.
  if (
    rows.length === 0 &&
    Object.keys(settings.projectAgentBrowserAccessOverrides).length === 0 &&
    Object.keys(settings.projectAutoPullOverrides).length === 0 &&
    Object.keys(settings.projectScriptOverrides).length === 0
  ) {
    return settings;
  }
  const entries: Record<string, ProjectSettingsOverrides> = {
    ...settings.projectSettingsOverrides,
  };
  const set = <K extends keyof ProjectSettingsOverrides>(
    projectId: string,
    key: K,
    value: ProjectSettingsOverrides[K] | undefined,
  ) => {
    if (value === undefined) return;
    const entry = entries[projectId] ?? {};
    if (Object.hasOwn(entry, key)) return;
    entries[projectId] = { ...entry, [key]: value };
  };
  for (const [projectId, value] of Object.entries(settings.projectAgentBrowserAccessOverrides)) {
    set(projectId, "enableAgentBrowserAccess", value);
  }
  for (const [projectId, value] of Object.entries(settings.projectAutoPullOverrides)) {
    set(projectId, "defaultAutoPull", value);
  }
  // A stored null meant "reset to machine defaults", which is now plain
  // inheritance; the project's own aggregate scripts must not resurface.
  const resetScripts = new Set<string>();
  for (const [projectId, value] of Object.entries(settings.projectScriptOverrides)) {
    if (value === null) resetScripts.add(projectId);
    else set(projectId, "defaultProjectScripts", value);
  }
  for (const row of rows) {
    const model = decodeModelSelectionJson(row.defaultModelSelection ?? "null");
    if (Option.isSome(model) && model.value !== null) {
      set(row.projectId, "defaultModelSelection", model.value);
    }
    if (row.defaultThreadEnvMode === "local" || row.defaultThreadEnvMode === "worktree") {
      set(row.projectId, "defaultThreadEnvMode", row.defaultThreadEnvMode);
    }
    if (row.autoPull === 1) set(row.projectId, "defaultAutoPull", true);
    const scripts = decodeProjectScriptsJson(row.scripts);
    if (Option.isSome(scripts) && scripts.value.length > 0 && !resetScripts.has(row.projectId)) {
      set(row.projectId, "defaultProjectScripts", scripts.value);
    }
  }
  const projectSettingsOverrides = Object.fromEntries(
    Object.entries(entries).filter(([, entry]) => Object.keys(entry).length > 0),
  );
  return {
    ...settings,
    projectSettingsOverrides,
    projectSettingsFolded: true,
    ...deriveLegacyProjectOverrides({ projectSettingsOverrides }),
  };
}

const make = Effect.gen(function* () {
  const { settingsPath, stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  // Only a cloud machine runs on the provider instances copied from the Mac. Elsewhere
  // a stray overlay file must never replace the user's own instances.
  const hostEnv = yield* HostProcess.Environment;
  const isCloudMachine = Boolean(hostEnv.T3CODE_CLOUD_MACHINE_ID);
  const statFileStamp = (filePath: string): Effect.Effect<string | null> =>
    fs.stat(filePath).pipe(
      Effect.map(
        ({ dev, ino, size, mtime }) =>
          `E:${[dev, Option.getOrNull(ino), size, Option.getOrNull(mtime)?.getTime()].join(":")}`,
      ),
      Effect.catch((error) =>
        error instanceof PlatformError.PlatformError && error.reason._tag === "NotFound"
          ? Effect.succeed("M")
          : Effect.succeed(null),
      ),
    );
  const readCloudInstances = fs
    .readFileString(pathService.join(stateDir, "cloud-provider-instances.json"))
    .pipe(
      Effect.flatMap((text) => (isCloudMachine ? Effect.succeed(text) : Effect.fail(null))),
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.fromJsonString(Schema.Record(ProviderInstanceId, ProviderInstanceConfig)),
        ),
      ),
      Effect.orElseSucceed(() => null),
    );
  const cloudInstances = yield* Ref.make(yield* readCloudInstances);
  const overlaySettings = (settings: ServerSettings) =>
    Ref.get(cloudInstances).pipe(
      Effect.map((instances) =>
        instances === null ? settings : { ...settings, providerInstances: instances },
      ),
    );
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  const sql = yield* SqlClient.SqlClient;
  const writeSemaphore = yield* Semaphore.make(1);
  const cacheKey = "settings" as const;
  const changesPubSub = yield* PubSub.unbounded<ServerSettings>();
  const startedRef = yield* Ref.make(false);
  const startedDeferred = yield* Deferred.make<void, ServerSettingsError>();
  const watcherScope = yield* Scope.make("sequential");
  yield* Effect.addFinalizer(() => Scope.close(watcherScope, Exit.void));

  const emitChange = (settings: ServerSettings) =>
    PubSub.publish(changesPubSub, settings).pipe(Effect.asVoid);

  const settingsFileExists = (filePath: string) =>
    fs.exists(filePath).pipe(
      Effect.mapError(
        (cause) =>
          new ServerSettingsError({
            settingsPath: filePath,
            operation: "check-exists",
            cause,
          }),
      ),
    );
  const readConfigExists = settingsFileExists(settingsPath);

  const readRawConfig = fs.readFileString(settingsPath).pipe(
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath,
          operation: "read-file",
          cause,
        }),
    ),
  );

  const writeSettingsAtomically = Effect.fnUntraced(
    function* (
      settings: ServerSettings,
      storedHeavySlots: number | undefined,
      dropped: readonly DroppedMcpEntry[],
      unreadable: readonly UnreadableSetting[] = [],
    ) {
      const { mcpServerIssues: _issues, ...effective } = settings;
      const file = yield* encodeSparseServerSettings(
        stripDefaultServerSettings(effective, {
          ...sparseServerSettingsDefaults,
          heavySlots: storedHeavySlots === undefined ? settings.heavySlots : undefined,
        }) ?? {},
      );

      const sparseSettingsJson = yield* encodeSettingsFile(
        restoreUnreadable(restoreMcpEntries(file, dropped), unreadable),
      );
      return yield* writeFileStringAtomically({
        filePath: settingsPath,
        contents: `${sparseSettingsJson}\n`,
        // Another editor can replace the destination as soon as the rename lands.
        beforeRename: statFileStamp,
        flush: true,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, pathService),
      );
    },
    Effect.mapError(
      (cause) =>
        new ServerSettingsError({
          settingsPath,
          operation: "write-file",
          cause,
        }),
    ),
  );

  /**
   * The settings file, itself safe against a power cut, only says that a key is stored, so the
   * key has to be on the disk first. Windows cannot flush the folder this needs.
   */
  const storeSecret = (name: string, value: Uint8Array) =>
    secretStore.set(name, value, pathService.sep === "\\" ? undefined : { durable: true });

  /**
   * Migrate plaintext schema-declared credentials on load. Failed moves stay usable from
   * the file and are retried next time; client redaction does not depend on migration.
   */
  const moveInlineSettingsSecrets = (settings: ServerSettings) =>
    Effect.gen(function* () {
      const pending: SettingsSecret[] = [];
      mapSettingsSecrets(settings, (secret) => {
        if (secret.kind === "field" && !secret.redacted && secret.value.length > 0) {
          pending.push(secret);
        }
        return secret;
      });
      const moved = new Set<string>();
      let allMoved = true;
      for (const secret of pending) {
        const stored = yield* storeSecret(secret.secretName, textEncoder.encode(secret.value)).pipe(
          Effect.as(true),
          Effect.catch(() =>
            Effect.logWarning("failed to move a settings secret into the secret store").pipe(
              Effect.as(false),
            ),
          ),
        );
        if (stored) moved.add(secret.secretName);
        else allMoved = false;
      }
      return {
        settings:
          moved.size === 0
            ? settings
            : mapSettingsSecrets(settings, (secret) =>
                moved.has(secret.secretName) ? { value: "", redacted: true } : secret,
              ),
        allMoved,
      };
    });

  const clientSettingsPath = pathService.join(stateDir, "client-settings.json");
  let legacyWorkflowsBeta: { readonly workflowsBeta?: boolean | undefined } | undefined;
  const readLegacyWorkflowsBeta = Effect.gen(function* () {
    if (legacyWorkflowsBeta !== undefined) return legacyWorkflowsBeta;
    const legacy = yield* fs.readFileString(clientSettingsPath).pipe(
      Effect.flatMap(decodeLegacyWorkflowsBeta),
      Effect.catchIf(
        (e) => e._tag === "PlatformError" && e.reason._tag === "NotFound",
        () => Effect.succeed({ workflowsBeta: undefined }),
      ),
      // The window's own file, which a power cut can leave blank. It must not stop the server;
      // the setting stays unset, so the next start asks again.
      Effect.catch((cause) =>
        Effect.logWarning("Could not read the window's settings for the workflows opt-in", {
          path: clientSettingsPath,
          cause,
        }).pipe(Effect.as({ workflowsBeta: undefined })),
      ),
    );
    legacyWorkflowsBeta = legacy;
    return legacy;
  });

  const hasExistingChats = sql<{ readonly present: number }>`
    SELECT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_threads
      UNION ALL
      SELECT 1 FROM projection_threads
    ) AS present
  `.pipe(
    Effect.map(([row]) => row?.present === 1),
    Effect.mapError(
      (cause) => new ServerSettingsError({ settingsPath, operation: "check-exists", cause }),
    ),
  );

  const loadSettingsFromDisk = Effect.fnUntraced(function* (dropped: DroppedMcpEntry[] = []) {
    let settings = machineSettingsDefaults;
    let storedHeavySlots: number | undefined;
    let legacyProviders: Readonly<Record<string, unknown>> | undefined;
    let legacySourceControl: Parameters<typeof migrateLegacySourceControlSettings>[1] = {};
    let parseFailure = Option.none<unknown>();
    let unreadable: UnreadableSetting[] = [];
    let blank = false;
    let hasDefaultRuntimeMode = false;
    const hasSettingsFile = yield* readConfigExists;

    if (hasSettingsFile) {
      const raw = yield* readRawConfig;
      const decoded = decodeServerSettingsJsonExit(raw, dropped);
      for (const entry of dropped)
        yield* Effect.logWarning("Dropped invalid MCP server from settings.json", mcpIssue(entry));
      const legacySettings = decodeLegacyProviderSettingsJsonExit(raw);
      if (legacySettings._tag === "Success") {
        legacyProviders = legacySettings.value.providers;
        legacySourceControl = {
          bitbucket: legacySettings.value.bitbucket,
          github: legacySettings.value.github,
        };
      }
      const failure =
        legacySettings._tag === "Failure"
          ? legacySettings
          : "failure" in decoded
            ? decoded.failure
            : decoded;
      if (failure._tag === "Failure") {
        const issues = formatSchemaError(failure.cause);
        parseFailure = Option.some(new Error(issues));
        yield* Effect.logWarning("failed to parse settings.json, using defaults for that part", {
          issues,
          path: settingsPath,
        });
      }
      if (decoded._tag === "Failure") {
        // The file may hold an opt-out we can no longer read; never resume threads on a guess.
        settings = { ...machineSettingsDefaults, continueThreadsAfterServerUpdate: false };
        blank = isBlankSettingsFile(raw);
      } else {
        storedHeavySlots = decoded.value.heavySlots;
        hasDefaultRuntimeMode = decoded.value.defaultRuntimeMode !== undefined;
        settings = {
          ...decoded.value,
          heavySlots: storedHeavySlots ?? defaultHeavySlots,
          defaultRuntimeMode: decoded.value.defaultRuntimeMode ?? DEFAULT_RUNTIME_MODE,
        };
        const unknown = decoded.unknown;
        const file = decodeSettingsJson(raw);
        if (
          Option.isSome(parseFailure) &&
          file._tag === "Success" &&
          isSettingsObject(file.value)
        ) {
          unreadable = "unreadable" in decoded ? [...decoded.unreadable] : [];
          // What only a load of the whole file may settle stays as it is until then.
          const later = ["providers", "bitbucket", "github"].filter((key) =>
            Object.hasOwn(file.value as object, key),
          );
          if (!hasDefaultRuntimeMode) later.push("defaultRuntimeMode");
          settings = applyFailClosedUnreadableSettings(settings, unreadable, later);
          for (const key of later)
            if (!unreadable.some((item) => item.key === key && item.entry === undefined))
              unreadable.push({ key, raw: file.value[key] });
        }
        if (unknown.length > 0) unreadable = [...unreadable, ...unknown];
      }
    }

    // Recognize upgrades before startup creates a bootstrap chat or rewrites settings.
    // Saving both outcomes makes subsequent loads independent of the install signals.
    const initializeDefaultRuntimeMode =
      REMEMBER_CHAT_RUNTIME_MODE && !hasDefaultRuntimeMode && Option.isNone(parseFailure);
    if (
      initializeDefaultRuntimeMode &&
      (hasSettingsFile ||
        (yield* settingsFileExists(clientSettingsPath)) ||
        (yield* hasExistingChats))
    ) {
      settings = { ...settings, defaultRuntimeMode: "full-access" };
    }

    const beforeWorkflowsMigration = settings;
    if (Option.isNone(parseFailure) && settings.workflowsBeta === null) {
      const legacy = yield* readLegacyWorkflowsBeta;
      if (legacy?.workflowsBeta !== undefined)
        settings = { ...settings, workflowsBeta: legacy.workflowsBeta };
    }

    // A file that failed to decode must stay on disk for the user to repair.
    const settingsFileTrusted = Option.isNone(parseFailure);
    const readProviderHistory = sql<{
      readonly providerName: string;
      readonly providerInstanceId: string | null;
    }>`
      SELECT DISTINCT
        provider_name AS "providerName",
        provider_instance_id AS "providerInstanceId"
      FROM projection_thread_sessions
      WHERE provider_name IN ('cursor', 'grok', 'opencode')
      UNION
      SELECT DISTINCT
        provider_name AS "providerName",
        provider_instance_id AS "providerInstanceId"
      FROM provider_session_runtime
      WHERE provider_name IN ('cursor', 'grok', 'opencode')
    `.pipe(
      Effect.mapError(
        (cause) =>
          new ServerSettingsError({
            settingsPath,
            operation: "read-provider-history",
            cause,
          }),
      ),
    );

    const legacyProjectRows =
      settings.projectSettingsFolded || !settingsFileTrusted
        ? []
        : yield* sql<LegacyProjectSettingsRow>`
          SELECT
            project_id AS "projectId",
            default_model_selection_json AS "defaultModelSelection",
            default_thread_env_mode AS "defaultThreadEnvMode",
            auto_pull AS "autoPull",
            scripts_json AS "scripts"
          FROM projection_projects
          WHERE deleted_at IS NULL
        `.pipe(
            Effect.mapError(
              (cause) =>
                new ServerSettingsError({
                  settingsPath,
                  operation: "read-project-settings",
                  cause,
                }),
            ),
          );

    const loaded = foldProviderInstanceEnabledFlags(
      legacyProviders === undefined
        ? settings
        : migrateLegacyProviderSettings(settings, legacyProviders, yield* readProviderHistory),
    );
    const familyRankings = settingsFileTrusted
      ? migrateModelRankings(loaded.modelRankings, loaded.providerInstances)
      : loaded.modelRankings;
    const familySettings =
      familyRankings === loaded.modelRankings
        ? loaded
        : { ...loaded, modelRankings: familyRankings };
    const folded = settingsFileTrusted
      ? foldLegacyProjectSettings(familySettings, legacyProjectRows)
      : loaded;
    // Copied, not moved: the old entry is removed only after the new file is written. A token
    // that cannot be read or copied leaves the retired keys in place, so the migration runs again
    // on the next load instead of dropping it.
    const legacySecretsCopied = yield* Effect.forEach(
      settingsFileTrusted
        ? migrateLegacySourceControlSettings(folded, legacySourceControl).secretMoves
        : [],
      (move) =>
        secretStore.get(move.from).pipe(
          Effect.flatMap((secret) =>
            Option.isNone(secret) ? Effect.void : storeSecret(move.to, secret.value),
          ),
          Effect.as(true),
          Effect.catch(() =>
            Effect.logWarning("failed to copy a source control secret to its new name", {
              secretName: move.to,
            }).pipe(Effect.as(false)),
          ),
        ),
    ).pipe(Effect.map((copied) => copied.every(Boolean)));
    const hasLegacySourceControl =
      settingsFileTrusted &&
      legacySecretsCopied &&
      (legacySourceControl.bitbucket !== undefined || legacySourceControl.github !== undefined);
    const sourceControlMigration = hasLegacySourceControl
      ? migrateLegacySourceControlSettings(folded, legacySourceControl)
      : { settings: folded, secretMoves: [] };
    // Only rewrite a file that decoded cleanly; an untrusted one stays for the user to repair.
    const inlineMigration = settingsFileTrusted
      ? yield* moveInlineSettingsSecrets(sourceControlMigration.settings)
      : { settings: folded, allMoved: false };
    const migrated = inlineMigration.settings;
    // A file still carrying the retired `providers`, `bitbucket`, or `github` keys is rewritten
    // once so the migrated values persist and the old keys disappear.
    if (
      (initializeDefaultRuntimeMode && legacySecretsCopied && inlineMigration.allMoved) ||
      (settings !== beforeWorkflowsMigration && legacySecretsCopied) ||
      migrated !== loaded ||
      (settingsFileTrusted && legacyProviders !== undefined) ||
      hasLegacySourceControl
    ) {
      const written = yield* writeSettingsAtomically(
        migrated,
        storedHeavySlots,
        dropped,
        unreadable.filter((item) => item.unknown === true),
      ).pipe(
        Effect.as(true),
        // The settings are read: a full disk must not keep the server from starting with them.
        // The file stays as it was, so the next load or save migrates it again. Only the first
        // mode for new chats has to be saved: a later load cannot tell a new install from an old.
        Effect.catch((error) =>
          initializeDefaultRuntimeMode
            ? Effect.fail(error)
            : Effect.logWarning("Could not save migrated settings", { cause: error }).pipe(
                Effect.as(false),
              ),
        ),
      );
      if (written) {
        for (const move of sourceControlMigration.secretMoves) {
          yield* secretStore.remove(move.from).pipe(Effect.ignore);
        }
      }
    }
    return {
      settings: withMcpIssues(migrated, dropped),
      storedHeavySlots,
      parseFailure,
      unreadable,
      blank,
      fromFile: hasSettingsFile,
    };
  });

  // A failed read is not kept: the next read retries instead of replaying the failure.
  const settingsCache = yield* Cache.makeWith((_key: typeof cacheKey) => loadSettingsFromDisk(), {
    capacity: 1,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
  });

  const getSettingsFromCache = Cache.get(settingsCache, cacheKey).pipe(
    Effect.map((loaded) => loaded.settings),
  );

  let materializedCache:
    | {
        readonly settings: ServerSettings;
        readonly secretsDirStamp: string;
        readonly storeVersion: number | undefined;
        readonly materialized: ServerSettings;
      }
    | undefined;

  const materializeSettingsSecrets = (
    settings: ServerSettings,
  ): Effect.Effect<ServerSettings, ServerSettingsError> =>
    Effect.gen(function* () {
      const secretsDir = secretStore.directory;
      const storeVersion = secretStore.version?.();
      if (secretsDir !== undefined && materializedCache?.settings === settings) {
        const dirStamp = yield* statFileStamp(secretsDir);
        if (
          dirStamp !== null &&
          dirStamp === materializedCache.secretsDirStamp &&
          storeVersion === materializedCache.storeVersion
        ) {
          return materializedCache.materialized;
        }
      }
      const preDirStamp = secretsDir === undefined ? null : yield* statFileStamp(secretsDir);
      const storedSecrets = new Map<string, string>();
      const pending = new Map<string, SettingsSecret>();
      mapSettingsSecrets(settings, (secret) => {
        if (secret.sensitive && secret.redacted && secret.linked !== true) {
          pending.set(secret.secretName, secret);
        }
        return secret;
      });
      const entries = yield* Effect.forEach(
        [...pending.values()],
        (secret) =>
          secretStore.get(secret.secretName).pipe(
            Effect.map(
              (value) =>
                [
                  secret.secretName,
                  Option.isSome(value) ? textDecoder.decode(value.value) : "",
                ] as const,
            ),
            Effect.mapError(
              (cause) =>
                new ServerSettingsError({
                  settingsPath,
                  operation: "read-secret",
                  providerInstanceId: secret.providerInstanceId,
                  environmentVariable: secret.environmentVariable,
                  cause,
                }),
            ),
          ),
        { concurrency: 8 },
      );
      for (const [name, value] of entries) {
        storedSecrets.set(name, value);
      }
      const materialized = resolveSharedKeyLinks(
        mapSettingsSecrets(settings, (secret) => ({
          value:
            secret.sensitive && secret.redacted
              ? (storedSecrets.get(secret.secretName) ?? "")
              : secret.value,
          redacted: secret.sensitive && secret.kind === "environment" && secret.redacted,
        })),
      );
      if (
        secretsDir !== undefined &&
        preDirStamp !== null &&
        storeVersion === secretStore.version?.()
      ) {
        materializedCache = {
          settings,
          secretsDirStamp: preDirStamp,
          storeVersion,
          materialized,
        };
      }
      return materialized;
    });

  const materializeChanges = (changes: Stream.Stream<ServerSettings>) =>
    changes.pipe(
      Stream.mapEffect((settings) =>
        materializeSettingsSecrets(settings).pipe(
          Effect.catch((error: ServerSettingsError) =>
            Effect.logWarning("failed to materialize settings secrets", {
              operation: error.operation,
              providerInstanceId: error.providerInstanceId,
              environmentVariable: error.environmentVariable,
              cause: error.cause,
            }).pipe(Effect.as(settings)),
          ),
        ),
      ),
      Stream.mapEffect(overlaySettings),
      Stream.map(resolveTextGenerationProvider),
    );

  type SecretChange = {
    readonly secretName: string;
    readonly providerInstanceId?: string;
    readonly environmentVariable?: string;
  } & (
    | { readonly kind: "write"; readonly value: Uint8Array }
    | { readonly kind: "remove"; readonly operation: "remove-secret" | "remove-stale-secret" }
  );

  const persistSettingsSecrets = (current: ServerSettings, next: ServerSettings) =>
    Effect.sync(() => {
      const previous = new Map<string, SettingsSecret>();
      mapSettingsSecrets(current, (secret) => {
        // Duplicate environment names follow the provider's last-value-wins behavior.
        previous.set(secret.secretName, secret);
        return secret;
      });
      const changes: SecretChange[] = [];
      const nextSecretNames = new Set<string>();
      const settings = mapSettingsSecrets(next, (secret) => {
        const metadata = {
          secretName: secret.secretName,
          ...(secret.providerInstanceId !== undefined
            ? { providerInstanceId: secret.providerInstanceId }
            : {}),
          ...(secret.environmentVariable !== undefined
            ? { environmentVariable: secret.environmentVariable }
            : {}),
        };
        if (!secret.sensitive) {
          changes.push({ ...metadata, kind: "remove", operation: "remove-secret" });
          return { value: secret.value, redacted: false };
        }
        // The shared key holds the value; a linked variable keeps none of its own.
        if (secret.linked === true) {
          changes.push({ ...metadata, kind: "remove", operation: "remove-secret" });
          return { value: "", redacted: false };
        }
        const old = previous.get(secret.secretName);
        const inlineValue =
          old?.sensitive && !old.redacted && old.value.length > 0 ? old.value : undefined;
        // A redacted echo keeps the saved credential for its original endpoint only.
        const value = secret.redacted
          ? old?.destination === secret.destination
            ? inlineValue
            : ""
          : secret.value;
        if (value === undefined) {
          nextSecretNames.add(secret.secretName);
          return { value: "", redacted: true };
        }
        if (value.length === 0) {
          changes.push({ ...metadata, kind: "remove", operation: "remove-secret" });
          return { value: "", redacted: false };
        }
        nextSecretNames.add(secret.secretName);
        changes.push({ ...metadata, kind: "write", value: textEncoder.encode(value) });
        return { value: "", redacted: true };
      });
      for (const secret of previous.values()) {
        if (!secret.sensitive || nextSecretNames.has(secret.secretName)) continue;
        if (changes.some((change) => change.secretName === secret.secretName)) continue;
        changes.push({
          kind: "remove",
          secretName: secret.secretName,
          operation: "remove-stale-secret",
          ...(secret.providerInstanceId !== undefined
            ? { providerInstanceId: secret.providerInstanceId }
            : {}),
          ...(secret.environmentVariable !== undefined
            ? { environmentVariable: secret.environmentVariable }
            : {}),
        });
      }
      return { settings, changes };
    });

  const rollbackSettingsSecretWrites = (
    writes: ReadonlyArray<{
      readonly secretName: string;
      readonly previousValue: Option.Option<Uint8Array>;
      readonly providerInstanceId?: string;
      readonly environmentVariable?: string;
    }>,
  ) =>
    Effect.forEach(
      writes.toReversed(),
      (write) =>
        (Option.isSome(write.previousValue)
          ? storeSecret(write.secretName, write.previousValue.value)
          : secretStore.remove(write.secretName)
        ).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("failed to roll back settings secret", {
              providerInstanceId: write.providerInstanceId,
              environmentVariable: write.environmentVariable,
              cause,
            }),
          ),
        ),
      { discard: true },
    );

  const applySettingsSecretChanges = (changes: ReadonlyArray<SecretChange>) => {
    const applied: Array<{
      readonly secretName: string;
      readonly previousValue: Option.Option<Uint8Array>;
      readonly providerInstanceId?: string;
      readonly environmentVariable?: string;
    }> = [];
    const rollback = Effect.suspend(() => rollbackSettingsSecretWrites(applied));
    return Effect.forEach(
      changes,
      (change) =>
        Effect.gen(function* () {
          const previousValue = yield* secretStore.get(change.secretName).pipe(
            Effect.mapError(
              (cause) =>
                new ServerSettingsError({
                  settingsPath,
                  operation: "read-secret",
                  providerInstanceId: change.providerInstanceId,
                  environmentVariable: change.environmentVariable,
                  cause,
                }),
            ),
          );
          // A store operation may mutate before reporting an error (for example chmod after rename).
          applied.push({ ...change, previousValue });
          yield* (
            change.kind === "write"
              ? storeSecret(change.secretName, change.value)
              : secretStore.remove(change.secretName)
          ).pipe(
            Effect.mapError(
              (cause) =>
                new ServerSettingsError({
                  settingsPath,
                  operation: change.kind === "write" ? "write-secret" : change.operation,
                  providerInstanceId: change.providerInstanceId,
                  environmentVariable: change.environmentVariable,
                  cause,
                }),
            ),
          );
        }),
      { discard: true },
    ).pipe(
      Effect.tapError(() => rollback),
      Effect.as(rollback),
    );
  };

  let lastSettingsFileStamp: string | null = null;

  const updateAndPersistSettings = <E>(
    getPatch: (current: ServerSettings) => Effect.Effect<ServerSettingsPatch, E>,
    mutation?: ProviderInstanceMutation,
  ): Effect.Effect<ServerSettings, E | ServerSettingsError> =>
    writeSemaphore.withPermits(1)(
      Effect.gen(function* () {
        // Read past the cache: a file that does not parse refuses the save and
        // leaves the cached last good settings in place.
        const dropped: DroppedMcpEntry[] = [];
        const {
          settings: current,
          storedHeavySlots,
          parseFailure,
          unreadable: notRead,
          blank,
        } = yield* loadSettingsFromDisk(dropped);
        const cached = blank ? yield* Cache.getSuccess(settingsCache, cacheKey) : Option.none();
        // Blank since the start: nothing to keep. Blank only now: an editor may be saving it.
        const unreadable =
          blank && !(Option.isSome(cached) && !cached.value.blank) ? BLANK_FILE_STAND_INS : notRead;
        if (Option.isSome(parseFailure) && !unreadable.some((item) => item.unknown !== true)) {
          return yield* new ServerSettingsError({
            settingsPath,
            operation: "read-file",
            cause: parseFailure.value,
          });
        }
        const patch = yield* getPatch(current);
        const patched = yield* applySettingsPatch(current, patch);
        const updated = mutation ? applyProviderInstanceMutation(patched, mutation) : patched;
        if (
          mutation?.operation === "create" &&
          unreadable.some(
            ({ key, entry }) => key === "providerInstances" && entry === mutation.instanceId,
          )
        ) {
          return yield* new ServerSettingsError({
            settingsPath,
            operation: "create-provider-instance",
            providerInstanceId: mutation.instanceId,
          });
        }
        const slots = patch.heavySlots ?? storedHeavySlots;
        const kept = unreadable.filter((item) =>
          stillUnreadable(item, patch, current, updated, mutation),
        );
        const persisted = yield* persistSettingsSecrets(current, updated);
        const remaining = dropped.filter((entry) => stillDropped(entry, patch));
        const next = withMcpIssues(yield* normalizeServerSettings(persisted.settings), remaining);
        const { materialized, stamp } = yield* Effect.uninterruptibleMask(() =>
          Effect.gen(function* () {
            materializedCache = undefined;
            const rollbackSecretChanges = yield* applySettingsSecretChanges(persisted.changes);
            const materializedExit = yield* Effect.exit(materializeSettingsSecrets(next));
            if (Exit.isFailure(materializedExit)) {
              yield* rollbackSecretChanges;
              return yield* Effect.failCause(materializedExit.cause);
            }
            const writeExit = yield* Effect.exit(
              writeSettingsAtomically(next, slots, remaining, kept),
            );
            if (Exit.isFailure(writeExit)) {
              yield* rollbackSecretChanges;
              return yield* Effect.failCause(writeExit.cause);
            }
            return { materialized: materializedExit.value, stamp: writeExit.value };
          }),
        );
        yield* Cache.set(settingsCache, cacheKey, {
          settings: next,
          storedHeavySlots: slots,
          parseFailure: kept.some((item) => item.unknown !== true) ? parseFailure : Option.none(),
          unreadable: kept,
          blank: false,
          fromFile: true,
        });
        lastSettingsFileStamp = stamp ?? null;
        yield* emitChange(next);
        return resolveTextGenerationProvider(materialized);
      }),
    );

  const withSettingsSnapshot: ServerSettingsService["Service"]["withSettingsSnapshot"] = (use) =>
    writeSemaphore.withPermits(1)(
      getSettingsFromCache.pipe(
        Effect.flatMap(materializeSettingsSecrets),
        Effect.flatMap(overlaySettings),
        Effect.map(resolveTextGenerationProvider),
        Effect.flatMap(use),
      ),
    );

  // The watcher can catch a file mid-write (an editor saving in place). While
  // the server runs, a file that does not parse keeps the last good settings:
  // falling back to defaults and back would restart every live agent process.
  // The next valid write is picked up as usual. Returns the settings it cached
  // only when they changed from the previous cached snapshot.
  const reloadKeepingLastGood = Effect.gen(function* () {
    const previous = yield* Cache.getSuccess(settingsCache, cacheKey);
    const stampBeforeRead = yield* statFileStamp(settingsPath);
    if (
      Option.isSome(previous) &&
      lastSettingsFileStamp !== null &&
      stampBeforeRead !== null &&
      stampBeforeRead === lastSettingsFileStamp
    ) {
      return Option.none<ServerSettings>();
    }
    const loaded = yield* loadSettingsFromDisk();
    const hasUnreadable = (items: readonly UnreadableSetting[]) =>
      items.some((item) => item.unknown !== true);
    if (
      Option.isSome(loaded.parseFailure) &&
      Option.isSome(previous) &&
      previous.value.fromFile &&
      (Option.isNone(previous.value.parseFailure) ||
        (hasUnreadable(previous.value.unreadable) && !hasUnreadable(loaded.unreadable)))
    ) {
      yield* Effect.logWarning("settings.json does not parse; keeping the last good settings", {
        path: settingsPath,
      });
      return Option.none<ServerSettings>();
    }
    lastSettingsFileStamp = stampBeforeRead;
    yield* Cache.set(settingsCache, cacheKey, loaded);
    if (
      Option.isSome(previous) &&
      previous.value.fromFile === loaded.fromFile &&
      Option.isNone(previous.value.parseFailure) &&
      Option.isNone(loaded.parseFailure) &&
      Equal.equals(previous.value.settings, loaded.settings)
    ) {
      return Option.none<ServerSettings>();
    }
    return Option.some(loaded.settings);
  });

  const revalidateAndEmit = writeSemaphore.withPermits(1)(
    reloadKeepingLastGood.pipe(
      Effect.flatMap((cached) => (Option.isSome(cached) ? emitChange(cached.value) : Effect.void)),
    ),
  );

  const startWatcher = Effect.gen(function* () {
    const settingsDir = pathService.dirname(settingsPath);

    yield* fs.makeDirectory(settingsDir, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new ServerSettingsError({
            settingsPath,
            operation: "prepare-directory",
            cause,
          }),
      ),
    );

    const revalidateAndEmitSafely = revalidateAndEmit.pipe(Effect.ignoreCause({ log: true }));

    // Open one directory watch and attach both consumers synchronously in `watcherScope`
    // before `start` returns, so writes immediately after startup cannot miss the watch.
    const rawWatch = yield* openWatchFiles(settingsDir, [pathService.basename(settingsPath)]).pipe(
      Scope.provide(watcherScope),
      Effect.catchCause((cause) =>
        Effect.logWarning("Settings directory watch unavailable", { cause }).pipe(
          Effect.as(Stream.empty as Stream.Stream<string, PlatformError.PlatformError>),
        ),
      ),
    );
    const watchEvents = yield* PubSub.unbounded<string>();
    const directWatch = Stream.fromSubscription(
      yield* PubSub.subscribe(watchEvents).pipe(Scope.provide(watcherScope)),
    );
    const linkWatch = Stream.fromSubscription(
      yield* PubSub.subscribe(watchEvents).pipe(Scope.provide(watcherScope)),
    );
    yield* rawWatch.pipe(
      // Running out of watches must not cancel the independent symlink and startup checks.
      Stream.catchCause((cause) =>
        Stream.fromEffect(
          Effect.logWarning("Settings directory watch unavailable", { cause }),
        ).pipe(Stream.drain),
      ),
      Stream.runForEach((name) => PubSub.publish(watchEvents, name)),
      Effect.ignoreCause({ log: true }),
      Effect.updateContext(Context.omit(Tracer.ParentSpan)<never>),
      Effect.forkIn(watcherScope),
      Effect.asVoid,
    );

    // A target can be atomically replaced before a second directory watch attaches.
    // Capture its identity before start returns; stat follows repointed and dangling links.
    const targetStamp = fs.stat(settingsPath).pipe(
      Effect.map(({ dev, ino, size, mtime }) =>
        [dev, Option.getOrNull(ino), size, Option.getOrNull(mtime)?.getTime()].join(":"),
      ),
      Effect.orElseSucceed(() => "missing"),
    );
    const linkedStamp = fs.readLink(settingsPath).pipe(Effect.andThen(targetStamp), Effect.option);
    const stampAtStart = yield* targetStamp;
    const initialStamp = yield* linkedStamp;
    const linkTargetEvents = Stream.make(initialStamp).pipe(
      Stream.concat(linkWatch.pipe(Stream.mapEffect(() => linkedStamp))),
      Stream.changes,
      Stream.switchMap(
        Option.match({
          onNone: () => Stream.empty,
          onSome: (stamp) =>
            Stream.make(stamp).pipe(
              Stream.concat(Stream.fromEffectSchedule(targetStamp, Schedule.spaced("1 second"))),
              Stream.changes,
              Stream.drop(1),
            ),
        }),
      ),
    );

    // The watch needs a moment before it hears anything: an edit made in that moment shows here.
    const editedMeanwhile = Stream.fromEffect(
      targetStamp.pipe(Effect.delay(Duration.seconds(1))),
    ).pipe(Stream.filter((stamp) => stamp !== stampAtStart));

    // Debounce watch events so the file is fully written before we read it.
    // Editors emit multiple events per save (truncate, write, rename) and
    // `fs.watch` can fire before the content has been flushed to disk.
    const debouncedSettingsEvents = Stream.merge(
      directWatch,
      Stream.merge(linkTargetEvents, editedMeanwhile),
    ).pipe(Stream.debounce(Duration.millis(100)));

    yield* Stream.runForEach(debouncedSettingsEvents, () => revalidateAndEmitSafely).pipe(
      Effect.ignoreCause({ log: true }),
      // Background watcher reloads do not belong to the startup span.
      Effect.updateContext(Context.omit(Tracer.ParentSpan)<never>),
      Effect.forkIn(watcherScope),
      Effect.asVoid,
    );
  });

  const start = Effect.gen(function* () {
    const shouldStart = yield* Ref.modify(startedRef, (started) => [!started, true]);
    if (!shouldStart) {
      return yield* Deferred.await(startedDeferred);
    }

    const startup = Effect.gen(function* () {
      // Write the first-run default before its own file event can reach subscribers.
      if (REMEMBER_CHAT_RUNTIME_MODE) yield* getSettingsFromCache;
      yield* startWatcher;
      if (isCloudMachine)
        yield* writeSemaphore
          .withPermits(1)(
            Effect.gen(function* () {
              const next = yield* readCloudInstances;
              // A partial/invalid replacement keeps the last good overlay. An empty object removes all.
              if (next === null || Equal.equals(next, yield* Ref.get(cloudInstances))) return;
              yield* Ref.set(cloudInstances, next);
              yield* emitChange(yield* getSettingsFromCache);
            }),
          )
          .pipe(
            Effect.ignore,
            Effect.repeat(Schedule.spaced("5 seconds")),
            Effect.forkIn(watcherScope),
          );
      yield* writeSemaphore.withPermits(1)(reloadKeepingLastGood);
    });

    const startupExit = yield* Effect.exit(startup);
    if (startupExit._tag === "Failure") {
      yield* Deferred.failCause(startedDeferred, startupExit.cause).pipe(Effect.orDie);
      return yield* Effect.failCause(startupExit.cause);
    }

    yield* Deferred.succeed(startedDeferred, undefined).pipe(Effect.orDie);
  });

  return {
    start,
    ready: Deferred.await(startedDeferred),
    checkForFileChanges: revalidateAndEmit.pipe(Effect.ignoreCause({ log: true })),
    getProviderPolicy: getSettingsFromCache.pipe(Effect.flatMap(overlaySettings)),
    getSettings: getSettingsFromCache.pipe(
      Effect.flatMap(materializeSettingsSecrets),
      Effect.flatMap(overlaySettings),
      Effect.map(resolveTextGenerationProvider),
    ),
    updateSettings: (patch, guard) =>
      updateAndPersistSettings((current) =>
        ensureModelRankingsBase(current, patch, guard).pipe(Effect.as(patch)),
      ),
    modifySettings: (update) =>
      updateAndPersistSettings((current) =>
        materializeSettingsSecrets(current).pipe(Effect.flatMap(update)),
      ),
    updateProviderInstance: (mutation, patch = {}, guard) =>
      Effect.suspend(() => {
        let removed = false;
        const save = updateAndPersistSettings(
          (current) =>
            Effect.gen(function* () {
              yield* ensureModelRankingsBase(current, patch, guard);
              yield* ensureProviderInstanceMutationAllowed(current, mutation, settingsPath);
              removed =
                mutation.operation === "remove" &&
                Object.hasOwn(current.providerInstances, mutation.instanceId);
              return patch;
            }),
          mutation,
        );
        const close = guard?.onRemoved;
        if (mutation.operation !== "remove" || !close) return save;
        // Release the settings lock before waiting for programs to stop. Once saved,
        // a disconnect must not cancel cleanup or a timeout undo the deletion.
        return save.pipe(
          Effect.tap(() =>
            removed
              ? close(mutation.instanceId).pipe(
                  Effect.catch((cause) =>
                    Effect.logWarning("Could not stop all chats of a deleted account", {
                      instanceId: mutation.instanceId,
                      cause,
                    }),
                  ),
                )
              : Effect.void,
          ),
          Effect.uninterruptible,
        );
      }),
    withSettingsSnapshot,
    get streamChanges() {
      return materializeChanges(Stream.fromPubSub(changesPubSub));
    },
    get subscribeChanges() {
      return PubSub.subscribe(changesPubSub).pipe(
        Effect.map((subscription) => materializeChanges(Stream.fromSubscription(subscription))),
      );
    },
  } satisfies ServerSettingsService["Service"];
});

export const layer = Layer.effect(ServerSettingsService, make);
