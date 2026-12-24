// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { ScrollArea } from "./scroll-area";

it("frames the area only for focus that came from the keyboard", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<ScrollArea>Text</ScrollArea>));
    const viewport = host.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    viewport.tabIndex = 0;
    const focusVisible = vi.spyOn(viewport, "matches");
    // The browser says how the focus came: a click first, then the Tab key.
    for (const [fromKeyboard, clicked] of [
      [false, true],
      [true, false],
    ] as const) {
      focusVisible.mockReturnValue(fromKeyboard);
      await act(async () => viewport.focus());
      expect(viewport.hasAttribute("data-clicked")).toBe(clicked);
      await act(async () => viewport.blur());
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
