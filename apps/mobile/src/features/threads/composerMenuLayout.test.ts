import { describe, expect, it } from "vite-plus/test";
import { composerMenuLayout } from "./composerMenuLayout";

const screen = {
  composerTop: 500,
  headerBottom: 104,
  safeTop: 60,
  labelHeight: 28,
  rowHeights: Array<number>(20).fill(41),
};

describe("composerMenuLayout", () => {
  it("fits whole rows below the title on a tall phone", () => {
    expect(composerMenuLayout(screen)).toEqual({ bottom: 492, maxHeight: 28 + 8 * 41 });
  });

  it("keeps the best three above the keyboard on the folded Duo", () => {
    // IMG_0071 at 3x: title ends at 242px, composer begins at 667px.
    const frame = composerMenuLayout({ ...screen, composerTop: 222, headerBottom: 81, safeTop: 0 });
    expect(frame).toEqual({ bottom: 214, maxHeight: 151 });
    expect(frame.bottom - frame.maxHeight).toBe(63);
  });

  it("uses the title band for taller commands but never the status area", () => {
    const frame = composerMenuLayout({
      ...screen,
      composerTop: 235,
      headerBottom: 116,
      rowHeights: [70, 65, 70],
    });
    expect(frame).toEqual({ bottom: 227, maxHeight: 163 });
    expect(frame.bottom - frame.maxHeight).toBeGreaterThanOrEqual(screen.safeTop);
  });

  it("grows back to fit every result when the keyboard closes", () => {
    expect(
      composerMenuLayout({ ...screen, composerTop: 730, rowHeights: [41, 41, 41, 41, 41] }),
    ).toEqual({ bottom: 722, maxHeight: 233 });
  });

  it("keeps the title clear when three rows fit exactly", () => {
    expect(composerMenuLayout({ ...screen, composerTop: 263 })).toEqual({
      bottom: 255,
      maxHeight: 151,
    });
  });

  it("never returns negative space when the composer fills the screen", () => {
    expect(composerMenuLayout({ ...screen, composerTop: 66 }).maxHeight).toBe(0);
  });
});
