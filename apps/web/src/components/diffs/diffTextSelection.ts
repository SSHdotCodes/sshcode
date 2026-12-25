import type {
  CodeView,
  CodeViewRenderedDiffItem,
  CodeViewRenderedItem,
  FileDiffMetadata,
  HunkExpansionRegion,
} from "@pierre/diffs";

import { composedSelection, selectsEveryMountedRow } from "../files/mountedRows";

/**
 * Pixels a selection may reach out of view before its far rows are let go: about 1,500 rows. The
 * lines it starts and ends on are remembered from there on. 10,000 mounted rows stall the page.
 */
const REACH_LIMIT = 30_000;

interface Span {
  readonly top: number;
  readonly bottom: number;
}

interface ShownDiff {
  readonly diff: FileDiffMetadata;
  readonly unified: boolean;
  /** Unchanged lines the reader opened, by the hunk they come before. */
  readonly expanded: ReadonlyMap<number, HunkExpansionRegion>;
  readonly expandUnchanged?: boolean | undefined;
  readonly collapsedContextThreshold?: number | undefined;
}

interface Line {
  readonly side: "old" | "new";
  /** Its number on that side. */
  readonly line: number;
}

interface ShownRow extends Line {
  readonly text: string;
}

/**
 * The rows a diff shows, mounted or not, in the order the browser copies them: a split diff's
 * old column comes before its new one. Unchanged lines that are folded away are left out.
 */
function shownRows({
  diff,
  unified,
  expanded,
  expandUnchanged = false,
  collapsedContextThreshold = 1,
}: ShownDiff): ReadonlyArray<ShownRow> {
  const before: ShownRow[] = [];
  const after = unified ? before : [];
  // A patch without its files holds only the hunks' lines, so an index says nothing by itself.
  let oldOffset = 1;
  let newOffset = 1;
  const add = (rows: ShownRow[], side: Line["side"], from: number, count: number) => {
    const [lines, offset] =
      side === "old" ? [diff.deletionLines, oldOffset] : [diff.additionLines, newOffset];
    for (const [index, line] of lines.slice(from, from + count).entries()) {
      // The last line of a file can lack its line break, and other rows can follow it.
      rows.push({ side, line: from + index + offset, text: line.replace(/\r?\n$/, "") });
    }
  };
  const addUnchanged = (oldFrom: number, newFrom: number, count: number) => {
    if (!unified) add(before, "old", oldFrom, count);
    add(after, "new", newFrom, count);
  };
  const addFolded = (index: number, oldFrom: number, newFrom: number, count: number) => {
    const { fromStart = 0, fromEnd = 0 } = expanded.get(index) ?? {};
    // Only the start of what follows the last hunk can be opened.
    const end = index < diff.hunks.length ? fromEnd : 0;
    if (expandUnchanged || count <= collapsedContextThreshold || fromStart + end >= count)
      return addUnchanged(oldFrom, newFrom, count);
    addUnchanged(oldFrom, newFrom, fromStart);
    addUnchanged(oldFrom + count - end, newFrom + count - end, end);
  };

  let oldNext = 0;
  let newNext = 0;
  for (const [index, hunk] of diff.hunks.entries()) {
    if (diff.isPartial) {
      oldOffset = hunk.deletionStart - hunk.deletionLineIndex;
      newOffset = hunk.additionStart - hunk.additionLineIndex;
    } else {
      const folded = hunk.collapsedBefore;
      addFolded(index, hunk.deletionLineIndex - folded, hunk.additionLineIndex - folded, folded);
    }
    for (const content of hunk.hunkContent) {
      if (content.type === "context") {
        addUnchanged(content.deletionLineIndex, content.additionLineIndex, content.lines);
      } else {
        add(before, "old", content.deletionLineIndex, content.deletions);
        add(after, "new", content.additionLineIndex, content.additions);
      }
    }
    oldNext = hunk.deletionLineIndex + hunk.deletionCount;
    newNext = hunk.additionLineIndex + hunk.additionCount;
  }
  if (!diff.isPartial && diff.hunks.length > 0) {
    const rest = Math.max(0, diff.additionLines.length - newNext);
    addFolded(diff.hunks.length, oldNext, newNext, rest);
  }
  return unified ? before : [...before, ...after];
}

