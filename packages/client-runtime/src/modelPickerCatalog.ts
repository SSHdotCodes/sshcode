import {
  isProviderAvailable,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerProviderModel,
  type ServerSettings,
} from "@t3tools/contracts";
import { readCustomModelEntries, supersededModelVersions } from "@t3tools/shared/model";
import {
  modelFamilySupersessions,
  modelRankingFamily,
  modelRankingSelectionKey,
} from "@t3tools/shared/modelRankings";
import { modelGeneration } from "@t3tools/shared/modelGenerations";
import { parseModelRef } from "@t3tools/shared/modelRefs";
import { isGoogleSubscription } from "@t3tools/shared/usageLimits";
import { pickerNameFromId, pickerReleaseId } from "@t3tools/shared/modelPickerRelease";

import {
  canonicalModelId,
  DEVIN_ACP_AGENT_ID,
  defaultModelRoute,
  findMakerModel,
  groupModelsByMaker,
  modelMakerForFamily,
  modelMakerSearchNames,
  modelRouteHasSlug,
  modelVendorFamily,
  type ModelRouteRef,
  type ModelRouteSource,
} from "./modelMakers.ts";

const releaseKey = (text: string) => text.toLowerCase().replace(/[^a-z0-9.]/g, "");

/**
 * Whether a search names this release outright: its name, name without the maker, or id. "GPT-6
 * Sol" loses its version with the first word, and "Sol" alone names every release of that line.
 */
function namesRelease(source: { readonly name: string; readonly slug: string }, query: string) {
  const wanted = releaseKey(query);
  if (wanted.length < 2) return false;
  const withoutMaker = source.name.split(/\s+/).slice(1).join(" ");
  return [
    source.name,
    /\d/.test(withoutMaker) ? withoutMaker : "",
    source.slug,
    source.slug.split("/").at(-1) ?? "",
  ].some((name) => releaseKey(name) === wanted);
}

export interface ModelPickerCatalogInput {
  /** Only the destination environment's catalog, before picker/continuation filters. */
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly providerInstances?: ServerSettings["providerInstances"] | undefined;
  readonly selected?: ReadonlyArray<ModelRouteRef> | undefined;
  /** Starred models. A star keeps a model that only search finds in the lists. */
  readonly favorites?: ReadonlyArray<ModelRouteRef> | undefined;
  readonly search?: string | undefined;
}

/** The picker's curation. Generation policy is `MODEL_GENERATION_RULES` in shared. */
export const MODEL_PICKER_CURATION: {
  readonly families: ReadonlySet<string>;
  readonly nativeOnlyFamilies: ReadonlySet<string>;
  /** Makers whose other harnesses' routes show beside the native one, under the same row. */
  readonly sharedRouteFamilies: ReadonlySet<string>;
  /** Makers whose plan offers older or dated releases as distinct choices. */
  readonly publishedReleaseFamilies: ReadonlySet<string>;
  readonly publishers: ReadonlySet<string>;
  readonly excludedModels: RegExp;
} = {
  families: new Set([
    "codex",
    "claude",
    "grok",
    "gemini",
    "qwen",
    "kimi",
    "glm",
    "deepseek",
    "mistral",
    "minimax",
    "inkling",
    "composer",
    "muse",
    "step",
  ]),
  nativeOnlyFamilies: new Set(["codex", "claude", "grok", "gemini", "composer"]),
  sharedRouteFamilies: new Set(["muse", "step"]),
  publishedReleaseFamilies: new Set(["step"]),
  publishers: new Set([
    "openai",
    "anthropic",
    "x-ai",
    "xai",
    "google",
    "qwen",
    "moonshotai",
    "moonshot",
    "z-ai",
    "zai",
    "deepseek",
    "mistralai",
    "minimax",
    "minimaxai",
    "minimax-ai",
    "thinkingmachines",
    "thinking-machines",
    "meta",
    "meta-llama",
    "cursor",
    "muse",
    "step",
    "stepfun",
  ]),
  // Gemma and Google's media makers (Omni video, Lyria, Nano Banana) are not coding models; DeepSeek Chat/R1 and MiniMax-01 are retired.
  excludedModels:
    /(?:\bllama\b|lunaris|euryale|aion[- ]?rp|\bgemini[- ][\d.-]+[- ]flash[- ]lite|\bgemma\b|\bgemini[- ]omni\b|\blyria\b|\bnano[- ]banana\b|\bimagen\b|\bveo\b|\bdeepseek[- ]?(?:chat|r\d|reasoner|coder)\b|\bminimax[- ]?01\b)/i,
};

