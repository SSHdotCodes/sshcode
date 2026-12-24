// @vitest-environment jsdom
import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ProviderInstanceId, type ProviderOptionDescriptor } from "@t3tools/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { useThreadSettingsDraft } from "./use-thread-settings-draft";
import type { ModelOption } from "../../lib/modelOptions";

const descriptors: ReadonlyArray<ProviderOptionDescriptor> = [
  {
    id: "fastMode",
    label: "Fast",
    type: "boolean",
    currentValue: false,
  },
];
const selection = { instanceId: ProviderInstanceId.make("codex"), model: "current" };
const onSelectModel = vi.fn();
const onUpdateOptionSelections = vi.fn();
const onUpdateRuntimeMode = vi.fn();
const onPromptChange = vi.fn();
const effort: ProviderOptionDescriptor = {
  id: "effort",
  label: "Reasoning",
  type: "select",
  currentValue: "medium",
  options: [
    { id: "medium", label: "Medium" },
    { id: "high", label: "High" },
    { id: "ultrathink", label: "Ultrathink" },
  ],
  promptInjectedValues: ["ultrathink"],
};
let root: Root;
let draft: ReturnType<typeof useThreadSettingsDraft>;
let threadSelection = selection;
let threadRuntimeMode: "full-access" | "approval-required" = "full-access";
function Probe({
  prompt,
  existing = false,
  options,
}: {
  prompt?: string;
  existing?: boolean;
  options?: ReadonlyArray<ProviderOptionDescriptor>;
} = {}) {
  const state = useThreadSettingsDraft({
    applyImmediately: existing,
    selectedModel: threadSelection,
    optionDescriptors: options ?? (prompt === undefined ? descriptors : [effort]),
    runtimeMode: threadRuntimeMode,
    onSelectModel,
    onUpdateOptionSelections,
    onUpdateRuntimeMode,
    prompt,
    onPromptChange,
  });
  useLayoutEffect(() => {
    draft = state;
  });
  return null;
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  threadRuntimeMode = "full-access";
  threadSelection = selection;
  root = createRoot(document.createElement("div"));
  act(() => root.render(<Probe />));
});