/** The text of every row a diff shows. */
export const shownDiffText = (shown: ShownDiff): string =>
  shownRows(shown)
    .map(({ text }) => text)
    .join("\n");

/** A character in a row, which the row's file, side and line still name once it is unmounted. */
interface Place extends Line {
  readonly file: string;
  readonly offset: number;
  /** Where the row comes in its file: a split diff's old column is before the new one. */
  readonly order: readonly [column: number, index: number];
}

interface Ends {
  readonly from: Place;
  readonly to: Place;
  /** Whether it was selected from its end to its start. */
  readonly backward: boolean;
}

interface MountedRow extends Place {
  readonly row: HTMLElement;
}

const sameLine = (left: Line, right: Line) => left.side === right.side && left.line === right.line;
const sameRow = (left: Place, right: Place) => left.file === right.file && sameLine(left, right);
const samePlace = (left: Place, right: Place) =>
  sameRow(left, right) && left.offset === right.offset;

const isRange = ({ from, to }: Ends) => !samePlace(from, to);

/** The place of a mounted row's first character. */
function mountedRow(row: HTMLElement, file: string): MountedRow {
  const split = row.closest("[data-unified]") === null;
  const newColumn = split && row.closest("[data-additions]") !== null;
  const removed = split ? !newColumn : row.dataset.lineType === "change-deletion";
  const [unifiedIndex, splitIndex] = row.dataset.lineIndex?.split(",") ?? [];
  return {
    row,
    file,
    side: removed ? "old" : "new",
    line: Number(row.dataset.line),
    offset: 0,
    order: [Number(newColumn), Number(split ? splitIndex : unifiedIndex)],
  };
}

/** The node itself, or the element whose shadow tree it is in. */
function lightNode(node: Node): Node {
  const root = node.getRootNode();
  return "host" in root ? lightNode((root as ShadowRoot).host) : node;
}

const TEXT_NODES = 4;

const rowAround = (node: Node) =>
  (node.nodeType === Node.ELEMENT_NODE
    ? (node as Element)
    : node.parentElement
  )?.closest<HTMLElement>("[data-line]");

/** Where a character of a row is in the page. */
function pointInRow(row: HTMLElement, offset: number): readonly [node: Node, offset: number] {
  const texts = row.ownerDocument.createTreeWalker(row, TEXT_NODES);
  let left = offset;
  for (let text = texts.nextNode(); text; text = texts.nextNode()) {
    const length = text.textContent?.length ?? 0;
    if (left <= length) return [text, left];
    left -= length;
  }
  return [row, row.childNodes.length];
}

function offsetInRow(row: HTMLElement, node: Node, offset: number) {
  const range = row.ownerDocument.createRange();
  range.setStart(row, 0);
  range.setEnd(node, offset);
  return range.toString().length;
}

/** Whether a row comes before a point that is in no row. */
function isBefore(row: HTMLElement, node: Node, offset: number): boolean {
  const range = row.ownerDocument.createRange();
  if (row.getRootNode() === node.getRootNode()) {
    range.setStart(node, offset);
    return range.comparePoint(row, 0) < 0;
  }
  const file = lightNode(row);
  const light = lightNode(node);
  if (file.contains(light)) {
    // What the app adds to a file, such as a comment, shows in a slot between its rows.
    let added = light;
    while (added.parentNode && added.parentNode !== file) added = added.parentNode;
    const slot = (added as Partial<Element>).assignedSlot;
    return Boolean(slot && isBefore(row, slot, 0));
  }
  range.setStart(file, 0);
  return range.comparePoint(light, light === node ? offset : 0) > 0;
}

