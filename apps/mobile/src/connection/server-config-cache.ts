import { makeStoredServerConfigEncoder } from "@t3tools/client-runtime/platform";
import {
  ForwardCompatibleArray,
  ServerConfig,
  type ServerProviderModel,
  type ServerProviderSkill,
  type ServerProviderSlashCommand,
  ServerProviderWorkspaceSnapshot,
} from "@t3tools/contracts";
import {
  ServerProviderWire,
  InheritedWorkspaceSnapshot,
} from "@t3tools/contracts/serverConfigWire";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import {
  hasOnlyAllowedKeys,
  isNonNegativeInt,
  isPlainObject,
  isProviderInstanceId,
  isTrimmedNonEmptyString,
} from "./cache-decode-fast";

export const SERVER_CONFIG_CACHE_SCHEMA_VERSION = 1;
export const StoredServerConfig = Schema.Struct({
  schemaVersion: Schema.Literal(SERVER_CONFIG_CACHE_SCHEMA_VERSION),
  environmentId: Schema.String,
  config: ServerConfig,
});
export const encodeStoredServerConfig = makeStoredServerConfigEncoder(StoredServerConfig);

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeCanonical = Schema.decodeUnknownEffect(StoredServerConfig);
const decodeConfig = Schema.decodeUnknownEffect(
  StoredServerConfig.mapFields((fields) => ({
    ...fields,
    config: ServerConfig.mapFields((config) => ({
      ...config,
      providers: ForwardCompatibleArray(
        ServerProviderWire.mapFields((provider) => ({
          ...provider,
          // A disk record has no previous subscription to inherit from.
          workspaceSnapshots: Schema.optionalKey(
            Schema.Array(
              Schema.Union([InheritedWorkspaceSnapshot, ServerProviderWorkspaceSnapshot]),
            ),
          ),
        })),
      ),
    })),
  })),
);

const SLASH_COMMAND_KEYS = new Set(["name", "description", "input"]);
const SLASH_COMMAND_INPUT_KEYS = new Set(["hint"]);
const SKILL_KEYS = new Set([
  "name",
  "description",
  "path",
  "scope",
  "enabled",
  "displayName",
  "shortDescription",
  "userInvocationOnly",
  "userInvocable",
]);
const OPTION_CHOICE_KEYS = new Set(["id", "label", "description", "isDefault"]);
const SELECT_OPTION_DESCRIPTOR_KEYS = new Set([
  "id",
  "label",
  "description",
  "type",
  "options",
  "currentValue",
  "nativeValue",
  "acpSessionMode",
  "promptInjectedValues",
  "role",
  "effortSource",
  "harnessValue",
]);
const EFFORT_SOURCES = new Set<unknown>(["personal", "harness", "native"]);
const BOOLEAN_OPTION_DESCRIPTOR_KEYS = new Set([
  "id",
  "label",
  "description",
  "type",
  "currentValue",
  "trainsOnContent",
]);
const MODEL_CAPABILITIES_KEYS = new Set([
  "optionDescriptors",
  "imageInput",
  "audioInput",
  "contextWindow",
  "compaction",
]);
const COMPACTION_OFF_KEYS = new Set(["kind"]);
const COMPACTION_KEYS = new Set(["kind", "tokens"]);
const COMPACTION_KINDS = new Set<unknown>(["limit", "estimate", "window", "budget", "body"]);
const PUBLISHED_KEYS = new Set(["maker", "prices"]);
const PRICE_KEYS = new Set(["input", "output", "cachedInput"]);
const MODEL_KEYS = new Set([
  "family",
  "slug",
  "name",
  "shortName",
  "subProvider",
  "aliases",
  "badge",
  "isCustom",
  "isDefault",
  "isLegacy",
  "unavailableReason",
  "capabilities",
  "published",
  "aliasFor",
  "releasedAt",
]);
const WORKSPACE_SNAPSHOT_KEYS = new Set([
  "cwd",
  "checkedAt",
  "slashCommands",
  "slashCommandsPending",
  "skills",
]);

