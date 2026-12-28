// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

// All three choices fit on screen. jsdom cannot measure a virtualized row.
vi.mock("@legendapp/list/react", () => ({
  LegendList: ({
    data,
    renderItem,
  }: {
    data: string[];
    renderItem: (row: { item: string; index: number }) => ReactNode;
  }) => data.map((item, index) => renderItem({ item, index })),
}));

it("reopens on the selected font after a search that excluded it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("queryLocalFonts", async () => [{ family: "Alpha" }, { family: "Bravo" }]);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    const { FontFamilyPicker, discoverInstalledFonts } = await import("./FontFamilyPicker");
    discoverInstalledFonts();
    await act(async () =>
      root.render(
        <FontFamilyPicker
          ariaLabel="Font"
          defaultFamily="Default"
          selectedFamily="Bravo"
          onSelect={vi.fn()}
        />,
      ),
    );
    const open = () => act(async () => container.querySelector("button")!.click());
    const active = () => document.querySelector('[role="option"][data-highlighted]')?.textContent;
    await open();
    expect(active()).toBe("Bravo");
    const input = document.querySelector<HTMLInputElement>('input[placeholder="Search fonts…"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "Alpha",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(document.querySelector('[role="listbox"]')?.textContent).toBe("Alpha");
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    await open();
    expect(active()).toBe("Bravo");
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
