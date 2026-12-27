import type { ThreadFindStart } from "./threadFind";
import { collectThreadFindRanges, rowNamesFindEntries } from "./threadFindHighlights";

/** Anchor to the first row being read, skipping occurrences above its viewport. */
export function readThreadFindPosition(
  container: HTMLElement,
  query: string,
  resolveEntry: (rowId: string) => string | undefined,
  contentInsetEndAdjustment: number,
): ThreadFindStart | undefined {
  const viewport = container.getBoundingClientRect();
  for (const row of container.querySelectorAll<HTMLElement>("[data-timeline-row-id]")) {
    const rect = row.getBoundingClientRect();
    if (rect.bottom <= viewport.top || rect.top >= viewport.bottom - contentInsetEndAdjustment)
      continue;
    const matches = collectThreadFindRanges(row, query);
    const next = matches.find((match) => match.range.getBoundingClientRect().bottom > viewport.top);
    const cards = rowNamesFindEntries(row);
    if (cards && next) return { entryId: next.rowId, occurrence: next.occurrence };
    const rowId = row.dataset.timelineRowId;
    const entryId = rowId ? resolveEntry(rowId) : undefined;
    if (!entryId) continue;
    // Cards have entries of their own, so what they matched says nothing about this one.
    return { entryId, occurrence: next?.occurrence ?? (cards ? 0 : matches.length) };
  }
  return undefined;
}
