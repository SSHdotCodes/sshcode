import {
  activeProviderFailure,
  rememberedAccountFailure,
  type ModelSelection,
  type ProjectId,
  type ProviderInstanceId,
  type ProviderInteractionMode,
  type ProviderOptionSelection,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import type { UnifiedSettings } from "@t3tools/contracts/settings";
import {
  accountAcceptsModel,
  afterReset,
  usageWindowsForModel,
} from "@t3tools/shared/accountBalance";
import { isUsageWindowLimited } from "@t3tools/shared/usageLimits";
import { continueOnOtherPlan } from "@t3tools/client-runtime/plan-tip";
import {
  CONTINUE_ON_CHOICES,
  type ContinueOnHistoryEntry,
  continueOnProviders,
  usedModels,
} from "@t3tools/shared/continueOnModel";
import { defaultModelOptions, rememberedOptionsForModel } from "@t3tools/shared/harnessDefaults";
import { createModelSelection } from "@t3tools/shared/model";

import { getComposerProviderState } from "./composerProviderState";
import { getAppModelOptionsForInstance } from "../../modelSelection";
import {
  type ProviderInstanceEntry,
  deriveProviderInstanceEntries,
  isProviderInstancePickerReady,
} from "../../providerInstances";

/** A model the chat can continue on after its own model stopped. */
export interface ContinueCandidate {
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
  /** "Opus 5.5" style; the provider when the model has no name of its own. */
  readonly label: string;
  readonly providerLabel: string;
  /** The options the owner most often runs this model with, when history named it. */
  readonly options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>;
  /** The chat's own model on the user's other plan; the chat's options carry over. */
  readonly otherPlan?: true;
}

/** Check the account and this exact model before suggesting it from history or defaults. */
export function canSuggestModel(provider: ServerProvider, model: ServerProviderModel, now: number) {
  return (
    !model.isLegacy &&
    !model.unavailableReason &&
    !activeProviderFailure(provider, now, model.slug) &&
    !rememberedAccountFailure(provider, model.slug) &&
    !usageWindowsForModel(provider, model.slug).some((window) =>
      isUsageWindowLimited(afterReset(window, now)),
    )
  );
}

/**
 * The models a stopped chat can continue on. First the chat's own model on the user's other
 * plan, when this plan is out of room and that one is not. Then the models the owner starts
 * chats with, most used first; with no chat history to go by, each other ready provider's
 * default model, strongest harness first.
 */
export function continueOnModelCandidates(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: UnifiedSettings;
  readonly projectId?: ProjectId | null;
  readonly failedInstanceId: ProviderInstanceId | null;
  /** The stopped chat's model and options. */
  readonly failedModel?: string | null;
  readonly failedOptions?: ContinueCandidate["options"];
  readonly history?: ReadonlyArray<ContinueOnHistoryEntry>;
  readonly now?: number;
}): ContinueCandidate[] {
  const now = input.now ?? Date.now();
  const accepts = accountAcceptsModel(input.settings, input.projectId ?? null);
  const providers = input.providers.map((provider) => ({
    ...provider,
    models: provider.models.filter((model) => accepts(provider, model.slug)),
  }));
  const ready = deriveProviderInstanceEntries(providers)
    .filter(isProviderInstancePickerReady)
    .map((entry) => ({
      entry,
      instanceId: entry.instanceId,
      driver: entry.driverKind,
      // Only block the whole account for a failure that still applies to every model.
      recentFailure:
        activeProviderFailure(entry.snapshot, now) ??
        rememberedAccountFailure(entry.snapshot) ??
        undefined,
    }));
  const allowed = continueOnProviders(ready, input.failedInstanceId);
  const failedModel = input.failedModel ?? null;
  const plan =
    input.failedInstanceId !== null && failedModel !== null
      ? continueOnOtherPlan(
          input.settings.balanceAccounts,
          providers,
          {
            instanceId: input.failedInstanceId,
            model: failedModel,
          },
          now,
        )
      : null;
  const planEntry =
    plan === null
      ? undefined
      : allowed.find(({ instanceId }) => instanceId === plan.instanceId)?.entry;
  const failed = providers.find((provider) => provider.instanceId === input.failedInstanceId);
  // A second account can also come from history or defaults when neither plan reports limits.
  // Changing only the account keeps this chat's options, as in the model picker.
  const choice = (
    entry: ProviderInstanceEntry,
    model: string,
    name: string,
    options?: ContinueCandidate["options"],
  ): ContinueCandidate => {
    const sameModel = model === failedModel && entry.driverKind === failed?.driver;
    const providerLabel =
      sameModel && plan?.instanceId === entry.instanceId ? plan.label : entry.displayName;
    const selected = sameModel ? input.failedOptions : options;
    return {
      instanceId: entry.instanceId,
      model,
      label: sameModel ? providerLabel : name || providerLabel,
      providerLabel,
      ...(sameModel ? { otherPlan: true } : {}),
      ...(selected?.length ? { options: selected } : {}),
    };
  };
  const otherPlan: ContinueCandidate[] =
    plan !== null &&
    failedModel !== null &&
    planEntry?.models.some(
      (candidate) =>
        candidate.slug === failedModel && canSuggestModel(planEntry.snapshot, candidate, now),
    )
      ? [choice(planEntry, failedModel, plan.label)]
      : [];
  const skipModel = (instanceId: string, model: string) =>
    (!input.settings.balanceAccounts && model === failedModel) ||
    otherPlan.some((candidate) => candidate.instanceId === instanceId && candidate.model === model);
  const used = usedModels(input.history ?? [], now).flatMap((model): ContinueCandidate[] => {
    const entry = allowed.find(({ instanceId }) => instanceId === model.instanceId)?.entry;
    const found = entry?.models.find((candidate) => candidate.slug === model.model);
    if (entry === undefined || found === undefined || !canSuggestModel(entry.snapshot, found, now))
      return [];
    if (skipModel(entry.instanceId, found.slug)) return [];
    const options = rememberedOptionsForModel(found.capabilities?.optionDescriptors, model.options);
    return [choice(entry, found.slug, found.name, options)];
  });
  if (used.length > 0) return [...otherPlan, ...used].slice(0, CONTINUE_ON_CHOICES);
  const defaults = allowed.flatMap(({ entry }): ContinueCandidate[] => {
    const models = getAppModelOptionsForInstance(input.settings, entry);
    const listed = new Map(entry.models.map((model) => [model.slug, model]));
    const available = ({ slug }: { slug: string }) => {
      const model = listed.get(slug);
      return model !== undefined && canSuggestModel(entry.snapshot, model, now);
    };
    const model =
      models.find((option) => option.isDefault && available(option)) ?? models.find(available);
    if (!model || skipModel(entry.instanceId, model.slug)) return [];
    return [choice(entry, model.slug, model.name)];
  });
  return [...otherPlan, ...defaults];
}

