import { RunId, type OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import {
  applyHistoryPageMeta,
  clearActiveHistoryLoading,
  createHistoryPrefetch,
  EMPTY_THREAD_HISTORY_META,
  isActiveHistoryRequestCursor,
  keepOlderHistory,
  mergeOlderHistoryIntoProjection,
  prependDisjointHistoryPages,
  projectionForCache,
  threadCacheWindow,
  type ThreadHistoryMeta,
  shouldShowLoadEarlierControl,
} from "./threadHistoryMerge.ts";
import { applyOrchestrationV2ProjectionEvent } from "./orchestrationV2Projection.ts";

const NOW = DateTime.makeUnsafe("2026-06-20T00:00:00.000Z");

function row(index: number): OrchestrationV2ProjectedTurnItem {
  const id = `item-${index}` as never;
  return {
    position: index,
    visibility: "local",
    sourceThreadId: v2ThreadId,
    sourceItemId: id,
    item: {
      id,
      type: "command_execution",
      threadId: v2ThreadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: index + 1,
      status: "completed",
      title: `Command ${index}`,
      input: `cmd-${index}`,
      output: `out-${index}`,
      exitCode: 0,
      startedAt: NOW,
      completedAt: NOW,
      updatedAt: NOW,
    },
  };
}

describe("threadHistoryMerge", () => {
  it("keeps both jump windows and the live edge until the pages actually meet", () => {
    const point = (index: number) => ({ id: row(index).sourceItemId, ordinal: index + 1 });
    let history: ThreadHistoryMeta = {
      ...EMPTY_THREAD_HISTORY_META,
      historyCursor: "c90",
      hasMoreHistory: true,
      latestLocalTurnOrdinal: 100,
    };
    const read = (first: number, next: number, cursor = "c90", skipped = true) => {
      history = applyHistoryPageMeta(
        history,
        {
          items: Array.from({ length: next - first }, (_, i) => row(first + i)),
          nextCursor: first === 0 ? null : `c${first}`,
          hasMoreHistory: first > 0,
          ...(skipped && { jump: { next: point(next), anchor: point(90) } }),
        },
        cursor,
      );
      expect(history.latestLocalTurnOrdinal).toBe(100);
      return history.windows?.map(({ first, next }) => [first.id, next?.id]);
    };
    read(40, 50);
    expect(read(5, 15)).toEqual([
      ["item-5", "item-15"],
      ["item-40", "item-50"],
      ["item-90", undefined],
    ]);
    expect(read(41, 44)).toHaveLength(3);
    expect(read(0, 5, "c5", false)).toHaveLength(3);
    expect(history.historyCursor).toBe("c90");
    expect(history.hasMoreHistory).toBe(true);
    expect(read(12, 31)).toHaveLength(3);
    expect(read(30, 40, "c40", false)).toEqual([
      ["item-0", "item-50"],
      ["item-90", undefined],
    ]);
    expect(read(50, 90, "c90", false)).toBeUndefined();
    expect(history.historyCursor).toBeNull();
    expect(history.hasMoreHistory).toBe(false);
  });

  it("replaces a stale window cursor when a later page reaches the start at the same row", () => {
    const point = (index: number) => ({ id: row(index).sourceItemId, ordinal: index + 1 });
    let history: ThreadHistoryMeta = {
      ...EMPTY_THREAD_HISTORY_META,
      historyCursor: "c90",
      hasMoreHistory: true,
      latestLocalTurnOrdinal: 100,
    };
    // Earlier jump left cursor c5 while items 0..4 still existed.
    history = applyHistoryPageMeta(
      history,
      {
        items: Array.from({ length: 10 }, (_, i) => row(5 + i)),
        nextCursor: "c5",
        hasMoreHistory: true,
        jump: { next: point(15), anchor: point(90) },
      },
      "c90",
    );
    // Later, items 0..4 were removed, and reading back from c90 reaches row 5 with no more history.
    history = applyHistoryPageMeta(
      history,
      {
        items: Array.from({ length: 85 }, (_, i) => row(5 + i)),
        nextCursor: null,
        hasMoreHistory: false,
      },
      "c90",
    );
    expect(history.windows).toBeUndefined();
    expect(history.historyCursor).toBeNull();
    expect(history.hasMoreHistory).toBe(false);
  });

  it("fetches the next page once as the reader scrolls up and re-arms after a prepend", () => {
    const prefetch = createHistoryPrefetch();
    const page = { historyCursor: "a", hasMoreHistory: true, loading: false, error: null };
    const move = (top: number, cursor = "a", user = true) =>
      prefetch("workstation:long", { ...page, historyCursor: cursor }, top, 600, user);
    expect(move(3000, "a", false)).toBe(false);
    expect(move(850)).toBe(false);
    expect(move(620)).toBe(true);
    expect(move(170)).toBe(false);
    expect(move(0)).toBe(false);
    expect(move(2800, "b", false)).toBe(false);
    expect(move(450, "b", false)).toBe(false);
    expect(move(510, "b")).toBe(false);
    expect(move(400, "b")).toBe(true);
    expect(prefetch("mac:long", page, 120, 600, true)).toBe(false);
    expect(prefetch("mac:long", page, 50, 600, true)).toBe(true);
  });

  it("honors an upward gesture on a short, already top-aligned page once", () => {
    const prefetch = createHistoryPrefetch();
    const page = { historyCursor: "short", hasMoreHistory: true, loading: false, error: null };
    expect(prefetch("x", page, 0, 500, false)).toBe(false);
    expect(prefetch("x", page, 0, 500, true)).toBe(false);
    expect(prefetch("x", page, 0, 500, true, true)).toBe(true);
    expect(prefetch("x", page, 0, 500, true, true)).toBe(false);
  });

  it("asks for a page again after it failed", () => {
    const prefetch = createHistoryPrefetch();
    const page = { historyCursor: "a", hasMoreHistory: true, loading: false, error: null };
    expect(prefetch("x", page, 600, 500, true)).toBe(false);
    expect(prefetch("x", page, 550, 500, true)).toBe(true);
    expect(prefetch("x", { ...page, error: "Offline" }, 500, 500, true)).toBe(false);
    expect(prefetch("x", page, 450, 500, true)).toBe(true);
    expect(prefetch("x", page, 400, 500, true)).toBe(false);
  });

  it("leaves loading, failed, empty, and exhausted histories alone", () => {
    const prefetch = createHistoryPrefetch();
    const page = { historyCursor: "same", hasMoreHistory: true, loading: false, error: null };
    expect(prefetch("a", undefined, 650, 500, false)).toBe(false);
    expect(prefetch("a", { ...page, loading: true }, 610, 500, true)).toBe(false);
    expect(prefetch("a", { ...page, error: "Offline" }, 550, 500, true)).toBe(false);
    expect(prefetch("a", { ...page, hasMoreHistory: false }, 500, 500, true)).toBe(false);
    expect(prefetch("a", { ...page, historyCursor: null }, 450, 500, true)).toBe(false);
    expect(prefetch("a", page, 10, 0, true)).toBe(false);
    expect(prefetch("a", page, -4, 500, true)).toBe(true);
  });
  it("keeps the changed files of older turns, also through a reconnect", () => {
    const turnRow = (index: number): OrchestrationV2ProjectedTurnItem => ({
      ...row(index),
      item: {
        ...row(index).item,
        type: "checkpoint",
        checkpointId: `checkpoint-${index}` as never,
        scopeId: "scope" as never,
        files: [],
      } as never,
    });
    const checkpoint = (index: number, additions: number) =>
      ({
        id: `checkpoint-${index}`,
        files: [{ path: "a.ts", kind: "modified", additions, deletions: 0 }],
      }) as unknown as (typeof v2Projection.checkpoints)[number];
    const newest = checkpoint(2, 2);
    const live = {
      ...v2Projection,
      turnItems: [turnRow(2).item],
      visibleTurnItems: [turnRow(2)],
      checkpoints: [newest],
    };
    const older = [checkpoint(0, 1), checkpoint(2, 99)];
    const merged = mergeOlderHistoryIntoProjection(live, [turnRow(0), row(1)], older);
    expect(merged.checkpoints).toEqual([older[0], newest]);
    expect(projectionForCache(merged, threadCacheWindow(live, "older")).checkpoints).toEqual([
      newest,
    ]);
    expect(mergeOlderHistoryIntoProjection(merged, [turnRow(0), row(1)], older)).toBe(merged);

    const again = keepOlderHistory(live, null, {
      projection: merged,
      history: applyHistoryPageMeta(EMPTY_THREAD_HISTORY_META, {
        nextCursor: null,
        hasMoreHistory: false,
      }),
    });
    expect(again?.projection.checkpoints).toEqual([older[0], newest]);
  });
  it("prepends consecutive pages with the same row, item and checkpoint order as separate loads", () => {
    const live = { ...v2Projection, turnItems: [row(6).item], visibleTurnItems: [row(6)] };
    const pages = [4, 2, 0].map((index) => ({
      snapshotSequence: 20,
      hasMoreHistory: index > 0,
      nextCursor: index > 0 ? String(index) : null,
      items: [row(index), row(index + 1)],
      checkpoints: [{ id: `cp-${index}` } as (typeof v2Projection.checkpoints)[number]],
    }));
    const separate = pages.reduce<typeof v2Projection>(
      (current, page) => mergeOlderHistoryIntoProjection(current, page.items, page.checkpoints),
      live,
    );
    expect(prependDisjointHistoryPages(live, pages)).toEqual(separate);
    expect(
      prependDisjointHistoryPages({ ...live, turnItems: [...live.turnItems, row(1).item] }, pages),
    ).toBeNull();
    expect(prependDisjointHistoryPages(live, [...pages, pages[0]!])).toBeNull();
  });

  it("does not resurrect items of a run rolled back while an older page was in flight", () => {
    const rolledBackRunId = "run-undone" as never;
    const keptRunId = "run-kept" as never;
    const undoneRow: OrchestrationV2ProjectedTurnItem = {
      ...row(2),
      item: { ...row(2).item, runId: rolledBackRunId },
    };
    const keptRow: OrchestrationV2ProjectedTurnItem = {
      ...row(1),
      item: { ...row(1).item, runId: keptRunId },
    };
    const live = {
      ...v2Projection,
      runs: [
        {
          id: keptRunId,
          threadId: v2ThreadId,
          ordinal: 1,
          providerInstanceId: "codex" as never,
          modelSelection: { instanceId: "codex" as never, model: "gpt-5" },
          providerThreadId: null,
          userMessageId: "message-1" as never,
          rootNodeId: "node-1" as never,
          activeAttemptId: null,
          status: "completed" as const,
          requestedAt: NOW,
          startedAt: NOW,
          completedAt: NOW,
          checkpointId: null,
          contextHandoffId: null,
        },
        {
          id: rolledBackRunId,
          threadId: v2ThreadId,
          ordinal: 2,
          providerInstanceId: "codex" as never,
          modelSelection: { instanceId: "codex" as never, model: "gpt-5" },
          providerThreadId: null,
          userMessageId: "message-2" as never,
          rootNodeId: "node-2" as never,
          activeAttemptId: null,
          status: "rolled_back" as const,
          requestedAt: NOW,
          startedAt: NOW,
          completedAt: NOW,
          checkpointId: null,
          contextHandoffId: null,
        },
      ],
      turnItems: [row(5).item],
      visibleTurnItems: [row(5)],
    };
    const pages = [
      { snapshotSequence: 20, hasMoreHistory: true, nextCursor: "1", items: [undoneRow] },
      { snapshotSequence: 20, hasMoreHistory: false, nextCursor: null, items: [keptRow] },
    ];
    expect(prependDisjointHistoryPages(live, pages)).toBeNull();
    const merged = pages.reduce<typeof v2Projection>(
      (current, page) => mergeOlderHistoryIntoProjection(current, page.items),
      live,
    );
    expect(merged.visibleTurnItems.map((entry) => entry.sourceItemId)).toEqual([
      "item-1",
      "item-5",
    ]);
  });

  it("fills activity around partial messages in canonical order and preserves live edits", () => {
    const initial = { ...v2Projection, turnItems: [row(4).item], visibleTurnItems: [row(4)] };
    const preview = [row(1), row(3)];
    const partial = mergeOlderHistoryIntoProjection(initial, preview);
    const updated = { ...row(1), item: { ...row(1).item, title: "newer live title" } };
    const live = {
      ...partial,
      visibleTurnItems: partial.visibleTurnItems.map((entry) =>
        entry.sourceItemId === updated.sourceItemId ? updated : entry,
      ),
      turnItems: partial.turnItems.map((item) =>
        item.id === updated.item.id ? updated.item : item,
      ),
    };
    const complete = mergeOlderHistoryIntoProjection(live, [row(0), row(1), row(2), row(3)]);
    expect(complete.visibleTurnItems.map((entry) => entry.sourceItemId)).toEqual([
      "item-0",
      "item-1",
      "item-2",
      "item-3",
      "item-4",
    ]);
    expect(complete.visibleTurnItems[1]?.item).toBe(updated.item);
    expect(complete.visibleTurnItems.map((entry) => entry.position)).toEqual([0, 1, 2, 3, 4]);
    expect(new Set(complete.turnItems.map((item) => item.id)).size).toBe(5);
    const hidden = {
      ...partial,
      visibleTurnItems: partial.visibleTurnItems.filter(
        (entry) => entry.sourceItemId !== preview[0]!.sourceItemId,
      ),
    };
    const hiddenComplete = mergeOlderHistoryIntoProjection(hidden, [
      row(0),
      row(1),
      row(2),
      row(3),
    ]);
    expect(hiddenComplete.visibleTurnItems.map((entry) => entry.sourceItemId)).toEqual([
      "item-0",
      "item-2",
      "item-3",
      "item-4",
    ]);
  });

  it("keeps order when a live update already brought back a row older than the page", () => {
    // A command that started early in the turn finished after the client loaded it.
    const current = [row(1), row(8), row(9)];
    const projection = {
      ...v2Projection,
      turnItems: current.map((entry) => entry.item),
      visibleTurnItems: current.map((entry, position) => ({ ...entry, position })),
    };
    const newer = mergeOlderHistoryIntoProjection(projection, [row(5), row(6), row(7)]);
    const merged = mergeOlderHistoryIntoProjection(newer, [row(0), row(2), row(3), row(4)]);
    expect(merged.visibleTurnItems.map((entry) => entry.sourceItemId)).toEqual(
      Array.from({ length: 10 }, (_, index) => `item-${index}`),
    );
  });

  it.each([false, true])(
    "prepends older rows and dedupes by source identity (overlap %s)",
    (overlap) => {
      const recent = [row(2), row(3)];
      const projection = {
        ...v2Projection,
        turnItems: recent.map((entry) => entry.item),
        visibleTurnItems: recent.map((entry, position) => ({ ...entry, position })),
      };
      const older = [row(0), row(1), overlap ? row(2) : row(1)];
      const merged = mergeOlderHistoryIntoProjection(projection, older);
      expect(merged.visibleTurnItems.map((entry) => entry.sourceItemId)).toEqual([
        "item-0",
        "item-1",
        "item-2",
        "item-3",
      ]);
      expect(merged.visibleTurnItems.map((entry) => entry.position)).toEqual([0, 1, 2, 3]);
      expect(merged.turnItems.map((item) => item.id)).toEqual([
        "item-2",
        "item-3",
        "item-0",
        "item-1",
      ]);
    },
  );

  it("fills inherited activity without confusing identical item IDs from different source threads", () => {
    const inherited = (index: number) => ({
      ...row(index),
      visibility: "inherited" as const,
      sourceThreadId: "fork-source" as never,
    });
    const local = row(1);
    const preview = { ...inherited(1), item: { ...row(1).item, title: "newer inherited title" } };
    const projection = {
      ...v2Projection,
      turnItems: [local.item],
      visibleTurnItems: [preview, local],
    };
    const merged = mergeOlderHistoryIntoProjection(projection, [inherited(0), inherited(1)]);
    expect(
      merged.visibleTurnItems.map((entry) => [entry.sourceThreadId, entry.sourceItemId]),
    ).toEqual([
      ["fork-source", "item-0"],
      ["fork-source", "item-1"],
      [v2ThreadId, "item-1"],
    ]);
    expect(merged.visibleTurnItems[1]?.item).toBe(preview.item);
    const saved = projectionForCache(merged, threadCacheWindow(projection, "earlier"));
    expect(saved.visibleTurnItems).toEqual([
      { ...preview, position: 0 },
      { ...local, position: 1 },
    ]);
    expect(merged.turnItems).toEqual([local.item]);
    expect(mergeOlderHistoryIntoProjection(merged, [inherited(0), inherited(1)])).toBe(merged);
  });

  it("retains live rows that arrived after the older page was fetched", () => {
    const live = [row(5), row(6)];
    const projection = {
      ...v2Projection,
      turnItems: live.map((entry) => entry.item),
      visibleTurnItems: live.map((entry, position) => ({ ...entry, position })),
    };
    const older = [row(3), row(4)];
    const merged = mergeOlderHistoryIntoProjection(projection, older);
    expect(merged.visibleTurnItems.map((entry) => entry.sourceItemId)).toEqual([
      "item-3",
      "item-4",
      "item-5",
      "item-6",
    ]);
  });

  it("keeps an older answer before a full page that only covers the later part of a conversation page", () => {
    const [question, olderAnswer, reasoningA, reasoningB, reasoningC, newerAnswer] = [
      row(0),
      row(1),
      row(2),
      row(3),
      row(4),
      row(5),
    ];
    const window = [row(6), row(7)];
    const projection = {
      ...v2Projection,
      turnItems: window.map((entry) => entry.item),
      visibleTurnItems: window.map((entry, position) => ({ ...entry, position })),
    };
    const conversation = mergeOlderHistoryIntoProjection(projection, [
      question,
      olderAnswer,
      newerAnswer,
    ]);
    const full = mergeOlderHistoryIntoProjection(conversation, [
      reasoningA,
      reasoningB,
      reasoningC,
      newerAnswer,
    ]);
    expect(full.visibleTurnItems.map((entry) => entry.sourceItemId)).toEqual([
      "item-0",
      "item-1",
      "item-2",
      "item-3",
      "item-4",
      "item-5",
      "item-6",
      "item-7",
    ]);
  });

  it("does not resurrect a local item hidden while an older page was in flight", () => {
    const stalePageRow = row(1);
    const currentItem = {
      ...stalePageRow.item,
      output: "newer live output",
      updatedAt: DateTime.makeUnsafe("2026-06-20T00:00:01.000Z"),
    };
    const projection = {
      ...v2Projection,
      turnItems: [currentItem],
      visibleTurnItems: [],
    };

    const merged = mergeOlderHistoryIntoProjection(projection, [stalePageRow]);

    expect(merged).toBe(projection);
    expect(merged.turnItems).toEqual([currentItem]);
    expect(merged.visibleTurnItems).toEqual([]);
  });

  describe("keepOlderHistory", () => {
    const window = (...indexes: number[]) => {
      const rows = indexes.map(row);
      return {
        ...v2Projection,
        turnItems: rows.map((entry) => entry.item),
        visibleTurnItems: rows.map((entry, position) => ({ ...entry, position })),
      };
    };
    const history = {
      historyCursor: "older-cursor",
      hasMoreHistory: true,
      loading: false,
      error: "offline",
      expanded: true,
      latestLocalTurnOrdinal: 7,
    };
    const ids = (projection: { visibleTurnItems: ReadonlyArray<{ sourceItemId: unknown }> }) =>
      projection.visibleTurnItems.map((entry) => entry.sourceItemId);

    it("keeps loaded pages in front of a fresh snapshot, with the cursor that continues them", () => {
      const kept = keepOlderHistory(window(4, 5, 6, 7), 8, {
        projection: window(1, 2, 3, 4, 5),
        history,
      });
      expect(ids(kept!.projection)).toEqual([1, 2, 3, 4, 5, 6, 7].map((n) => `item-${n}`));
      expect(kept!.projection.visibleTurnItems.map((entry) => entry.position)).toEqual([
        0, 1, 2, 3, 4, 5, 6,
      ]);
      expect(kept!.history).toEqual({ ...history, error: null, latestLocalTurnOrdinal: 8 });
    });

    it("lets the snapshot replace the chat when nothing is older or the two do not meet", () => {
      expect(keepOlderHistory(window(4, 5), 8, { projection: window(4, 5), history })).toBeNull();
      expect(
        keepOlderHistory(window(8, 9), 9, { projection: window(1, 2, 3), history }),
      ).toBeNull();
      expect(keepOlderHistory(window(), 9, { projection: window(1), history })).toBeNull();
    });

    it("reloads older pages when a reset cannot identify every newly hidden turn", () => {
      const lastId = RunId.make("previously-hidden");
      const previous = {
        projection: { ...window(1, 2, 3), rolledBackRuns: { count: 1, lastId } },
        history,
      };
      // A repair hid an earlier turn, or the reader missed two undos.
      for (const rolledBackRuns of [
        { count: 2, lastId },
        { count: 3, lastId: RunId.make("another") },
      ]) {
        expect(keepOlderHistory({ ...window(3, 4), rolledBackRuns }, 5, previous)).toBeNull();
      }
    });

    it("drops exactly the undone turns the server names, however many", () => {
      const [first, second, good] = ["first", "second", "good"].map((id) => RunId.make(id));
      const of = (index: number, runId: RunId) => ({
        ...row(index),
        item: { ...row(index).item, runId },
      });
      const previous = window(1, 2, 3, 4);
      const kept = keepOlderHistory(
        {
          ...window(4, 5),
          rolledBackRuns: { count: 2, lastId: second!, runIds: [first!, second!] },
        },
        6,
        {
          projection: {
            ...previous,
            visibleTurnItems: [of(0, good!), of(1, first!), of(2, second!), row(3), row(4)],
          },
          history,
        },
      );
      expect(ids(kept!.projection)).toEqual(["item-0", "item-3", "item-4", "item-5"]);
      expect(kept!.history.historyCursor).toBe("older-cursor");
    });

    describe("a subagent that another chat took over while disconnected", () => {
      const card = (index: number): OrchestrationV2ProjectedTurnItem => ({
        ...row(index),
        sourceItemId: "card" as never,
        item: {
          ...row(index).item,
          id: "card",
          type: "subagent",
          subagentId: "task",
        } as never,
      });
      const notice = (index: number): OrchestrationV2ProjectedTurnItem => ({
        ...row(index),
        item: {
          ...row(index).item,
          type: "system_notice",
          message: "Moved 1 subagent.",
          movedSubagents: { threadId: "other", taskIds: ["task"] },
        } as never,
      });
      const chat = (...rows: OrchestrationV2ProjectedTurnItem[]) => ({
        ...v2Projection,
        turnItems: rows.map((entry) => entry.item),
        visibleTurnItems: rows.map((entry, position) => ({ ...entry, position })),
      });
      const previous = { projection: chat(row(1), card(2), row(3), row(4)), history };

      it("leaves with its card", () => {
        const kept = keepOlderHistory(chat(row(3), row(4), notice(5)), 6, previous);
        expect(ids(kept!.projection)).toEqual(["item-1", "item-3", "item-4", "item-5"]);
        expect(kept!.projection.turnItems.map((item) => item.id)).not.toContain("card");
      });

      it("shows its card once, at the new place, when it came back", () => {
        const kept = keepOlderHistory(chat(row(3), row(4), notice(5), card(6)), 7, previous);
        expect(ids(kept!.projection)).toEqual(["item-1", "item-3", "item-4", "item-5", "card"]);
      });

      it("does not take the returned card for the place where both windows meet", () => {
        expect(keepOlderHistory(chat(card(6), row(7)), 8, previous)).toBeNull();
      });
    });

    it("settles an older step that ended while disconnected", () => {
      const nodeId = "node-1" as never;
      const previous = window(1, 2, 3);
      const running = { ...row(1).item, nodeId, status: "running" as const, completedAt: null };
      const snapshot = {
        ...window(3, 4),
        nodes: [{ id: nodeId, status: "completed", completedAt: NOW } as never],
      };
      const kept = keepOlderHistory(snapshot, 5, {
        projection: {
          ...previous,
          visibleTurnItems: [{ ...row(1), item: running }, ...previous.visibleTurnItems.slice(1)],
        },
        history,
      });
      expect(kept!.projection.visibleTurnItems[0]!.item).toMatchObject({
        status: "completed",
        completedAt: NOW,
      });
    });

    it("collapses bridged gaps when a reconnect snapshot starts inside an earlier jump window", () => {
      const point = (index: number) => ({ id: row(index).sourceItemId, ordinal: index + 1 });
      const withHoles: ThreadHistoryMeta = {
        ...history,
        historyCursor: "c90",
        hasMoreHistory: true,
        windows: [
          { first: point(10), next: point(20), cursor: "c10" },
          { first: point(90), next: null, cursor: "c90" },
        ],
      };
      // Reconnect snapshot covers [15..100], bridging the old [20..90) gap.
      const kept = keepOlderHistory(window(15, 16, 17, 90, 91), 92, {
        projection: window(10, 11, 15, 16, 90, 91),
        history: withHoles,
      });
      expect(kept).not.toBeNull();
      expect(ids(kept!.projection)).toEqual([
        "item-10",
        "item-11",
        "item-15",
        "item-16",
        "item-17",
        "item-90",
        "item-91",
      ]);
      expect(kept!.history.windows).toBeUndefined();
      expect(kept!.history.historyCursor).toBe("c10");
      expect(kept!.history.hasMoreHistory).toBe(true);
    });

    it("keeps chronological order when a reconnect snapshot overlaps a chat with holes and a late-updated row", () => {
      const point = (index: number) => ({ id: row(index).sourceItemId, ordinal: index + 1 });
      const withHoles: ThreadHistoryMeta = {
        ...history,
        historyCursor: "c90",
        hasMoreHistory: true,
        windows: [
          { first: point(5), next: point(10), cursor: "c5" },
          { first: point(90), next: null, cursor: "c90" },
        ],
      };
      // Snapshot starts at item 91, and also carries a late-updated item 88 that precedes 90.
      const kept = keepOlderHistory(window(91, 88, 92), 93, {
        projection: window(5, 6, 90, 91),
        history: withHoles,
      });
      expect(kept).not.toBeNull();
      expect(kept!.projection.visibleTurnItems.map((entry) => entry.item.ordinal)).toEqual([
        6, 7, 89, 91, 92, 93,
      ]);
      expect(kept!.history.windows).toEqual(withHoles.windows);
    });
  });

  it("marks history expanded after a successful page", () => {
    const next = applyHistoryPageMeta(
      {
        historyCursor: "cursor-a",
        hasMoreHistory: true,
        loading: true,
        error: null,
        expanded: false,
        latestLocalTurnOrdinal: 42,
      },
      { nextCursor: "cursor-b", hasMoreHistory: true },
    );
    expect(next).toEqual({
      historyCursor: "cursor-b",
      hasMoreHistory: true,
      loading: false,
      error: null,
      expanded: true,
      latestLocalTurnOrdinal: 42,
    });
  });

  it("only applies history responses for the active request cursor", () => {
    expect(isActiveHistoryRequestCursor("cursor-a", { historyCursor: "cursor-a" })).toBe(true);
    expect(isActiveHistoryRequestCursor("cursor-a", { historyCursor: "cursor-b" })).toBe(false);
    expect(isActiveHistoryRequestCursor("cursor-a", { historyCursor: null })).toBe(false);
  });

  it("clears loading on interrupt only for the active request cursor", () => {
    const loading = {
      historyCursor: "cursor-a",
      hasMoreHistory: true,
      loading: true,
      error: null,
      expanded: false,
      latestLocalTurnOrdinal: 10,
    };
    expect(clearActiveHistoryLoading("cursor-a", loading)).toEqual({
      ...loading,
      loading: false,
    });
    // Stale cursor must not mutate replacement progressive meta.
    expect(
      clearActiveHistoryLoading("cursor-a", { ...loading, historyCursor: "cursor-b" }),
    ).toEqual({ ...loading, historyCursor: "cursor-b" });
    // Already idle: identity-preserving no-op shape.
    const idle = { ...loading, loading: false };
    expect(clearActiveHistoryLoading("cursor-a", idle)).toBe(idle);
  });

  it("shows the load-earlier control when history remains or a local error is set", () => {
    expect(
      shouldShowLoadEarlierControl({
        historyCursor: "c",
        hasMoreHistory: true,
        loading: false,
        error: null,
        expanded: false,
        latestLocalTurnOrdinal: null,
      }),
    ).toBe(true);
    expect(
      shouldShowLoadEarlierControl({
        historyCursor: null,
        hasMoreHistory: false,
        loading: false,
        error: "Could not load earlier activity.",
        expanded: true,
        latestLocalTurnOrdinal: null,
      }),
    ).toBe(true);
    expect(
      shouldShowLoadEarlierControl({
        historyCursor: null,
        hasMoreHistory: false,
        loading: false,
        error: null,
        expanded: false,
        latestLocalTurnOrdinal: null,
      }),
    ).toBe(false);
  });

  it("retains merged older rows when a live turn-item update arrives", () => {
    const recent = [row(2), row(3)];
    const projection = {
      ...v2Projection,
      turnItems: recent.map((entry) => entry.item),
      visibleTurnItems: recent.map((entry, position) => ({ ...entry, position })),
    };
    const merged = mergeOlderHistoryIntoProjection(projection, [row(0), row(1)]);
    const liveItem = {
      ...row(3).item,
      output: "streamed",
    };
    const next = applyOrchestrationV2ProjectionEvent(merged, {
      id: "event-live-item" as never,
      type: "turn-item.updated",
      threadId: v2ThreadId,
      occurredAt: NOW,
      payload: liveItem,
    } as never);
    expect(next?.visibleTurnItems.map((entry) => entry.sourceItemId)).toEqual([
      "item-0",
      "item-1",
      "item-2",
      "item-3",
    ]);
    expect(next?.visibleTurnItems[3]?.item).toEqual(liveItem);
  });

  it("keeps a history-page interrupt result visible when its request was retained at cold open", () => {
    // Cold bounded window: only a recent filler. Request was retained in
    // turnItems (not visible). Result arrives later via load-earlier merge.
    const runId = "run-interrupt-cold" as never;
    const nodeId = "node-interrupt-cold" as never;
    const recent = row(5);
    const requestItem = {
      id: "item-interrupt-request" as never,
      type: "run_interrupt_request" as const,
      threadId: v2ThreadId,
      runId,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "completed" as const,
      title: null,
      message: "Stopping",
      startedAt: NOW,
      completedAt: NOW,
      updatedAt: NOW,
    };
    const resultItem = {
      id: "item-interrupt-result" as never,
      type: "run_interrupt_result" as const,
      threadId: v2ThreadId,
      runId,
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 2,
      status: "completed" as const,
      title: null,
      message: "Stopped",
      startedAt: NOW,
      completedAt: NOW,
      updatedAt: NOW,
    };
    const resultRow = {
      position: 0,
      visibility: "local" as const,
      sourceThreadId: v2ThreadId,
      sourceItemId: resultItem.id,
      item: resultItem,
    };
    const coldOpen = {
      ...v2Projection,
      runs: [
        {
          id: runId,
          threadId: v2ThreadId,
          ordinal: 1,
          providerInstanceId: "codex" as never,
          modelSelection: { instanceId: "codex" as never, model: "gpt-5" },
          providerThreadId: null,
          userMessageId: "message-1" as never,
          rootNodeId: nodeId,
          activeAttemptId: null,
          status: "running" as const,
          requestedAt: NOW,
          startedAt: NOW,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      ],
      attempts: [
        {
          id: "attempt-1" as never,
          runId,
          attemptOrdinal: 1,
          rootNodeId: nodeId,
          providerInstanceId: "codex" as never,
          providerThreadId: "provider-thread-1" as never,
          providerTurnId: null,
          reason: "initial" as const,
          status: "running" as const,
          startedAt: NOW,
          completedAt: null,
        },
      ],
      // Request retained from full projection; no result yet in the window.
      turnItems: [requestItem, recent.item],
      visibleTurnItems: [{ ...recent, position: 0 }],
    };

    const requestMerged = mergeOlderHistoryIntoProjection(coldOpen, [
      {
        position: 0,
        visibility: "local",
        sourceThreadId: v2ThreadId,
        sourceItemId: requestItem.id,
        item: requestItem,
      },
    ]);
    expect(requestMerged.visibleTurnItems.map((entry) => String(entry.sourceItemId))).toEqual([
      "item-interrupt-request",
      "item-5",
    ]);

    const rolledBackRequestMerged = mergeOlderHistoryIntoProjection(
      {
        ...coldOpen,
        runs: coldOpen.runs.map((run) => ({
          ...run,
          status: "rolled_back" as const,
          completedAt: NOW,
        })),
      },
      [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: v2ThreadId,
          sourceItemId: requestItem.id,
          item: requestItem,
        },
      ],
    );
    expect(
      rolledBackRequestMerged.visibleTurnItems.map((entry) => String(entry.sourceItemId)),
    ).toEqual(["item-5"]);

    const merged = mergeOlderHistoryIntoProjection(coldOpen, [resultRow]);
    expect(merged.visibleTurnItems.map((entry) => String(entry.sourceItemId))).toEqual([
      "item-interrupt-result",
      "item-5",
    ]);
    expect(merged.turnItems.some((item) => item.type === "run_interrupt_request")).toBe(true);
    expect(merged.turnItems.some((item) => item.type === "run_interrupt_result")).toBe(true);

    const attemptSuperseded = applyOrchestrationV2ProjectionEvent(
      merged,
      {
        id: "event-attempt-superseded" as never,
        type: "run-attempt.updated",
        threadId: v2ThreadId,
        runId,
        occurredAt: NOW,
        payload: {
          id: "attempt-1" as never,
          runId,
          attemptOrdinal: 1,
          rootNodeId: nodeId,
          providerInstanceId: "codex" as never,
          providerThreadId: "provider-thread-1" as never,
          providerTurnId: null,
          reason: "initial",
          status: "superseded",
          startedAt: NOW,
          completedAt: NOW,
        },
      } as never,
      { partialTimeline: true },
    );

    expect(attemptSuperseded?.visibleTurnItems.map((entry) => String(entry.sourceItemId))).toEqual([
      "item-interrupt-result",
      "item-5",
    ]);

    // Without the cold-open retained request, the same update would hide the result.
    const withoutRequest = {
      ...merged,
      turnItems: merged.turnItems.filter((item) => item.type !== "run_interrupt_request"),
    };
    const hidden = applyOrchestrationV2ProjectionEvent(
      withoutRequest,
      {
        id: "event-attempt-superseded-missing" as never,
        type: "run-attempt.updated",
        threadId: v2ThreadId,
        runId,
        occurredAt: NOW,
        payload: {
          id: "attempt-1" as never,
          runId,
          attemptOrdinal: 1,
          rootNodeId: nodeId,
          providerInstanceId: "codex" as never,
          providerThreadId: "provider-thread-1" as never,
          providerTurnId: null,
          reason: "initial",
          status: "superseded",
          startedAt: NOW,
          completedAt: NOW,
        },
      } as never,
      { partialTimeline: true },
    );
    expect(hidden?.visibleTurnItems.map((entry) => String(entry.sourceItemId))).toEqual(["item-5"]);
  });
});
