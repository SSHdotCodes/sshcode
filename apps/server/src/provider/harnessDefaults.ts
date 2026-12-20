import type { HarnessDefaultsState, ServerProvider, ModelSelection } from "@t3tools/contracts";
import {
  defaultModelOptions,
  configuredModelEffort,
  effortModelKey,
  supportsDefaultChoice,
} from "@t3tools/shared/harnessDefaults";
import { getProviderOptionCurrentValue, isReasoningSelectDescriptor } from "@t3tools/shared/model";
import {
  applyNativeModelDefaults,
  resolveNativeModel,
  withDefaultChoice,
} from "./nativeModelDefaults.ts";

/** Project overrides onto the native snapshot. Resets always start from that untouched snapshot. */
export function applyHarnessDefaults(
  providers: ReadonlyArray<ServerProvider>,
  state: HarnessDefaultsState,
): ReadonlyArray<ServerProvider> {
  return providers.map((provider) => {
    const nativeModel = provider.models.find((model) => model.isDefault) ?? provider.models[0];
    const nativeModelDefaults = nativeModel
      ? {
          model: nativeModel.slug,
          options: Object.fromEntries(
            defaultModelOptions(nativeModel).map((option) => [option.id, option.value]),
          ),
        }
      : {};
    const override = state.harnesses[provider.instanceId];
    const models = provider.models.map((model) => {
      const descriptors = model.capabilities?.optionDescriptors;
      if (!descriptors) return model;
      const effort = configuredModelEffort(model, provider.instanceId, state);
      return {
        ...model,
        capabilities: {
          ...model.capabilities,
          optionDescriptors: descriptors.map((option) => {
            if (option.type !== "select") return option;
            const nativeValue =
              option.currentValue ?? option.options.find((choice) => choice.isDefault)?.id;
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
            // A reset or unsupported choice still supersedes a stale device cache.
            return isReasoningSelectDescriptor(option) &&
              state.modelEfforts?.[effortModelKey(model)]
              ? { ...resolved, effortSource: "native" as const }
              : resolved;
          }),
        },
      };
    });
    return {
      ...provider,
      ...(nativeModel ? { nativeModelDefaults } : {}),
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

/** Resolve only this turn's effort against the same native snapshot the clients see. */
export function resolveTurnModelSelection(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
  defaults: HarnessDefaultsState,
): ModelSelection {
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
  // Never replace an explicit choice. Claude needs an explicit native
  // level as well because its SDK otherwise uses the bundled catalog.
  const value =
    configuredModelEffort(model, provider.instanceId, defaults)?.value ??
    (provider.driver === "claudeAgent" ? getProviderOptionCurrentValue(descriptor) : undefined);
  return typeof value === "string"
    ? { ...selection, options: [...(selection.options ?? []), { id, value }] }
    : selection;
}
