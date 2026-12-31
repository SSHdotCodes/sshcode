import { describe, expect, it } from "vite-plus/test";

import {
  buildDraftActionMenuItems,
  buildThreadActionMenuItems,
  type ThreadActionMenuState,
  monitorsToStop,
} from "./threadActionMenu.logic";

const baseState: ThreadActionMenuState = {
  canOperate: true,
  operateRefusal: "This connection cannot change chats.",
  branch: null,
  projectFilter: null,
  hasProject: true,
  isPinned: false,
  isSettled: false,
  isOnSettledShelf: false,
  autoSettleEnabled: true,
  isSnoozed: false,
  isMuted: false,
  isRegeneratingTitle: false,
  isRunning: false,
  supports: {
    settlement: true,
    autoSettleOptOut: true,
    snooze: true,
    muting: true,
    pinning: true,
    titleRegeneration: true,
  },
  snoozePresets: [
    { id: "hour", label: "In 1 hour", whenLabel: "3:00 PM", snoozedUntil: "2026-08-07T15:00:00Z" },
  ],
};

function ids(state: ThreadActionMenuState): string[] {
  return buildThreadActionMenuItems(state).map((item) => item.id);
}

function allIds(state: ThreadActionMenuState): string[] {
  const flatten = (items: ReturnType<typeof buildThreadActionMenuItems>): string[] =>
    items.flatMap((item) => [item.id, ...(item.children ? flatten(item.children) : [])]);
  return flatten(buildThreadActionMenuItems(state));
}

