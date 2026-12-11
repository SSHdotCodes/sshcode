import { describe, expect, it } from "vite-plus/test";

import { getMobileThemeRuntimeVariables } from "../../lib/mobileThemeVariables";
import { getThreadListV2RowAppearance } from "./thread-list-v2-row-appearance";

const APPEARANCES = ["dark", "light"] as const;
const themeFor = (appearance: (typeof APPEARANCES)[number]) =>
  getMobileThemeRuntimeVariables("t3-code", appearance, "ios");

describe("chat row fill", () => {
  it.each(APPEARANCES)("gives a plain row no fill of its own in either list (%s)", (appearance) => {
    const theme = themeFor(appearance);
    // Both lists show the screen color, the wide layout's sidebar column included.
    for (const sidebarPane of [false, true]) {
      const row = getThreadListV2RowAppearance(theme, sidebarPane, false, appearance === "dark");
      expect(row.style.backgroundColor).toBe(theme["--color-screen"]);
      expect(row.swipeBackgroundColor).toBe(theme["--color-screen"]);
    }
  });

  it.each(APPEARANCES)("marks the open chat with an opaque neutral fill (%s)", (appearance) => {
    const theme = themeFor(appearance);
    const row = getThreadListV2RowAppearance(theme, true, true, appearance === "dark");
    expect(row.style.backgroundColor).toMatch(/^#[\da-f]{6}$/i);
    expect(row.style.backgroundColor).not.toBe(theme["--color-screen"]);
    expect(row.surfaceColor).toBe(row.style.backgroundColor);
  });

  it("lifts the open chat in dark and darkens it in light", () => {
    // #0a0a0a under 10% white, and #fcfcfc under 6% black.
    expect(getThreadListV2RowAppearance(themeFor("dark"), true, true, true).surfaceColor).toBe(
      "#232323",
    );
    expect(getThreadListV2RowAppearance(themeFor("light"), true, true, false).surfaceColor).toBe(
      "#ededed",
    );
  });
});
