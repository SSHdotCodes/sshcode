// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import {
  collectLimitAccounts,
  collectLimitPools,
  formatAsOf,
  type LimitAccount,
  type LimitPresentations,
} from "@t3tools/shared/usageLimits";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import type { planActivity } from "@t3tools/client-runtime/state/usage-contributors";
import { expect, it, vi } from "vite-plus/test";
import {
  ringAccount,
  statusRowRings,
  statusRowVisibleRings,
  summarizeProviderLimits,
} from "./limitsGlance";

type Verdict = { text: string; priority: number; attention: boolean };
const state = vi.hoisted(() => ({
  accounts: [] as LimitAccount[] | null,
  presentations: new Map() as LimitPresentations,
  navigate: vi.fn(),
  openUrl: vi.fn(),
  // The verdict and point labels belong to client-runtime; these tests own only the layout.
  verdict: null as ((account: LimitAccount) => Verdict) | null,
  activity: null as ReturnType<typeof planActivity> | null,
}));
vi.mock("@t3tools/client-runtime/state/usage-contributors", async (original) => {
  const actual =
    await original<typeof import("@t3tools/client-runtime/state/usage-contributors")>();
  return {
    ...actual,
    planActivity: (...args: Parameters<typeof actual.planActivity>) =>
      state.activity ?? actual.planActivity(...args),
    planVerdict: (account: LimitAccount): Verdict =>
      state.verdict?.(account) ?? { text: "", priority: 0, attention: false },
    planPointsLabel: (value: number) => `about ${value} points`,
    planPaceLabel: (value: number) => `about ${value} points an hour`,
  };
});
vi.mock("../../state/use-privacy-mode", () => ({
  usePrivacyLabel: () => (_kind: string, _id: string, label: string) => label,
}));
vi.mock("../../state/entities", () => ({ useThreadShells: () => [] }));
vi.mock("../../state/usage", () => ({ planActivityAtom: (key: string) => key }));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (key: string | null) =>
    key
      ? {
          since: null,
          readings: [
            {
              environmentId: "mac",
              instanceIds: ["codex"],
              connected: true,
              result: {
                totalTokens: 2000,
                cachedTokens: 1500,
                subagentTokens: 2000,
                incompleteTurns: 0,
                chats: [
                  {
                    threadId: "worker",
                    title: "Test renderer",
                    subagent: true,
                    tokens: 2000,
                    lastAt: "2026-11-10T11:00:00Z",
                  },
                ],
              },
            },
          ],
        }
      : state.presentations,
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: state.navigate }),
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../../components/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../../components/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../settings/components/SettingsScreen", () => ({
  SettingsScreen: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("./UsageLimitsSection", () => ({ ResetCredits: () => null }));
vi.mock("../threads/use-visible-second-clock", () => ({ useVisibleMinuteClock: () => Date.now() }));
vi.mock("../../state/environment-labels", () => ({
  useEnvironmentDisplayLabels: () => new Map(),
  useEnvironmentDisplayLabel: () => null,
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationsAtom: null },
}));
vi.mock("@t3tools/shared/usageLimits", async (original) => {
  const actual = await original<typeof import("@t3tools/shared/usageLimits")>();
  return {
    ...actual,
    collectLimitAccounts: (...args: Parameters<typeof actual.collectLimitAccounts>) =>
      state.accounts ?? actual.collectLimitAccounts(...args),
  };
});
vi.mock("react-native", () => ({
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Pressable: ({ children, onPress }: { children: ReactNode; onPress: () => void }) => (
    <button onClick={onPress}>{children}</button>
  ),
  Linking: {
    openURL: (url: string) => (state.openUrl(url), Promise.resolve()),
  },
}));
import { UsageLimitAccountScreen, UsageLimitsSection } from "./UsageLimitsPooled";

