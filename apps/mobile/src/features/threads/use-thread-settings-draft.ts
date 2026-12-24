import type { ModelPickerChoice } from "@t3tools/contracts";
import { effortPicked, draftPickerChoice } from "@t3tools/shared/harnessDefaults";
import { useMemo, useState, useCallback, type SetStateAction } from "react";
import type {
  ModelSelection,
  ProviderOptionDescriptor,
  ProviderOptionSelection,
  RuntimeMode,
} from "@t3tools/contracts";
import type { ModelOption } from "../../lib/modelOptions";
import {
  applyProviderOptionSelection,
  applyClaudePromptEffortPrefix,
  isClaudeUltrathinkPrompt,
} from "@t3tools/shared/model";
import { resolveProviderOptionDescriptors } from "../../lib/providerOptions";

/** Existing chats publish edits on tap. New chats stage settings until Save. */
export function useThreadSettingsDraft(props: {
  readonly applyImmediately?: boolean;
  readonly selectedModel: ModelSelection | null;
  readonly optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>;
  readonly runtimeMode: RuntimeMode;
  /** `accountPinned`: the account was picked by name, so a new chat stays on it. */
  readonly onSelectModel: (
    option: ModelOption,
    accountPinned: boolean,
    modelPick?: ModelPickerChoice,
  ) => void;
  readonly onUpdateOptionSelections: (
    options: ReadonlyArray<ProviderOptionSelection>,
    modelPick?: ModelPickerChoice,
  ) => void;
  readonly onUpdateRuntimeMode: (
    mode: RuntimeMode,
    options?: { readonly remember?: boolean },
  ) => void;
  readonly prompt?: string | undefined;
  readonly onPromptChange?: ((prompt: string) => void) | undefined;
}) {
  const [pendingModel, setModel] = useState<ModelOption | null>(null);
  const [pendingPick, setPick] = useState<ModelPickerChoice>();
  const setPendingModel = useCallback(
    (next: SetStateAction<ModelOption | null>, pick?: ModelPickerChoice) => {
      setModel(next);
      setPick(pick);
    },
    [],
  );
  const [pendingOptions, setPendingOptions] =
    useState<ReadonlyArray<ProviderOptionSelection> | null>(null);
  // Only an explicit pick overrides the thread's mode; otherwise follow it, so a
  // mode another client changed while the sheet was open is never saved back.
  const [pendingRuntimeMode, setPendingRuntimeMode] = useState<RuntimeMode | null>(null);
  const [pendingPrompt, setPendingPrompt] = useState<{ source: string; value: string } | null>(
    null,
  );
  const prompt = props.prompt ?? "";
  const displayedPrompt = pendingPrompt?.source === prompt ? pendingPrompt.value : prompt;
  const stagePrompt = (value: string) =>
    props.applyImmediately
      ? props.onPromptChange?.(value)
      : setPendingPrompt({ source: prompt, value });
  if (pendingPrompt && pendingPrompt.source !== prompt) setPendingPrompt(null);
  const modelKey = JSON.stringify(props.selectedModel);
  const [previousModelKey, setPreviousModelKey] = useState(modelKey);
  const [previousRuntimeMode, setPreviousRuntimeMode] = useState(props.runtimeMode);
  // A choice made before a remote change cannot be saved back over that change.
  // The sheet owns only settings, so this never touches the composer's text.
  if (modelKey !== previousModelKey) {
    setPreviousModelKey(modelKey);
    setPendingModel(null);
    setPendingOptions(null);
    setPendingPrompt(null);
  }
  if (props.runtimeMode !== previousRuntimeMode) {
    setPreviousRuntimeMode(props.runtimeMode);
    setPendingRuntimeMode(null);
  }
  const runtimeMode = pendingRuntimeMode ?? props.runtimeMode;
  const setRuntimeMode = (mode: RuntimeMode) =>
    props.applyImmediately
      ? props.onUpdateRuntimeMode(mode)
      : setPendingRuntimeMode(mode === props.runtimeMode ? null : mode);
  const selection = useMemo(
    () =>
      pendingModel?.selection ??
      (props.selectedModel && pendingOptions
        ? { ...props.selectedModel, options: pendingOptions }
        : props.selectedModel),
    [pendingModel, pendingOptions, props.selectedModel],
  );
  const descriptors = useMemo(() => {
    const source = pendingModel
      ? resolveProviderOptionDescriptors({
          capabilities: pendingModel.capabilities,
          selections: pendingModel.selection.options,
        })
      : props.optionDescriptors;
    const resetId = pendingPick?.effort?.value === null ? pendingPick.effort.id : undefined;
    if (!resetId && (pendingModel || !pendingOptions)) return source;
    return source.map((descriptor) => {
      // The sheet received currentValue with the previous selection applied.
      // Reset previews the projected choice until Save updates the draft.
      if (descriptor.type === "select" && resetId === descriptor.id) {
        const currentValue =
          descriptor.effortSource === "personal"
            ? (descriptor.harnessValue ?? descriptor.nativeValue)
            : (descriptor.options.find((choice) => choice.isDefault)?.id ?? descriptor.nativeValue);
        return { ...descriptor, currentValue };
      }
      if (pendingModel) return descriptor;
      const value = pendingOptions?.find((option) => option.id === descriptor.id)?.value;
      if (descriptor.type === "boolean" && typeof value === "boolean")
        return { ...descriptor, currentValue: value };
      if (descriptor.type === "select" && typeof value === "string")
        return { ...descriptor, currentValue: value };
      return descriptor;
    });
  }, [pendingModel, pendingOptions, pendingPick, props.optionDescriptors]);
  const applyOptionChange = (id: string, value: string | boolean) => {
    const descriptor = descriptors.find((candidate) => candidate.id === id);
    if (descriptor?.type === "select" && descriptor.promptInjectedValues?.length) {
      if (typeof value === "string" && descriptor.promptInjectedValues.includes(value)) {
        if (props.onPromptChange) {
          stagePrompt(
            displayedPrompt.trim()
              ? applyClaudePromptEffortPrefix(displayedPrompt, value)
              : "Ultrathink:\n",
          );
        }
        return;
      }
      const body = displayedPrompt.replace(/^Ultrathink:\s*/i, "");
      if (isClaudeUltrathinkPrompt(body)) return;
      if (body !== displayedPrompt) stagePrompt(body);
    }
    const next = applyProviderOptionSelection(descriptors, { id, value }, selection?.options);
    if (!next) return;
    const effort = effortPicked(descriptors, { id, value }, Date.now());
    const pick = effort && selection ? { model: selection.model, effort } : undefined;
    if (props.applyImmediately) {
      if (pick) props.onUpdateOptionSelections(next, pick);
      else props.onUpdateOptionSelections(next);
      return;
    }
    if (pick) setPick((current) => draftPickerChoice(current, pick));
    if (pendingModel)
      setModel({ ...pendingModel, selection: { ...pendingModel.selection, options: next } });
    else setPendingOptions(next);
  };
  const save = (compatibleRuntimeMode: RuntimeMode, accountPinned = false) => {
    if (props.applyImmediately) return;
    if (pendingModel) {
      if (pendingPick) props.onSelectModel(pendingModel, accountPinned, pendingPick);
      else props.onSelectModel(pendingModel, accountPinned);
    } else if (pendingOptions) {
      if (pendingPick?.effort) props.onUpdateOptionSelections(pendingOptions, pendingPick);
      else props.onUpdateOptionSelections(pendingOptions);
    }
    if (compatibleRuntimeMode !== props.runtimeMode) {
      props.onUpdateRuntimeMode(compatibleRuntimeMode, {
        remember: compatibleRuntimeMode === pendingRuntimeMode,
      });
    }
    if (displayedPrompt !== prompt) props.onPromptChange?.(displayedPrompt);
  };
  return {
    pendingModel,
    setPendingModel,
    selection,
    descriptors,
    displayedPrompt,
    runtimeMode,
    setRuntimeMode,
    applyOptionChange,
    save,
    hasChanges:
      pendingModel !== null ||
      pendingOptions !== null ||
      runtimeMode !== props.runtimeMode ||
      displayedPrompt !== prompt,
  };
}
