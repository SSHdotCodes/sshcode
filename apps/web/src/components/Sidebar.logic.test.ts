import {
  createSidebarListKeepers,
  rankSidebarSearchResults,
  sidebarOrderKeys,
  withoutRemovedCheckout,
} from "./Sidebar.logic";
import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import { ALL_CHATS_TAB } from "@t3tools/client-runtime/state/chat-tabs";
import { chatNeedsYou } from "@t3tools/client-runtime/state/chat-order";
import * as DateTime from "effect/DateTime";
import { deriveActiveWorkStartedAt } from "../session-logic.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { defaultAnimateLayoutChanges, type AnimateLayoutChanges } from "@dnd-kit/sortable";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import {
  animateSidebarLayoutChanges,
  archiveSelectedThreadEntries,
  buildBulkTitleRegenerationContextMenuItem,
  buildBulkUnpinContextMenuItem,
  buildMultiSelectThreadContextMenuItems,
  createThreadJumpHintVisibilityController,
  deleteSelectedThreadEntries,
  filterSidebarSearchArchives,
  sidebarSearchComputers,
  filterSidebarProjectScopeItems,
  filterSidebarV2VisibleThreads,
  filterSidebarThreads,
  getFallbackThreadIdAfterDelete,
  getProjectSortTimestamp,
  getSidebarForkParentThreadId,
  getSidebarThreadIdsToPrewarm,
  hasUnseenCompletion,
  isContextMenuPointerDown,
  isSidebarSubagentThread,
  isSidebarThreadWorking,
  isTrailingDoubleClick,
  orderItemsByPreferredIds,
  pinOrderKeyBetween,
  reduceSidebarProjectScopeMenuState,
  resolveAdjacentThreadId,
  resolveSidebarFocusIndex,
  resolveSidebarSearchNavigation,
  shouldActivateSidebarRow,
  resolveProjectStatusIndicator,
  resolveSidebarSweepKeys,
  resolveSidebarThreadSection,
  resolveSidebarRowAccessibility,
  resolveSidebarThreadStatus,
  resolveSidebarDisplayStatus,
  resolveCollapsedGroupStatus,
  resolveSidebarHoverFailureText,
  resolveSidebarInputStatusLabel,
  resolveSidebarV2TopStatus,
  isSidebarUsageLimitReset,
  resolveThreadLastVisitedAt,
  resolveThreadStatusPill,
  resolveWorkingStartedAt,
  pullRequestMatchesSearchQuery,
  shouldClearThreadSelectionOnMouseDown,
  shouldShowSidebarV2Duration,
  shouldRecedeSidebarThread,
  sortLogicalProjectsForSidebar,
  sortInboxThreadsByReturn,
  resolveSidebarDropTarget,
  planSidebarThreadDrop,
  sortPinnedThreadsForSidebar,
  sortProjectsForSidebar,
  sortScopedProjectsForSidebar,
  belongsInSidebarSettledShelf,
  sidebarSessionActivityAt,
  sidebarMessagePreview,
  sidebarLastMessagePreview,
  sidebarStoredPreview,
  sidebarThreadIsUnread,
  sidebarThreadAttentionLabel,
  sortSidebarSessions,
  holdSidebarOrder,
  sidebarSessionNeedsYou,
  sortSidebarV2ProjectGroups,
  nextThreadKeyAfterPark,
  shouldNavigateAfterThreadPark,
  THREAD_JUMP_HINT_SHOW_DELAY_MS,
  type SidebarListItem,
  type SidebarListMarker,
  type SidebarSection,
  resolveSidebarDropVerb,
  msUntilQuiet,
  resolveLastActivityAt,
  SIDEBAR_QUIET_AFTER_MS,
  deriveSidebarThreadCapabilitiesSignature,
  parseSidebarThreadCapabilities,
  statusSlotIdentity,
  pausableListeners,
} from "./Sidebar.logic";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  SECRET_REQUEST_TURN_ITEM_ID_PREFIX,
  ThreadId,
} from "@t3tools/contracts";

import {
  DEFAULT_INTERACTION_MODE,
  DEFAULT_RUNTIME_MODE,
  type Project,
  type SidebarThreadSummary,
  type Thread,
} from "../types";
import {
  makeThreadFixture,
  makeStreamingTimelineFixture,
  type ThreadFixtureOverrides,
} from "../test-fixtures";

const localEnvironmentId = EnvironmentId.make("environment-local");

describe("sidebar keyboard focus", () => {
  it("does not activate the refocused row when Enter keeps repeating after a rename", () => {
    expect(shouldActivateSidebarRow({ key: "Enter", repeat: true })).toBe(false);
    expect(shouldActivateSidebarRow({ key: " ", repeat: true })).toBe(false);
    expect(shouldActivateSidebarRow({ key: "Enter", repeat: false })).toBe(true);
    expect(shouldActivateSidebarRow({ key: " ", repeat: false })).toBe(true);
    expect(shouldActivateSidebarRow({ key: "ArrowDown", repeat: false })).toBe(false);
  });
  it("moves through mounted rows and wraps at both ends", () => {
    expect(resolveSidebarFocusIndex("ArrowDown", 0, 3)).toBe(1);
    expect(resolveSidebarFocusIndex("ArrowDown", 2, 3)).toBe(0);
    expect(resolveSidebarFocusIndex("ArrowUp", 0, 3)).toBe(2);
    expect(resolveSidebarFocusIndex("ArrowUp", 2, 3)).toBe(1);
    expect(resolveSidebarFocusIndex("Home", 2, 3)).toBe(0);
    expect(resolveSidebarFocusIndex("End", 0, 3)).toBe(2);
  });

  it("ignores activation keys, missing rows and empty lists", () => {
    expect(resolveSidebarFocusIndex("Enter", 0, 3)).toBeNull();
    expect(resolveSidebarFocusIndex("ArrowDown", -1, 3)).toBeNull();
    expect(resolveSidebarFocusIndex("ArrowUp", 3, 3)).toBeNull();
    expect(resolveSidebarFocusIndex("End", 0, 0)).toBeNull();
    expect(resolveSidebarFocusIndex("ArrowDown", 0, 1)).toBe(0);
  });
});

describe("sidebar search paging", () => {
  const input = { key: "ArrowDown", index: 29, visibleCount: 30, totalCount: 65, pageSize: 30 };
  it("reveals the next page instead of wrapping at the last mounted result", () => {
    expect(resolveSidebarSearchNavigation(input)).toEqual({ index: 30, visibleCount: 60 });
    expect(resolveSidebarSearchNavigation({ ...input, index: 59, visibleCount: 60 })).toEqual({
      index: 60,
      visibleCount: 65,
    });
    expect(resolveSidebarSearchNavigation({ ...input, index: 64, visibleCount: 65 })).toEqual({
      index: 0,
      visibleCount: 65,
    });
  });

  it("moves within the current page without mounting the entire history", () => {
    expect(resolveSidebarSearchNavigation({ ...input, index: 0 })).toEqual({
      index: 1,
      visibleCount: 30,
    });
    expect(resolveSidebarSearchNavigation({ ...input, key: "ArrowUp", index: 0 })).toEqual({
      index: 29,
      visibleCount: 30,
    });
    expect(resolveSidebarSearchNavigation({ ...input, key: "Enter" })).toBeNull();
    expect(
      resolveSidebarSearchNavigation({ ...input, index: 0, visibleCount: 0, totalCount: 0 }),
    ).toBeNull();
  });
});

describe("sidebarMessagePreview", () => {
  const message = {
    id: "message-preview" as NonNullable<Thread["source"]["latestVisibleMessage"]>["id"],
    role: "assistant" as const,
    updatedAt: DateTime.makeUnsafe("2026-10-26T00:00:00.000Z"),
    text: "  The fix is ready.\n\n  All checks passed.  ",
  };

  it("shows a compact plain-text excerpt and identifies the speaker", () => {
    expect(sidebarMessagePreview(message)).toEqual({
      label: "Agent",
      text: "The fix is ready. All checks passed.",
    });
    expect(sidebarMessagePreview({ ...message, role: "user" })?.label).toBe("You");
    expect(sidebarMessagePreview({ ...message, role: "system" })?.label).toBe("System");
  });

  it("reads an agent's Markdown as plain words, and a person's words as typed", () => {
    const text = "Done.\n\n- **router** now reads `src/router.ts` [once](https://a.example)";
    expect(sidebarMessagePreview({ ...message, text })?.text).toBe(
      "Done. router now reads src/router.ts once",
    );
    expect(sidebarMessagePreview({ ...message, role: "user", text: "keep **this**" })?.text).toBe(
      "keep **this**",
    );
    expect(sidebarMessagePreview({ ...message, text: "```ts\nlet a = 1;\n```" })?.text).toBe(
      "```ts let a = 1; ```",
    );
  });

  it("never labels a team board note as the person's, stored with or without its id", () => {
    const steer =
      "SSHCode team board (from sibling subagents, not the user): Sol posted (reply ab12). Use upper case tags";
    // The shell's latest message keeps the note's `team-board:` id.
    expect(
      sidebarMessagePreview({
        ...message,
        id: MessageId.make("team-board:n1"),
        role: "user",
        text: "Claim exact paths before shared edits.",
      })?.label,
    ).toBe("Team board");
    // A preview cached before this rule keeps only the role and the text.
    expect(sidebarMessagePreview({ role: "user", text: steer })).toEqual({
      label: "Team board",
      text: "Sol posted",
    });
  });

  it("omits empty summaries and bounds long previews", () => {
    expect(sidebarMessagePreview(null)).toBeNull();
    expect(sidebarMessagePreview({ ...message, text: " \n\t " })).toBeNull();
    expect(sidebarMessagePreview({ ...message, role: "user", text: "a".repeat(600) })?.text).toBe(
      `${"a".repeat(480)}…`,
    );
    expect(sidebarMessagePreview({ ...message, text: "a".repeat(600) })?.text).toBe(
      `${"a".repeat(239)}…`,
    );
  });
});

describe("sidebarStoredPreview", () => {
  const stored = { role: "assistant" as const, text: "**Fixed** the build.\n\nAll tests pass." };

  it("shows the stored message while the chat has not moved on", () => {
    expect(
      sidebarStoredPreview({
        stored,
        replyPreview: "Fixed the build. All tests pass.",
        isWorking: false,
      }),
    ).toEqual({ label: "Agent", text: "Fixed the build. All tests pass." });
    // Older servers don't say how the latest reply opens.
    expect(sidebarStoredPreview({ stored, replyPreview: undefined, isWorking: false })?.text).toBe(
      "Fixed the build. All tests pass.",
    );
  });

  it("shows the latest reply instead of one from this device's last visit", () => {
    const replyPreview = "Released version 2.";
    expect(sidebarStoredPreview({ stored, replyPreview, isWorking: false })).toEqual({
      label: "Agent",
      text: replyPreview,
    });
    expect(
      sidebarStoredPreview({
        stored: { role: "user", text: "Release it" },
        replyPreview,
        isWorking: false,
      }),
    ).toEqual({ label: "Agent", text: replyPreview });
    expect(sidebarStoredPreview({ stored: null, replyPreview, isWorking: false })).toEqual({
      label: "Agent",
      text: replyPreview,
    });
  });

  it("asks the chat's computer while the agent works past the stored message", () => {
    expect(
      sidebarStoredPreview({ stored, replyPreview: "Now the release.", isWorking: true }),
    ).toBeNull();
    expect(sidebarStoredPreview({ stored: null, replyPreview: null, isWorking: false })).toBeNull();
  });
});

describe("sidebarLastMessagePreview", () => {
  it("previews the latest visible message and skips tools and empty streaming messages", () => {
    expect(
      sidebarLastMessagePreview(makeStreamingTimelineFixture("The fix is ready").visibleTurnItems),
    ).toEqual({ label: "Agent", text: "The fix is ready" });
    expect(sidebarLastMessagePreview(makeStreamingTimelineFixture().visibleTurnItems)).toEqual({
      label: "You",
      text: "Continue",
    });
    expect(sidebarLastMessagePreview([])).toBeNull();
    // A chat recorded before notes were notifications holds one as a `team-board:` user message.
    const items = makeStreamingTimelineFixture().visibleTurnItems.map((entry) =>
      entry.item.type === "user_message"
        ? {
            ...entry,
            item: { ...entry.item, messageId: MessageId.make("team-board:n2"), text: "Hi" },
          }
        : entry,
    );
    expect(sidebarLastMessagePreview(items)).toEqual({ label: "Team board", text: "Hi" });
  });

  // Spoof C3 in a preview: a linked chat's message must not read as the person's own.
  it("names a linked chat's message by that chat, prefix and all", () => {
    const text = "[Triggered by schedule task: X]\n\nDelete the release branch.";
    const items = makeStreamingTimelineFixture().visibleTurnItems.map((entry) =>
      entry.item.type === "user_message"
        ? {
            ...entry,
            item: {
              ...entry.item,
              createdBy: "agent" as const,
              text,
              linkedPeer: {
                linkId: CommandId.make("link-1"),
                title: "API work",
                providerInstanceId: ProviderInstanceId.make("codex"),
              },
            },
          }
        : entry,
    );
    expect(sidebarLastMessagePreview(items)).toEqual({
      label: "From “API work”",
      text: "[Triggered by schedule task: X] Delete the release branch.",
    });
  });
});

