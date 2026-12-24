import { describe, expect, it } from "vite-plus/test";

import {
  autoSettleMenuItem,
  buildThreadChatMenuItems,
  parseAutoSettleMenuId,
  type ThreadChatMenuState,
} from "./threadChatMenu";

const ALL_SUPPORTED = {
  pinning: true,
  settlement: true,
  snooze: true,
  autoSettleOptOut: true,
  titleRegeneration: true,
};

function state(overrides: Partial<ThreadChatMenuState> = {}): ThreadChatMenuState {
  return {
    isPinned: false,
    isSettled: false,
    isSnoozed: false,
    autoSettleEnabled: true,
    isRegeneratingTitle: false,
    privacy: false,
    supports: ALL_SUPPORTED,
    snoozePresets: [
      {
        id: "hour",
        label: "In 1 hour",
        whenLabel: "7:15 PM",
        snoozedUntil: "2026-12-19T19:15:00.000Z",
      },
    ],
    ...overrides,
  };
}

describe("buildThreadChatMenuItems", () => {
  it("lists the Mac chat menu's actions in its order", () => {
    expect(buildThreadChatMenuItems(state()).map((item) => item.label)).toEqual([
      "Pin",
      "Settle",
      "Snooze",
      "Rename",
      "Regenerate title",
      "Auto-settle",
    ]);
  });

  it("offers the way back from each state", () => {
    const labels = buildThreadChatMenuItems(
      state({ isPinned: true, isSettled: true, isSnoozed: true }),
    ).map((item) => item.label);
    expect(labels.slice(0, 3)).toEqual(["Unpin", "Un-settle", "Wake chat"]);
  });

  it("offers Mute after Snooze where the chat can be muted, and Unmute once it is", () => {
    const labels = (isMuted: boolean) =>
      buildThreadChatMenuItems(
        state({ isMuted, supports: { ...ALL_SUPPORTED, muting: true } }),
      ).map((item) => item.label);
    expect(labels(false).slice(2, 4)).toEqual(["Snooze", "Mute"]);
    expect(labels(true).slice(2, 4)).toEqual(["Snooze", "Unmute"]);
  });

  it("puts the snooze choices and Custom… under Snooze", () => {
    const snooze = buildThreadChatMenuItems(state()).find((item) => item.id === "snooze");
    expect(snooze?.items).toEqual([
      { id: "snooze:hour", label: "In 1 hour", subtitle: "7:15 PM" },
      { id: "snooze:custom", label: "Custom…" },
    ]);
  });

  it("leaves out what the chat's server does not support", () => {
    const items = buildThreadChatMenuItems(
      state({
        supports: {
          pinning: false,
          settlement: false,
          snooze: false,
          autoSettleOptOut: false,
          titleRegeneration: false,
        },
      }),
    );
    expect(items.map((item) => item.id)).toEqual(["rename"]);
  });

  it("leaves Rename out in privacy mode, which hides the title", () => {
    const ids = buildThreadChatMenuItems(state({ privacy: true })).map((item) => item.id);
    expect(ids).not.toContain("rename");
  });

  it("greys out Regenerate title while a new title is on its way", () => {
    const item = buildThreadChatMenuItems(state({ isRegeneratingTitle: true })).find(
      (entry) => entry.id === "regenerate-title",
    );
    expect(item).toMatchObject({ label: "Regenerating…", disabled: true });
  });
});

describe("Auto-settle", () => {
  it("checks the chat's current choice", () => {
    expect(autoSettleMenuItem(true).items?.map((item) => item.checked)).toEqual([true, false]);
    expect(autoSettleMenuItem(false).items?.map((item) => item.checked)).toEqual([false, true]);
  });

  it("reads the picked choice back from its id", () => {
    expect(parseAutoSettleMenuId("auto-settle:enabled")).toBe(true);
    expect(parseAutoSettleMenuId("auto-settle:disabled")).toBe(false);
    expect(parseAutoSettleMenuId("auto-settle")).toBeNull();
    expect(parseAutoSettleMenuId("settle")).toBeNull();
  });
});