function isOptionalTrimmedNonEmptyString(value: unknown, maxLength?: number): boolean {
  return value === undefined || isTrimmedNonEmptyString(value, maxLength);
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}

function isTrimmedStringArray(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index += 1) {
    if (!isTrimmedNonEmptyString(value[index])) return false;
  }
  return true;
}

function isValidSlashCommand(value: unknown): boolean {
  if (!isPlainObject(value) || !hasOnlyAllowedKeys(value, SLASH_COMMAND_KEYS)) return false;
  if (!isTrimmedNonEmptyString(value.name)) return false;
  if (!isOptionalTrimmedNonEmptyString(value.description)) return false;
  if (value.input !== undefined) {
    if (
      !isPlainObject(value.input) ||
      !hasOnlyAllowedKeys(value.input, SLASH_COMMAND_INPUT_KEYS) ||
      !isTrimmedNonEmptyString(value.input.hint)
    ) {
      return false;
    }
  }
  return true;
}

function isValidSlashCommandsArray(
  value: unknown,
): value is ReadonlyArray<ServerProviderSlashCommand> {
  if (!Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index += 1) {
    if (!isValidSlashCommand(value[index])) return false;
  }
  return true;
}

function isValidSkill(value: unknown): boolean {
  if (!isPlainObject(value) || !hasOnlyAllowedKeys(value, SKILL_KEYS)) return false;
  return (
    isTrimmedNonEmptyString(value.name) &&
    isOptionalTrimmedNonEmptyString(value.description) &&
    isTrimmedNonEmptyString(value.path) &&
    isOptionalTrimmedNonEmptyString(value.scope) &&
    typeof value.enabled === "boolean" &&
    isOptionalTrimmedNonEmptyString(value.displayName) &&
    isOptionalTrimmedNonEmptyString(value.shortDescription) &&
    isOptionalBoolean(value.userInvocationOnly) &&
    isOptionalBoolean(value.userInvocable)
  );
}

function isValidSkillsArray(value: unknown): value is ReadonlyArray<ServerProviderSkill> {
  if (!Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index += 1) {
    if (!isValidSkill(value[index])) return false;
  }
  return true;
}

function isValidOptionChoice(value: unknown): boolean {
  if (!isPlainObject(value) || !hasOnlyAllowedKeys(value, OPTION_CHOICE_KEYS)) return false;
  return (
    isTrimmedNonEmptyString(value.id) &&
    isTrimmedNonEmptyString(value.label) &&
    isOptionalTrimmedNonEmptyString(value.description) &&
    isOptionalBoolean(value.isDefault)
  );
}

function isValidOptionDescriptor(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (!isTrimmedNonEmptyString(value.id) || !isTrimmedNonEmptyString(value.label)) return false;
  if (!isOptionalTrimmedNonEmptyString(value.description)) return false;
  if (value.type === "select") {
    if (!hasOnlyAllowedKeys(value, SELECT_OPTION_DESCRIPTOR_KEYS)) return false;
    if (!Array.isArray(value.options)) return false;
    for (let index = 0; index < value.options.length; index += 1) {
      if (!isValidOptionChoice(value.options[index])) return false;
    }
    return (
      isOptionalTrimmedNonEmptyString(value.currentValue) &&
      isOptionalTrimmedNonEmptyString(value.nativeValue) &&
      isOptionalBoolean(value.acpSessionMode) &&
      (value.promptInjectedValues === undefined ||
        isTrimmedStringArray(value.promptInjectedValues)) &&
      (value.role === undefined || value.role === "reasoning") &&
      (value.effortSource === undefined || EFFORT_SOURCES.has(value.effortSource)) &&
      isOptionalTrimmedNonEmptyString(value.harnessValue)
    );
  }
  if (value.type === "boolean") {
    if (!hasOnlyAllowedKeys(value, BOOLEAN_OPTION_DESCRIPTOR_KEYS)) return false;
    return isOptionalBoolean(value.currentValue) && isOptionalBoolean(value.trainsOnContent);
  }
  return false;
}