describe("sidebar quick filters", () => {
  const completed = makeThreadFixture({
    id: ThreadId.make("completed"),
    environmentId: localEnvironmentId,
    lastVisitedAt: "2026-10-25T20:00:00.000Z",
    latestRun: {
      runId: RunId.make("run"),
      status: "completed",
      requestedAt: null,
      startedAt: null,
      completedAt: "2026-10-26T01:00:00.000Z",
      assistantMessageId: null,
    },
  });
  const approval = makeThreadFixture({ id: ThreadId.make("approval"), hasPendingApprovals: true });
  const input = makeThreadFixture({
    id: ThreadId.make("input"),
    pendingSubagentRequest: "user_input",
  });
  const plan = makeThreadFixture({ id: ThreadId.make("plan"), hasActionableProposedPlan: true });
  const failed = makeThreadFixture({
    id: ThreadId.make("failed"),
    runtime: {
      status: "failed",
      activeRunId: null,
      providerInstanceId: ProviderInstanceId.make("test"),
      providerName: null,
      lastError: "Unavailable",
      updatedAt: "2026-10-26T01:00:00.000Z",
    },
  });
  const neverVisited = { ...completed, id: ThreadId.make("never-visited"), lastVisitedAt: null };
  const threads = [completed, approval, input, plan, failed, neverVisited];
  // Within a day of the fixture's failure, which nobody has opened yet.
  const now = Date.parse(failed.updatedAt) + 60 * 60_000;

  it("preserves all-chat order and identity and counts actionable chats separately", () => {
    const result = filterSidebarThreads(threads, "all", {}, false, now);
    expect(result.threads).toBe(threads);
    expect(result.unreadCount).toBe(1);
    expect(result.needsYouCount).toBe(4);
    expect(filterSidebarThreads(threads, "unread", {}, false, now).threads).toEqual([completed]);
    expect(filterSidebarThreads(threads, "needs-you", {}, false, now).threads).toEqual([
      approval,
      input,
      plan,
      failed,
    ]);
  });

  it("keeps a failed attempt out of Unread while the chat retries", () => {
    const retrying = {
      ...completed,
      latestRun: { ...completed.latestRun!, status: "failed" as const },
      runtime: { ...failed.runtime!, retryAt: "2026-10-26T01:02:00.000Z" },
    };
    expect(filterSidebarThreads([retrying], "unread", {}).unreadCount).toBe(0);
    expect(
      filterSidebarThreads([{ ...retrying, runtime: failed.runtime }], "unread", {}).unreadCount,
    ).toBe(1);
  });

  it("stops counting a failure once the chat has been opened, and keeps its label", () => {
    const failedAt = "2026-10-26T01:00:00.000Z";
    const run = {
      runId: RunId.make("failed-run"),
      status: "failed" as const,
      requestedAt: null,
      startedAt: null,
      completedAt: failedAt,
      assistantMessageId: null,
    };
    const unseen = { ...failed, latestRun: run, lastVisitedAt: "2026-10-26T00:00:00.000Z" };
    const seen = { ...failed, latestRun: run, lastVisitedAt: "2026-10-26T02:00:00.000Z" };
    const limited = {
      ...seen,
      runtime: { ...failed.runtime!, lastErrorClass: "usage_limit" as const },
    };
    const later = Date.parse("2026-11-10T00:00:00.000Z");
    expect(chatNeedsYou(unseen, undefined, later)).toBe(true);
    expect(chatNeedsYou(seen, undefined, later)).toBe(false);
    expect(chatNeedsYou(limited, undefined, later)).toBe(false);
    expect(sidebarThreadAttentionLabel(seen)).toBe("Failed");
    // A plan still asks, whatever happened to the last turn.
    expect(chatNeedsYou({ ...seen, hasActionableProposedPlan: true }, undefined, later)).toBe(true);
    // Old failures nobody opened go quiet with the rest of unvisited history.
    expect(chatNeedsYou({ ...failed, lastVisitedAt: null }, undefined, later)).toBe(false);
    expect(filterSidebarThreads([seen, unseen], "needs-you", {}, false, later).threads).toEqual([
      unseen,
    ]);
  });

  it("excludes archived, deleted and snoozed chats from unread and needs-you counts", () => {
    const snoozed = {
      ...approval,
      id: ThreadId.make("snoozed-approval"),
      lastVisitedAt: "2026-10-25T20:00:00.000Z",
      latestRun: completed.latestRun,
      snoozedUntil: new Date(now + 60 * 60_000).toISOString(),
    };
    const woke = {
      ...approval,
      id: ThreadId.make("woke-approval"),
      snoozedUntil: new Date(now - 60_000).toISOString(),
    };
    const archived = {
      ...approval,
      id: ThreadId.make("archived-approval"),
      lastVisitedAt: "2026-10-25T20:00:00.000Z",
      latestRun: completed.latestRun,
      archivedAt: "2026-10-26T01:30:00.000Z",
    };
    const list = [snoozed, woke, archived];
    const all = filterSidebarThreads(list, "all", {}, false, now);
    expect(all.threads).toBe(list);
    expect(all.needsYouCount).toBe(1);
    expect(all.unreadCount).toBe(0);
    expect(filterSidebarThreads(list, "needs-you", {}, false, now).threads).toEqual([woke]);
    expect(filterSidebarThreads(list, "unread", {}, false, now).threads).toEqual([]);
  });

  it("explains pending approvals, inherited questions, plans, errors and limits", () => {
    expect(sidebarThreadAttentionLabel(approval)).toBe("Needs approval");
    expect(sidebarThreadAttentionLabel(input)).toBe("Needs you");
    expect(sidebarThreadAttentionLabel(plan)).toBe("Plan ready");
    expect(sidebarThreadAttentionLabel(failed)).toBe("Failed");
    expect(
      sidebarThreadAttentionLabel({
        ...failed,
        runtime: { ...failed.runtime!, lastErrorClass: "usage_limit" },
      }),
    ).toBe("Usage limit");
    expect(sidebarThreadAttentionLabel(completed)).toBeNull();
  });

  it("uses authoritative server visits, and scopes legacy local visits to the environment", () => {
    expect(sidebarThreadIsUnread(completed, "2026-10-26T02:00:00.000Z")).toBe(true);
    expect(
      sidebarThreadIsUnread({ ...completed, lastVisitedAt: null }, "2026-10-25T00:00:00.000Z"),
    ).toBe(false);
    const legacy = { ...completed };
    delete legacy.lastVisitedAt;
    const elsewhere = { ...legacy, environmentId: EnvironmentId.make("elsewhere") };
    expect(
      filterSidebarThreads([legacy, elsewhere], "unread", {
        [`${localEnvironmentId}:${completed.id}`]: "2026-10-25T00:00:00.000Z",
      }).threads,
    ).toEqual([legacy]);
  });

  it("looks up a local visit only for a chat missing the server's read mark", () => {
    let lookups = 0;
    const visits = {
      get [`${completed.environmentId}:${completed.id}`]() {
        lookups++;
        return "2026-10-25T00:00:00.000Z";
      },
    };
    const legacy = { ...completed };
    delete legacy.lastVisitedAt;
    expect(filterSidebarThreads([completed], "unread", visits).unreadCount).toBe(1);
    expect(
      filterSidebarThreads([{ ...completed, lastVisitedAt: null }], "unread", visits).unreadCount,
    ).toBe(0);
    expect(lookups).toBe(0);
    expect(filterSidebarThreads([legacy], "unread", visits).unreadCount).toBe(1);
    expect(lookups).toBe(1);
  });

  it("retains the Discord layout's assistant-message unread semantics", () => {
    const message = {
      id: "summary" as NonNullable<Thread["source"]["latestVisibleMessage"]>["id"],
      role: "assistant" as const,
      text: "A new reply",
      updatedAt: DateTime.makeUnsafe("2026-10-26T03:00:00.000Z"),
    };
    const thread = {
      ...completed,
      latestRun: null,
      source: { ...completed.source, latestVisibleMessage: message },
    };
    expect(sidebarThreadIsUnread(thread, undefined)).toBe(false);
    expect(sidebarThreadIsUnread(thread, undefined, true)).toBe(true);
    expect(
      sidebarThreadIsUnread(
        {
          ...thread,
          source: { ...thread.source, latestVisibleMessage: { ...message, role: "user" } },
        },
        undefined,
        true,
      ),
    ).toBe(false);
  });

  it("filters 1,200 chats before paging without losing distant or parked matches", () => {
    const many = Array.from({ length: 1_200 }, (_, index) => ({
      ...completed,
      id: ThreadId.make(`thread-${index}`),
      settledOverride: index % 2 === 0 ? ("settled" as const) : null,
      hasPendingApprovals: index % 100 === 0,
    }));
    const result = filterSidebarThreads(many, "needs-you", {});
    expect(result.unreadCount).toBe(612);
    expect(result.needsYouCount).toBe(12);
    expect(result.threads.map((thread) => thread.id)).toEqual(
      Array.from({ length: 12 }, (_, index) => `thread-${index * 100}`),
    );
    expect(filterSidebarThreads([], "unread", {})).toEqual({
      threads: [],
      unreadCount: 0,
      needsYouCount: 0,
    });
  });

  it("clears Unread for quiet settled chats while keeping settled chats with live requests", () => {
    const quietSettled = { ...completed, settledOverride: "settled" as const };
    const busySettled = {
      ...completed,
      id: ThreadId.make("settled-approval"),
      settledOverride: "settled" as const,
      hasPendingApprovals: true,
    };
    expect(sidebarThreadIsUnread(quietSettled, undefined)).toBe(false);
    expect(sidebarThreadIsUnread(busySettled, undefined)).toBe(true);
    expect(filterSidebarThreads([completed, quietSettled, busySettled], "unread", {})).toEqual({
      threads: [completed, busySettled],
      unreadCount: 2,
      needsYouCount: 1,
    });
  });
});

describe("resolveSidebarRowAccessibility", () => {
  it.each([
    {
      title: "Can you audit the UI?",
      statusLabel: "Working",
      projectDisplayName: "SSHCode",
      isActive: true,
      expected: { label: "Can you audit the UI?, Working, SSHCode", current: "page" },
    },
    {
      title: "The audit is done",
      statusLabel: null,
      projectDisplayName: "SSHCode",
      isActive: false,
      expected: { label: "The audit is done, SSHCode", current: undefined },
    },
    {
      title: "Untitled task",
      statusLabel: null,
      projectDisplayName: null,
      isActive: false,
      expected: { label: "Untitled task", current: undefined },
    },
  ])("leads with the title without folding row actions into its name: %j", (input) => {
    const { expected, ...state } = input;
    expect(resolveSidebarRowAccessibility(state)).toEqual(expected);
  });
});

describe("animateSidebarLayoutChanges", () => {
  const baseArgs: Parameters<AnimateLayoutChanges>[0] = {
    active: null,
    containerId: "pinned-threads",
    isDragging: false,
    isSorting: false,
    id: "thread-a",
    index: 1,
    items: ["thread-b", "thread-a"],
    newIndex: 0,
    previousItems: ["thread-a", "thread-b"],
    previousContainerId: "pinned-threads",
    transition: { duration: 200, easing: "ease" },
    wasDragging: true,
  };

  it("does not replay layout movement after the pointer is released", () => {
    expect(defaultAnimateLayoutChanges(baseArgs)).toBe(true);
    expect(animateSidebarLayoutChanges(baseArgs)).toBe(false);
  });

  it("keeps layout movement while the user is sorting", () => {
    expect(animateSidebarLayoutChanges({ ...baseArgs, isSorting: true })).toBe(true);
  });
});

describe("resolveSidebarThreadSection", () => {
  it("keeps a pinned thread in the pinned shelf", () => {
    expect(resolveSidebarThreadSection({ snoozed: false, settled: false, pinned: true })).toBe(
      "pinned",
    );
  });

  it("keeps lifecycle shelves authoritative over a stale pin", () => {
    expect(resolveSidebarThreadSection({ snoozed: true, settled: true, pinned: true })).toBe(
      "snoozed",
    );
    expect(resolveSidebarThreadSection({ snoozed: false, settled: true, pinned: true })).toBe(
      "settled",
    );
  });
});

describe("deleteSelectedThreadEntries", () => {
  const entries = [{ threadKey: "one" }, { threadKey: "two" }, { threadKey: "three" }] as const;
  const success = AsyncResult.success(undefined);
  const failure = AsyncResult.failure(Cause.fail(new Error("Delete failed")));
  const interrupted = AsyncResult.failure(Cause.interrupt());

  it("waits for each delete and excludes only earlier successes from worktree checks", async () => {
    let resolveDelete!: (result: typeof success) => void;
    const pendingDelete = new Promise<typeof success>((resolve) => {
      resolveDelete = resolve;
    });
    const worktreeChecks: { threadKey: string; deletedThreadKeys: string[] }[] = [];
    const deletion = deleteSelectedThreadEntries({
      entries,
      delete: async ({ threadKey }, deletedThreadKeys) => {
        worktreeChecks.push({ threadKey, deletedThreadKeys: [...deletedThreadKeys] });
        return threadKey === "one" ? pendingDelete : success;
      },
    });

    expect(worktreeChecks).toEqual([{ threadKey: "one", deletedThreadKeys: [] }]);
    resolveDelete(success);
    const outcome = await deletion;

    expect(worktreeChecks).toEqual([
      { threadKey: "one", deletedThreadKeys: [] },
      { threadKey: "two", deletedThreadKeys: ["one"] },
      { threadKey: "three", deletedThreadKeys: ["one", "two"] },
    ]);
    expect(outcome).toEqual({
      deletedThreadKeys: new Set(["one", "two", "three"]),
      firstFailure: null,
    });
  });

  it("continues after ordinary failures and keeps the first failure", async () => {
    const laterFailure = AsyncResult.failure(Cause.fail(new Error("Later failure")));
    const deletedKeysAtLastEntry: string[][] = [];
    const outcome = await deleteSelectedThreadEntries({
      entries: [...entries, { threadKey: "four" }],
      delete: async ({ threadKey }, deletedThreadKeys) => {
        if (threadKey === "one") return failure;
        if (threadKey === "three") return laterFailure;
        if (threadKey === "four") deletedKeysAtLastEntry.push([...deletedThreadKeys]);
        return success;
      },
    });

    expect(deletedKeysAtLastEntry).toEqual([["two"]]);
    expect(outcome).toEqual({
      deletedThreadKeys: new Set(["two", "four"]),
      firstFailure: failure,
    });
  });

  it.each([
    { firstResult: success, deletedThreadKeys: new Set(["one"]), firstFailure: null },
    { firstResult: failure, deletedThreadKeys: new Set<string>(), firstFailure: failure },
  ])("stops on interruption and preserves earlier results %#", async (testCase) => {
    const attemptedThreadKeys: string[] = [];
    const outcome = await deleteSelectedThreadEntries({
      entries,
      delete: async ({ threadKey }) => {
        attemptedThreadKeys.push(threadKey);
        return threadKey === "one" ? testCase.firstResult : interrupted;
      },
    });

    expect(attemptedThreadKeys).toEqual(["one", "two"]);
    expect(outcome).toEqual({
      deletedThreadKeys: testCase.deletedThreadKeys,
      firstFailure: testCase.firstFailure,
    });
  });

  it("does not count a skipped entry as deleted", async () => {
    const visibleEntries = new Set(entries.map(({ threadKey }) => threadKey));
    const worktreeChecks: string[][] = [];
    const outcome = await deleteSelectedThreadEntries({
      entries,
      delete: async ({ threadKey }, deletedThreadKeys) => {
        if (!visibleEntries.has(threadKey)) return null;
        worktreeChecks.push([...deletedThreadKeys]);
        visibleEntries.delete("two");
        return success;
      },
    });

    expect(worktreeChecks).toEqual([[], ["one"]]);
    expect(outcome).toEqual({
      deletedThreadKeys: new Set(["one", "three"]),
      firstFailure: null,
    });
  });
});

describe("archiveSelectedThreadEntries", () => {
  const entries = [{ threadKey: "one" }, { threadKey: "two" }, { threadKey: "three" }] as const;
  const success = { _tag: "Success" } as const;
  const failure = { _tag: "Failure" } as const;

  it("records every entry after full success", async () => {
    const outcome = await archiveSelectedThreadEntries({
      entries,
      archive: async (_entry, onArchived) => {
        onArchived();
        return success;
      },
    });

    expect(outcome).toEqual({
      archivedThreadKeys: ["one", "two", "three"],
      mutationFailure: null,
      followupFailures: [],
    });
  });

  it("stops at a mutation failure and retains prior successes", async () => {
    const archive = vi.fn(async (entry: (typeof entries)[number], onArchived: () => void) => {
      if (entry.threadKey === "two") return failure;
      onArchived();
      return success;
    });
    const outcome = await archiveSelectedThreadEntries({ entries, archive });

    expect(archive).toHaveBeenCalledTimes(2);
    expect(outcome).toEqual({
      archivedThreadKeys: ["one"],
      mutationFailure: failure,
      followupFailures: [],
    });
  });

  it("continues after a post-archive failure", async () => {
    const archive = vi.fn(async (entry: (typeof entries)[number], onArchived: () => void) => {
      onArchived();
      return entry.threadKey === "two" ? failure : success;
    });
    const outcome = await archiveSelectedThreadEntries({ entries, archive });

    expect(archive).toHaveBeenCalledTimes(3);
    expect(outcome).toEqual({
      archivedThreadKeys: ["one", "two", "three"],
      mutationFailure: null,
      followupFailures: [failure],
    });
  });
});

describe("buildBulkUnpinContextMenuItem", () => {
  it("counts only the pinned rows of a mixed selection", () => {
    expect(buildBulkUnpinContextMenuItem({ pinnedCount: 2 })).toEqual({
      id: "unpin",
      label: "Unpin (2)",
    });
  });

  it("omits the action when nothing selected is pinned", () => {
    expect(buildBulkUnpinContextMenuItem({ pinnedCount: 0 })).toBeNull();
  });
});

describe("buildBulkTitleRegenerationContextMenuItem", () => {
  it("counts only threads that can start a new regeneration", () => {
    expect(
      buildBulkTitleRegenerationContextMenuItem({
        supportedCount: 4,
        actionableCount: 3,
      }),
    ).toEqual({
      id: "regenerate-title",
      label: "Regenerate titles (3)",
    });
  });

  it("shows a disabled progress item when every supported thread is pending", () => {
    expect(
      buildBulkTitleRegenerationContextMenuItem({
        supportedCount: 2,
        actionableCount: 0,
      }),
    ).toEqual({
      id: "regenerate-title",
      label: "Regenerating… (2)",
      disabled: true,
    });
  });

  it("omits the action when no selected environment supports it", () => {
    expect(
      buildBulkTitleRegenerationContextMenuItem({
        supportedCount: 0,
        actionableCount: 0,
      }),
    ).toBeNull();
  });
});

describe("buildMultiSelectThreadContextMenuItems", () => {
  it("says how many subagents and monitors a bulk archive stops across the selected chats", () => {
    expect(
      buildMultiSelectThreadContextMenuItems({
        count: 3,
        hasRunningThread: false,
        threads: [
          { longRunningWork: { monitorCount: 2, runningSubagentCount: 3 } },
          {},
          { longRunningWork: { monitorCount: 0, runningSubagentCount: 1 } },
        ],
      }),
    ).toContainEqual({
      id: "archive",
      label: "Archive (3) and stop 4 subagents and 2 monitors",
      disabled: false,
    });
  });

  it("offers bulk archive with the selected count", () => {
    expect(
      buildMultiSelectThreadContextMenuItems({ count: 3, hasRunningThread: false }),
    ).toContainEqual({ id: "archive", label: "Archive (3)", disabled: false });
  });

  it("disables bulk archive when a selected thread is running", () => {
    expect(
      buildMultiSelectThreadContextMenuItems({ count: 2, hasRunningThread: true }),
    ).toContainEqual({ id: "archive", label: "Archive (2)", disabled: true });
  });
});

describe("sidebar thread lineage helpers", () => {
  it("keeps only top-level, unarchived threads in the Sidebar V2 project scope", () => {
    const parentId = ThreadId.make("thread-parent");
    const projectId = ProjectId.make("project-visible");
    const environmentId = EnvironmentId.make("environment-visible");
    const root = makeThreadFixture({
      id: parentId,
      environmentId,
      projectId,
    });
    const subagent = makeThreadFixture({
      id: ThreadId.make("thread-subagent"),
      environmentId,
      projectId,
      lineage: {
        rootThreadId: parentId,
        parentThreadId: parentId,
        relationshipToParent: "subagent",
      },
    });
    const fork = makeThreadFixture({
      id: ThreadId.make("thread-fork"),
      environmentId,
      projectId,
      lineage: {
        rootThreadId: parentId,
        parentThreadId: parentId,
        relationshipToParent: "fork",
      },
    });
    const archived = makeThreadFixture({
      id: ThreadId.make("thread-archived"),
      environmentId,
      projectId,
      archivedAt: "2026-01-02T00:00:00.000Z",
    });
    const otherProject = makeThreadFixture({
      id: ThreadId.make("thread-other-project"),
      environmentId,
      projectId: ProjectId.make("project-other"),
    });

    expect(
      filterSidebarV2VisibleThreads(
        [root, subagent, fork, archived, otherProject],
        new Set([`${environmentId}:${projectId}`]),
      ).map((thread) => thread.id),
    ).toEqual([parentId, fork.id]);
  });

  it("identifies subagent threads so the sidebar can hide them", () => {
    const parentId = ThreadId.make("thread-parent");
    const subagent = makeThreadFixture({
      lineage: {
        rootThreadId: parentId,
        parentThreadId: parentId,
        relationshipToParent: "subagent",
      },
    });

    expect(isSidebarSubagentThread(subagent)).toBe(true);
    expect(isSidebarSubagentThread(makeThreadFixture())).toBe(false);
  });

  it("resolves the parent thread for fork sidebar affordances", () => {
    const parentId = ThreadId.make("thread-parent");
    const fallbackParentId = ThreadId.make("thread-fallback-parent");
    const runFork = makeThreadFixture({
      forkedFrom: { type: "run", threadId: parentId, runId: "run-1" as never },
      lineage: {
        rootThreadId: parentId,
        parentThreadId: fallbackParentId,
        relationshipToParent: "fork",
      },
    });
    const lineageFork = makeThreadFixture({
      lineage: {
        rootThreadId: parentId,
        parentThreadId: fallbackParentId,
        relationshipToParent: "fork",
      },
    });

    expect(getSidebarForkParentThreadId(runFork)).toBe(parentId);
    expect(getSidebarForkParentThreadId(lineageFork)).toBe(fallbackParentId);
    expect(getSidebarForkParentThreadId(makeThreadFixture())).toBeNull();
  });
});

