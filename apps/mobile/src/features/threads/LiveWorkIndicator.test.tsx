// @vitest-environment jsdom
import { act, createContext, use, useLayoutEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { LiveWorkIndicator, WorkRowVisibleContext } from "./LiveWorkIndicator";

const activeScreen = { foreground: true, inFront: true, reduceMotion: false };
const Motion = createContext(activeScreen);
vi.mock("../sessionAura/auraMotion", () => ({
  useScreenInFront: () => use(Motion).inFront,
  useAuraMotionState: () => use(Motion),
}));
vi.mock("react-native", () => ({
  StyleSheet: { absoluteFill: {} },
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("uniwind", () => ({ useResolveClassNames: () => ({ accentColor: "#ece9e1" }) }));
vi.mock("@expo/ui/community/masked-view", () => ({
  MaskedView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native-svg", () => ({
  default: () => <svg />,
  Defs: () => null,
  LinearGradient: () => null,
  Path: () => null,
  Rect: () => null,
  Stop: () => null,
}));

// Count the layers that would still be ticking on the native side.
let movingLayers = 0;
let layerRenders = 0;
vi.mock("react-native-reanimated", () => ({
  css: { create: (styles: unknown) => styles },
  cubicBezier: vi.fn(),
  default: {
    View: ({
      children,
      style,
    }: {
      children: ReactNode;
      style?: { animationName?: unknown; animationPlayState?: string }[];
    }) => {
      layerRenders++;
      const running =
        style?.some((rule) => rule.animationName) &&
        !style.some((rule) => rule.animationPlayState === "paused");
      useLayoutEffect(() => {
        if (!running) return;
        movingLayers++;
        return () => {
          movingLayers--;
        };
      }, [running]);
      return <div>{children}</div>;
    },
  },
}));

const start = Date.UTC(2026, 11, 15, 0, 0, 0, 315);
let host: HTMLDivElement;
let root: Root;
let timelineRenders: number;

function Timeline(props: { label: string; startedAt: number }) {
  timelineRenders++;
  return <LiveWorkIndicator {...props} />;
}

function render({
  startedAt = start,
  label = "Thinking",
  visible = true,
  motion = activeScreen,
} = {}) {
  act(() =>
    root.render(
      <Motion value={motion}>
        <WorkRowVisibleContext value={visible}>
          <Timeline label={label} startedAt={startedAt} />
        </WorkRowVisibleContext>
      </Motion>,
    ),
  );
}

function advance(ms: number) {
  act(() => vi.advanceTimersByTime(ms));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  vi.setSystemTime(start);
  timelineRenders = 0;
  host = document.createElement("div");
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  expect(movingLayers).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("joins mid-second, shows 3s at the boundary and updates only the elapsed text", () => {
  advance(2_841);
  render();
  const label = host.querySelector("span");
  const mark = host.querySelector("svg");
  expect(mark).not.toBeNull();
  const initialLayerRenders = layerRenders;
  expect(host.textContent).toBe("Thinking");
  advance(158);
  expect(host.textContent).toBe("Thinking");
  advance(1);
  expect(host.textContent).toBe("Thinking· 3s");
  advance(1_000);
  expect(host.textContent).toBe("Thinking· 4s");
  advance(56_000);
  expect(host.textContent).toBe("Thinking· 1m 00s");
  expect(timelineRenders).toBe(1);
  expect(layerRenders).toBe(initialLayerRenders);
  expect(host.querySelector("span")).toBe(label);
  expect(host.querySelector("svg")).toBe(mark);
});

it("resets in place for a new phase or a new work start with the same label", () => {
  advance(7_444);
  render();
  const mark = host.querySelector("svg");
  expect(host.textContent).toBe("Thinking· 7s");
  render({ label: "Writing", startedAt: Date.now() });
  expect(host.textContent).toBe("Writing");
  advance(2_999);
  expect(host.textContent).toBe("Writing");
  advance(1);
  expect(host.textContent).toBe("Writing· 3s");
  render({ label: "Writing", startedAt: Date.now() });
  expect(host.textContent).toBe("Writing");
  expect(host.querySelector("svg")).toBe(mark);
  expect(vi.getTimerCount()).toBe(1);
});

it("catches up after a late tick and returns to the original second boundaries", () => {
  render();
  advance(3_000);
  vi.setSystemTime(start + 7_300);
  advance(1_000);
  expect(host.textContent).toBe("Thinking· 8s");
  advance(699);
  expect(host.textContent).toBe("Thinking· 8s");
  advance(1);
  expect(host.textContent).toBe("Thinking· 9s");
});

it("keeps a stable first-seen time for an untimed stream in a retained side column", () => {
  const showColumn = (visible: boolean) =>
    act(() =>
      root.render(<LiveWorkIndicator label="Writing" visible={visible} startedAt={null} compact />),
    );
  showColumn(true);
  advance(1_400);
  showColumn(false);
  expect(movingLayers).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  advance(1_100);
  showColumn(true);
  advance(500);
  expect(host.textContent).toBe("Writing· 3s");
});

it.each([
  { visible: false },
  { motion: { ...activeScreen, foreground: false } },
  { motion: { ...activeScreen, inFront: false } },
])("pauses the native layers and timer while hidden (%o), then catches up", (hidden) => {
  render();
  expect(movingLayers).toBe(2);
  const mark = host.querySelector("svg");
  advance(3_550);
  render(hidden);
  expect(movingLayers).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  advance(6_350);
  expect(host.textContent).toBe("Thinking· 3s");
  render();
  expect(host.textContent).toBe("Thinking· 9s");
  expect(movingLayers).toBe(2);
  expect(host.querySelector("svg")).toBe(mark);
  advance(100);
  expect(host.textContent).toBe("Thinking· 10s");
});

it("keeps the star and time when Reduce Motion changes during work", () => {
  render();
  const mark = host.querySelector("svg");
  render({ motion: { ...activeScreen, reduceMotion: true } });
  expect(movingLayers).toBe(0);
  expect(host.querySelector("svg")).toBe(mark);
  advance(3_000);
  expect(host.textContent).toBe("Thinking· 3s");
  render();
  expect(movingLayers).toBe(2);
  expect(host.querySelector("svg")).toBe(mark);
  advance(1_000);
  expect(host.textContent).toBe("Thinking· 4s");
});
