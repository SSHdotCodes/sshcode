import { describe, expect, it } from "vite-plus/test";

import { keepOpenRoutePresentation } from "./sheet-presentation";

describe("keepOpenRoutePresentation", () => {
  it("keeps an open sheet's presentation through a fold and an unfold", () => {
    const memory = new Map<string, boolean>();
    const open = ["home", "thread", "settings"];
    // Opened folded, as a form sheet over the chat.
    expect(
      keepOpenRoutePresentation(memory, {
        routeKey: "settings",
        openRouteKeys: open,
        current: false,
      }),
    ).toBe(false);
    // Unfolding asks for a card. Switching would dismiss the sheet and push a fresh card.
    expect(
      keepOpenRoutePresentation(memory, {
        routeKey: "settings",
        openRouteKeys: open,
        current: true,
      }),
    ).toBe(false);
    expect(
      keepOpenRoutePresentation(memory, {
        routeKey: "settings",
        openRouteKeys: open,
        current: false,
      }),
    ).toBe(false);
  });

  it("opens the next sheet with the window's current presentation", () => {
    const memory = new Map<string, boolean>();
    keepOpenRoutePresentation(memory, {
      routeKey: "settings-1",
      openRouteKeys: ["home", "settings-1"],
      current: false,
    });
    // Settings closed, the Duo unfolded, and Settings opened again.
    expect(
      keepOpenRoutePresentation(memory, {
        routeKey: "settings-2",
        openRouteKeys: ["home", "settings-2"],
        current: true,
      }),
    ).toBe(true);
    expect([...memory.keys()]).toEqual(["settings-2"]);
  });
});