// Which release retires which is shared with the agents' list (`MODEL_GENERATION_RULES`);
// only the picker also retires Qwen's other tiers.
function pickerGeneration(source: ModelRouteSource, family: string | null) {
  return modelGeneration(family, `${source.slug} ${source.name}`, source.family?.split(":")[1]);
}

function isCuratedModel(source: ModelRouteSource, family: string | null) {
  if (!family || !MODEL_PICKER_CURATION.families.has(family)) return false;
  // Namespaced community finetunes should not enter merely by mentioning a curated maker.
  const parts = source.slug.toLowerCase().split("/");
  const publisher = parts.length >= 2 ? parts.at(-2)!.split(":").at(-1)! : null;
  return (
    publisher === null ||
    MODEL_PICKER_CURATION.publishers.has(publisher) ||
    publisher === "openrouter" ||
    publisher === "opencode" ||
    publisher === "opencode-go" ||
    publisher === "github-copilot"
  );
}

const routeKey = (ref: ModelRouteRef) => `${ref.instanceId}\u0000${ref.slug}`;

/** Original refs remain the mutation/order keys even when the picker displays a native route. */
export function resolveModelPickerFavorites(
  refs: ReadonlyArray<ModelRouteRef>,
  resolve: (ref: ModelRouteRef) => ModelRouteRef | null,
) {
  return refs.flatMap((original) => {
    const target = resolve(original);
    return target ? [{ original, target }] : [];
  });
}

function instanceConfig(value: unknown): {
  readonly agentId?: string;
  readonly customModels?: unknown;
} {
  if (typeof value !== "object" || value === null) return {};
  return {
    ...("agentId" in value && typeof value.agentId === "string" ? { agentId: value.agentId } : {}),
    ...("customModels" in value ? { customModels: value.customModels } : {}),
  };
}

/** Registry identity survives renaming an instance; older hosts also publish it in the icon. */
function registryAgentId(provider: ServerProvider, config: ReturnType<typeof instanceConfig>) {
  return (
    config.agentId ??
    /^https:\/\/cdn\.agentclientprotocol\.com\/registry\/v1\/latest\/([a-z0-9._-]+)\.svg$/.exec(
      provider.iconUrl ?? "",
    )?.[1]
  );
}

/**
 * A search reaches every model the curation hides: each typed word must appear in the
 * model's id, name or maker ("inkling 2 small", "thinking machines", "glm5.3"). A pasted
 * model page searches by the id it names. Null when there is nothing to search.
 */
function modelSearchMatcher(
  search: string,
  inventory: ReadonlyMap<string, ServerProviderModel>,
): ((source: ModelRouteSource) => boolean) | null {
  const query = (parseModelRef(search)?.id ?? search).trim().toLowerCase();
  const words = query.split(/[\s/_:,-]+/).filter((word) => word.length > 0);
  if (query.replace(/[^a-z0-9]/g, "").length < 2 || words.length === 0) return null;
  return (source) => {
    const family = modelVendorFamily(source);
    const maker = modelMakerForFamily(family);
    const id = canonicalModelId(source, family);
    const listed = inventory.get(routeKey(source));
    const text = [
      source.slug,
      source.name,
      listed?.shortName,
      ...(listed?.aliases ?? []),
      id,
      pickerNameFromId(id),
      modelMakerSearchNames(maker),
    ]
      .join(" ")
      .toLowerCase();
    const spaced = text.replace(/[/_:,-]+/g, " ");
    const compact = text.replace(/[^a-z0-9.]/g, "");
    return words.every((word) => spaced.includes(word) || compact.includes(word));
  };
}

