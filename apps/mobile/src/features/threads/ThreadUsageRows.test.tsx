// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
vi.mock("react-native", () => ({
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Pressable: ({
    children,
    onPress,
    accessibilityLabel,
    accessibilityState,
  }: {
    children: ReactNode;
    onPress: () => void;
    accessibilityLabel: string;
    accessibilityState: { expanded: boolean };
  }) => (
    <button
      onClick={onPress}
      aria-label={accessibilityLabel}
      aria-expanded={accessibilityState.expanded}
    >
      {children}
    </button>
  ),
}));
vi.mock("../../components/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));
vi.mock("../../components/AppSymbol", () => ({ SymbolView: () => null }));
const state = vi.hoisted(() => ({ usage: null as unknown }));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => state.usage !== null }));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => ({ data: state.usage }) }));
vi.mock("../../state/server", () => ({ serverEnvironment: { threadUsage: () => null } }));
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { ThreadChatUsageRows, UsageRow, ThreadLimitRow } from "./ThreadUsageRows";

const tokens = (total: number) => ({
  uncachedInputTokens: total,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 0,
});

it("folds the chat's totals into one line and keeps the fold open for the next chat", async () => {
  state.usage = {
    allTime: { tokens: tokens(38_500_000_000), costUsd: 10147.67, unpricedTokens: 12 },
    today: { tokens: tokens(1_000_000), costUsd: 3, unpricedTokens: 0 },
    weeklyShare: { percent: 95, chats: [], othersPercent: 5 },
    compactions: { count: 144, unknownSizes: 144, summarizedTokens: 0, last: null },
    subagents: [{ model: "Opus 5.5", runs: 995, tokens: 23_800_000_000 }],
    subagentRuns: 995,
    notes: [],
  };
  const host = document.createElement("div");
  document.body.append(host);
  let root = createRoot(host);
  const render = (thread: string) =>
    act(async () =>
      root.render(
        <ThreadChatUsageRows
          environmentId={EnvironmentId.make("mac")}
          threadId={ThreadId.make(thread)}
          context={{ usedTokens: 402_000, maxTokens: 512_000 }}
        />,
      ),
    );
  const labels = () => [...host.querySelectorAll("button")].map((row) => row.ariaLabel);
  try {
    await render("megathread");
    // Context stays its own line; five stat rows wait behind Usage.
    expect(labels()).toEqual(["Context: 402K / 512K", "Usage: 38.5B · $10,147.67 +"]);
    state.usage = { ...(state.usage as object), refreshing: true };
    await render("megathread");
    expect(labels()).toEqual([
      "Context: 402K / 512K",
      "Usage: 38.5B · $10,147.67 + · updating…",
    ]);
    state.usage = { ...(state.usage as object), refreshing: undefined };
    await render("megathread");
    const fold = host.querySelector<HTMLButtonElement>('[aria-label^="Usage:"]')!;
    expect(fold.getAttribute("aria-expanded")).toBe("false");

    await act(async () => fold.click());
    expect(
      labels()
        .slice(2)
        .map((label) => label?.split(":")[0]),
    ).toEqual(["Tokens", "Cost", "Share", "Compactions", "Subagents"]);
    // Each stat still opens its own details with a tap.
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label^="Cost:"]')!.click());
    expect(host.textContent).toContain("At API prices");

    await act(async () => root.unmount());
    root = createRoot(host);
    await render("another-chat");
    expect(labels()).toHaveLength(7);
    // Close it again so the fold starts closed for whatever runs next.
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label^="Usage:"]')!.click());
    expect(labels()).toHaveLength(2);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    state.usage = null;
  }
});

it("reveals row details on tap and hides them on another tap", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <UsageRow label="Tokens" value="4.2M" details={["4,200,000 tokens", "Today 1.1M"]} />,
      ),
    );
    const button = host.querySelector("button")!;
    expect(host.textContent).not.toContain("Today");
    await act(async () => button.click());
    expect(host.textContent).toContain("Today 1.1M");
    expect(button.getAttribute("aria-expanded")).toBe("true");
    await act(async () => button.click());
    expect(host.textContent).not.toContain("Today");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
it("shows a run-out row only when consumption will exhaust a window early", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const now = Date.parse("2026-11-09T15:00:00Z");
  const window = {
    id: "weekly",
    label: "Weekly",
    kind: "weekly" as const,
    windowDurationMins: 100,
    resetsAt: "2026-11-09T15:50:00Z",
    usedPercent: 75,
  };
  try {
    await act(async () => root.render(<ThreadLimitRow window={window} now={now} />));
    expect(host.textContent).toContain("Runs out");
    await act(async () =>
      root.render(<ThreadLimitRow window={{ ...window, usedPercent: 25 }} now={now} />),
    );
    expect(host.textContent).not.toContain("Runs out");
    await act(async () => host.querySelector("button")!.click());
    expect(host.textContent).toContain("On pace to make it to");
    await act(async () =>
      root.render(
        <ThreadLimitRow
          window={{
            ...window,
            usedPercent: 87,
            windowDurationMins: 10080,
            resetsAt: "2026-11-10T01:00:00Z",
            recentPercentPerHour: 12,
          }}
          now={now}
        />,
      ),
    );
    expect(host.textContent).toContain("Runs out");
    // The forecast is available through the same row details on the phone.
    expect(host.textContent).toContain("At the last hour's pace you'll run out");
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
