// @vitest-environment jsdom
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { formatAsOf } from "@t3tools/shared/usageLimits";
import { act, useState, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({ clear: vi.fn(), usage: null as unknown, privacy: false }));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => true }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.clear }));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    refreshProviders: { permissionAtom: () => true },
    threadUsage: () => "thread-usage",
  },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: (query: unknown) => ({ data: query === null ? null : state.usage }),
}));
vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../hooks/useSettings", () => ({ usePrimarySettings: () => "locale" }));
vi.mock("../../hooks/usePrivacyMode", () => ({ usePrivacyMode: () => state.privacy }));
vi.mock("../../hooks/useNowMinute", () => ({ useNowMinute: () => "2026-11-03T20:00" }));

import {
  chatUsageSummary,
  primaryUsageWindow,
  ThreadDetailsAccountNotice,
  ThreadDetailsUsage,
} from "./ThreadDetailsUsage";
import { useThreadDetailsFolds } from "./threadDetailsFolds";

const now = Date.parse("2026-11-03T20:00:00Z");
const environmentId = EnvironmentId.make("qa");
const threadId = ThreadId.make("megathread");
const baseProvider: ServerProvider = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-03T20:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};
const weekly = (
  usedPercent: number,
  extra: Partial<ServerProviderUsageWindow> = {},
): ServerProviderUsageWindow => ({
  id: "weekly",
  kind: "weekly",
  label: "Weekly",
  usedPercent,
  ...extra,
});
const tokens = (total: number) => ({
  uncachedInputTokens: total,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 0,
});
const megathreadUsage = {
  allTime: { tokens: tokens(38_500_000_000), costUsd: 10147.67, unpricedTokens: 12 },
  today: { tokens: tokens(1_000_000), costUsd: 3, unpricedTokens: 0 },
  weeklyShare: { percent: 95, chats: [], othersPercent: 5 },
  compactions: { count: 144, unknownSizes: 144, summarizedTokens: 0, last: null },
  subagents: [{ model: "Opus 5.5", runs: 995, tokens: 23_800_000_000 }],
  subagentRuns: 995,
  notes: [],
};

let container: HTMLDivElement;
let root: Root;
const render = (
  provider: ServerProvider,
  props: Partial<ComponentProps<typeof ThreadDetailsUsage>> = {},
) =>
  act(async () =>
    root.render(
      <ThreadDetailsUsage
        environmentId={environmentId}
        threadId={threadId}
        providerInstanceId={provider.instanceId}
        providers={[provider]}
        sources={[]}
        contextWindow={null}
        {...props}
      />,
    ),
  );
const row = (label: string) => container.querySelector<HTMLElement>(`[aria-label^="${label}:"]`);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useThreadDetailsFolds.setState({ open: {} });
  state.usage = null;
  state.privacy = false;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("picks the limit window that stops work first for the capacity line", () => {
  const session = { id: "session", kind: "session", label: "Session", usedPercent: 30 } as const;
  expect(primaryUsageWindow([session, weekly(45)], now)?.id).toBe("weekly");
  // A window on pace to run out before it resets outranks one with less room left.
  const runsOut = {
    ...session,
    usedPercent: 50,
    recentPercentPerHour: 40,
    resetsAt: "2026-11-04T06:00:00.000Z",
  };
  expect(primaryUsageWindow([weekly(80), runsOut], now)?.id).toBe("session");
  // An expired 100% session window yields to an active weekly window.
  const expired = {
    ...session,
    usedPercent: 100,
    limited: true,
    resetsAt: "2026-11-03T19:50:00.000Z",
  };
  expect(
    primaryUsageWindow([expired, weekly(30, { resetsAt: "2026-11-06T20:00:00.000Z" })], now)?.id,
  ).toBe("weekly");
  expect(primaryUsageWindow([], now)).toBeNull();
});

it("puts a chat's totals on one line", () => {
  expect(
    chatUsageSummary([
      { label: "Tokens", value: "38.5B" },
      { label: "Cost", value: "$10,147.67 +" },
      { label: "Share", value: "95%" },
    ]),
  ).toBe("38.5B · $10,147.67 +");
  expect(chatUsageSummary([{ label: "Compactions", value: "144" }])).toBe("Compactions 144");
});

// Runs before any test that clicks: a tooltip opens on keyboard focus, not after a pointer.
it("keeps a run-out warning in view and its forecast in the row details", async () => {
  const provider: ServerProvider = {
    ...baseProvider,
    usageLimits: {
      checkedAt: "2026-11-03T20:00:00.000Z",
      windows: [weekly(87, { recentPercentPerHour: 12, resetsAt: "2026-11-04T06:00:00.000Z" })],
    },
  };
  await render(provider, { threadId: null });
  expect(container.textContent).toContain("Runs out");
  const trigger = row("Runs out");
  expect(trigger).not.toBeNull();
  await act(async () => trigger!.focus());
  expect(document.body.textContent).toContain("At the last hour's pace you'll run out");

  for (const usedPercent of [99.6, 100]) {
    await render(
      {
        ...provider,
        usageLimits: {
          ...provider.usageLimits!,
          windows: [{ ...provider.usageLimits!.windows[0]!, usedPercent, limited: false }],
        },
      },
      { threadId: null },
    );
    expect(container.textContent).toContain("<1% left");
  }
});

