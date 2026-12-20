import { describe, expect, it } from "vite-plus/test";
import {
  deriveBottomControlInsets,
  compactColumnPadding,
  insetColumnMetrics,
  hasFloatingBottomControls,
  sheetSearchPlacement,
  usableHorizontalWidth,
  type NativeLayoutMetrics,
} from "./reserved-regions";
import { deriveLayout, deriveWorkspacePaneLayout } from "./layout";

const innerDisplay: NativeLayoutMetrics = {
  width: 960,
  height: 560,
  horizontalSizeClass: "regular",
  verticalBarEdge: "right",
  safeArea: { top: 0, bottom: 20, left: 8, right: 72 },
  reservedRegions: [],
};

describe("bottom controls around reserved regions", () => {
  it("respects asymmetric side controls without reserving the bottom twice", () => {
    expect(deriveBottomControlInsets(innerDisplay)).toEqual({ left: 8, right: 72, bottom: 0 });
  });

  it("leaves ordinary non-native clients unchanged", () => {
    expect(deriveBottomControlInsets(null)).toEqual({ left: 0, right: 0, bottom: 0 });
  });

  it("keeps the editor entirely on one side of a book fold", () => {
    const insets = deriveBottomControlInsets({
      ...innerDisplay,
      reservedRegions: [{ kind: "division", x: 456, y: 0, width: 48, height: 560 }],
    });
    expect(insets).toEqual({ left: 8, right: 504, bottom: 0 });
    expect(innerDisplay.width - insets.left - insets.right).toBeGreaterThan(320);
  });

  it("keeps controls below a horizontal fold in a hands-free pose", () => {
    expect(
      deriveBottomControlInsets({
        ...innerDisplay,
        reservedRegions: [{ kind: "division", x: 0, y: 240, width: 960, height: 40 }],
      }),
    ).toEqual({ left: 8, right: 72, bottom: 0 });
  });

  it("moves a control away from a bottom camera while leaving a top camera alone", () => {
    expect(
      deriveBottomControlInsets({
        ...innerDisplay,
        reservedRegions: [
          { kind: "occlusion", x: 8, y: 0, width: 60, height: 60 },
          { kind: "occlusion", x: 8, y: 510, width: 60, height: 50 },
        ],
      }),
    ).toEqual({ left: 68, right: 72, bottom: 0 });
  });

  it("restores the full editor width when the device opens flat", () => {
    const folded = {
      ...innerDisplay,
      reservedRegions: [{ kind: "division" as const, x: 456, y: 0, width: 48, height: 560 }],
    };
    expect(deriveBottomControlInsets(folded)).not.toEqual(deriveBottomControlInsets(innerDisplay));
    expect(deriveBottomControlInsets(innerDisplay)).toEqual({ left: 8, right: 72, bottom: 0 });
  });

  it("computes usable horizontal width without the folded Duo right strip", () => {
    expect(usableHorizontalWidth(466, { left: 0, right: 84 })).toBe(382);
    expect(usableHorizontalWidth(402, { left: 0, right: 0 })).toBe(402);
    expect(usableHorizontalWidth(60, { left: 0, right: 84 })).toBe(0);
  });

  it("omits the floating bottom controls fade when system bars sit on a vertical edge", () => {
    expect(hasFloatingBottomControls(null)).toBe(true);
    expect(hasFloatingBottomControls({ ...innerDisplay, verticalBarEdge: "none" })).toBe(true);
    expect(hasFloatingBottomControls({ ...innerDisplay, verticalBarEdge: "right" })).toBe(false);
    expect(hasFloatingBottomControls({ ...innerDisplay, verticalBarEdge: "left" })).toBe(false);
  });
});

describe("sheet search placement", () => {
  const phone: NativeLayoutMetrics = {
    width: 402,
    height: 874,
    horizontalSizeClass: "compact",
    verticalBarEdge: "none",
    safeArea: { top: 62, bottom: 34, left: 0, right: 0 },
    reservedRegions: [],
  };
  // The folded Duo's outer display, with its system bar on the right edge.
  const foldedDuo: NativeLayoutMetrics = {
    ...phone,
    width: 466,
    height: 678,
    verticalBarEdge: "right",
    safeArea: { top: 24, bottom: 0, left: 0, right: 84 },
  };

  it("keeps search out of the folded Duo's header, which must fit Save", () => {
    expect(sheetSearchPlacement(true, foldedDuo)).toBe("content");
    expect(sheetSearchPlacement(true, { ...foldedDuo, verticalBarEdge: "left" })).toBe("content");
  });

  it("leaves search where it was on every other layout", () => {
    expect(sheetSearchPlacement(true, phone)).toBe("bottom-toolbar");
    expect(sheetSearchPlacement(true, null)).toBe("bottom-toolbar");
    expect(sheetSearchPlacement(true, { ...innerDisplay, width: 951, height: 669 })).toBe("header");
    expect(sheetSearchPlacement(false, phone)).toBe("header");
    expect(sheetSearchPlacement(false, foldedDuo)).toBe("header");
  });
});

