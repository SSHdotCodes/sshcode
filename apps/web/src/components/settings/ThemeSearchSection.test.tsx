// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { extension, importExtension } = vi.hoisted(() => ({
  extension: {
    id: "acme.dusk",
    collectionId: "open-vsx:acme.dusk",
    name: "Dusk",
    publisher: "acme",
    description: "",
    downloadCount: 1,
    iconUrl: null,
    sourceUrl: null,
  },
  importExtension: vi.fn(),
}));
vi.mock("../../openVsxThemes", () => ({
  searchOpenVsxThemes: async () => [extension],
  importOpenVsxThemeExtension: importExtension,
}));
vi.mock("../../state/queries", () => ({ useDebouncedValue: (value: string) => value }));
vi.mock("../../themePalette", () => ({
  getCustomThemes: () => [{ collection: { id: extension.collectionId } }],
  getStoredCustomThemeCollection: () => [{ name: "Dusk" }],
  replaceCustomThemeCollection: vi.fn(),
}));

import { ThemeSearchSection } from "./ThemeSearchSection";

it("keeps naming the theme while the update question fades out", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // A fade that is still running, which is what keeps a closing dialog on screen.
  Element.prototype.getAnimations = () => [
    { finished: new Promise<Animation>(() => undefined) } as Animation,
  ];
  importExtension.mockReturnValue(new Promise(() => undefined));
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const button = (within: ParentNode, name: string) =>
    [...within.querySelectorAll("button")].find((node) => node.textContent?.trim() === name)!;
  await act(() => root.render(<ThemeSearchSection open onInstalled={() => undefined} />));
  await act(async () => button(container, "Nord").click());
  await act(async () => button(container, "Update").click());
  const dialog = document.querySelector("[role=alertdialog]")!;
  expect(dialog.querySelector("h2")?.textContent).toBe("Update “Dusk”?");

  await act(async () => button(dialog, "Update theme").click());

  expect(importExtension).toHaveBeenCalledOnce();
  expect(dialog.isConnected).toBe(true);
  expect(dialog.querySelector("h2")?.textContent).toBe("Update “Dusk”?");
  await act(() => root.unmount());
  container.remove();
  Reflect.deleteProperty(Element.prototype, "getAnimations");
  vi.unstubAllGlobals();
});
