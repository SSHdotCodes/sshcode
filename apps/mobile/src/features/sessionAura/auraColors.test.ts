import { describe, expect, it } from "vite-plus/test";
import { TITLE_COLORS } from "@t3tools/shared/titleLook";

import { auraPalette, auraSwatch, glowColor, hueAuraColor, parseAuraColor } from "./auraColors";

const rgb = (text: string) =>
  text
    .match(/\d+(?:\.\d+)?/g)!
    .slice(0, 3)
    .map(Number);

describe("aura colors", () => {
  it("reads the colors the web hands over and round-trips sRGB", () => {
    expect(auraSwatch("#35e07a")).toBe("rgb(53, 224, 122)");
    expect(auraSwatch("#fff")).toBe("rgb(255, 255, 255)");
    expect(parseAuraColor(hueAuraColor(150))).toEqual([0.76, 0.16, 150]);
    expect(parseAuraColor("oklch(76% 0.16 150deg)")).toEqual([0.76, 0.16, 150]);
    expect(parseAuraColor("tomato")).toBeNull();
  });

  it("keeps the chosen hue through the entire range of shading on both themes", () => {
    for (const { hex } of Object.values(TITLE_COLORS)) {
      const hue = parseAuraColor(hex)![2];
      for (const shade of [-0.076, 0.076]) {
        for (const dark of [true, false]) {
          const palette = auraPalette(hex, shade, dark);
          for (const channel of [palette.aura, palette.aura2, palette.aura3]) {
            const delta = Math.abs(parseAuraColor(channel())![2] - hue);
            expect(Math.min(delta, 360 - delta)).toBeLessThan(2);
          }
        }
      }
    }
  });

  it("mixes cores toward white on dark screens and toward black on light ones", () => {
    const sum = (color: string) => rgb(color).reduce((total, channel) => total + channel, 0);
    const base = sum(auraPalette("#3fb6ff", 0.03, true).aura());
    expect(sum(auraPalette("#3fb6ff", 0.03, true).core())).toBeGreaterThan(base);
    expect(sum(auraPalette("#3fb6ff", 0.03, true).hot())).toBeGreaterThan(
      sum(auraPalette("#3fb6ff", 0.03, true).core()),
    );
    expect(sum(auraPalette("#3fb6ff", 0.03, false).core())).toBeLessThan(base);
  });

  it("quiets the chat's color: same hue, lightness 0.74, chroma at most 0.11", () => {
    const [lightness, chroma, hue] = parseAuraColor(auraPalette("#ff2a6d", 0, true).aura())!;
    expect(lightness).toBeCloseTo(0.74, 1);
    expect(chroma).toBeLessThanOrEqual(0.115);
    expect(hue).toBeCloseTo(parseAuraColor("#ff2a6d")![2], -1);
    expect(auraPalette("#ff2a6d", 0, true).aura(0.3)).toMatch(/^rgba\(\d+, \d+, \d+, 0\.3\)$/);
  });

  it("brightens a picture's color to glow, keeping its hue", () => {
    const [lightness, chroma, hue] = parseAuraColor(glowColor("#0a2a12"))!;
    expect(lightness).toBe(0.78);
    expect(chroma).toBeGreaterThanOrEqual(0.12);
    expect(hue).toBeCloseTo(parseAuraColor("#0a2a12")![2], 0);
    expect(parseAuraColor(glowColor("#ff0000"))![1]).toBeLessThanOrEqual(0.22);
  });
});
