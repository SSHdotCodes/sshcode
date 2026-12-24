import type {
  HarnessDefaultsState,
  ServerProvider,
  ServerProviderModel,
  ModelSelection,
} from "@t3tools/contracts";
import {
  configuredModelEffort,
  effortModelKey,
  supportsDefaultChoice,
} from "@t3tools/shared/harnessDefaults";
import {
  getProviderOptionCurrentValue,
  isReasoningSelectDescriptor,
  RANKED_REASONING_EFFORTS,
} from "@t3tools/shared/model";
import {
  applyNativeModelDefaults,
  codexNativeEffort,
  resolveNativeModel,
  withDefaultChoice,
} from "./nativeModelDefaults.ts";

/** One key for a model under every route's name: Devin's `gpt-6-3-astra-medium` is `gpt-6.3-astra`. */
function releaseKey(slug: string): string {
  const name = slug
    .slice(slug.lastIndexOf("/") + 1)
    .toLowerCase()
    .replaceAll(".", "-");
  const cut = name.lastIndexOf("-");
  return RANKED_REASONING_EFFORTS.has(name.slice(cut + 1)) ? name.slice(0, cut) : name;
}

/**
 * The level the user runs a model at, for the plans that offer it under another name and have no
 * level of their own: the one picked for it, else what Codex or Claude Code is set to.
 */
function usualEfforts(
  providers: ReadonlyArray<ServerProvider>,
  state: HarnessDefaultsState,
): (
  model: ServerProviderModel,
  provider: ServerProvider,
) => ReturnType<typeof configuredModelEffort> {
  let levels: Map<string, { value: string; source: "personal" | "harness" }> | undefined;
  const read = () => {
    const found = new Map<string, { value: string; source: "personal" | "harness" }>();
    for (const home of providers) {
      if (home.driver !== "codex" && home.driver !== "claudeAgent") continue;
      for (const model of home.models) {
        const key = releaseKey(effortModelKey(model));
        const descriptor = model.capabilities?.optionDescriptors?.find(isReasoningSelectDescriptor);
        if (!descriptor || found.has(key)) continue;
        const value =
          configuredModelEffort(model, home.instanceId, state)?.value ??
          getProviderOptionCurrentValue(
            home.driver === "codex" ? codexNativeEffort(descriptor) : descriptor,
          );
        if (typeof value === "string") found.set(key, { value, source: "harness" });
      }
    }
    for (const [model, pick] of Object.entries(state.modelEfforts ?? {}))
      if (pick.value !== null)
        found.set(releaseKey(model), { value: pick.value, source: "personal" });
    return found;
  };
  return (model, provider) => {
    const own = configuredModelEffort(model, provider.instanceId, state);
    if (own || provider.driver === "codex" || provider.driver === "claudeAgent") return own;
    const descriptor = model.capabilities?.optionDescriptors?.find(isReasoningSelectDescriptor);
    if (!descriptor) return undefined;
    levels ??= read();
    const usual = levels.get(releaseKey(effortModelKey(model)));
    return usual &&
      RANKED_REASONING_EFFORTS.has(usual.value) &&
      supportsDefaultChoice(descriptor, usual.value)
      ? { id: descriptor.id, ...usual }
      : undefined;
  };
}

/** Project overrides onto the native snapshot. Resets always start from that untouched snapshot. */
export function applyHarnessDefaults(
  providers: ReadonlyArray<ServerProvider>,
  state: HarnessDefaultsState,
): ReadonlyArray<ServerProvider> {
  const usualEffort = usualEfforts(providers, state);
  return providers.map((provider) => {
    const nativeModel = provider.models.find((model) => model.isDefault) ?? provider.models[0];
    const nativeOptions: [string, string][] = [];
    const override = state.harnesses[provider.instanceId];
    const models = provider.models.map((model) => {
      const descriptors = model.capabilities?.optionDescriptors;
      if (!descriptors) return model;
      const effort = usualEffort(model, provider);
      return {
        ...model,
        capabilities: {
          ...model.capabilities,
          optionDescriptors: descriptors.map((raw) => {
            if (raw.type !== "select") return raw;
            const codexEffort = provider.driver === "codex" && raw.id === "reasoningEffort";
            const option = codexEffort ? codexNativeEffort(raw) : raw;
            const nativeValue =
              option.currentValue ?? option.options.find((choice) => choice.isDefault)?.id;
            if (model === nativeModel && nativeValue !== undefined)
              nativeOptions.push([option.id, nativeValue]);
            const native = nativeValue === undefined ? option : { ...option, nativeValue };
            const choice = effort?.id === option.id ? effort : undefined;
            const fallback = override?.options?.[option.id];
            const resolved = withDefaultChoice(native, choice?.value ?? fallback);
            if (resolved.type !== "select") return resolved;
            if (choice)
              return {
                ...resolved,
                effortSource: choice.source,
                ...(choice.source === "personal" && supportsDefaultChoice(option, fallback)
                  ? { harnessValue: fallback }
                  : {}),
              };
            // Even a catalog fallback must displace old Codex modes in device memory.
            return codexEffort ||
              (isReasoningSelectDescriptor(option) && state.modelEfforts?.[effortModelKey(model)])
              ? { ...resolved, effortSource: "native" as const }
              : resolved;
          }),
        },
      };
    });
    return {
      ...provider,
      ...(nativeModel
        ? {
            nativeModelDefaults: {
              model: nativeModel.slug,
              options: Object.fromEntries(nativeOptions),
            },
          }
        : {}),
      ...(state.defaultHarness === provider.instanceId ? { isHarnessDefault: true } : {}),
      // The input already has native defaults applied. Unknown choices leave them intact.
      models: applyNativeModelDefaults(models, {
        model: provider.models.some((model) => model.slug === override?.model)
          ? override?.model
          : undefined,
      }),
    };
  });
}

/** Null means the model offers only opt-in modes and the owner hasn't chosen one. */
export function resolveTurnModelSelection(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
  defaults: HarnessDefaultsState,
): ModelSelection | null {
  const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
  if (!provider) return selection;
  const model =
    provider.models.find((row) => row.slug === selection.model) ??
    resolveNativeModel(provider.models, selection.model);
  if (!model) return selection;
  const descriptor = model.capabilities?.optionDescriptors?.find(isReasoningSelectDescriptor);
  if (!descriptor || selection.options?.some((option) => option.id === descriptor.id))
    return selection;
  const id = descriptor.id;
  // Send the projected fallback too. Omitting it would let Codex restore
  // its own special mode, or a resumed session retain the previous level.
  const codexEffort = provider.driver === "codex" && id === "reasoningEffort";
  const sendNative = codexEffort || provider.driver === "claudeAgent";
  const value =
    usualEfforts(providers, defaults)(model, provider)?.value ??
    (sendNative
      ? getProviderOptionCurrentValue(codexEffort ? codexNativeEffort(descriptor) : descriptor)
      : undefined);
  if (codexEffort && descriptor.options.length > 0 && value === undefined) return null;
  return typeof value === "string"
    ? { ...selection, options: [...(selection.options ?? []), { id, value }] }
    : selection;
}
