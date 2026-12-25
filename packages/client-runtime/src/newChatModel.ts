import {
  resolveProjectProviderInstanceEnabled,
  ProviderInstanceId,
  type EnvironmentId,
  type HarnessDefaultsState,
  type ModelSelection,
  type ProjectId,
  type ServerConfig as T3ServerConfig,
} from "@t3tools/contracts";
import {
  resolveNewChatModelSelection,
  resolveProjectSettings,
} from "@t3tools/shared/projectSettings";

import { usedModels } from "@t3tools/shared/continueOnModel";
import { rememberedOptionsForModel } from "@t3tools/shared/harnessDefaults";

export function findCatalogModel(
  provider: Pick<T3ServerConfig["providers"][number], "models"> | undefined,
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
  projectId: ProjectId | null,
  selection: ModelSelection,
  sourceDriver: string | null,
  source: "draft" | "history" = "draft",
): ModelSelection | null {
  const match = (provider: T3ServerConfig["providers"][number]) => {
    if (
      (sourceDriver !== null && provider.driver !== sourceDriver) ||
      !isProviderEnabledForProject(config, provider, projectId) ||
      !provider.installed ||
      provider.auth.status === "unauthenticated" ||
      provider.availability === "unavailable" ||
      // A draft's own model stays chosen, with the reason beside it. A usual one has to start.
      (source === "history" && provider.status === "error" && provider.refreshing !== true)
    ) {
      return null;
    }
    const model = findCatalogModel(provider, selection.model);
    // The provider refused this model on this account: the first message would fail.
    return model && model.unavailableReason === undefined ? { provider, model } : null;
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
  // A draft can carry an explicit choice. A different chat's effort is
  // only history, and must yield to the destination's projected default.
  const selected =
    source === "history"
      ? rememberedOptionsForModel(descriptors, selection.options)
      : selection.options;
  const options = selected?.filter(({ id, value }) =>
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
  projectId: ProjectId | null,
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
      "history",
    );
    if (matched) return matched;
  }
  return null;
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
  configs: ReadonlyMap<EnvironmentId, Pick<T3ServerConfig, "providers">>,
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
  config: Pick<T3ServerConfig, "providers" | "settings">,
  project: { readonly id: ProjectId; readonly defaultModelSelection: ModelSelection | null } | null,
  selection: ModelSelection,
  sourceDriver: string | null,
  harnessDefaults: HarnessDefaultsState | null,
  used: ReadonlyArray<UsedModelChoice> = [],
) {
  const projectId = project?.id ?? null;
  const matched = matchNewTaskModelOnComputer(config, projectId, selection, sourceDriver);
  if (matched) return { kind: "matched" as const, selection: matched };

  const usual = usedModelOnComputer(config, projectId, used);
  if (usual) return { kind: "fallback" as const, selection: usual };

  const providers = resolveProvidersEnabledForProject(config, projectId);
  const projectDefault = resolveProjectSettings(config.settings, projectId, project).settings
    .defaultModelSelection;
  return {
    kind: "fallback" as const,
    selection: resolveNewChatModelSelection({
      providers,
      harnessDefaults,
      fallbackSelection: projectDefault,
    }),
  };
}
