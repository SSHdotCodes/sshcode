import { describe, expect, it } from "vite-plus/test";

import {
  applyHorizontalWheelScroll,
  horizontalScrollFadeClassName,
  measureHorizontalScrollEdges,
} from "./horizontalScroll";

describe("horizontalScroll helpers", () => {
  it("detects start and end overflow edges with a 1px tolerance", () => {
    expect(
      measureHorizontalScrollEdges({ scrollLeft: 0, clientWidth: 200, scrollWidth: 200 }),
    ).toEqual({ start: false, end: false });
    expect(
      measureHorizontalScrollEdges({ scrollLeft: 0, clientWidth: 200, scrollWidth: 320 }),
    ).toEqual({ start: false, end: true });
    expect(
      measureHorizontalScrollEdges({ scrollLeft: 40, clientWidth: 200, scrollWidth: 320 }),
    ).toEqual({ start: true, end: true });
    expect(
      measureHorizontalScrollEdges({ scrollLeft: 120, clientWidth: 200, scrollWidth: 320 }),
    ).toEqual({ start: true, end: false });
  });

  it("maps overflow edges to matching fade mask classes", () => {
    expect(horizontalScrollFadeClassName({ start: false, end: false })).toBeUndefined();
    expect(horizontalScrollFadeClassName({ start: false, end: true })).toContain(
      "black_calc(100%-16px),transparent",
    );
    expect(horizontalScrollFadeClassName({ start: true, end: false })).toContain(
      "transparent,black_16px",
    );
    expect(horizontalScrollFadeClassName({ start: true, end: true })).toContain(
      "transparent,black_16px,black_calc(100%-16px),transparent",
    );
  });

  it("translates vertical wheel deltas only on horizontal-only overflowing strips", () => {
    const strip = {
      scrollLeft: 0,
      clientWidth: 200,
      scrollWidth: 360,
      clientHeight: 32,
      scrollHeight: 32,
    };
    expect(applyHorizontalWheelScroll(strip, 0, 50)).toBe(true);
    expect(strip.scrollLeft).toBe(50);

    // Clamps to maxScrollLeft and ignores when horizontal wheel already dominates.
    expect(applyHorizontalWheelScroll(strip, 60, 10)).toBe(false);
    expect(applyHorizontalWheelScroll(strip, 0, 500)).toBe(true);
    expect(strip.scrollLeft).toBe(160);
    expect(applyHorizontalWheelScroll(strip, 0, 20)).toBe(false);

    // Leaves vertically scrollable regions untouched.
    const verticalList = {
      scrollLeft: 0,
      clientWidth: 200,
      scrollWidth: 360,
      clientHeight: 200,
      scrollHeight: 500,
    };
    expect(applyHorizontalWheelScroll(verticalList, 0, 40)).toBe(false);
    expect(verticalList.scrollLeft).toBe(0);
  });
});
