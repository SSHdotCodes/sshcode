import {
  findCatalogModel,
  matchNewTaskModelOnComputer,
  resolveProvidersEnabledForProject,
  usedModelOnComputer,
  type UsedModelChoice,
} from "@t3tools/client-runtime/new-chat-model";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  ProviderInstanceId,
  type EnvironmentId,
  type HarnessDefaultsState,
  type ModelSelection,
  type ServerConfig,
} from "@t3tools/contracts";
import { usedModels } from "@t3tools/shared/continueOnModel";
import { formatModelSlugName } from "@t3tools/shared/model";
import {
  resolveNewChatModelSelection,
  resolveProjectSettings,
} from "@t3tools/shared/projectSettings";
import { getTriggerDisplayModelName } from "./providerIconUtils";

export function draftComputerModelLabel(
  config: Pick<ServerConfig, "providers"> | null,
  selection: ModelSelection,
): string {
  const provider = config?.providers.find(({ instanceId }) => instanceId === selection.instanceId);
  const model = findCatalogModel(provider, selection.model);
  return model ? getTriggerDisplayModelName(model) : formatModelSlugName(selection.model);
}

/**
 * The models the owner starts chats with, on any computer, most used first. Each carries the
 * harness of the account it ran on, read from that chat's own computer.
 */
export function draftComputerUsedModels(
  chats: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly source: { readonly createdBy: string };
    readonly createdAt: string;
    readonly modelSelection: ModelSelection;
  }>,
  configs: ReadonlyMap<EnvironmentId, Pick<ServerConfig, "providers">>,
  now: number,
): ReadonlyArray<UsedModelChoice> {
  const drivers = new Map<string, string>();
  for (const chat of chats) {
    const id = chat.modelSelection.instanceId;
    if (drivers.has(id)) continue;
    const driver = configs
      .get(chat.environmentId)
      ?.providers.find((provider) => provider.instanceId === id)?.driver;
    if (driver !== undefined) drivers.set(id, driver);
  }
  return usedModels(
    chats.map((chat) => ({
      createdBy: chat.source.createdBy,
      createdAt: Date.parse(chat.createdAt),
      modelSelection: chat.modelSelection,
    })),
    now,
  ).map((entry) => ({
    selection: {
      instanceId: ProviderInstanceId.make(entry.instanceId),
      model: entry.model,
      ...(entry.options ? { options: entry.options } : {}),
    },
    driver: drivers.get(entry.instanceId) ?? null,
  }));
}

export function resolveDraftComputerModel(
  config: Pick<ServerConfig, "providers" | "settings">,
  project: Pick<EnvironmentProject, "id" | "defaultModelSelection">,
  selection: ModelSelection,
  sourceDriver: string | null,
  harnessDefaults: HarnessDefaultsState | null,
  /** From `draftComputerUsedModels`: tried before the computer's own default. */
  used: ReadonlyArray<UsedModelChoice> = [],
) {
  const matched = matchNewTaskModelOnComputer(config, project.id, selection, sourceDriver);
  if (matched) return { kind: "matched" as const, selection: matched };

  const usual = usedModelOnComputer(config, project.id, used);
  if (usual) return { kind: "fallback" as const, selection: usual };

  const providers = resolveProvidersEnabledForProject(config, project.id);
  const projectDefault = resolveProjectSettings(config.settings, project.id, project).settings
    .defaultModelSelection;
  const fallback = resolveNewChatModelSelection({
    providers,
    harnessDefaults,
    fallbackSelection: projectDefault,
  });
  return { kind: "fallback" as const, selection: fallback };
}

export interface DraftComputerModelFallback {
  readonly environmentId: EnvironmentId;
  readonly computerLabel: string;
  readonly modelLabel: string;
  readonly fallbackLabel: string;
  readonly selection: ModelSelection;
}

export function draftComputerModelFallbackMessage(
  fallback: DraftComputerModelFallback | null,
  environmentId: EnvironmentId,
  selection: ModelSelection | null,
): string | null {
  if (
    fallback?.environmentId !== environmentId ||
    fallback.selection.instanceId !== selection?.instanceId ||
    fallback.selection.model !== selection.model
  ) {
    return null;
  }
  return `${fallback.modelLabel} isn't set up on ${fallback.computerLabel}. Using ${fallback.fallbackLabel}.`;
}
