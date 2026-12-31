import { describe, expect, it } from "vite-plus/test";
import { ThreadId, TurnItemId } from "@t3tools/contracts";
import { galleryHistoryRows, historyGaps, nearbyHistoryGap } from "./timelineHistoryGaps";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

const point = (ordinal: number) => ({ ordinal, id: TurnItemId.make(`item-${ordinal}`) });
const windows = [
  { first: point(1), next: point(6), cursor: null },
  { first: point(20), next: point(26), cursor: "c20" },
  { first: point(90), next: null, cursor: "c90" },
];
const rows = [1, 4, 5, 21, 25, 90, 95].map((ordinal) => ({
  kind: "message",
  id: `message-${ordinal}`,
  projectedItem: { item: point(ordinal) },
})) as MessagesTimelineRow[];

describe("scrolling between distant Find results", () => {
  it("marks both breaks in the transcript, even when the first row is a hidden checkpoint", () => {
    expect(historyGaps(rows, windows)).toEqual([
      { rowIndex: 3, rowId: "message-21", cursor: "c20", nextEntryId: "item-6" },
      { rowIndex: 5, rowId: "message-90", cursor: "c90", nextEntryId: "item-26" },
    ]);
    expect(historyGaps(rows, undefined)).toEqual([]);
  });

  it("keeps the gallery in order when it prepends pages between two loaded results", () => {
    const loaded = [1, 21, 90, 95].map((ordinal) => ({ item: point(ordinal) }));
    const page = [21, 43].map((ordinal) => ({ item: point(ordinal) }));
    const seed = galleryHistoryRows(loaded, windows);
    const ids = new Set(seed.map(({ item }) => item.id));
    const items = [...page.filter(({ item }) => !ids.has(item.id)), ...seed];
    expect(items.map(({ item }) => item.ordinal)).toEqual([21, 43, 90, 95]);
    expect(galleryHistoryRows(loaded, undefined)).toBe(loaded);
  });

  it("places the break and seeds the gallery at the local tail after a fork jump", () => {
    const root = ThreadId.make("root");
    const child = ThreadId.make("child");
    const forkOrder = [root, child];
    const inherited = { ...point(500), threadId: root };
    const local = { ...point(1), threadId: child };
    const ranges = [
      { first: inherited, next: { ...point(501), threadId: root }, cursor: "root", forkOrder },
      { first: local, next: null, cursor: "tail", forkOrder },
    ];
    const loaded = [inherited, local].map((item) => ({ item }));
    const messages = loaded.map((projectedItem) => ({
      kind: "message",
      id: `message-${projectedItem.item.id}`,
      projectedItem,
    })) as MessagesTimelineRow[];
    expect(historyGaps(messages, ranges)).toEqual([
      { rowIndex: 1, rowId: `message-${local.id}`, cursor: "tail", nextEntryId: "item-501" },
    ]);
    expect(galleryHistoryRows(loaded, ranges)).toEqual([loaded[1]]);
  });

  it("reads toward the missing rows from the side the reader approached", () => {
    const gaps = historyGaps(rows, windows);
    const position = (index: number) => index * 1000;
    const read = (top: number, direction: 1 | -1) =>
      nearbyHistoryGap(gaps, position, top, 500, direction);
    expect(read(1900, 1)).toEqual({ throughEntryId: "item-6" });
    expect(read(3300, -1)).toEqual({ cursor: "c20" });
    expect(read(3700, -1)).toBeUndefined();
    expect(read(3700, 1)).toBeUndefined();
    expect(read(4200, 1)).toEqual({ throughEntryId: "item-26" });
    expect(read(4200, -1)).toBeUndefined();
    expect(read(5350, -1)).toEqual({ cursor: "c90" });
    expect(read(5350, 1)).toBeUndefined();
  });

  it("falls back to reading backwards from the gap cursor when the older edge was removed", () => {
    const gaps = historyGaps(rows, windows);
    const position = (index: number) => index * 1000;
    expect(nearbyHistoryGap(gaps, position, 1900, 500, 1, "item-6")).toEqual({ cursor: "c20" });
    expect(nearbyHistoryGap(gaps, position, 4200, 500, 1, "item-6")).toEqual({
      throughEntryId: "item-26",
    });
  });
});
