// @vitest-environment jsdom
import type { PreviewViewportSetting } from "@t3tools/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { BrowserDeviceToolbar } from "./BrowserDeviceToolbar";
import { BrowserViewportResizeHandles } from "./BrowserViewportResizeHandles";
import { subscribeBrowserViewportChange } from "./browserViewportActions";
import { useBrowserViewportResize } from "./useBrowserViewportResize";

let root: Root;
let container: HTMLDivElement;
const onChange = vi.fn(async (_setting: PreviewViewportSetting) => {});
const show = (width: number, height: number) =>
  act(async () =>
    root.render(
      <BrowserDeviceToolbar
        setting={{ _tag: "freeform", width, height }}
        width={800}
        aspectRatio={null}
        onAspectRatioChange={() => {}}
        onChange={onChange}
      />,
    ),
  );
const widthBox = () => container.querySelector<HTMLInputElement>('[aria-label="Viewport width"]')!;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  onChange.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

it("keeps a size an agent sets while the size box is only focused", async () => {
  await show(1024, 768);
  await act(async () => widthBox().focus());
  await show(390, 844);
  expect(widthBox().value).toBe("390");
  await act(async () => widthBox().blur());
  expect(onChange).not.toHaveBeenCalled();
});

it("sets the size that was typed when the box is left", async () => {
  await show(1024, 768);
  await act(async () => widthBox().focus());
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      widthBox(),
      "900",
    );
    widthBox().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => widthBox().blur());
  expect(onChange).toHaveBeenCalledExactlyOnceWith({ _tag: "freeform", width: 900, height: 768 });
});

it("resizes the browser only with a primary drag", async () => {
  function Handles() {
    const resize = useBrowserViewportResize({
      tabId: "resize",
      viewport: { _tag: "freeform", width: 400, height: 300 },
      zoomFactor: 1,
      containerSize: { width: 800, height: 600 },
      deviceToolbarVisible: true,
      aspectRatio: null,
    });
    return (
      <BrowserViewportResizeHandles
        layout={resize.layout}
        activeDirection={resize.activeDrag?.direction ?? null}
        onPointerDown={resize.handleResizePointerDown}
        onKeyDown={resize.handleResizeKeyDown}
      />
    );
  }
  const unsubscribe = subscribeBrowserViewportChange("resize", onChange);
  try {
    await act(async () => root.render(<Handles />));
    const edge = container.querySelector('button[aria-label*="right edge"]')!;
    const drag = (button: number) =>
      act(async () => {
        for (const [type, clientX] of [
          ["pointerdown", 600],
          ["pointermove", 640],
          ["pointerup", 640],
        ] as const) {
          edge.dispatchEvent(
            new PointerEvent(type, { pointerId: 3, bubbles: true, button, clientX }),
          );
        }
      });
    await drag(2);
    await drag(1);
    expect(onChange).not.toHaveBeenCalled();
    await drag(0);
    expect(onChange).toHaveBeenCalledOnce();
    expect(onChange.mock.calls[0]?.[0]).toMatchObject({ width: 480, height: 300 });
  } finally {
    unsubscribe();
  }
});