const PICKER_INVENTORIES_KEPT = 4;
const pickerInventories: Array<{
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly providerInstances: ServerSettings["providerInstances"] | undefined;
  readonly inventory: ReturnType<typeof readPickerInventory>;
}> = [];

/**
 * What the catalog knows before anyone searches or picks, kept for the last few environments:
 * the same providers are asked about again on every open and every typed letter.
 */
function pickerInventory(
  providers: ReadonlyArray<ServerProvider>,
  providerInstances: ServerSettings["providerInstances"] | undefined,
) {
  const index = pickerInventories.findIndex(
    (kept) =>
      kept.providerInstances === providerInstances &&
      kept.providers.length === providers.length &&
      kept.providers.every((provider, position) => provider === providers[position]),
  );
  const kept =
    index === -1
      ? {
          providers,
          providerInstances,
          inventory: readPickerInventory(providers, providerInstances),
        }
      : pickerInventories.splice(index, 1)[0]!;
  pickerInventories.unshift(kept);
  pickerInventories.length = Math.min(pickerInventories.length, PICKER_INVENTORIES_KEPT);
  return kept.inventory;
}

function readPickerInventory(
  providerList: ReadonlyArray<ServerProvider>,
  providerInstances: ServerSettings["providerInstances"] | undefined,
) {
  const vendorFamilyCache = new WeakMap<ModelRouteSource, string | null>();
  const vendorFamilyOf = (source: ModelRouteSource): string | null => {
    const cached = vendorFamilyCache.get(source);
    if (cached !== undefined) return cached;
    const family = modelVendorFamily(source);
    vendorFamilyCache.set(source, family);
    return family;
  };
  const providers = new Map(
    providerList.map((provider) => [provider.instanceId as string, provider]),
  );
  const keepsPublishedReleases = (source: ModelRouteSource) =>
    MODEL_PICKER_CURATION.publishedReleaseFamilies.has(vendorFamilyOf(source) ?? "");
  const configs = new Map(
    providerList.map((provider) => [
      provider.instanceId as string,
      instanceConfig(providerInstances?.[provider.instanceId]?.config),
    ]),
  );
  const customSlugs = new Map(
    [...configs].map(([id, config]) => [
      id,
      new Set(readCustomModelEntries(config.customModels).map((model) => model.slug)),
    ]),
  );
  const inventory = providerList.flatMap((provider) =>
    provider.models.map((model) => ({
      instanceId: provider.instanceId,
      driver: provider.driver,
      instanceName: provider.displayName ?? provider.driver,
      ...model,
    })),
  );
  const inventoryByRef = new Map(inventory.map((source) => [routeKey(source), source]));
  const deliberateRefs = new Set(
    inventory
      .filter(
        (source) =>
          source.isCustom ||
          source.aliasFor ||
          customSlugs.get(source.instanceId)?.has(source.slug),
      )
      .map(routeKey),
  );
  const isDeliberate = (source: ModelRouteSource) => deliberateRefs.has(routeKey(source));
  const isNative = (source: ModelRouteSource) => {
    const icon = modelMakerForFamily(vendorFamilyOf(source)).icon;
    if (!icon || icon.driver !== source.driver) return false;
    if (!icon.acpAgentId) return true;
    const provider = providers.get(source.instanceId);
    return (
      provider !== undefined &&
      registryAgentId(provider, configs.get(source.instanceId) ?? {}) === icon.acpAgentId
    );
  };
  // Antigravity is Google's own harness for Gemini alongside Gemini CLI, though it does not hide
  // OpenCode Gemini gateways (its plan lacks models such as Carbon).
  const isOwnHarness = (source: ModelRouteSource) =>
    isNative(source) || (source.driver === "antigravity" && vendorFamilyOf(source) === "gemini");
  const nativeFamilies = new Set<string>();
  for (const provider of providerList) {
    if (
      !provider.enabled ||
      !provider.installed ||
      provider.availability === "unavailable" ||
      provider.status !== "ready" ||
      provider.auth.status === "unauthenticated"
    )
      continue;
    for (const model of provider.models) {
      const source = {
        instanceId: provider.instanceId,
        driver: provider.driver,
        instanceName: provider.displayName ?? provider.driver,
        ...model,
      };
      const family = vendorFamilyOf(source);
      if (family && isNative(source)) nativeFamilies.add(family);
    }
  }
  // Devin, and Antigravity signed in to a Google AI plan, are plans that run other
  // makers' models (Google's includes Claude): their routes sit beside the native harness's
  // under the same rows (the native harness still leads), not hidden. Antigravity on an API
  // key or Vertex bills per token, like any gateway.
  const isPlanHarnessRoute = (source: ModelRouteSource) => {
    const provider = providers.get(source.instanceId);
    if (provider === undefined) return false;
    if (provider.driver === "antigravity") {
      // Its Gemini routes are the native ones.
      return !isOwnHarness(source) && isGoogleSubscription(provider);
    }
    return registryAgentId(provider, configs.get(source.instanceId) ?? {}) === DEVIN_ACP_AGENT_ID;
  };
  const nativeRoutingHides = (source: ModelRouteSource) => {
    if (isPlanHarnessRoute(source)) return false;
    const family = vendorFamilyOf(source);
    if (family !== null && MODEL_PICKER_CURATION.sharedRouteFamilies.has(family)) return false;
    if (
      family !== null &&
      !MODEL_PICKER_CURATION.nativeOnlyFamilies.has(family) &&
      isDeliberate(source)
    )
      return false;
    return family !== null && nativeFamilies.has(family) && !isOwnHarness(source);
  };
  /**
   * A release retires an older one only where this picker offers it too. A gateway, or an account
   * that is switched off, often lists the next release first, and its own harness's current one
   * would then be hidden with nothing in its place.
   */
  const isOffered = (source: ModelRouteSource & Pick<ServerProviderModel, "unavailableReason">) => {
    const provider = providers.get(source.instanceId);
    return (
      provider !== undefined &&
      provider.enabled &&
      provider.installed &&
      isProviderAvailable(provider) &&
      provider.auth.status !== "unauthenticated" &&
      source.unavailableReason === undefined &&
      !nativeRoutingHides(source)
    );
  };
  const generationsOf = (sources: typeof inventory) =>
    sources.flatMap((source) => {
      const generation = isDeliberate(source)
        ? null
        : pickerGeneration(source, vendorFamilyOf(source));
      return generation ? [generation] : [];
    });
  const oldGenerations = supersededModelVersions(
    generationsOf(inventory),
    new Set(generationsOf(inventory.filter(isOffered))),
  );
  const aliases = new Map(
    inventory.flatMap((source) =>
      (source.aliases ?? []).map(
        (alias) =>
          [
            routeKey({ instanceId: source.instanceId, slug: alias }),
            { instanceId: source.instanceId, slug: source.slug },
          ] as const,
      ),
    ),
  );
  const replacedAnywhere = modelFamilySupersessions(providerList);
  const replacementOffered = (instanceId: ProviderInstanceId, slug: string) =>
    isOffered(inventoryByRef.get(routeKey({ instanceId, slug }))!);
  const superseded = [...replacedAnywhere.values()].every((newer) =>
    replacementOffered(newer.instanceId, newer.model),
  )
    ? replacedAnywhere
    : modelFamilySupersessions(
        providerList.map((provider) => ({
          ...provider,
          // The server files a model as legacy once anyone lists a newer one. Where that one is
          // not offered, it is still what its own older versions were replaced by.
          models: provider.models.map((model) =>
            model.isLegacy &&
            replacedAnywhere.has(
              modelRankingSelectionKey({ instanceId: provider.instanceId, model: model.slug }),
            )
              ? { ...model, isLegacy: false }
              : model,
          ),
        })),
        (model, provider) => replacementOffered(provider.instanceId, model.slug),
      );
  const modelMetadata = new Map(
    providerList.flatMap((provider) =>
      provider.models.map(
        (model) =>
          [
            routeKey({ instanceId: provider.instanceId, slug: model.slug }),
            {
              isOld:
                model.isLegacy ||
                superseded.has(
                  modelRankingSelectionKey({ instanceId: provider.instanceId, model: model.slug }),
                ),
              replacement: superseded.get(
                modelRankingSelectionKey({ instanceId: provider.instanceId, model: model.slug }),
              ),
            },
          ] as const,
      ),
    ),
  );
  const aliasIds = new Set(aliases.keys());
  const currentByFamily = new Map<string, typeof inventory>();
  // Not Ollama's `qwen3:latest`, the tag a model has when none was asked for.
  const latestAlias = /(?:^|[-/.])latest(?:$|[-/.:])/i;
  for (const source of inventory) {
    if (latestAlias.test(source.slug) || modelMetadata.get(routeKey(source))?.isOld) continue;
    const key = `${source.instanceId}:${modelRankingFamily(source, { driver: source.driver })}`;
    const models = currentByFamily.get(key) ?? [];
    models.push(source);
    currentByFamily.set(key, models);
  }
  for (const source of inventory) {
    if (isDeliberate(source)) continue;
    // Prefer the rolling release over a dated copy when the catalog lists both.
    const rolling = source.slug.replace(/[-@](?:\d{4}-?\d{2}-?\d{2}|\d{4})$/, "");
    const base = inventoryByRef.get(routeKey({ instanceId: source.instanceId, slug: rolling }));
    if (base && base !== source && !keepsPublishedReleases(source)) {
      aliasIds.add(routeKey(source));
      aliases.set(routeKey(source), { instanceId: base.instanceId, slug: base.slug });
    }
    if (!latestAlias.test(source.slug)) continue;
    const candidates =
      currentByFamily.get(
        `${source.instanceId}:${modelRankingFamily(source, { driver: source.driver })}`,
      ) ?? [];
    if (candidates.length === 0) continue;
    aliasIds.add(routeKey(source));
    const defaults = candidates.filter((candidate) => candidate.isDefault);
    const target =
      candidates.length === 1 ? candidates[0] : defaults.length === 1 ? defaults[0] : undefined;
    if (target && !aliases.has(routeKey(source)))
      aliases.set(routeKey(source), { instanceId: target.instanceId, slug: target.slug });
  }
  // Devin's ids carry effort and variant suffixes ("gpt-5-4-none", "claude-opus-4-6-thinking-1m")
  // that no other route shares, so its frontier releases compare by name: an older line or
  // generation than the native harness's newest stays hidden (search still finds it).
  const planLine = (source: ModelRouteSource) =>
    source.name
      .toLowerCase()
      .replace(/\b(?:thinking|1m)\b/g, " ")
      .trim()
      .replace(/\s+/g, "-");
  const nameMajor = (source: ModelRouteSource) => {
    const match = /(\d+)(?:\.\d+)*/.exec(source.name);
    return match ? Number(match[1]) : null;
  };
  const oldPlanRoutes = new Set<string>();
  for (const family of MODEL_PICKER_CURATION.nativeOnlyFamilies) {
    const members = inventory.filter(
      (source) =>
        vendorFamilyOf(source) === family && (isNative(source) || isPlanHarnessRoute(source)),
    );
    const newestNativeMajor = Math.max(
      -1,
      ...members.flatMap((source) => {
        const major = isNative(source) && isOffered(source) ? nameMajor(source) : null;
        return major === null ? [] : [major];
      }),
    );
    const superseded = supersededModelVersions(
      members.map(planLine),
      new Set(members.filter(isOffered).map(planLine)),
    );
    for (const source of members) {
      if (!isPlanHarnessRoute(source)) continue;
      const major = nameMajor(source);
      if (superseded.has(planLine(source)) || (major !== null && major < newestNativeMajor))
        oldPlanRoutes.add(routeKey(source));
    }
  }
  // Curation trims a catalog's long tail by maker. A harness none of whose models has a
  // known maker (a custom agent's own house models) has no tail: it lists them all.
  const instancesWithKnownMakers = new Set(
    inventory
      .filter((source) => vendorFamilyOf(source) !== null)
      .map((source) => source.instanceId as string),
  );
  return {
    vendorFamilyOf,
    providers,
    keepsPublishedReleases,
    inventory,
    deliberateRefs,
    isDeliberate,
    oldGenerations,
    aliases,
    aliasIds,
    modelMetadata,
    inventoryByRef,
    isOwnHarness,
    nativeRoutingHides,
    oldPlanRoutes,
    instancesWithKnownMakers,
  };
}

