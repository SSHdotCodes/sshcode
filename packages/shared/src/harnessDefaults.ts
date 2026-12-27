import type {
  HarnessDefaultsPatch,
  HarnessDefaultsState,
  PersonalEffort,
  OrchestrationV2ThreadShell,
  ModelPickerChoice,
  ServerProvider,
  ServerProviderModel,
  ProviderInstanceId,
  ProviderDriverKind,
  ProviderOptionDescriptor,
  ProviderOptionSelection,
} from "@t3tools/contracts";
import { isHelperThreadId } from "@t3tools/contracts";
import { isReasoningOptionId, isReasoningSelectDescriptor } from "./model.ts";

export function patchHarnessDefaults(
  current: HarnessDefaultsState,
  patch: HarnessDefaultsPatch,
): HarnessDefaultsState {
  const next = { ...current, harnesses: { ...current.harnesses } };
  if (patch.defaultHarness === null) delete next.defaultHarness;
  else if (patch.defaultHarness !== undefined) next.defaultHarness = patch.defaultHarness;
  for (const id of Object.keys(patch.harnesses ?? {}) as ProviderInstanceId[]) {
    const entry = patch.harnesses?.[id];
    if (entry === undefined) continue;
    if (entry === null) {
      delete next.harnesses[id];
      continue;
    }
    const value = { ...next.harnesses[id] };
    if (entry.model === null) delete value.model;
    else if (entry.model !== undefined) value.model = entry.model;
    const options = { ...value.options };
    for (const [key, option] of Object.entries(entry.options ?? {})) {
      if (option === null) delete options[key];
      else options[key] = option;
    }
    if (Object.keys(options).length > 0) value.options = options;
    else delete value.options;
    if (value.model === undefined && value.options === undefined) delete next.harnesses[id];
    else next.harnesses[id] = value;
  }
  return next;
}

export function availableDefaultHarnesses(providers: ReadonlyArray<ServerProvider>) {
  return providers.filter(
    (provider) =>
      provider.enabled &&
      provider.installed &&
      provider.availability !== "unavailable" &&
      provider.models.length > 0,
  );
}

/**
 * The harnesses a new chat can start on right now: the ones offered as defaults, minus any
 * that is signed out. Settings still lists a signed-out harness so it can be chosen and
 * signed in; a new chat never lands on it by itself.
 */
export function startableHarnesses(providers: ReadonlyArray<ServerProvider>) {
  return availableDefaultHarnesses(providers).filter(
    (provider) => provider.auth?.status !== "unauthenticated",
  );
}

/** Shared settings rows keep native labels and invalid-choice feedback consistent on both clients. */
export function harnessDefaultsControls(provider: ServerProvider, state: HarnessDefaultsState) {
  const override = state.harnesses[provider.instanceId];
  const native = provider.nativeModelDefaults;
  const model =
    provider.models.find((entry) => entry.slug === override?.model) ??
    provider.models.find((entry) => entry.isDefault) ??
    provider.models[0];
  const nativeModel = provider.models.find((entry) => entry.slug === native?.model);
  const warnings: string[] = [];
  if (override?.model && !provider.models.some((entry) => entry.slug === override.model)) {
    warnings.push(`Model "${override.model}" is unavailable; using harness config.`);
  }
  const options = (model?.capabilities?.optionDescriptors ?? []).filter(
    (entry) => entry.type === "select",
  );
  for (const [id, value] of Object.entries(override?.options ?? {})) {
    if (
      !options.some(
        (entry) => entry.id === id && entry.options.some((choice) => choice.id === value),
      )
    ) {
      warnings.push(
        `Option "${id}: ${value}" is unavailable for this model; using harness config.`,
      );
    }
  }
  return {
    override,
    model,
    nativeModelLabel: nativeModel?.name ?? native?.model ?? "Catalog default",
    options,
    warnings,
  };
}

/** Different accounts share an exact catalog id. Local quants and harness
 * keys point at the same release id, even when the available quant changes. */
export function effortModelKey(model: ServerProviderModel) {
  return model.aliasFor ?? model.slug;
}

