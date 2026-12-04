// @vitest-environment jsdom
import { act, createElement, useEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

type LayoutCallback = (event: {
  readonly nativeEvent: { readonly layout: { readonly width: number; readonly height: number } };
}) => void;

const harness = vi.hoisted(() => ({
  fontScale: 1,
  layoutHandlers: new Map<string, LayoutCallback>(),
  nextId: 0,
}));

vi.mock("react-native", () => ({
  Pressable: (props: { readonly children?: ReactNode; readonly onPress?: () => void }) =>
    createElement("button", { type: "button", onClick: props.onPress }, props.children),
  StyleSheet: { absoluteFill: {} },
  useWindowDimensions: () => ({
    width: 390,
    height: 844,
    scale: 3,
    fontScale: harness.fontScale,
  }),
  View: (props: { readonly children?: ReactNode; readonly onLayout?: LayoutCallback }) => {
    const id = props.onLayout ? `view-${harness.nextId++}` : undefined;
    if (id && props.onLayout) harness.layoutHandlers.set(id, props.onLayout);
    return createElement("div", id ? { "data-layout-id": id } : null, props.children);
  },
}));

vi.mock("react-native-svg", () => ({
  default: (props: { readonly children?: ReactNode }) => createElement("svg", null, props.children),
  Defs: (props: { readonly children?: ReactNode }) => createElement("defs", null, props.children),
  LinearGradient: (props: { readonly children?: ReactNode }) =>
    createElement("linearGradient", null, props.children),
  Rect: () => createElement("rect"),
  Stop: () => createElement("stop"),
}));

vi.mock("../components/AppText", () => ({
  AppText: (props: { readonly children?: ReactNode }) =>
    createElement("span", null, props.children),
}));

import { UserMessageDisclosure } from "./UserMessageDisclosure";
import {
  USER_MESSAGE_FOLDED_LINES,
  USER_MESSAGE_THRESHOLD_LINES,
} from "./userMessageDisclosure.logic";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  harness.fontScale = 1;
  harness.layoutHandlers.clear();
  harness.nextId = 0;
  host = document.createElement("div");
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

function layoutNodes(): Array<LayoutCallback> {
  return [...host.querySelectorAll<HTMLElement>("[data-layout-id]")].map((element) => {
    const handler = harness.layoutHandlers.get(element.dataset.layoutId ?? "");
    if (!handler) throw new Error(`Missing layout handler for ${element.dataset.layoutId}`);
    return handler;
  });
}

function fireProbeLayout(lines: number, width: number, height: number): boolean {
  const probe = host.querySelector(`[data-probe-lines="${lines}"][data-measuring="true"]`);
  const layoutHost = probe?.closest<HTMLElement>("[data-layout-id]");
  if (!layoutHost) return false;
  const handler = harness.layoutHandlers.get(layoutHost.dataset.layoutId ?? "");
  if (!handler) throw new Error(`Missing layout handler for ${layoutHost.dataset.layoutId}`);
  handler({ nativeEvent: { layout: { width, height } } });
  return true;
}

describe("UserMessageDisclosure", () => {
  it("keeps ordinary user messages mounted once across initial layout with zero probes", () => {
    let childMounts = 0;
    let childUnmounts = 0;
    function NativeMarkdownChild() {
      useEffect(() => {
        childMounts += 1;
        return () => {
          childUnmounts += 1;
        };
      }, []);
      return createElement("p", { "data-testid": "visible-markdown" }, "Short message");
    }

    const renderText = vi.fn((lines: number, measuring?: boolean) =>
      createElement("p", {
        "data-probe-lines": String(lines),
        "data-measuring": String(Boolean(measuring)),
      }),
    );
    act(() => {
      root.render(
        <UserMessageDisclosure
          expanded={false}
          onToggle={vi.fn()}
          fadeColor="#000"
          linkColor="#fff"
          lineHeight={20}
          renderText={renderText}
        >
          <NativeMarkdownChild />
        </UserMessageDisclosure>,
      );
    });
    expect(childMounts).toBe(1);
    expect(childUnmounts).toBe(0);

    const [outerLayout] = layoutNodes();
    expect(outerLayout).toBeDefined();

    act(() => {
      outerLayout!({ nativeEvent: { layout: { width: 240, height: 40 } } });
    });

    // Child stays mounted without a 0 -> width remount, and short text mounts no probes.
    expect(childMounts).toBe(1);
    expect(childUnmounts).toBe(0);
    expect(renderText).not.toHaveBeenCalled();
  });

  it("folds tall messages without remounting on first layout and re-evaluates on width resize", () => {
    let childMounts = 0;
    let childUnmounts = 0;
    function NativeMarkdownChild() {
      useEffect(() => {
        childMounts += 1;
        return () => {
          childUnmounts += 1;
        };
      }, []);
      return createElement("p", { "data-visible-full": "true" }, "Long message");
    }

    const renderText = vi.fn((lines: number, measuring?: boolean) =>
      createElement("p", {
        "data-probe-lines": String(lines),
        "data-measuring": String(Boolean(measuring)),
      }),
    );
    act(() => {
      root.render(
        <UserMessageDisclosure
          expanded={false}
          onToggle={vi.fn()}
          fadeColor="#000"
          linkColor="#fff"
          lineHeight={20}
          renderText={renderText}
        >
          <NativeMarkdownChild />
        </UserMessageDisclosure>,
      );
    });
    expect(childMounts).toBe(1);
    expect(childUnmounts).toBe(0);

    act(() => {
      layoutNodes()[0]!({ nativeEvent: { layout: { width: 300, height: 500 } } });
    });

    // First 0 -> 300 layout keeps the visible child mounted while probing CommonMark heights.
    expect(childMounts).toBe(1);
    expect(childUnmounts).toBe(0);
    expect(renderText).toHaveBeenCalledWith(0, true);
    expect(renderText).toHaveBeenCalledWith(USER_MESSAGE_THRESHOLD_LINES, true);

    act(() => {
      expect(fireProbeLayout(0, 300, 500)).toBe(true);
      expect(fireProbeLayout(USER_MESSAGE_THRESHOLD_LINES, 300, 280)).toBe(true);
    });

    // Now collapsed to folded lines with "Show more" and probes unmounted.
    expect(renderText).toHaveBeenCalledWith(USER_MESSAGE_FOLDED_LINES);
    expect(host.textContent).toContain("Show more");
    expect(host.querySelector("[data-visible-full]")).toBeNull();
    expect(host.querySelector('[data-measuring="true"]')).toBeNull();

    // Widening the container invalidates stale width=300 measurements and re-measures at width=600.
    act(() => {
      layoutNodes()[0]!({ nativeEvent: { layout: { width: 600, height: 220 } } });
    });
    expect(host.querySelector("[data-visible-full]")).not.toBeNull();

    act(() => {
      expect(fireProbeLayout(0, 600, 220)).toBe(true);
      expect(fireProbeLayout(USER_MESSAGE_THRESHOLD_LINES, 600, 220)).toBe(true);
    });
    // At width=600 the message fits within the threshold, so it stays unfolded with no button.
    expect(host.querySelector("[data-visible-full]")).not.toBeNull();
    expect(host.textContent).not.toContain("Show more");
    expect(host.querySelector('[data-measuring="true"]')).toBeNull();
  });

  it("folds when CommonMark exceeds 14 lines even if visible GFM wrapped shorter (e.g. strikethrough)", () => {
    const renderText = vi.fn((lines: number, measuring?: boolean) =>
      createElement("p", {
        "data-probe-lines": String(lines),
        "data-measuring": String(Boolean(measuring)),
      }),
    );
    act(() => {
      root.render(
        <UserMessageDisclosure
          expanded={false}
          onToggle={vi.fn()}
          fadeColor="#000"
          linkColor="#fff"
          lineHeight={20}
          renderText={renderText}
        >
          <p data-visible-full="true">~~struck text~~ repeated near wrap boundary</p>
        </UserMessageDisclosure>,
      );
    });

    // Visible GFM child lays out at 13 lines (260px), above the 10-line probe gate (200px).
    act(() => {
      for (const handler of layoutNodes()) {
        handler({ nativeEvent: { layout: { width: 300, height: 260 } } });
      }
    });

    // Both CommonMark probes (unclamped 0 and clamped 14) must be measured so the fold decision
    // compares heights from the same renderer.
    act(() => {
      const firedNatural = fireProbeLayout(0, 300, 300);
      const firedThreshold = fireProbeLayout(USER_MESSAGE_THRESHOLD_LINES, 300, 280);
      expect(firedThreshold).toBe(true);
      expect(firedNatural).toBe(true);
    });

    expect(renderText).toHaveBeenCalledWith(USER_MESSAGE_FOLDED_LINES);
    expect(host.textContent).toContain("Show more");
    expect(host.querySelector("[data-visible-full]")).toBeNull();
  });

  it("does not spuriously fold when visible GFM wraps taller than CommonMark within 14 lines", () => {
    const renderText = vi.fn((lines: number, measuring?: boolean) =>
      createElement("p", {
        "data-probe-lines": String(lines),
        "data-measuring": String(Boolean(measuring)),
      }),
    );
    act(() => {
      root.render(
        <UserMessageDisclosure
          expanded={false}
          onToggle={vi.fn()}
          fadeColor="#000"
          linkColor="#fff"
          lineHeight={20}
          renderText={renderText}
        >
          <p data-visible-full="true">GFM link pills or blocks taller than CommonMark</p>
        </UserMessageDisclosure>,
      );
    });

    // Visible GFM child lays out at 15 lines (300px), but CommonMark unclamped & 14-line clamp
    // both fit in 13 lines (260px).
    act(() => {
      for (const handler of layoutNodes()) {
        handler({ nativeEvent: { layout: { width: 300, height: 300 } } });
      }
    });

    act(() => {
      fireProbeLayout(0, 300, 260);
      fireProbeLayout(USER_MESSAGE_THRESHOLD_LINES, 300, 260);
    });

    expect(host.querySelector("[data-visible-full]")).not.toBeNull();
    expect(host.textContent).not.toContain("Show more");
  });
});