it("renders the Step Code subscription's monthly credits from provider status", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const checkedAt = "2026-11-30T12:00:00.000Z";
  const now = Date.parse(checkedAt);
  const step: ServerProvider = {
    instanceId: ProviderInstanceId.make("stepCode"),
    driver: ProviderDriverKind.make("stepCode"),
    displayName: "Step Code",
    enabled: true,
    installed: true,
    version: "0.1.8",
    status: "ready",
    auth: { status: "authenticated", canLogout: false, label: "Step Plan" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [
        { id: "subscription", kind: "monthly", label: "Monthly credits", usedPercent: 16.3 },
      ],
    },
  };
  state.accounts = null;
  state.presentations = new Map([
    [
      EnvironmentId.make("mac"),
      {
        entry: { target: { label: "Mac" } },
        serverConfig: { providers: [step] },
      },
    ],
  ]);
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    act(() =>
      root.render(<UsageLimitsSection now={now} failedLabels={[]} selectedEnvironmentIds={null} />),
    );
    expect(host.textContent).toContain("Step Code");
    expect(host.textContent).toContain("Monthly credits");
    expect(host.textContent).toContain("16% used");
    const pools = collectLimitPools(collectLimitAccounts(state.presentations), now);
    const rings = statusRowRings(summarizeProviderLimits(pools), undefined, undefined);
    expect(
      statusRowVisibleRings(rings).shown.map(({ limits }) => ({
        driver: limits.driver,
        window: limits.tightest.id,
        usedPercent: limits.tightest.usedPercent,
      })),
    ).toEqual([{ driver: "stepCode", window: "subscription", usedPercent: 16.3 }]);
  } finally {
    act(() => root.unmount());
    state.presentations = new Map();
    vi.unstubAllGlobals();
  }
});

it("shows one Limits account and one status ring for the same unnamed Mistral plan on Mac and Tower", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const checkedAt = "2026-12-02T19:00:00.000Z";
  const now = Date.parse(checkedAt);
  const vibe: ServerProvider = {
    instanceId: ProviderInstanceId.make("mistral-vibe"),
    driver: ProviderDriverKind.make("acpRegistry"),
    displayName: "Mistral Vibe",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [{ id: "monthly", kind: "monthly", label: "Monthly", usedPercent: 34 }],
    },
  };
  state.accounts = null;
  state.presentations = new Map(
    ["Mac", "Tower"].map((label) => [
      EnvironmentId.make(label.toLowerCase()),
      { entry: { target: { label } }, serverConfig: { providers: [vibe] } },
    ]),
  );
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    act(() =>
      root.render(<UsageLimitsSection now={now} failedLabels={[]} selectedEnvironmentIds={null} />),
    );
    expect(host.textContent?.match(/Activity & account/g)).toHaveLength(1);
    // Machines stay on the account page, not in the list.
    expect(host.textContent).not.toContain("Tower");
    const pools = collectLimitPools(collectLimitAccounts(state.presentations), now);
    const rings = statusRowRings(summarizeProviderLimits(pools), undefined, undefined);
    expect(rings).toHaveLength(1);
    expect(rings[0]?.limits.pool.accounts).toHaveLength(1);
  } finally {
    act(() => root.unmount());
    state.presentations = new Map();
    vi.unstubAllGlobals();
  }
});

it("opens each plan by identity even with the same display name, without guessing for combined rings", () => {
  const now = Date.parse("2026-11-10T12:00:00Z");
  const accounts: LimitAccount[] = ["first", "second"].map((key, index) => ({
    key,
    sourceKeys: [`mac:${key}`],
    driver: ProviderDriverKind.make("codex"),
    primary: index === 0,
    displayName: "Pro",
    email: undefined,
    plan: undefined,
    accentColor: undefined,
    environments: [{ environmentId: EnvironmentId.make("mac"), label: "Mac" }],
    sourceLabel: null,
    redeem: null,
    limits: {
      checkedAt: "2026-11-10T12:00:00Z",
      windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 10 + index }],
    },
  }));
  const plans = summarizeProviderLimits(collectLimitPools(accounts, now));
  expect(
    statusRowRings(plans, undefined, undefined).map((r) => ringAccount(r)?.accountKey),
  ).toEqual(["first", "second"]);
  expect(ringAccount(statusRowRings(plans, undefined, ["codex"])[0]!)).toBeNull();
});

