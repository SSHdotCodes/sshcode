// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ProviderOptionSelection,
} from "@t3tools/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { ModelPickerReasoningColumn } from "./ModelPickerReasoningColumn";
import { describeReasoningLevel, TraitsPicker } from "./TraitsPicker";

const updateModel = vi.hoisted(() => vi.fn());

const instanceId = ProviderInstanceId.make("codex");
const threadRef = { environmentId: EnvironmentId.make("remote"), threadId: ThreadId.make("chat") };
const draftId = DraftId.make("new-chat");
const models = [
  {
    slug: "gpt-5.4",
    name: "GPT",
    isCustom: false,
    capabilities: {
      optionDescriptors: [
        {
          id: "reasoningEffort",
          label: "Reasoning",
          type: "select" as const,
          nativeValue: "medium",
          currentValue: "high",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
            { id: "ultracode", label: "Ultracode" },
          ],
        },
        { id: "fastMode", label: "Fast", type: "boolean" as const, currentValue: true },
      ],
    },
  },
];
let root: Root;
let host: HTMLDivElement;
function render(options: ReadonlyArray<ProviderOptionSelection>, isNew = false) {
  act(() =>
    root.render(
      <ModelPickerReasoningColumn
        provider={ProviderDriverKind.make("codex")}
        instanceId={instanceId}
        models={models}
        model="gpt-5.4"
        modelLabel="GPT"
        prompt="text being typed"
        onPromptChange={() => {}}
        planModeEnabled={false}
        modelOptions={options}
        {...(isNew ? { draftId } : { threadRef, onModelOptionsChange: updateModel })}
      />,
    ),
  );
}
// End moves to the slider's last stop, Ultracode.
function pickTop() {
  const slider = host.querySelector<HTMLInputElement>("input[type=range]")!;
  act(() => slider.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })));
}
function resetButton() {
  return [...host.querySelectorAll("button")].find((button) => button.textContent === "Reset");
}
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  updateModel.mockClear();
  host = document.createElement("div");
  root = createRoot(host);
  useComposerDraftStore.setState({ draftsByThreadKey: {} });
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

it("saves effort to the shared thread, follows a remote option change, and keeps text", () => {
  useComposerDraftStore.getState().setPrompt(threadRef, "text being typed");
  render([
    { id: "reasoningEffort", value: "medium" },
    { id: "fastMode", value: true },
  ]);
  pickTop();
  expect(updateModel).toHaveBeenCalledWith([
    { id: "reasoningEffort", value: "ultracode" },
    { id: "fastMode", value: true },
  ]);
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.activeProvider).toBeNull();
  render([{ id: "reasoningEffort", value: "low" }]);
  expect(host.querySelector("input[type=range]")?.getAttribute("aria-valuetext")).toBe("Low");
  expect(useComposerDraftStore.getState().getComposerDraft(threadRef)?.prompt).toBe(
    "text being typed",
  );
});

it("puts Ultracode on the slider as its last stop", () => {
  render([{ id: "reasoningEffort", value: "medium" }]);
  expect(host.querySelector("[role=radio]")).toBeNull();
  const slider = host.querySelector<HTMLInputElement>("input[type=range]")!;
  expect(slider.getAttribute("aria-valuetext")).toBe("Medium");
  expect(slider.getAttribute("max")).toBe("3");
  pickTop();
  expect(updateModel).toHaveBeenCalledWith(
    expect.arrayContaining([{ id: "reasoningEffort", value: "ultracode" }]),
  );
});

it("keeps new chat effort local and remembers its sticky default", () => {
  render([], true);
  expect(host.textContent).toContain("Medium · Default");
  pickTop();
  expect(updateModel).not.toHaveBeenCalled();
  const draft = useComposerDraftStore.getState().getComposerDraft(draftId);
  expect(draft?.modelSelectionByProvider[instanceId]?.options).toContainEqual({
    id: "reasoningEffort",
    value: "ultracode",
  });
  expect(
    useComposerDraftStore.getState().stickyOptionsByModelByProvider[instanceId]?.["gpt-5.4"],
  ).toContainEqual({ id: "reasoningEffort", value: "ultracode" });
});