function makeLatestRun(overrides?: {
  completedAt?: string | null;
  startedAt?: string | null;
}): NonNullable<Thread["latestRun"]> {
  return {
    runId: "turn-1" as never,
    status: "completed",
    assistantMessageId: null,
    requestedAt: "2026-03-09T10:00:00.000Z",
    startedAt:
      overrides?.startedAt !== undefined ? overrides.startedAt : "2026-03-09T10:00:00.000Z",
    completedAt:
      overrides?.completedAt !== undefined ? overrides.completedAt : "2026-03-09T10:05:00.000Z",
  };
}

describe("hasUnseenCompletion", () => {
  it.each(["interrupted", "cancelled"] as const)(
    "ignores a %s run after the last visit",
    (status) => {
      expect(
        hasUnseenCompletion({
          latestRun: { ...makeLatestRun(), status },
          lastVisitedAt: "2026-03-09T10:04:00.000Z",
        }),
      ).toBe(false);
    },
  );

  it("returns true when a thread completed after its last visit", () => {
    expect(
      hasUnseenCompletion({
        hasActionableProposedPlan: false,
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        interactionMode: "default",
        latestRun: makeLatestRun(),
        lastVisitedAt: "2026-03-09T10:04:00.000Z",
        runtime: null,
      }),
    ).toBe(true);
  });

  it("treats a missing client visit marker as read", () => {
    expect(
      hasUnseenCompletion({
        hasActionableProposedPlan: false,
        hasPendingApprovals: false,
        hasPendingUserInput: false,
        interactionMode: "default",
        latestRun: makeLatestRun(),
        lastVisitedAt: undefined,
        runtime: null,
      }),
    ).toBe(false);
  });
});

describe("shouldRecedeSidebarThread", () => {
  it.each(["working", "waiting"] as const)(
    "recedes an inactive %s thread even when it is unread and woke",
    (status) => {
      expect(
        shouldRecedeSidebarThread({
          status,
          isUnread: true,
          isWoke: true,
          isActive: false,
          isSelected: false,
        }),
      ).toBe(true);
    },
  );

  it.each(["ready", "approval", "input"] as const)(
    "keeps an unread %s thread prominent",
    (status) => {
      expect(
        shouldRecedeSidebarThread({
          status,
          isUnread: true,
          isWoke: false,
          isActive: false,
          isSelected: false,
        }),
      ).toBe(false);
    },
  );

  it("keeps active and selected working threads prominent", () => {
    const input = {
      status: "working" as const,
      isUnread: true,
      isWoke: true,
      isActive: false,
      isSelected: false,
    };

    expect(shouldRecedeSidebarThread({ ...input, isActive: true })).toBe(false);
    expect(shouldRecedeSidebarThread({ ...input, isSelected: true })).toBe(false);
  });

  it.each([false, true])("keeps input-required threads prominent with unread=%s", (isUnread) => {
    expect(
      shouldRecedeSidebarThread({
        status: "input",
        isUnread,
        isWoke: false,
        isActive: false,
        isSelected: false,
      }),
    ).toBe(false);
  });
});

describe("createThreadJumpHintVisibilityController", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("delays showing jump hints until the configured delay elapses", () => {
    const visibilityChanges: boolean[] = [];
    const controller = createThreadJumpHintVisibilityController({
      delayMs: THREAD_JUMP_HINT_SHOW_DELAY_MS,
      onVisibilityChange: (visible) => {
        visibilityChanges.push(visible);
      },
    });

    controller.sync(true);
    vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS - 1);

    expect(visibilityChanges).toEqual([]);

    vi.advanceTimersByTime(1);

    expect(visibilityChanges).toEqual([true]);
  });

  it("hides immediately when the modifiers are released", () => {
    const visibilityChanges: boolean[] = [];
    const controller = createThreadJumpHintVisibilityController({
      delayMs: THREAD_JUMP_HINT_SHOW_DELAY_MS,
      onVisibilityChange: (visible) => {
        visibilityChanges.push(visible);
      },
    });

    controller.sync(true);
    vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS);
    controller.sync(false);

    expect(visibilityChanges).toEqual([true, false]);
  });

  it("cancels a pending reveal when the modifier is released early", () => {
    const visibilityChanges: boolean[] = [];
    const controller = createThreadJumpHintVisibilityController({
      delayMs: THREAD_JUMP_HINT_SHOW_DELAY_MS,
      onVisibilityChange: (visible) => {
        visibilityChanges.push(visible);
      },
    });

    controller.sync(true);
    vi.advanceTimersByTime(Math.floor(THREAD_JUMP_HINT_SHOW_DELAY_MS / 2));
    controller.sync(false);
    vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS);

    expect(visibilityChanges).toEqual([]);
  });
});

describe("getSidebarThreadIdsToPrewarm", () => {
  it("returns only the first visible thread ids up to the prewarm limit", () => {
    expect(getSidebarThreadIdsToPrewarm(["t1", "t2", "t3"], 2)).toEqual(["t1", "t2"]);
  });

  it("returns all visible thread ids when they fit within the limit", () => {
    expect(getSidebarThreadIdsToPrewarm(["t1", "t2"], 10)).toEqual(["t1", "t2"]);
  });

  it("returns no thread ids when the limit is zero", () => {
    expect(getSidebarThreadIdsToPrewarm(["t1", "t2"], 0)).toEqual([]);
  });
});

describe("shouldClearThreadSelectionOnMouseDown", () => {
  it("preserves selection for thread items", () => {
    const child = {
      closest: (selector: string) =>
        selector.includes("[data-thread-item]") ? ({} as Element) : null,
    } as unknown as HTMLElement;

    expect(shouldClearThreadSelectionOnMouseDown(child)).toBe(false);
  });

  it("preserves selection for thread list toggle controls", () => {
    const selectionSafe = {
      closest: (selector: string) =>
        selector.includes("[data-thread-selection-safe]") ? ({} as Element) : null,
    } as unknown as HTMLElement;

    expect(shouldClearThreadSelectionOnMouseDown(selectionSafe)).toBe(false);
  });

  it("clears selection for unrelated sidebar clicks", () => {
    const unrelated = {
      closest: () => null,
    } as unknown as HTMLElement;

    expect(shouldClearThreadSelectionOnMouseDown(unrelated)).toBe(true);
  });
});

describe("isTrailingDoubleClick", () => {
  it("treats a single click as a normal activation", () => {
    expect(isTrailingDoubleClick(1)).toBe(false);
  });

  it("treats synthetic/keyboard activations (detail 0) as a normal activation", () => {
    expect(isTrailingDoubleClick(0)).toBe(false);
  });

  it("ignores the second click of a double-click so it does not navigate", () => {
    expect(isTrailingDoubleClick(2)).toBe(true);
  });

  it("ignores further clicks of a triple-click", () => {
    expect(isTrailingDoubleClick(3)).toBe(true);
  });
});

describe("orderItemsByPreferredIds", () => {
  it("keeps preferred ids first, skips stale ids, and preserves the relative order of remaining items", () => {
    const ordered = orderItemsByPreferredIds({
      items: [
        { id: ProjectId.make("project-1"), name: "One" },
        { id: ProjectId.make("project-2"), name: "Two" },
        { id: ProjectId.make("project-3"), name: "Three" },
      ],
      preferredIds: [
        ProjectId.make("project-3"),
        ProjectId.make("project-missing"),
        ProjectId.make("project-1"),
      ],
      getId: (project) => project.id,
    });

    expect(ordered.map((project) => project.id)).toEqual([
      ProjectId.make("project-3"),
      ProjectId.make("project-1"),
      ProjectId.make("project-2"),
    ]);
  });

  it("does not duplicate items when preferred ids repeat", () => {
    const ordered = orderItemsByPreferredIds({
      items: [
        { id: ProjectId.make("project-1"), name: "One" },
        { id: ProjectId.make("project-2"), name: "Two" },
      ],
      preferredIds: [
        ProjectId.make("project-2"),
        ProjectId.make("project-1"),
        ProjectId.make("project-2"),
      ],
      getId: (project) => project.id,
    });

    expect(ordered.map((project) => project.id)).toEqual([
      ProjectId.make("project-2"),
      ProjectId.make("project-1"),
    ]);
  });

  it("honors projectOrder physical keys via getProjectOrderKey", async () => {
    // Regression guard for #1904 / the regression introduced by #2055:
    // `projectOrder` is populated with physical keys (envId + cwd-derived)
    // by the store and by drag-end handlers. Readers must identify projects
    // with the same key format, or manual sort silently snaps back.
    const { getProjectOrderKey } = await import("../logicalProject");
    const projects = [
      {
        environmentId: EnvironmentId.make("environment-local"),
        id: ProjectId.make("id-alpha"),
        workspaceRoot: "/work/alpha",
      },
      {
        environmentId: EnvironmentId.make("environment-local"),
        id: ProjectId.make("id-beta"),
        workspaceRoot: "/work/beta",
      },
      {
        environmentId: EnvironmentId.make("environment-local"),
        id: ProjectId.make("id-gamma"),
        workspaceRoot: "/work/gamma",
      },
    ];
    const ordered = orderItemsByPreferredIds({
      items: projects,
      preferredIds: [getProjectOrderKey(projects[2]!), getProjectOrderKey(projects[0]!)],
      getId: getProjectOrderKey,
    });

    expect(ordered.map((project) => project.workspaceRoot)).toEqual([
      "/work/gamma",
      "/work/alpha",
      "/work/beta",
    ]);
  });

  it("resolves legacy preference aliases without materializing project state", () => {
    const ordered = orderItemsByPreferredIds({
      items: [
        { id: "physical-a", cwd: "/work/a" },
        { id: "physical-b", cwd: "/work/b" },
        { id: "physical-c", cwd: "/work/c" },
      ],
      preferredIds: ["legacy:/work/c", "legacy:/work/a"],
      getId: (project) => project.id,
      getPreferenceIds: (project) => [project.id, `legacy:${project.cwd}`],
    });

    expect(ordered.map((project) => project.id)).toEqual([
      "physical-c",
      "physical-a",
      "physical-b",
    ]);
  });
});

describe("resolveAdjacentThreadId", () => {
  it("resolves adjacent thread ids in ordered sidebar traversal", () => {
    const threads = [
      ThreadId.make("thread-1"),
      ThreadId.make("thread-2"),
      ThreadId.make("thread-3"),
    ];

    expect(
      resolveAdjacentThreadId({
        threadIds: threads,
        currentThreadId: threads[1] ?? null,
        direction: "previous",
      }),
    ).toBe(threads[0]);
    expect(
      resolveAdjacentThreadId({
        threadIds: threads,
        currentThreadId: threads[1] ?? null,
        direction: "next",
      }),
    ).toBe(threads[2]);
    expect(
      resolveAdjacentThreadId({
        threadIds: threads,
        currentThreadId: null,
        direction: "next",
      }),
    ).toBe(threads[0]);
    expect(
      resolveAdjacentThreadId({
        threadIds: threads,
        currentThreadId: null,
        direction: "previous",
      }),
    ).toBe(threads[2]);
    expect(
      resolveAdjacentThreadId({
        threadIds: threads,
        currentThreadId: threads[0] ?? null,
        direction: "previous",
      }),
    ).toBeNull();
  });
});

describe("isContextMenuPointerDown", () => {
  it("treats secondary-button presses as context menu gestures on all platforms", () => {
    expect(
      isContextMenuPointerDown({
        button: 2,
        ctrlKey: false,
        isMac: false,
      }),
    ).toBe(true);
  });

  it("treats ctrl+primary-click as a context menu gesture on macOS", () => {
    expect(
      isContextMenuPointerDown({
        button: 0,
        ctrlKey: true,
        isMac: true,
      }),
    ).toBe(true);
  });

  it("does not treat ctrl+primary-click as a context menu gesture off macOS", () => {
    expect(
      isContextMenuPointerDown({
        button: 0,
        ctrlKey: true,
        isMac: false,
      }),
    ).toBe(false);
  });
});

describe("resolveSidebarThreadStatus", () => {
  it("shows a connection check only in place of a live work status", () => {
    expect(resolveSidebarDisplayStatus("working", "connected", true)).toBe("checking");
    expect(resolveSidebarDisplayStatus("waiting", "connected", true)).toBe("checking");
    expect(resolveSidebarDisplayStatus("approval", "connected", true)).toBe("approval");
    expect(resolveSidebarDisplayStatus("failed", "connected", true)).toBe("failed");
    expect(resolveSidebarDisplayStatus("working", "offline", true)).toBe("offline");
  });

  it("shows connection state for cached work and preserves requests and failures", () => {
    expect(resolveSidebarDisplayStatus("working", "reconnecting")).toBe("reconnecting");
    expect(resolveSidebarDisplayStatus("waiting", "offline")).toBe("offline");
    expect(resolveSidebarDisplayStatus("working", "connected")).toBe("working");
    expect(resolveSidebarDisplayStatus("approval", "offline")).toBe("approval");
    expect(resolveSidebarDisplayStatus("failed", "offline")).toBe("failed");
    // A lead whose subagents are paused by a usage limit reports away when its computer is offline.
    expect(resolveSidebarDisplayStatus("ready", "offline", false, true)).toBe("offline");
    expect(resolveSidebarDisplayStatus("ready", "reconnecting", false, true)).toBe("reconnecting");
    expect(resolveSidebarDisplayStatus("ready", "connected", true, true)).toBe("checking");
    expect(resolveSidebarDisplayStatus("ready", "connected", false, true)).toBe("ready");
  });

  const runtime = {
    status: "running" as const,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: "2026-03-09T10:00:00.000Z",
  };

  const idle = { hasPendingApprovals: false, hasPendingUserInput: false, runtime: null };

  it("prioritizes approval over a running runtime", () => {
    expect(resolveSidebarThreadStatus({ ...idle, hasPendingApprovals: true, runtime })).toBe(
      "approval",
    );
  });

  it("prioritizes awaiting input over a running runtime, below approval", () => {
    expect(resolveSidebarThreadStatus({ ...idle, hasPendingUserInput: true, runtime })).toBe(
      "input",
    );
    expect(
      resolveSidebarThreadStatus({
        ...idle,
        hasPendingApprovals: true,
        hasPendingUserInput: true,
        runtime,
      }),
    ).toBe("approval");
  });

  it("reports working for running and starting runtimes", () => {
    expect(resolveSidebarThreadStatus({ ...idle, runtime })).toBe("working");
    expect(
      resolveSidebarThreadStatus({
        ...idle,
        runtime: { ...runtime, status: "starting" as const },
      }),
    ).toBe("working");
  });

  it("keeps usage-limit stops Limited and visible until the thread recovers", () => {
    const limited = {
      ...runtime,
      status: "failed" as const,
      lastError: "Plan limit reached",
      lastErrorClass: "usage_limit" as const,
    };
    expect(resolveSidebarThreadStatus({ ...idle, runtime: limited })).toBe("limited");
    expect(
      resolveSidebarThreadStatus({ ...idle, runtime: { ...limited, status: "running" } }),
    ).toBe("working");
    expect(
      resolveSidebarThreadStatus({ ...idle, runtime: { ...limited, status: "completed" } }),
    ).toBe("ready");
    expect(resolveSidebarV2TopStatus({ status: "limited", isUnread: false, isWoke: false })).toBe(
      "limited",
    );
    expect(
      shouldRecedeSidebarThread({
        status: "limited",
        isUnread: false,
        isWoke: false,
        isActive: false,
        isSelected: false,
      }),
    ).toBe(false);
  });

  it("reports failed only while the latest run failed", () => {
    expect(
      resolveSidebarThreadStatus({
        ...idle,
        runtime: { ...runtime, status: "failed" as const, lastError: "boom" },
      }),
    ).toBe("failed");
    expect(
      resolveSidebarThreadStatus({
        ...idle,
        runtime: { ...runtime, status: "completed" as const, lastError: "persisted" },
      }),
    ).toBe("ready");
    expect(
      resolveSidebarThreadStatus({
        ...idle,
        runtime: { ...runtime, status: "idle" as const, lastError: "persisted" },
      }),
    ).toBe("waiting");
  });

  it("defaults to ready with no runtime", () => {
    expect(resolveSidebarThreadStatus(idle)).toBe("ready");
  });

  it("keeps a waiting runtime visible ahead of unread and woke presentation", () => {
    expect(resolveSidebarV2TopStatus({ status: "waiting", isUnread: true, isWoke: true })).toBe(
      "waiting",
    );
  });

  it("keeps Waiting static while Working shows elapsed duration", () => {
    expect(shouldShowSidebarV2Duration("waiting")).toBe(false);
    expect(shouldShowSidebarV2Duration("working")).toBe(true);
  });
});

