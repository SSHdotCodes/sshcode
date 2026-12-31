import { observeResize } from "~/lib/observeResize";
import { fileChipPath } from "../../lib/fileChipPath";
import {
  countThreadSearchOccurrences,
  findThreadSearchOccurrences,
} from "@t3tools/shared/threadSearch";
import { useEffect, useLayoutEffect, useRef } from "react";
import { fileLocationAlias, THREAD_FIND_BLOCK_TAGS } from "@t3tools/shared/threadFindText";

const THREAD_FIND_HIGHLIGHT_NAME = "t3-thread-find";
const THREAD_FIND_ACTIVE_HIGHLIGHT_NAME = "t3-thread-find-active";

const THREAD_FIND_TEXT_SELECTOR = "[data-thread-find-text]";
const THREAD_FIND_IGNORE_SELECTOR = "[data-thread-find-ignore]";
/** Names the entry a text belongs to, where one row shows several: the cards of subagents. */
const THREAD_FIND_ENTRY_ATTRIBUTE = "data-thread-find-entry";

/** Marks one text on a subagent's card for find. Nothing where the card stands for a notice. */
export const threadFindEntryProps = (entryId: string | undefined) =>
  entryId === undefined
    ? {}
    : { "data-thread-find-text": "true", [THREAD_FIND_ENTRY_ATTRIBUTE]: entryId };

/** Whether the row's texts belong to entries of their own instead of the row's. */
export const rowNamesFindEntries = (row: Element) =>
  row.querySelector(`[${THREAD_FIND_ENTRY_ATTRIBUTE}]`) !== null;

interface ThreadFindRange {
  /** The entry it counts for; most rows show one entry under its own id. */
  readonly rowId: string;
  readonly occurrence: number;
  readonly range: Range;
}