it("leads a pool with its account's verdict above the bars, without a second forecast", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const now = Date.parse("2026-11-10T12:00:00Z");
  state.verdict = () => ({ text: "Runs out tonight.", priority: 3, attention: true });
  state.accounts = [
    {
      key: "personal",
      sourceKeys: [],
      driver: ProviderDriverKind.make("codex"),
      displayName: "Personal",
      primary: true,
      email: undefined,
      plan: undefined,
      accentColor: undefined,
      environments: [],
      sourceLabel: null,
      redeem: null,
      limits: {
        checkedAt: "2026-11-10T12:00:00Z",
        windows: [
          {
            id: "weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 87,
            resetsAt: "2026-11-10T22:00:00Z",
            recentPercentPerHour: 12,
          },
        ],
      },
    },
  ];
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    act(() =>
      root.render(<UsageLimitsSection now={now} failedLabels={[]} selectedEnvironmentIds={null} />),
    );
    const text = host.textContent ?? "";
    expect(text.indexOf("Runs out tonight.")).toBeGreaterThan(-1);
    expect(text.indexOf("Runs out tonight.")).toBeLessThan(text.indexOf("Weekly"));
    expect(text).not.toContain("At the last hour's pace you'll run out");
  } finally {
    act(() => root.unmount());
    state.verdict = null;
    vi.unstubAllGlobals();
  }
});

it("orders the cards by how much each plan is used, never by which runs out first", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const now = Date.parse("2026-11-10T12:00:00Z");
  state.accounts = [
    ["codex", "Alpha"],
    ["claudeAgent", "Beta"],
    ["opencode", "Gamma"],
  ].map(([driver, name]) => ({
    key: name!,
    sourceKeys: [`mac:${driver}`],
    driver: ProviderDriverKind.make(driver!),
    displayName: name!,
    primary: true,
    email: undefined,
    plan: undefined,
    accentColor: undefined,
    environments: [],
    sourceLabel: null,
    redeem: null,
    limits: {
      checkedAt: "2026-11-10T12:00:00Z",
      windows: [{ id: "weekly", kind: "weekly", label: `${name} weekly`, usedPercent: 20 }],
    },
  }));
  const host = document.createElement("div");
  const root = createRoot(host);
  const order = () =>
    ["Alpha", "Beta", "Gamma"]
      .map((name) => ({ name, at: host.textContent!.indexOf(`${name} weekly`) }))
      .sort((a, b) => a.at - b.at)
      .map(({ name }) => name);
  const render = () =>
    act(() =>
      root.render(<UsageLimitsSection now={now} failedLabels={[]} selectedEnvironmentIds={null} />),
    );
  try {
    state.presentations = new Map([
      [
        EnvironmentId.make("mac"),
        {
          entry: { target: { label: "Mac" } },
          connection: { phase: "connected" },
          serverConfig: {
            providers: [
              { instanceId: "codex", recentUse: 2 },
              { instanceId: "claudeAgent", recentUse: 30 },
              { instanceId: "opencode", recentUse: 9 },
            ],
          },
        },
      ],
    ]) as unknown as LimitPresentations;
    state.verdict = (account) =>
      account.key === "Alpha"
        ? { text: "Runs out tonight.", priority: 5, attention: true }
        : { text: "", priority: 0, attention: false };
    render();
    expect(order()).toEqual(["Beta", "Gamma", "Alpha"]);
    expect(host.textContent).toContain("Runs out tonight.");
  } finally {
    act(() => root.unmount());
    state.verdict = null;
    state.presentations = new Map();
    vi.unstubAllGlobals();
  }
});

