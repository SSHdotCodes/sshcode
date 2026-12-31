// @vitest-environment jsdom
import { type UsageProviderKind } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { collectLimitAccounts, collectLimitPools } from "@t3tools/shared/usageLimits";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  presentations: new Map(),
  labels: new Map<string, string>(),
  hideNames: false,
  settings: {} as Record<string, unknown>,
  saved: [] as unknown[],
}));
vi.mock("@effect/atom-react", async (original) => ({
  ...(await original<typeof import("@effect/atom-react")>()),
  useAtomValue: (atom: unknown) =>
    atom === displayLabelsAtom ? state.labels : state.presentations,
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children?: ReactNode }) => <a href="/">{children}</a>,
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationsAtom: null },
}));
vi.mock("../../state/server", () => ({ serverEnvironment: {} }));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => true,
  readEnvironmentScope: () => true,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../hooks/useSettings", () => ({
  usePrimarySettings: (select: (settings: object) => unknown) =>
    select({ timestampFormat: "24-hour", ...state.settings }),
  useUpdatePrimarySettings: () => (patch: unknown) => void state.saved.push(patch),
  useClientSettings: (select: (settings: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
    select({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: state.hideNames }),
  useClientSettingsHydrated: () => true,
}));
vi.mock("../chat/ProviderInstanceIcon", () => ({ ProviderInstanceIcon: () => null }));
vi.mock("./PlanActivity", () => ({ PlanActivity: () => null }));

import { displayLabelsAtom } from "../../state/environmentLabels";
import { UsageLimitsSection } from "./UsageLimitsPooled";
import { clearUsageLimitsFocus, focusUsageLimitsPlan } from "./usageLimitsFocus";

const NOW = Date.parse("2026-12-25T18:00:00Z");
const plan = (instanceId: string, driver: string, displayName: string, more: object = {}) => ({
  instanceId,
  driver,
  displayName,
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated", email: `${instanceId}@example.com` },
  checkedAt: "2026-12-25T18:00:00Z",
  models: [],
  usageLimits: {
    checkedAt: "2026-12-25T18:00:00Z",
    windows: [
      {
        id: "weekly",
        kind: "weekly",
        label: "Weekly",
        usedPercent: 40,
        resetsAt: "2026-12-28T18:00:00Z",
      },
    ],
  },
  ...more,
});
const computer = (label: string, providers: readonly object[] | null, more: object = {}) => ({
  entry: { target: { label } },
  connection: { phase: "connected" },
  serverConfig: providers && { providers, settings: { providerInstances: {} } },
  ...more,
});