/** Collects visible occurrences without modifying rendered markdown. */
export function collectThreadFindRanges(container: HTMLElement, query: string): ThreadFindRange[] {
  if (query.length === 0) return [];

  const ranges: ThreadFindRange[] = [];
  const occurrenceByRowId = new Map<string, number>();

  for (const scope of container.querySelectorAll(THREAD_FIND_TEXT_SELECTOR)) {
    if (scope.parentElement?.closest(THREAD_FIND_TEXT_SELECTOR)) continue;
    const rowId =
      scope.getAttribute(THREAD_FIND_ENTRY_ATTRIBUTE) ??
      scope.closest("[data-timeline-row-id]")?.getAttribute("data-timeline-row-id");
    if (!rowId) continue;

    let text = "";
    // A drawn formula is found by its source and highlighted as a whole.
    let nodes: { node: Node; start: number; end: number; whole?: boolean }[] = [];
    const flush = () => {
      // Offsets ascend, so both node cursors only move forward: linear in text nodes.
      let startIndex = 0;
      let endIndex = 0;
      for (const offset of findThreadSearchOccurrences(text, query)) {
        while (startIndex < nodes.length && nodes[startIndex]!.end <= offset) startIndex++;
        if (endIndex < startIndex) endIndex = startIndex;
        while (endIndex < nodes.length && nodes[endIndex]!.end < offset + query.length) endIndex++;
        const start = nodes[startIndex];
        const end = nodes[endIndex];
        if (!start || !end) continue;
        const range = container.ownerDocument.createRange();
        if (start.whole) range.setStartBefore(start.node);
        else range.setStart(start.node, offset - start.start);
        if (end.whole) range.setEndAfter(end.node);
        else range.setEnd(end.node, offset + query.length - end.start);
        const occurrence = occurrenceByRowId.get(rowId) ?? 0;
        ranges.push({ rowId, occurrence, range });
        occurrenceByRowId.set(rowId, occurrence + 1);
      }
      text = "";
      nodes = [];
    };
    const visitFormula = (formula: Element, source: string) => {
      const lines = source.split("\n");
      for (const line of lines) {
        if (lines.length > 1) flush();
        const start = text.length;
        // The searched text is Markdown's reading of the source, without its escapes.
        text += line.replace(/\\([!-/:-@[-`{-~])/g, "$1");
        nodes.push({ node: formula, start, end: text.length, whole: true });
      }
      if (lines.length > 1) flush();
    };
    const visit = (node: Node, inPre = false) => {
      const element = node.nodeType === 1 ? (node as Element) : null;
      if (element?.matches("svg")) return;
      if (element?.hasAttribute("data-markdown-file-link")) {
        const filePath = fileChipPath(element);
        const label = element.textContent ?? "";
        const source = element.getAttribute("data-markdown-copy");
        const alias =
          source === filePath || source?.startsWith("`")
            ? fileLocationAlias(filePath, label)
            : null;
        if (alias && countThreadSearchOccurrences(alias, query)) {
          flush();
          text = query;
          nodes.push({ node: element, start: 0, end: text.length, whole: true });
          flush();
          return;
        }
      }
      if (element?.hasAttribute("data-markdown-math")) {
        visitFormula(element, element.getAttribute("data-markdown-copy") ?? "");
        return;
      }
      if (element?.matches(`${THREAD_FIND_IGNORE_SELECTOR}, [role="toolbar"]`)) {
        flush();
        const name = element.getAttribute("data-thread-find-attachment");
        if (name) {
          const label = element.querySelector('[data-slot="context-chip-label"]');
          if (label?.textContent === name) visit(label);
          else {
            // A long name is shortened in the middle. Mark the chip for a match in that gap.
            text = name;
            nodes.push({ node: label ?? element, start: 0, end: name.length, whole: true });
          }
          flush();
        }
        return;
      }
      const tag = element?.tagName.toLowerCase() ?? "";
      const block = THREAD_FIND_BLOCK_TAGS.has(tag);
      if (block) flush();
      if (node.nodeType === 3) {
        const value = node.nodeValue ?? "";
        const start = text.length;
        text += inPre ? value : value.replace(/\r?\n/g, " ");
        nodes.push({ node, start, end: text.length });
      }
      for (const child of node.childNodes) visit(child, inPre || tag === "pre");
      if (block) flush();
    };
    visit(scope);
    flush();
  }
  return ranges;
}

/** Ancestors that hide (`hidden`) or clip (`data-thread-find-fold`) text until find opens them. */
const FOLD_SELECTOR = "[hidden], [data-thread-find-fold]";

/** Folds around the range that currently keep it out of sight, innermost first. */
function foldsHiding(range: Range, container: HTMLElement): Element[] {
  const folds: Element[] = [];
  for (
    let fold = range.startContainer.parentElement?.closest(FOLD_SELECTOR);
    fold && container.contains(fold);
    fold = fold.parentElement?.closest(FOLD_SELECTOR)
  ) {
    // A clipped body still shows its first lines; only text past the cutoff is folded.
    if (
      fold.hasAttribute("hidden") ||
      range.getBoundingClientRect().bottom > fold.getBoundingClientRect().bottom
    )
      folds.push(fold);
  }
  return folds;
}

/** Dispatches `beforematch` on each fold hiding the range; returns whether any existed. */
function revealFolded(range: Range, container: HTMLElement): boolean {
  const folds = foldsHiding(range, container);
  for (const fold of folds) fold.dispatchEvent(new Event("beforematch"));
  return folds.length > 0;
}

function affectsSearchableText(record: MutationRecord): boolean {
  if (record.type === "attributes") return true;
  const target =
    record.target.nodeType === 1 ? (record.target as Element) : record.target.parentElement;
  if (target?.closest(THREAD_FIND_TEXT_SELECTOR)) return true;
  // Rows mounting or unmounting add or remove whole searchable scopes.
  const touchesScope = (node: Node) =>
    node.nodeType === 1 &&
    ((node as Element).matches(THREAD_FIND_TEXT_SELECTOR) ||
      (node as Element).querySelector(THREAD_FIND_TEXT_SELECTOR) !== null);
  return [...record.addedNodes, ...record.removedNodes].some(touchesScope);
}

export function useThreadFindHighlights(input: {
  readonly container: HTMLElement | null;
  readonly query: string;
  readonly activeRowId: string | null;
  readonly activeOccurrence: number;
  readonly onActiveRange: (range: Range | null) => void;
}): void {
  const { container, query, activeRowId, activeOccurrence, onActiveRange } = input;

  const paintRef = useRef<ReturnType<typeof makeThreadFindHighlightPainter> | null>(null);
  const selectionRef = useRef({ activeRowId, activeOccurrence, onActiveRange });
  useLayoutEffect(() => {
    selectionRef.current = { activeRowId, activeOccurrence, onActiveRange };
  }, [activeRowId, activeOccurrence, onActiveRange]);

  useEffect(() => {
    if (typeof CSS === "undefined" || !CSS.highlights || typeof Highlight === "undefined") {
      selectionRef.current.onActiveRange(null);
      return;
    }
    if (!container || query.length === 0) {
      selectionRef.current.onActiveRange(null);
      return;
    }

    // Selection changes reuse ranges. Only changed or newly mounted rows
    // need their text walked again; removed rows release their DOM references.
    const cache = new Map<Element, readonly ThreadFindRange[]>();
    const paint = makeThreadFindHighlightPainter(container);
    paintRef.current = paint;
    const repaint = () => {
      const rows = new Set(container.querySelectorAll("[data-timeline-row-id]"));
      const ranges: ThreadFindRange[] = [];
      for (const row of rows) {
        let matches = cache.get(row);
        if (
          !matches ||
          matches.some(
            ({ range }) => !row.contains(range.startContainer) || !row.contains(range.endContainer),
          )
        ) {
          matches = collectThreadFindRanges(row as HTMLElement, query);
          cache.set(row, matches);
        }
        for (const match of matches) ranges.push(match);
      }
      for (const row of cache.keys()) if (!rows.has(row)) cache.delete(row);
      paint.update(cache, ranges, selectionRef.current);
    };
    let frame: number | null = null;
    let dirty = false;
    const schedule = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        if (dirty) repaint();
        else paint.place(cache);
        dirty = false;
      });
    };
    const observer = new MutationObserver((mutations) => {
      // Ignore timer and status mutations outside searchable text and folds.
      const relevant = mutations.filter(affectsSearchableText);
      if (relevant.length === 0) return;
      for (const mutation of relevant) {
        const target =
          mutation.target.nodeType === 1
            ? (mutation.target as Element)
            : mutation.target.parentElement;
        const row = target?.closest("[data-timeline-row-id]");
        if (row) cache.delete(row);
        // A hidden wrapper around rows changes their runs, which are cached with their matches.
        if (mutation.attributeName === "hidden" && target)
          for (const cached of cache.keys()) if (target.contains(cached)) cache.delete(cached);
      }
      dirty = true;
      schedule();
    });
    observer.observe(container, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: [
        "data-wrap",
        "hidden",
        "data-thread-find-fold",
        "data-timeline-row-id",
        "data-thread-find-text",
        THREAD_FIND_ENTRY_ATTRIBUTE,
        "data-thread-find-ignore",
        "data-thread-find-attachment",
      ],
    });
    // The virtual list scrolls inside the viewport. Its scroll events do not bubble.
    container.addEventListener("scroll", schedule, { passive: true, capture: true });
    const stopResize = observeResize(container, schedule);
    // Revealing the first match can synchronously mount or recycle list rows.
    repaint();
    return () => {
      observer.disconnect();
      stopResize();
      container.removeEventListener("scroll", schedule, true);
      if (frame !== null) cancelAnimationFrame(frame);
      cache.clear();
      paintRef.current = null;
      paint.dispose();
    };
  }, [container, query]);

  useEffect(() => {
    paintRef.current?.select({ activeRowId, activeOccurrence, onActiveRange });
  }, [activeOccurrence, activeRowId, onActiveRange]);
}