/**
 * The viewer unmounts rows that scroll out of view, and the browser drops them from the selection
 * and from what is copied. This keeps the selected rows mounted. Past a limit it remembers the
 * characters the selection starts and ends on instead: a copy reads what lies between them from
 * the diffs, and rows that return are selected again. Select All is answered with the whole file.
 * Returns the way to stop it.
 */
export function keepDiffSelection<LAnnotation>(viewer: CodeView<LAnnotation, undefined>) {
  const scroller = viewer.getContainerElement();
  if (!scroller) return () => {};
  const doc = scroller.ownerDocument;
  /** What the reader selected, mounted or not. A click starts and ends on one character. */
  let ends: Ends | undefined;
  /** Where it starts and ends in the viewer's content. */
  let held: Span | undefined;
  /** Where the browser's selection starts or ends instead, while an end's own row is unmounted. */
  let stands: ReadonlyArray<{ readonly at: Place; readonly end: Place }> = [];
  /** Whether the browser moved an end itself, or forgot where a drag started. */
  let displaced = false;
  /** Whether the pointer is down, and has yet to start a selection. */
  let pressed: "yes" | "new" | undefined;

  // The viewer sets this span on every frame, then mounts the rows in it and unmounts the others.
  // It has no option to keep some, so the span is widened as it is set.
  let mounted: Span = viewer["windowSpecs"];
  Object.defineProperty(viewer, "windowSpecs", {
    configurable: true,
    enumerable: true,
    get: () => mounted,
    set: (next: Span) => {
      const top = Math.min(next.top, held?.top ?? next.top);
      const bottom = Math.max(next.bottom, held?.bottom ?? next.bottom);
      const tooFar = Math.max(next.top - top, bottom - next.bottom) > REACH_LIMIT;
      mounted = tooFar ? next : { top, bottom };
      // Once the rows of this frame are in place.
      if (ends && isRange(ends)) queueMicrotask(drawn);
    },
  });

  const files = () =>
    viewer
      .getRenderedItems()
      .flatMap(({ id, element }) => (element.shadowRoot ? [{ id, root: element.shadowRoot }] : []));
  const rowsLike = (selector: string): ReadonlyArray<MountedRow> =>
    files().flatMap(({ id, root }) =>
      Array.from(root.querySelectorAll<HTMLElement>(selector), (row) => mountedRow(row, id)),
    );
  const rowOf = (place: Place) =>
    rowsLike(`[data-line="${place.line}"]`).find((row) => sameRow(row, place))?.row;
  const fileIndex = ({ file }: Place) => viewer["idToItem"].get(file)?.index ?? -1;
  const compare = (left: Place, right: Place) =>
    fileIndex(left) - fileIndex(right) ||
    left.order[0] - right.order[0] ||
    left.order[1] - right.order[1];

  /** Where the browser moves an end to when the end's row is unmounted or drawn anew. */
  const isAroundRows = (node: Node) =>
    scroller.contains(lightNode(node)) &&
    Boolean((node as Partial<ParentNode>).querySelector?.("[data-line], diffs-container"));

  /** What the reader meant with one end of the browser's selection. */
  const endAt = (range: StaticRange, side: "from" | "to"): Place | undefined => {
    const [node, offset] =
      side === "from"
        ? [range.startContainer, range.startOffset]
        : [range.endContainer, range.endOffset];
    const row = rowAround(node);
    const file = row && files().find(({ root }) => root.contains(row));
    if (file) {
      const place = { ...mountedRow(row, file.id), offset: offsetInRow(row, node, offset) };
      return stands.find(({ at }) => samePlace(at, place))?.end ?? place;
    }
    const before = ends?.[side];
    if (before && isAroundRows(node) && (pressed !== "new" || !rowOf(before))) {
      displaced = true;
      return before;
    }
    if (!pressed) return before;
    // On a file's header, between hunks or past the last row.
    const rows = rowsLike("[data-line]");
    if (side === "from") return rows.find(({ row }) => !isBefore(row, node, offset));
    const last = rows.findLast(({ row }) => isBefore(row, node, offset));
    return last && { ...last, offset: last.row.textContent.length };
  };
  const readEnds = (range: StaticRange, backward: boolean): Ends | undefined => {
    // Such as in a comment's text field.
    const isElsewhere = [range.startContainer, range.endContainer].every(
      (node) => !rowAround(node) && !isAroundRows(node),
    );
    if (isElsewhere && !pressed) return undefined;
    const from = endAt(range, "from");
    const to = endAt(range, "to");
    const kept = ends && [from, to].some((end) => end === ends?.from || end === ends?.to);
    const origin = ends?.backward ? ends.to : ends?.from;
    const pointer = backward ? (from ?? to) : (to ?? from);
    // A drag still selects from where it started.
    if (!kept && pressed === "yes" && origin && pointer && !rowOf(origin)) {
      displaced = true;
      return compare(origin, pointer) <= 0
        ? { from: origin, to: pointer, backward: false }
        : { from: pointer, to: origin, backward: true };
    }
    if (!from || !to || compare(from, to) > 0) return undefined;
    // Collapsed while none of the selected rows is mounted.
    if (kept && range.collapsed) return ends;
    if (!kept && pressed) pressed = "yes";
    return { from, to, backward };
  };
  const read = () => {
    displaced = false;
    const range = composedSelection(
      doc,
      files().map(({ root }) => root),
    );
    const backward = doc.getSelection()?.direction === "backward";
    // A drag can end outside of the viewer, as it does to scroll it.
    const start = backward ? range?.endContainer : range?.startContainer;
    const inside = start && (pressed === "yes" || scroller.contains(lightNode(start)));
    ends = range && inside ? readEnds(range, backward) : undefined;
    // The diff can be refreshed without the file.
    if (ends && (fileIndex(ends.from) < 0 || fileIndex(ends.to) < 0)) ends = undefined;
    if (!stands.some(({ end }) => end === ends?.from || end === ends?.to)) stands = [];
    const before = held;
    held = undefined;
    if (ends && isRange(ends)) {
      const origin = scroller.getBoundingClientRect().top - viewer.getScrollTop();
      const first = rowOf(ends.from)?.getBoundingClientRect();
      const last = rowOf(ends.to)?.getBoundingClientRect();
      const top = first ? first.top - origin : before?.top;
      const bottom = last ? last.bottom - origin : before?.bottom;
      if (top !== undefined && bottom !== undefined) held = { top, bottom };
    }
    // Let go of the rows only the selection kept.
    if (before && !held) viewer.render();
  };
  /** Selects the rows that are mounted now, of those the reader selected. */
  const selectMounted = () => {
    // The selection can have moved since the browser last told.
    read();
    if (!ends) return;
    const { from, to, backward } = ends;
    const rows = rowsLike("[data-line]");
    const first = rows.find((row) => compare(row, from) >= 0);
    const last = rows.findLast((row) => compare(row, to) <= 0);
    const next: Array<(typeof stands)[number]> = [];
    const pointOf = (row: MountedRow, end: Place, offset: number) => {
      if (sameRow(row, end)) return pointInRow(row.row, end.offset);
      next.push({ at: { ...row, offset }, end });
      return pointInRow(row.row, offset);
    };
    // With none of them mounted, the nearest row holds the end that Shift+click selects from.
    const between = first && last && compare(first, last) <= 0;
    const startRow = first ?? last;
    const endRow = between ? last : startRow;
    if (!startRow || !endRow) return;
    const anchor = backward ? to : from;
    const edge = (row: MountedRow, atEnd: boolean) => (atEnd ? row.row.textContent.length : 0);
    const start = pointOf(startRow, between ? from : anchor, edge(startRow, !first));
    const end = between ? pointOf(endRow, to, edge(endRow, true)) : start;
    stands = next;
    const [base, extent] = backward ? [end, start] : [start, end];
    doc.getSelection()?.setBaseAndExtent(...base, ...extent);
  };

  const changed = () => {
    read();
    if (displaced) selectMounted();
  };
  const drawn = () => {
    read();
    if (displaced || stands.length > 0) selectMounted();
  };

  const shownBy = ({
    instance,
    item,
  }: Pick<CodeViewRenderedDiffItem<LAnnotation, undefined>, "instance" | "item">): ShownDiff => ({
    // Not only `fileDiff`: a refreshed diff stays off screen until it is highlighted.
    diff: instance["getRenderedDiff"]() ?? item.fileDiff,
    unified: instance.options.diffStyle === "unified",
    expanded: instance["hunksRenderer"].getExpandedHunksMap(),
    expandUnchanged: instance.options.expandUnchanged,
    collapsedContextThreshold: instance.options.collapsedContextThreshold,
  });
  const textBetween = ({ from, to }: Ends) => {
    const items: ReadonlyArray<CodeViewRenderedItem<LAnnotation, undefined>> = viewer["items"];
    return items
      .slice(fileIndex(from), fileIndex(to) + 1)
      .flatMap((file) => {
        if (file.type !== "diff") return [];
        const { id, collapsed, fileDiff } = file.item;
        const rows = collapsed ? [] : shownRows(shownBy(file));
        const indexOf = (place: Place) => rows.findIndex((row) => sameLine(row, place));
        const start = id === from.file ? Math.max(0, indexOf(from)) : 0;
        const end = id === to.file ? indexOf(to) + 1 || rows.length : rows.length;
        const texts = rows.slice(start, end).map(({ text }) => text);
        if (id === to.file) texts.push(texts.pop()?.slice(0, to.offset) ?? "");
        if (id === from.file) return [texts[0]?.slice(from.offset) ?? "", ...texts.slice(1)];
        return [fileDiff.name, ...texts];
      })
      .join("\n");
  };

  const copy = (event: ClipboardEvent) => {
    if (!event.clipboardData) return;
    let text: string | undefined;
    if (ends && isRange(ends) && !(rowOf(ends.from) && rowOf(ends.to))) text = textBetween(ends);
    else {
      const file = viewer
        .getRenderedItems()
        .find(({ element }) => element.shadowRoot && selectsEveryMountedRow(element.shadowRoot));
      if (file?.type === "diff") text = shownDiffText(shownBy(file));
    }
    if (text === undefined) return;
    event.clipboardData.setData("text/plain", text);
    event.preventDefault();
  };

  const press = (event: PointerEvent) => {
    if (event.button !== 0) return;
    if (event.shiftKey) {
      // The browser selects from the last click or selection, whose row may be unmounted.
      selectMounted();
      pressed = "yes";
      return;
    }
    pressed = "new";
    // In a shadow tree the browser keeps Select All through a click, and then no drag selects.
    const everything = viewer
      .getRenderedItems()
      .some(({ element }) => element.shadowRoot && selectsEveryMountedRow(element.shadowRoot));
    if (everything) doc.getSelection()?.removeAllRanges();
  };
  const release = () => {
    if (pressed) read();
    pressed = undefined;
  };
  // Only Select All tells the document: what a press starts stays in the file's shadow tree.
  const selectAll = () => {
    ends = undefined;
  };

  doc.addEventListener("selectionchange", changed);
  doc.addEventListener("selectstart", selectAll);
  doc.addEventListener("pointerup", release, true);
  doc.addEventListener("pointercancel", release, true);
  scroller.addEventListener("copy", copy);
  scroller.addEventListener("pointerdown", press);
  return () => {
    doc.removeEventListener("selectionchange", changed);
    doc.removeEventListener("selectstart", selectAll);
    doc.removeEventListener("pointerup", release, true);
    doc.removeEventListener("pointercancel", release, true);
    scroller.removeEventListener("copy", copy);
    scroller.removeEventListener("pointerdown", press);
    ends = undefined;
    Object.defineProperty(viewer, "windowSpecs", {
      configurable: true,
      enumerable: true,
      writable: true,
      value: mounted,
    });
  };
}