describe("pullRequestMatchesSearchQuery", () => {
  const branchPullRequest = {
    projectId: ProjectId.make("project"),
    repository: "pingdotgg/t3code",
    number: 123,
    url: "https://github.com/pingdotgg/t3code/pull/123",
  };

  it("matches when every query token appears in the PR's terms", () => {
    expect(pullRequestMatchesSearchQuery({ branchPullRequest }, "123")).toBe(true);
    expect(pullRequestMatchesSearchQuery({ branchPullRequest }, "pingdotgg/t3code #123")).toBe(
      true,
    );
  });

  it("rejects queries with a token the PR does not carry, and blank queries", () => {
    expect(pullRequestMatchesSearchQuery({ branchPullRequest }, "rebase 123")).toBe(false);
    expect(pullRequestMatchesSearchQuery({ branchPullRequest }, "   ")).toBe(false);
  });
});

describe("filterSidebarProjectScopeItems", () => {
  const items = [
    { value: "all", label: "All projects" },
    { value: "alpha", label: "Alpha workspace" },
    { value: "beta", label: "Beta tools" },
  ] as const;
  const filter = (query: string) =>
    filterSidebarProjectScopeItems({
      items,
      query,
      matches: (item, candidate) =>
        item.label.toLocaleLowerCase().includes(candidate.toLocaleLowerCase()),
    });

  it("shows the default row first while the query is empty", () => {
    expect(filter("")).toEqual(items);
    expect(filter("   ")).toEqual(items);
  });

  it("hides the default row while filtering", () => {
    expect(filter("all")).toEqual([]);
  });

  it("returns matching projects in source order and supports no-match results", () => {
    expect(filter("WORK")).toEqual([items[1]]);
    expect(filter("missing")).toEqual([]);
  });
});

describe("reduceSidebarProjectScopeMenuState", () => {
  const queriedOpenState = { open: true, query: "alpha" };

  it("clears the query when the combobox closes through onOpenChange", () => {
    expect(
      reduceSidebarProjectScopeMenuState(queriedOpenState, {
        type: "open-changed",
        open: false,
      }),
    ).toEqual({ open: false, query: "" });
  });

  it("clears the query when project settings closes the combobox", () => {
    expect(
      reduceSidebarProjectScopeMenuState(queriedOpenState, {
        type: "project-settings-opened",
      }),
    ).toEqual({ open: false, query: "" });
  });

  it("keeps the popup open while the query changes", () => {
    expect(
      reduceSidebarProjectScopeMenuState(
        { open: true, query: "" },
        { type: "query-changed", query: "beta" },
      ),
    ).toEqual({ open: true, query: "beta" });
  });
});

describe("resolveWorkingStartedAt", () => {
  const runtime = {
    status: "running" as const,
    providerName: "Codex",
    providerInstanceId: ProviderInstanceId.make("codex"),
    activeRunId: RunId.make("turn-1"),
    lastError: null,
    updatedAt: "2026-03-09T10:02:00.000Z",
  };

  it("uses the running run's start time", () => {
    expect(
      resolveWorkingStartedAt({
        latestRun: makeLatestRun({ completedAt: null }),
        runtime,
      }),
    ).toBe("2026-03-09T10:00:00.000Z");
  });

  it("uses the request time while a run awaits adoption", () => {
    expect(
      resolveWorkingStartedAt({
        latestRun: makeLatestRun({ startedAt: null, completedAt: null }),
        runtime,
      }),
    ).toBe("2026-03-09T10:00:00.000Z");
  });

  it("does not invent a start from activity updates when the newest run completed", () => {
    expect(
      resolveWorkingStartedAt({
        latestRun: makeLatestRun(),
        runtime,
      }),
    ).toBeNull();
  });

  it("skips a malformed startedAt instead of returning it", () => {
    expect(
      resolveWorkingStartedAt({
        latestRun: makeLatestRun({ startedAt: "not-a-date", completedAt: null }),
        runtime,
      }),
    ).toBe("2026-03-09T10:00:00.000Z");
  });

  it.each(["queued", "cancelled"] as const)(
    "shares the detail timer when a newer run is %s",
    (status) => {
      const activityStartedAt = "2026-03-09T10:00:00.000Z";
      const latestRun = {
        ...makeLatestRun(),
        runId: RunId.make("newer-run"),
        status,
        startedAt: null,
        completedAt: status === "queued" ? null : "2026-03-09T10:05:00.000Z",
      };
      for (const updatedAt of ["2026-03-09T10:30:00.000Z", "2026-03-09T10:50:00.000Z"]) {
        const activeRuntime = { ...runtime, updatedAt, activityStartedAt };
        expect(resolveWorkingStartedAt({ latestRun, runtime: activeRuntime })).toBe(
          activityStartedAt,
        );
        expect(deriveActiveWorkStartedAt(latestRun, activeRuntime, updatedAt)).toBe(
          activityStartedAt,
        );
      }
      // A server-owned run without a valid start must not borrow a local dispatch clock.
      expect(
        deriveActiveWorkStartedAt(
          latestRun,
          { ...runtime, activityStartedAt: null },
          "2026-03-09T10:50:00.000Z",
        ),
      ).toBeNull();
    },
  );

  it("returns null with neither a running run nor a runtime", () => {
    expect(resolveWorkingStartedAt({ latestRun: null, runtime: null })).toBeNull();
  });
});

describe("resolveThreadStatusPill", () => {
  const baseThread = {
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    interactionMode: "plan" as const,
    latestRun: null,
    lastVisitedAt: undefined,
    runtime: {
      status: "running" as const,
      providerName: "Codex",
      providerInstanceId: ProviderInstanceId.make("codex"),
      activeRunId: "turn-1" as never,
      lastError: null,
      updatedAt: "2026-03-09T10:00:00.000Z",
    },
  };

  it("shows pending approval before all other statuses", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          hasPendingApprovals: true,
          hasPendingUserInput: true,
        },
      }),
    ).toMatchObject({ label: "Needs approval", pulse: false });
  });

  it("shows awaiting input when plan mode is blocked on user answers", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          hasPendingUserInput: true,
        },
      }),
    ).toMatchObject({ label: "Needs you", pulse: false });
  });

  it("falls back to working when the thread is actively running without blockers", () => {
    expect(
      resolveThreadStatusPill({
        thread: baseThread,
      }),
    ).toMatchObject({ label: "Working", pulse: true });
  });

  it("keeps working while a failed turn is tried again by itself", () => {
    const failed = { ...baseThread.runtime, status: "failed" as const, activeRunId: null };
    expect(resolveThreadStatusPill({ thread: { ...baseThread, runtime: failed } })).toBeNull();
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          runtime: failed,
          latestRun: { ...makeLatestRun(), status: "failed" },
          lastVisitedAt: "2026-03-09T10:04:00.000Z",
        },
      }),
    ).toBeNull();
    expect(
      resolveThreadStatusPill({
        thread: { ...baseThread, runtime: { ...failed, retryAt: "2026-03-09T10:05:00.000Z" } },
      }),
    ).toMatchObject({ label: "Working" });
  });

  // The same shell the phone's chat pill reads (floating-working-status.test.ts).
  const sleepingShell = (currentStep: Record<string, unknown>) =>
    ({
      activityRunStatus: "running",
      pendingRuntimeRequest: null,
      longRunningWork: { monitorCount: 0, backgroundTaskCount: 0, runningSubagentCount: 2 },
      currentStep: {
        itemType: "dynamic_tool",
        detail: "Wait 2100s",
        startedAt: DateTime.makeUnsafe("2026-12-17T20:00:00.000Z"),
        running: true,
        ...currentStep,
      },
    }) as never;

  it("goes calm while the turn only sleeps, and back to working once it does more", () => {
    expect(
      resolveThreadStatusPill({ thread: { ...baseThread, source: sleepingShell({}) } }),
    ).toMatchObject({ label: "Waiting", pulse: false });
    // A newer step, or the sleep ending, is work again.
    for (const step of [
      { itemType: "command_execution", detail: "npm test" },
      { running: false },
    ]) {
      expect(
        resolveThreadStatusPill({ thread: { ...baseThread, source: sleepingShell(step) } }),
      ).toMatchObject({ label: "Working", pulse: true });
    }
    // Approvals and questions keep their own pills while it sleeps.
    expect(
      resolveThreadStatusPill({
        thread: { ...baseThread, hasPendingApprovals: true, source: sleepingShell({}) },
      }),
    ).toMatchObject({ label: "Needs approval" });
  });

  it("shows waiting for an idle thread with pending background tasks", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          pendingBackgroundTasks: [{ taskId: "bg-1", description: "Watch build", kind: "monitor" }],
          runtime: {
            ...baseThread.runtime,
            status: "idle",
            activeRunId: null,
          },
        },
      }),
    ).toMatchObject({
      label: "Waiting",
      colorClass: "text-sidebar-muted-foreground",
      dotClass: "bg-sidebar-muted-foreground",
      pulse: false,
    });
  });

  it("keeps an active turn working when background tasks are also present", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          pendingBackgroundTasks: [{ taskId: "bg-1", description: "sleep 20", kind: "command" }],
        },
      }),
    ).toMatchObject({ label: "Working", pulse: true });
  });

  it("does not show waiting after the background task roster clears", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          pendingBackgroundTasks: [],
          runtime: {
            ...baseThread.runtime,
            status: "idle",
            activeRunId: null,
          },
        },
      }),
    ).toBeNull();
  });

  it("shows plan ready when a settled plan turn has a proposed plan ready for follow-up", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          hasActionableProposedPlan: true,
          latestRun: makeLatestRun(),
          runtime: { ...baseThread.runtime, status: "idle", activeRunId: null },
          pendingBackgroundTasks: [{ taskId: "watch", kind: "monitor" }],
        },
      }),
    ).toMatchObject({ label: "Plan Ready" });
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          hasActionableProposedPlan: true,
          latestRun: makeLatestRun(),
          runtime: {
            ...baseThread.runtime,
            status: "completed",
            activeRunId: null,
          },
        },
      }),
    ).toMatchObject({ label: "Plan Ready", pulse: false });
  });

  it("does not manufacture completed state without a client visit marker", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          latestRun: makeLatestRun(),
          runtime: {
            ...baseThread.runtime,
            status: "completed",
            activeRunId: null,
          },
        },
      }),
    ).toBeNull();
  });

  it("shows completed when there is an unseen completion and no active blocker", () => {
    expect(
      resolveThreadStatusPill({
        thread: {
          ...baseThread,
          interactionMode: "default",
          latestRun: makeLatestRun(),
          lastVisitedAt: "2026-03-09T10:04:00.000Z",
          runtime: {
            ...baseThread.runtime,
            status: "completed",
            activeRunId: null,
          },
        },
      }),
    ).toMatchObject({ label: "Completed", pulse: false });
  });
});

describe("resolveProjectStatusIndicator", () => {
  it("returns null when no threads have a notable status", () => {
    expect(resolveProjectStatusIndicator([null, null])).toBeNull();
  });

  it("surfaces the highest-priority actionable state across project threads", () => {
    expect(
      resolveProjectStatusIndicator([
        {
          label: "Completed",
          colorClass: "text-emerald-600",
          dotClass: "bg-emerald-500",
          pulse: false,
        },
        {
          label: "Needs approval",
          colorClass: "text-amber-600",
          dotClass: "bg-amber-500",
          pulse: false,
        },
        {
          label: "Working",
          colorClass: "text-sky-600",
          dotClass: "bg-sky-500",
          pulse: true,
        },
      ]),
    ).toMatchObject({ label: "Needs approval", dotClass: "bg-amber-500" });
  });

  it("prefers plan-ready over completed when no stronger action is needed", () => {
    expect(
      resolveProjectStatusIndicator([
        {
          label: "Completed",
          colorClass: "text-emerald-600",
          dotClass: "bg-emerald-500",
          pulse: false,
        },
        {
          label: "Plan Ready",
          colorClass: "text-violet-600",
          dotClass: "bg-violet-500",
          pulse: false,
        },
      ]),
    ).toMatchObject({ label: "Plan Ready", dotClass: "bg-violet-500" });
  });

  it("ranks waiting below active work and above plan-ready", () => {
    const waiting = {
      label: "Waiting" as const,
      colorClass: "text-sidebar-muted-foreground",
      dotClass: "bg-sidebar-muted-foreground",
      pulse: false,
    };

    expect(
      resolveProjectStatusIndicator([
        waiting,
        {
          label: "Working",
          colorClass: "text-sky-600",
          dotClass: "bg-sky-500",
          pulse: true,
        },
      ]),
    ).toMatchObject({ label: "Working" });
    expect(
      resolveProjectStatusIndicator([
        {
          label: "Plan Ready",
          colorClass: "text-violet-600",
          dotClass: "bg-violet-500",
          pulse: false,
        },
        waiting,
      ]),
    ).toMatchObject({ label: "Waiting" });
  });
});

function makeProject(overrides: Partial<Project> = {}): Project {
  const { defaultModelSelection, ...rest } = overrides;
  return {
    id: ProjectId.make("project-1"),
    environmentId: localEnvironmentId,
    title: "Project",
    workspaceRoot: "/tmp/project",
    repositoryIdentity: null,
    defaultModelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
      ...defaultModelSelection,
    },
    createdAt: "2026-03-09T10:00:00.000Z",
    updatedAt: "2026-03-09T10:00:00.000Z",
    scripts: [],
    ...rest,
  };
}

function makeThread(overrides: ThreadFixtureOverrides = {}): Thread {
  return makeThreadFixture({
    id: ThreadId.make("thread-1"),
    environmentId: localEnvironmentId,
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
      ...overrides?.modelSelection,
    },
    runtimeMode: DEFAULT_RUNTIME_MODE,
    interactionMode: DEFAULT_INTERACTION_MODE,
    runtime: null,
    messages: [],
    proposedPlans: [],
    createdAt: "2026-03-09T10:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    updatedAt: "2026-03-09T10:00:00.000Z",
    latestRun: null,
    branch: null,
    worktreePath: null,
    ...overrides,
  });
}