type ThreadFindSelection = Pick<
  Parameters<typeof useThreadFindHighlights>[0],
  "activeRowId" | "activeOccurrence" | "onActiveRange"
>;

interface TextRun {
  readonly start: number;
  end: number;
  readonly box: Element;
  readonly item: Node | null;
  readonly ordered: boolean;
  readonly hidden: boolean;
}

const INLINE_DISPLAYS = new Set(["inline", "contents"]);
const textRunsByMatches = new WeakMap<readonly ThreadFindRange[], readonly TextRun[]>();

// Splits a row's matches into runs that each lie in one inline formatting context,
// where a later match is never higher on screen. Cells, flex and grid items, and
// inline blocks each start a run, since their text can sit beside earlier text.
function textRuns(row: Element, matches: readonly ThreadFindRange[]): readonly TextRun[] {
  const cached = textRunsByMatches.get(matches);
  if (cached) return cached;
  const displays = new Map<Element, string>();
  const displayOf = (element: Element) => {
    let display = displays.get(element);
    if (display === undefined) {
      display = getComputedStyle(element).display;
      displays.set(element, display);
    }
    return display;
  };
  const columns = new Map<Element, boolean>();
  const inColumns = (element: Element): boolean => {
    let multicol = columns.get(element);
    if (multicol === undefined) {
      const style = getComputedStyle(element);
      multicol =
        style.columnCount !== "auto" ||
        style.columnWidth !== "auto" ||
        (element !== row && element.parentElement !== null && inColumns(element.parentElement));
      columns.set(element, multicol);
    }
    return multicol;
  };
  const runs: TextRun[] = [];
  let text: Node | null = null;
  for (const [index, { range }] of matches.entries()) {
    const last = runs.at(-1);
    if (last && range.startContainer === text) {
      last.end = index + 1;
      continue;
    }
    const parent = range.startContainer.parentElement;
    if (!parent) continue;
    text = range.startContainer;
    let box = parent;
    while (box !== row && box.parentElement && INLINE_DISPLAYS.has(displayOf(box)))
      box = box.parentElement;
    // Text directly inside a flex or grid container is an anonymous item of its own.
    const item = /flex|grid/.test(displayOf(box)) ? text : null;
    const hidden = parent.closest("[hidden]") !== null;
    if (last?.end === index && last.box === box && last.item === item && last.hidden === hidden) {
      last.end = index + 1;
      continue;
    }
    runs.push({ start: index, end: index + 1, box, item, hidden, ordered: !inColumns(box) });
  }
  textRunsByMatches.set(matches, runs);
  return runs;
}

