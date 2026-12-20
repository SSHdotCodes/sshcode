export interface ReservedRegion {
  readonly kind: "division" | "occlusion";
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface NativeLayoutMetrics {
  readonly width: number;
  readonly height: number;
  readonly hasHinge?: boolean;
  readonly horizontalSizeClass: "compact" | "regular";
  readonly verticalBarEdge: "none" | "left" | "right";
  readonly safeArea: {
    readonly top: number;
    readonly bottom: number;
    readonly left: number;
    readonly right: number;
  };
  readonly reservedRegions: ReadonlyArray<ReservedRegion>;
}

/** A compact Duo has one column. UIKit reports the strip to the incoming
 * screen a layout pass before SafeAreaView applies it. Use the window's
 * existing reservation from the start. Split layouts own their own edges. */
export function compactColumnPadding(window: NativeLayoutMetrics | null) {
  if (
    !window ||
    window.horizontalSizeClass !== "compact" ||
    window.verticalBarEdge === "none" ||
    window.safeArea[window.verticalBarEdge] <= 0
  )
    return undefined;
  return { paddingLeft: window.safeArea.left, paddingRight: window.safeArea.right };
}

/** Inside a horizontally inset column, only new hinge/occlusion bounds
 * can consume more horizontal space. Never subtract the side strip twice. */
export function insetColumnMetrics(metrics: NativeLayoutMetrics | null) {
  if (!metrics || (metrics.safeArea.left === 0 && metrics.safeArea.right === 0)) return metrics;
  return { ...metrics, safeArea: { ...metrics.safeArea, left: 0, right: 0 } };
}

/**
 * Keep bottom controls in one usable region. A book-like fold selects the
 * larger side; a horizontal fold leaves the controls on the lower display.
 * Text and other scrollable content can continue to use the full canvas.
 */
export function deriveBottomControlInsets(metrics: NativeLayoutMetrics | null) {
  if (!metrics) return { left: 0, right: 0, bottom: 0 };
  let left = metrics.safeArea.left;
  let right = metrics.width - metrics.safeArea.right;
  let bottom = metrics.height;
  for (const region of metrics.reservedRegions) {
    const x = Math.max(left, region.x);
    const endX = Math.min(right, region.x + region.width);
    const y = Math.max(0, region.y);
    const endY = Math.min(bottom, region.y + region.height);
    if (endX <= x || endY <= y) continue;
    if (region.kind === "division" && region.height >= metrics.height / 2) {
      if (right - endX >= x - left) left = endX;
      else right = x;
    } else if (endY >= bottom - metrics.safeArea.bottom) {
      // An occlusion at the bottom can also occupy just one corner.
      if (region.width >= right - left) bottom = y;
      else if (right - endX >= x - left) left = endX;
      else right = x;
    }
  }
  return { left, right: metrics.width - right, bottom: metrics.height - bottom };
}

/**
 * Usable horizontal span after subtracting safe-area insets such as the folded
 * iPhone Duo's 84 pt right-edge system bar.
 */
export function usableHorizontalWidth(
  width: number,
  safeArea: { readonly left: number; readonly right: number },
): number {
  return Math.max(0, width - safeArea.left - safeArea.right);
}

/**
 * Whether UIKit places floating workspace controls at the bottom edge of the
 * phone column. On devices with a vertical edge strip (folded/unfolded Duo),
 * UIKit owns the side rail instead, so no bottom fade mask is needed.
 */
export function hasFloatingBottomControls(metrics: NativeLayoutMetrics | null): boolean {
  return (metrics?.verticalBarEdge ?? "none") === "none";
}

/**
 * Whether search, filters and compose share one floating bottom toolbar. Needs
 * Liquid Glass; the unfolded Duo's regular-width panes use the side rail.
 */
export function usesMailSearchToolbar(
  liquidGlass: boolean,
  metrics: NativeLayoutMetrics | null,
): boolean {
  return (
    liquidGlass &&
    (metrics === null ||
      metrics.horizontalSizeClass === "compact" ||
      metrics.verticalBarEdge === "none")
  );
}

/**
 * Where a sheet with Save or Done in its header puts search. Liquid Glass
 * phones float it in the bottom toolbar. On the folded Duo's side rail that
 * toolbar joins the header, where UIKit drops Save to fit it, so the sheet
 * keeps search in its content. Without the toolbar, search sits in the header.
 */
export function sheetSearchPlacement(
  liquidGlass: boolean,
  metrics: NativeLayoutMetrics | null,
): "bottom-toolbar" | "content" | "header" {
  if (!usesMailSearchToolbar(liquidGlass, metrics)) return "header";
  return hasFloatingBottomControls(metrics) ? "bottom-toolbar" : "content";
}
