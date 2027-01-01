// @vitest-environment jsdom
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { Activity, act, createRef, useLayoutEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

// The real list, in a page whose animation frames, sizes and scroll events the test hands out.
const ROWS = 20;
const ROW_HEIGHT = 200;
let viewport = 600;
// A chat that is off screen neither scrolls nor hears of it.
let onScreen = true;
let frames = new Map<number, FrameRequestCallback>();
let nextFrame = 0;
let observers: Array<{ element: Element; notify: () => void }> = [];
let root: Root;
let host: HTMLElement;
const list = createRef<LegendListRef>();

const heightOf = (element: Element) =>
  element.classList.contains("h-full")
    ? viewport
    : element.querySelectorAll("[data-row]").length * ROW_HEIGHT;

/** Runs every waiting frame `count` times over and says how many callbacks that were. */
async function runFrames(count: number) {
  let ran = 0;
  for (let index = 0; index < count; index++) {
    const batch = [...frames.values()];
    frames.clear();
    ran += batch.length;
    await act(async () => {
      for (const frame of batch) frame(performance.now());
    });
  }
  return ran;
}

async function show(mode: "visible" | "hidden", initialScrollAtEnd = true) {
  await act(async () =>
    root.render(
      <Activity mode={mode}>
        <LegendList
          ref={list}
          className="h-full"
          data={Array.from({ length: ROWS }, (_, index) => `row ${index}`)}
          keyExtractor={(item) => item}
          renderItem={({ item }) => <div data-row>{item}</div>}
          estimatedItemSize={90}
          recycleItems={false}
          initialScrollAtEnd={initialScrollAtEnd}
        />
      </Activity>,
    ),
  );
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  viewport = 600;
  frames = new Map();
  observers = [];
  vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => {
    frames.set(++nextFrame, frame);
    return nextFrame;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(element: Element) {
        observers.push({
          element,
          notify: () =>
            this.callback(
              [
                {
                  target: element,
                  contentRect: element.getBoundingClientRect(),
                } as unknown as ResizeObserverEntry,
              ],
              this as unknown as ResizeObserver,
            ),
        });
      }
      unobserve(element: Element) {
        observers = observers.filter((observer) => observer.element !== element);
      }
      disconnect() {}
    },
  );
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return new DOMRect(0, 0, 400, heightOf(this));
  });
  vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(() => viewport);
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(() => ROWS * ROW_HEIGHT);
  onScreen = true;
  const scrollTo = (element: Element, top: number) => {
    if (!onScreen) return;
    element.scrollTop = top;
    element.dispatchEvent(new Event("scroll"));
  };
  Object.assign(Element.prototype, {
    scrollTo(this: Element, options: ScrollToOptions) {
      scrollTo(this, options.top ?? 0);
    },
    scrollBy(this: Element, options: ScrollToOptions) {
      scrollTo(this, this.scrollTop + (options.top ?? 0));
    },
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Opens a chat at its end and makes it lower, so that the list waits to reach the new end. */
async function openAndResize() {
  await show("visible");
  await runFrames(20);
  expect(frames.size).toBe(0);
  const scroller = host.querySelector(".h-full")!;
  expect(scroller.scrollTop).toBeGreaterThan(0);
  onScreen = false;
  viewport = 500;
  await act(async () => {
    for (const observer of observers) observer.notify();
  });
  await runFrames(5);
  expect(frames.size).toBe(1);
  return scroller;
}

it("asks for no more frames once its chat is closed", async () => {
  await openAndResize();
  await act(async () => root.render(null));
  expect(await runFrames(60)).toBe(0);
});

it("rests while its chat is hidden and carries on when it is shown again", async () => {
  const scroller = await openAndResize();
  await show("hidden");
  expect(await runFrames(60)).toBe(0);
  const before = scroller.scrollTop;
  await show("visible");
  onScreen = true;
  await act(async () => scroller.dispatchEvent(new Event("scroll")));
  await runFrames(10);
  expect(scroller.scrollTop).toBe(before + 100);
  expect(frames.size).toBe(0);
});

it("draws the rows at its place when it was hidden right after a jump", async () => {
  await show("visible", false);
  await runFrames(20);
  const scroller = host.querySelector(".h-full")!;
  expect(host.textContent).not.toContain("row 19");
  // The first scroll is handled at once, the next with a frame that never comes: the chat is left.
  await act(async () => {
    for (const top of [100, 3_400]) {
      scroller.scrollTop = top;
      scroller.dispatchEvent(new Event("scroll"));
    }
  });
  await show("hidden", false);
  await show("visible", false);
  await runFrames(20);
  expect(scroller.scrollTop).toBe(3_400);
  expect(host.textContent).toContain("row 19");
});

it.each(["before", "after"])(
  "keeps the reader's place when an answer grows just %s a wheel",
  async (timing) => {
    const rows = Array.from({ length: ROWS }, (_, index) => `row ${index}`);
    const render = (following: boolean) =>
      act(async () =>
        root.render(
          <LegendList
            ref={list}
            className="h-full"
            data={rows}
            keyExtractor={(item) => item}
            renderItem={({ item }) => <div data-row>{item}</div>}
            estimatedItemSize={ROW_HEIGHT}
            recycleItems={false}
            maintainScrollAtEnd={following && { animated: true, on: { itemLayout: true } }}
            maintainScrollAtEndThreshold={1_000}
          />,
        ),
      );
    await render(false);
    await runFrames(20);
    const scroller = host.querySelector(".h-full")!;
    const end = ROWS * ROW_HEIGHT - viewport;
    await act(async () => scroller.scrollTo({ top: end }));
    await runFrames(10);
    await render(true);
    const grow = async (extra: number) => {
      vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(ROWS * ROW_HEIGHT + extra);
      await act(async () =>
        list.current!.setItemSize("row 19", { width: 400, height: ROW_HEIGHT + extra }),
      );
    };
    if (timing === "before") await grow(400);
    // ChatView supersedes pending scrolls on an upward wheel, before the next paint.
    await act(async () => {
      void list.current!.scrollToItem({ item: "missing", animated: false });
      scroller.scrollBy({ top: -650 });
    });
    // Another measurement can also arrive while React is turning off follow.
    if (timing === "after") await grow(400);
    else await runFrames(1);
    await render(false);
    await runFrames(10);
    expect(scroller.scrollTop).toBe(end - 650);
    await render(true);
    await grow(800);
    await runFrames(10);
    expect(scroller.scrollTop).toBe(end + 800);
  },
);

it("keeps text selected in an answer when the finished work row appears above it", async () => {
  function Chat({ done }: { done: boolean }) {
    const [fold, setFold] = useState(false);
    useLayoutEffect(() => {
      // oxlint-disable-next-line react/set-state-in-effect -- Reproduce the fold arriving before the list finishes removing the thinking row.
      if (done) setFold(true);
    }, [done]);
    const rows = [
      "prompt",
      ...(fold ? ["finished"] : []),
      "working",
      "answer",
      ...(done ? [] : ["thinking"]),
    ];
    return (
      <LegendList
        ref={list}
        className="h-full"
        data={rows}
        keyExtractor={(item) => item}
        extraData={rows.length}
        recycleItems={false}
        alwaysRender={{ keys: ["answer"] }}
        renderItem={({ item }) => (
          <div data-row={item}>{item === "answer" ? <p>Selected words</p> : item}</div>
        )}
        estimatedItemSize={ROW_HEIGHT}
        maintainVisibleContentPosition
      />
    );
  }
  const showRows = async (done: boolean) => {
    await act(async () => root.render(<Chat done={done} />));
    await runFrames(10);
  };
  await showRows(false);
  const selection = document.getSelection()!;
  selection.selectAllChildren(host.querySelector("[data-row=answer] p")!);
  expect(selection.toString()).toBe("Selected words");
  await showRows(true);
  expect(host.textContent).toContain("finished");
  expect(selection.toString()).toBe("Selected words");
});

it("moves every row below one that grows while the chat is being scrolled", async () => {
  const rows = Array.from({ length: 60 }, (_, index) => `row ${index}`);
  const heights = new Map<string, number>();
  vi.mocked(Element.prototype.getBoundingClientRect).mockImplementation(function (this: Element) {
    const inside = this.querySelector("[data-row]")?.textContent ?? "";
    return new DOMRect(
      0,
      0,
      400,
      this.classList.contains("h-full") ? viewport : (heights.get(inside) ?? ROW_HEIGHT),
    );
  });
  await act(async () =>
    root.render(
      <LegendList
        ref={list}
        className="h-full"
        data={rows}
        keyExtractor={(item) => item}
        renderItem={({ item }) => <div data-row>{item}</div>}
        estimatedItemSize={ROW_HEIGHT}
        recycleItems={false}
      />,
    ),
  );
  await runFrames(20);
  const scroller = host.querySelector(".h-full")!;
  // On the move, so the list may leave rows far below for later.
  for (const top of [40, 80, 120]) {
    await act(async () => {
      scroller.scrollTop = top;
      scroller.dispatchEvent(new Event("scroll"));
      await new Promise((resolve) => setTimeout(resolve, 5));
    });
    await runFrames(1);
  }
  heights.set("row 1", 3_000);
  await act(async () => {
    for (const observer of observers) observer.notify();
  });
  // A row far below has only an estimated height, which its neighbours share.
  const { positionAtIndex, sizeAtIndex } = list.current!.getState();
  const overlapping = rows.filter(
    (_, index) =>
      index > 0 &&
      positionAtIndex(index)! < positionAtIndex(index - 1)! + (sizeAtIndex(index - 1) ?? 1),
  );
  expect(overlapping).toEqual([]);
  expect(positionAtIndex(2)).toBe(ROW_HEIGHT + 3_000);
});
