import {
  Fragment,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { getVirtualizedScrollFadeClassName } from "../ui/scroll-area";

/** Up to this many rows are cheaper to draw than to window. */
const WINDOW_FROM = 40;
/** Rows drawn beyond each edge, so a quick scroll never shows a gap. */
const OVERSCAN_ROWS = 8;

/**
 * The rows to draw for a scroll position, and the space the others take above and below.
 * `heights` holds the few rows whose height differs from `rowHeight` (an opened workflow).
 */
export function rowWindow(input: {
  readonly keys: ReadonlyArray<string>;
  readonly rowHeight: number;
  readonly heights: ReadonlyMap<string, number>;
  readonly scrollTop: number;
  readonly viewport: number;
}) {
  const { keys, rowHeight, heights } = input;
  const from = input.scrollTop - OVERSCAN_ROWS * rowHeight;
  const to = input.scrollTop + input.viewport + OVERSCAN_ROWS * rowHeight;
  let first = -1;
  let last = keys.length;
  let before = 0;
  let after = 0;
  let offset = 0;
  for (const [index, key] of keys.entries()) {
    const height = heights.get(key) ?? rowHeight;
    const end = offset + height;
    if (first === -1 && end > from) {
      first = index;
      before = offset;
    }
    if (last === keys.length && offset >= to) last = index;
    if (index >= last) after += height;
    offset = end;
  }
  // Scrolled past a list that just got shorter: draw its end.
  if (first === -1) {
    first = Math.max(0, keys.length - OVERSCAN_ROWS);
    before = first * rowHeight;
  }
  return { first, last, before, after };
}

/**
 * A bounded, scrolling list that draws only the rows near its viewport. Rows are one height, so
 * the scroll bar and every position stay put while the list scrolls.
 */
export function WindowedRows<Row>(props: {
  readonly label: string;
  readonly scroller?: RefObject<HTMLUListElement | null>;
  readonly rows: ReadonlyArray<Row>;
  readonly rowKey: (row: Row) => string;
  readonly rowHeight: number;
  readonly className?: string;
  readonly children: (row: Row) => ReactNode;
}) {
  const { rows, rowKey, rowHeight } = props;
  const own = useRef<HTMLUListElement>(null);
  const scrollRef = props.scroller ?? own;
  const [scroll, setScroll] = useState({ top: 0, viewport: rowHeight * 10 });
  const [heights, setHeights] = useState<ReadonlyMap<string, number>>(() => new Map());
  const windowed = rows.length > WINDOW_FROM;
  const keys = useMemo(() => rows.map(rowKey), [rowKey, rows]);
  const shown = windowed
    ? rowWindow({ keys, rowHeight, heights, scrollTop: scroll.top, viewport: scroll.viewport })
    : { first: 0, last: rows.length, before: 0, after: 0 };

  // A row cut by the edge fades out, so the cut reads as "there is more".
  const [fade, setFade] = useState({ top: false, bottom: false });
  const updateFade = useCallback((element: HTMLElement) => {
    const top = element.scrollTop > 1;
    const bottom = element.scrollHeight - element.clientHeight - element.scrollTop > 1;
    setFade((current) =>
      current.top === top && current.bottom === bottom ? current : { top, bottom },
    );
  }, []);
  useLayoutEffect(() => {
    if (rows.length > 0 && scrollRef.current) updateFade(scrollRef.current);
  }, [rows.length, scrollRef, updateFade]);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!windowed || !element) return;
    // The position was not followed while every row was drawn.
    const top = element.scrollTop;
    setScroll((current) => (current.top === top ? current : { ...current, top }));
    return observeResize(element, () =>
      setScroll((current) =>
        current.viewport === element.clientHeight
          ? current
          : { ...current, viewport: element.clientHeight },
      ),
    );
  }, [scrollRef, windowed]);

  const { first, last } = shown;
  // A workflow row opens to its phases, so its height is its own; it carries `data-row-key`.
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (!windowed || !element) return;
    const own = [...element.querySelectorAll<HTMLElement>(":scope > [data-row-key]")];
    const stops = own.map((row) =>
      observeResize(row, () => {
        const key = row.dataset["rowKey"];
        const height = row.offsetHeight;
        if (key === undefined) return;
        setHeights((current) =>
          current.get(key) === height ? current : new Map(current).set(key, height),
        );
      }),
    );
    return () => {
      for (const stop of stops) stop();
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- The rows drawn change with the keys and the window.
  }, [scrollRef, windowed, keys, first, last]);

  return (
    <ul
      ref={scrollRef}
      aria-label={props.label}
      className={cn(
        "m-0 list-none overflow-y-auto overscroll-contain p-0",
        getVirtualizedScrollFadeClassName(fade),
        props.className,
      )}
      onScroll={(event) => {
        updateFade(event.currentTarget);
        if (!windowed) return;
        const top = event.currentTarget.scrollTop;
        // A new window every few rows is enough: the overscan covers the steps between.
        setScroll((current) =>
          Math.abs(current.top - top) < rowHeight * 3 && top > 0 ? current : { ...current, top },
        );
      }}
    >
      {shown.before > 0 ? <li aria-hidden style={{ height: shown.before }} /> : null}
      {rows.slice(first, last).map((row) => (
        <Fragment key={rowKey(row)}>{props.children(row)}</Fragment>
      ))}
      {shown.after > 0 ? <li aria-hidden style={{ height: shown.after }} /> : null}
    </ul>
  );
}
