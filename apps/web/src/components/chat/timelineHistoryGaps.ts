import {
  compareHistoryItems,
  type ThreadHistoryWindow,
} from "@t3tools/client-runtime/state/threads";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

interface HistoryGap {
  readonly rowIndex: number;
  /** Null when an undo left no visible row after this gap. */
  readonly rowId: string | null;
  readonly cursor: string;
  readonly nextEntryId: string;
}

const NO_GAPS: readonly HistoryGap[] = [];

/** Put each gap before the first visible row of the following window. */
export function historyGaps(
  rows: readonly MessagesTimelineRow[],
  windows: readonly ThreadHistoryWindow[] | undefined,
): readonly HistoryGap[] {
  if (!windows) return NO_GAPS;
  const result: HistoryGap[] = [];
  let rowIndex = 0;
  for (let i = 1; i < windows.length; i++) {
    const { first, cursor, forkOrder } = windows[i]!;
    const next = windows[i - 1]!.next;
    if (!cursor || !next) continue;
    while (rowIndex < rows.length) {
      const row = rows[rowIndex]!;
      const projected =
        "projectedItem" in row
          ? row.projectedItem
          : row.kind === "work" || row.kind === "work-live"
            ? row.groupedEntries[0]?.projectedItem
            : undefined;
      if (projected && compareHistoryItems(projected.item, first, forkOrder) >= 0) break;
      rowIndex++;
    }
    result.push({ rowIndex, rowId: rows[rowIndex]?.id ?? null, cursor, nextEntryId: next.id });
  }
  return result;
}

/** Never follow a gap in the opposite direction, or on layout changes alone. */
export function nearbyHistoryGap(
  gaps: readonly HistoryGap[],
  position: (index: number) => number | undefined,
  scroll: number,
  viewport: number,
  direction: 1 | -1,
  unavailableEntryId?: string,
) {
  if (!(viewport > 0)) return;
  const margin = Math.min(1400, viewport * 1.25);
  for (const gap of gaps) {
    const top = position(gap.rowIndex);
    if (top === undefined) continue;
    const delta = top - scroll;
    if (direction === 1 && delta >= 0 && delta <= viewport + margin)
      return gap.nextEntryId === unavailableEntryId
        ? { cursor: gap.cursor }
        : { throughEntryId: gap.nextEntryId };
    if (direction === -1 && delta >= -margin && delta <= viewport) return { cursor: gap.cursor };
  }
  return;
}

/** The gallery prepends its own pages to the live cursor. Distant windows
 * belong in those pages, in between the images fetched with them. */
export function galleryHistoryRows<T extends { item: ThreadHistoryWindow["first"] }>(
  rows: readonly T[],
  windows: readonly ThreadHistoryWindow[] | undefined,
) {
  const tail = windows?.at(-1);
  return tail
    ? rows.filter(({ item }) => compareHistoryItems(item, tail.first, tail.forkOrder) >= 0)
    : rows;
}
