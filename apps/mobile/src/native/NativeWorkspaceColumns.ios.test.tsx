// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { NativeLayoutMetrics } from "../lib/reserved-regions";

const harness = vi.hoisted(() => ({
  isPad: false,
  metrics: null as NativeLayoutMetrics | null,
}));

vi.mock("expo", () => ({
  requireOptionalNativeModule: () => ({
    supportsWorkspaceColumns: true,
    ViewPrototypes: { T3NativeControls_LayoutMetrics: {} },
  }),
}));
vi.mock("react-native", () => ({
  Platform: {
    OS: "ios",
    get isPad() {
      return harness.isPad;
    },
  },
}));
vi.mock("./native-layout-metrics", () => ({
  useNativeLayoutMetrics: () => harness.metrics,
}));

// The unfolded iPhone Duo once the hinge interaction has reported.
const unfoldedDuo: NativeLayoutMetrics = {
  width: 951,
  height: 669,
  hasHinge: true,
  horizontalSizeClass: "regular",
  verticalBarEdge: "right",
  safeArea: { top: 0, bottom: 20, left: 0, right: 54 },
  reservedRegions: [],
};

async function readNativeColumns() {
  vi.resetModules();
  const { useNativeWorkspaceColumnsSupported } = await import("./NativeWorkspaceColumns.ios");
  const seen: boolean[] = [];
  function Probe() {
    seen.push(useNativeWorkspaceColumnsSupported());
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(<Probe />));
  act(() => root.unmount());
  return seen.at(-1);
}

describe("useNativeWorkspaceColumnsSupported", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    harness.isPad = false;
    harness.metrics = null;
  });

  it("keeps an iPhone on the phone navigator after its hinge reports", async () => {
    harness.metrics = null;
    expect(await readNativeColumns()).toBe(false);
    // Swapping hosts here would remount the open chat on the Duo's first unfold.
    harness.metrics = unfoldedDuo;
    expect(await readNativeColumns()).toBe(false);
  });

  it("gives iPad the native columns", async () => {
    harness.isPad = true;
    harness.metrics = { ...unfoldedDuo, hasHinge: false, verticalBarEdge: "none" };
    expect(await readNativeColumns()).toBe(true);
  });
});