// Blink rebuilds every registered highlight Range on any DOM or style change, so
// only matches within a screen of the viewport are painted; the active one always is.
function matchesInZone(
  row: Element,
  matches: readonly ThreadFindRange[],
  zone: { top: number; bottom: number },
  shown: Set<Range>,
): void {
  const rowBox = row.getBoundingClientRect();
  if (matches.length === 0 || rowBox.bottom < zone.top || rowBox.top > zone.bottom) return;
  const intersects = (rect: DOMRect) => rect.bottom >= zone.top && rect.top <= zone.bottom;
  for (const run of textRuns(row, matches)) {
    if (run.hidden) continue;
    const boxes = run.box.getClientRects();
    if (boxes.length === 0 || ![...boxes].some(intersects)) continue;
    if (!run.ordered) {
      for (let index = run.start; index < run.end; index++)
        if (intersects(matches[index]!.range.getBoundingClientRect()))
          shown.add(matches[index]!.range);
      continue;
    }
    const firstShown = (index: number, high: number): [number, DOMRect | null] => {
      for (; index < high; index++) {
        const rect = matches[index]!.range.getBoundingClientRect();
        if (rect.height > 0) return [index, rect];
      }
      return [high, null];
    };
    const firstWhere = (isPast: (rect: DOMRect) => boolean) => {
      let low = run.start;
      let high = run.end;
      while (low < high) {
        const mid = (low + high) >>> 1;
        const [probe, rect] = firstShown(mid, high);
        if (!rect || isPast(rect)) high = mid;
        else low = probe + 1;
      }
      return low;
    };
    const end = firstWhere((rect) => rect.top > zone.bottom);
    for (let index = firstWhere((rect) => rect.bottom >= zone.top); index < end; index++)
      shown.add(matches[index]!.range);
  }
}