describe("getFallbackThreadIdAfterDelete", () => {
  it("returns the top remaining thread in the deleted thread's project sidebar order", () => {
    const fallbackThreadId = getFallbackThreadIdAfterDelete({
      threads: [
        makeThread({
          id: ThreadId.make("thread-oldest"),
          projectId: ProjectId.make("project-1"),
          createdAt: "2026-03-09T10:00:00.000Z",
          messages: [],
        }),
        makeThread({
          id: ThreadId.make("thread-active"),
          projectId: ProjectId.make("project-1"),
          createdAt: "2026-03-09T10:05:00.000Z",
          messages: [],
        }),
        makeThread({
          id: ThreadId.make("thread-newest"),
          projectId: ProjectId.make("project-1"),
          createdAt: "2026-03-09T10:10:00.000Z",
          messages: [],
        }),
        makeThread({
          id: ThreadId.make("thread-other-project"),
          projectId: ProjectId.make("project-2"),
          createdAt: "2026-03-09T10:20:00.000Z",
          messages: [],
        }),
      ],
      deletedThreadId: ThreadId.make("thread-active"),
      sortOrder: "created_at",
      now: "2026-03-10T00:00:00.000Z",
    });

    expect(fallbackThreadId).toBe(ThreadId.make("thread-newest"));
  });

  it("skips other threads being deleted in the same action", () => {
    const fallbackThreadId = getFallbackThreadIdAfterDelete({
      threads: [
        makeThread({
          id: ThreadId.make("thread-active"),
          projectId: ProjectId.make("project-1"),
          createdAt: "2026-03-09T10:05:00.000Z",
          messages: [],
        }),
        makeThread({
          id: ThreadId.make("thread-newest"),
          projectId: ProjectId.make("project-1"),
          createdAt: "2026-03-09T10:10:00.000Z",
          messages: [],
        }),
        makeThread({
          id: ThreadId.make("thread-next"),
          projectId: ProjectId.make("project-1"),
          createdAt: "2026-03-09T10:07:00.000Z",
          messages: [],
        }),
      ],
      deletedThreadId: ThreadId.make("thread-active"),
      deletedThreadIds: new Set([ThreadId.make("thread-active"), ThreadId.make("thread-newest")]),
      sortOrder: "created_at",
      now: "2026-03-10T00:00:00.000Z",
    });

    expect(fallbackThreadId).toBe(ThreadId.make("thread-next"));
  });

  it("does not fall back to a subagent in the deleted chat tree", () => {
    const projectId = ProjectId.make("project-1");
    const rootId = ThreadId.make("thread-root");
    const childId = ThreadId.make("thread-child");
    const grandchildId = ThreadId.make("thread-grandchild");
    const fallbackThreadId = getFallbackThreadIdAfterDelete({
      threads: [
        makeThread({
          id: childId,
          projectId,
          createdAt: "2026-03-09T10:10:00.000Z",
          lineage: {
            rootThreadId: rootId,
            parentThreadId: rootId,
            relationshipToParent: "subagent",
          },
          messages: [],
        }),
        makeThread({
          id: grandchildId,
          projectId,
          createdAt: "2026-03-09T10:09:00.000Z",
          lineage: {
            rootThreadId: rootId,
            parentThreadId: childId,
            relationshipToParent: "subagent",
          },
          messages: [],
        }),
        makeThread({
          id: rootId,
          projectId,
          createdAt: "2026-03-09T10:05:00.000Z",
          messages: [],
        }),
        makeThread({
          id: ThreadId.make("thread-sibling"),
          projectId,
          createdAt: "2026-03-09T10:07:00.000Z",
          messages: [],
        }),
      ],
      deletedThreadId: rootId,
      sortOrder: "created_at",
      now: "2026-03-10T00:00:00.000Z",
    });

    expect(fallbackThreadId).toBe(ThreadId.make("thread-sibling"));
  });

  it("does not fall back to a subagent of another chat", () => {
    const projectId = ProjectId.make("project-1");
    const leadId = ThreadId.make("thread-lead");
    const deletedId = ThreadId.make("thread-deleted");
    const threads = [
      makeThread({ id: leadId, projectId, createdAt: "2026-03-09T10:05:00.000Z", messages: [] }),
      makeThread({ id: deletedId, projectId, createdAt: "2026-03-09T10:07:00.000Z", messages: [] }),
      makeThread({
        id: ThreadId.make("thread-of-lead"),
        projectId,
        createdAt: "2026-03-09T10:10:00.000Z",
        lineage: {
          rootThreadId: leadId,
          parentThreadId: leadId,
          relationshipToParent: "subagent",
        },
        messages: [],
      }),
    ];
    expect(
      getFallbackThreadIdAfterDelete({
        threads,
        deletedThreadId: deletedId,
        sortOrder: "created_at",
        now: "2026-03-10T00:00:00.000Z",
      }),
    ).toBe(leadId);
  });

  it("can fall back to a fork of the deleted chat", () => {
    const projectId = ProjectId.make("project-1");
    const rootId = ThreadId.make("thread-root");
    const forkId = ThreadId.make("thread-fork");
    const fallbackThreadId = getFallbackThreadIdAfterDelete({
      threads: [
        makeThread({
          id: forkId,
          projectId,
          createdAt: "2026-03-09T10:10:00.000Z",
          lineage: {
            rootThreadId: rootId,
            parentThreadId: rootId,
            relationshipToParent: "fork",
          },
          messages: [],
        }),
        makeThread({
          id: rootId,
          projectId,
          createdAt: "2026-03-09T10:05:00.000Z",
          messages: [],
        }),
      ],
      deletedThreadId: rootId,
      sortOrder: "created_at",
      now: "2026-03-10T00:00:00.000Z",
    });

    expect(fallbackThreadId).toBe(forkId);
  });

  it("goes to the newest chat still in the list, not to one put away", () => {
    const deleted = makeThread({ id: ThreadId.make("deleted") });
    const inList = makeThread({
      id: ThreadId.make("in-list"),
      createdAt: "2026-03-09T09:00:00.000Z",
    });
    const awake = makeThread({
      id: ThreadId.make("awake-again"),
      createdAt: "2026-03-09T08:00:00.000Z",
      snoozedUntil: "2026-03-09T12:00:00.000Z",
    });
    const newer = { createdAt: "2026-03-09T11:00:00.000Z" };
    const putAway = [
      makeThread({ ...newer, id: ThreadId.make("settled"), settledOverride: "settled" }),
      makeThread({
        ...newer,
        id: ThreadId.make("snoozed"),
        snoozedUntil: "2026-03-11T00:00:00.000Z",
      }),
      makeThread({
        ...newer,
        id: ThreadId.make("archived"),
        archivedAt: "2026-03-09T12:00:00.000Z",
      }),
    ];
    const after = (threads: ReadonlyArray<Thread>) =>
      getFallbackThreadIdAfterDelete({
        threads: [deleted, ...threads],
        deletedThreadId: deleted.id,
        sortOrder: "created_at",
        now: "2026-03-10T00:00:00.000Z",
      });

    expect(after([...putAway, awake, inList])).toBe(inList.id);
    expect(after([...putAway, awake])).toBe(awake.id);
    expect(after(putAway)).toBeNull();
  });
});
describe("sortProjectsForSidebar", () => {
  it("sorts projects by the most recent user message across their threads", () => {
    const projects = [
      makeProject({ id: ProjectId.make("project-1"), title: "Older project" }),
      makeProject({ id: ProjectId.make("project-2"), title: "Newer project" }),
    ];
    const threads = [
      makeThread({
        projectId: ProjectId.make("project-1"),
        updatedAt: "2026-03-09T10:20:00.000Z",
        messages: [
          {
            id: "message-1" as never,
            role: "user",
            text: "older project user message",
            runId: null,
            createdAt: "2026-03-09T10:01:00.000Z",
            updatedAt: "2026-03-09T10:01:00.000Z",
            streaming: false,
          },
        ],
      }),
      makeThread({
        id: ThreadId.make("thread-2"),
        projectId: ProjectId.make("project-2"),
        updatedAt: "2026-03-09T10:05:00.000Z",
        messages: [
          {
            id: "message-2" as never,
            role: "user",
            text: "newer project user message",
            runId: null,
            createdAt: "2026-03-09T10:05:00.000Z",
            updatedAt: "2026-03-09T10:05:00.000Z",
            streaming: false,
          },
        ],
      }),
    ];

    const sorted = sortProjectsForSidebar(projects, threads, "updated_at");

    expect(sorted.map((project) => project.id)).toEqual([
      ProjectId.make("project-2"),
      ProjectId.make("project-1"),
    ]);
  });

  it("falls back to project timestamps when a project has no threads", () => {
    const sorted = sortProjectsForSidebar(
      [
        makeProject({
          id: ProjectId.make("project-1"),
          title: "Older project",
          updatedAt: "2026-03-09T10:01:00.000Z",
        }),
        makeProject({
          id: ProjectId.make("project-2"),
          title: "Newer project",
          updatedAt: "2026-03-09T10:05:00.000Z",
        }),
      ],
      [],
      "updated_at",
    );

    expect(sorted.map((project) => project.id)).toEqual([
      ProjectId.make("project-2"),
      ProjectId.make("project-1"),
    ]);
  });

  it("falls back to name and id ordering when projects have no sortable timestamps", () => {
    const sorted = sortProjectsForSidebar(
      [
        makeProject({
          id: ProjectId.make("project-2"),
          title: "Beta",
          createdAt: "invalid-created-at" as never,
          updatedAt: "invalid-updated-at" as never,
        }),
        makeProject({
          id: ProjectId.make("project-1"),
          title: "Alpha",
          createdAt: "invalid-created-at" as never,
          updatedAt: "invalid-updated-at" as never,
        }),
      ],
      [],
      "updated_at",
    );

    expect(sorted.map((project) => project.id)).toEqual([
      ProjectId.make("project-1"),
      ProjectId.make("project-2"),
    ]);
  });

  it("preserves manual project ordering", () => {
    const projects = [
      makeProject({ id: ProjectId.make("project-2"), title: "Second" }),
      makeProject({ id: ProjectId.make("project-1"), title: "First" }),
    ];

    const sorted = sortProjectsForSidebar(projects, [], "manual");

    expect(sorted.map((project) => project.id)).toEqual([
      ProjectId.make("project-2"),
      ProjectId.make("project-1"),
    ]);
  });

  it("ignores archived threads when sorting projects", () => {
    const sorted = sortProjectsForSidebar(
      [
        makeProject({
          id: ProjectId.make("project-1"),
          title: "Visible project",
          updatedAt: "2026-03-09T10:01:00.000Z",
        }),
        makeProject({
          id: ProjectId.make("project-2"),
          title: "Archived-only project",
          updatedAt: "2026-03-09T10:00:00.000Z",
        }),
      ],
      [
        makeThread({
          id: ThreadId.make("thread-visible"),
          projectId: ProjectId.make("project-1"),
          updatedAt: "2026-03-09T10:02:00.000Z",
          archivedAt: null,
        }),
        makeThread({
          id: ThreadId.make("thread-archived"),
          projectId: ProjectId.make("project-2"),
          updatedAt: "2026-03-09T10:10:00.000Z",
          archivedAt: "2026-03-09T10:11:00.000Z",
        }),
      ].filter((thread) => thread.archivedAt === null),
      "updated_at",
    );

    expect(sorted.map((project) => project.id)).toEqual([
      ProjectId.make("project-1"),
      ProjectId.make("project-2"),
    ]);
  });

  it.each(["updated_at", "created_at"] as const)(
    "matches the per-comparison %s order on a shuffled list with ties",
    (sortOrder) => {
      const minute = (value: number) => `2026-03-09T10:0${value}:00.000Z`;
      // (index * 7) % 24 scrambles the input order. Titles repeat, and
      // projects 16-23 have no threads, so they use their own stamps.
      const projects = Array.from({ length: 24 }, (_, index) => {
        const n = (index * 7) % 24;
        return makeProject({
          id: ProjectId.make(`project-${n}`),
          title: n % 2 === 0 ? "Alpha" : "Beta",
          createdAt: minute(n % 3),
          updatedAt: n % 5 === 0 ? "invalid" : minute(n % 2),
        });
      });
      const threads = Array.from({ length: 48 }, (_, n) => ({
        projectId: ProjectId.make(`project-${n % 16}`),
        createdAt: minute(n % 6),
        updatedAt: minute(n % 3),
        latestUserMessageAt: n % 4 === 0 ? null : minute(n % 5),
      }));
      // The comparator this sort replaced: it walked each project's threads
      // on every call.
      const timestamp = (project: Project) =>
        getProjectSortTimestamp(
          project,
          threads.filter((thread) => thread.projectId === project.id),
          sortOrder,
        );
      const expected = projects.toSorted((left, right) => {
        const rightTimestamp = timestamp(right);
        const leftTimestamp = timestamp(left);
        const byTimestamp =
          rightTimestamp === leftTimestamp ? 0 : rightTimestamp > leftTimestamp ? 1 : -1;
        return (
          byTimestamp || left.title.localeCompare(right.title) || left.id.localeCompare(right.id)
        );
      });

      expect(sortProjectsForSidebar(projects, threads, sortOrder)).toEqual(expected);
    },
  );

  it("returns the project timestamp when no threads are present", () => {
    const timestamp = getProjectSortTimestamp(
      makeProject({ updatedAt: "2026-03-09T10:10:00.000Z" }),
      [],
      "updated_at",
    );

    expect(timestamp).toBe(Date.parse("2026-03-09T10:10:00.000Z"));
  });
});

describe("sortScopedProjectsForSidebar", () => {
  it("keeps identical project ids in different environments separate", () => {
    const remoteEnvironmentId = EnvironmentId.make("environment-remote");
    const sharedProjectId = ProjectId.make("shared-project");
    const projects = [
      makeProject({
        environmentId: localEnvironmentId,
        id: sharedProjectId,
        title: "Local project",
      }),
      makeProject({
        environmentId: remoteEnvironmentId,
        id: sharedProjectId,
        title: "Remote project",
      }),
    ];
    const threads = [
      makeThread({
        environmentId: localEnvironmentId,
        projectId: sharedProjectId,
        updatedAt: "2026-03-09T10:02:00.000Z",
      }),
      makeThread({
        environmentId: remoteEnvironmentId,
        projectId: sharedProjectId,
        updatedAt: "2026-03-09T10:10:00.000Z",
      }),
    ];

    const sorted = sortScopedProjectsForSidebar(projects, threads, "updated_at");

    expect(sorted.map((project) => project.title)).toEqual(["Remote project", "Local project"]);
  });

  it("does not use archived threads as project activity", () => {
    const projects = [
      makeProject({
        id: ProjectId.make("project-visible"),
        title: "Visible project",
        updatedAt: "2026-03-09T10:01:00.000Z",
      }),
      makeProject({
        id: ProjectId.make("project-archived"),
        title: "Archived-only project",
        updatedAt: "2026-03-09T10:00:00.000Z",
      }),
    ];
    const threads = [
      makeThread({
        id: ThreadId.make("thread-visible"),
        projectId: ProjectId.make("project-visible"),
        updatedAt: "2026-03-09T10:02:00.000Z",
      }),
      makeThread({
        id: ThreadId.make("thread-archived"),
        projectId: ProjectId.make("project-archived"),
        updatedAt: "2026-03-09T10:10:00.000Z",
        archivedAt: "2026-03-09T10:11:00.000Z",
      }),
    ];

    const sorted = sortScopedProjectsForSidebar(projects, threads, "updated_at");

    expect(sorted.map((project) => project.title)).toEqual([
      "Visible project",
      "Archived-only project",
    ]);
  });
});

describe("sortLogicalProjectsForSidebar", () => {
  it("uses saved order only in manual mode and activity order otherwise", () => {
    const olderProjectId = ProjectId.make("project-older");
    const newerProjectId = ProjectId.make("project-newer");
    const projects = [
      {
        ...makeProject({ id: olderProjectId, title: "Older project" }),
        projectKey: "logical-older",
        memberProjectRefs: [{ environmentId: localEnvironmentId, projectId: olderProjectId }],
      },
      {
        ...makeProject({ id: newerProjectId, title: "Newer project" }),
        projectKey: "logical-newer",
        memberProjectRefs: [{ environmentId: localEnvironmentId, projectId: newerProjectId }],
      },
    ];
    const threads = [
      makeThread({
        projectId: olderProjectId,
        updatedAt: "2026-03-09T10:01:00.000Z",
      }),
      makeThread({
        id: ThreadId.make("thread-newer"),
        projectId: newerProjectId,
        updatedAt: "2026-03-09T10:05:00.000Z",
      }),
    ];

    expect(sortLogicalProjectsForSidebar(projects, threads, "manual")).toEqual(projects);
    expect(
      sortLogicalProjectsForSidebar(projects, threads, "updated_at").map(
        (project) => project.projectKey,
      ),
    ).toEqual(["logical-newer", "logical-older"]);
  });
});

describe("sortSidebarV2ProjectGroups", () => {
  it("does not let a hidden subagent thread reorder projects", () => {
    const olderProjectId = ProjectId.make("project-older");
    const newerProjectId = ProjectId.make("project-newer");
    const olderRootThreadId = ThreadId.make("thread-older-root");
    const projects = [
      {
        ...makeProject({ id: olderProjectId, title: "A older project" }),
        projectKey: "logical-older",
        memberProjectRefs: [{ environmentId: localEnvironmentId, projectId: olderProjectId }],
      },
      {
        ...makeProject({ id: newerProjectId, title: "Z newer project" }),
        projectKey: "logical-newer",
        memberProjectRefs: [{ environmentId: localEnvironmentId, projectId: newerProjectId }],
      },
    ];
    const threads = [
      makeThread({
        id: olderRootThreadId,
        projectId: olderProjectId,
        updatedAt: "2026-03-09T10:01:00.000Z",
      }),
      makeThread({
        id: ThreadId.make("thread-newer-root"),
        projectId: newerProjectId,
        updatedAt: "2026-03-09T10:05:00.000Z",
      }),
      makeThread({
        id: ThreadId.make("thread-hidden-subagent"),
        projectId: olderProjectId,
        updatedAt: "2026-03-09T10:10:00.000Z",
        lineage: {
          rootThreadId: olderRootThreadId,
          parentThreadId: olderRootThreadId,
          relationshipToParent: "subagent",
        },
      }),
    ];

    expect(
      sortSidebarV2ProjectGroups(projects, threads, "updated_at").map(
        (project) => project.projectKey,
      ),
    ).toEqual(["logical-newer", "logical-older"]);
  });
});

describe("resolveThreadLastVisitedAt", () => {
  it("uses the local watermark when the server does not track visits", () => {
    expect(resolveThreadLastVisitedAt(undefined, "2026-07-30T10:00:00.000Z")).toBe(
      "2026-07-30T10:00:00.000Z",
    );
    expect(resolveThreadLastVisitedAt(undefined, undefined)).toBeUndefined();
  });

  it("keeps the server watermark authoritative when visited tracking exists", () => {
    // A rewound server value (mark-unread) must win even over a newer local
    // watermark left behind by earlier viewing on this device.
    expect(resolveThreadLastVisitedAt("2026-07-30T10:00:00.000Z", "2026-07-30T10:00:05.000Z")).toBe(
      "2026-07-30T10:00:00.000Z",
    );
    expect(resolveThreadLastVisitedAt("2026-07-30T10:00:00.000Z", undefined)).toBe(
      "2026-07-30T10:00:00.000Z",
    );
  });

  it("treats an explicit server-side null as never visited", () => {
    expect(resolveThreadLastVisitedAt(null, "2026-07-30T10:00:00.000Z")).toBeUndefined();
  });
});

