import { modelFamilySupersessions, modelRankingSelectionKey } from "@t3tools/shared/modelRankings";
import {
  rankComposerModelRoutes,
  type ComposerModelCatalogInput,
} from "@t3tools/client-runtime/composerModelMentions";
import type { ServerSettings, ProviderInstanceId } from "@t3tools/contracts";

import { readModelRouteMemory } from "../../modelRouteMemory";
import { isProviderInstancePickerReady, type ProviderInstanceEntry } from "../../providerInstances";
import type { ComposerCommandItem } from "./ComposerCommandMenu";
import { getDisplayModelName, type ModelEsque } from "./providerIconUtils";

type ComposerModelItem = Extract<ComposerCommandItem, { type: "model" }>;

type ComposerModelMentionProvider = Pick<
  ProviderInstanceEntry,
  | "instanceId"
  | "driverKind"
  | "displayName"
  | "acpRegistryAgentId"
  | "acpRegistryIconUrl"
  | "enabled"
  | "isAvailable"
  | "status"
  | "snapshot"
>;

export function matchComposerModelItems(input: {
  readonly instanceEntries: ReadonlyArray<ComposerModelMentionProvider>;
  readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  readonly query: string;
  readonly modelPreferences?: ServerSettings["providerModelPreferences"];
  readonly catalogInput?: ComposerModelCatalogInput;
}): ComposerModelItem[] {
  if (!input.query.trim()) return [];
  const providers = input.instanceEntries.map((entry) => entry.snapshot);
  const superseded = modelFamilySupersessions(providers);
  const candidates: Array<{ entry: ComposerModelMentionProvider; option: ModelEsque }> = [];
  for (const entry of input.instanceEntries) {
    if (!isProviderInstancePickerReady(entry)) continue;
    const options = input.modelOptionsByInstance.get(entry.instanceId) ?? [];
    for (const option of options) {
      // The picker hides legacy models by default; skip them so they don't fill the result cap.
      if (
        input.modelPreferences?.[entry.instanceId]?.hiddenModels?.includes(option.slug) ||
        option.isLegacy ||
        option.isUnavailable ||
        superseded.has(
          modelRankingSelectionKey({ instanceId: entry.instanceId, model: option.slug }),
        ) ||
        option.supersededBy
      )
        continue;
      candidates.push({ entry, option });
    }
  }

  return rankComposerModelRoutes(
    candidates.map(({ entry, option }) => ({
      instanceId: entry.instanceId,
      driver: entry.driverKind,
      instanceName: entry.displayName,
      slug: option.slug,
      name: option.name,
      shortName: option.shortName,
      subProvider: option.subProvider,
      family: entry.snapshot.models.find((model) => model.slug === option.slug)?.family,
      isLegacy: option.isLegacy,
      entry,
      option,
    })),
    input.query,
    { ...input.catalogInput, providers, now: Date.now() },
    readModelRouteMemory,
  ).map(({ source: { entry, option }, description }) => ({
    id: `model:${entry.instanceId}:${option.slug}`,
    type: "model",
    instanceId: entry.instanceId,
    model: option.slug,
    driverKind: entry.driverKind,
    providerDisplayName: entry.displayName,
    acpRegistryAgentId: entry.acpRegistryAgentId,
    acpRegistryIconUrl: entry.acpRegistryIconUrl,
    label: getDisplayModelName(option),
    description,
  }));
}