function isPositiveInt(value: unknown): boolean {
  return isNonNegativeInt(value) && value > 0;
}

function isValidCompaction(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (value.kind === "off") return hasOnlyAllowedKeys(value, COMPACTION_OFF_KEYS);
  return (
    hasOnlyAllowedKeys(value, COMPACTION_KEYS) &&
    COMPACTION_KINDS.has(value.kind) &&
    isPositiveInt(value.tokens)
  );
}

function isValidModelCapabilities(value: unknown): boolean {
  if (value === null) return true;
  if (!isPlainObject(value) || !hasOnlyAllowedKeys(value, MODEL_CAPABILITIES_KEYS)) return false;
  if (!isOptionalBoolean(value.imageInput) || !isOptionalBoolean(value.audioInput)) return false;
  if (value.contextWindow !== undefined && !isPositiveInt(value.contextWindow)) return false;
  if (value.compaction !== undefined && !isValidCompaction(value.compaction)) return false;
  if (value.optionDescriptors !== undefined) {
    if (!Array.isArray(value.optionDescriptors)) return false;
    for (let index = 0; index < value.optionDescriptors.length; index += 1) {
      if (!isValidOptionDescriptor(value.optionDescriptors[index])) return false;
    }
  }
  return true;
}

function isReferencePrice(value: unknown): boolean {
  return typeof value === "number" && value >= 0 && value <= 100_000;
}

function isValidPublished(value: unknown): boolean {
  if (!isPlainObject(value) || !hasOnlyAllowedKeys(value, PUBLISHED_KEYS)) return false;
  if (!isTrimmedNonEmptyString(value.maker, 80)) return false;
  const prices = value.prices;
  if (prices === undefined) return true;
  return (
    isPlainObject(prices) &&
    hasOnlyAllowedKeys(prices, PRICE_KEYS) &&
    isReferencePrice(prices.input) &&
    isReferencePrice(prices.output) &&
    (prices.cachedInput === undefined || isReferencePrice(prices.cachedInput))
  );
}

/** False only costs time: one model it does not know sends its whole provider through Schema. */
export function isValidModel(value: unknown): boolean {
  if (!isPlainObject(value) || !hasOnlyAllowedKeys(value, MODEL_KEYS)) return false;
  if (!("capabilities" in value) || !isValidModelCapabilities(value.capabilities)) return false;
  return (
    isOptionalTrimmedNonEmptyString(value.family, 120) &&
    isTrimmedNonEmptyString(value.slug) &&
    isTrimmedNonEmptyString(value.name) &&
    isOptionalTrimmedNonEmptyString(value.shortName) &&
    isOptionalTrimmedNonEmptyString(value.subProvider) &&
    (value.aliases === undefined || isTrimmedStringArray(value.aliases)) &&
    (value.badge === undefined || value.badge === "new") &&
    typeof value.isCustom === "boolean" &&
    isOptionalBoolean(value.isDefault) &&
    isOptionalBoolean(value.isLegacy) &&
    isOptionalTrimmedNonEmptyString(value.unavailableReason, 200) &&
    (value.published === undefined || isValidPublished(value.published)) &&
    isOptionalTrimmedNonEmptyString(value.aliasFor) &&
    isOptionalTrimmedNonEmptyString(value.releasedAt)
  );
}

function isValidModelsArray(value: unknown): value is ReadonlyArray<ServerProviderModel> {
  if (!Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index += 1) {
    if (!isValidModel(value[index])) return false;
  }
  return true;
}

