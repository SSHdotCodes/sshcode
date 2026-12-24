// @vitest-environment jsdom
import { act, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  buildInsightsCalls: 0,
  usageCalls: 0,
  usageUntilDay: undefined as string | undefined,
  threadCount: 1,
  threadListeners: new Set<() => void>(),
  navigation: { navigate: vi.fn() },
  usagePending: true,
  usageListeners: new Set<() => void>(),
  providerIconRenders: 0,
  heatmapRenders: 0,
  paceChartRenders: 0,
  arrivedByIndex: new Map<number, boolean>(),
  arrivedCounter: 0,
  rafCallbacks: [] as Array<FrameRequestCallback>,
  nowMs: 1_700_000_000_000,
  animatedStyleResults: [] as Array<Record<string, unknown>>,
}));

vi.mock("@effect/atom-react", () => {
  const empty = new Map();
  return { useAtomValue: () => empty };
});
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => harness.navigation,
  useIsFocused: () => true,
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 84, bottom: 34, left: 0 }),
}));
vi.mock("react-native", () => ({
  Dimensions: {
    get: () => ({ width: 466, height: 678 }),
    addEventListener: () => ({ remove: () => {} }),
  },
  PixelRatio: { get: () => 3 },
  Pressable: (props: { children?: React.ReactNode }) => <div>{props.children}</div>,
  StyleSheet: {
    create: <T,>(styles: T): T => styles,
    absoluteFill: {},
    hairlineWidth: 0.5,
  },
  View: (props: {
    children?: React.ReactNode;
    testID?: string;
    ref?: React.RefObject<unknown>;
  }) => (
    <div
      data-testid={props.testID}
      ref={(node) => {
        if (props.ref && props.testID === "work-card-slot")
          props.ref.current = node
            ? {
                measureInWindow: (report: (x: number, y: number, w: number, h: number) => void) =>
                  report(0, 2200, 340, 290),
              }
            : null;
      }}
    >
      {props.children}
    </div>
  ),
  useWindowDimensions: () => ({ width: 466, height: 678 }),
}));
vi.mock("react-native-reanimated", () => ({
  default: {
    View: (props: { children?: React.ReactNode }) => <div>{props.children}</div>,
    createAnimatedComponent: (c: unknown) => c,
  },
  Easing: { out: (f: unknown) => f, cubic: (x: number) => x, quad: (x: number) => x },
  ReduceMotion: { System: 0 },
  useReducedMotion: () => false,
  useSharedValue: (initial: number) => ({
    value: initial,
    get: () => initial,
    set: () => {},
  }),
  useAnimatedStyle: (fn: () => Record<string, unknown>) => {
    const result = fn();
    harness.animatedStyleResults.push(result);
    return result;
  },
  useAnimatedProps: (fn: () => Record<string, unknown>) => fn(),
  useDerivedValue: (fn: () => unknown) => ({ get: fn }),
  useAnimatedReaction: () => {},
  withDelay: (_d: number, v: unknown) => v,
  withTiming: (v: unknown) => v,
  withRepeat: (v: unknown) => v,
}));
vi.mock("react-native-svg", () => ({
  default: (props: { children?: React.ReactNode }) => <svg>{props.children}</svg>,
  Circle: () => null,
  Path: () => null,
}));
vi.mock("../bots/state", () => ({
  useWithoutBotThreads: <T,>(threads: T) => threads,
}));
vi.mock("../../components/AppText", () => ({
  AppText: (props: { children?: React.ReactNode }) => <span>{props.children}</span>,
}));
vi.mock("../../components/HarnessMascot", () => ({
  HarnessMascot: () => null,
}));
vi.mock("../usage/useModelPicks", () => ({
  useModelPicks: () => ({ picks: null, table: null }),
}));
vi.mock("../../components/AppSymbol", () => ({
  SymbolView: () => null,
}));
vi.mock("../../components/ProviderIcon", () => ({
  ProviderIcon: () => {
    harness.providerIconRenders += 1;
    return null;
  },
}));
vi.mock("../../lib/useUniwindTheme", () => ({
  useUniwindTheme: () => ({
    "--color-foreground": "#111",
    "--color-foreground-muted": "#666",
    "--color-foreground-tertiary": "#999",
    "--color-border": "#ddd",
  }),
}));
vi.mock("../../state/entities", () => ({
  useThreadShells: () => {
    const count = useSyncExternalStore(
      (listener) => {
        harness.threadListeners.add(listener);
        return () => harness.threadListeners.delete(listener);
      },
      () => harness.threadCount,
    );
    return Array.from({ length: count }, (_, index) => ({
      id: `t-${index}`,
      environmentId: "env-1",
      createdAt: `2026-12-0${index + 7}T00:30:00.000Z`,
      modelSelection: { instanceId: "claudeAgent", model: "claude-opus-4-6" },
    }));
  },
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationsAtom: Symbol("presentations") },
  threadListEnvironmentsAtom: Symbol("envs"),
}));
vi.mock("../../state/server", () => ({
  environmentServerConfigsAtom: Symbol("configs"),
}));
vi.mock("../../state/usage", () => ({
  useUsage: (input: { untilDay?: string }) => {
    harness.usageCalls += 1;
    harness.usageUntilDay = input.untilDay;
    return {
      merged: { records: 0, daily: [], models: [] },
      isPending: useSyncExternalStore(
        (listener) => {
          harness.usageListeners.add(listener);
          return () => harness.usageListeners.delete(listener);
        },
        () => harness.usagePending,
      ),
    };
  },
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "light" }),
}));
vi.mock("@t3tools/shared/usageLimits", () => ({
  collectLimitAccounts: () => [],
  recentUseBySource: () => new Map(),
  isUsageWindowAlmostOut: () => false,
  isUsageWindowLimited: (window: { usedPercent: number; limited?: boolean }) =>
    window.limited ?? window.usedPercent >= 100,
  usedPercentLabel: (window: { usedPercent: number }) => `${Math.round(window.usedPercent)}% used`,
  limitPoolIconUrl: () => undefined,
  collectLimitPools: () =>
    Array.from({ length: 6 }, (_, index) => ({
      key: `pool-${index}`,
      driver: "claudeAgent",
      label: `Plan ${index + 1}`,
      accounts: [{ key: `acc-${index}`, driver: "claudeAgent", displayName: `Plan ${index + 1}` }],
      unread: [],
      windows: [{ id: "5h", label: "5-hour", usedPercent: 40 + index * 9, resetsAt: null }],
    })),
}));
vi.mock("../usage/limitsGlance", () => ({
  LIMIT_TONE_COLOR: { ok: "#22c55e", warn: "#f59e0b", high: "#ef4444" },
  limitTone: () => "ok",
  resetsInLabel: () => "in 2h",
  summarizeProviderLimits: (pools: ReadonlyArray<{ key: string; driver: string }>) =>
    pools.map((pool, index) => ({
      pool,
      driver: pool.driver,
      tightest: { label: "5-hour", usedPercent: 40 + index * 9 },
    })),
}));
vi.mock("./homeInsightsData", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./homeInsightsData")>();
  return {
    ...actual,
    buildHomeInsights: (
      ...args: Parameters<typeof actual.buildHomeInsights>
    ): ReturnType<typeof actual.buildHomeInsights> => {
      harness.buildInsightsCalls += 1;
      return actual.buildHomeInsights(...args);
    },
  };
});
vi.mock("./ditherViews", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ditherViews")>();
  return {
    ...actual,
    DitherHeatmap: (props: Parameters<typeof actual.DitherHeatmap>[0]) => {
      harness.heatmapRenders += 1;
      return <div data-heatmap={props.weeks} />;
    },
    DitherPaceChart: () => {
      harness.paceChartRenders += 1;
      return <div data-pace="1" />;
    },
  };
});
vi.mock("./insightsViewport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./insightsViewport")>();
  return {
    ...actual,
    useArrived: () => {
      const idx = harness.arrivedCounter++;
      return harness.arrivedByIndex.get(idx) ?? false;
    },
  };
});

