// @vitest-environment jsdom

import { CodeView, parseDiffFromFile, parsePatchFiles } from "@pierre/diffs";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { keepDiffSelection, shownDiffText } from "./diffTextSelection";

describe("shownDiffText", () => {
  const patch = [
    "diff --git a/a.ts b/a.ts",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -1,3 +1,3 @@",
    " one",
    "-two",
    "+TWO",
    " three",
    "@@ -40,2 +40,3 @@",
    " forty",
    "+new",
    " last",
    "\\ No newline at end of file",
    "",
  ].join("\n");
  const [diff] = parsePatchFiles(patch).flatMap(({ files }) => files);
  const expanded = new Map();

  it("lists every line of a patch, and a split diff's old column first", () => {
    expect(shownDiffText({ diff: diff!, unified: true, expanded }).split("\n")).toEqual([
      "one",
      "two",
      "TWO",
      "three",
      "forty",
      "new",
      "last",
    ]);
    expect(shownDiffText({ diff: diff!, unified: false, expanded }).split("\n")).toEqual(
      ["one", "two", "three", "forty", "last"].concat([
        "one",
        "TWO",
        "three",
        "forty",
        "new",
        "last",
      ]),
    );
  });

  it("leaves out folded lines, except those the reader opened", () => {
    const lines = Array.from({ length: 40 }, (_, index) => `line ${index + 1}\n`);
    const file = (contents: string[]) => ({ name: "a.txt", contents: contents.join("") });
    const whole = parseDiffFromFile(file(lines), file(lines.with(19, "changed\n")));
    const between = (from: number, to: number) =>
      lines.slice(from - 1, to).map((line) => line.trimEnd());
    const hunk = [...between(16, 20), "changed", ...between(21, 24)];
    const shown = (options: Partial<Parameters<typeof shownDiffText>[0]>) =>
      shownDiffText({ diff: whole, unified: true, expanded, ...options }).split("\n");

    expect(shown({})).toEqual(hunk);
    const opened = new Map([
      [0, { fromStart: 2, fromEnd: 3 }],
      [1, { fromStart: 4, fromEnd: 0 }],
    ]);
    expect(shown({ expanded: opened })).toEqual([
      ...between(1, 2),
      ...between(13, 15),
      ...hunk,
      ...between(25, 28),
    ]);
    expect(shown({ expandUnchanged: true })).toEqual([
      ...between(1, 20),
      "changed",
      ...between(21, 40),
    ]);
  });
});

