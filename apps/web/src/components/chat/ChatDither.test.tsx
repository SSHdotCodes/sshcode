// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { ChatDither, type ChatDitherActivity } from "./ChatDither";

/** The wave's clock, in seconds, for each frame it drew. */
const waveClock = vi.hoisted(() => [] as number[]);
vi.mock("@t3tools/client-runtime/new-chat-smoke", async (original) => {
  const actual = await original<typeof import("@t3tools/client-runtime/new-chat-smoke")>();
  return {
    ...actual,
    emberMosaicAt: (...args: Parameters<typeof actual.emberMosaicAt>) => {
      waveClock.push(args[1]);
      return actual.emberMosaicAt(...args);
    },
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("ChatDither", () => {
  const originalCanvas2d = globalThis.CanvasRenderingContext2D;
  const originalGetContext = HTMLCanvasElement.prototype.getContext;
  const originalDpr = window.devicePixelRatio;
  let hidden = false;
  let focused = true;

  beforeEach(() => {
    hidden = false;
    focused = true;
    vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => hidden,
    });
    Object.defineProperty(window, "devicePixelRatio", {
      configurable: true,
      value: 2,
    });
    // Minimal 2D canvas stub for jsdom so ChatDither exercises its paint/place/pulse paths.
    (globalThis as unknown as { CanvasRenderingContext2D: unknown }).CanvasRenderingContext2D =
      function CanvasRenderingContext2D() {};
    HTMLCanvasElement.prototype.getContext = vi.fn(function (this: HTMLCanvasElement) {
      return {
        clearRect: vi.fn(),
        fillRect: vi.fn(),
        getImageData: vi.fn(() => ({ data: new Uint8ClampedArray([16, 20, 24, 255]) })),
        createImageData: vi.fn((width: number, height: number) => ({
          width,
          height,
          data: new Uint8ClampedArray(width * height * 4),
        })),
        putImageData: vi.fn(),
        fillStyle: "",
      } as unknown as CanvasRenderingContext2D;
    }) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    (globalThis as unknown as { CanvasRenderingContext2D: unknown }).CanvasRenderingContext2D =
      originalCanvas2d;
    HTMLCanvasElement.prototype.getContext = originalGetContext;
    Object.defineProperty(window, "devicePixelRatio", {
      configurable: true,
      value: originalDpr,
    });
    document.body.innerHTML = "";
  });

  it("uses a CSS grid overlay instead of a full-viewport gap canvas and releases the tile canvas on unmount", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 2112,
      height: 1332,
      top: 0,
      left: 0,
      right: 2112,
      bottom: 1332,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const root = createRoot(host);
    act(() => {
      root.render(
        <ChatDither
          mode="embers"
          tint="rgb(100 150 200)"
          coreDark="rgb(220 230 240)"
          coreLight="rgb(80 90 100)"
          activity="idle"
        />,
      );
    });

    const canvases = host.querySelectorAll("canvas");
    expect(canvases).toHaveLength(1);
    const tileCanvas = canvases[0]!;
    // 1 pixel per 4px tile (528x333), never the 4224x2664 full-viewport device backing store.
    expect(tileCanvas.width).toBe(528);
    expect(tileCanvas.height).toBe(333);

    const gapOverlay = tileCanvas.nextElementSibling as HTMLDivElement | null;
    expect(gapOverlay?.tagName).toBe("DIV");
    expect(gapOverlay?.style.width).toBe("2112px");
    expect(gapOverlay?.style.height).toBe("1332px");
    expect(gapOverlay?.style.backgroundSize).toBe("4px 4px");
    expect(gapOverlay?.style.backgroundImage).toContain("var(--background)");

    act(() => {
      root.unmount();
    });
    expect(tileCanvas.width).toBe(0);
    expect(tileCanvas.height).toBe(0);

    rectSpy.mockRestore();
  });

  it("pauses the working ember pulse while the document is hidden and resumes when visible", () => {
    vi.useFakeTimers();
    const rafCallbacks: Array<FrameRequestCallback> = [];
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb: FrameRequestCallback) => {
        rafCallbacks.push(cb);
        return rafCallbacks.length;
      });
    const cafSpy = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 400,
      height: 200,
      top: 0,
      left: 0,
      right: 400,
      bottom: 200,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    act(() => {
      root.render(
        <ChatDither
          mode="embers"
          tint="rgb(100 150 200)"
          coreDark="rgb(220 230 240)"
          coreLight="rgb(80 90 100)"
          activity="working"
        />,
      );
    });

    expect(rafCallbacks.length).toBeGreaterThan(0);

    // Hide the document: pulse timer and animation frame must stop scheduling.
    hidden = true;
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const countWhileHidden = rafCallbacks.length;
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(rafCallbacks.length).toBe(countWhileHidden);

    // Become visible again: pulse resumes.
    hidden = false;
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(rafCallbacks.length).toBeGreaterThan(countWhileHidden);

    act(() => {
      root.unmount();
    });
    rafSpy.mockRestore();
    cafSpy.mockRestore();
    rectSpy.mockRestore();
  });

  /** Mounts a working chat on a clock the test moves by hand. */
  function workingChat() {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "performance", "requestAnimationFrame"],
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 400,
      height: 200,
      top: 0,
      left: 0,
      right: 400,
      bottom: 200,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const show = (activity: ChatDitherActivity) =>
      act(() => {
        root.render(
          <ChatDither
            mode="embers"
            tint="rgb(100 150 200)"
            coreDark="rgb(220 230 240)"
            coreLight="rgb(80 90 100)"
            activity={activity}
          />,
        );
      });
    show("working");
    /** Frames the wave drew while the clock moved on. */
    const drawn = (ms: number) => {
      const before = waveClock.length;
      act(() => {
        vi.advanceTimersByTime(ms);
      });
      return waveClock.length - before;
    };
    const setFocus = (next: boolean) => {
      focused = next;
      act(() => {
        window.dispatchEvent(new Event(next ? "focus" : "blur"));
      });
    };
    return { show, drawn, setFocus, unmount: () => act(() => root.unmount()) };
  }

  it("holds the wave while another app is in front and goes on from the same picture", () => {
    const chat = workingChat();
    expect(chat.drawn(2_000)).toBeGreaterThan(10);

    chat.setFocus(false);
    chat.drawn(200);
    const stoppedAt = waveClock.at(-1)!;
    expect(chat.drawn(60_000)).toBe(0);

    chat.setFocus(true);
    const before = waveClock.length;
    expect(chat.drawn(1_000)).toBeGreaterThan(5);
    expect(waveClock[before]! - stoppedAt).toBeLessThan(0.3);
    chat.unmount();
  });

  it("still flares for an unwatched chat that needs you, then rests", () => {
    const chat = workingChat();
    chat.drawn(2_000);
    chat.setFocus(false);
    expect(chat.drawn(5_000)).toBeLessThan(3);

    chat.show("needsYou");
    expect(chat.drawn(2_000)).toBeGreaterThan(8);
    expect(chat.drawn(5_000)).toBe(0);
    chat.unmount();
  });

  it("lets the wave die down in an unwatched chat that finishes", () => {
    const chat = workingChat();
    chat.drawn(2_000);
    chat.setFocus(false);
    chat.drawn(5_000);

    chat.show("idle");
    expect(chat.drawn(2_000)).toBeGreaterThan(3);
    expect(chat.drawn(5_000)).toBe(0);
    chat.unmount();
  });
});