let root: Root;
const scrolledTo: string[] = [];
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolledTo.push(this.querySelector("h2")!.textContent!);
  };
  scrolledTo.length = 0;
  state.labels.clear();
  state.hideNames = false;
  state.settings = {};
  state.saved = [];
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(async () => {
  await act(async () => root.unmount());
  clearUsageLimitsFocus();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
const show = (presentations: Record<string, object>, hidden: readonly UsageProviderKind[] = []) => {
  state.presentations = new Map(Object.entries(presentations));
  return act(async () =>
    root.render(
      <UsageLimitsSection
        selectedEnvironmentIds={null}
        hiddenProviders={new Set(hidden)}
        now={NOW}
      />,
    ),
  );
};
const text = () => document.body.textContent!;

it("opens on the plan of the ring that was clicked, also while another account is signed out", async () => {
  const presentations = {
    desk: computer("Desk", [
      plan("claudeAgent", "claudeAgent", "Personal", { auth: { status: "unauthenticated" } }),
      plan("claude_work", "claudeAgent", "Work"),
    ]),
  };
  // As the sidebar makes its rings: a plan without a reading has none.
  const [ring] = collectLimitPools(
    collectLimitAccounts(
      new Map(Object.entries(presentations)) as unknown as Parameters<
        typeof collectLimitAccounts
      >[0],
      { now: NOW },
    ),
    NOW,
  );
  expect(ring!.accounts.map((account) => account.displayName)).toEqual(["Work"]);
  focusUsageLimitsPlan(ring!.key);
  await show(presentations);
  expect(scrolledTo).toEqual(["Work"]);
});

it("keeps custom plan names out of headings, segments and buttons until names are shown again", async () => {
  const presentations = {
    one: computer("Desk", [
      plan("codex", "codex", "Codex"),
      plan("second", "codex", "Marble office"),
    ]),
  };
  const visible = () =>
    [
      text(),
      ...Array.from(document.querySelectorAll("[aria-label]"), (e) => e.getAttribute("aria-label")),
    ].join(" ");
  await show(presentations);
  expect(visible()).toContain("Marble office");
  state.hideNames = true;
  await show(presentations);
  expect(visible()).not.toContain("Marble office");
  expect(visible()).toMatch(/Account \w+/);
  expect(visible()).toContain("Codex");
  state.hideNames = false;
  await show(presentations);
  expect(visible()).toContain("Marble office");
});

it("masks a custom hub name in a failed reading", async () => {
  const presentations = {
    desk: computer("Desk", [], {
      serverConfig: {
        providers: [],
        usageLimitSources: [
          { id: "source", label: "Marble hub", error: "Could not sign in.", accounts: [] },
        ],
      },
    }),
  };
  await show(presentations);
  expect(text()).toContain("Marble hub: Could not sign in.");
  state.hideNames = true;
  await show(presentations);
  expect(text()).not.toContain("Marble hub");
  expect(text()).toMatch(/Account \w+: Could not sign in\./);
});

it("names no computer in its notices while names are hidden", async () => {
  const failing = {
    providers: [],
    settings: { providerInstances: {} },
    usageLimitSources: [
      { id: "hub", label: "Proxy hub", error: "Could not sign in.", accounts: [] },
    ],
  };
  const presentations = {
    mac: computer("Bobs MacBook", [], { serverConfig: failing }),
    tower: computer("Tower", []),
  };
  await show(presentations);
  expect(text()).toContain("Proxy hub on Bobs MacBook: Could not sign in.");

  state.labels.set("mac", "Garden");
  await show(presentations);
  expect(text()).toContain("Proxy hub on Garden: Could not sign in.");

  state.hideNames = true;
  await show(presentations);
  expect(text()).toMatch(/Proxy hub on Computer \w+: Could not sign in\./);
  expect(text()).not.toContain("Bobs MacBook");
  expect(text()).not.toContain("Garden");
});

it("leaves out only the hidden agent of those that were added from the registry", async () => {
  const mac = computer("Mac", [
    plan("vibe", "acpRegistry", "Mistral Vibe"),
    plan("qwen", "acpRegistry", "Qwen Code"),
    plan("codex", "codex", "Codex"),
  ]);
  const presentations = {
    mac: {
      ...mac,
      serverConfig: {
        ...mac.serverConfig,
        settings: {
          providerInstances: {
            vibe: { driver: "acpRegistry", config: { agentId: "mistral-vibe" } },
            qwen: { driver: "acpRegistry", config: { agentId: "qwen-code" } },
          },
        },
      },
    },
  };
  const headings = () => [...document.querySelectorAll("h2")].map((title) => title.textContent);
  await show(presentations, ["devin"]);
  expect(headings()).toHaveLength(3);
  await show(presentations, ["qwen-code"]);
  expect(headings()).toContain("Codex");
  expect(headings()).toContain("Mistral Vibe");
  expect(headings()).not.toContain("Qwen Code");
});

it("does not say that agents report no limits before their computer was heard", async () => {
  const away = { connection: { phase: "available" } };
  await show({ tower: computer("Tower", null, away) });
  expect(text()).toContain("This computer is not connected");
  expect(text()).not.toContain("None of the agents");
  expect(text()).not.toContain("Sign in to an agent");

  await show({ desk: computer("Desk", []), tower: computer("Tower", null, away) });
  expect(text()).toContain("None of the agents on the connected computers report a plan limit.");

  await show({ tower: computer("Tower", null) });
  expect(text()).toContain("Loading limits");
  expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();

  await show({ desk: computer("Desk", []) });
  expect(text()).toContain("None of the agents on these computers report a plan limit.");
  expect(text()).toContain("Sign in to an agent");
});

it("does not send someone to sign in when a disconnected computer has a cached catalog", async () => {
  const laptop = computer("Laptop", []);
  await show({ laptop });
  expect(text()).toContain("Sign in to an agent");

  // The page opens with the catalog of the last visit while the connection is being made.
  await show({ laptop: { ...laptop, connection: { phase: "connecting" } } });
  expect(text()).toContain("Loading limits");
  expect(text()).not.toContain("not connected");

  const away = { ...laptop, connection: { phase: "available" } };
  await show({ laptop: away });
  expect(text()).toContain("This computer is not connected");
  expect(text()).not.toContain("Sign in to an agent");

  await show({ laptop: away, desktop: computer("Desktop", []) });
  expect(text()).toContain("None of the agents on the connected computers report a plan limit.");
  await show({ laptop });
  expect(text()).toContain("Sign in to an agent");
});

it("shows weekly use alongside an actual earlier reading, including zero, once per account", async () => {
  const weekly = plan("codex", "codex", "Atlas");
  const window = weekly.usageLimits.windows[0]!;
  const withReading = (lastWeekUsedPercent: number | undefined, refreshing = false) =>
    computer("Desk", [
      {
        ...weekly,
        usageLimits: {
          ...weekly.usageLimits,
          refreshing,
          windows: [
            { ...window, lastWeekUsedPercent },
            { ...window, id: "other-week", lastWeekUsedPercent: undefined },
          ],
        },
      },
    ]);
  await show({ desk: withReading(26) });
  expect(text().match(/Last week by now: 74% left/g)).toHaveLength(1);
  await show({ desk: withReading(undefined) });
  expect(text()).not.toContain("Last week by now");
  await show({ desk: withReading(26, true) });
  expect(text()).not.toContain("Last week by now");

  await show({
    desk: computer("Desk", [
      {
        ...weekly,
        usageLimits: {
          ...weekly.usageLimits,
          windows: [
            {
              ...window,
              lastWeekUsedPercent: 26,
              restartedAt: "2026-12-25T10:00:00Z",
            },
          ],
        },
      },
    ]),
  });
  expect(text()).not.toContain("Last week by now");
});

it("lists upcoming resets in time order across plans once, follows filters and jumps to the right plan", async () => {
  const session = {
    id: "primary",
    kind: "session",
    label: "5 hours",
    usedPercent: 49,
    limited: true,
    resetsAt: "2026-12-25T19:00:00Z",
  };
  const weekly = {
    id: "secondary",
    kind: "weekly",
    label: "Weekly",
    usedPercent: 99.6,
    resetsAt: "2026-12-26T19:00:00Z",
  };
  const main = plan("codex", "codex", "Studio", {
    usageLimits: {
      checkedAt: "2026-12-25T18:00:00Z",
      windows: [
        weekly,
        session,
        { ...session, id: "old", label: "Past", resetsAt: "2026-12-25T18:00:00Z" },
      ],
    },
  });
  const second = plan("claudeAgent", "claudeAgent", "Library", {
    usageLimits: {
      checkedAt: "2026-12-25T17:40:00Z",
      refreshing: true,
      windows: [
        { ...weekly, usedPercent: 30, resetsAt: "2026-12-25T22:15:00Z" },
        { ...session, label: "Unknown", resetsAt: undefined },
      ],
    },
  });
  const presentations = {
    desk: computer("Desk", [main, second]),
    study: computer("Study", [main]),
  };
  await show(presentations);
  const toggle = () =>
    document.querySelector<HTMLButtonElement>('button[aria-label="Upcoming resets"]');
  expect(toggle()).toBeTruthy();
  const rows = () => [
    ...document.querySelectorAll<HTMLButtonElement>('ol[aria-label="Upcoming resets"] button'),
  ];
  expect(rows()).toHaveLength(0);
  await act(async () => toggle()!.click());
  const listed = rows();
  expect(listed).toHaveLength(3);
  expect(listed.map((row) => row.querySelector("time")?.dateTime)).toEqual([
    session.resetsAt,
    "2026-12-25T22:15:00Z",
    weekly.resetsAt,
  ]);
  expect(listed[0]!.textContent).toMatch(/Studio.*5 hours.*0% left/);
  expect(listed[1]!.textContent).toMatch(/Library.*Weekly.*70% left/);
  expect(listed[1]!.textContent).toContain("as of");
  expect(listed[2]!.textContent).toContain("<1% left");
  expect(listed.some((row) => row.textContent!.includes("@example.com"))).toBe(false);
  await act(async () => listed[1]!.click());
  expect(scrolledTo).toEqual(["Claude"]);
  expect(document.activeElement?.querySelector("h2")?.textContent).toBe("Claude");
  await show(presentations, ["claude"]);
  expect(rows().map((row) => row.querySelector("time")?.dateTime)).toEqual([
    session.resetsAt,
    weekly.resetsAt,
  ]);
  await act(async () => toggle()!.click());
  expect(rows()).toHaveLength(0);
  await show({ desk: computer("Desk", []) });
  expect(toggle()).toBeNull();
});

it("keeps two plan jumps distinct even if the instance names differ only by punctuation", async () => {
  await show({
    desk: computer("Desk", [
      plan("codex", "codex", "Default"),
      plan("code_one", "codex", "First"),
      plan("code-one", "codex", "Second"),
    ]),
  });
  await act(async () =>
    document.querySelector<HTMLButtonElement>('button[aria-label="Upcoming resets"]')!.click(),
  );
  const second = [
    ...document.querySelectorAll<HTMLButtonElement>('ol[aria-label="Upcoming resets"] button'),
  ].find((button) => button.textContent?.includes("Second"));
  await act(async () => second!.click());
  expect(scrolledTo).toEqual(["Second"]);
});

it("says when Codex resets early, and lets the user take that back", async () => {
  const weekly = {
    id: "weekly",
    kind: "weekly",
    label: "Weekly",
    usedPercent: 40,
    resetsAt: "2026-12-30T18:00:00Z",
  };
  const desk = (announcedResetAt?: string) => ({
    desk: computer("desk", [
      plan("codex", "codex", "Codex", {
        usageLimits: {
          checkedAt: "2026-12-25T18:00:00Z",
          windows: [announcedResetAt ? { ...weekly, announcedResetAt } : weekly],
        },
      }),
    ]),
  });
  await show(desk());
  expect(text()).toContain("Early Codex reset?");

  const url = "https://x.com/example/status/1234567890123456789";
  state.settings = { announcedResets: { codex: { by: "2026-12-25T21:00:00Z", url } } };
  await show(desk("2026-12-25T21:00:00Z"));
  expect(text()).toMatch(/Early Codex reset by .+\./);
  expect(document.querySelector(`a[href="${url}"]`)?.textContent).toBe("See the post");
  await act(async () =>
    [...document.querySelectorAll("button")]
      .find((button) => button.textContent === "Not coming")!
      .click(),
  );
  const [patch] = state.saved as [{ announcedResets: { codex: Record<string, string> } }];
  expect(patch.announcedResets.codex.by).toBe(patch.announcedResets.codex.saidAt);
  expect(patch.announcedResets.codex.url).toBe(url);

  await show({ desk: computer("desk", [plan("claudeAgent", "claudeAgent", "Claude")]) });
  expect(text()).not.toContain("Codex reset");
});

it("shows when the last reset check failed and clears the note when it succeeds or stops", async () => {
  const codex = plan("codex", "codex", "Codex");
  const failed = {
    desk: computer("Desk", [
      {
        ...codex,
        usageLimits: { ...codex.usageLimits, announcedResetCheckFailedAt: "2026-12-25T17:35:00Z" },
      },
    ]),
  };
  state.settings = { watchAnnouncedResets: true };
  await show(failed);
  expect(text()).toMatch(/Last check failed at \d+:35/);
  await show({ desk: computer("Desk", [codex]) });
  expect(text()).not.toContain("Last check failed");
  state.settings = { watchAnnouncedResets: false };
  await show(failed);
  expect(text()).not.toContain("Last check failed");
});
