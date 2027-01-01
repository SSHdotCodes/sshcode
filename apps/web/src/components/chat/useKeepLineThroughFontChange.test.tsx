// @vitest-environment jsdom
import { Activity, act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  __resetClientSettingsPersistenceForTests,
  __setClientSettingsForTests,
} from "~/hooks/useSettings";
import { useKeepLineThroughFontChange } from "./useKeepLineThroughFontChange";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  __resetClientSettingsPersistenceForTests();
});

it("holds the same text through Settings and remeasurement, then yields to the reader", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, fontSizeInterface: 14 });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => {
    frames.set(++id, fn);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (frame: number) => frames.delete(frame));
  const advance = () => {
    const callbacks = [...frames.values()];
    frames.clear();
    for (const callback of callbacks) callback(0);
  };

  const scroll = document.createElement("div");
  const row = scroll.appendChild(document.createElement("p"));
  row.dataset.timelineRowId = "long-answer";
  row.textContent = "abcdefg ".repeat(1000);
  document.body.append(scroll);
  const listRef = { current: { getScrollableNode: () => scroll } };
  function Chat({ size }: { size: number }) {
    useKeepLineThroughFontChange({ listRef, following: false, fontSize: size });
    return null;
  }
  const render = (size: number, hidden = false) =>
    act(() =>
      root.render(
        <Activity mode={hidden ? "hidden" : "visible"}>
          <Chat size={size} />
        </Activity>,
      ),
    );
  Object.defineProperty(scroll, "clientHeight", { value: 600 });
  scroll.getBoundingClientRect = () => new DOMRect(0, 0, 600, 600);
  let columns = 40;
  let height = 20;
  let rowStart = 0;
  const y = (index: number) => rowStart + Math.floor(index / columns) * height - scroll.scrollTop;
  row.getBoundingClientRect = () => new DOMRect(0, y(0), 600, y(8000) - y(0));
  const createRange = document.createRange.bind(document);
  vi.spyOn(document, "createRange").mockImplementation(() => {
    const range = createRange();
    range.getBoundingClientRect = () =>
      new DOMRect(
        0,
        y(range.startOffset),
        600,
        y(range.endOffset - 1) + height - y(range.startOffset),
      );
    return range;
  });
  try {
    render(14);
    scroll.scrollTop = 1990;
    expect(y(4000)).toBe(10);
    // Another chat or page: nothing is measured.
    history.replaceState(null, "", "/#/mac/other-chat");
    const measured = vi.spyOn(scroll, "querySelectorAll");
    render(14, true);
    expect(measured).not.toHaveBeenCalled();
    render(14);
    advance();
    expect(y(4000)).toBe(10);
    history.replaceState(null, "", "/#/settings/appearance");
    render(14, true);
    expect(measured).toHaveBeenCalledOnce();
    columns = 20;
    height = 30;
    render(24);
    advance();
    expect(y(4000)).toBe(10);
    rowStart = 180;
    advance();
    expect(y(4000)).toBe(10);
    scroll.dispatchEvent(new WheelEvent("wheel"));
    scroll.scrollTop -= 300;
    advance();
    expect(y(4000)).toBe(310);
    expect(frames.size).toBe(0);
  } finally {
    history.replaceState(null, "", "/");
    act(() => root.unmount());
    host.remove();
    scroll.remove();
  }
});
