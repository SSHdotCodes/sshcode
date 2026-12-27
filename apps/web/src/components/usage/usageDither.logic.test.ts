import { describe, expect, it } from "vite-plus/test";
import { barLayout, blockLevel, blockRows } from "./usageDither.logic";

describe("blockLevel", () => {
  it("has a solid edge over a body that thins toward its foot without emptying", () => {
    const levels = Array.from({ length: 30 }, (_, depth) => blockLevel(depth, 30));

    expect(levels[0]).toBe(1);
    for (let depth = 1; depth < levels.length; depth++)
      expect(levels[depth]!).toBeLessThan(levels[depth - 1]!);
    expect(levels.at(-1)!).toBeGreaterThan(0.3);
    expect(blockLevel(0, 1)).toBe(1);
  });
});

describe("barLayout", () => {
  it("keeps every bar the same width, inside the plot and clear of the next", () => {
    for (const periods of [1, 2, 7, 24, 30, 31, 90]) {
      for (let width = 180; width <= 1900; width += 37) {
        for (const ratio of [1, 2]) {
          const { pitch, tiles, lefts } = barLayout(periods, width * ratio, 5 * ratio);
          const at = `${periods} periods, ${width} wide, ${ratio}x`;

          expect(lefts, at).toHaveLength(periods);
          expect(lefts[0]!, at).toBeGreaterThanOrEqual(-1);
          expect(lefts.at(-1)! + tiles * pitch, at).toBeLessThanOrEqual(width * ratio + 1);
          for (let index = 1; index < periods; index++)
            expect(lefts[index]! - lefts[index - 1]!, at).toBeGreaterThanOrEqual(tiles * pitch);
        }
      }
    }
  });

  it("leaves a gap between days where there is room for one", () => {
    const { pitch, tiles, lefts } = barLayout(7, 455, 5);

    expect(tiles * pitch).toBe(45);
    expect(lefts[1]! - lefts[0]!).toBe(65);
  });
});

describe("blockRows", () => {
  it("stacks each block on the one below, and the bar is as tall as its total", () => {
    expect(blockRows([0.5, 0.25, 0.1], 40)).toEqual([
      { from: 0, to: 20 },
      { from: 20, to: 30 },
      { from: 30, to: 34 },
    ]);
    const thirds = blockRows([1 / 3, 1 / 3, 1 / 3], 10);
    expect(thirds.at(-1)!.to).toBe(10);
  });

  it("draws nothing for a period without usage, at any height", () => {
    for (let rows = 1; rows < 60; rows++)
      expect(blockRows([0, 0], rows).every(({ from, to }) => from === 0 && to === 0)).toBe(true);
  });
});
