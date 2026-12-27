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

/** Read only a searchable occurrence in this pane. A selection in another chat or
 * the composer must never become a query sent to this chat's computer. */
export function readThreadFindSelection(container: HTMLElement) {
  const selection = container.ownerDocument.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return;
  const range = selection.getRangeAt(0);
  const node = range.commonAncestorContainer;
  if (!container.contains(node)) return;
  const element = node.nodeType === 1 ? (node as Element) : node.parentElement;
  const row = element
    ?.closest("[data-thread-find-text]")
    ?.closest<HTMLElement>("[data-timeline-row-id]");
  if (!row) return;
  const query = range.toString().trim();
  if (!query || query.length > 200 || /[\r\n]/.test(query)) return;
  const match = collectThreadFindRanges(row, query).find(
    ({ range: candidate }) =>
      range.comparePoint(candidate.startContainer, candidate.startOffset) === 0 &&
      range.comparePoint(candidate.endContainer, candidate.endOffset) === 0,
  );
  if (match) return { query, start: { entryId: match.rowId, occurrence: match.occurrence } };
}