it("answers what needs action and who is using it, with counts behind Details", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const now = Date.now();
  const mac = EnvironmentId.make("mac");
  const chat = (threadId: string, title: string, subagent = false) => ({
    environmentId: mac,
    threadId: ThreadId.make(threadId),
    title,
    subagent,
  });
  state.verdict = (account) => ({
    text: `${account.displayName} runs out Thursday.`,
    priority: 2,
    attention: true,
  });
  state.accounts = [
    {
      key: "work",
      sourceKeys: ["mac:codex"],
      driver: ProviderDriverKind.make("codex"),
      displayName: "Work",
      primary: true,
      email: undefined,
      plan: undefined,
      accentColor: undefined,
      environments: [{ environmentId: mac, label: "Mac" }],
      sourceLabel: null,
      redeem: null,
      limits: {
        checkedAt: new Date(now).toISOString(),
        windows: [
          {
            id: "session",
            kind: "session",
            label: "Session",
            usedPercent: 10,
            resetsAt: new Date(now + 3_600_000).toISOString(),
          },
          {
            id: "weekly",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 40,
            resetsAt: new Date(now + 2 * 86_400_000).toISOString(),
          },
        ],
      },
    },
  ];
  const tokenLeader = {
    ...chat("big", "Refactor store"),
    tokens: 2000,
    lastAt: new Date(now).toISOString(),
    amount: "2K",
    share: "100%",
  };
  const activity: ReturnType<typeof planActivity> = {
    running: [
      { ...chat("live", "Ship login"), estimatedPointsPerHour: 6 },
      { ...chat("helper", "Run tests", true), estimatedPointsPerHour: 0.5 },
    ],
    points: {
      used: 40,
      perHour: 6.5,
      leaders: [{ ...chat("big", "Refactor store"), estimatedPoints: 12 }],
      otherEstimatedPoints: 28,
      withheld: null,
      paceWithheld: null,
      estimateNote: "Estimates split the plan’s measured points.",
    },
    leaders: [tokenLeader],
    other: null,
    period: "Since weekly reset",
    liveLabel: "2 running now",
    volume: "2K tokens",
    breakdown: "75% cached input",
    note: "1 turn has incomplete counts.",
    explanation: "Includes saved replies.",
  };
  state.activity = activity;
  const host = document.createElement("div");
  const root = createRoot(host);
  const render = () =>
    act(() =>
      root.render(
        <UsageLimitAccountScreen
          route={{
            params: {
              accountKey: "work",
              windowId: "weekly",
              windowKind: "weekly",
              environmentIds: null,
            },
          }}
        />,
      ),
    );
  try {
    render();
    const text = host.textContent ?? "";
    const sequence = [
      "Work",
      "Work runs out Thursday.",
      "Weekly",
      "Using it now",
      "Ship login",
      "about 6 points an hour",
      "Run tests",
      "This week’s biggest users",
      "Refactor store",
      "about 12 points",
      "Everything else",
      "about 28 points",
      "Details",
    ].map((part) => text.indexOf(part));
    expect(sequence).not.toContain(-1);
    expect(sequence).toEqual([...sequence].sort((a, b) => a - b));
    expect(text).toContain("Session");
    // Tokens and update times wait behind Details.
    expect(text).not.toContain("2K tokens");
    expect(text).not.toContain("Signed in on Mac");
    const details = [...host.querySelectorAll("button")].find(
      (button) => button.textContent === "Details",
    );
    act(() => details!.click());
    expect(host.textContent).toContain("2K tokens · 75% cached input");
    expect(host.textContent).toContain("1 turn has incomplete counts.");
    expect(host.textContent).toContain("Measured pace · about 6.5 points an hour");
    expect(host.textContent).toContain("Signed in on Mac");

    const live = [...host.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Ship login"),
    );
    act(() => live!.click());
    expect(state.navigate).toHaveBeenCalledWith("Thread", {
      environmentId: "mac",
      threadId: "live",
    });

    // Keep token counts inside Details when the split is unavailable.
    state.activity = {
      ...activity,
      points: {
        ...activity.points!,
        leaders: [],
        otherEstimatedPoints: null,
        withheld: "Too few points used to split by chat.",
      },
    };
    render();
    expect(host.textContent).toContain("Too few points used to split by chat.");
    expect(host.textContent).toContain("2K tokens · 100%");
    act(() => details!.click());
    expect(host.textContent).not.toContain("2K tokens");
    expect(host.textContent).toContain("Too few points used to split by chat.");
    expect(host.textContent).not.toContain("Everything else");
  } finally {
    act(() => root.unmount());
    state.navigate.mockClear();
    state.activity = null;
    state.verdict = null;
    state.accounts = null;
    vi.unstubAllGlobals();
  }
});