describe("buildThreadActionMenuItems", () => {
  it("only offers both chat exports on an owner's connection", () => {
    const owner = { ...baseState, canExport: true };
    expect(allIds(owner)).toEqual(expect.arrayContaining(["export-markdown", "export-json"]));
    expect(ids(baseState)).not.toContain("export");
    expect(ids({ ...owner, canOperate: false })).not.toContain("export");
  });

  it("explains why a settled chat cannot be marked unread", () => {
    const mark = (isSettled: boolean) =>
      buildThreadActionMenuItems({ ...baseState, isSettled, isOnSettledShelf: isSettled }).find(
        (item) => item.id === "mark-unread",
      );
    expect(mark(true)).toMatchObject({
      disabled: true,
      sublabel: expect.stringMatching(/un-settle/i),
    });
    expect(mark(false)?.disabled).toBeFalsy();
  });

  it("offers to message the subagents only while there are some to message", () => {
    expect(ids(baseState)).not.toContain("message-subagents");
    expect(ids({ ...baseState, canMessageSubagents: true })).toContain("message-subagents");
  });

  it.each([false, true])(
    "disables both lifecycle directions without permission (reversed: %s)",
    (reversed) => {
      const items = buildThreadActionMenuItems({
        ...baseState,
        canOperate: false,
        isPinned: reversed,
        isSettled: reversed,
        isOnSettledShelf: reversed,
        isSnoozed: reversed,
        isMuted: reversed,
      });
      const expected = reversed
        ? [
            "unpin",
            "unsettle",
            "unsnooze",
            "unmute-notifications",
            "rename",
            "regenerate-title",
            "mark-unread",
            "auto-settle",
            "archive",
            "delete",
          ]
        : [
            "pin",
            "settle",
            "snooze",
            "mute-notifications",
            "rename",
            "regenerate-title",
            "auto-settle",
            "archive",
            "delete",
          ];
      expect(items.filter((item) => item.disabled).map((item) => item.id)).toEqual(expected);
      expect(
        items.find((item) => item.id === "snooze")?.children?.every((child) => child.disabled) ??
          true,
      ).toBe(true);
    },
  );

  it("preserves local actions and restores mutations after a grant", () => {
    const denied = buildThreadActionMenuItems({ ...baseState, canOperate: false, branch: "main" });
    expect(denied.filter((item) => !item.disabled).map((item) => item.id)).toEqual([
      "new-thread-on-branch",
      "mark-unread",
      "copy",
      "project-settings",
    ]);
    const allowed = buildThreadActionMenuItems({ ...baseState, canOperate: true });
    expect(allowed.every((item) => !item.disabled)).toBe(true);
  });

  it("hides lifecycle items when the environment lacks the capabilities", () => {
    expect(
      ids({
        ...baseState,
        supports: {
          settlement: false,
          autoSettleOptOut: false,
          snooze: false,
          muting: false,
          pinning: false,
          titleRegeneration: false,
        },
      }),
    ).toEqual(["rename", "mark-unread", "copy", "project-settings", "archive", "delete"]);
  });

  it("offers no project settings for a chat without a project", () => {
    expect(ids({ ...baseState, hasProject: false })).not.toContain("project-settings");
  });

  it("groups project settings with utility actions before archive", () => {
    const items = buildThreadActionMenuItems(baseState);
    const copyIndex = items.findIndex((item) => item.id === "copy");
    expect(items[copyIndex + 1]).toMatchObject({
      id: "project-settings",
      label: "Project settings",
      icon: "settings",
    });
    expect(items[copyIndex + 2]?.id).toBe("archive");
  });

  it("offers project filtering only for surfaces with a scoped thread list", () => {
    expect(ids(baseState)).not.toContain("filter-by-project");
    expect(
      buildThreadActionMenuItems({
        ...baseState,
        projectFilter: { label: "Beta Project", isActive: false },
      }).find((item) => item.id === "filter-by-project"),
    ).toMatchObject({ label: "Filter by Beta Project", icon: "folder-tree" });
  });

  it("offers the way back to all projects once the list is scoped", () => {
    const items = buildThreadActionMenuItems({
      ...baseState,
      projectFilter: { label: "Beta Project", isActive: true },
    });
    const filterIndex = items.findIndex((candidate) => candidate.id === "filter-by-project");
    expect(items[filterIndex]).toMatchObject({ label: "Show all projects", icon: "folder-tree" });
    expect(items[filterIndex - 1]?.id).toBe("mark-unread");
    expect(items[filterIndex + 1]?.id).toBe("auto-settle");
  });

  it("includes branch items only for threads with a branch", () => {
    const withBranch = allIds({ ...baseState, branch: "feat/menu" });
    expect(withBranch).toContain("new-thread-on-branch");
    expect(withBranch).toContain("copy-branch");
    expect(allIds(baseState)).not.toContain("new-thread-on-branch");
    expect(allIds(baseState)).not.toContain("copy-branch");
  });

  it("flips lifecycle labels with thread state", () => {
    expect(ids({ ...baseState, isPinned: true, isSettled: true, isSnoozed: true })).toEqual(
      expect.arrayContaining(["unpin", "unsettle", "unsnooze"]),
    );
    expect(ids(baseState)).toEqual(expect.arrayContaining(["pin", "settle", "snooze"]));
  });

  it("offers muting right after snooze, and unmuting on a muted chat", () => {
    const entry = (state: ThreadActionMenuState) => {
      const items = buildThreadActionMenuItems(state);
      return items[items.findIndex((item) => item.id === "snooze") + 1];
    };
    expect(entry(baseState)).toEqual({
      id: "mute-notifications",
      label: "Mute notifications",
      icon: "bell-off",
    });
    expect(entry({ ...baseState, isMuted: true })).toEqual({
      id: "unmute-notifications",
      label: "Unmute notifications",
      icon: "bell",
    });
    expect(
      ids({ ...baseState, isMuted: true, supports: { ...baseState.supports, muting: false } }),
    ).not.toContain("unmute-notifications");
  });

  it("offers auto-settle as a submenu with the current option checked", () => {
    const find = (state: ThreadActionMenuState) =>
      buildThreadActionMenuItems(state).find((item) => item.id === "auto-settle");
    const on = find(baseState);
    expect(on?.label).toBe("Auto-settle");
    expect(on?.children?.map((child) => [child.id, child.checked])).toEqual([
      ["auto-settle:enabled", true],
      ["auto-settle:disabled", false],
    ]);
    const off = find({ ...baseState, autoSettleEnabled: false });
    expect(off?.children?.map((child) => child.checked)).toEqual([false, true]);
    // Sits with the per-thread settings after Mark unread, not the lifecycle verbs.
    const items = buildThreadActionMenuItems(baseState);
    expect(items[items.findIndex((item) => item.id === "mark-unread") + 1]?.id).toBe("auto-settle");
    expect(
      ids({ ...baseState, supports: { ...baseState.supports, autoSettleOptOut: false } }),
    ).not.toContain("auto-settle");
  });

  it("offers snooze with its presets on any chat, busy or waiting", () => {
    const snooze = buildThreadActionMenuItems({ ...baseState, isRunning: true }).find(
      (item) => item.id === "snooze",
    );
    expect(snooze).not.toHaveProperty("disabled");
    expect(snooze?.children?.map((child) => child.id)).toEqual(["snooze:hour", "snooze:custom"]);
  });

  it("disables title regeneration while one is in flight", () => {
    const item = buildThreadActionMenuItems({ ...baseState, isRegeneratingTitle: true }).find(
      (candidate) => candidate.id === "regenerate-title",
    );
    expect(item).toMatchObject({ label: "Regenerating…", disabled: true });
  });

  it("marks delete as destructive and keeps it last", () => {
    const items = buildThreadActionMenuItems({ ...baseState, branch: "main" });
    expect(items.at(-1)).toMatchObject({ id: "delete", destructive: true, separatorBefore: true });
  });
  it("offers archive as a non-destructive action right before delete", () => {
    const items = buildThreadActionMenuItems(baseState);
    const archiveItem = items.at(-2);
    expect(archiveItem?.id).toBe("archive");
    expect(archiveItem?.icon).toBe("archive");
    expect(archiveItem?.separatorBefore).toBe(true);
    expect(archiveItem?.destructive).toBeFalsy();
    expect(items.at(-1)?.id).toBe("delete");
  });

  it("keeps archive available even when the environment lacks every other capability", () => {
    expect(
      ids({
        ...baseState,
        supports: {
          settlement: false,
          autoSettleOptOut: false,
          snooze: false,
          muting: false,
          pinning: false,
          titleRegeneration: false,
        },
      }),
    ).toContain("archive");
  });

  it("counts subagents whose automatic restart Archive will cancel, even with no running work", () => {
    const paused = {
      kind: "subagent" as const,
      taskId: "waiting",
      usageLimitPause: { resetAt: "2026-12-28T13:30:00.000Z", planName: "Plan" },
    };
    const archive = (state: ThreadActionMenuState) =>
      buildThreadActionMenuItems(state).find((item) => item.id === "archive")?.label;
    expect(archive({ ...baseState, pendingBackgroundTasks: [paused] })).toBe(
      "Archive and stop 1 subagent",
    );
    expect(
      archive({
        ...baseState,
        longRunningWork: { monitorCount: 1, runningSubagentCount: 1 },
        pendingBackgroundTasks: [paused, { kind: "subagent", taskId: "working" }],
      }),
    ).toBe("Archive and stop 2 subagents and 1 monitor");
  });

  it("warns that archiving stops the chat’s subagents and monitors even when the agent has finished", () => {
    const archive = (monitorCount: number, runningSubagentCount = 0) =>
      buildThreadActionMenuItems({
        ...baseState,
        longRunningWork: { monitorCount, runningSubagentCount },
      }).find((item) => item.id === "archive");
    expect(archive(0)?.label).toBe("Archive");
    expect(archive(1)?.label).toBe("Archive and stop 1 monitor");
    expect(archive(2)?.label).toBe("Archive and stop 2 monitors");
    expect(archive(0, 1)?.label).toBe("Archive and stop 1 subagent");
    expect(archive(1, 12)?.label).toBe("Archive and stop 12 subagents and 1 monitor");
    expect(archive(2)?.disabled).toBeFalsy();
  });

  it("names the app's own monitors to the server, not the ones an agent program runs", () => {
    expect(
      monitorsToStop({
        pendingBackgroundTasks: [
          { taskId: "app-monitor:monitor:1" },
          { taskId: "native-watch" },
          { taskId: "app-monitor:monitor:2" },
        ],
      }),
    ).toEqual(["monitor:1", "monitor:2"]);
    expect(monitorsToStop({})).toEqual([]);
  });

  it("disables archive while the thread is running", () => {
    const archiveItem = buildThreadActionMenuItems({ ...baseState, isRunning: true }).find(
      (item) => item.id === "archive",
    );
    expect(archiveItem?.disabled).toBe(true);
    expect(archiveItem?.sublabel).toBe("Press Stop in the chat first.");
  });
});