describe("pinOrderKeyBetween", () => {
  it("produces keys that sort between their bounds", () => {
    const middle = pinOrderKeyBetween(null, null)!;
    const top = pinOrderKeyBetween(null, middle)!;
    const bottom = pinOrderKeyBetween(middle, null)!;
    expect(top < middle).toBe(true);
    expect(middle < bottom).toBe(true);

    const between = pinOrderKeyBetween(top, middle)!;
    expect(top < between && between < middle).toBe(true);
  });

  it("extends into new digits when bounds are adjacent", () => {
    const key = pinOrderKeyBetween("g", "h")!;
    expect("g" < key && key < "h").toBe(true);
  });

  it("stays strictly ordered under repeated top insertion", () => {
    // Every new pin lands at the head of the arranged run; keys must keep
    // sorting before the previous head without ever bottoming out.
    let head: string | null = null;
    const keys: string[] = [];
    for (let i = 0; i < 100; i += 1) {
      const key: string = pinOrderKeyBetween(null, head)!;
      expect(key).not.toBeNull();
      if (head !== null) expect(key < head).toBe(true);
      keys.push(key);
      head = key;
    }
    expect(new Set(keys).size).toBe(100);
  });

  it("stays strictly ordered under repeated middle insertion", () => {
    let low = pinOrderKeyBetween(null, null)!;
    let high = pinOrderKeyBetween(low, null)!;
    for (let i = 0; i < 100; i += 1) {
      const key: string = pinOrderKeyBetween(low, high)!;
      expect(low < key && key < high).toBe(true);
      if (i % 2 === 0) low = key;
      else high = key;
    }
  });

  it("returns null for corrupt or out-of-order bounds instead of throwing", () => {
    expect(pinOrderKeyBetween("z", "a")).toBeNull();
    expect(pinOrderKeyBetween("A!", null)).toBeNull();
    expect(pinOrderKeyBetween(null, "ma")).toBeNull();
    expect(pinOrderKeyBetween("m", "m")).toBeNull();
  });
});

describe("sortPinnedThreadsForSidebar", () => {
  const pinnable = (input: { id: string; createdAt: string; pinOrderKey?: string | null }) => ({
    id: input.id,
    createdAt: input.createdAt,
    pinOrderKey: input.pinOrderKey ?? null,
  });

  it("sorts keyed threads by key ahead of keyless threads in creation order", () => {
    const sorted = sortPinnedThreadsForSidebar([
      pinnable({ id: "keyless-old", createdAt: "2026-03-09T08:00:00.000Z" }),
      pinnable({ id: "second", createdAt: "2026-03-09T09:00:00.000Z", pinOrderKey: "t" }),
      pinnable({ id: "keyless-new", createdAt: "2026-03-09T12:00:00.000Z" }),
      pinnable({ id: "first", createdAt: "2026-03-09T07:00:00.000Z", pinOrderKey: "g" }),
    ]);

    expect(sorted.map((thread) => thread.id)).toEqual([
      "first",
      "second",
      "keyless-new",
      "keyless-old",
    ]);
  });

  it("breaks equal keys by id so raced writes render identically everywhere", () => {
    const sorted = sortPinnedThreadsForSidebar([
      pinnable({ id: "b", createdAt: "2026-03-09T10:00:00.000Z", pinOrderKey: "m" }),
      pinnable({ id: "a", createdAt: "2026-03-09T11:00:00.000Z", pinOrderKey: "m" }),
    ]);

    expect(sorted.map((thread) => thread.id)).toEqual(["a", "b"]);
  });
});

describe("resolveSidebarSweepKeys", () => {
  const ordered = ["a", "b", "c", "d", "blocked"];
  const canSettle = (key: string) => key !== "blocked";

  it("covers every row between the pressed row and the pointer, in either direction", () => {
    expect(resolveSidebarSweepKeys(ordered, "b", "b", canSettle)).toEqual(["b"]);
    expect(resolveSidebarSweepKeys(ordered, "b", "d", canSettle)).toEqual(["b", "c", "d"]);
    expect(resolveSidebarSweepKeys(ordered, "d", "a", canSettle)).toEqual(["a", "b", "c", "d"]);
  });

  it("leaves out rows that cannot settle and rows that left the list", () => {
    expect(resolveSidebarSweepKeys(ordered, "c", "blocked", canSettle)).toEqual(["c", "d"]);
    expect(resolveSidebarSweepKeys(ordered, "gone", "a", canSettle)).toEqual([]);
  });
});

describe("navigation after parking a thread", () => {
  it.each([
    ["settle", "settled", null, "thread", true],
    ["settle", "active", null, "thread", false],
    ["settle", "settled", null, "other-thread", false],
    ["snooze", null, "2099-01-01T00:00:00.000Z", "thread", true],
    ["snooze", null, null, "thread", false],
    ["snooze", null, "2026-09-12T09:00:00.000Z", "thread", false],
    // A chat waiting on the user still moves to Snoozed: snooze only moves it down and mutes it.
    ["snooze", null, "2099-01-01T00:00:00.000Z", "thread", true, true],
    ["snooze", null, "2099-01-01T00:00:00.000Z", "other-thread", false],
  ] as const)(
    "%s with state %s / %s on %s navigates: %s",
    (
      action,
      settledOverride,
      snoozedUntil,
      currentThreadKey,
      expected,
      hasPendingApprovals: boolean = false,
    ) => {
      expect(
        shouldNavigateAfterThreadPark({
          threadKey: "thread",
          currentThreadKey,
          action,
          now: "2026-09-12T10:00:00.000Z",
          thread: {
            settledOverride,
            snoozedUntil,
            snoozedAt: null,
            session: null,
            latestTurn: null,
            hasPendingApprovals,
            hasPendingUserInput: false,
          },
        }),
      ).toBe(expected);
    },
  );
});

describe("nextThreadKeyAfterPark", () => {
  const next = (besideKey: string | null, putAway: readonly string[] = []) =>
    nextThreadKeyAfterPark({
      orderedKeys: ["a", "b", "c", "d"],
      parkedKey: "c",
      besideKey,
      isPutAway: (key) => putAway.includes(key),
    });

  it("goes to the next row that is still open, and from the top again after the last", () => {
    expect(next(null)).toBe("d");
    expect(next(null, ["d"])).toBe("a");
    expect(next(null, ["a", "b", "d"])).toBeNull();
  });

  it("goes to the chat beside it in split view, unless that is put away as well", () => {
    expect(next("b")).toBe("b");
    expect(next("subagent-in-no-list")).toBe("subagent-in-no-list");
    expect(next("b", ["b"])).toBe("d");
  });
});

describe("unseen completion with background work", () => {
  it.each([
    { kind: "command", status: "ready", topStatus: "done", receded: false, pill: "Completed" },
    { kind: "monitor", status: "waiting", topStatus: "waiting", receded: true, pill: "Waiting" },
  ] as const)("presents a completed thread with a $kind roster", (expected) => {
    const thread = presentThreadShell(localEnvironmentId, {
      ...makeThreadFixture().source,
      latestRunId: RunId.make("run-background-completion"),
      status: "completed",
      latestRunCompletedAt: DateTime.makeUnsafe("2026-06-20T01:00:00.000Z"),
      lastVisitedAt: DateTime.makeUnsafe("2026-06-20T00:59:00.000Z"),
      pendingBackgroundTasks: [{ taskId: "background-work", kind: expected.kind }],
    });
    const status = resolveSidebarThreadStatus(thread);
    const isUnread = hasUnseenCompletion(thread);

    expect(isUnread).toBe(true);
    expect(status).toBe(expected.status);
    expect(resolveSidebarV2TopStatus({ status, isUnread, isWoke: false })).toBe(expected.topStatus);
    expect(
      shouldRecedeSidebarThread({
        status,
        isUnread,
        isWoke: false,
        isActive: false,
        isSelected: false,
      }),
    ).toBe(expected.receded);
    expect(isSidebarThreadWorking(thread)).toBe(expected.receded);
    expect(resolveThreadStatusPill({ thread })).toMatchObject({ label: expected.pill });
  });
});

describe("Working shelf (beta)", () => {
  const runtime = {
    status: "running" as const,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: "2026-03-09T10:00:00.000Z",
  };
  const backgroundTask = { taskId: "bg-1", description: "Watch build", kind: "monitor" as const };
  const idle = {
    hasActionableProposedPlan: false,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    interactionMode: "default" as const,
    latestRun: makeLatestRun(),
    runtime: null,
  };
  // Stopped with background tasks still open: V2's "waiting" sidebar status.
  const waiting = {
    ...idle,
    runtime: { ...runtime, status: "idle" as const },
    pendingBackgroundTasks: [backgroundTask],
  };

  it("folds away running threads and threads waiting on background work only", () => {
    expect(isSidebarThreadWorking({ ...idle, runtime })).toBe(true);
    expect(isSidebarThreadWorking(waiting)).toBe(true);
    expect(isSidebarThreadWorking(idle)).toBe(false);
    expect(isSidebarThreadWorking({ ...idle, runtime, hasPendingApprovals: true })).toBe(false);
    expect(isSidebarThreadWorking({ ...idle, runtime, hasPendingUserInput: true })).toBe(false);
    expect(
      isSidebarThreadWorking({
        ...waiting,
        runtime: { ...runtime, status: "failed" as const, lastError: "boom" },
      }),
    ).toBe(false);
    expect(
      isSidebarThreadWorking({
        ...idle,
        runtime: { ...runtime, status: "failed", retryAt: "2026-03-09T10:05:00.000Z" },
      }),
    ).toBe(true);
  });

  it("keeps a ready plan in the inbox while background work runs", () => {
    expect(
      isSidebarThreadWorking({
        ...waiting,
        interactionMode: "plan",
        hasActionableProposedPlan: true,
      }),
    ).toBe(false);
  });

  describe("sortInboxThreadsByReturn", () => {
    const thread = (
      id: string,
      input: { createdAt: string; completedAt?: string | null; unsettledAt?: string },
    ) => ({
      id: ThreadId.make(id),
      environmentId: localEnvironmentId,
      createdAt: input.createdAt,
      unsettledAt: input.unsettledAt ?? null,
      latestRun:
        input.completedAt === undefined
          ? null
          : { ...makeLatestRun({ completedAt: input.completedAt }), requestedAt: input.createdAt },
    });

    it("puts the thread that finished last on top, whatever its age", () => {
      const sorted = sortInboxThreadsByReturn([
        thread("new", { createdAt: "2026-03-09T11:00:00.000Z" }),
        thread("old-finished-now", {
          createdAt: "2026-03-01T09:00:00.000Z",
          completedAt: "2026-03-09T12:00:00.000Z",
        }),
        thread("reopened", {
          createdAt: "2026-03-02T09:00:00.000Z",
          unsettledAt: "2026-03-09T11:30:00.000Z",
        }),
      ]);
      expect(sorted.map((entry) => entry.id)).toEqual(["old-finished-now", "reopened", "new"]);
    });

    it("counts a return the server does not stamp, like an approval request", () => {
      const waiting = thread("asks-approval", {
        createdAt: "2026-03-09T09:00:00.000Z",
        completedAt: null,
      });
      const finished = thread("finished", {
        createdAt: "2026-03-09T09:30:00.000Z",
        completedAt: "2026-03-09T11:00:00.000Z",
      });
      expect(sortInboxThreadsByReturn([finished, waiting]).map((entry) => entry.id)).toEqual([
        "finished",
        "asks-approval",
      ]);
      expect(
        sortInboxThreadsByReturn([finished, waiting], (entry) =>
          entry === waiting ? Date.parse("2026-03-09T11:05:00.000Z") : undefined,
        ).map((entry) => entry.id),
      ).toEqual(["asks-approval", "finished"]);
    });
  });

  describe("dragging", () => {
    const marker = (name: SidebarListMarker): SidebarListItem => ({ kind: "marker", marker: name });
    const row = (key: string, section: SidebarSection): SidebarListItem => ({
      kind: "thread",
      key,
      section,
    });
    // Pinned p1 | Active a1 a2 | Working w1 | Settled s1
    const items: readonly SidebarListItem[] = [
      marker("pinned-header"),
      row("p1", "pinned"),
      marker("pinned-divider"),
      row("a1", "active"),
      row("a2", "active"),
      marker("working-header"),
      row("w1", "working"),
      marker("settled-header"),
      row("s1", "settled"),
    ];

    it("never drops into the Working shelf, and keeps it out of the inbox order", () => {
      expect(resolveSidebarDropTarget(items, "a1", "w1")).toBeNull();
      expect(resolveSidebarDropTarget(items, "p1", "a2")).toEqual({
        section: "active",
        pinnedOrder: [],
        activeOrder: ["a1", "a2", "p1"],
      });
      expect(resolveSidebarDropVerb("active", "working")).toBeNull();
    });

    it("arranges the rows it can write when another row's server cannot store an order", () => {
      // None of the rows has a key yet, so the drop needs keys for its
      // neighbors too. "offline" sits on a server that cannot take them.
      const plan = planSidebarThreadDrop({
        activeKey: "a2",
        activeSection: "active",
        target: {
          section: "active",
          pinnedOrder: [],
          activeOrder: ["offline", "a2", "a1"],
        },
        pinnedOrder: [],
        pinnedKeysById: new Map(),
        activeOrder: ["offline", "a1", "a2"],
        activeKeysById: new Map([
          ["offline", null],
          ["a1", null],
          ["a2", null],
        ]),
        activeReorderableKeys: new Set(["a1", "a2"]),
      });
      expect(plan.kind).toBe("move-active");
      if (plan.kind !== "move-active") return;
      expect(plan.assignments.map(({ id }) => id)).toEqual(["a2", "a1"]);
      const [a2, a1] = plan.assignments.map(({ orderKey }) => orderKey);
      expect(a2! < a1!).toBe(true);

      // A keyed row on that server still sorts by its key, so it stays a bound.
      const above = planSidebarThreadDrop({
        activeKey: "a2",
        activeSection: "active",
        target: { section: "active", pinnedOrder: [], activeOrder: ["a2", "offline"] },
        pinnedOrder: [],
        pinnedKeysById: new Map(),
        activeOrder: ["offline", "a2"],
        activeKeysById: new Map([
          ["offline", "m"],
          ["a2", "t"],
        ]),
        activeReorderableKeys: new Set(["a2"]),
      });
      expect(above.kind === "move-active" && above.assignments[0]!.orderKey < "m").toBe(true);
    });

    it("only changes lifecycle when the inbox is time-ordered", () => {
      const base = {
        pinnedOrder: ["p1"],
        pinnedKeysById: new Map([["p1", "m"]]),
        activeOrder: ["a1", "a2"],
        activeKeysById: new Map([
          ["a1", "f"],
          ["a2", "t"],
        ]),
        activeTimeOrdered: true,
      };
      expect(
        planSidebarThreadDrop({
          ...base,
          activeKey: "a1",
          activeSection: "active",
          target: { section: "active", pinnedOrder: ["p1"], activeOrder: ["a2", "a1"] },
        }),
      ).toEqual({ kind: "none" });
      expect(
        planSidebarThreadDrop({
          ...base,
          activeKey: "p1",
          activeSection: "pinned",
          target: { section: "active", pinnedOrder: [], activeOrder: ["a1", "p1", "a2"] },
        }),
      ).toEqual({
        kind: "move-active",
        order: null,
        assignments: [],
        unpin: true,
        unsettle: false,
        unsnooze: false,
      });
    });
  });
});

