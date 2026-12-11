import { describe, expect, it } from "vite-plus/test";

import {
  defaultSessionAuraEffect,
  resolveSessionAuraEffect,
  vividColorFromRgba,
  vividColorFromSvgText,
} from "./aura.ts";

describe("session aura", () => {
  it("gives a bot chat lightning and honours explicit picks", () => {
    expect(defaultSessionAuraEffect("bot")).toBe("lightning");
    expect(resolveSessionAuraEffect("auto", "bot")).toBe("lightning");
    expect(resolveSessionAuraEffect("embers", "bot")).toBe("embers");
    expect(resolveSessionAuraEffect("none", "bot")).toBeNull();
    expect(resolveSessionAuraEffect(undefined, null)).toBe("waves");
  });

  it("varies the effect between chats on one topic, steadily per chat", () => {
    const picks = Array.from({ length: 200 }, (_, index) =>
      defaultSessionAuraEffect("bot", `thread-${index}`),
    );
    const counts = new Map<string, number>();
    for (const pick of picks) counts.set(pick, (counts.get(pick) ?? 0) + 1);
    expect([...counts.keys()].toSorted()).toEqual(["glyphs", "grid", "lightning"]);
    expect(counts.get("lightning")!).toBeGreaterThan(70);
    expect(defaultSessionAuraEffect("bot", "thread-7")).toBe(picks[7]);
  });

  it("picks the vivid green of a mostly dark logo", () => {
    const pixels: number[] = [];
    for (let i = 0; i < 400; i++) pixels.push(12, 14, 13, 255);
    for (let i = 0; i < 60; i++) pixels.push(34, 212, 127, 255);
    for (let i = 0; i < 40; i++) pixels.push(240, 240, 240, 255);
    expect(vividColorFromRgba(pixels)).toMatch(/^#2[0-9a-f]d[0-9a-f]7[0-9a-f]$/);
  });

  it("finds no color in a gray picture and reads SVG fills", () => {
    expect(vividColorFromRgba([128, 128, 128, 255, 30, 30, 30, 255])).toBeNull();
    expect(
      vividColorFromSvgText(
        '<svg><path fill="#111"/><circle fill="#00f5a0"/><rect stroke="#00F5A0"/></svg>',
      ),
    ).toBe("#00f5a0");
  });
});