function isValidWorkspaceSnapshot(value: unknown): boolean {
  if (!isPlainObject(value) || !hasOnlyAllowedKeys(value, WORKSPACE_SNAPSHOT_KEYS)) return false;
  return (
    isTrimmedNonEmptyString(value.cwd) &&
    typeof value.checkedAt === "string" &&
    isOptionalBoolean(value.slashCommandsPending) &&
    isValidSlashCommandsArray(value.slashCommands) &&
    isValidSkillsArray(value.skills)
  );
}

function isValidWorkspaceSnapshotsArray(
  value: unknown,
): value is ReadonlyArray<typeof ServerProviderWorkspaceSnapshot.Type> {
  if (!Array.isArray(value)) return false;
  for (let index = 0; index < value.length; index += 1) {
    if (!isValidWorkspaceSnapshot(value[index])) return false;
  }
  return true;
}

interface StashedProviderCatalogs {
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  readonly workspaceSnapshots?: ReadonlyArray<typeof ServerProviderWorkspaceSnapshot.Type>;
}

/**
 * Validate large canonical provider catalogs (models, skills, slashCommands,
 * workspaceSnapshots) in plain JS so Effect Schema only inspects the small
 * provider metadata and config envelope. Any provider with non-canonical,
 * untrimmed, legacy, or extra-key catalog entries is left intact for Schema.
 */
function stashValidatedProviderCatalogs(parsed: unknown): {
  readonly stripped: unknown;
  readonly stashed: ReadonlyMap<string, StashedProviderCatalogs>;
  readonly allProvidersStashed: boolean;
} {
  if (
    !isPlainObject(parsed) ||
    parsed.schemaVersion !== SERVER_CONFIG_CACHE_SCHEMA_VERSION ||
    typeof parsed.environmentId !== "string" ||
    !isPlainObject(parsed.config) ||
    !Array.isArray(parsed.config.providers)
  ) {
    return { stripped: parsed, stashed: new Map(), allProvidersStashed: false };
  }

  const rawProviders = parsed.config.providers;
  const seenInstanceIds = new Set<string>();
  const duplicateInstanceIds = new Set<string>();
  for (let index = 0; index < rawProviders.length; index += 1) {
    const provider = rawProviders[index];
    if (!isPlainObject(provider) || typeof provider.instanceId !== "string") continue;
    // Detect duplicates after Schema's trim normalization so untrimmed legacy IDs
    // (e.g. "provider-0" alongside " provider-0 ") never collide during restoration.
    const normalizedId = provider.instanceId.trim();
    if (normalizedId.length === 0) continue;
    if (seenInstanceIds.has(normalizedId)) {
      duplicateInstanceIds.add(normalizedId);
    } else {
      seenInstanceIds.add(normalizedId);
    }
  }

  const stashed = new Map<string, StashedProviderCatalogs>();
  let allProvidersStashed = true;
  const strippedProviders = rawProviders.map((provider: unknown) => {
    if (
      !isPlainObject(provider) ||
      !isProviderInstanceId(provider.instanceId) ||
      duplicateInstanceIds.has(provider.instanceId) ||
      !isValidModelsArray(provider.models) ||
      !isValidSkillsArray(provider.skills) ||
      !isValidSlashCommandsArray(provider.slashCommands) ||
      (provider.workspaceSnapshots !== undefined &&
        !isValidWorkspaceSnapshotsArray(provider.workspaceSnapshots))
    ) {
      allProvidersStashed = false;
      return provider;
    }

    stashed.set(provider.instanceId, {
      models: provider.models,
      skills: provider.skills,
      slashCommands: provider.slashCommands,
      ...(provider.workspaceSnapshots !== undefined
        ? { workspaceSnapshots: provider.workspaceSnapshots }
        : {}),
    });
    const {
      models: _models,
      skills: _skills,
      slashCommands: _slashCommands,
      workspaceSnapshots: _workspaceSnapshots,
      ...rest
    } = provider;
    return { ...rest, models: [], skills: [], slashCommands: [] };
  });

  if (stashed.size === 0) {
    return { stripped: parsed, stashed, allProvidersStashed: false };
  }

  return {
    stripped: {
      ...parsed,
      config: {
        ...parsed.config,
        providers: strippedProviders,
      },
    },
    stashed,
    allProvidersStashed,
  };
}

