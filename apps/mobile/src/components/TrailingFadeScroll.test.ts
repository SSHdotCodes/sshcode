import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("@expo/ui/community/masked-view", () => ({ MaskedView: () => null }));
vi.mock("react-native", () => ({ Platform: { OS: "ios" }, View: () => null }));
vi.mock("react-native-svg", () => ({
  default: () => null,
  Defs: () => null,
  LinearGradient: () => null,
  Rect: () => null,
  Stop: () => null,
}));

import { trailingFadeRowHeight } from "./TrailingFadeScroll";

describe("trailingFadeRowHeight", () => {
  it("keeps the row's height when the chips first report themselves collapsed", () => {
    // Seen on an iPhone 17 Pro: the mask laid the chips out at 0 pt first, they reported
    // 8.67 pt of padding, and a row shrunk to that hid every chip.
    expect(trailingFadeRowHeight(44, 8.666666030883789)).toBe(44);
  });

  it("grows for chips taller than the guess, such as large text sizes", () => {
    expect(trailingFadeRowHeight(44, 58)).toBe(58);
  });
});
