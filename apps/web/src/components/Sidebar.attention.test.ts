import { describe, expect, it } from "@effect/vitest";
import { AtomRegistry } from "effect/reactivity";
import * as Effect from "effect/Effect";
import { ChatTab, RunId, ThreadId } from "@t3tools/contracts";
import { ALL_CHATS_TAB } from "@t3tools/client-runtime/state/chat-tabs";
import { makeThreadFixture } from "../test-fixtures";
import {
  sidebarAttentionCountsAtom,
  sidebarAttentionSourceAtom,
  sidebarAttentionDescription,
  sidebarAttentionThreads,
  sidebarToggleLabel,
} from "./Sidebar.attention";

describe("the chats the closed sidebar counts", () => {
  const chat = (id: string, source: object = {}) => {
    const thread = makeThreadFixture({ id: ThreadId.make(id), hasPendingApprovals: true });
    return { ...thread, source: { ...thread.source, ...source } };
  };
  const counted = (
    input: Partial<Parameters<typeof sidebarAttentionThreads>[0]> &
      Pick<Parameters<typeof sidebarAttentionThreads>[0], "allThreads">,
  ) =>
    sidebarAttentionThreads({
      environments: [],
      hiddenWorkflowChats: null,
      machineSelection: "all",
      chatTabSelection: ALL_CHATS_TAB,
      chatTabCatalog: [],
      ...input,
    }).map(({ id }) => id);

  it("counts a comparison once, as the list shows it in one row", () => {
    const comparison = {
      id: "comparison",
      title: "Two models",
      threadIds: [ThreadId.make("one"), ThreadId.make("two")],
    };
    expect(
      counted({
        allThreads: [chat("one", { comparison }), chat("two", { comparison }), chat("three")],
      }),
    ).toEqual(["one", "three"]);
  });

  it("counts nothing in a chosen tab that is kept while empty", () => {
    const tab = ChatTab.make({ name: "Later", position: 0, keepEmpty: true });
    const allThreads = [chat("one")];
    const catalog = [{ environmentId: "environment-test", tab }];
    expect(counted({ allThreads, chatTabSelection: "later", chatTabCatalog: catalog })).toEqual([]);
    // Without the tab, the list falls back to all chats.
    expect(counted({ allThreads, chatTabSelection: "later" })).toEqual(["one"]);
  });
});

describe("collapsed sidebar attention description", () => {
  it("counts a snoozed chat again once its time has come", () => {
    const registry = AtomRegistry.make();
    const wakesAt = "2026-10-26T01:00:00.000Z";
    const threads = [
      { ...makeThreadFixture({ hasPendingApprovals: true }), snoozedUntil: wakesAt },
    ];
    const at = (now: string) => {
      registry.set(sidebarAttentionSourceAtom, {
        threads,
        visits: {},
        discordMode: false,
        now: Date.parse(now),
      });
      return registry.get(sidebarAttentionCountsAtom).needsYou;
    };
    expect(at("2026-10-26T00:59:00.000Z")).toBe(0);
    expect(at(wakesAt)).toBe(1);
    registry.dispose();
  });

  it("tells its readers only when a count changed, not on every change of a chat", () => {
    const registry = AtomRegistry.make();
    const thread = makeThreadFixture({ hasPendingApprovals: true });
    const show = (threads: ReadonlyArray<typeof thread>) =>
      registry.set(sidebarAttentionSourceAtom, { threads, visits: {}, discordMode: false, now: 0 });
    try {
      show([thread]);
      expect(registry.get(sidebarAttentionCountsAtom).needsYou).toBe(1);
      let told = 0;
      registry.subscribe(sidebarAttentionCountsAtom, () => told++);
      for (let update = 0; update < 60; update++)
        show([
          { ...thread, updatedAt: `2026-10-26T01:00:${String(update).padStart(2, "0")}.000Z` },
        ]);
      expect(told).toBe(0);
      show([{ ...thread, hasPendingApprovals: false }]);
      expect(told).toBe(1);
      expect(registry.get(sidebarAttentionCountsAtom).needsYou).toBe(0);
    } finally {
      registry.dispose();
    }
  });

  it.effect("retains live shell counts after the expanded list's last consumer unmounts", () =>
    Effect.gen(function* () {
      const registry = AtomRegistry.make();
      const threads = Array.from({ length: 22 }, (_, index) =>
        makeThreadFixture({
          id: ThreadId.make(`attention-${index}`),
          hasPendingApprovals: index < 4,
          lastVisitedAt: "2026-10-25T20:00:00.000Z",
          latestRun: {
            runId: RunId.make(`run-${index}`),
            status: "completed",
            requestedAt: null,
            startedAt: null,
            completedAt: "2026-10-26T01:00:00.000Z",
            assistantMessageId: null,
          },
        }),
      );
      try {
        registry.set(sidebarAttentionSourceAtom, { threads, visits: {}, discordMode: false });
        const closeList = registry.mount(sidebarAttentionCountsAtom);
        expect(registry.get(sidebarAttentionCountsAtom)).toEqual({ unread: 22, needsYou: 4 });
        closeList();
        yield* Effect.yieldNow;
        expect(registry.get(sidebarAttentionCountsAtom)).toEqual({ unread: 22, needsYou: 4 });

        // A visit/approval update while closed must reach the collapsed trigger too.
        registry.set(sidebarAttentionSourceAtom, {
          threads: threads.map((thread, index) =>
            index === 0
              ? {
                  ...thread,
                  lastVisitedAt: "2026-10-26T02:00:00.000Z",
                  hasPendingApprovals: false,
                }
              : thread,
          ),
          visits: {},
          discordMode: false,
        });
        expect(registry.get(sidebarAttentionCountsAtom)).toEqual({ unread: 21, needsYou: 3 });
        registry.set(sidebarAttentionSourceAtom, { threads: [], visits: {}, discordMode: false });
        expect(registry.get(sidebarAttentionCountsAtom)).toEqual({ unread: 0, needsYou: 0 });
      } finally {
        registry.dispose();
      }
    }),
  );

  it("names the toggle with just the badges shown, including counts beyond 99", () => {
    expect(sidebarToggleLabel(null)).toBe("Toggle main sidebar");
    expect(sidebarToggleLabel({ unread: 0, needsYou: 0 })).toBe("Toggle main sidebar");
    expect(sidebarToggleLabel({ unread: 1, needsYou: 0 })).toBe(
      "Toggle main sidebar, 1 unread chat",
    );
    expect(sidebarToggleLabel({ unread: 0, needsYou: 1 })).toBe(
      "Toggle main sidebar, 1 chat needs you",
    );
    expect(sidebarToggleLabel({ unread: 120, needsYou: 2 })).toBe(
      "Toggle main sidebar, 120 unread chats, 2 chats need you",
    );
  });

  it("keeps exact counts accessible even when visual badges cap at 99+", () => {
    expect(sidebarAttentionDescription({ unread: 1200, needsYou: 103 })).toBe(
      "1200 unread chats, 103 chats need you",
    );
    expect(sidebarAttentionDescription({ unread: 1, needsYou: 1 })).toBe(
      "1 unread chat, 1 chat needs you",
    );
    expect(sidebarAttentionDescription({ unread: 0, needsYou: 0 })).toBe(
      "0 unread chats, 0 chats need you",
    );
  });
});
