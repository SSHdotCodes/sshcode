import {
  findCatalogModel,
  matchNewTaskModelOnComputer,
  resolveProvidersEnabledForProject,
} from "@t3tools/client-runtime/new-chat-model";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type {
  EnvironmentId,
  HarnessDefaultsState,
  ModelSelection,
  ServerConfig,
} from "@t3tools/contracts";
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

export function resolveDraftComputerModel(
  config: Pick<ServerConfig, "providers" | "settings">,
  project: Pick<EnvironmentProject, "id" | "defaultModelSelection">,
  selection: ModelSelection,
  sourceDriver: string | null,
  harnessDefaults: HarnessDefaultsState | null,
) {
  const matched = matchNewTaskModelOnComputer(config, project.id, selection, sourceDriver);
  if (matched) return { kind: "matched" as const, selection: matched };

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
