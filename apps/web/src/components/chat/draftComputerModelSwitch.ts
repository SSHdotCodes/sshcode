import { findCatalogModel } from "@t3tools/client-runtime/new-chat-model";
import type { EnvironmentId, ModelSelection, ServerConfig } from "@t3tools/contracts";
import { formatModelSlugName } from "@t3tools/shared/model";
import { getTriggerDisplayModelName } from "./providerIconUtils";

export function draftComputerModelLabel(
  config: Pick<ServerConfig, "providers"> | null,
  selection: ModelSelection,
): string {
  const provider = config?.providers.find(({ instanceId }) => instanceId === selection.instanceId);
  const model = findCatalogModel(provider, selection.model);
  return model ? getTriggerDisplayModelName(model) : formatModelSlugName(selection.model);
}

export {
  draftComputerUsedModels,
  resolveDraftComputerModel,
} from "@t3tools/client-runtime/new-chat-model";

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
