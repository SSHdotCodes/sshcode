import {
  EnvironmentId,
  UsageDay,
  USAGE_CONTRACT_VERSION,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import { mergeUsage } from "@t3tools/shared/usageMerge";
import { RegistryProvider } from "@effect/atom-react";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const testState = vi.hoisted(() => ({
  useUsage: vi.fn(),
  navigate: vi.fn(),
  canGoBack: true,
  starting: false,
  hideNames: false,
}));

vi.mock("../../env", () => ({ isElectron: false }));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children, ...props }: { to: string; children?: ReactNode }) => (
    <a {...props} href={to}>
      {children}
    </a>
  ),
  useNavigate: () => testState.navigate,
  useCanGoBack: () => testState.canGoBack,
}));
vi.mock("../../hooks/useSettings", async (original) => ({
  ...(await original<typeof import("../../hooks/useSettings")>()),
  useClientSettings: (select: (settings: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
    select({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: testState.hideNames }),
  useClientSettingsHydrated: () => true,
}));
vi.mock("../../state/usage", () => ({ useUsage: testState.useUsage }));
vi.mock("../../state/environments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../state/environments")>()),
  usePrimaryEnvironmentPending: () => testState.starting,
}));
vi.mock("../../state/presentation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/presentation")>();
  const Atom = await import("effect/reactivity/Atom");
  return {
    ...actual,
    environmentPresentations: {
      ...actual.environmentPresentations,
      presentationsAtom: Atom.make(new Map()),
    },
  };
});
vi.mock("../ui/scroll-area", () => ({ ScrollArea: "div" }));
vi.mock("../ui/select", () => ({
  Select: "div",
  SelectItem: "div",
  SelectPopup: "div",
  SelectTrigger: "button",
  SelectValue: "div",
}));
vi.mock("../ui/sidebar", () => ({ SidebarInset: "div" }));
vi.mock("../ui/toggle-group", async () => {
  const React = await import("react");
  return {
    ToggleGroup: ({ children, onValueChange, ...props }: any) =>
      React.createElement(
        "div",
        props,
        React.Children.map(children, (child: any) =>
          React.isValidElement(child)
            ? React.cloneElement(child, {
                onClick: () => onValueChange?.([(child.props as any).value]),
              } as any)
            : child,
        ),
      ),
    Toggle: ({ value, ...props }: any) =>
      React.createElement("button", { type: "button", "data-value": value, ...props }),
  };
});
vi.mock("../WorkspaceBreadcrumb", () => ({
  WorkspaceBreadcrumb: "div",
  WorkspaceBreadcrumbItem: "div",
  WorkspaceBreadcrumbSeparator: "span",
  WorkspaceBreadcrumbText: "span",
}));
vi.mock("../WorkspacePageContainer", () => ({ WorkspacePageContainer: "main" }));
vi.mock("../WorkspacePageHeader", () => ({ WorkspacePageHeader: "header" }));
vi.mock("./UsageProviderChart", () => ({ UsageProviderChart: "div" }));
vi.mock("./UsagePriceOverrides", () => ({ UsagePriceOverrides: () => null }));
vi.mock("./usageProviders", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./usageProviders")>();
  return {
    ...actual,
    PROVIDER_ORDER: ["codex", "claude"],
    PROVIDER_PRESENTATION: {
      codex: { ...actual.PROVIDER_PRESENTATION.codex, color: "white" },
      claude: { ...actual.PROVIDER_PRESENTATION.claude, color: "orange" },
    },
  };
});

import { environmentPresentations } from "../../state/presentation";
import { UsagePage } from "./UsagePage";
import { clearUsageLimitsFocus, focusUsageLimitsPlan } from "./usageLimitsFocus";
import { readUsagePagePreferences, saveUsagePagePreferences } from "./usagePagePreferences";
const environments = [
  {
    environmentId: EnvironmentId.make("test-environment"),
    label: "Test environment",
    isPending: false,
    canReadDiagnostics: true,
    error: null,
    summary: {
      contractVersion: USAGE_CONTRACT_VERSION,
      readAt: "2026-08-11T12:37:00.000Z",
      sinceDay: UsageDay.make("2026-08-10"),
      untilDay: UsageDay.make("2026-08-11"),
      timeZone: "UTC",
      buckets: [],
      sources: [],
      pricing: { status: "fresh" as const, source: "test", fetchedAt: null, knownModels: 1 },
      scanDurationMs: 1,
    },
  },
];