it("stages Ultrathink in the prompt and keeps effort IDs for ordinary choices", () => {
  act(() => root.render(<Probe prompt="Investigate the bug" />));
  act(() => draft.applyOptionChange("effort", "ultrathink"));
  expect(draft.displayedPrompt).toBe("Ultrathink:\nInvestigate the bug");
  expect(onPromptChange).not.toHaveBeenCalled();
  act(() => draft.save(draft.runtimeMode));
  expect(onPromptChange).toHaveBeenLastCalledWith("Ultrathink:\nInvestigate the bug");
  expect(onUpdateOptionSelections).not.toHaveBeenCalled();

  act(() => root.render(<Probe prompt={"Ultrathink:\nInvestigate the bug"} />));
  act(() => draft.applyOptionChange("effort", "high"));
  act(() => draft.save(draft.runtimeMode));
  expect(onPromptChange).toHaveBeenLastCalledWith("Investigate the bug");
  expect(onUpdateOptionSelections).toHaveBeenLastCalledWith([{ id: "effort", value: "high" }], {
    model: "current",
    effort: { id: "effort", value: "high", pickedAt: expect.any(Number) },
  });
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

it("keeps option-only and runtime edits local until Save", () => {
  act(() => draft.applyOptionChange("fastMode", true));
  act(() => draft.setRuntimeMode("approval-required"));
  expect(draft.selection?.options).toEqual([{ id: "fastMode", value: true }]);
  expect(draft.descriptors[0]?.currentValue).toBe(true);
  expect(onUpdateOptionSelections).not.toHaveBeenCalled();
  expect(onUpdateRuntimeMode).not.toHaveBeenCalled();
  act(() => draft.save(draft.runtimeMode));
  expect(onUpdateOptionSelections).toHaveBeenCalledWith([{ id: "fastMode", value: true }]);
  expect(onUpdateRuntimeMode).toHaveBeenCalledWith("approval-required", { remember: true });
  expect(onSelectModel).not.toHaveBeenCalled();
});

it("applies a model compatibility fallback to this chat without remembering it", () => {
  act(() => draft.save("approval-required"));
  expect(onUpdateRuntimeMode).toHaveBeenCalledWith("approval-required", { remember: false });
});

it("discards all edits on Cancel and applies a model with its options on Save", () => {
  const model: ModelOption = {
    key: "codex:next",
    label: "Next",
    subtitle: "",
    providerKey: "codex",
    providerLabel: "Codex",
    providerDriver: "codex",
    isDefault: false,
    isLegacy: false,
    capabilities: { optionDescriptors: descriptors },
    selection: { ...selection, model: "next" },
  };
  act(() => {
    draft.setPendingModel(model);
    draft.setRuntimeMode("approval-required");
  });
  act(() => root.render(<Probe key="reopened" />));
  expect(draft.pendingModel).toBeNull();
  expect(draft.selection).toEqual(selection);
  expect(draft.runtimeMode).toBe("full-access");
  expect(onSelectModel).not.toHaveBeenCalled();
  expect(onUpdateOptionSelections).not.toHaveBeenCalled();
  expect(onUpdateRuntimeMode).not.toHaveBeenCalled();
  act(() => draft.setPendingModel(model));
  act(() => draft.applyOptionChange("fastMode", true));
  expect(onSelectModel).not.toHaveBeenCalled();
  act(() => draft.save(draft.runtimeMode));
  // A model picked alone does not pin its account.
  expect(onSelectModel).toHaveBeenCalledWith(
    {
      ...model,
      selection: { ...model.selection, options: [{ id: "fastMode", value: true }] },
    },
    false,
  );
  // An account picked by name is saved as a pin.
  act(() => draft.setPendingModel(model));
  act(() => draft.save(draft.runtimeMode, true));
  expect(onSelectModel).toHaveBeenLastCalledWith(model, true);
});

it("follows a mode another client changed while the sheet was open, and never saves the old one", () => {
  threadRuntimeMode = "approval-required";
  act(() => root.render(<Probe />));
  expect(draft.runtimeMode).toBe("approval-required");
  expect(draft.hasChanges).toBe(false);
  act(() => draft.save(draft.runtimeMode));
  expect(onUpdateRuntimeMode).not.toHaveBeenCalled();
  act(() => draft.setRuntimeMode("full-access"));
  expect(draft.hasChanges).toBe(true);
  act(() => draft.setRuntimeMode("approval-required"));
  expect(draft.hasChanges).toBe(false);
});

it("discards earlier unsaved options when another device changes the model", () => {
  act(() => draft.applyOptionChange("fastMode", true));
  threadSelection = { ...selection, model: "remote" };
  act(() => root.render(<Probe />));
  expect(draft.selection).toEqual(threadSelection);
  expect(draft.hasChanges).toBe(false);
  act(() => draft.save(draft.runtimeMode));
  expect(onSelectModel).not.toHaveBeenCalled();
  expect(onUpdateOptionSelections).not.toHaveBeenCalled();
  act(() => draft.applyOptionChange("fastMode", true));
  act(() => draft.save(draft.runtimeMode));
  expect(onUpdateOptionSelections).toHaveBeenCalledWith([{ id: "fastMode", value: true }]);
});

it("discards an older access pick after a remote change", () => {
  act(() => draft.setRuntimeMode("approval-required"));
  threadRuntimeMode = "approval-required";
  act(() => root.render(<Probe />));
  threadRuntimeMode = "full-access";
  act(() => root.render(<Probe />));
  expect(draft.runtimeMode).toBe("full-access");
  expect(draft.hasChanges).toBe(false);
});

it("publishes existing-chat settings on tap and follows the next remote pick", () => {
  act(() => root.render(<Probe existing />));
  act(() => draft.applyOptionChange("fastMode", true));
  act(() => draft.setRuntimeMode("approval-required"));
  expect(onUpdateOptionSelections).toHaveBeenCalledWith([{ id: "fastMode", value: true }]);
  expect(onUpdateRuntimeMode).toHaveBeenCalledWith("approval-required");
  // The chat now carries what was tapped, and another device picked a model meanwhile.
  threadRuntimeMode = "approval-required";
  threadSelection = { ...selection, model: "remote" };
  act(() => root.render(<Probe existing />));
  expect(draft.selection).toEqual(threadSelection);
  expect(draft.hasChanges).toBe(false);
  act(() => draft.save("approval-required"));
  expect(onUpdateRuntimeMode).toHaveBeenCalledTimes(1);
  expect(onUpdateOptionSelections).toHaveBeenCalledTimes(1);
  expect(onSelectModel).not.toHaveBeenCalled();
});

it("never replays an existing chat runtime correction on Done", () => {
  act(() => root.render(<Probe existing />));
  act(() => draft.save("approval-required"));
  expect(onUpdateRuntimeMode).not.toHaveBeenCalled();
  expect(onSelectModel).not.toHaveBeenCalled();
  expect(onUpdateOptionSelections).not.toHaveBeenCalled();
});

it("saves Default without an effort option and clears a typed effort prefix", () => {
  act(() => root.render(<Probe prompt={"Ultrathink:\nCheck this"} />));
  act(() => draft.applyOptionChange("effort", ""));
  act(() => draft.save(draft.runtimeMode));
  expect(onPromptChange).toHaveBeenLastCalledWith("Check this");
  expect(onUpdateOptionSelections).toHaveBeenLastCalledWith([], {
    model: "current",
    effort: { id: "effort", value: null, pickedAt: expect.any(Number) },
  });
});

it("shows the harness level immediately when clearing Persistent before Save", () => {
  const id = "reasoningEffort";
  const speed = { id: "serviceTier", value: "priority" };
  const astra = {
    ...selection,
    model: "gpt-6.3-astra",
    options: [speed, { id, value: "persistent" }],
  };
  threadSelection = astra;
  act(() =>
    root.render(
      <Probe
        options={[
          {
            id,
            type: "select",
            label: "Reasoning",
            currentValue: "persistent",
            effortSource: "harness",
            nativeValue: "medium",
            options: [
              { id: "persistent", label: "Persistent" },
              { id: "xhigh", label: "Extra High", isDefault: true },
            ],
          },
        ]}
      />,
    ),
  );
  act(() => draft.applyOptionChange(id, ""));
  expect(draft.descriptors[0]?.currentValue).toBe("xhigh");
  expect(draft.selection?.options).toEqual([speed]);
  act(() => draft.save(draft.runtimeMode));
  expect(onUpdateOptionSelections).toHaveBeenCalledWith([speed], {
    model: astra.model,
    effort: { id, value: null, pickedAt: expect.any(Number) },
  });
});

it("timestamps the explicit effort tap, not opening or saving a chat with a native default", () => {
  act(() => root.render(<Probe prompt="" existing />));
  expect(onUpdateOptionSelections).not.toHaveBeenCalled();
  act(() => draft.applyOptionChange("effort", "high"));
  expect(onUpdateOptionSelections).toHaveBeenCalledWith([{ id: "effort", value: "high" }], {
    model: "current",
    effort: { id: "effort", value: "high", pickedAt: expect.any(Number) },
  });
  act(() => draft.save(draft.runtimeMode));
  expect(onUpdateOptionSelections).toHaveBeenCalledTimes(1);
});
