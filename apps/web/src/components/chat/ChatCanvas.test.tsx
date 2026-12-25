// @vitest-environment jsdom

import { act, useLayoutEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { ChatCanvas } from "./ChatCanvas";
import { useChatCanvas } from "./ChatCanvasContext";
import { DesktopMascot } from "./DesktopMascot";

const resize = vi.hoisted(() => ({ callbacks: new Set<() => void>() }));
vi.mock("../../lib/observeResize", () => ({
  observeResize: (_elements: unknown, callback: () => void) => {
    resize.callbacks.add(callback);
    return () => resize.callbacks.delete(callback);
  },
}));

let root: Root;
let container: HTMLDivElement;
let fontSize = 16;
let canvas: ReturnType<typeof useChatCanvas>;

function Preview({ x }: { x: number }) {
  const current = useChatCanvas();
  useLayoutEffect(() => {
    canvas = current;
  }, [current]);
  const reportPreview = current?.reportPreview;
  useLayoutEffect(() => {
    reportPreview?.({
      key: "browser:one",
      width: 240,
      source: { width: 240, height: 365 },
      position: { x, y: 12 },
      lastInteraction: "drag",
    });
  }, [reportPreview, x]);
  return null;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fontSize = 16;
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1800);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(1000);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    // A nonzero canvas origin catches viewport coordinates used as canvas coordinates.
    if (this.hasAttribute("data-thread-find-bar")) {
      const gap = 0.75 * fontSize;
      return new DOMRect(
        200 + 1800 - gap - 17.5 * fontSize,
        100 + gap,
        17.5 * fontSize,
        2.25 * fontSize,
      );
    }
    return new DOMRect(200, 100, 1800, 1000);
  });
  vi.spyOn(window, "getComputedStyle").mockReturnValue({
    paddingLeft: "48px",
    width: "736px",
    minWidth: "640px",
  } as CSSStyleDeclaration);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
  resize.callbacks.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function renderFind(open: boolean, previewX = 1548) {
  await act(() =>
    root.render(
      <ChatCanvas composerOverlayElement={null} detailsCardTopInset={open ? 48 : 0}>
        {open ? <div data-thread-find-bar /> : null}
        <Preview x={previewX} />
      </ChatCanvas>,
    ),
  );
}

it.each([16, 24])(
  "keeps a preview below Find and releases its space on close at a %spx root font",
  async (size) => {
    fontSize = size;
    await renderFind(false);
    expect(canvas?.layout.frame?.y).toBe(12);

    await renderFind(true);
    expect(canvas?.detailsCardTopInset).toBe(3 * size);
    expect(canvas?.layout.frame?.y).toBe(3 * size + 12);

    await renderFind(false);
    expect(canvas?.detailsCardTopInset).toBe(0);
    expect(canvas?.layout.frame?.y).toBe(12);

    await renderFind(true);
    expect(canvas?.layout.frame?.y).toBe(3 * size + 12);
  },
);

it("remeasures the open bar when its font size changes without resizing the canvas", async () => {
  await renderFind(true, 1200);
  expect(canvas?.layout.frame?.y).toBe(12);

  fontSize = 24;
  await act(() => {
    for (const callback of resize.callbacks) callback();
  });
  expect(canvas?.detailsCardTopInset).toBe(72);
  expect(canvas?.layout.frame?.y).toBe(84);
});

it("opens the next chat in the space the last one measured", async () => {
  await renderFind(false);
  await act(() => root.render(null));

  const widths: number[] = [];
  const insets: string[] = [];
  function Probe() {
    const current = useChatCanvas();
    const reportDetailsCard = current?.reportDetailsCard;
    widths.push(current?.container.width ?? -1);
    useLayoutEffect(() => {
      insets.push(
        document
          .querySelector<HTMLElement>("[data-chat-canvas]")!
          .style.getPropertyValue("--chat-lane-inset-end"),
      );
    });
    useLayoutEffect(() => {
      reportDetailsCard?.({ left: 1100, right: 1788, bottom: 700 });
    }, [reportDetailsCard]);
    return null;
  }
  await act(() =>
    root.render(
      <ChatCanvas key="with-card" composerOverlayElement={null}>
        <Probe />
      </ChatCanvas>,
    ),
  );
  expect(new Set(widths)).toEqual(new Set([1800]));
  const withCard = insets.at(-1);
  expect(withCard).not.toBe(insets[0]);

  // The next chat's card is still unmeasured, so its first layout keeps the same room.
  insets.length = 0;
  function MeasuringCard() {
    const reportDetailsCard = useChatCanvas()?.reportDetailsCard;
    useLayoutEffect(() => {
      insets.push(
        document
          .querySelector<HTMLElement>("[data-chat-canvas]")!
          .style.getPropertyValue("--chat-lane-inset-end"),
      );
    });
    useLayoutEffect(
      () => reportDetailsCard?.({ left: 1100, right: 1788, bottom: null }),
      [reportDetailsCard],
    );
    return null;
  }
  await act(() =>
    root.render(
      <ChatCanvas key="measuring" composerOverlayElement={null}>
        <MeasuringCard />
      </ChatCanvas>,
    ),
  );
  expect(new Set(insets)).toEqual(new Set([withCard]));

  // A chat without a details card takes the whole space.
  await act(() =>
    root.render(
      <ChatCanvas key="without-card" composerOverlayElement={null}>
        {null}
      </ChatCanvas>,
    ),
  );
  expect(
    document
      .querySelector<HTMLElement>("[data-chat-canvas]")!
      .style.getPropertyValue("--chat-lane-inset-end"),
  ).toBe("0px");
});

it("takes the mascot away while the details card covers its corner", async () => {
  function Card({ bottom }: { bottom: number | null }) {
    const reportDetailsCard = useChatCanvas()?.reportDetailsCard;
    useLayoutEffect(() => {
      reportDetailsCard?.(bottom === null ? null : { left: 1508, right: 1788, bottom });
    }, [reportDetailsCard, bottom]);
    return null;
  }
  const mascotShown = async (bottom: number | null) => {
    await act(() =>
      root.render(
        <ChatCanvas composerOverlayElement={null}>
          <DesktopMascot state="idle" />
          <Card bottom={bottom} />
        </ChatCanvas>,
      ),
    );
    return container.querySelector(".desktop-harness-mascot") !== null;
  };

  expect(await mascotShown(400)).toBe(true);
  // The canvas is 1000 high, so this card ends beside the mascot instead of above it.
  expect(await mascotShown(956)).toBe(false);
  expect(await mascotShown(null)).toBe(true);
});

it("makes room for a card before its height is known, also after a chat without one", async () => {
  const lane = () =>
    document
      .querySelector<HTMLElement>("[data-chat-canvas]")!
      .style.getPropertyValue("--chat-lane-inset-end");
  function Card({ bottom }: { bottom: number | null }) {
    const reportDetailsCard = useChatCanvas()?.reportDetailsCard;
    useLayoutEffect(() => {
      reportDetailsCard?.({ left: 1100, right: 1788, bottom });
    }, [reportDetailsCard, bottom]);
    return null;
  }
  const show = (key: string, card: ReactNode) =>
    act(() =>
      root.render(
        <ChatCanvas key={key} composerOverlayElement={null}>
          {card}
        </ChatCanvas>,
      ),
    );
  // Such as a chat with its right panel open.
  await show("no-card", null);
  expect(lane()).toBe("0px");

  await show("card", <Card bottom={null} />);
  const measuring = lane();
  await show("card", <Card bottom={700} />);
  expect(lane()).not.toBe("0px");
  expect(measuring).toBe(lane());
});
