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
  usePrimarySettings: () => "24h",
  useClientSettings: (select: (settings: typeof DEFAULT_CLIENT_SETTINGS) => unknown) =>
    select({ ...DEFAULT_CLIENT_SETTINGS, screenRecordingPrivacy: state.hideNames }),
  useClientSettingsHydrated: () => true,
}));
vi.mock("../chat/ProviderInstanceIcon", () => ({ ProviderInstanceIcon: () => null }));
vi.mock("./PlanActivity", () => ({ PlanActivity: () => null }));

import { displayLabelsAtom } from "../../state/environmentLabels";
import { UsageLimitsSection } from "./UsageLimits";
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
    mac: computer("Mac", [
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

  await show({ mac: computer("Mac", []), tower: computer("Tower", null, away) });
  expect(text()).toContain("None of the agents on the connected computers report a plan limit.");

  await show({ tower: computer("Tower", null) });
  expect(text()).toContain("Loading limits");
  expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();

  await show({ mac: computer("Mac", []) });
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
