// @vitest-environment jsdom
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import type { CustomModelDefinition } from "@t3tools/shared/model";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { ProviderModelsSection } from "./ProviderModelsSection";
import { RefusedSettings } from "./refusedSettings";

it("offers nothing that a connection without permission can't do", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const show = (allowed: boolean) =>
    act(async () =>
      root.render(
        <ProviderModelsSection
          instanceId={ProviderInstanceId.make("codex")}
          driverKind={ProviderDriverKind.make("codex")}
          models={[{ slug: "gpt-6", name: "GPT 6", isCustom: false, capabilities: null }]}
          customModels={[]}
          canManageCustomModels={allowed}
          canWritePreferences={allowed}
          hiddenModels={[]}
          favoriteModels={[]}
          modelOrder={[]}
          onChange={vi.fn()}
          onHiddenModelsChange={vi.fn()}
          onFavoriteModelsChange={vi.fn()}
          onToggleFavorite={vi.fn()}
          onModelOrderChange={vi.fn()}
        />,
      ),
    );
  const usable = () =>
    [...host.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")]
      .map((button) => button.textContent)
      .filter(Boolean);
  await show(false);
  expect(usable()).toEqual([]);
  await show(true);
  expect(usable()).toEqual(["Disable all", "Add custom model"]);
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it.each(["Add", "Save"])("keeps the custom model text until %s is confirmed", async (action) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("CSS", { escape: (id: string) => id });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const oak = { slug: "oak", name: "Oak", capabilities: null };
  const save = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const button = (text: string) =>
    [...host.querySelectorAll("button")].find(
      (b) => b.textContent === text || b.getAttribute("aria-label") === text,
    )!;
  const click = (text: string) => act(async () => button(text).click());
  const field = () =>
    host.querySelector<HTMLInputElement>(
      action === "Add" ? '[id$="-custom-model"]' : '[id$="-custom-model-name"]',
    );
  try {
    await act(async () =>
      root.render(
        <ProviderModelsSection
          instanceId={ProviderInstanceId.make("codex")}
          driverKind={ProviderDriverKind.make("codex")}
          models={[{ ...oak, isCustom: true }]}
          customModels={[oak]}
          canManageCustomModels
          canWritePreferences
          hiddenModels={[]}
          favoriteModels={[]}
          modelOrder={[]}
          onChange={save}
          onHiddenModelsChange={vi.fn()}
          onFavoriteModelsChange={vi.fn()}
          onToggleFavorite={vi.fn()}
          onModelOrderChange={vi.fn()}
        />,
      ),
    );
    await click(action === "Add" ? "Add custom model" : "Edit oak");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        field(),
        "sapling",
      );
      field()!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(action);
    expect(save).toHaveBeenCalledOnce();
    expect(field()?.value).toBe("sapling");
    await click(action);
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[1]).toEqual(save.mock.calls[0]);
    expect(field()).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("leaves the rest of the list usable while a custom model waits for an answer", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("CSS", { escape: (id: string) => id });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const oak = { slug: "oak", name: "Oak", capabilities: null };
  let answer!: (saved: boolean) => void;
  const save = vi.fn(() => new Promise<boolean>((resolve) => (answer = resolve)));
  const favorite = vi.fn();
  const button = (text: string) =>
    [...host.querySelectorAll("button")].find(
      (b) => b.textContent === text || b.getAttribute("aria-label") === text,
    )!;
  const field = () => host.querySelector<HTMLInputElement>('[id$="-custom-model"]')!;
  try {
    await act(async () =>
      root.render(
        <ProviderModelsSection
          instanceId={ProviderInstanceId.make("codex")}
          driverKind={ProviderDriverKind.make("codex")}
          models={[{ ...oak, isCustom: true }]}
          customModels={[oak]}
          canManageCustomModels
          canWritePreferences
          hiddenModels={[]}
          favoriteModels={[]}
          modelOrder={[]}
          onChange={save}
          onHiddenModelsChange={vi.fn()}
          onFavoriteModelsChange={vi.fn()}
          onToggleFavorite={favorite}
          onModelOrderChange={vi.fn()}
        />,
      ),
    );
    await act(async () => button("Add custom model").click());
    await act(async () => {
      field().focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        field(),
        "sapling",
      );
      field().dispatchEvent(new Event("input", { bubbles: true }));
    });
    const enter = () =>
      act(async () => {
        field().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
    await enter();
    await enter();
    expect(save).toHaveBeenCalledOnce();
    const star = host.querySelector<HTMLButtonElement>('button[aria-label*="avorite"]')!;
    expect(star.closest("[inert]")).toBeNull();
    await act(async () => star.click());
    expect(favorite).toHaveBeenCalledWith("oak");
    // Two saves of the same list at once would undo one another.
    expect(button("Edit oak").disabled).toBe(true);
    expect(button("Remove oak").disabled).toBe(true);
    await act(async () => answer(false));
    expect(field().value).toBe("sapling");
    expect(document.activeElement).toBe(field());
    expect(button("Edit oak").disabled).toBe(false);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it.each([
  { action: "Add", after: "retry" },
  { action: "Save", after: "retry" },
  { action: "Save", after: "type again" },
  { action: "Save", after: "another option" },
  { action: "Save", after: "another name" },
])(
  "keeps a custom model after an unanswered $action across reconnect ($after)",
  async ({ action, after }) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("CSS", { escape: (id: string) => id });
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const oak = { slug: "oak", name: "Oak", capabilities: null };
    let answer!: (saved: boolean) => void;
    const save = vi.fn(
      (_next: ReadonlyArray<CustomModelDefinition>) =>
        new Promise<boolean>((resolve) => (answer = resolve)),
    );
    const show = (computer: string | null, saved: ReadonlyArray<CustomModelDefinition> = [oak]) =>
      act(async () =>
        root.render(
          <RefusedSettings>
            {computer === null ? null : (
              <ProviderModelsSection
                key={computer}
                draftKey={computer}
                instanceId={ProviderInstanceId.make("codex")}
                driverKind={ProviderDriverKind.make("codex")}
                models={saved.map((model) => ({ ...model, isCustom: true }))}
                customModels={saved}
                canManageCustomModels
                canWritePreferences
                hiddenModels={[]}
                favoriteModels={[]}
                modelOrder={[]}
                onChange={save}
                onHiddenModelsChange={vi.fn()}
                onFavoriteModelsChange={vi.fn()}
                onToggleFavorite={vi.fn()}
                onModelOrderChange={vi.fn()}
              />
            )}
          </RefusedSettings>,
        ),
      );
    const click = (text: string) =>
      act(async () =>
        [...host.querySelectorAll("button")]
          .find((b) => b.textContent === text || b.getAttribute("aria-label") === text)!
          .click(),
      );
    const field = () =>
      host.querySelector<HTMLInputElement>(
        action === "Add" ? '[id$="-custom-model"]' : '[id$="-custom-model-name"]',
      );
    try {
      await show("mac");
      await click(action === "Add" ? "Add custom model" : "Edit oak");
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
          field(),
          "sapling",
        );
        field()!.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await click(action);
      // The connection drops: the page goes first, then the save fails.
      await show(null);
      await act(async () => answer(false));
      await show("tower");
      expect(field()).toBeNull();
      if (after === "another name") {
        await show("mac", [{ ...oak, name: "Birch" }]);
        await click("Save");
        expect(save).toHaveBeenCalledOnce();
        expect(host.querySelector('[role="alert"]')?.textContent).toContain("changed");
        expect(field()?.value).toBe("sapling");
        return;
      }
      if (after === "another option") {
        const latest = {
          ...oak,
          capabilities: {
            optionDescriptors: [{ id: "fast", label: "Speed", type: "boolean" as const }],
          },
        };
        await show("mac", [latest]);
        expect(
          host.querySelector<HTMLInputElement>('input[aria-label="Option label"]')?.value,
        ).toBe("Speed");
        await click("Save");
        expect(save.mock.calls[1]?.[0]).toEqual([{ ...latest, name: "sapling" }]);
        await act(async () => answer(true));
        expect(field()).toBeNull();
        return;
      }
      await show("mac");
      expect(field()?.value).toBe("sapling");
      if (after === "type again") {
        // The list catches up with the first save while the next edit is in progress.
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
            field(),
            "Grove",
          );
          field()!.dispatchEvent(new Event("input", { bubbles: true }));
        });
        await show("mac", save.mock.calls[0]![0]);
        expect(field()?.value).toBe("Grove");
        await click("Save");
        expect(save.mock.calls[1]?.[0]).toEqual([{ ...oak, name: "Grove" }]);
        await act(async () => answer(true));
        expect(field()).toBeNull();
        return;
      }
      await click(action);
      const asked = save.mock.calls[1]![0];
      expect(asked).toEqual(save.mock.calls[0]![0]);
      // This time it arrives, though the answer is lost again.
      await show(null);
      await act(async () => answer(false));
      await show("mac", asked);
      expect(field()).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  },
);
