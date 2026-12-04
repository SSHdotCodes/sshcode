// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { nextPlanTipDisplay, planTipCopy, planTipKey } from "@t3tools/client-runtime/plan-tip";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import { PlanTip } from "./PlanTip";

const { save, config } = vi.hoisted(() => ({
  save: vi.fn(),
  config: {
    threadAccountTipDismissal: undefined as true | undefined,
  },
}));
vi.mock("../../state/server", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    serverEnvironment: {
      updateSettings: "updateSettings",
      configValueAtom: () => Atom.make({ environment: { capabilities: config } }),
    },
  };
});
vi.mock("../../state/threads", () => ({ threadEnvironment: { updateMetadata: "updateMetadata" } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => save }));
vi.mock("../../hooks/useNowMinute", () => ({ useNowMinute: () => "2026-11-16T12:00" }));
vi.mock("../../lib/observeResize", () => ({ observeResize: () => () => {} }));

describe("web plan tip visibility", () => {
  const pair = { fromInstanceId: "claudeAgent", toInstanceId: "claudeAgent_work" };
  const now = Date.parse("2026-11-16T12:00:00.000Z");
  const key = planTipKey("environment:chat", pair);

  it("opens a new pair and keeps it open through usage snapshot updates", () => {
    const seen = new Set<string>();
    const active = nextPlanTipDisplay(key, null, false, seen, now);
    expect(active).toEqual({ key, expiresAt: now + 12_000 });
    seen.add(key);
    expect(nextPlanTipDisplay(key, active, false, seen, now + 1_000)).toBe(active);
  });

  it("closes for a picker, question, or approval and stays closed afterwards", () => {
    const seen = new Set([key]);
    expect(nextPlanTipDisplay(key, { key, expiresAt: now + 12_000 }, true, seen, now)).toBeNull();
    expect(nextPlanTipDisplay(key, null, false, seen, now)).toBeNull();
  });

  it("closes when the rule stops applying or the selection switches", () => {
    const seen = new Set([key]);
    expect(nextPlanTipDisplay(null, { key, expiresAt: now + 12_000 }, false, seen, now)).toBeNull();
    expect(nextPlanTipDisplay(key, null, false, seen, now)).toBeNull();
  });

  it("does not reopen after dismiss, switching, timeout, or remount in this chat", () => {
    expect(
      nextPlanTipDisplay(key, { key, expiresAt: now + 12_000 }, false, new Set([key]), now + 11_999)
        ?.key,
    ).toBe(key);
    expect(
      nextPlanTipDisplay(
        key,
        { key, expiresAt: now + 12_000 },
        false,
        new Set([key]),
        now + 12_000,
      ),
    ).toBeNull();
    expect(nextPlanTipDisplay(key, null, false, new Set([key]), now)).toBeNull();
    const otherChat = planTipKey("environment:other-chat", pair);
    expect(nextPlanTipDisplay(otherChat, null, false, new Set([key]), now)?.key).toBe(otherChat);
    const reverse = planTipKey("environment:chat", {
      fromInstanceId: pair.toInstanceId,
      toInstanceId: pair.fromInstanceId,
    });
    expect(nextPlanTipDisplay(reverse, null, false, new Set([key]), now)?.key).toBe(reverse);
  });

  it("does not consume a tip that was blocked before it could open", () => {
    const seen = new Set<string>();
    expect(nextPlanTipDisplay(key, null, true, seen, now)).toBeNull();
    expect(nextPlanTipDisplay(key, null, false, seen, now)?.key).toBe(key);
  });

  it.each(["new", "legacy"])("saves the dismissal on %s builds", async (build) => {
    const supportsMetadata = build !== "legacy";
    config.threadAccountTipDismissal = build === "new" ? true : undefined;
    save.mockClear();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const surface = document.body.appendChild(document.createElement("div"));
    const anchor = surface.appendChild(document.createElement("button"));
    const root = createRoot(surface.appendChild(document.createElement("div")));
    const model = "claude-fable-5-2";
    const makeAccount = (id: string, displayName: string, usedPercent: number): ServerProvider => ({
      instanceId: ProviderInstanceId.make(id),
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName,
      continuation: { groupKey: "claude:home:/synthetic/.claude" },
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated", label: "Claude Ultra Subscription" },
      checkedAt: new Date(now).toISOString(),
      models: [{ slug: model, name: "Fable 5.2", isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt: new Date(now).toISOString(),
        windows: [{ id: "seven_day", kind: "weekly", label: "Weekly", usedPercent }],
      },
    });
    const thread = {
      environmentId: EnvironmentId.make("tower"),
      projectId: ProjectId.make("project"),
      id: ThreadId.make("tower-chat"),
    };
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [pair.toInstanceId]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
      },
    };
    const render = (dismissed: boolean) =>
      act(() =>
        root.render(
          createElement(PlanTip, {
            chatKey: key,
            providers: [
              makeAccount(pair.fromInstanceId, "Max 1", 97),
              makeAccount(pair.toInstanceId, "Max 2", 20),
            ],
            selection: { instanceId: pair.fromInstanceId, model },
            anchor,
            surfaceRef: { current: surface },
            blocked: false,
            thread: {
              ...thread,
              source: dismissed && supportsMetadata ? { accountTipDismissed: true } : {},
            },
            settings:
              dismissed && !supportsMetadata
                ? { ...settings, accountTipDismissedThreads: [thread.id] }
                : settings,
            onSelect: () => {},
          }),
        ),
      );
    const dismiss = () => document.querySelector<HTMLButtonElement>('[aria-label="Dismiss tip"]');
    let accept!: (result: { _tag: "Success" }) => void;
    const pending = new Promise<{ _tag: "Success" }>((resolve) => {
      accept = resolve;
    });
    save.mockReturnValueOnce(pending);
    try {
      render(false);
      expect(document.body.textContent).toContain("Max 1 has 3% of its Weekly limit left.");
      act(() => dismiss()!.click());
      expect(dismiss()).toBeNull();
      expect(save).toHaveBeenCalledWith({
        environmentId: thread.environmentId,
        input: supportsMetadata
          ? { threadId: thread.id, accountTipDismissed: true }
          : { patch: { dismissAccountTipForThread: thread.id } },
      });
      render(true);
      await act(async () => accept({ _tag: "Success" }));
      expect(dismiss()).toBeNull();
    } finally {
      act(() => root.unmount());
      surface.remove();
      vi.unstubAllGlobals();
    }
  });

  it("uses the Runs in plan names and the requested copy in both directions", () => {
    const own: ServerProvider = {
      instanceId: ProviderInstanceId.make(pair.fromInstanceId),
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Claude",
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-11-16T12:00:00.000Z",
      models: [
        { slug: "claude-fable-5-2", name: "Fable 5.2", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
    };
    const added = {
      ...own,
      instanceId: ProviderInstanceId.make(pair.toInstanceId),
      displayName: "Max-2",
    };
    const tip = {
      ...pair,
      reason: "more-room" as const,
      windowLabel: "Weekly · Fable",
      fromRemainingPercent: 15,
      toRemainingPercent: 97,
    };
    expect(planTipCopy([own, added], "claude-fable-5-2", tip)).toEqual({
      from: "Max",
      to: "Max-2",
      message: "Max-2 has more room for this model: 97% left, 15% here.",
    });
    expect(
      planTipCopy([own, added], "claude-fable-5-2", {
        ...tip,
        fromInstanceId: pair.toInstanceId,
        toInstanceId: pair.fromInstanceId,
        reason: "limit-reached",
        fromRemainingPercent: 0,
      }).message,
    ).toBe("Max-2 is at its Weekly · Fable limit. Max has 97% left.");
    expect(
      planTipCopy(
        [
          { ...own, models: [] },
          { ...added, models: [] },
        ],
        "missing",
        tip,
      ).from,
    ).toBe("Claude");
  });
});
