// @vitest-environment jsdom
import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { act, createRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { useKeepEndThroughWidthChange } from "./useKeepEndThroughWidthChange";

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

function Chat({ following, keepsEnd }: { following: boolean; keepsEnd: boolean }) {
  const [viewport, setViewport] = useState<HTMLElement | null>(null);
  useKeepEndThroughWidthChange({ viewport, listRef: list, following: keepsEnd });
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