/** Keep omitted effort live for Codex and Claude and clamp the target interaction mode. */
export function resolveContinueOnModelDispatch(input: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly candidate: ContinueCandidate;
  readonly rememberedOptions: ReadonlyArray<ProviderOptionSelection> | undefined;
  readonly interactionMode: ProviderInteractionMode;
  readonly planModeEnabled: boolean;
}): {
  readonly modelSelection: ModelSelection;
  readonly interactionMode: ProviderInteractionMode;
} {
  const { candidate } = input;
  // The same model on the other plan keeps running the way this chat does.
  const baseOptions =
    candidate.otherPlan !== true &&
    input.rememberedOptions !== undefined &&
    input.rememberedOptions.length > 0
      ? input.rememberedOptions
      : candidate.options;
  const targetProvider = input.providers.find(
    (provider) => provider.instanceId === candidate.instanceId,
  );
  const model = targetProvider?.models.find((entry) => entry.slug === candidate.model);
  const modelOptions = targetProvider
    ? getComposerProviderState({
        provider: targetProvider.driver,
        model: candidate.model,
        models: targetProvider.models,
        modelOptions:
          (candidate.otherPlan
            ? baseOptions
            : rememberedOptionsForModel(model?.capabilities?.optionDescriptors, baseOptions)) ??
          (model && !candidate.otherPlan
            ? defaultModelOptions(model, targetProvider.driver)
            : undefined),
        planModeEnabled: input.planModeEnabled,
      }).modelOptionsForDispatch
    : baseOptions;
  return {
    modelSelection: createModelSelection(candidate.instanceId, candidate.model, modelOptions),
    interactionMode:
      targetProvider?.showInteractionModeToggle === false ? "default" : input.interactionMode,
  };
}

export { canContinueOnAnotherModel, canTryAgain } from "@t3tools/shared/continueOnModel";