beforeEach(() => {
  testState.useUsage.mockReturnValue({
    merged: mergeUsage([], USAGE_CONTRACT_VERSION),
    environments,
    selectedEnvironments: environments,
    isPending: false,
    shown: null,
    isPartial: false,
    refresh: vi.fn(),
  });
});

describe("UsagePage Escape navigation", () => {
  let renderer: Root;
  let container: HTMLDivElement;
  let back: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    back = vi.spyOn(window.history, "back").mockImplementation(() => {});
    testState.navigate.mockClear();
    testState.canGoBack = true;
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    renderer = createRoot(container);
    await act(() => {
      renderer.render(<UsagePage />);
    });
  });

  afterEach(async () => {
    await act(() => renderer.unmount());
    container.remove();
    back.mockRestore();
    vi.unstubAllGlobals();
  });

  function escape(properties: { repeat?: boolean; isComposing?: boolean } = {}) {
    return new KeyboardEvent("keydown", {
      bubbles: true,
      cancelable: true,
      key: "Escape",
      ...properties,
    });
  }

  it("returns to the previous page on Escape", () => {
    document.body.dispatchEvent(escape());
    expect(back).toHaveBeenCalledOnce();
    expect(testState.navigate).not.toHaveBeenCalled();
  });

  it("returns home when there is no previous app page", async () => {
    testState.canGoBack = false;
    await act(() => renderer.render(<UsagePage />));

    document.body.dispatchEvent(escape());
    expect(testState.navigate).toHaveBeenCalledWith({ to: "/" });
    expect(back).not.toHaveBeenCalled();
  });

  it("closes the environment menu before Escape navigates back", async () => {
    const trigger = container.querySelector<HTMLButtonElement>('[data-slot="menu-trigger"]')!;
    await act(() => trigger.click());
    expect(document.querySelector('[role="menu"]')).not.toBeNull();

    await act(() => {
      document.activeElement!.dispatchEvent(escape());
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(back).not.toHaveBeenCalled();

    document.body.dispatchEvent(escape());
    expect(back).toHaveBeenCalledOnce();
  });

  it.each([{ repeat: true }, { isComposing: true }])("ignores Escape with %j", (properties) => {
    document.body.dispatchEvent(escape(properties));
    expect(back).not.toHaveBeenCalled();
    expect(testState.navigate).not.toHaveBeenCalled();
  });
});