it("removes the reset offer from account details when its credit expires", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["Date"] });
  const now = Date.parse("2026-11-10T12:00:00Z");
  vi.setSystemTime(now);
  const instanceId = ProviderInstanceId.make("codex");
  state.accounts = [
    {
      key: "work",
      sourceKeys: ["mac:codex"],
      driver: ProviderDriverKind.make("codex"),
      displayName: "Work",
      primary: true,
      email: undefined,
      plan: undefined,
      accentColor: undefined,
      environments: [{ environmentId: EnvironmentId.make("mac"), label: "Mac" }],
      sourceLabel: null,
      redeem: { environmentId: EnvironmentId.make("mac"), input: { instanceId } },
      limits: {
        checkedAt: new Date(now).toISOString(),
        windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 100 }],
        resetCredits: { availableCount: 1, nextExpiresAt: new Date(now + 60_000).toISOString() },
      },
    },
  ];
  const host = document.createElement("div");
  const root = createRoot(host);
  const render = () =>
    act(() =>
      root.render(
        <UsageLimitAccountScreen
          route={{
            params: {
              accountKey: "work",
              windowId: "weekly",
              windowKind: "weekly",
              environmentIds: null,
            },
          }}
        />,
      ),
    );
  try {
    render();
    expect(host.textContent).toContain("Reset credits");
    const details = [...host.querySelectorAll("button")].find(
      (button) => button.textContent === "Details",
    );
    act(() => details!.click());
    expect(host.textContent).toContain("100% from subagents · 75% cached input");
    const chat = Array.from(host.querySelectorAll("button")).find((button) =>
      button.textContent?.includes("Test renderer"),
    );
    expect(chat).toBeDefined();
    act(() => chat!.click());
    expect(state.navigate).toHaveBeenCalledWith("Thread", {
      environmentId: "mac",
      threadId: "worker",
    });
    state.navigate.mockClear();
    vi.setSystemTime(now + 60_000);
    render();
    expect(host.textContent).toContain("Work");
    expect(host.textContent).not.toContain("Reset credits");
  } finally {
    act(() => root.unmount());
    state.accounts = null;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("opens each pool member's own account instead of always choosing the busiest one", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const now = Date.now();
  state.accounts = ["Personal", "Work"].map((displayName, index) => ({
    key: displayName,
    sourceKeys: [],
    driver: ProviderDriverKind.make("codex"),
    displayName,
    primary: false,
    email: undefined,
    plan: "Pro",
    accentColor: undefined,
    environments: [],
    sourceLabel: "Hub",
    redeem: null,
    limits: {
      checkedAt: new Date(now).toISOString(),
      windows: [
        {
          id: "session",
          kind: "session",
          label: "Session",
          usedPercent: index === 0 ? 95 : 10,
          resetsAt: new Date(now + 60_000).toISOString(),
        },
      ],
    },
  }));
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    act(() =>
      root.render(<UsageLimitsSection now={now} failedLabels={[]} selectedEnvironmentIds={null} />),
    );
    const buttons = [...host.querySelectorAll("button")];
    expect(buttons).toHaveLength(2);
    act(() => buttons.find((button) => button.textContent?.includes("Work"))!.click());
    expect(state.navigate).toHaveBeenLastCalledWith(
      "SettingsSheet",
      expect.objectContaining({
        params: expect.objectContaining({
          params: expect.objectContaining({ accountKey: "Work", windowId: "session" }),
        }),
      }),
    );
    act(() => buttons.find((button) => button.textContent?.includes("Personal"))!.click());
    expect(state.navigate).toHaveBeenLastCalledWith(
      "SettingsSheet",
      expect.objectContaining({
        params: expect.objectContaining({
          params: expect.objectContaining({ accountKey: "Personal" }),
        }),
      }),
    );
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("keeps a plan whose probe read nothing as its own row, and dates an older reading", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const now = Date.parse("2026-11-20T23:40:00Z");
  const mac = [{ environmentId: EnvironmentId.make("mac"), label: "Mac" }];
  const plan = (
    displayName: string,
    primary: boolean,
    extra: Partial<LimitAccount>,
  ): LimitAccount => ({
    key: displayName,
    sourceKeys: [],
    driver: ProviderDriverKind.make("antigravity"),
    displayName,
    primary,
    email: undefined,
    plan: undefined,
    accentColor: undefined,
    environments: mac,
    sourceLabel: null,
    redeem: null,
    limits: {
      checkedAt: "2026-11-20T23:36:00Z",
      windows: [
        {
          id: "gemini-weekly",
          kind: "weekly",
          label: "Gemini · Weekly",
          usedPercent: 79,
          resetsAt: "2026-11-25T23:08:11Z",
        },
      ],
    },
    ...extra,
  });
  const notice = "Antigravity's limits show again the next time it runs.";
  const host = document.createElement("div");
  const root = createRoot(host);
  const render = () =>
    act(() =>
      root.render(<UsageLimitsSection now={now} failedLabels={[]} selectedEnvironmentIds={null} />),
    );
  try {
    state.accounts = [
      plan("Google Ultra", true, {
        notice,
        limits: {
          checkedAt: "2026-11-21T00:36:26Z",
          windows: [],
          unavailable: { reason: "probeFailed", message: notice },
        },
      }),
      plan("Google Pro", false, {}),
    ];
    render();
    expect(host.textContent).toContain("Google Ultra");
    expect(host.textContent).toContain(notice);
    expect(host.textContent).toContain("Google Pro");
    expect(host.textContent).toContain("79% used");

    const readAt = Date.parse("2026-11-20T22:23:25Z");
    state.accounts = [
      plan("Google Ultra", true, {
        asOf: readAt,
        limits: {
          checkedAt: "2026-11-20T22:23:25Z",
          windows: [
            {
              id: "gemini-weekly",
              kind: "weekly",
              label: "Gemini · Weekly",
              usedPercent: 52,
              resetsAt: "2026-11-26T07:23:00Z",
            },
          ],
          unavailable: { reason: "probeFailed", message: notice },
        },
      }),
      plan("Google Pro", false, {}),
    ];
    render();
    expect(host.textContent).toContain("52% used");
    expect(host.textContent).toContain(formatAsOf(readAt, now));
    expect(host.textContent).not.toContain(notice);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("shows an incident mark on the phone limits screen and opens the status page", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const now = Date.parse("2026-11-10T12:00:00Z");
  state.openUrl.mockClear();
  state.accounts = [
    {
      key: "personal",
      sourceKeys: [],
      driver: ProviderDriverKind.make("codex"),
      displayName: "Personal",
      primary: true,
      email: undefined,
      plan: undefined,
      accentColor: undefined,
      environments: [],
      sourceLabel: null,
      redeem: null,
      incident: {
        title: "Elevated API errors",
        since: "2026-11-10T11:35:00Z",
        url: "https://status.example/incident",
        impact: "major",
      },
      limits: {
        checkedAt: "2026-11-10T12:00:00Z",
        windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 40 }],
      },
    },
  ];
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    act(() =>
      root.render(<UsageLimitsSection now={now} failedLabels={[]} selectedEnvironmentIds={null} />),
    );
    expect(host.textContent).toContain("Elevated API errors");
    const button = [...host.querySelectorAll("button")].find((candidate) =>
      candidate.textContent?.includes("Elevated API errors"),
    );
    expect(button).toBeDefined();
    act(() => button!.click());
    expect(state.openUrl).toHaveBeenCalledWith("https://status.example/incident");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("shows remaining magicubes balance on the phone limits screen without a ring or call estimate", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const now = Date.parse("2026-11-10T12:00:00Z");
  state.accounts = [
    {
      key: "mac:qwen_modelscope",
      sourceKeys: ["mac:qwen_modelscope"],
      driver: ProviderDriverKind.make("acpRegistry"),
      displayName: "Qwen Code · ModelScope",
      primary: true,
      email: undefined,
      plan: undefined,
      accentColor: undefined,
      hideRing: true,
      environments: [],
      sourceLabel: null,
      redeem: null,
      limits: {
        checkedAt: "2026-11-10T11:55:00Z",
        windows: [],
        balance: { available: 2999.5, unit: "magicubes", label: "Magicubes" },
      },
    },
  ];
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    act(() =>
      root.render(<UsageLimitsSection now={now} failedLabels={[]} selectedEnvironmentIds={null} />),
    );
    expect(host.textContent).toContain("Qwen Code · ModelScope");
    expect(host.textContent).toContain("Magicubes");
    expect(host.textContent).toContain("2,999.5 magicubes left");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("routes from the empty limits state to provider settings", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const now = Date.parse("2026-11-30T12:00:00.000Z");
  state.accounts = [];
  const computer = {
    entry: { target: { label: "Mac" } },
    serverConfig: null,
    connection: { phase: "offline" },
  };
  state.presentations = new Map([[EnvironmentId.make("mac"), computer]]);
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    act(() =>
      root.render(<UsageLimitsSection now={now} failedLabels={[]} selectedEnvironmentIds={null} />),
    );
    expect(container.textContent).toContain("No limits to show");
    expect(container.textContent).toContain(
      "None of the agents on these computers report a plan limit.",
    );
    const signIn = [...container.querySelectorAll("button")].find(
      (button) => button.textContent === "Sign in to an agent",
    );
    expect(signIn).toBeDefined();
    act(() => signIn?.click());
    expect(state.navigate).toHaveBeenCalledWith("SettingsSheet", {
      screen: "SettingsContent",
      params: { screen: "SettingsProviderAccounts", initial: false },
    });
  } finally {
    act(() => root.unmount());
    state.accounts = null;
    state.presentations = new Map();
    vi.unstubAllGlobals();
  }
});
