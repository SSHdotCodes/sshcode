import { ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { filterSidebarThreads } from "./components/Sidebar.logic";
import {
  buildMenuBarStatus,
  MENU_BAR_MAX_CHATS,
  MENU_BAR_MAX_LIMITS,
  menuBarChats,
} from "./menuBarStatus";
import { makeThreadFixture, type ThreadFixtureOverrides } from "./test-fixtures";

const chat = (index: number, needsYou: boolean, title = `Chat ${index}`) => ({
  environmentId: "env",
  threadId: `thread-${index}`,
  title,
  needsYou,
});

describe("menuBarChats", () => {
  const now = Date.parse("2026-10-26T02:00:00.000Z");
  const runtime = (status: "failed" | "running", updatedAt: string) => ({
    status,
    activeRunId: null,
    providerInstanceId: ProviderInstanceId.make("test"),
    providerName: null,
    lastError: status === "failed" ? "Unavailable" : null,
    updatedAt,
  });
  const failedAt = (updatedAt: string) => ({ runtime: runtime("failed", updatedAt), updatedAt });
  const make = (id: string, overrides: ThreadFixtureOverrides) =>
    makeThreadFixture({ id: ThreadId.make(id), title: id, ...overrides });
  const options = {
    now,
    connectionPhase: () => "connected" as const,
    visits: {},
  };

  it("updates the menu without reading the titles of idle chats", () => {
    let reads = 0;
    const idle = {
      ...make("idle", {}),
      get title() {
        reads++;
        return "Idle";
      },
    };
    const working = make("working", { runtime: runtime("running", "2026-10-26T01:59:00.000Z") });
    expect(menuBarChats([idle, working], options).map((chat) => chat.title)).toEqual(["working"]);
    expect(reads).toBe(0);
  });

  it("needs you for the same chats as the sidebar, failures nobody opened included", () => {
    const threads = [
      make("idle", {}),
      make("working", { runtime: runtime("running", "2026-10-26T01:59:00.000Z") }),
      make("failed-first", failedAt("2026-10-26T01:00:00.000Z")),
      make("failed-last", failedAt("2026-10-26T01:30:00.000Z")),
      make("failed-with-plan", {
        ...failedAt("2026-10-26T00:30:00.000Z"),
        hasActionableProposedPlan: true,
      }),
      make("failed-opened", {
        ...failedAt("2026-10-26T01:00:00.000Z"),
        lastVisitedAt: "2026-10-26T01:45:00.000Z",
      }),
      make("question", { hasPendingUserInput: true }),
      make("plan", { hasActionableProposedPlan: true }),
    ];
    const chats = menuBarChats(threads, options);
    const needsYou = chats.filter((entry) => entry.needsYou).map((entry) => entry.threadId);
    expect(needsYou.slice(-3)).toEqual(["failed-last", "failed-first", "failed-with-plan"]);
    expect([...needsYou].toSorted()).toEqual(
      filterSidebarThreads(threads, "needs-you", {}, false, now)
        .threads.map((thread) => thread.id)
        .toSorted(),
    );
    expect(chats.filter((entry) => !entry.needsYou).map((entry) => entry.threadId)).toEqual([
      "working",
    ]);
  });

  it("drops a failure opened on this device, and one in a chat the lists leave out", () => {
    const failed = make("failed", failedAt("2026-10-26T01:00:00.000Z"));
    expect(menuBarChats([failed], options)).toHaveLength(1);
    const visits = { [`${failed.environmentId}:${failed.id}`]: "2026-10-26T01:10:00.000Z" };
    expect(menuBarChats([failed], { ...options, visits })).toEqual([]);
    expect(menuBarChats([failed], { ...options, isHidden: () => true })).toEqual([]);
  });

  it("keeps requests when an older computer no longer tracks a cached snooze", () => {
    const request = make("question", {
      hasPendingUserInput: true,
      snoozedUntil: "2026-10-27T01:00:00.000Z",
    });
    expect(menuBarChats([request], { ...options, snoozes: () => false })).toMatchObject([
      { threadId: request.id, needsYou: true },
    ]);
    expect(menuBarChats([request], { ...options, snoozes: () => true })).toEqual([]);
  });
});

describe("buildMenuBarStatus", () => {
  it("splits chats by whether they need the user and keeps their order", () => {
    const status = buildMenuBarStatus({
      chats: [chat(1, false), chat(2, true), chat(3, false), chat(4, true)],
      limits: [],
      hideTitles: false,
    });
    expect(status.needsYou.map((entry) => entry.threadId)).toEqual(["thread-2", "thread-4"]);
    expect(status.working.map((entry) => entry.threadId)).toEqual(["thread-1", "thread-3"]);
    expect(status.needsYouCount).toBe(2);
    expect(status.workingCount).toBe(2);
  });

  it("caps the lists but reports the full counts", () => {
    const status = buildMenuBarStatus({
      chats: Array.from({ length: 30 }, (_, index) => chat(index, index % 2 === 0)),
      limits: Array.from({ length: 9 }, (_, index) => ({
        accountLabel: "Claude",
        label: `Window ${index}`,
        usedPercent: 10,
        resets: null,
      })),
      hideTitles: false,
    });
    expect(status.needsYou).toHaveLength(MENU_BAR_MAX_CHATS);
    expect(status.needsYouCount).toBe(15);
    expect(status.limits).toHaveLength(MENU_BAR_MAX_LIMITS);
  });

  it("keeps chat titles out while screen-recording privacy is on", () => {
    const status = buildMenuBarStatus({
      chats: [chat(1, true, "Secret launch plan")],
      limits: [],
      hideTitles: true,
    });
    expect(status.needsYou).toEqual([
      { environmentId: "env", threadId: "thread-1", title: "Chat" },
    ]);
  });

  it("writes one plain line per limit", () => {
    const status = buildMenuBarStatus({
      chats: [],
      limits: [
        { accountLabel: "Claude", label: "Weekly", usedPercent: 73.6, resets: "Wed 7:00 AM ET" },
        { accountLabel: "Codex", label: "Weekly", usedPercent: 68, resets: null },
      ],
      hideTitles: false,
    });
    expect(status.limits).toEqual([
      "Claude · Weekly: 74% used, resets Wed 7:00 AM ET",
      "Codex · Weekly: 68% used",
    ]);
  });

  it("does not round 99.6% to 100% and treats limited: true below 100% as full", () => {
    const status = buildMenuBarStatus({
      chats: [],
      limits: [
        {
          accountLabel: "Claude",
          label: "Weekly",
          usedPercent: 99.6,
          limited: false,
          resets: null,
        },
        { accountLabel: "Codex", label: "Weekly", usedPercent: 97, limited: true, resets: null },
      ],
      hideTitles: false,
    });
    expect(status.limits).toEqual(["Claude · Weekly: <1% left", "Codex · Weekly: 100% used"]);
  });
});
