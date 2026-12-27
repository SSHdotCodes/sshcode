// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { UsageDitherBars } from "./UsageDither";
import { UsageProviderChart } from "./UsageProviderChart";

interface CanvasHarness {
  readonly drawImage: ReturnType<typeof vi.fn>;
  readonly clearRect: ReturnType<typeof vi.fn>;
  readonly restore: () => void;
}

function stubCanvas(): CanvasHarness {
  const drawImage = vi.fn();
  const clearRect = vi.fn();
  const fillRect = vi.fn();
  const putImageData = vi.fn();
  const createImageData = (width: number, height: number) => ({
    width,
    height,
    data: new Uint8ClampedArray(width * height * 4),
  });
  const context = {
    setTransform: vi.fn(),
    clearRect,
    fillRect,
    drawImage,
    putImageData,
    createImageData,
    createPattern: vi.fn(() => ({})),
    getImageData: vi.fn(() => ({ data: new Uint8ClampedArray([10, 20, 30, 255]) })),
    save: vi.fn(),
    restore: vi.fn(),
    clip: vi.fn(),
    fillStyle: "",
    imageSmoothingEnabled: false,
    globalCompositeOperation: "source-over",
  };
  vi.stubGlobal("CanvasRenderingContext2D", function CanvasRenderingContext2D() {});
  const spy = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as never);
  return {
    drawImage,
    clearRect,
    restore: () => spy.mockRestore(),
  };
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("UsageDitherBars", () => {
  it("keeps drawing after a zero-size resize happens mid-reveal", async () => {
    const canvas = stubCanvas();
    let clientWidth = 400;
    let clientHeight = 200;
    const widthDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
    const heightDesc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    Object.defineProperty(HTMLElement.prototype, "clientWidth", {
      configurable: true,
      get: () => clientWidth,
    });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get: () => clientHeight,
    });

    const resizeObservers: Array<{
      readonly callback: ResizeObserverCallback;
      readonly elements: Set<Element>;
    }> = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        private readonly entry: {
          readonly callback: ResizeObserverCallback;
          readonly elements: Set<Element>;
        };
        constructor(callback: ResizeObserverCallback) {
          this.entry = { callback, elements: new Set() };
          resizeObservers.push(this.entry);
        }
        observe(element: Element) {
          this.entry.elements.add(element);
        }
        unobserve(element: Element) {
          this.entry.elements.delete(element);
        }
        disconnect() {
          this.entry.elements.clear();
        }
      },
    );

    const rafQueue: FrameRequestCallback[] = [];
    let nextRafId = 1;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return nextRafId++;
    });
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    let now = 1_000;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => now);

    try {
      await act(async () => {
        root.render(
          <UsageDitherBars
            series={[{ shares: [0.5, 0.8, 0.3], color: "#ff0000" }]}
            revealKey="7d"
          />,
        );
      });
      // Initial reveal scheduled an animation frame.
      expect(rafQueue.length).toBeGreaterThan(0);

      // Collapse the panel to 0x0 during the reveal animation, then fire the pending rAF.
      clientWidth = 0;
      clientHeight = 0;
      now = 1_100;
      const midFrame = rafQueue.shift()!;
      midFrame(now);

      // Restore the panel size and notify ResizeObserver after reveal completes.
      canvas.drawImage.mockClear();
      clientWidth = 600;
      clientHeight = 240;
      now = 2_500;
      await act(async () => {
        for (const observer of resizeObservers) {
          const entries = Array.from(observer.elements, (target) => ({
            target,
            contentRect: { width: clientWidth, height: clientHeight },
          })) as unknown as ResizeObserverEntry[];
          observer.callback(entries, {} as ResizeObserver);
        }
      });

      // The chart must repaint once it has a non-zero size again.
      expect(canvas.drawImage).toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
      canvas.restore();
      if (widthDesc) Object.defineProperty(HTMLElement.prototype, "clientWidth", widthDesc);
      if (heightDesc) Object.defineProperty(HTMLElement.prototype, "clientHeight", heightDesc);
    }
  });
});

describe("UsageProviderChart", () => {
  it("drops the hover highlight when the range shrinks below the hovered index", async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    const days90 = Array.from({ length: 90 }, (_, i) => {
      const date = new Date(Date.UTC(2026, 3, 1 + i));
      return date.toISOString().slice(0, 10);
    });
    const days7 = days90.slice(-7);
    const props = {
      daily: days90.map((day) => ({
        day,
        totalTokens: 1_000,
        costUsd: 1,
        byProvider: new Map([["codex" as const, { totalTokens: 1_000, costUsd: 1 }]]),
      })),
      hours: [],
      hourly: [],
      referenceTime: undefined,
      resolution: "day" as const,
      metric: "tokens" as const,
      providers: ["codex" as const],
      timeZone: "UTC",
    };

    await act(async () => {
      root.render(<UsageProviderChart {...props} days={days90} />);
    });
    const svg = host.querySelector("svg")!;
    const plot = svg.parentElement!;
    vi.spyOn(plot, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 900,
      bottom: 260,
      width: 900,
      height: 260,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    await act(async () => {
      plot.dispatchEvent(
        new MouseEvent("mousemove", { bubbles: true, clientX: 850, clientY: 100 }),
      );
    });
    expect(svg.querySelector("rect")).not.toBeNull();

    // Switch to 7 days without a mouseleave event (e.g. keyboard or range switch while pointer sits over plot).
    await act(async () => {
      root.render(<UsageProviderChart {...props} days={days7} />);
    });
    expect(svg.querySelector("rect")).toBeNull();
  });
});
