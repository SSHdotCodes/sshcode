// @vitest-environment jsdom
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import { betterPlanTip } from "@t3tools/shared/planTip";
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";
import { nextPlanTipDisplay, planTipKey } from "@t3tools/client-runtime/plan-tip";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";

import { makeRawThreadShell, makeThreadShellFixture } from "../../test-fixtures";
import { resolveProvidersEnabledForProject } from "../../lib/modelOptions";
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
const alert = vi.hoisted(() => vi.fn());
vi.mock("react-native", async () => {
  const { createElement } = await import("react");
  return {
    Alert: { alert },
    View: "div",
    Pressable: (props: { children: ReactNode; accessibilityLabel?: string; onPress: () => void }) =>
      createElement(
        "button",
        { "aria-label": props.accessibilityLabel, onClick: props.onPress },
        props.children,
      ),
  };
});
vi.mock("../../components/AppText", () => ({ AppText: "span" }));
vi.mock("../../components/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../lib/useCoarseNow", () => ({
  useCoarseNow: () => Date.parse("2026-11-16T12:00:00Z"),
}));
vi.mock("../../state/threads", () => ({ threadEnvironment: { updateMetadata: "updateMetadata" } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => save }));

describe("phone plan tip visibility", () => {
  const pair = { fromInstanceId: "claudeAgent_work", toInstanceId: "claudeAgent" };
  const now = Date.parse("2026-11-16T12:00:00.000Z");
  const key = planTipKey("phone-environment:chat", pair);

  it.each(["new", "legacy"])("saves the dismissal on %s builds", async (build) => {
    const supportsMetadata = build !== "legacy";
    config.threadAccountTipDismissal = build === "new" ? true : undefined;
    save.mockClear();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const model = "claude-opus-5-5";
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
      models: [{ slug: model, name: "Opus 5.5", isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt: new Date(now).toISOString(),
        windows: [{ id: "seven_day", kind: "weekly", label: "Weekly", usedPercent }],
      },
    });
    const source = makeRawThreadShell({
      id: ThreadId.make("moved-chat"),
      movedFrom: {
        environmentId: EnvironmentId.make("mac"),
        threadId: ThreadId.make("original"),
        label: "Mac",
      },
    });
    const thread = makeThreadShellFixture({ id: source.id, source });
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [pair.fromInstanceId]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
      },
    };
    const render = (dismissed: boolean) =>
      act(() =>
        root.render(
          createElement(PlanTip, {
            chatKey: key,
            providers: [
              makeAccount(pair.fromInstanceId, "Max 2", 97),
              makeAccount(pair.toInstanceId, "Max 1", 20),
            ],
            selection: { instanceId: pair.fromInstanceId, model },
            blocked: false,
            thread:
              dismissed && supportsMetadata
                ? { ...thread, source: { accountTipDismissed: true } }
                : thread,
            settings:
              dismissed && !supportsMetadata
                ? { ...settings, accountTipDismissedThreads: [thread.id] }
                : settings,
            onSelect: () => {},
          }),
        ),
      );
    const dismiss = () => container.querySelector<HTMLButtonElement>('[aria-label="Dismiss tip"]');
    const denied = AsyncResult.failure(Cause.fail(new Error("Permission denied")));
    const accepted = AsyncResult.success({ sequence: 2 });
    const pending = Promise.withResolvers<typeof accepted>();
    const rejected = Promise.withResolvers<typeof denied>();
    save.mockReturnValueOnce(rejected.promise).mockReturnValueOnce(pending.promise);
    try {
      expect(thread.latestRun).toBeNull();
      render(false);
      expect(container.textContent).toContain("Max 2 has 3% of its Weekly limit left.");
      act(() => dismiss()!.click());
      expect(dismiss()).toBeNull();
      expect(save).toHaveBeenCalledWith({
        environmentId: thread.environmentId,
        input: supportsMetadata
          ? { threadId: thread.id, accountTipDismissed: true }
          : { patch: { dismissAccountTipForThread: thread.id } },
      });
      await act(async () => rejected.resolve(denied));
      expect(alert).toHaveBeenCalledWith("Couldn't dismiss the tip");
      expect(dismiss()).not.toBeNull();
      act(() => dismiss()!.click());
      expect(dismiss()).toBeNull();
      render(true);
      await act(async () => pending.resolve(accepted));
      expect(dismiss()).toBeNull();
    } finally {
      act(() => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    }
  });

  it("waits until the model sheet or composer takeover closes before first showing", () => {
    const seen = new Set<string>();
    expect(nextPlanTipDisplay(key, null, true, seen, now)).toBeNull();
    expect(nextPlanTipDisplay(key, null, false, seen, now)).toEqual({
      key,
      expiresAt: now + 12_000,
    });
  });

  it("keeps one pair visible as its percentages change", () => {
    expect(
      nextPlanTipDisplay(key, { key, expiresAt: now + 12_000 }, false, new Set([key]), now)?.key,
    ).toBe(key);
  });

  it("closes on a takeover or when the selection no longer qualifies", () => {
    expect(
      nextPlanTipDisplay(key, { key, expiresAt: now + 12_000 }, true, new Set([key]), now),
    ).toBeNull();
    expect(
      nextPlanTipDisplay(null, { key, expiresAt: now + 12_000 }, false, new Set([key]), now),
    ).toBeNull();
  });

  it("remembers dismiss, switching and the 12 second expiry across composer remounts", () => {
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
    const seen = new Set([key]);
    expect(nextPlanTipDisplay(key, null, false, seen, now)).toBeNull();
    const otherChat = planTipKey("phone-environment:other-chat", pair);
    expect(nextPlanTipDisplay(otherChat, null, false, seen, now)?.key).toBe(otherChat);
    const otherEnvironment = planTipKey("other-environment:chat", pair);
    expect(nextPlanTipDisplay(otherEnvironment, null, false, seen, now)?.key).toBe(
      otherEnvironment,
    );
  });

  it("excludes accounts disabled for the selected project when building plan tip providers", () => {
    const projectId = ProjectId.make("project-a");
    const makeAccount = (instanceId: string, usedPercent: number): ServerProvider => ({
      instanceId: ProviderInstanceId.make(instanceId),
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: instanceId,
      continuation: { groupKey: "claude:home:/synthetic/.claude" },
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-11-16T12:00:00.000Z",
      models: [{ slug: "claude-opus-5-5", name: "Opus 5.5", isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt: "2026-11-16T12:00:00.000Z",
        windows: [{ id: "seven_day", kind: "weekly", label: "Weekly", usedPercent }],
      },
    });
    const config = {
      providers: [makeAccount("claudeAgent", 90), makeAccount("claudeAgent_max2", 5)],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: {
          ...DEFAULT_SERVER_SETTINGS.providerInstances,
          [ProviderInstanceId.make("claudeAgent_max2")]: {
            id: ProviderInstanceId.make("claudeAgent_max2"),
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
          },
        },
        projectSettingsOverrides: {
          [projectId]: {
            providerInstances: {
              [ProviderInstanceId.make("claudeAgent_max2")]: { enabled: false },
            },
          },
        },
      },
    };
    const filtered = resolveProvidersEnabledForProject(config, projectId);
    expect(
      betterPlanTip(filtered, { instanceId: "claudeAgent", model: "claude-opus-5-5" }, { now }),
    ).toBeNull();
    // Another project without the override still gets the tip.
    expect(
      betterPlanTip(
        resolveProvidersEnabledForProject(config, ProjectId.make("project-b")),
        { instanceId: "claudeAgent", model: "claude-opus-5-5" },
        { now },
      )?.toInstanceId,
    ).toBe("claudeAgent_max2");
  });
});