/** Validate repeated workspace catalogs once, without changing the on-disk format. */
function compactCatalogs(raw: unknown): unknown {
  if (
    !Predicate.isObject(raw) ||
    !Predicate.isObject(raw.config) ||
    !Array.isArray(raw.config.providers)
  )
    return raw;
  let compacted = false;
  const result = {
    ...raw,
    config: {
      ...raw.config,
      providers: raw.config.providers.map((provider: unknown) => {
        if (!Predicate.isObject(provider)) return provider;
        // Transport flags are not part of the canonical cache. Only our comparison
        // below may replace a fully specified workspace with an inherited catalog.
        const { unchangedCatalogs: _unchanged, ...rest } = provider;
        if (!Array.isArray(rest.workspaceSnapshots)) return rest;
        const providerSkills = rest.skills;
        const providerCommands = rest.slashCommands;
        let skills: string | undefined;
        let commands: string | undefined;
        return {
          ...rest,
          workspaceSnapshots: rest.workspaceSnapshots.map((snapshot: unknown) => {
            if (!Predicate.isObject(snapshot)) return snapshot;
            const {
              inheritsProviderCatalog: _inherited,
              inheritsPreviousCatalog: _previous,
              ...full
            } = snapshot;
            if (
              Array.isArray(providerSkills) &&
              Array.isArray(providerCommands) &&
              Array.isArray(full.skills) &&
              full.skills.length === providerSkills.length &&
              Array.isArray(full.slashCommands) &&
              full.slashCommands.length === providerCommands.length &&
              JSON.stringify(full.skills) === (skills ??= JSON.stringify(providerSkills)) &&
              JSON.stringify(full.slashCommands) === (commands ??= JSON.stringify(providerCommands))
            ) {
              compacted = true;
              const { skills: _skills, slashCommands: _commands, ...metadata } = full;
              return { ...metadata, inheritsProviderCatalog: true };
            }
            return full;
          }),
        };
      }),
    },
  };
  return compacted ? result : raw;
}

export const decodeStoredServerConfig = Effect.fnUntraced(function* (raw: string) {
  const parsed = yield* decodeJson(raw);
  const { stripped, stashed, allProvidersStashed } = stashValidatedProviderCatalogs(parsed);
  const compact = allProvidersStashed ? stripped : compactCatalogs(stripped);
  const decoded =
    compact === stripped
      ? yield* decodeCanonical(stripped)
      : yield* decodeConfig(compact).pipe(
          Effect.map((stored) => ({
            ...stored,
            config: {
              ...stored.config,
              providers: stored.config.providers.map((provider) => {
                const { unchangedCatalogs: _unchanged, workspaceSnapshots, ...rest } = provider;
                if (workspaceSnapshots === undefined) return rest;
                return {
                  ...rest,
                  workspaceSnapshots: workspaceSnapshots.map((snapshot) => {
                    if (!("inheritsProviderCatalog" in snapshot)) return snapshot;
                    const { inheritsProviderCatalog: _inherited, ...metadata } = snapshot;
                    return { ...metadata, skills: rest.skills, slashCommands: rest.slashCommands };
                  }),
                };
              }),
            },
          })),
        );

  if (stashed.size === 0) return decoded;
  return {
    ...decoded,
    config: {
      ...decoded.config,
      providers: decoded.config.providers.map((provider) => {
        const catalogs = stashed.get(provider.instanceId);
        if (catalogs === undefined) return provider;
        return {
          ...provider,
          models: catalogs.models,
          skills: catalogs.skills,
          slashCommands: catalogs.slashCommands,
          ...(catalogs.workspaceSnapshots !== undefined
            ? { workspaceSnapshots: catalogs.workspaceSnapshots }
            : {}),
        };
      }),
    },
  };
});