// Highlight names belong to the document. Each split pane owns only its own ranges,
// and may have none while its next matching row is mounting.
let paintingPanes = 0;

function makeThreadFindHighlightPainter(container: HTMLElement) {
  const inactive = CSS.highlights.get(THREAD_FIND_HIGHLIGHT_NAME) ?? new Highlight();
  const active = CSS.highlights.get(THREAD_FIND_ACTIVE_HIGHLIGHT_NAME) ?? new Highlight();
  const zoned = new Set<Range>();
  const windows = new Map<Element, Set<Range>>();
  const rangesByRow = new Map<string, Range[]>();
  let selected: Range | null = null;
  // Only this pane contains these ranges. Toggling highlight styles on the document
  // forces a restyle of every kept chat and sidebar row on each query change.
  container.setAttribute("data-thread-find-highlights", "");
  if (paintingPanes++ === 0) {
    CSS.highlights.set(THREAD_FIND_HIGHLIGHT_NAME, inactive);
    CSS.highlights.set(THREAD_FIND_ACTIVE_HIGHLIGHT_NAME, active);
  }
  const dispose = () => {
    container.removeAttribute("data-thread-find-highlights");
    if (--paintingPanes === 0) {
      CSS.highlights.delete(THREAD_FIND_HIGHLIGHT_NAME);
      CSS.highlights.delete(THREAD_FIND_ACTIVE_HIGHLIGHT_NAME);
    } else {
      if (selected) active.delete(selected);
      for (const range of zoned) inactive.delete(range);
    }
  };
  const show = (range: Range) => {
    zoned.add(range);
    if (range !== selected && foldsHiding(range, container).length === 0) inactive.add(range);
  };
  const hide = (range: Range) => {
    zoned.delete(range);
    inactive.delete(range);
  };
  const place = (rows: ReadonlyMap<Element, readonly ThreadFindRange[]>) => {
    const viewport = container.getBoundingClientRect();
    const zone = { top: viewport.top - viewport.height, bottom: viewport.bottom + viewport.height };
    for (const [row, previous] of windows) {
      if (rows.has(row)) continue;
      for (const range of previous) hide(range);
      windows.delete(row);
    }
    for (const [row, matches] of rows) {
      const shown = new Set<Range>();
      matchesInZone(row, matches, zone, shown);
      const previous = windows.get(row);
      if (previous) for (const range of previous) if (!shown.has(range)) hide(range);
      for (const range of shown) if (!previous?.has(range)) show(range);
      windows.set(row, shown);
    }
  };
  const select = (selection: ThreadFindSelection) => {
    const next =
      selection.activeRowId === null
        ? null
        : (rangesByRow.get(selection.activeRowId)?.[selection.activeOccurrence] ?? null);
    if (selected && selected !== next && zoned.has(selected)) {
      if (foldsHiding(selected, container).length === 0) inactive.add(selected);
    }
    if (selected) active.delete(selected);
    selected = next;
    if (next) inactive.delete(next);
    if (next && revealFolded(next, container)) {
      selection.onActiveRange(null);
    } else {
      if (next) active.add(next);
      selection.onActiveRange(next);
    }
  };
  const update = (
    rows: ReadonlyMap<Element, readonly ThreadFindRange[]>,
    ranges: readonly ThreadFindRange[],
    selection: ThreadFindSelection,
  ) => {
    rangesByRow.clear();
    for (const match of ranges) {
      const row = rangesByRow.get(match.rowId) ?? [];
      row[match.occurrence] = match.range;
      rangesByRow.set(match.rowId, row);
    }
    place(rows);
    select(selection);
  };
  return { update, place, select, dispose };
}
