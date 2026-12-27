// @vitest-environment jsdom

import { ProviderInstanceId } from "@t3tools/contracts";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ComposerAddMenu } from "./ComposerAddMenu";
import { ProviderModelPicker } from "./ProviderModelPicker";
import { ComposerHandleContext, type ComposerHandleRef } from "../../composerHandleContext";

vi.mock("./ModelPickerContent", () => ({
  resolveModelPickerSelectedModel: () => undefined,
  ModelPickerContent: () => <input aria-label="Search models" autoFocus />,
}));
vi.mock("./ChatGptSharingControl", () => ({ ChatGptSharingControl: () => null }));

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function ComposerControls() {
  const [comparing, setComparing] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const instanceId = ProviderInstanceId.make("codex");
  return (
    <>
      <ComposerAddMenu
        showAttachFiles
        comparisonEnabled={comparing}
        comparisonDisabled={false}
        onAttachFiles={() => {}}
        onComparisonChange={(enabled) => {
          setComparing(enabled);
          if (enabled) setPickerOpen(true);
        }}
      />
      <ProviderModelPicker
        isComposerOwned
        environmentId={null}
        activeInstanceId={instanceId}
        model="gpt-6.1"
        lockedProvider={null}
        instanceEntries={[]}
        modelOptionsByInstance={new Map()}
        {...(comparing ? { selectedModels: [{ instanceId, model: "gpt-6.1" }] } : {})}
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        onInstanceModelChange={() => {}}
      />
    </>
  );
}

function addTrigger() {
  return container.querySelector<HTMLButtonElement>('[aria-label="Add menu"]')!;
}

function menuItem(label: string) {
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (element) => element.textContent === label,
  );
  if (!item) throw new Error(`Missing menu item: ${label}`);
  return item;
}

async function key(element: HTMLElement, value: string) {
  await act(async () => {
    element.dispatchEvent(new KeyboardEvent("keydown", { key: value, bubbles: true }));
    element.dispatchEvent(new KeyboardEvent("keyup", { key: value, bubbles: true }));
  });
}

describe("ComposerAddMenu", () => {
  it("returns Escape to the opener and keeps a draft selection when opened from the editor", async () => {
    const draft = document.createElement("textarea");
    draft.dataset.testid = "composer-editor";
    draft.value = "Keep these words unchanged";
    const composer = {
      current: {
        focusAtEnd: () => {
          draft.focus();
          draft.setSelectionRange(draft.value.length, draft.value.length);
        },
      },
    } as unknown as ComposerHandleRef;
    await act(async () =>
      root.render(
        <ComposerHandleContext value={composer}>
          <ComposerControls />
        </ComposerHandleContext>,
      ),
    );
    container.append(draft);
    draft.focus();
    draft.setSelectionRange(11, 16);
    await act(async () => addTrigger().focus());
    await key(addTrigger(), "ArrowDown");
    await key(menuItem("Attach files"), "Escape");
    expect(document.activeElement).toBe(addTrigger());

    // The model picker shortcut activates its trigger directly from the draft.
    draft.focus();
    const model = container.querySelector<HTMLButtonElement>("[data-chat-provider-model-picker]")!;
    await act(async () => model.click());
    await key(document.querySelector<HTMLInputElement>('[aria-label="Search models"]')!, "Escape");
    expect(document.activeElement).toBe(draft);
    expect(draft.value.slice(draft.selectionStart, draft.selectionEnd)).toBe("words");

    await act(async () => model.click());
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Search models");
    await act(async () => model.click());
    expect(document.activeElement).toBe(draft);
    expect(draft.value.slice(draft.selectionStart, draft.selectionEnd)).toBe("words");

    await act(async () => addTrigger().focus());
    await key(addTrigger(), "ArrowDown");
    await key(menuItem("Attach files"), "Enter");
    expect(document.activeElement).toBe(draft);
  });

  it.each(["keyboard", "pointer"])(
    "hands focus to the comparison picker after %s activation and lets it be turned off",
    async (interaction) => {
      await act(async () => root.render(<ComposerControls />));
      await act(async () => addTrigger().focus());
      if (interaction === "keyboard") {
        await key(addTrigger(), "ArrowDown");
        await key(menuItem("Attach files"), "ArrowDown");
        expect(document.activeElement).toBe(menuItem("Compare models"));
        await key(menuItem("Compare models"), "Enter");
      } else {
        await act(async () => addTrigger().click());
        await act(async () => menuItem("Compare models").click());
      }

      const search = document.querySelector<HTMLInputElement>('[aria-label="Search models"]');
      expect(search).not.toBeNull();
      expect(document.activeElement).toBe(search);
      expect(document.querySelector('[role="menu"]')).toBeNull();
      expect(container.textContent).toContain("Compare: gpt-6.1");

      await key(search!, "Escape");
      await act(async () => addTrigger().click());
      await act(async () => menuItem("Stop comparing").click());
      expect(container.textContent).not.toContain("Compare:");
      expect(document.activeElement).toBe(addTrigger());
    },
  );
});

it("keeps the subagents switch out of the menu on desktop, new chat or not, and offers it in a Quest panel", async () => {
  const change = vi.fn();
  const menu = (key: string, existingThread = true) => (
    <ComposerAddMenu
      key={key}
      existingThread={existingThread}
      showAttachFiles={false}
      comparisonEnabled={false}
      comparisonDisabled={false}
      onAttachFiles={() => {}}
      onComparisonChange={() => {}}
      subagentsEnabled={false}
      onSubagentsChange={change}
    />
  );
  const switchItem = () =>
    [...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')].find((item) =>
      item.textContent?.includes("Subagents"),
    );
  await act(async () => root.render(menu("desktop")));
  await act(async () => addTrigger().click());
  expect(switchItem()).toBeUndefined();
  await act(async () => root.render(menu("desktop-new-chat", false)));
  await act(async () => addTrigger().click());
  expect(switchItem()).toBeUndefined();
  window.history.replaceState(null, "", "?sshcodePanel=thread");
  try {
    await act(async () => root.render(menu("quest")));
    await act(async () => addTrigger().click());
    await act(async () => switchItem()!.click());
    expect(change).toHaveBeenCalledWith(true);
  } finally {
    window.history.replaceState(null, "", "/");
    window.sessionStorage.removeItem("sshcodePanel");
  }
});

it("shows a Quest panel's subagents switch off and locked while Settings > Agents has them at None", async () => {
  const change = vi.fn();
  window.history.replaceState(null, "", "?sshcodePanel=thread");
  try {
    await act(async () =>
      root.render(
        <ComposerAddMenu
          existingThread
          showAttachFiles={false}
          comparisonEnabled={false}
          comparisonDisabled={false}
          onAttachFiles={() => {}}
          onComparisonChange={() => {}}
          subagentsEnabled
          subagentsOffInSettings
          onSubagentsChange={change}
        />,
      ),
    );
    await act(async () => addTrigger().click());
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')].find(
      (element) => element.textContent?.includes("Subagents"),
    )!;
    expect(item.textContent).toContain("Off in Settings › Agents");
    expect(item.getAttribute("aria-checked")).toBe("false");
    await act(async () => item.click());
    expect(change).not.toHaveBeenCalled();
  } finally {
    window.history.replaceState(null, "", "/");
    window.sessionStorage.removeItem("sshcodePanel");
  }
});