it("asks to connect a computer only once the app has looked for its own", async () => {
  testState.useUsage.mockReturnValue({
    merged: mergeUsage([], USAGE_CONTRACT_VERSION),
    environments: [],
    selectedEnvironments: [],
    isPending: false,
    shown: null,
    isPartial: false,
    refresh: vi.fn(),
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  const renderer = createRoot(container);
  testState.starting = true;
  await act(() => renderer.render(<UsagePage key="starting" />));
  expect(container.textContent).not.toContain("Connect a computer");

  testState.starting = false;
  await act(() => renderer.render(<UsagePage key="started" />));
  expect(container.textContent).toContain("Connect a computer to see");
  await act(() => renderer.unmount());
  vi.unstubAllGlobals();
});

it("drops the fault of a computer that is back, also when two others share a name", async () => {
  const failing = (id: string, label: string) => ({
    ...environments[0]!,
    environmentId: EnvironmentId.make(id),
    label,
    error: `${id} did not answer`,
    summary: null,
  });
  const show = async (statuses: readonly ReturnType<typeof failing>[]) => {
    testState.useUsage.mockReturnValue({
      merged: mergeUsage([], USAGE_CONTRACT_VERSION),
      environments: statuses,
      selectedEnvironments: statuses,
      isPending: false,
      shown: null,
      isPartial: false,
      refresh: vi.fn(),
    });
    await act(() => renderer.render(<UsagePage />));
  };
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.body.appendChild(document.createElement("div"));
  const renderer = createRoot(container);
  saveUsagePagePreferences({ ...readUsagePagePreferences(), metric: "cost" });
  const tower = failing("tower", "Tower");
  const macs = [failing("mac-one", "MacBook"), failing("mac-two", "MacBook")];
  await show([tower, ...macs]);
  await act(() =>
    container.querySelector<HTMLButtonElement>('[data-slot="menu-trigger"]')!.click(),
  );
  const faults = () =>
    [...document.querySelectorAll('[role="menu"] span')]
      .map((line) => line.textContent!)
      .filter((text) => text.endsWith("did not answer"));
  expect(faults()).toHaveLength(3);
  await show([{ ...tower, error: null as never }, ...macs]);
  expect(faults()).toEqual(["MacBook: mac-one did not answer", "MacBook: mac-two did not answer"]);

  // While names are hidden, the filter and its faults name no computer.
  testState.hideNames = true;
  await show([{ ...tower, error: null as never }, ...macs]);
  expect(faults()).toHaveLength(2);
  expect(document.querySelectorAll('[role="menuitemcheckbox"]')).toHaveLength(4);
  expect(document.body.innerHTML).not.toMatch(/MacBook|Tower/);
  testState.hideNames = false;
  await act(() => renderer.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("UsagePage opened from the sidebar's plans", () => {
  let renderer: Root;
  let container: HTMLDivElement;

  beforeEach(async () => {
    testState.useUsage.mockReturnValue({
      merged: mergeUsage([], USAGE_CONTRACT_VERSION),
      environments,
      selectedEnvironments: [],
      isPending: false,
      shown: null,
      isPartial: false,
      refresh: vi.fn(),
    });
    saveUsagePagePreferences({ metric: "cost", windowDays: 30 });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    renderer = createRoot(container);
    await act(() => renderer.render(<UsagePage />));
  });
  afterEach(async () => {
    await act(() => {
      renderer.unmount();
      clearUsageLimitsFocus();
    });
    container.remove();
    window.localStorage.removeItem("t3code:usage-page-preferences:v1");
    vi.unstubAllGlobals();
  });

  it.each([null, "claudeAgent:mac:pro"])(
    "goes to Limits for %s, and back to Cost when that is chosen",
    async (plan) => {
      expect(container.textContent).toContain("Select a computer to see usage.");
      await act(() => focusUsageLimitsPlan(plan));
      expect(container.textContent).toContain("Select a computer to see limits.");

      await act(() => container.querySelector<HTMLElement>('[data-value="cost"]')!.click());
      expect(container.textContent).toContain("Select a computer to see usage.");
    },
  );
});

describe("UsagePage named instances", () => {
  let renderer: Root;
  let container: HTMLDivElement;

  afterEach(async () => {
    await act(() => renderer.unmount());
    testState.hideNames = false;
    container.remove();
    window.localStorage.removeItem("t3code:usage-page-preferences:v1");
    vi.unstubAllGlobals();
  });

  it.each(["cost", "tokens"] as const)(
    "shows separate instance sessions and same-model rows in %s",
    async (metric) => {
      const summary = {
        ...environments[0]!.summary,
        buckets: [
          { path: "/personal", tokens: 100, cost: 5, unpriced: false },
          { path: "/work", tokens: 200, cost: 0, unpriced: true },
        ].map(({ path, tokens, cost, unpriced }) => ({
          provider: "claude" as const,
          model: "shared-model",
          sourcePath: path,
          day: UsageDay.make("2026-08-11"),
          totals: {
            uncachedInputTokens: tokens,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
          },
          costUsd: cost,
          cacheSavingsUsd: 0,
          costSource: unpriced ? ("unpriced" as const) : ("modelPriced" as const),
          records: 1,
          unpricedRecords: unpriced ? 1 : 0,
          sessions: 1,
        })),
        sources: [
          { id: "personal", name: "Personal", sessions: 2 },
          { id: "work", name: "Work", sessions: 3 },
        ].map(({ id, name, sessions }) => ({
          fingerprint: {
            hostId: "test",
            provider: "claude" as const,
            resolvedHomePath: `/${id}`,
            volumeId: "test",
          },
          instanceId: id,
          displayName: name,
          status: "ok" as const,
          scannedFiles: 1,
          skippedFiles: 0,
          malformedRecords: 0,
          distinctSessions: sessions,
          message: null,
        })),
      };
      const namedEnvironments = [{ ...environments[0]!, summary }];
      const merged = mergeUsage(namedEnvironments, USAGE_CONTRACT_VERSION);
      testState.useUsage.mockImplementation((window: UsageSummaryInput) => ({
        merged,
        environments: namedEnvironments,
        selectedEnvironments: namedEnvironments,
        shown: { merged, window },
        isPartial: false,
        refresh: vi.fn(),
      }));
      saveUsagePagePreferences({ metric, windowDays: 30 });
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      container = document.createElement("div");
      document.body.append(container);
      renderer = createRoot(container);
      await act(() => renderer.render(<UsagePage />));

      const summaryText = container.querySelector("section")!.textContent;
      expect(summaryText).toContain("Personal");
      expect(summaryText).toContain("2 sessions");
      expect(summaryText).toContain("Work");
      expect(summaryText).toContain("3 sessions");
      const modelRows = [...container.querySelectorAll("tbody tr")];
      expect(modelRows).toHaveLength(2);
      expect(modelRows.every((row) => row.textContent?.includes("shared-model"))).toBe(true);
      expect(modelRows.find((row) => row.textContent?.includes("Personal"))?.textContent).toContain(
        "$5.00",
      );
      const workRow = modelRows.find((row) => row.textContent?.includes("Work"))!;
      expect(workRow.textContent).toContain("Unpriced");
      expect(workRow.textContent).toContain("200");

      await act(() => workRow.querySelector("button")!.click());
      const dialog = () => document.querySelector('[role="dialog"]')?.textContent;
      expect(dialog()).toContain("Work");
      testState.hideNames = true;
      await act(() => renderer.render(<UsagePage />));
      expect(document.body.textContent).not.toMatch(/Personal|Work/);
      const accounts = container.querySelector("section")!.textContent;
      const alias = privacyLabel(true, "Account", "work", "Work");
      expect(accounts).toContain(privacyLabel(true, "Account", "personal", "Personal"));
      expect(accounts).toContain(alias);
      expect(workRow.textContent).toContain(alias);
      expect(dialog()).toContain(alias);
      expect(dialog()).toContain("200");
      testState.hideNames = false;
      await act(() => renderer.render(<UsagePage />));
      expect(dialog()).toContain("Work");
    },
  );

  it("folds instances under one percent behind one line once the list is long", async () => {
    const sizes = [600_000, 380_000, 4_000, 4_000, 4_000, 4_000, 2_000, 2_000];
    const summary = {
      ...environments[0]!.summary,
      buckets: sizes.map((tokens, index) => ({
        provider: "claude" as const,
        model: "shared-model",
        sourcePath: `/home-${index}`,
        day: UsageDay.make("2026-08-11"),
        totals: {
          uncachedInputTokens: tokens,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        },
        costUsd: tokens / 100_000,
        cacheSavingsUsd: 0,
        costSource: "modelPriced" as const,
        records: 1,
        unpricedRecords: 0,
        sessions: 1,
      })),
      sources: sizes.map((_, index) => ({
        fingerprint: {
          hostId: "test",
          provider: "claude" as const,
          resolvedHomePath: `/home-${index}`,
          volumeId: "test",
        },
        instanceId: `home-${index}`,
        displayName: `Account ${index}`,
        status: "ok" as const,
        scannedFiles: 1,
        skippedFiles: 0,
        malformedRecords: 0,
        distinctSessions: 1,
        message: null,
      })),
    };
    const manyEnvironments = [{ ...environments[0]!, summary }];
    const merged = mergeUsage(manyEnvironments, USAGE_CONTRACT_VERSION);
    testState.useUsage.mockImplementation((window: UsageSummaryInput) => ({
      merged,
      environments: manyEnvironments,
      selectedEnvironments: manyEnvironments,
      shown: { merged, window },
      isPartial: false,
      refresh: vi.fn(),
    }));
    saveUsagePagePreferences({ metric: "tokens", windowDays: 30 });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    renderer = createRoot(container);
    await act(() => renderer.render(<UsagePage />));

    const summary$ = () => container.querySelector("section")!.textContent ?? "";
    const fold = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("smaller providers"),
    )!;
    expect(fold.textContent).toContain("6 smaller providers");
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(summary$()).toContain("Account 0");
    expect(summary$()).toContain("Account 1");
    expect(summary$()).not.toContain("Account 2");

    await act(() => fold.click());
    expect(fold.getAttribute("aria-expanded")).toBe("true");
    expect(summary$()).toContain("Account 2");
    expect(summary$()).toContain("Account 7");
    expect(fold.textContent).toContain("Hide smaller providers");
  });
});

describe("UsagePage partial totals", () => {
  let renderer: Root;
  let container: HTMLDivElement;

  afterEach(async () => {
    await act(() => renderer.unmount());
    container.remove();
    window.localStorage.removeItem("t3code:usage-page-preferences:v1");
    vi.unstubAllGlobals();
  });

  it("never shows the previous token count as dollars or under a new period", async () => {
    let initial: UsageSummaryInput | undefined;
    testState.useUsage.mockImplementation((window: UsageSummaryInput) => {
      initial ??= window;
      const merged = {
        ...mergeUsage([], USAGE_CONTRACT_VERSION),
        totalTokens: window === initial ? 3_530_000 : 796_000,
        costUsd: window === initial ? 9.38 : 2.13,
      };
      return {
        merged,
        environments,
        selectedEnvironments: environments,
        shown: { merged, window },
        isPartial: false,
        refresh: vi.fn(),
      };
    });
    saveUsagePagePreferences({ metric: "tokens", windowDays: 30 });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    container = document.body.appendChild(document.createElement("div"));
    renderer = createRoot(container);
    await act(() => renderer.render(<UsagePage />));
    const total = () => container.querySelector("section .text-4xl")!.textContent;
    expect(total()).toBe("3.53M");
    // Inspect the first frame of each choice with motion on.
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("cancelAnimationFrame", vi.fn());
    const select = (value: string) =>
      act(() => container.querySelector<HTMLElement>(`[data-value="${value}"]`)!.click());
    await select("cost");
    expect(total()).toBe("$9.38");
    await select("7");
    expect(total()).toBe("$2.13");
    await select("tokens");
    expect(total()).toBe("796K");
  });

  it("names the disconnected computer and the old period until the new totals arrive", async () => {
    const remote = { ...environments[0]!, label: "Garden", isConnected: false, summary: null };
    const merged = mergeUsage([], USAGE_CONTRACT_VERSION);
    let connected = false;
    let kept: UsageSummaryInput | null = null;
    testState.useUsage.mockImplementation((window: UsageSummaryInput) => {
      const selected = connected
        ? [{ ...remote, isConnected: true, summary: environments[0]!.summary }]
        : [remote];
      return {
        merged,
        environments: selected,
        selectedEnvironments: selected,
        shown: connected ? { merged, window } : kept && { merged, window: kept },
        isPartial: false,
        refresh: vi.fn(),
      };
    });
    saveUsagePagePreferences({ metric: "tokens", windowDays: 90 });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.body.appendChild(document.createElement("div"));
    renderer = createRoot(container);
    const draw = async () => {
      await act(() => renderer.render(<UsagePage />));
      return container.querySelector("main")!.textContent;
    };
    const refresh = () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Refresh usage"]')!;
    expect(await draw()).toContain("Waiting for Garden to connect");
    expect(refresh().disabled).toBe(true);
    kept = {
      sinceDay: UsageDay.make("2026-08-05"),
      untilDay: UsageDay.make("2026-08-11"),
      timeZone: "UTC",
      resolution: "day",
    };
    expect(await draw()).toContain("Showing Aug 5 to Aug 11");
    connected = true;
    expect(await draw()).not.toMatch(/Showing Aug|Waiting for/);
    expect(refresh().disabled).toBe(false);
  });

  it("says the total is partial until an environment still connecting has answered", async () => {
    const studio = { ...environments[0]!, label: "Studio", isConnected: true };
    // Its server just restarted: reconnecting, with no usage for this view yet.
    const mac = {
      ...environments[0]!,
      environmentId: EnvironmentId.make("mac"),
      label: "Mac",
      isConnected: false,
      isPending: true,
      summary: null,
    };
    let statuses: readonly (typeof studio | typeof mac)[] = [studio, mac];
    testState.useUsage.mockImplementation((window: UsageSummaryInput) => {
      const merged = mergeUsage(
        statuses.flatMap(({ environmentId, label, summary }) =>
          summary === null ? [] : [{ environmentId, label, summary }],
        ),
        USAGE_CONTRACT_VERSION,
      );
      return {
        merged,
        environments: statuses,
        selectedEnvironments: statuses,
        shown: { merged, window },
        isPartial: statuses.some((status) => status.summary === null),
        refresh: vi.fn(),
      };
    });
    saveUsagePagePreferences({ metric: "tokens", windowDays: 90 });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    renderer = createRoot(container);
    await act(() => renderer.render(<UsagePage />));
    const headline = () => container.querySelector("section")!.textContent ?? "";
    expect(headline()).toContain("partial, waiting for Mac");

    statuses = [studio, { ...mac, isConnected: true, isPending: false, summary: studio.summary }];
    await act(() => renderer.render(<UsagePage />));
    expect(headline()).not.toContain("partial");
  });
});

describe("UsagePage left open", () => {
  let renderer: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    vi.setSystemTime("2026-12-24T14:10:00.000Z");
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    renderer = createRoot(container);
  });
  afterEach(async () => {
    await act(() => renderer.unmount());
    container.remove();
    window.localStorage.removeItem("t3code:usage-page-preferences:v1");
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const until = () =>
    testState.useUsage.mock.calls
      .map(([window]) => window as UsageSummaryInput)
      .findLast((window) => window.resolution === "hour")
      ?.untilTime?.slice(0, 16);

  it("rolls the chart and model suggestions forward at local midnight without a click", async () => {
    vi.setSystemTime(new Date(2026, 11, 31, 23, 59, 50));
    saveUsagePagePreferences({ metric: "tokens", windowDays: 7 });
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    const periods = new Set<string>();
    testState.useUsage.mockImplementation((window: UsageSummaryInput) => {
      periods.add(`${window.sinceDay} to ${window.untilDay}`);
      const merged = {
        ...mergeUsage([], USAGE_CONTRACT_VERSION),
        totalTokens: window.untilDay === "2026-12-31" ? 100 : 150,
      };
      return {
        merged,
        environments,
        selectedEnvironments: environments,
        shown: { merged, window },
      };
    });
    const total = () => container.querySelector("section .text-4xl")!.textContent;
    await act(() => renderer.render(<UsagePage />));
    expect(total()).toBe("100");
    expect(periods).toContain("2026-12-02 to 2026-12-31");
    await act(() => {
      vi.advanceTimersByTime(20_000);
    });
    expect(total()).toBe("150");
    expect(periods).toContain("2026-12-26 to 2027-01-01");
    expect(periods).toContain("2026-12-03 to 2027-01-01");
  });

  it("counts the past 24 hours from now when Limits was open since the morning", async () => {
    saveUsagePagePreferences({ metric: "limits", windowDays: 1 });
    await act(() => renderer.render(<UsagePage />));
    expect(until()).toBe("2026-12-24T14:10");

    vi.setSystemTime("2026-12-24T22:20:00.000Z");
    await act(() => container.querySelector<HTMLElement>('[data-value="cost"]')!.click());
    expect(until()).toBe("2026-12-24T22:20");
  });

  it("moves Past 24h on the hour and catches up from sleep on focus", async () => {
    vi.setSystemTime(new Date(2026, 11, 31, 23, 59, 50));
    saveUsagePagePreferences({ metric: "cost", windowDays: 1 });
    await act(() => renderer.render(<UsagePage />));
    const minute = (hour: number) => new Date(2027, 0, 1, hour).toISOString().slice(0, 16);
    await act(() => {
      vi.advanceTimersByTime(20_000);
    });
    expect(until()).toBe(minute(0));
    vi.setSystemTime(new Date(2027, 0, 1, 8));
    await act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(until()).toBe(minute(8));
  });

  it("ends Past 24h at every full hour, also the first one after opening", async () => {
    vi.setSystemTime(new Date(2026, 11, 31, 14, 30));
    saveUsagePagePreferences({ metric: "cost", windowDays: 1 });
    testState.useUsage.mockClear();
    await act(() => renderer.render(<UsagePage />));
    for (const hour of [15, 16]) {
      const at = new Date(2026, 11, 31, hour).getTime();
      await act(() => vi.advanceTimersByTime(at - Date.now()));
      expect(until()).toBe(new Date(at).toISOString().slice(0, 16));
    }
    // Nothing is asked in the minutes between.
    const asked = testState.useUsage.mock.calls.map(([window]) => window as UsageSummaryInput);
    expect(new Set(asked.filter(({ resolution }) => resolution === "hour")).size).toBe(3);
  });

  it("keeps the filter another tab chose when a metric is picked here", async () => {
    saveUsagePagePreferences({ metric: "cost", windowDays: 30 });
    await act(() => renderer.render(<UsagePage />));
    saveUsagePagePreferences({ metric: "cost", windowDays: 30, hiddenProviders: ["claude"] });
    await act(() => container.querySelector<HTMLElement>('[data-value="tokens"]')!.click());
    expect(readUsagePagePreferences()).toEqual({
      metric: "tokens",
      windowDays: 30,
      hiddenProviders: ["claude"],
    });
  });

  it("counts them from now when its window comes back into sight hours later", async () => {
    saveUsagePagePreferences({ metric: "cost", windowDays: 1 });
    await act(() => renderer.render(<UsagePage />));
    const comeBack = () => act(() => document.dispatchEvent(new Event("visibilitychange")));
    vi.setSystemTime("2026-12-24T14:20:00.000Z");
    await comeBack();
    // Within the hour nothing is asked again.
    expect(until()).toBe("2026-12-24T14:10");

    vi.setSystemTime("2026-12-24T22:20:00.000Z");
    await comeBack();
    expect(until()).toBe("2026-12-24T22:20");
  });
});

// @vitest-environment jsdom

describe("UsagePage provider rows", () => {
  it("shows no dollar amount for an account whose usage has no known price", async () => {
    const summary = {
      ...environments[0]!.summary,
      buckets: ["priced", "unpriced"].map((id) => ({
        provider: "claude" as const,
        model: id,
        sourcePath: `/${id}`,
        day: UsageDay.make("2026-08-11"),
        totals: {
          uncachedInputTokens: 200,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
          reasoningTokens: 0,
        },
        costUsd: id === "priced" ? 5 : 0,
        cacheSavingsUsd: 0,
        costSource: id === "priced" ? ("modelPriced" as const) : ("unpriced" as const),
        records: 1,
        unpricedRecords: id === "priced" ? 0 : 1,
        sessions: 1,
      })),
      sources: ["priced", "unpriced"].map((id) => ({
        fingerprint: {
          hostId: "test",
          provider: "claude" as const,
          resolvedHomePath: `/${id}`,
          volumeId: "test",
        },
        instanceId: id,
        displayName: id,
        status: "ok" as const,
        scannedFiles: 1,
        skippedFiles: 0,
        malformedRecords: 0,
        distinctSessions: 1,
        message: null,
      })),
    };
    const usageEnvironments = [{ ...environments[0]!, summary }];
    const merged = mergeUsage(usageEnvironments, USAGE_CONTRACT_VERSION);
    testState.useUsage.mockImplementation((window: UsageSummaryInput) => ({
      merged,
      environments: usageEnvironments,
      selectedEnvironments: usageEnvironments,
      shown: { merged, window },
      isPartial: false,
      refresh: vi.fn(),
    }));
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    const container = document.body.appendChild(document.createElement("div"));
    const renderer = createRoot(container);
    const rows = () =>
      [...container.querySelectorAll("section .usage-rise")].map((row) =>
        row.textContent!.replace(/^CC/, ""),
      );
    saveUsagePagePreferences({ metric: "cost", windowDays: 30 });
    await act(() => renderer.render(<UsagePage key="cost" />));
    expect(rows()).toEqual([
      "priced1 session$5.00100.0% of cost · 200 tokens",
      "unpriced1 sessionUnpriced200 tokens",
    ]);
    saveUsagePagePreferences({ metric: "tokens", windowDays: 30 });
    await act(() => renderer.render(<UsagePage key="tokens" />));
    expect(rows()[1]).toBe("unpriced1 session20050.0% of tokens · Unpriced");
    // Alone on the page, the total is as unknown as the account's own line.
    const unpricedOnly = mergeUsage(
      [{ ...environments[0]!, summary: { ...summary, buckets: summary.buckets.slice(1) } }],
      USAGE_CONTRACT_VERSION,
    );
    testState.useUsage.mockImplementation((window: UsageSummaryInput) => ({
      merged: unpricedOnly,
      environments: usageEnvironments,
      selectedEnvironments: usageEnvironments,
      shown: { merged: unpricedOnly, window },
      isPartial: false,
      refresh: vi.fn(),
    }));
    saveUsagePagePreferences({ metric: "cost", windowDays: 30 });
    await act(() => renderer.render(<UsagePage key="unpriced" />));
    expect(container.querySelector("section .text-4xl")!.textContent).toBe("Unpriced");
    await act(() => renderer.unmount());
    container.remove();
    window.localStorage.removeItem("t3code:usage-page-preferences:v1");
    vi.unstubAllGlobals();
  });
});

describe("UsagePage time breakdown costs", () => {
  it("shows a dash for a day whose usage is entirely unpriced", async () => {
    const summary = {
      ...environments[0]!.summary,
      buckets: [
        {
          provider: "claude" as const,
          model: "unpriced-model",
          day: UsageDay.make("2026-11-26"),
          totals: {
            uncachedInputTokens: 200,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
          },
          costUsd: 0,
          cacheSavingsUsd: 0,
          costSource: "unpriced" as const,
          records: 1,
          unpricedRecords: 1,
          sessions: 1,
        },
      ],
      sources: [
        {
          fingerprint: {
            hostId: "test",
            provider: "claude" as const,
            resolvedHomePath: "/work",
            volumeId: "test",
          },
          status: "ok" as const,
          scannedFiles: 1,
          skippedFiles: 0,
          malformedRecords: 0,
          distinctSessions: 1,
          message: null,
        },
      ],
    };
    const usageEnvironments = [{ ...environments[0]!, summary }];
    const merged = mergeUsage(usageEnvironments, USAGE_CONTRACT_VERSION);
    testState.useUsage.mockImplementation((window: UsageSummaryInput) => ({
      merged,
      environments: usageEnvironments,
      selectedEnvironments: usageEnvironments,
      shown: { merged, window },
      isPartial: false,
      refresh: vi.fn(),
    }));
    saveUsagePagePreferences({ metric: "cost", windowDays: 30 });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    document.body.append(container);
    const renderer = createRoot(container);
    await act(() => renderer.render(<UsagePage />));

    const dayToggle = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Day",
    )!;
    await act(() => dayToggle.click());

    const dayRow = [...container.querySelectorAll("tbody tr")].find((row) =>
      row.textContent?.includes("Nov 26"),
    )!;
    expect(dayRow.textContent).toContain("–");
    expect(dayRow.textContent).not.toContain("$0.00");

    await act(() => renderer.unmount());
    container.remove();
    window.localStorage.removeItem("t3code:usage-page-preferences:v1");
    vi.unstubAllGlobals();
  });
});

describe("UsagePage opened again", () => {
  const [mac, tower] = ["mac", "tower"].map((id) => ({
    ...environments[0]!,
    environmentId: EnvironmentId.make(id),
    label: id,
  }));
  let presentations: ReadonlyMap<EnvironmentId, unknown>;
  let renderer: Root;
  let container: HTMLDivElement;

  const open = async () => {
    renderer = createRoot(container);
    await act(() =>
      renderer.render(
        <RegistryProvider
          initialValues={[[environmentPresentations.presentationsAtom, presentations] as never]}
        >
          <UsagePage />
        </RegistryProvider>,
      ),
    );
  };
  const reopen = async () => {
    await act(() => renderer.unmount());
    await open();
  };
  const chosen = () =>
    [...((testState.useUsage.mock.lastCall![1] as ReadonlySet<string> | null) ?? ["all"])].join();
  const menu = async (label: string) => {
    if (!document.querySelector('[role="menu"]')) {
      await act(() => container.querySelector<HTMLElement>('[aria-haspopup="menu"]')!.click());
    }
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')].find(
      (entry) => entry.textContent!.startsWith(label),
    )!;
    await act(() => item.click());
  };

  beforeEach(() => {
    presentations = new Map();
    testState.useUsage.mockImplementation((_, ids: ReadonlySet<string> | null) => ({
      merged: mergeUsage([], USAGE_CONTRACT_VERSION),
      environments: [mac, tower],
      selectedEnvironments: [mac, tower].filter(
        (entry) => ids === null || ids.has(entry!.environmentId),
      ),
      isPending: false,
      shown: null,
      isPartial: false,
      refresh: vi.fn(),
    }));
    saveUsagePagePreferences({ metric: "cost", windowDays: 7 });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    container = document.body.appendChild(document.createElement("div"));
  });
  afterEach(async () => {
    await act(() => renderer.unmount());
    container.remove();
    clearUsageLimitsFocus();
    window.localStorage.removeItem("t3code:usage-page-preferences:v1");
    vi.unstubAllGlobals();
  });

  it("still shows the computer that was chosen", async () => {
    await open();
    expect(chosen()).toBe("all");
    await menu("mac");
    expect(chosen()).toBe("tower");
    await reopen();
    expect(chosen()).toBe("tower");

    // With nothing chosen there would be nothing to see.
    await menu("tower");
    expect(chosen()).toBe("");
    await reopen();
    expect(chosen()).toBe("all");
  });

  it("shows every computer once the chosen one is removed", async () => {
    saveUsagePagePreferences({
      metric: "cost",
      windowDays: 7,
      environmentIds: [EnvironmentId.make("gone")],
    });
    await open();
    expect(chosen()).toBe("gone");
    presentations = new Map([[mac!.environmentId, { connection: {}, serverConfig: null }]]);
    await reopen();
    expect(chosen()).toBe("all");
  });

  it("shows the plan a ring in the sidebar asks for, whichever computer it is on", async () => {
    saveUsagePagePreferences({
      metric: "cost",
      windowDays: 7,
      environmentIds: [tower!.environmentId],
    });
    await open();
    await act(() => focusUsageLimitsPlan("claudeAgent:mac:pro"));
    expect(chosen()).toBe("all");
    expect(readUsagePagePreferences().environmentIds).toEqual(["tower"]);
  });

  it("shows that plan also when its agent is filtered out, and keeps the saved filter", async () => {
    saveUsagePagePreferences({
      metric: "cost",
      windowDays: 7,
      hiddenProviders: ["claude", "codex"],
    });
    const hidden = () => [...(testState.useUsage.mock.lastCall![2] as ReadonlySet<string>)].join();
    await open();
    expect(hidden()).toBe("claude,codex");
    await act(() => focusUsageLimitsPlan("claudeAgent:mac:pro"));
    expect(hidden()).toBe("codex");
    expect(readUsagePagePreferences().hiddenProviders).toEqual(["claude", "codex"]);
  });
});