/**
 * Shared web/mobile picker policy. Native routing and release comparisons use the whole
 * environment, so a locked chat cannot make a generic route look like the only harness.
 * Explicit customModels entries (including discovered slugs) and isCustom models
 * keep their open-model routes/releases. Closed frontier makers still use their native
 * harness. A custom instance name alone does not exempt its auto catalog.
 */
export function createModelPickerCatalog<T extends ModelRouteSource>(
  sources: ReadonlyArray<T>,
  input: ModelPickerCatalogInput,
) {
  const {
    vendorFamilyOf,
    keepsPublishedReleases,
    deliberateRefs,
    isDeliberate,
    oldGenerations,
    aliases,
    aliasIds,
    modelMetadata,
    inventoryByRef,
    isOwnHarness,
    nativeRoutingHides,
    oldPlanRoutes,
    instancesWithKnownMakers,
  } = pickerInventory(input.providers, input.providerInstances);
  const selected = new Set(input.selected?.map(routeKey));
  // A selected route keeps every route of its own release listed: an old snapshot's
  // picker alias launches it.
  const releaseOf = (source: ModelRouteSource) =>
    `${source.instanceId}\u0000${pickerReleaseId(canonicalModelId(source, vendorFamilyOf(source)))}`;
  const selectedReleases = new Set(
    (input.selected ?? []).flatMap((ref) => {
      const source = inventoryByRef.get(routeKey(ref));
      return source ? [releaseOf(source)] : [];
    }),
  );
  const curatedVisible = (source: T) => {
    const family = vendorFamilyOf(source);
    if (
      family === "llama" ||
      MODEL_PICKER_CURATION.excludedModels.test(
        `${canonicalModelId(source, family)} ${source.name.split("/").at(-1)}`,
      )
    )
      return false;
    if (isDeliberate(source)) return true;
    if (
      !isOwnHarness(source) &&
      // An unfamiliar family from a plan's native list is still a usable
      // release. Keep existing exclusions, routing and supersession rules.
      !(
        family === null && ["codex", "claudeAgent", "antigravity", "grok"].includes(source.driver)
      ) &&
      !isCuratedModel(source, family) &&
      (family !== null || instancesWithKnownMakers.has(source.instanceId))
    )
      return false;
    if (isAliasCopy(source)) return false;
    return !isOld(source);
  };
  const isOld = (source: T) => {
    const family = vendorFamilyOf(source);
    const generation = pickerGeneration(source, family);
    return (
      source.isLegacy ||
      (!keepsPublishedReleases(source) &&
        (oldPlanRoutes.has(routeKey(source)) ||
          modelMetadata.get(routeKey(source))?.isOld ||
          (generation !== null && oldGenerations.has(generation))))
    );
  };
  const isAliasCopy = (source: T) =>
    aliasIds.has(routeKey(source)) && aliases.get(routeKey(source))?.slug !== source.slug;
  const starred = new Set(
    input.favorites?.map((ref) => routeKey(aliases.get(routeKey(ref)) ?? ref)),
  );
  const searchMatches = modelSearchMatcher(input.search ?? "", inventoryByRef);
  // Both clients pass a presentation option as the source. Join the release
  // metadata from the original catalog without changing the launch option.
  const pickerSources = sources.map((source): T => {
    const key = routeKey(source);
    const model = inventoryByRef.get(key);
    const isConfigured = deliberateRefs.has(key);
    const aliasFor = model?.aliasFor ?? aliases.get(key)?.slug;
    if (!isConfigured && !model?.releasedAt && !aliasFor) return source;
    return {
      ...source,
      ...(isConfigured ? { isConfigured: true } : {}),
      ...(aliasFor ? { aliasFor } : {}),
      ...(model?.releasedAt ? { releasedAt: model.releasedAt } : {}),
    };
  });
  const visibleSources = pickerSources.filter((source) => {
    if (selected.has(routeKey(source))) return true;
    // Frontier makers stay in their own harness even in search.
    if (nativeRoutingHides(source)) return false;
    if (curatedVisible(source)) return true;
    if (isAliasCopy(source)) return false;
    // A star on a model found by search keeps it listed, until a newer version replaces it.
    if (starred.has(routeKey(source)) && !isOld(source)) return true;
    if (searchMatches === null || !searchMatches(source)) return false;
    // A search that also finds an older release's replacement lists only the newer one,
    // unless it names the old release itself ("opus 5", `claude-opus-5`).
    const replacement = modelMetadata.get(routeKey(source))?.replacement;
    const newer = replacement
      ? inventoryByRef.get(
          routeKey({ instanceId: replacement.instanceId, slug: replacement.model }),
        )
      : undefined;
    return (
      newer === undefined ||
      !searchMatches(newer) ||
      selectedReleases.has(releaseOf(source)) ||
      namesRelease(source, input.search ?? "")
    );
  });
  // A hidden checkpoint can still be the id behind a saved star or a
  // pasted query. Join it to its visible sibling on this same instance,
  // without giving it a separate option or letting it replace the launcher.
  const visibleKeys = new Set(visibleSources.map(routeKey));
  const configuredTargets = new Map(
    visibleSources.flatMap((source) =>
      source.aliasFor && source.isConfigured
        ? [[routeKey({ instanceId: source.instanceId, slug: source.aliasFor }), source] as const]
        : [],
    ),
  );
  const joined = pickerSources.filter((source) => {
    const key = routeKey(source);
    const target = aliases.get(key);
    return (
      !visibleKeys.has(key) &&
      (configuredTargets.has(key) || (target && visibleKeys.has(routeKey(target)))) &&
      !nativeRoutingHides(source)
    );
  });
  const groups = groupModelsByMaker([...visibleSources, ...joined]);
  // Lazily index the full catalog only when a caller resolves favorite routes:
  // mobile's model sheet never calls `resolveFavorite` and avoids a second grouping pass.
  let favoriteLookup:
    | {
        readonly allGroups: ReturnType<typeof groupModelsByMaker<T>>;
        readonly visibleByKey: Map<string, (typeof groups)[number]["models"][number]>;
        readonly sourceByRef: Map<string, T>;
      }
    | undefined;
  const getFavoriteLookup = () => {
    if (favoriteLookup === undefined) {
      favoriteLookup = {
        allGroups: groupModelsByMaker(pickerSources),
        visibleByKey: new Map(
          groups.flatMap((group) => group.models.map((model) => [model.key, model] as const)),
        ),
        sourceByRef: new Map(pickerSources.map((source) => [routeKey(source), source])),
      };
    }
    return favoriteLookup;
  };
  return {
    sources: visibleSources,
    groups,
    /** Keep stored favorites untouched; stars and picks resolve through the surviving native route. */
    resolveFavorite(ref: ModelRouteRef): ModelRouteRef | null {
      const { allGroups, visibleByKey, sourceByRef } = getFavoriteLookup();
      const canonicalRef =
        configuredTargets.get(routeKey(ref)) ?? aliases.get(routeKey(ref)) ?? ref;
      const original = findMakerModel(allGroups, canonicalRef);
      const model = original ? visibleByKey.get(original.key) : undefined;
      if (!model) return null;
      const source = sourceByRef.get(routeKey(canonicalRef));
      const existing = model.routes.find((route) => modelRouteHasSlug(route, canonicalRef));
      if (existing && (!source || !nativeRoutingHides(source))) {
        return { instanceId: existing.source.instanceId, slug: existing.source.slug };
      }
      const native = model.routes.filter((route) => isOwnHarness(route.source));
      const route = defaultModelRoute({ ...model, routes: native });
      return route ? { instanceId: route.source.instanceId, slug: route.source.slug } : null;
    },
  };
}
