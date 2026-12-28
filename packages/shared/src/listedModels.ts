import type { ModelSelection, ProjectId, ServerProvider, ServerSettings } from "@t3tools/contracts";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts";
import { readCustomModelEntries } from "./model.ts";

export interface ModelListSource {
  readonly settings: Pick<
    ServerSettings,
    "providerInstances" | "projectSettingsOverrides" | "providerModelPreferences"
  >;
  readonly providers: ReadonlyArray<ServerProvider>;
}

/** A saved selection can name a model by an alias, such as Antigravity's default. */
export function findProviderModel(provider: ServerProvider, model: string) {
  return (
    provider.models.find((candidate) => candidate.slug === model) ??
    provider.models.find((candidate) => candidate.aliases?.includes(model))
  );
}

/** Custom models stay visible even when listed as hidden. */
export function isModelHidden(
  settings: Pick<ServerSettings, "providerInstances" | "providerModelPreferences">,
  provider: ServerProvider,
  model: string,
): boolean {
  const known = findProviderModel(provider, model);
  const hidden = settings.providerModelPreferences?.[provider.instanceId]?.hiddenModels;
  if (!hidden?.includes(known?.slug ?? model)) return false;
  if (known) return !known.isCustom;
  // A custom model can be saved before it appears in the provider's next snapshot.
  const config = settings.providerInstances?.[provider.instanceId]?.config;
  return !(
    config &&
    typeof config === "object" &&
    "customModels" in config &&
    readCustomModelEntries(config.customModels).some((entry) => entry.slug === model)
  );
}

export function isProviderRunnable(
  settings: Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">,
  projectId: ProjectId | null,
  provider: ServerProvider,
): boolean {
  return (
    provider.enabled &&
    provider.status === "ready" &&
    resolveProjectProviderInstanceEnabled(settings, projectId, provider.instanceId) &&
    provider.installed &&
    provider.auth.status !== "unauthenticated" &&
    provider.availability !== "unavailable"
  );
}

/** The first model the picker lists, a provider's default first; `preferred` is tried before the rest. */
export function firstListedModel(
  source: ModelListSource,
  projectId: ProjectId | null,
  preferred: ModelSelection["instanceId"] | null,
): ModelSelection | null {
  const { settings, providers } = source;
  const listed = providers
    .filter((provider) => isProviderRunnable(settings, projectId, provider))
    .flatMap((provider) => {
      const preferences = settings.providerModelPreferences?.[provider.instanceId];
      const hidden = new Set(preferences?.hiddenModels ?? []);
      const order = new Map((preferences?.modelOrder ?? []).map((slug, index) => [slug, index]));
      return provider.models
        .filter((model) => !model.isLegacy && (model.isCustom || !hidden.has(model.slug)))
        .sort((a, b) => (order.get(a.slug) ?? Infinity) - (order.get(b.slug) ?? Infinity))
        .map((model) => ({ instanceId: provider.instanceId, model }));
    });
  const samePreferred = listed.filter(({ instanceId }) => instanceId === preferred);
  const candidates = samePreferred.length > 0 ? samePreferred : listed;
  const first = candidates.find(({ model }) => model.isDefault) ?? candidates[0];
  return first ? { instanceId: first.instanceId, model: first.model.slug } : null;
}

/** Fast check before reading providers when a selection's provider has no hidden models. */
export function selectionMayBeHidden(
  settings: Pick<ServerSettings, "providerModelPreferences">,
  selection: ModelSelection | null | undefined,
): boolean {
  return (
    selection != null &&
    (settings.providerModelPreferences?.[selection.instanceId]?.hiddenModels?.length ?? 0) > 0
  );
}

/** A saved default as it stands, or a model that is still shown when the user hid it. */
export function replaceHiddenModel(
  source: ModelListSource,
  projectId: ProjectId | null,
  selection: ModelSelection | null,
): ModelSelection | null {
  const provider = source.providers.find(
    (candidate) => candidate.instanceId === selection?.instanceId,
  );
  return selection && provider && isModelHidden(source.settings, provider, selection.model)
    ? firstListedModel(source, projectId, provider.instanceId)
    : selection;
}
