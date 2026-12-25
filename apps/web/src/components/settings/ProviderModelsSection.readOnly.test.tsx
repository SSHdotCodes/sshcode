// @vitest-environment jsdom
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { ProviderModelsSection } from "./ProviderModelsSection";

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