describe("buildDraftActionMenuItems", () => {
  it("offers only the copy values the draft has", () => {
    const items = buildDraftActionMenuItems({ hasPath: false, hasBranch: true, hasProject: true });
    expect(items[0]).toMatchObject({ id: "copy", disabled: false });
    expect(items[0]?.children?.map((item) => item.id)).toEqual(["copy-branch"]);

    const noCopy = buildDraftActionMenuItems({
      hasPath: false,
      hasBranch: false,
      hasProject: true,
    });
    expect(noCopy[0]).toMatchObject({ id: "copy", disabled: true, children: [] });
  });

  it("drops project settings without a project and keeps discard last", () => {
    const items = buildDraftActionMenuItems({ hasPath: true, hasBranch: false, hasProject: false });
    expect(items.map((item) => item.id)).toEqual(["copy", "discard"]);
    expect(items.at(-1)).toMatchObject({ label: "Discard draft", destructive: true });
  });
});

it("adds the move item to chat actions, with a disabled reason on its own line", () => {
  expect(ids(baseState)).not.toContain("move-chat");
  const items = buildThreadActionMenuItems({
    ...baseState,
    move: { label: "Move to Tower", reason: null },
  });
  const moveIndex = items.findIndex((item) => item.id === "move-chat");
  const ready = items[moveIndex];
  expect(items[moveIndex + 1]?.id).toBe("archive");
  expect(ready).toMatchObject({ label: "Move to Tower" });
  expect(ready?.disabled).not.toBe(true);
  const blocked = buildThreadActionMenuItems({
    ...baseState,
    move: { label: "Move to Tower", reason: "Wait for the agent to finish" },
  }).find((item) => item.id === "move-chat");
  expect(blocked).toMatchObject({
    label: "Move to Tower",
    sublabel: "Wait for the agent to finish",
    disabled: true,
  });
});