describe("Duo workspace sizing", () => {
  // The unfolded inner display held like a book, as the iPhone Duo simulator reports it.
  const unfoldedDisplay: NativeLayoutMetrics = { ...innerDisplay, width: 951, height: 669 };

  it("shows both columns on the unfolded inner display", () => {
    const layout = deriveLayout({ ...unfoldedDisplay, nativeMetrics: unfoldedDisplay });
    expect(layout.usesSplitView).toBe(true);
    expect(
      deriveWorkspacePaneLayout({
        layout,
        viewportWidth: unfoldedDisplay.width,
        primarySidebarPreferredVisible: true,
        auxiliaryPanePreferredVisible: false,
      }).contentPaneWidth,
    ).toBeGreaterThan(320);
  });

  it("keeps an ordinary phone compact when it rotates", () => {
    expect(deriveLayout({ width: 852, height: 393 }).usesSplitView).toBe(false);
    for (const [width, height] of [
      [932, 430],
      [650, 500],
    ]) {
      const metrics: NativeLayoutMetrics = {
        ...innerDisplay,
        width: width!,
        height: height!,
        verticalBarEdge: "none",
        safeArea: { top: 0, bottom: 20, left: 59, right: 59 },
      };
      expect(deriveLayout({ ...metrics, nativeMetrics: metrics }).usesSplitView).toBe(false);
      const cameraMetrics = {
        ...metrics,
        reservedRegions: [{ kind: "occlusion" as const, x: 0, y: 0, width: 60, height: 60 }],
      };
      expect(deriveLayout({ ...cameraMetrics, nativeMetrics: cameraMetrics }).usesSplitView).toBe(
        false,
      );
    }
    expect(
      deriveLayout({
        width: 960,
        height: 560,
        nativeMetrics: {
          ...innerDisplay,
          horizontalSizeClass: "compact",
        },
      }).usesSplitView,
    ).toBe(false);
  });

  it("requires enough safe width for both panes in a multitasking window", () => {
    const metrics = { ...unfoldedDisplay, width: 660 };
    expect(deriveLayout({ ...metrics, nativeMetrics: metrics }).usesSplitView).toBe(false);
  });

  it("aligns the panes to the book fold and accounts for the reserved gap", () => {
    const metrics = {
      ...unfoldedDisplay,
      reservedRegions: [{ kind: "division" as const, x: 456, y: 0, width: 48, height: 669 }],
    };
    const layout = deriveLayout({ ...metrics, nativeMetrics: metrics });
    expect(layout.listPaneWidth).toBe(456);
    expect(layout.listPaneGap).toBe(48);
    const panes = deriveWorkspacePaneLayout({
      layout,
      viewportWidth: 951,
      primarySidebarPreferredVisible: true,
      auxiliaryPanePreferredVisible: false,
    });
    expect(panes.contentPaneWidth).toBe(447);
    expect(
      deriveWorkspacePaneLayout({
        layout,
        viewportWidth: 951,
        primarySidebarPreferredVisible: false,
        auxiliaryPanePreferredVisible: false,
      }).contentPaneWidth,
    ).toBe(951);
  });
});
describe("Duo chat navigation", () => {
  it.each(["left", "right"] as const)(
    "reserves the %s strip exactly once during the push",
    (edge) => {
      const compact = {
        ...innerDisplay,
        width: 466,
        height: 678,
        verticalBarEdge: edge,
        horizontalSizeClass: "compact" as const,
        safeArea: { left: 0, right: 0, top: 82, bottom: 34, [edge]: 84 },
      };
      const padding = compactColumnPadding(compact)!;
      const width = compact.width - padding.paddingLeft - padding.paddingRight;
      for (const reported of [84, 0, 84, 0]) {
        const incoming = { ...compact, width, safeArea: { ...compact.safeArea, [edge]: reported } };
        const body = insetColumnMetrics(incoming)!;
        expect(usableHorizontalWidth(body.width, body.safeArea)).toBe(382);
        expect(deriveBottomControlInsets(body)).toEqual({ left: 0, right: 0, bottom: 0 });
        expect(body.safeArea.top).toBe(82);
      }
    },
  );
  it("leaves split columns, missing metrics and phones without a side bar to UIKit", () => {
    expect(compactColumnPadding(innerDisplay)).toBeUndefined();
    expect(compactColumnPadding(null)).toBeUndefined();
    expect(
      compactColumnPadding({
        ...innerDisplay,
        horizontalSizeClass: "compact",
        verticalBarEdge: "none",
      }),
    ).toBeUndefined();
    expect(insetColumnMetrics(null)).toBeNull();
  });
});