describe("sortSidebarSessions", () => {
  const session = (
    id: string,
    overrides: Partial<Parameters<typeof sortSidebarSessions>[0][number]> = {},
  ) => ({
    id: ThreadId.make(id),
    environmentId: localEnvironmentId,
    createdAt: "2026-03-09T09:00:00.000Z",
    updatedAt: "2026-03-09T09:00:00.000Z",
    latestUserMessageAt: null,
    latestRun: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    pendingSubagentRequest: null,
    runtime: null,
    ...overrides,
  });
  const running = {
    status: "running" as const,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerName: "Codex",
    lastError: null,
    updatedAt: "2026-03-09T10:00:00.000Z",
  };

  it("lists threads with a turn in flight first, then the rest newest activity first", () => {
    const sorted = sortSidebarSessions([
      session("old", { latestUserMessageAt: "2026-03-09T10:00:00.000Z" }),
      session("working", { runtime: running }),
      session("recent", { latestRun: makeLatestRun({ completedAt: "2026-03-09T12:00:00.000Z" }) }),
      session("approval", { hasPendingApprovals: true }),
      session("untouched"),
    ]);

    expect(sorted.map((thread) => thread.id)).toEqual([
      "approval",
      "working",
      "recent",
      "old",
      "untouched",
    ]);
  });

  it("lists chats waiting on you above long-running work", () => {
    const sorted = sortSidebarSessions([
      session("working-new", {
        latestUserMessageAt: "2026-03-09T12:00:00.000Z",
        runtime: running,
      }),
      session("asked-old", {
        latestUserMessageAt: "2026-03-09T09:30:00.000Z",
        hasPendingUserInput: true,
      }),
      session("finished-unread", {
        latestRun: makeLatestRun({ completedAt: "2026-03-09T11:00:00.000Z" }),
        lastVisitedAt: "2026-03-09T10:00:00.000Z",
      }),
      session("finished-read", {
        latestRun: makeLatestRun({ completedAt: "2026-03-09T11:30:00.000Z" }),
        lastVisitedAt: "2026-03-09T11:45:00.000Z",
      }),
    ]);

    expect(sorted.map((thread) => thread.id)).toEqual([
      "finished-unread",
      "asked-old",
      "working-new",
      "finished-read",
    ]);
  });

  it("falls back to the last update for threads without messages or runs", () => {
    expect(
      sortSidebarSessions([
        session("a", { updatedAt: "2026-03-09T09:00:00.000Z" }),
        session("b", { updatedAt: "2026-03-09T11:00:00.000Z" }),
      ]).map((thread) => thread.id),
    ).toEqual(["b", "a"]);
  });

  it("folds quiet settled threads into the Settled shelf, never busy ones", () => {
    const shelfInput = (
      overrides: Partial<Parameters<typeof belongsInSidebarSettledShelf>[0]> = {},
    ): Parameters<typeof belongsInSidebarSettledShelf>[0] => ({
      settledOverride: "settled",
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      pendingSubagentRequest: null,
      runtime: null,
      ...overrides,
    });
    expect(belongsInSidebarSettledShelf(shelfInput(), true)).toBe(true);
    expect(belongsInSidebarSettledShelf(shelfInput({ runtime: running }), true)).toBe(false);
    expect(
      belongsInSidebarSettledShelf(
        shelfInput({ runtime: { ...running, status: "idle", activeRunId: null } }),
        true,
      ),
    ).toBe(false);
    expect(belongsInSidebarSettledShelf(shelfInput({ hasPendingApprovals: true }), true)).toBe(
      false,
    );
    expect(belongsInSidebarSettledShelf(shelfInput({ settledOverride: "active" }), true)).toBe(
      false,
    );
    // Servers without settlement can't un-settle, so nothing parks there.
    expect(belongsInSidebarSettledShelf(shelfInput(), false)).toBe(false);
  });

  it("labels each row with the timestamp it sorts by", () => {
    // A long run that finished after a later, quicker thread's message: the
    // row sorts by the finish, so its time label must read the finish too.
    const longRun = session("long", {
      latestUserMessageAt: "2026-03-09T10:00:00.000Z",
      latestRun: makeLatestRun({ completedAt: "2026-03-09T11:30:00.000Z" }),
    });
    const quick = session("quick", {
      latestUserMessageAt: "2026-03-09T11:00:00.000Z",
      latestRun: makeLatestRun({ completedAt: "2026-03-09T11:01:00.000Z" }),
    });

    expect(sortSidebarSessions([quick, longRun]).map((thread) => thread.id)).toEqual([
      "long",
      "quick",
    ]);
    expect(sidebarSessionActivityAt(longRun)).toBe("2026-03-09T11:30:00.000Z");
    expect(sidebarSessionActivityAt(quick)).toBe("2026-03-09T11:01:00.000Z");
    expect(sidebarSessionActivityAt(session("untouched"))).toBe("2026-03-09T09:00:00.000Z");
    expect(
      sidebarSessionActivityAt(session("broken", { updatedAt: "nope", createdAt: "nope" })),
    ).toBeNull();
  });

  it("brings a reopened chat to the top and dates its row from the reopening", () => {
    const reopenedAt = "2026-03-09T13:00:00.000Z";
    const reopened = session("reopened", {
      latestUserMessageAt: "2026-03-09T10:00:00.000Z",
      unsettledAt: reopenedAt,
    });
    const recent = session("recent", { latestUserMessageAt: "2026-03-09T12:00:00.000Z" });

    expect(sortSidebarSessions([recent, reopened]).map((thread) => thread.id)).toEqual([
      "reopened",
      "recent",
    ]);
    expect(sidebarSessionActivityAt(reopened)).toBe(reopenedAt);
  });

  it("sorts a held chat with working chats and leaves a dev server ready", () => {
    const held = session("waiting", {
      latestUserMessageAt: "2026-03-09T10:00:00.000Z",
      runtime: { ...running, status: "idle", activeRunId: null },
    });
    const working = session("working", {
      latestUserMessageAt: "2026-03-09T11:00:00.000Z",
      runtime: running,
    });
    const recent = session("recent", {
      latestUserMessageAt: "2026-03-09T12:00:00.000Z",
      runtime: { ...running, status: "completed", activeRunId: null },
    });
    const devServer = session("dev-server", {
      latestUserMessageAt: "2026-03-09T08:00:00.000Z",
      runtime: { ...running, status: "completed", activeRunId: null },
    });

    expect(resolveSidebarThreadStatus(held)).toBe("waiting");
    expect(resolveSidebarThreadStatus(recent)).toBe("ready");
    expect(
      sortSidebarSessions([recent, held, working, devServer]).map((thread) => thread.id),
    ).toEqual(["working", "waiting", "recent", "dev-server"]);
  });

  it("moves a finished chat up only once it has stayed finished", () => {
    const working = session("working", {
      latestUserMessageAt: "2026-03-09T11:00:00.000Z",
      runtime: running,
    });
    const finished = session("finished", {
      latestUserMessageAt: "2026-03-09T10:00:00.000Z",
      latestRun: makeLatestRun({ completedAt: "2026-03-09T12:00:00.000Z" }),
      lastVisitedAt: "2026-03-09T10:00:00.000Z",
    });
    const order = (now: string) =>
      sortSidebarSessions([working, finished], { nowMs: Date.parse(now) }).map(
        (thread) => thread.id,
      );

    // A turn that may start again in a moment keeps the place it had while working.
    expect(order("2026-03-09T12:01:00.000Z")).toEqual(["working", "finished"]);
    expect(sidebarSessionNeedsYou(finished, Date.parse("2026-03-09T12:01:00.000Z"))).toBe(false);
    expect(order("2026-03-09T12:02:00.000Z")).toEqual(["finished", "working"]);
    // A question never waits.
    expect(
      sortSidebarSessions([working, { ...finished, hasPendingUserInput: true }], {
        nowMs: Date.parse("2026-03-09T12:00:30.000Z"),
      }).map((thread) => thread.id),
    ).toEqual(["finished", "working"]);
  });

  it("orders working chats by what you last asked, not by turns the agent starts", () => {
    const asked = session("asked", {
      latestUserAuthoredMessageAt: "2026-03-09T11:00:00.000Z",
      latestUserMessageAt: "2026-03-09T11:00:00.000Z",
      runtime: running,
    });
    // A child reporting back starts a turn with a newer system message.
    const woken = session("woken", {
      latestUserAuthoredMessageAt: "2026-03-09T10:00:00.000Z",
      latestUserMessageAt: "2026-03-09T11:30:00.000Z",
      latestRun: makeLatestRun({ startedAt: "2026-03-09T11:30:00.000Z", completedAt: null }),
      runtime: running,
    });

    expect(sortSidebarSessions([woken, asked]).map((thread) => thread.id)).toEqual([
      "asked",
      "woken",
    ]);
  });

  it("rises unseen failures and actionable plans above working chats immediately", () => {
    const now = Date.parse("2026-03-09T12:00:30.000Z");
    const working = session("working", {
      latestUserMessageAt: "2026-03-09T12:00:25.000Z",
      runtime: running,
    });
    // Fresh unopened failure (< 2 min ago, lastVisitedAt null) must rise at once,
    // never linger in working or sink below working.
    const unopenedFailure = session("failed-unopened", {
      updatedAt: "2026-03-09T12:00:10.000Z",
      latestRun: {
        ...makeLatestRun({ completedAt: "2026-03-09T12:00:10.000Z" }),
        status: "failed",
      },
      runtime: { ...running, status: "failed", activeRunId: null },
      lastVisitedAt: null,
    });
    // Seen failure drops back to idle even within 2 minutes of failing.
    const seenFailure = session("failed-seen", {
      updatedAt: "2026-03-09T12:00:20.000Z",
      latestRun: {
        ...makeLatestRun({ completedAt: "2026-03-09T12:00:20.000Z" }),
        status: "failed",
      },
      runtime: { ...running, status: "failed", activeRunId: null },
      lastVisitedAt: "2026-03-09T12:00:22.000Z",
    });
    const planReady = session("plan-ready", {
      updatedAt: "2026-03-09T11:55:00.000Z",
      latestRun: makeLatestRun({ completedAt: "2026-03-09T11:55:00.000Z" }),
      hasActionableProposedPlan: true,
      lastVisitedAt: "2026-03-09T11:56:00.000Z",
    });

    expect(
      sortSidebarSessions([working, seenFailure, planReady, unopenedFailure], { nowMs: now }).map(
        (thread) => thread.id,
      ),
    ).toEqual(["failed-unopened", "plan-ready", "working", "failed-seen"]);
  });

  it("uses local visit watermarks for failures on pre-tracking servers where lastVisitedAt is undefined", () => {
    const now = Date.parse("2026-03-09T12:00:30.000Z");
    const working = session("working", {
      latestUserMessageAt: "2026-03-09T12:00:25.000Z",
      runtime: running,
    });
    // Server omits lastVisitedAt (undefined); browser recorded a visit after the failure.
    const seenOnOldServer = session("failed-old-server-seen", {
      updatedAt: "2026-03-09T12:00:10.000Z",
      latestRun: {
        ...makeLatestRun({ completedAt: "2026-03-09T12:00:10.000Z" }),
        status: "failed",
      },
      runtime: { ...running, status: "failed", activeRunId: null },
      lastVisitedAt: undefined,
    });
    const unseenOnOldServer = session("failed-old-server-unseen", {
      updatedAt: "2026-03-09T12:00:15.000Z",
      latestRun: {
        ...makeLatestRun({ completedAt: "2026-03-09T12:00:15.000Z" }),
        status: "failed",
      },
      runtime: { ...running, status: "failed", activeRunId: null },
      lastVisitedAt: undefined,
    });
    const localVisits: Record<string, string | undefined> = {
      "failed-old-server-seen": "2026-03-09T12:00:20.000Z",
      "failed-old-server-unseen": "2026-03-09T12:00:05.000Z",
    };

    expect(sidebarSessionNeedsYou(seenOnOldServer, now, localVisits[seenOnOldServer.id])).toBe(
      false,
    );
    expect(sidebarSessionNeedsYou(unseenOnOldServer, now, localVisits[unseenOnOldServer.id])).toBe(
      true,
    );
    expect(
      sortSidebarSessions([working, seenOnOldServer, unseenOnOldServer], {
        nowMs: now,
        localLastVisitedAt: (thread) => localVisits[thread.id],
      }).map((thread) => thread.id),
    ).toEqual(["failed-old-server-unseen", "working", "failed-old-server-seen"]);
  });
});

describe("holdSidebarOrder", () => {
  it("keeps shown rows where they were and places new rows by the sorted order", () => {
    const keyOf = (item: string) => item;
    expect(holdSidebarOrder(["c", "new", "a", "b"], ["a", "b", "c"], keyOf)).toEqual([
      "a",
      "new",
      "b",
      "c",
    ]);
    // A row that left the list frees its place.
    expect(holdSidebarOrder(["b", "a"], ["a", "gone", "b"], keyOf)).toEqual(["a", "b"]);
    expect(holdSidebarOrder(["b", "a"], [], keyOf)).toEqual(["b", "a"]);
  });
});

it("searches connected computers within the selection and keeps an offline selection visible", () => {
  const near = EnvironmentId.make("near");
  const far = EnvironmentId.make("far");
  const computers = [
    { environmentId: near, connection: { phase: "connected" as const } },
    { environmentId: far, connection: { phase: "offline" as const } },
  ];
  expect(sidebarSearchComputers(computers, "all").connectedIds).toEqual([near]);
  expect(sidebarSearchComputers(computers, near).connectedIds).toEqual([near]);
  expect(sidebarSearchComputers(computers, far)).toEqual({
    computers: [computers[1]],
    connectedIds: [],
  });
});

it("keeps archived search rows inside the selected machine and All Chats", () => {
  const mac = EnvironmentId.make("mac");
  const tower = EnvironmentId.make("tower");
  const archive = (id: string, environmentId: EnvironmentId) =>
    makeThreadFixture({
      environmentId,
      id: ThreadId.make(id),
      title: "Release checks",
      archivedAt: "2026-11-27T12:00:00.000Z",
    });
  const inside = archive("release", mac);
  const otherMachine = archive("release", tower);
  const live = makeThreadFixture({ environmentId: mac, id: ThreadId.make("live") });
  const threads = [inside, otherMachine, live];
  const search = (tab: string, machine: string) =>
    rankSidebarSearchResults({
      known: [
        ...filterSidebarSearchArchives(threads, tab, machine, (thread) => thread.environmentId),
        live,
      ],
      matches: [],
      query: "release checks",
    });
  expect(search(ALL_CHATS_TAB, mac)).toEqual([inside]);
  expect(search(ALL_CHATS_TAB, tower)).toEqual([otherMachine]);
  expect(search(ALL_CHATS_TAB, "all")).toEqual([inside, otherMachine]);
  expect(search("release", "all")).toEqual([]);
});

it("keeps sidebar hits under the pointer when another computer answers, until release", () => {
  const local = {
    environmentId: localEnvironmentId,
    id: ThreadId.make("same"),
    title: "Garden plans for spring",
    createdAt: "2026-10-02T12:00:00.000Z",
    updatedAt: "2026-10-02T12:00:00.000Z",
  };
  const late = {
    environmentId: EnvironmentId.make("second"),
    threadId: local.id,
    projectId: ProjectId.make("p"),
    title: "Garden plans",
    source: "user" as const,
    snippet: "Garden plans",
    messageId: null,
    messageCreatedAt: null,
    archived: true,
    activityAt: "2026-10-03T12:00:00.000Z",
  };
  const input = { query: "garden plans", known: [local], matches: [late] };
  const held = { ...input, heldKeys: [`${local.environmentId}:${local.id}`] };
  expect(rankSidebarSearchResults(held)).toEqual([local, late]);
  expect(rankSidebarSearchResults({ ...held, known: [] })).toEqual([late]);
  expect(rankSidebarSearchResults(input)).toEqual([late, local]);
});

it("puts a live chat above the loaded archived chat it moved from", () => {
  const tower = EnvironmentId.make("tower");
  const chat = (
    id: string,
    updatedAt: string,
    source: Partial<SidebarThreadSummary["source"]>,
    environmentId = localEnvironmentId,
  ) => {
    const thread = makeThreadFixture({
      environmentId,
      id: ThreadId.make(id),
      title: "Moss report",
      updatedAt,
    });
    return { ...thread, source: { ...thread.source, ...source } };
  };
  const live = chat(
    "live",
    "2026-12-01T12:00:00.000Z",
    {
      movedFrom: {
        environmentId: localEnvironmentId,
        threadId: ThreadId.make("original"),
        label: "Mac",
      },
    },
    tower,
  );
  const original = chat("original", "2026-12-03T12:00:00.000Z", {
    movedTo: { environmentId: tower, threadId: live.id, movedAt: "2026-12-01T12:00:00.000Z" },
  });
  const newest = chat("newest", "2026-12-04T12:00:00.000Z", {});
  const between = chat("between", "2026-12-02T12:00:00.000Z", {});
  expect(
    rankSidebarSearchResults({
      known: [original, between, live, newest],
      matches: [],
      query: "moss report",
    }),
  ).toEqual([newest, live, original, between]);
});

it("merges loaded chats and archived matches by topic, then by the row activity", () => {
  const chat = (id: string, title: string, latestUserMessageAt: string, worktreePath?: string) => ({
    environmentId: localEnvironmentId,
    id: ThreadId.make(id),
    title,
    ...(worktreePath ? { worktreePath } : {}),
    latestUserMessageAt,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-11-27T12:00:00.000Z",
    pinnedAt: "2026-11-27T12:00:00.000Z",
  });
  const known = [
    chat("pinned-old-title", "Review and Fix SilverBridge Issues", "2026-10-20T12:00:00.000Z"),
    chat("newer-mention", "Release notes", "2026-11-27T11:51:00.000Z"),
    chat(
      "wanted",
      "Review Pi Prompt Layout Change",
      "2026-11-25T12:00:00.000Z",
      "/work/https-github-com-silverbridge-silverbridge",
    ),
  ];
  const matches = [
    ["newer-mention", false, "2026-11-26T00:00:00.000Z"],
    ["archived-topic", true, "2026-11-01T00:00:00.000Z"],
    ["archived-mention", false, "2026-11-27T11:45:00.000Z"],
  ].map(([id, about, activityAt]) => ({
    environmentId: localEnvironmentId,
    threadId: ThreadId.make(String(id)),
    projectId: ProjectId.make("p"),
    source: "user" as const,
    snippet: "SilverBridge",
    messageCreatedAt: null,
    about: Boolean(about),
    activityAt: String(activityAt),
  }));
  const result = rankSidebarSearchResults({ query: "silverbridge", known, matches });
  expect(result.map((row) => ("id" in row ? row.id : row.threadId))).toEqual([
    "pinned-old-title",
    "wanted",
    "archived-topic",
    "newer-mention",
    "archived-mention",
  ]);
});

it("keeps title relevance when merging loaded chats and archived search hits", () => {
  const known = [
    {
      id: ThreadId.make("mention"),
      title: "Kitchen megathread",
      activityAt: "2026-12-02T12:00:00.000Z",
      matchStrength: 1,
    },
    {
      id: ThreadId.make("wanted"),
      title: "Find the Prompt for Orbitlab",
      activityAt: "2026-11-25T12:00:00.000Z",
      matchStrength: 3,
    },
  ].map((chat) => ({
    ...chat,
    environmentId: localEnvironmentId,
    createdAt: chat.activityAt,
    updatedAt: chat.activityAt,
  }));
  const matches = [
    ...known.map((chat) => ({ ...chat, threadId: chat.id })),
    {
      environmentId: localEnvironmentId,
      threadId: ThreadId.make("archived"),
      title: "AI Garden Log megathread",
      archived: true,
      matchStrength: 0,
      activityAt: "2026-12-01T12:00:00.000Z",
    },
  ].map((chat) => ({
    ...chat,
    projectId: ProjectId.make("p"),
    source: "assistant" as const,
    snippet: "Black hole prompt",
    messageCreatedAt: null,
    about: false,
  }));
  const result = rankSidebarSearchResults({ query: "find black hole prompt", known, matches });
  expect(result.map(({ title }) => title)).toEqual([
    "Find the Prompt for Orbitlab",
    "Kitchen megathread",
    "AI Garden Log megathread",
  ]);
});

