import { describe, expect, it } from "vite-plus/test";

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

  it("turns the second color by the chat's shift and keeps lightness", () => {
    const [, , hue] = parseAuraColor("#35e07a")!;
    const lightness = 0.74;
    // Out-of-gamut channels clip (as Chromium draws oklch), so chroma may drop a little.
    const turned = parseAuraColor(auraPalette("#35e07a", 40, true).aura2())!;
    expect(turned[2]).toBeCloseTo(hue + 40, 0);
    expect(turned[0]).toBeCloseTo(lightness, 1);
  });

  it("mixes cores toward white on dark screens and toward black on light ones", () => {
    const sum = (color: string) => rgb(color).reduce((total, channel) => total + channel, 0);
    const base = sum(auraPalette("#3fb6ff", 30, true).aura());
    expect(sum(auraPalette("#3fb6ff", 30, true).core())).toBeGreaterThan(base);
    expect(sum(auraPalette("#3fb6ff", 30, true).hot())).toBeGreaterThan(
      sum(auraPalette("#3fb6ff", 30, true).core()),
    );
    expect(sum(auraPalette("#3fb6ff", 30, false).core())).toBeLessThan(base);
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