import { HomeInsights } from "./HomeInsights";
import { DitherLayers } from "./ditherViews";
import { createInsightsViewport, InsightsViewportContext } from "./insightsViewport";
import { skyLayers } from "./skyField";

let root: ReturnType<typeof createRoot> | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  harness.buildInsightsCalls = 0;
  harness.usageCalls = 0;
  harness.usageUntilDay = undefined;
  harness.threadCount = 1;
  harness.usagePending = true;
  harness.providerIconRenders = 0;
  harness.heatmapRenders = 0;
  harness.paceChartRenders = 0;
  harness.arrivedByIndex.clear();
  harness.arrivedCounter = 0;
  harness.rafCallbacks = [];
  harness.animatedStyleResults = [];
  vi.restoreAllMocks();
});

describe("HomeInsights scroll performance", () => {
  it("skips buildHomeInsights completely while revealed is false", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    root = createRoot(document.createElement("div"));
    act(() => root!.render(<HomeInsights revealed={false} />));
    expect(harness.buildInsightsCalls).toBe(0);
    expect(harness.usageCalls).toBe(0);
  });

  it("waits until Work is near the screen, then stops reading usage back at Chats", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const viewport = createInsightsViewport();
    root = createRoot(document.createElement("div"));
    act(() =>
      root!.render(
        <InsightsViewportContext value={viewport}>
          <HomeInsights revealed />
        </InsightsViewportContext>,
      ),
    );
    act(() => viewport.remeasure());
    expect(harness.usageCalls).toBe(0);
    act(() => viewport.setOffset(1200));
    expect(harness.usageCalls).toBe(1);
    expect(harness.usageListeners.size).toBe(1);
    act(() => viewport.setOffset(1300));
    expect(harness.usageCalls).toBe(1);
    act(() => viewport.setOffset(0));
    expect(harness.usageListeners.size).toBe(0);
  });

  it("rolls the WorkCard usage window forward when a new chat updates Insights after midnight", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date(2026, 11, 7, 23, 59));
      root = createRoot(document.createElement("div"));
      act(() => root!.render(<HomeInsights revealed />));
      expect(harness.usageUntilDay).toBe("2026-12-07");

      vi.setSystemTime(new Date(2026, 11, 8, 0, 1));
      const initialInsightsCalls = harness.buildInsightsCalls;
      act(() => {
        harness.threadCount += 1;
        harness.threadListeners.forEach((listener) => listener());
      });
      expect(harness.buildInsightsCalls).toBeGreaterThan(initialInsightsCalls);
      expect(harness.usageUntilDay).toBe("2026-12-08");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not remove a visible WorkCard when a slow usage query returns no records", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    // The user reaches WorkCard while the request started at reveal is still pending. The real
    // useArrived stays true once arrived; this mock counts calls, so re-renders are covered too.
    for (let index = 0; index < 64; index++) harness.arrivedByIndex.set(index, true);
    const container = document.createElement("div");
    root = createRoot(container);
    act(() => root!.render(<HomeInsights revealed />));
    const wasVisible = container.textContent.includes("Work this week");

    act(() => {
      harness.usagePending = false;
      harness.usageListeners.forEach((listener) => listener());
    });

    expect(container.textContent.includes("Work this week")).toBe(wasVisible);
  });

  it("isolates count-up ticks so LimitRow, ActivityCard, and PaceCard subtrees do not re-render per frame", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.spyOn(Date, "now").mockImplementation(() => harness.nowMs);
    vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation((cb) => {
      harness.rafCallbacks.push(cb);
      return harness.rafCallbacks.length;
    });
    vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation(() => {});

    // Mark every card as arrived (0..7: Header, Today, Activity, Harness, Pace, Hours, Limits, Work).
    for (let i = 0; i < 8; i++) harness.arrivedByIndex.set(i, true);

    root = createRoot(document.createElement("div"));
    act(() => root!.render(<HomeInsights revealed />));

    const iconsBefore = harness.providerIconRenders;
    const heatmapBefore = harness.heatmapRenders;
    const paceBefore = harness.paceChartRenders;

    // Advance 30 animation frames across the 700ms count-up window.
    for (let frame = 1; frame <= 30; frame++) {
      harness.nowMs += 25;
      const queued = harness.rafCallbacks.splice(0, harness.rafCallbacks.length);
      act(() => {
        for (const cb of queued) cb(harness.nowMs);
      });
    }

    // Count-up ticks must stay inside leaf number components: 0 extra renders of heavy children!
    expect(harness.providerIconRenders).toBe(iconsBefore);
    expect(harness.heatmapRenders).toBe(heatmapBefore);
    expect(harness.paceChartRenders).toBe(paceBefore);
  });

  it("animates DitherLayers wipe with GPU transform instead of layout width", () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    root = createRoot(document.createElement("div"));
    const progress = { value: 0.5, get: () => 0.5, set: () => {} } as never;
    act(() =>
      root!.render(
        <DitherLayers
          width={320}
          height={120}
          layers={[{ slice: 0, color: "#d97757", opacity: 0.5, d: "M0 0h4v4H0z" }]}
          progress={progress}
          wipe
        />,
      ),
    );
    const hasAnimatedWidth = harness.animatedStyleResults.some(
      (style) => "width" in style && style.width !== 320,
    );
    expect(hasAnimatedWidth).toBe(false);
  });

  it("skips unused ripple canvas generation in skyLayers when includeRipple is false", () => {
    const tones = [
      { glow: "#d97757", rim: "#ff9b7a", share: 60 },
      { glow: "#10a37f", rim: "#4ad3af", share: 40 },
    ];
    const withRipple = skyLayers(382, 150, tones, 0.5, 0.33);
    const withoutRipple = skyLayers(382, 150, tones, 0.5, 0.33, false);
    expect(withRipple.ripple.length).toBeGreaterThan(0);
    expect(withoutRipple.ripple).toEqual([]);
    expect(withoutRipple.glow).toEqual(withRipple.glow);
    expect(withoutRipple.rim).toEqual(withRipple.rim);
  });

  it("stops notifying scroll listeners once unsubscribed in createInsightsViewport", () => {
    const viewport = createInsightsViewport(0);
    let hits = 0;
    const off = viewport.subscribe(() => {
      hits += 1;
      off();
    });
    viewport.setOffset(10);
    viewport.setOffset(20);
    viewport.setOffset(30);
    expect(hits).toBe(1);
  });
});
