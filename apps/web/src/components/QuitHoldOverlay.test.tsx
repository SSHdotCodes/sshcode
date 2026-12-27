// @vitest-environment jsdom

import type { DesktopBridge, QuitShortcutHintEvent } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { QuitHoldOverlay } from "./QuitHoldOverlay";

it("only asks for another press when the desktop accepts a second tap", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const onQuitShortcut = vi.fn<NonNullable<DesktopBridge["onQuitShortcut"]>>(() => () => {});
  vi.stubGlobal("desktopBridge", { onQuitShortcut });
  vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() => root.render(<QuitHoldOverlay />));
    const send = (event: QuitShortcutHintEvent) =>
      act(() => onQuitShortcut.mock.calls[0]![0](event));
    send({ state: "down", mode: "hold" });
    expect(container.textContent).toBe("Hold ⌘Q to quit");
    send({ state: "up" });
    send({ state: "down", mode: "double-click" });
    expect(container.textContent).toBe("Press ⌘Q again to quit");
    send({ state: "up" });
    expect(container.textContent).toBe("");
  } finally {
    act(() => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
