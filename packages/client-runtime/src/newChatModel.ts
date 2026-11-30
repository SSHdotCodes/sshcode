import {
  resolveProjectProviderInstanceEnabled,
  type ModelSelection,
  type ProjectId,
  type ServerConfig as T3ServerConfig,
} from "@t3tools/contracts";

export function findCatalogModel(
  provider: T3ServerConfig["providers"][number] | undefined,
  slug: string,
) {
  return provider?.models.find(
    (candidate) => candidate.slug === slug || candidate.aliases?.includes(slug),
  );
}

/**
 * `provider.enabled` reflects the machine plus any project's keep-alive
 * override, so it alone can't tell this project apart from one that merely
 * shares the instance. Settings carry the real per-project view the server
 * itself enforces, so a project with no override of its own must resolve
 * from there, not from a snapshot another project may be keeping alive.
 */
export function isProviderEnabledForProject(
  config: Pick<T3ServerConfig, "settings"> | null | undefined,
  provider:
    | { readonly instanceId: ModelSelection["instanceId"]; readonly enabled: boolean }
    | undefined,
  projectId: ProjectId | null,
): boolean {
  if (!provider) {
    return false;
  }
  return config?.settings
    ? resolveProjectProviderInstanceEnabled(config.settings, projectId, provider.instanceId)
    : provider.enabled;
}

/** Resolve each provider's effective `enabled` flag for `projectId`, matching server enforcement. */
export function resolveProvidersEnabledForProject(
  config: Pick<T3ServerConfig, "providers" | "settings"> | null | undefined,
  projectId: ProjectId | null,
): ReadonlyArray<T3ServerConfig["providers"][number]> {
  if (!config) {
    return [];
  }
  return config.providers.map((provider) => ({
    ...provider,
    enabled: isProviderEnabledForProject(config, provider, projectId),
  }));
}

/** Find the same model in the destination catalog before applying its option constraints. */
export function matchNewTaskModelOnComputer(
  config: Pick<T3ServerConfig, "providers" | "settings">,
  projectId: ProjectId,
  selection: ModelSelection,
  sourceDriver: string | null,
): ModelSelection | null {
  const match = (provider: T3ServerConfig["providers"][number]) => {
    if (
      (sourceDriver !== null && provider.driver !== sourceDriver) ||
      !isProviderEnabledForProject(config, provider, projectId) ||
      !provider.installed ||
      provider.auth.status === "unauthenticated" ||
      provider.availability === "unavailable"
    ) {
      return null;
    }
    const model = findCatalogModel(provider, selection.model);
    return model ? { provider, model } : null;
  };
  const exact = config.providers.find((provider) => provider.instanceId === selection.instanceId);
  let target = exact ? match(exact) : null;
  if (!target && sourceDriver !== null) {
    for (const provider of config.providers) {
      if (provider === exact) continue;
      target = match(provider);
      if (target) break;
    }
  }
  if (!target) return null;

  const descriptors = target.model.capabilities?.optionDescriptors ?? [];
  const options = selection.options?.filter(({ id, value }) =>
    descriptors.some(
      (descriptor) =>
        descriptor.id === id &&
        (descriptor.type === "boolean"
          ? typeof value === "boolean"
          : descriptor.options.some((choice) => choice.id === value)),
    ),
  );
  return {
    instanceId: target.provider.instanceId,
    model: target.model.slug,
    ...(options?.length ? { options } : {}),
  };
}

/** A model the owner starts chats with, and the harness of the account it ran on when known. */
export interface UsedModelChoice {
  readonly selection: ModelSelection;
  readonly driver: string | null;
}

/**
 * The first of the models the owner starts chats with that this computer can run now: where
 * a new chat goes when its own model is not set up here. An account the computer does not
 * have gives way to its account of the same harness.
 */
export function usedModelOnComputer(
  config: Pick<T3ServerConfig, "providers" | "settings">,
  projectId: ProjectId,
  used: ReadonlyArray<UsedModelChoice>,
): ModelSelection | null {
  for (const { selection, driver } of used) {
    const matched = matchNewTaskModelOnComputer(
      config,
      projectId,
      selection,
      driver ??
        config.providers.find((provider) => provider.instanceId === selection.instanceId)?.driver ??
        null,
    );
    if (matched) return matched;
  }
  return null;
}