export function mergeModelEfforts(
  current: HarnessDefaultsState,
  incoming: Readonly<Record<string, PersonalEffort>> | undefined,
  now: number,
): HarnessDefaultsState {
  let next: Record<string, PersonalEffort> | undefined;
  for (const [model, choice] of Object.entries(incoming ?? {})) {
    const previous = current.modelEfforts?.[model];
    if (choice.pickedAt > now + 300_000 || (previous && previous.pickedAt >= choice.pickedAt))
      continue;
    next ??= { ...current.modelEfforts };
    next[model] = choice;
  }
  return next ? { ...current, modelEfforts: next } : current;
}

/** Automatic, agent-created and imported chats can have no parent too, and the
 * app's own Overview and model manager chats are created from the owner's client.
 * Clients keep these edits out of device memory. The server checks again
 * against the committed shell before accepting a picker action. */
export function isPersonalPickerThread(
  thread:
    | Pick<
        OrchestrationV2ThreadShell,
        "id" | "createdBy" | "creationSource" | "lineage" | "historyOrigin" | "createdChatPreview"
      >
    | undefined
    | null,
) {
  return (
    thread?.createdBy === "user" &&
    (thread.creationSource === "web" || thread.creationSource === "mobile") &&
    thread.createdChatPreview === undefined &&
    !thread.historyOrigin &&
    thread.lineage.parentThreadId === null &&
    !thread.lineage.parentEnvironmentId &&
    thread.lineage.relationshipToParent === null &&
    thread.id === thread.lineage.rootThreadId &&
    !isHelperThreadId(thread.id)
  );
}

/** Only a tap on the reasoning control can supply this receipt. In
 * particular, saving speed or switching account can carry effort options. */
export function effortPicked(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
  change: ProviderOptionSelection | undefined,
  pickedAt: number,
): ModelPickerChoice["effort"] {
  if (!change || typeof change.value !== "string") return;
  const descriptor = descriptors?.find((option) => option.id === change.id);
  if (
    !descriptor ||
    !isReasoningSelectDescriptor(descriptor) ||
    descriptor.promptInjectedValues?.includes(change.value) ||
    (change.value !== "" && !supportsDefaultChoice(descriptor, change.value))
  )
    return;
  return { id: change.id, value: change.value || null, pickedAt };
}

export function draftPickerChoice(
  current: ModelPickerChoice | undefined,
  picked: ModelPickerChoice,
): ModelPickerChoice {
  return current?.model === picked.model ? { ...current, ...picked } : picked;
}

/** A device cache can predate a pick on another computer. Its speed and
 * other options are still useful; defer configured effort to the server. */
export function rememberedOptionsForModel(
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
  saved: ReadonlyArray<ProviderOptionSelection> | undefined,
) {
  const effort = descriptors?.find((d) => d.type === "select" && d.effortSource);
  return effort && saved?.some((option) => option.id === effort.id)
    ? saved.filter((option) => option.id !== effort.id)
    : saved;
}

/** Match the exact select announced by this model. ACP ids can be opaque. */
export function turnEffortOptionId(driver: ProviderDriverKind, model?: ServerProviderModel) {
  return (
    model?.capabilities?.optionDescriptors?.find(isReasoningSelectDescriptor)?.id ??
    (driver === "codex"
      ? "reasoningEffort"
      : driver === "claudeAgent"
        ? "effort"
        : driver === "antigravity"
          ? "thought_level"
          : undefined)
  );
}

export function configuredModelEffort(
  model: ServerProviderModel,
  instanceId: ProviderInstanceId,
  state: HarnessDefaultsState,
) {
  const descriptor = model.capabilities?.optionDescriptors?.find(isReasoningSelectDescriptor);
  if (!descriptor) return;
  const id = descriptor.id;
  const pick = state.modelEfforts?.[effortModelKey(model)]?.value;
  if (supportsDefaultChoice(descriptor, pick))
    return { id, value: pick, source: "personal" as const };
  const fallback = state.harnesses[instanceId]?.options?.[id];
  return supportsDefaultChoice(descriptor, fallback)
    ? { id, value: fallback, source: "harness" as const }
    : undefined;
}

/** A configured default applies only to models that advertise that exact choice. */
export function supportsDefaultChoice(
  descriptor: ProviderOptionDescriptor | undefined,
  value: unknown,
): value is string {
  return (
    descriptor?.type === "select" &&
    typeof value === "string" &&
    descriptor.options.some((choice) => choice.id === value)
  );
}