it("folds nine stat lines into capacity, context and usage, with the rest one tap away", async () => {
  state.usage = megathreadUsage;
  await render(
    {
      ...baseProvider,
      usageLimits: {
        checkedAt: "2026-11-03T20:00:00.000Z",
        windows: [weekly(44), { ...weekly(40), id: "weekly-fable", label: "Weekly · Fable" }],
      },
    },
    {
      session: {
        title: "Max 1",
        changed: false,
        rows: [{ label: "Reported model", text: "Opus 5.5" }],
      },
      contextWindow: {
        usedTokens: 402_000,
        maxTokens: 512_000,
        usedPercentage: 78.5,
        autoCompactThreshold: 480_000,
      } as ComponentProps<typeof ThreadDetailsUsage>["contextWindow"],
    },
  );
  // The account names the one capacity line, which reads the tightest window.
  expect(container.querySelectorAll('[aria-label*=": "]')).toHaveLength(3);
  expect(row("Max 1")?.getAttribute("aria-label")).toBe("Max 1: Weekly 56% left");
  expect(row("Context")).not.toBeNull();
  expect(row("Usage")?.textContent).toBe("Usage38.5B · $10,147.67 +");
  expect(container.textContent).not.toContain("Compactions");
  expect(container.textContent).not.toContain("Weekly · Fable");

  await act(async () => row("Usage")!.click());
  expect(row("Usage")?.getAttribute("aria-expanded")).toBe("true");
  for (const label of ["Tokens", "Cost", "Share", "Compactions", "Subagents"]) {
    expect(row(label)).not.toBeNull();
  }

  await act(async () => row("Max 1")!.click());
  expect(row("Weekly · Fable")?.textContent).toBe("Weekly · Fable60% left");
  expect(row("Weekly")?.textContent).toBe("Weekly56% left");
  expect(container.textContent).toContain("Reported modelOpus 5.5");

  // Both folds stay open for the next chat that shows the card.
  await act(async () => root.unmount());
  root = createRoot(container);
  await render({
    ...baseProvider,
    usageLimits: {
      checkedAt: "2026-11-03T20:00:00.000Z",
      windows: [weekly(44), { ...weekly(40), id: "weekly-fable", label: "Weekly · Fable" }],
    },
  });
  expect(row("Weekly · Fable")).not.toBeNull();
  expect(row("Compactions")).not.toBeNull();
});

it("shows and clears remembered credit exhaustion without quota windows", async () => {
  const provider: ServerProvider = {
    ...baseProvider,
    instanceId: ProviderInstanceId.make("muse"),
    driver: ProviderDriverKind.make("muse"),
    recentFailure: {
      kind: "billing_error",
      outOfCredit: true,
      occurredAt: "2026-11-03T19:00:00.000Z",
      message: "Budget exhausted.",
    },
  };
  function Probe() {
    const [current, setCurrent] = useState(provider);
    state.clear.mockImplementation(async () => {
      const { recentFailure: _failure, ...healthy } = provider;
      setCurrent(healthy);
    });
    return (
      <ThreadDetailsAccountNotice
        environmentId={environmentId}
        providerInstanceId={provider.instanceId}
        providers={[current]}
      />
    );
  }
  await act(async () => root.render(<Probe />));
  expect(container.textContent).toContain("Out of credit since");
  expect(container.textContent).toContain(": Budget exhausted.");
  const clear = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Clear",
  )!;
  await act(async () => clear.click());
  expect(container.textContent).not.toContain("Out of credit");
});

it("keeps the other saved windows and the reading time behind the capacity line", async () => {
  const checkedAt = "2026-11-03T19:41:00.000Z";
  const limits = {
    checkedAt,
    unavailable: { reason: "probeFailed" },
    windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 30 }, weekly(45)],
  } satisfies NonNullable<ServerProvider["usageLimits"]>;
  const provider = { ...baseProvider, checkedAt };
  await render({ ...provider, usageLimits: limits }, { threadId: null });
  // No account to name the line: it carries the window's own label.
  expect(row("Weekly")?.textContent).toBe("Weekly55% left");
  expect(container.textContent).not.toContain("Session");

  await act(async () => row("Weekly")!.click());
  expect(container.textContent).toContain("Session70% left");
  expect(container.textContent).toContain(`Reading ${formatAsOf(Date.parse(checkedAt), now)}`);
  expect(container.textContent.match(/Reading as of/g)).toHaveLength(1);
  expect(container.textContent).not.toContain("Unavailable");

  await render({ ...provider, usageLimits: { ...limits, windows: [] } }, { threadId: null });
  expect(container.textContent).toContain("Unavailable");
  expect(container.textContent).not.toContain("Reading as of");

  // With an account on the left, the value must say what could not be read.
  await render(
    { ...provider, usageLimits: { ...limits, windows: [] } },
    { session: { title: "Claude", changed: false, rows: [] } },
  );
  expect(row("Claude")?.textContent).toBe("ClaudeLimits unavailable");
  await render(
    { ...provider, usageLimits: limits },
    { session: { title: "Claude", changed: false, rows: [] } },
  );
  expect(row("Claude")?.textContent).toBe("Claude55% left");
});

it("surfaces a harness whose compaction limit differs and hides the account in privacy mode", async () => {
  const provider = {
    ...baseProvider,
    usageLimits: { checkedAt: "2026-11-03T20:00:00.000Z", windows: [weekly(44)] },
  };
  const session = { title: "Compaction differs", changed: true, rows: [] };
  await render(provider, { session });
  expect(row("Weekly")).not.toBeNull();
  expect(row("Harness")?.textContent).toBe("HarnessCompaction differs");

  state.privacy = true;
  await render(provider, { session: { title: "Max 1", changed: false, rows: [] } });
  expect(container.textContent).not.toContain("Max 1");
  expect(row("Weekly")?.textContent).toBe("Weekly56% left");
});