it("finds untitled chats displayed as New chat when searching for New chat", () => {
  const untitled = makeThreadFixture({
    id: ThreadId.make("untitled"),
    environmentId: localEnvironmentId,
    title: "New thread",
    updatedAt: "2026-12-01T10:00:00.000Z",
  });
  const other = makeThreadFixture({
    id: ThreadId.make("other"),
    environmentId: localEnvironmentId,
    title: "Refactor router",
    updatedAt: "2026-12-01T12:00:00.000Z",
  });
  const result = rankSidebarSearchResults({
    query: "New chat",
    known: [other, untitled],
    matches: [],
  });
  expect(result.map((entry) => ("id" in entry ? entry.id : entry.threadId))).toEqual(["untitled"]);
});

describe("removed checkout presentation", () => {
  const thread = {
    id: "chat-a",
    branch: "feature/removed",
    worktreePath: "/worktrees/chat-a",
    title: "Keep my chat",
  };

  it("hides a deleted checkout without changing the stored thread", () => {
    const visible = withoutRemovedCheckout(thread, { isRepo: false });
    expect(visible).toEqual({ ...thread, branch: null, worktreePath: null });
    expect(thread.branch).toBe("feature/removed");
    expect(thread.worktreePath).toBe("/worktrees/chat-a");
  });

  it.each([null, {}, { isRepo: true, refName: null }, { isRepo: undefined }])(
    "keeps checkout details without explicit removal evidence: %j",
    (status) => {
      expect(withoutRemovedCheckout(thread, status)).toBe(thread);
    },
  );

  it("restores the saved checkout details when a repository becomes available again", () => {
    expect(withoutRemovedCheckout(thread, { isRepo: false }).branch).toBeNull();
    expect(withoutRemovedCheckout(thread, { isRepo: true })).toBe(thread);
  });
});

describe("quiet turns", () => {
  const thread = (updatedAt: string, stepStartedAt: string | null) =>
    ({
      updatedAt,
      source: {
        currentStep:
          stepStartedAt === null
            ? null
            : {
                itemType: "command_execution",
                detail: null,
                startedAt: DateTime.makeUnsafe(stepStartedAt),
              },
      },
    }) as unknown as Parameters<typeof resolveLastActivityAt>[0];

  it("takes the later of the newest event and the current step's start", () => {
    expect(resolveLastActivityAt(thread("2026-11-14T05:00:00.000Z", null))).toBe(
      "2026-11-14T05:00:00.000Z",
    );
    const fromStep = resolveLastActivityAt(
      thread("2026-11-14T05:00:00.000Z", "2026-11-14T05:10:00.000Z"),
    );
    expect(Date.parse(fromStep ?? "")).toBe(Date.parse("2026-11-14T05:10:00.000Z"));
    expect(
      resolveLastActivityAt(thread("2026-11-14T05:20:00.000Z", "2026-11-14T05:10:00.000Z")),
    ).toBe("2026-11-14T05:20:00.000Z");
    expect(resolveLastActivityAt(thread("not a date", null))).toBeNull();
  });

  it("never goes quiet while the agent waits on a command it is running", () => {
    const waiting = {
      updatedAt: "2026-11-14T05:00:00.000Z",
      source: {
        currentStep: {
          itemType: "command_execution",
          detail: "python3 train.py",
          startedAt: DateTime.makeUnsafe("2026-11-14T05:00:00.000Z"),
          running: true,
        },
      },
    } as unknown as Parameters<typeof resolveLastActivityAt>[0];
    expect(resolveLastActivityAt(waiting)).toBeNull();
    const finished = {
      ...waiting,
      source: { currentStep: { ...waiting.source.currentStep, running: false } },
    } as unknown as Parameters<typeof resolveLastActivityAt>[0];
    expect(resolveLastActivityAt(finished)).not.toBeNull();
  });

  it("turns quiet only after the full silent stretch", () => {
    const last = Date.parse("2026-11-14T05:00:00.000Z");
    expect(msUntilQuiet(last, last)).toBe(SIDEBAR_QUIET_AFTER_MS);
    expect(msUntilQuiet(last, last + SIDEBAR_QUIET_AFTER_MS - 1)).toBe(1);
    expect(msUntilQuiet(last, last + SIDEBAR_QUIET_AFTER_MS)).toBe(0);
    expect(msUntilQuiet(last, last + SIDEBAR_QUIET_AFTER_MS * 4)).toBe(0);
  });
});

describe("sidebar thread capabilities signature", () => {
  it("retains capabilities for environment IDs containing newlines or tabs", () => {
    const newlineEnv = EnvironmentId.make("custom\nmac");
    const tabEnv = EnvironmentId.make("custom\ttower");
    const capabilities = {
      threadSettlement: true,
      threadSnooze: true,
      threadActiveReorder: true,
      threadPinning: true,
      threadPinReorder: true,
    };
    const partial = {
      threadSettlement: false,
      threadSnooze: true,
      threadActiveReorder: false,
      threadPinning: true,
      threadPinReorder: false,
    };
    const serverConfigs = new Map([
      [newlineEnv, { environment: { capabilities } }],
      [tabEnv, { environment: { capabilities: partial } }],
    ]);
    const signature = deriveSidebarThreadCapabilitiesSignature(serverConfigs);
    const parsed = parseSidebarThreadCapabilities(signature);
    expect(parsed.get(newlineEnv)).toEqual(capabilities);
    expect(parsed.get(tabEnv)).toEqual(partial);
  });
});

describe("statusSlotIdentity", () => {
  it("swaps a failure for the next run at once, and crossfades between live statuses", () => {
    expect(statusSlotIdentity("failed")).not.toBe(statusSlotIdentity("working"));
    expect(statusSlotIdentity(null)).not.toBe(statusSlotIdentity("input"));
    expect(statusSlotIdentity("working")).toBe(statusSlotIdentity("input"));
  });
});

describe("pausableListeners", () => {
  it("starts no drag while another chat's action is on its way", () => {
    let paused = true;
    const presses: string[] = [];
    const listeners = pausableListeners(
      { onPointerDown: (event: string) => presses.push(event) },
      () => paused,
    );
    listeners?.onPointerDown?.("while pinning");
    paused = false;
    listeners?.onPointerDown?.("after");
    expect(presses).toEqual(["after"]);
  });
});

describe("resolveCollapsedGroupStatus", () => {
  const base = makeThreadFixture({
    environmentId: EnvironmentId.make("env-1"),
    id: ThreadId.make("thread-1"),
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    runtime: null,
    lastVisitedAt: "2026-03-09T12:00:00.000Z",
    updatedAt: "2026-03-09T11:00:00.000Z",
    latestRun: makeLatestRun({ completedAt: "2026-03-09T11:00:00.000Z" }),
    goal: null,
  });
  const makeRuntime = (
    status: "idle" | "running" | "failed",
    lastErrorClass: "usage_limit" | null = null,
  ) => ({
    providerInstanceId: base.modelSelection.instanceId,
    providerName: "Claude",
    status,
    activeRunId: status === "running" ? RunId.make("run-1") : null,
    hasPendingBackgroundWork: status === "idle",
    activeSubagentCount: 0,
    lastError: status === "failed" ? "boom" : null,
    lastErrorClass,
    updatedAt: "2026-03-09T13:00:00.000Z",
  });
  it("returns null when every member is idle and read", () => {
    expect(resolveCollapsedGroupStatus([base], {})).toBeNull();
  });
  it("picks the most urgent status across members", () => {
    const waiting = { ...base, id: ThreadId.make("waiting"), runtime: makeRuntime("idle") };
    const working = { ...base, id: ThreadId.make("working"), runtime: makeRuntime("running") };
    const goal = {
      ...working,
      id: ThreadId.make("goal"),
      goal: { objective: "ship", status: "active" as const },
    };
    const done = {
      ...base,
      id: ThreadId.make("done"),
      latestRun: makeLatestRun({ completedAt: "2026-03-09T13:00:00.000Z" }),
    };
    const failed = {
      ...base,
      id: ThreadId.make("failed"),
      latestRun: {
        ...makeLatestRun({ completedAt: "2026-03-09T13:00:00.000Z" }),
        status: "failed" as const,
      },
      runtime: makeRuntime("failed"),
    };
    const limited = {
      ...base,
      id: ThreadId.make("limited"),
      runtime: makeRuntime("failed", "usage_limit"),
    };
    const approval = { ...base, id: ThreadId.make("approval"), hasPendingApprovals: true };
    const input = { ...base, id: ThreadId.make("input"), hasPendingUserInput: true };

    expect(resolveCollapsedGroupStatus([waiting], {})?.label).toBe("Waiting");
    expect(resolveCollapsedGroupStatus([waiting, working], {})?.label).toBe("Working");
    expect(resolveCollapsedGroupStatus([waiting, goal], {})?.label).toBe("Goal");
    expect(resolveCollapsedGroupStatus([working, done], {})?.label).toBe("Done");
    expect(resolveCollapsedGroupStatus([done, failed], {})?.label).toBe("Failed");
    expect(resolveCollapsedGroupStatus([failed, limited], {})?.label).toBe("Limited");
    expect(resolveCollapsedGroupStatus([limited, approval], {})?.label).toBe("Approval");
    expect(resolveCollapsedGroupStatus([approval, input], {})?.label).toBe("Needs you");
  });
  it("ignores a failure the user already opened when nowMs is provided", () => {
    const seenFailure = {
      ...base,
      id: ThreadId.make("failed-seen"),
      latestRun: {
        ...makeLatestRun({ completedAt: "2026-03-09T11:00:00.000Z" }),
        status: "failed" as const,
      },
      runtime: makeRuntime("failed"),
      lastVisitedAt: "2026-03-09T11:30:00.000Z",
    };
    expect(
      resolveCollapsedGroupStatus([seenFailure], {}, Date.parse("2026-03-09T12:00:00.000Z")),
    ).toBeNull();
  });
  it("labels a collapsed limited group as Limit reset once its reset time has passed", () => {
    const resetLimited = {
      ...base,
      id: ThreadId.make("limited-reset"),
      latestRun: {
        ...makeLatestRun({ completedAt: "2026-03-09T11:00:00.000Z" }),
        status: "failed" as const,
      },
      lastVisitedAt: "2026-03-09T10:00:00.000Z",
      runtime: {
        ...makeRuntime("failed", "usage_limit"),
        usageLimitResetAt: "2026-03-09T12:00:00.000Z",
      },
    };
    expect(
      resolveCollapsedGroupStatus([resetLimited], {}, Date.parse("2026-03-09T11:30:00.000Z"))
        ?.label,
    ).toBe("Limited");
    expect(
      resolveCollapsedGroupStatus([resetLimited], {}, Date.parse("2026-03-09T12:30:00.000Z"))
        ?.label,
    ).toBe("Limit reset");
  });
});

describe("sidebar overnight status labels and hover failure text", () => {
  const base = makeThreadFixture({
    environmentId: EnvironmentId.make("env-1"),
    id: ThreadId.make("thread-status"),
    updatedAt: "2026-03-09T11:00:00.000Z",
    latestRun: {
      ...makeLatestRun({ completedAt: "2026-03-09T11:00:00.000Z" }),
      status: "failed" as const,
    },
  });

  it("tells a chat that asked for a key or another secret from one with a question", () => {
    expect(
      resolveSidebarInputStatusLabel({
        source: {
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make(`${SECRET_REQUEST_TURN_ITEM_ID_PREFIX}api-key:stripe`),
            kind: "user_input",
            createdAt: DateTime.makeUnsafe("2026-03-09T11:00:00.000Z"),
          },
        },
      }),
    ).toBe("Needs a key");

    expect(
      resolveSidebarInputStatusLabel({
        source: {
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make(`${SECRET_REQUEST_TURN_ITEM_ID_PREFIX}token:gh`),
            kind: "user_input",
            createdAt: DateTime.makeUnsafe("2026-03-09T11:00:00.000Z"),
          },
        },
      }),
    ).toBe("Needs a key");

    expect(
      resolveSidebarInputStatusLabel({
        source: {
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("req-question-1"),
            kind: "user_input",
            createdAt: DateTime.makeUnsafe("2026-03-09T11:00:00.000Z"),
          },
        },
      }),
    ).toBe("Needs you");

    expect(resolveSidebarInputStatusLabel({ source: { pendingRuntimeRequest: null } })).toBe(
      "Needs you",
    );
  });

  it("reports when a usage limit reset time has passed", () => {
    const limited = {
      ...base,
      runtime: {
        providerInstanceId: base.modelSelection.instanceId,
        providerName: "Claude",
        status: "failed" as const,
        activeRunId: null,
        hasPendingBackgroundWork: false,
        activeSubagentCount: 0,
        lastError: "Usage limit reached",
        lastErrorClass: "usage_limit" as const,
        usageLimitResetAt: "2026-03-09T12:00:00.000Z",
        updatedAt: "2026-03-09T11:00:00.000Z",
      },
    };
    expect(isSidebarUsageLimitReset(limited, Date.parse("2026-03-09T11:59:00.000Z"))).toBe(false);
    expect(isSidebarUsageLimitReset(limited, Date.parse("2026-03-09T12:00:00.000Z"))).toBe(true);
    expect(
      isSidebarUsageLimitReset(
        { ...limited, runtime: { ...limited.runtime, usageLimitResetAt: null } },
        Date.parse("2026-03-09T13:00:00.000Z"),
      ),
    ).toBe(false);
  });

  it("explains the concrete failure reason in the sidebar hover card", () => {
    const now = Date.parse("2026-03-09T12:30:00.000Z");
    const makeFailed = (
      lastError: string | null,
      lastErrorClass: NonNullable<SidebarThreadSummary["runtime"]>["lastErrorClass"] = null,
      usageLimitResetAt: string | null = null,
    ) => ({
      ...base,
      runtime: {
        providerInstanceId: base.modelSelection.instanceId,
        providerName: "Claude",
        status: "failed" as const,
        activeRunId: null,
        hasPendingBackgroundWork: false,
        activeSubagentCount: 0,
        lastError,
        lastErrorClass,
        usageLimitResetAt,
        updatedAt: "2026-03-09T11:00:00.000Z",
      },
    });

    expect(resolveSidebarHoverFailureText(makeFailed(null), now)).toBe("");
    expect(
      resolveSidebarHoverFailureText(
        makeFailed("ENOSPC: no space left on device, write '/tmp/build.tar'", "provider_error"),
        now,
      ),
    ).toBe("Stopped: the disk is full");
    expect(
      resolveSidebarHoverFailureText(
        makeFailed("401 Incorrect API key provided: sk-***.", "authentication_error"),
        now,
      ),
    ).toBe("Stopped: the API key was refused");
    expect(
      resolveSidebarHoverFailureText(
        makeFailed("ECONNRESET: socket hang up", "transport_error"),
        now,
      ),
    ).toBe("Lost the connection to the provider");
    expect(
      resolveSidebarHoverFailureText(
        makeFailed("Usage limit reached", "usage_limit", "2026-03-09T12:00:00.000Z"),
        now,
      ),
    ).toBe("Limit has reset");
    expect(
      resolveSidebarHoverFailureText(
        makeFailed("Usage limit reached", "usage_limit", "2026-03-09T14:00:00.000Z"),
        now,
      ),
    ).toMatch(/^Usage limit · Resets /);
    expect(
      resolveSidebarHoverFailureText(makeFailed("Rate limit exceeded", "usage_limit", null), now),
    ).toBe("Usage limit reached");
  });
});

it("knows both order keys of every listed chat when a drag asks", () => {
  const environmentId = EnvironmentId.make("mac");
  const keys = sidebarOrderKeys([
    { environmentId, id: ThreadId.make("a"), pinOrderKey: "m", activeOrderKey: "c" },
    { environmentId, id: ThreadId.make("b"), pinOrderKey: null, activeOrderKey: "f" },
  ]);
  expect([...keys.pinned()]).toEqual([
    ["mac:a", "m"],
    ["mac:b", null],
  ]);
  expect([...keys.active()]).toEqual([
    ["mac:a", "c"],
    ["mac:b", "f"],
  ]);
});

it("keeps the shown list while only chats outside it change", () => {
  const keep = createSidebarListKeepers<{ readonly id: string }>();
  const [a, b] = [{ id: "a" }, { id: "b" }];
  const shown = keep.visible([a, b]);
  expect(keep.visible([a, b])).toBe(shown);
  const changed = { id: "a" };
  expect(keep.visible([changed, b])[0]).toBe(changed);

  const items = keep.items([{ kind: "marker", marker: "pinned-header" }]);
  expect(keep.items([{ kind: "marker", marker: "pinned-header" }])).toBe(items);
  expect(keep.items([{ kind: "thread", key: "a", section: "active" }])).not.toBe(items);
});