/** Settings needs the full catalog defaults. When seeding a chat, keep only explicit effort. */
export function defaultModelOptions(
  model: ServerProviderModel,
  driver?: ProviderDriverKind,
  saved?: ReadonlyArray<ProviderOptionSelection>,
) {
  const deferred =
    driver === "codex" || driver === "claudeAgent" ? turnEffortOptionId(driver) : undefined;
  return (model.capabilities?.optionDescriptors ?? []).flatMap((descriptor) => {
    if (descriptor.type !== "select") return [];
    if (driver && descriptor.effortSource) return [];
    if (descriptor.id === deferred) {
      const value = saved?.find((option) => option.id === descriptor.id)?.value;
      return supportsDefaultChoice(descriptor, value) ? [{ id: descriptor.id, value }] : [];
    }
    const value =
      descriptor.currentValue ?? descriptor.options.find((choice) => choice.isDefault)?.id;
    return value === undefined ? [] : [{ id: descriptor.id, value }];
  });
}

/** Leave omitted effort for turn start. Freeze the other displayed selects and Fast off for delivery. */
export function withDefaultSelectOptions(
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
  selections: ReadonlyArray<ProviderOptionSelection> | null | undefined,
): ReadonlyArray<ProviderOptionSelection> {
  const explicit = new Set(selections?.map((selection) => selection.id));
  return [
    ...(selections ?? []),
    ...descriptors.flatMap<ProviderOptionSelection>((descriptor) => {
      if (explicit.has(descriptor.id)) return [];
      // Some ACP sessions keep Fast on across model changes unless sent an explicit off.
      if (descriptor.type === "boolean")
        return descriptor.id === "fast" && descriptor.currentValue === false
          ? [{ id: descriptor.id, value: false }]
          : [];
      if (descriptor.role === "reasoning" || isReasoningOptionId(descriptor.id)) return [];
      const value =
        descriptor.currentValue ?? descriptor.options.find((choice) => choice.isDefault)?.id;
      return value === undefined ? [] : [{ id: descriptor.id, value }];
    }),
  ];
}

/** What a harness's folded row says: "Last used", or the choices pinned for new chats. */
export function harnessDefaultsSummary(
  controls: ReturnType<typeof harnessDefaultsControls>,
): string {
  const override = controls.override;
  if (!override) return "Last used";
  const parts: string[] = [];
  if (override.model) {
    parts.push(controls.model?.slug === override.model ? controls.model.name : override.model);
  }
  for (const option of controls.options) {
    const value = override.options?.[option.id];
    if (value === undefined || value === null) continue;
    parts.push(option.options.find((choice) => choice.id === value)?.label ?? String(value));
  }
  return parts.length > 0 ? parts.join(" · ") : "Last used";
}

export const desktopPluginReasons = {
  browser: {
    label: "Browser",
    reason: "Uses the Mac app’s embedded tabs. SSHCode’s own browser works on Linux.",
  },
  "codex-app-tools": {
    label: "Codex App Tools",
    reason: "Needs a private connection to the running Mac desktop app.",
  },
  "computer-use": { label: "Computer Use", reason: "Controls apps through macOS Accessibility." },
  messages: {
    label: "Messages",
    reason: "Reads and sends through Apple’s Messages app on the Mac.",
  },
  "unified-computer-use": {
    label: "Unified Computer Use",
    reason: "Uses the automation runtime and local connection inside ChatGPT.app.",
  },
} as const satisfies Record<
  NonNullable<ServerProvider["desktopPlugins"]>[number],
  { label: string; reason: string }
>;

/** Desktop plugins with the matching entry enabled, never a cache folder guess. */
export function enabledDesktopPlugins(plugins: unknown) {
  const enabled: NonNullable<ServerProvider["desktopPlugins"]>[number][] = [];
  if (!plugins || typeof plugins !== "object" || Array.isArray(plugins)) return enabled;
  for (const name of Object.keys(desktopPluginReasons) as Array<
    keyof typeof desktopPluginReasons
  >) {
    const key = name + "@openai-bundled";
    if (!Object.hasOwn(plugins, key)) continue;
    const entry = (plugins as Record<string, unknown>)[key];
    if (entry && typeof entry === "object" && "enabled" in entry && entry.enabled === true)
      enabled.push(name);
  }
  return enabled;
}