it("flips Fast mode with one click on its bolt when speed is the only option left", () => {
  const renderPicker = (fast: boolean) =>
    act(() =>
      root.render(
        <TraitsPicker
          provider={ProviderDriverKind.make("codex")}
          instanceId={instanceId}
          models={models}
          model="gpt-5.4"
          prompt=""
          onPromptChange={() => {}}
          planModeEnabled={false}
          modelOptions={[{ id: "fastMode", value: fast }]}
          omitReasoning
          threadRef={threadRef}
          onModelOptionsChange={updateModel}
        />,
      ),
    );
  renderPicker(false);
  const bolt = () => host.querySelector<HTMLButtonElement>('button[aria-label="Fast mode"]');
  expect(bolt()?.getAttribute("aria-pressed")).toBe("false");
  expect(bolt()?.getAttribute("aria-haspopup")).toBeNull();
  act(() => bolt()!.click());
  expect(updateModel).toHaveBeenLastCalledWith([{ id: "fastMode", value: true }]);

  renderPicker(true);
  expect(bolt()?.getAttribute("aria-pressed")).toBe("true");
  expect(bolt()?.querySelector(".traits-speed-bolt")).not.toBeNull();
  act(() => bolt()!.click());
  expect(updateModel).toHaveBeenLastCalledWith(
    expect.arrayContaining([{ id: "fastMode", value: false }]),
  );
});

it("keeps the OpenRouter trigger and reasoning choices in sync as a default or selection arrives", () => {
  const model = "openrouter/inkling-2-mini";
  const route = {
    provider: ProviderDriverKind.make("opencode"),
    instanceId: ProviderInstanceId.make("opencode"),
    model,
  };
  const options = [
    { id: "none", label: "None" },
    { id: "low", label: "Low" },
    { id: "high", label: "High" },
  ];
  function show(currentValue?: string, selected?: string) {
    const input = {
      ...route,
      models: [
        {
          slug: model,
          name: "Inkling 2 Mini",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "variant",
                label: "Reasoning",
                type: "select" as const,
                options,
                ...(currentValue ? { currentValue } : {}),
              },
            ],
          },
        },
      ],
      modelOptions: selected ? [{ id: "variant", value: selected }] : [],
      planModeEnabled: false,
      prompt: "",
    };
    act(() =>
      root.render(
        <ModelPickerReasoningColumn
          {...input}
          modelLabel="Inkling 2 Mini"
          onPromptChange={() => {}}
          onModelOptionsChange={updateModel}
        />,
      ),
    );
    return describeReasoningLevel(input)?.label;
  }
  const checked = () => host.querySelector("[role=radio][aria-checked=true]")?.textContent;
  const slider = () => host.querySelector<HTMLInputElement>("input[type=range]");
  expect(show()).toBeUndefined();
  expect(slider()).toBeNull();
  expect(checked()).toBeUndefined();
  expect(resetButton()).toBeUndefined();
  const rows = [...host.querySelectorAll<HTMLButtonElement>("[role=radio]")];
  expect(rows.map((row) => row.textContent)).toEqual(["Low", "High", "None"]);
  act(() => rows[0]!.click());
  expect(updateModel).toHaveBeenLastCalledWith([{ id: "variant", value: "low" }]);

  expect(show("high")).toBe("High");
  expect(slider()?.getAttribute("aria-valuetext")).toBe("High");
  expect(host.textContent).toContain("High · Default");
  expect(resetButton()).toBeUndefined();

  expect(show("high", "none")).toBe("None");
  expect(slider()).toBeNull();
  expect(checked()).toBe("None");
  act(() => resetButton()!.click());
  expect(updateModel).toHaveBeenLastCalledWith([]);
});

it("resets even an explicit match to the provider default and keeps the selected speed", () => {
  render([
    { id: "reasoningEffort", value: "medium" },
    { id: "fastMode", value: true },
  ]);
  expect(host.textContent).not.toContain("Default");
  act(() => resetButton()!.click());
  expect(updateModel).toHaveBeenCalledWith([{ id: "fastMode", value: true }]);
  render([{ id: "fastMode", value: true }]);
  expect(host.textContent).toContain("Medium · Default");
  expect(host.querySelector("input[type=range]")?.getAttribute("aria-valuetext")).toBe("Medium");
  expect(resetButton()).toBeUndefined();
});
