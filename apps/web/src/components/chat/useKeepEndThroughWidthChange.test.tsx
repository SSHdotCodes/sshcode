// @vitest-environment jsdom
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { Activity, act, createRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import {
  useKeepEndThroughWidthChange,
  useKeepEndWhenWorkEnds,
} from "./useKeepEndThroughWidthChange";

// The real list with two long answers, in a page whose sizes, animation frames and scroll events
// the test hands out in a browser's order: scroll events, then frames, then new sizes.
const ROWS = ["question", "work", "answer", "question 2", "work 2", "answer 2"];
const SCREEN = 600;
const WIDE = 1000;
const NARROW = 500;
let width = WIDE;
let frames = new Map<number, FrameRequestCallback>();
let nextFrame = 0;
let observers = new Map<ResizeObserverCallback, Set<Element>>();
let sizes = new WeakMap<Element, string>();
let scrolled = new Set<Element>();
let root: Root;
let host: HTMLElement;
const list = createRef<LegendListRef>();

const rowHeight = (row: Element) => {
  const height = row.textContent!.startsWith("answer") ? 4800 : 80;
  return width === WIDE ? height : height * 1.9;
};
const rowsIn = (element: Element) => [...element.querySelectorAll<HTMLElement>("[data-row]")];
const heightOf = (element: Element) =>
  element.classList.contains("h-full")
    ? SCREEN
    : rowsIn(element).reduce((sum, row) => sum + rowHeight(row), 0);
const scroller = () => host.querySelector<HTMLElement>(".h-full")!;
/** Rows stand on their own and can reach below the height the list last gave its content. */
const pageHeight = () => {
  const content = host.querySelector<HTMLElement>(".legend-list-content-container");
  if (!content) return 0;
  const inner = content.firstElementChild as HTMLElement;
  return Math.max(
    (parseFloat(inner.style.height) || 0) + (parseFloat(content.style.paddingBottom) || 0),
    ...rowsIn(content).map((row) => parseFloat(row.parentElement!.style.top) + rowHeight(row)),
  );
};
const gap = () => Math.round(pageHeight() - SCREEN - scroller().scrollTop);

/** Tells the observers of every element that got another size, as a browser does once a frame. */
async function deliverSizes() {
  await act(async () => {
    for (const [callback, elements] of observers) {
      const entries = [...elements].flatMap((element) => {
        const contentRect = element.getBoundingClientRect();
        const size = `${contentRect.width}/${contentRect.height}`;
        if (sizes.get(element) === size) return [];
        sizes.set(element, size);
        return [{ target: element, contentRect } as unknown as ResizeObserverEntry];
      });
      if (entries.length > 0) callback(entries, undefined as unknown as ResizeObserver);
    }
  });
}

async function runFrames(count: number) {
  for (let index = 0; index < count; index++) {
    const elements = [...scrolled];
    scrolled.clear();
    await act(async () => {
      for (const element of elements) element.dispatchEvent(new Event("scroll"));
    });
    const batch = [...frames.values()];
    frames.clear();
    await act(async () => {
      for (const frame of batch) frame(performance.now());
    });
    await deliverSizes();
  }
}

function Chat({
  following,
  keepsEnd,
  working = false,
}: {
  following: boolean;
  keepsEnd: boolean;
  working?: boolean;
}) {
  const [viewport, setViewport] = useState<HTMLElement | null>(null);
  useKeepEndThroughWidthChange({ viewport, listRef: list, following: keepsEnd });
  useKeepEndWhenWorkEnds({ listRef: list, following: keepsEnd, working });
  return (
    <div ref={setViewport}>
      <LegendList
        ref={list}
        className="h-full"
        data={ROWS}
        keyExtractor={(item) => item}
        renderItem={({ item }) => <div data-row>{item}</div>}
        estimatedItemSize={90}
        recycleItems={false}
        initialScrollAtEnd
        maintainScrollAtEnd={
          following
            ? { animated: false, on: { dataChange: true, itemLayout: true, layout: true } }
            : false
        }
        maintainScrollAtEndThreshold={1}
        maintainVisibleContentPosition={{ data: true, size: true }}
      />
    </div>
  );
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // The list handles a scroll at once or a frame later depending on how long ago it opened.
  vi.useFakeTimers({ toFake: ["Date"] });
  width = WIDE;
  frames = new Map();
  observers = new Map();
  sizes = new WeakMap();
  scrolled = new Set();
  vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => {
    frames.set(++nextFrame, frame);
    return nextFrame;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private readonly callback: ResizeObserverCallback) {
        observers.set(callback, new Set());
      }
      observe(element: Element) {
        observers.get(this.callback)?.add(element);
      }
      unobserve(element: Element) {
        observers.get(this.callback)?.delete(element);
      }
      disconnect() {
        observers.delete(this.callback);
      }
    },
  );
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return new DOMRect(0, 0, width, heightOf(this));
  });
  vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(() => SCREEN);
  vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(pageHeight);
  const scrollTo = (element: Element, top: number) => {
    const before = element.scrollTop;
    element.scrollTop = Math.max(0, Math.min(top, pageHeight() - SCREEN));
    if (element.scrollTop !== before) scrolled.add(element);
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
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function open(props: { following: boolean; keepsEnd: boolean }) {
  await act(async () => root.render(<Chat {...props} />));
  await deliverSizes();
  await runFrames(20);
  expect(gap()).toBe(0);
}

async function narrow() {
  width = NARROW;
  await deliverSizes();
  await runFrames(30);
}

it("keeps a chat at its end when its column gets narrower", async () => {
  await open({ following: true, keepsEnd: true });
  await narrow();
  expect(gap()).toBe(0);
  expect(frames.size).toBe(0);
});

it("is needed because the list alone stops following", async () => {
  await open({ following: true, keepsEnd: false });
  await narrow();
  expect(gap()).toBeGreaterThan(SCREEN);
});

it("leaves a chat alone that does not follow its end", async () => {
  await open({ following: false, keepsEnd: false });
  const scrollToEnd = vi.spyOn(list.current!, "scrollToEnd");
  await narrow();
  expect(scrollToEnd).not.toHaveBeenCalled();
});

it("pins the native scroller before the first paint at the new width", async () => {
  await open({ following: true, keepsEnd: true });
  width = NARROW;
  await deliverSizes();
  expect(gap()).toBe(0);
  await runFrames(30);
  expect(gap()).toBe(0);
});

it("remembers the width of a sleeping chat that reopens in split view", async () => {
  const render = (mode: "visible" | "hidden") =>
    act(async () =>
      root.render(
        <Activity mode={mode}>
          <Chat following keepsEnd />
        </Activity>,
      ),
    );
  await render("visible");
  await deliverSizes();
  await runFrames(20);
  expect(gap()).toBe(0);
  await render("hidden");
  width = NARROW;
  await render("visible");
  await deliverSizes();
  expect(gap()).toBe(0);
  await runFrames(30);
  expect(gap()).toBe(0);
});

it.each([
  { chat: "that follows its end", keepsEnd: true },
  { chat: "that was scrolled up", keepsEnd: false },
])("when a fast answer ends far below the view, a chat $chat", async ({ keepsEnd }) => {
  await act(async () => root.render(<Chat following={false} keepsEnd={keepsEnd} working />));
  await deliverSizes();
  await runFrames(20);
  // Where a smooth scroll is when the answer outran it.
  scroller().scrollTo({ top: scroller().scrollTop - 5 * SCREEN });
  await runFrames(5);
  expect(gap()).toBe(5 * SCREEN);
  await act(async () => root.render(<Chat following={keepsEnd} keepsEnd={keepsEnd} />));
  await runFrames(20);
  expect(gap()).toBe(keepsEnd ? 0 : 5 * SCREEN);
  expect(frames.size).toBe(0);
});