describe("keepDiffSelection", () => {
  const ROW = 20;
  const LINES = 3000;
  interface Point {
    readonly node: Node;
    readonly offset: number;
  }

  /**
   * A viewer of files with 3,000 rows of 20 px each. It mounts the rows in its span as the real one
   * does, and the browser's selection moves out of the ones it unmounts without an event, as in
   * Chrome. Rows are named by their number from the top.
   */
  const setup = (names: ReadonlyArray<string> = ["a.ts"]) => {
    const patch = names.map(
      (name) =>
        `diff --git a/${name} b/${name}\n--- a/${name}\n+++ b/${name}\n@@ -101,${LINES} +101,${LINES} @@\n` +
        Array.from({ length: LINES }, (_, index) => ` ${name} ${index + 1}\n`).join(""),
    );
    const files = parsePatchFiles(patch.join("")).flatMap((parsed) => parsed.files);
    const scroller = document.body.appendChild(document.createElement("div"));
    scroller.getBoundingClientRect = () => ({ top: 0 }) as DOMRect;
    const items = files.map((fileDiff) => {
      const element = document.createElement("diffs-container");
      element.shadowRoot!.innerHTML = "<header>Name</header><div data-code data-unified></div>";
      const instance = {
        options: { diffStyle: "unified" },
        hunksRenderer: { getExpandedHunksMap: () => new Map() },
        getRenderedDiff: () => fileDiff,
      };
      const id = fileDiff.name;
      return { id, type: "diff", item: { id, fileDiff }, element, instance };
    });
    const rows = files.flatMap(({ name }, file) =>
      Array.from({ length: LINES }, (_, index): HTMLElement => {
        const row = document.createElement("div");
        row.dataset.line = `${index + 101}`;
        row.dataset.lineType = "context";
        row.dataset.lineIndex = `${index},${index}`;
        row.append(`${name} ${index + 1}`);
        const top = (file * LINES + index) * ROW;
        row.getBoundingClientRect = () =>
          ({ top: top - viewer.scrollTop, bottom: top + ROW - viewer.scrollTop }) as DOMRect;
        return row;
      }),
    );
    const codeOf = (index: number) =>
      items[Math.floor(index / LINES)]!.element.shadowRoot!.querySelector("[data-code]")!;

    let base: Point | undefined;
    let extent: Point | undefined;
    const rowAt = ({ node }: Point) => rows.indexOf(node.parentElement!);
    const isCollapsed = () => base?.node === extent?.node && base?.offset === extent?.offset;
    const isBackward = () =>
      base && extent && rowAt(base) >= 0 && rowAt(extent) >= 0 && rowAt(extent) < rowAt(base);
    const selection = {
      get direction() {
        return isCollapsed() ? "none" : isBackward() ? "backward" : "forward";
      },
      getComposedRanges: () => {
        if (!base || !extent) return [];
        const [start, end] = isBackward() ? [extent, base] : [base, extent];
        return [
          {
            collapsed: isCollapsed(),
            startContainer: start.node,
            startOffset: start.offset,
            endContainer: end.node,
            endOffset: end.offset,
          },
        ];
      },
      setBaseAndExtent: (node: Node, offset: number, endNode: Node, endOffset: number) => {
        base = { node, offset };
        extent = { node: endNode, offset: endOffset };
      },
      removeAllRanges: () => {
        base = extent = undefined;
      },
    };
    vi.spyOn(document, "getSelection").mockReturnValue(selection as unknown as Selection);

    const mount = ({ top, bottom }: { readonly top: number; readonly bottom: number }) => {
      for (const [index, row] of rows.entries()) {
        const code = codeOf(index);
        if (index >= Math.floor(top / ROW) && index < Math.ceil(bottom / ROW)) {
          code.append(row);
          continue;
        }
        if (base?.node.parentElement === row) base = { node: code, offset: 0 };
        if (extent?.node.parentElement === row) extent = { node: code, offset: 0 };
        row.remove();
      }
      for (const { element } of items) {
        const root = element.shadowRoot!;
        if (root.querySelector("[data-line]")) {
          scroller.append(element);
          continue;
        }
        if (base && root.contains(base.node)) base = { node: scroller, offset: 0 };
        if (extent && root.contains(extent.node)) extent = { node: scroller, offset: 0 };
        element.remove();
      }
    };
    const viewer = {
      items,
      idToItem: new Map(items.map(({ id }, index) => [id, { index }])),
      scrollTop: 0,
      windowSpecs: { top: 0, bottom: 1000 },
      getContainerElement: () => scroller,
      getRenderedItems: () => items.filter(({ element }) => element.isConnected),
      getScrollTop: () => viewer.scrollTop,
      render: vi.fn(),
    };
    mount(viewer.windowSpecs);
    const stop = keepDiffSelection(viewer as unknown as CodeView<undefined, undefined>);
    stops.push(stop, () => scroller.remove());

    const changed = () => document.dispatchEvent(new Event("selectionchange"));
    const pointAt = (row: number, offset: number): Point => {
      expect(rows[row - 1]!.isConnected).toBe(true);
      return { node: rows[row - 1]!.firstChild!, offset };
    };
    const move = (to: Point) => {
      // Chrome forgets where a drag started once nothing is selected.
      if (!base || (isCollapsed() && dragging)) base = to;
      extent = to;
      dragging = true;
      changed();
    };
    let dragging = false;
    const press = (to: Point, shiftKey = false) => {
      scroller.dispatchEvent(new MouseEvent("pointerdown", { shiftKey }));
      dragging = false;
      if (!shiftKey) base = to;
      extent = to;
      changed();
    };
    return {
      viewer,
      stop,
      /** Selects from the row at one place in the content to the row at another. */
      select: (next: { readonly from: number; readonly to: number }) => {
        base = pointAt(next.from / ROW + 1, 0);
        extent = pointAt(next.to / ROW + 1, 0);
        changed();
      },
      press: (row: number, offset = 0) => press(pointAt(row, offset)),
      shiftClick: (row: number, offset = 0) => press(pointAt(row, offset), true),
      dragTo: (row: number, offset = 0) => move(pointAt(row, offset)),
      dragToHeader: (file: number) => {
        const header = items[file]!.element.shadowRoot!.querySelector("header")!;
        move({ node: header.firstChild!, offset: 2 });
      },
      /** A comment of the app's under a row. */
      comment: (row: number) => {
        const slot = document.createElement("slot");
        slot.name = "comment";
        rows[row - 1]!.after(slot);
        const text = document.createElement("p");
        text.slot = "comment";
        text.append("A comment");
        items[Math.floor((row - 1) / LINES)]!.element.append(text);
        return {
          dragTo: () => move({ node: text.firstChild!, offset: 3 }),
          // Chrome tells of a cursor in a text field as the field's place in its parent.
          focus: () => {
            selection.setBaseAndExtent(text, 0, text, 1);
            changed();
          },
        };
      },
      lift: () => document.dispatchEvent(new Event("pointerup")),
      selectAll: (file: number) => {
        document.dispatchEvent(new Event("selectstart"));
        const root = items[file]!.element.shadowRoot!;
        selection.setBaseAndExtent(root, 0, root, root.childNodes.length);
        changed();
      },
      /** What the viewer mounts once it is scrolled there. */
      scrollTo: (top: number) => {
        viewer.scrollTop = top;
        viewer.windowSpecs = { top: Math.max(0, top - 200), bottom: top + 800 };
        mount(viewer.windowSpecs);
        return viewer.windowSpecs;
      },
      /** Draws the mounted rows anew, as when their colors arrive. */
      redraw: () => {
        for (const [index, row] of rows.entries()) {
          if (!row.isConnected) continue;
          const next = row.cloneNode(true) as HTMLElement;
          next.getBoundingClientRect = row.getBoundingClientRect;
          if (base?.node.parentElement === row) base = { node: codeOf(index), offset: 0 };
          if (extent?.node.parentElement === row) extent = { node: codeOf(index), offset: 0 };
          row.replaceWith(next);
          rows[index] = next;
        }
        viewer.windowSpecs = { top: 0, bottom: 1000 };
      },
      /** The first and last row the browser shows as selected. */
      shown: () => {
        if (!base || !extent || isCollapsed() || rowAt(base) < 0) return undefined;
        return [rowAt(base) + 1, rowAt(extent) + 1].toSorted((left, right) => left - right);
      },
      copied: () => {
        const setData = vi.fn();
        scroller.dispatchEvent(
          Object.assign(new Event("copy", { cancelable: true }), { clipboardData: { setData } }),
        );
        return (setData.mock.calls[0]?.[1] as string | undefined)?.split("\n");
      },
    };
  };
  const rowsOf = (name: string, from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, index) => `${name} ${from + index}`);

  const stops: Array<() => void> = [];
  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("keeps the selected rows mounted while they are scrolled away", () => {
    const { viewer, select, scrollTo } = setup();
    select({ from: 60, to: 400 });
    expect(scrollTo(5000)).toEqual({ top: 60, bottom: 5800 });
    // Read while scrolled: the rows are where they were.
    select({ from: 60, to: 5100 });
    expect(scrollTo(9000)).toEqual({ top: 60, bottom: 9800 });
    expect(scrollTo(200)).toEqual({ top: 0, bottom: 5120 });
    expect(viewer.render).not.toHaveBeenCalled();
  });

  it("lets them go for a click, a selection that reaches too far, and once stopped", () => {
    const { viewer, stop, select, scrollTo } = setup();
    select({ from: 60, to: 400 });
    expect(scrollTo(40_000)).toEqual({ top: 39_800, bottom: 40_800 });
    select({ from: 40_060, to: 40_060 });
    expect(viewer.render).toHaveBeenCalledOnce();
    expect(scrollTo(5000)).toEqual({ top: 4800, bottom: 5800 });
    scrollTo(0);
    select({ from: 60, to: 400 });
    stop();
    expect(scrollTo(5000)).toEqual({ top: 4800, bottom: 5800 });
  });

  it("keeps the start of a drag that ends on a file's header", () => {
    const { press, dragTo, dragToHeader, scrollTo } = setup(["a.ts", "b.ts"]);
    scrollTo(LINES * ROW - 400);
    press(2990);
    dragTo(2995);
    dragToHeader(1);
    expect(scrollTo(LINES * ROW + 5000).top).toBe(2989 * ROW);
  });

  it.each([
    ["scrolling on as it goes", 5000],
    ["jumping past everything selected so far", 50_000],
  ])("copies a drag that reaches too far, %s", async (_, step) => {
    const { press, dragTo, lift, scrollTo, shown, copied } = setup();
    press(10, 2);
    dragTo(20);
    for (let top = step; top <= 50_000; top += step) {
      scrollTo(top);
      await Promise.resolve();
      dragTo(top / ROW + 10, 4);
      await Promise.resolve();
    }
    lift();
    const text = ["ts 10", ...rowsOf("a.ts", 11, 2509), "a.ts"];
    expect(copied()).toEqual(text);
    expect(shown()).toEqual([2491, 2510]);
    // Out of view on both sides, in the middle, and back where it started.
    for (const [top, rows] of [
      [55_000, undefined],
      [40_000, [1991, 2040]],
      [25_000, [10, 2510]],
      [0, [10, 40]],
    ] as const) {
      scrollTo(top);
      await Promise.resolve();
      expect({ top, rows: shown() }).toEqual({ top, rows });
      // With all of it mounted, the browser copies it.
      expect(copied()).toEqual(top === 25_000 ? undefined : text);
    }
    press(12);
    lift();
    scrollTo(25_000);
    await Promise.resolve();
    expect([shown(), copied()]).toEqual([undefined, undefined]);
  });

  it("selects rows again that are drawn anew, also while they are dragged over", async () => {
    const { press, dragTo, lift, redraw, shown } = setup();
    press(10);
    dragTo(20);
    redraw();
    await Promise.resolve();
    expect(shown()).toEqual([10, 20]);
    dragTo(25);
    lift();
    redraw();
    await Promise.resolve();
    expect(shown()).toEqual([10, 25]);
  });

  it("copies from a click to a Shift+click far below or above it", async () => {
    const { press, shiftClick, lift, scrollTo, copied } = setup();
    scrollTo(30_000);
    press(1510);
    lift();
    scrollTo(0);
    await Promise.resolve();
    shiftClick(5);
    lift();
    expect(copied()).toEqual([...rowsOf("a.ts", 5, 1509), ""]);
    scrollTo(58_000);
    await Promise.resolve();
    shiftClick(2910);
    lift();
    expect(copied()).toEqual([...rowsOf("a.ts", 1510, 2909), ""]);
  });

  it("keeps the start of a long drag over a comment, and leaves a comment's field alone", async () => {
    const { press, dragTo, lift, scrollTo, shown, comment, copied } = setup();
    press(10);
    scrollTo(50_000);
    await Promise.resolve();
    dragTo(2510);
    await Promise.resolve();
    const { dragTo: dragToComment, focus } = comment(2520);
    dragToComment();
    expect(copied()?.slice(-1)).toEqual(["a.ts 2520"]);
    dragTo(2530, 4);
    lift();
    expect(copied()).toEqual([...rowsOf("a.ts", 10, 2529), "a.ts"]);
    focus();
    scrollTo(50_100);
    await Promise.resolve();
    expect([shown(), copied()]).toEqual([undefined, undefined]);
  });

  it("copies the files between, and Select All only its own", async () => {
    const { press, dragTo, lift, scrollTo, selectAll, copied } = setup(["a.ts", "b.ts", "c.ts"]);
    scrollTo(2000 * ROW);
    press(2001);
    scrollTo(2 * LINES * ROW);
    await Promise.resolve();
    dragTo(2 * LINES + 4);
    await Promise.resolve();
    lift();
    expect(copied()).toEqual([
      ...rowsOf("a.ts", 2001, LINES),
      "b.ts",
      ...rowsOf("b.ts", 1, LINES),
      "c.ts",
      ...rowsOf("c.ts", 1, 3),
      "",
    ]);
    selectAll(2);
    expect(copied()).toEqual(rowsOf("c.ts", 1, LINES));
  });

  it("widens the span the real viewer works with", () => {
    const element = () => ({
      style: {},
      dataset: {},
      append() {},
      appendChild() {},
      setAttribute() {},
    });
    vi.stubGlobal("document", { createElement: element });
    expect(Object.hasOwn(new CodeView(), "windowSpecs")).toBe(true);
  });
});
