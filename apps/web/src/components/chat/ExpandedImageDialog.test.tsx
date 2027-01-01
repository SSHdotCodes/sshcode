// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { ExpandedImageDialog } from "./ExpandedImageDialog";

const confirm = vi.hoisted(() => vi.fn(() => Promise.resolve(false)));
const download = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock("../../confirmDialog", () => ({
  requestConfirmDialog: confirm,
  isConfirmDialogActive: () => false,
}));
vi.mock("../media/mediaContent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../media/mediaContent")>()),
  readMediaBlob: () => Promise.resolve(new Blob()),
  downloadMedia: download,
}));

let root: Root;
let container: HTMLDivElement;
const onClose = vi.fn();

const find = <T extends Element>(selector: string) => document.querySelector<T>(selector);
const button = (label: string) =>
  [...document.querySelectorAll("button")].find(
    (candidate) =>
      candidate.getAttribute("aria-label") === label || candidate.textContent === label,
  );
const escape = () =>
  act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  });
const pointer = (type: string, x: number, y: number) =>
  act(async () => {
    const event = new MouseEvent(type, { bubbles: true, button: 0, clientX: x, clientY: y });
    Object.assign(event, { pointerId: 1 });
    Object.defineProperty(event, "isPrimary", { value: true });
    find("[aria-label='Draw on image']")!.dispatchEvent(event);
  });

async function openMarkup() {
  await act(async () =>
    root.render(
      <ExpandedImageDialog
        preview={{ index: 0, images: [{ name: "shot.png", src: "data:image/png;base64,AA" }] }}
        onClose={onClose}
      />,
    ),
  );
  await act(async () => button("Mark up image")!.click());
  await vi.waitFor(() => expect(find("[aria-label='Draw on image']")).not.toBeNull());
}
async function drawCircle() {
  await pointer("pointerdown", 10, 10);
  await pointer("pointermove", 60, 60);
  await pointer("pointerup", 60, 60);
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  // jsdom neither decodes pictures nor lays anything out.
  Object.assign(HTMLImageElement.prototype, { decode: () => Promise.resolve() });
  Object.assign(Element.prototype, { setPointerCapture() {}, getAnimations: () => [] });
  vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(100);
  vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockReturnValue(100);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 100));
  URL.createObjectURL = () => "blob:shot";
  URL.revokeObjectURL = () => {};
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  confirm.mockClear();
  onClose.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("does not let held Escape or ending text composition dismiss another layer", async () => {
  await openMarkup();
  for (const options of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }]) {
    await act(async () => {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
          ...options,
        }),
      );
    });
    expect(find("[aria-label='Draw on image']")).not.toBeNull();
  }
  await escape();
  expect(find("[aria-label='Draw on image']")).toBeNull();
  expect(onClose).not.toHaveBeenCalled();
});

it("asks before Escape or the close button throws a drawing away", async () => {
  await openMarkup();
  await drawCircle();
  await escape();
  await act(async () => button("Close image preview")!.click());
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(onClose).not.toHaveBeenCalled();
  expect(find("[aria-label='Draw on image'] path")).not.toBeNull();

  confirm.mockImplementationOnce(() => Promise.resolve(true));
  await escape();
  expect(find("[aria-label='Draw on image']")).toBeNull();
});

it("leaves an untouched or cancelled markup without asking", async () => {
  await openMarkup();
  await escape();
  expect(find("[aria-label='Draw on image']")).toBeNull();

  await act(async () => button("Mark up image")!.click());
  await vi.waitFor(() => expect(find("[aria-label='Draw on image']")).not.toBeNull());
  await drawCircle();
  await act(async () => button("Cancel")!.click());
  await act(async () => button("Close image preview")!.click());
  expect(confirm).not.toHaveBeenCalled();
  expect(onClose).toHaveBeenCalledOnce();
});

it("protects a drawing until its download starts, including after a failed attempt", async () => {
  vi.stubGlobal("Path2D", vi.fn());
  const canvas: { getContext(type: "2d"): Partial<CanvasRenderingContext2D> | null } =
    HTMLCanvasElement.prototype;
  vi.spyOn(canvas, "getContext").mockReturnValue({ drawImage() {}, stroke() {} });
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) => done(new Blob()));
  await openMarkup();
  await drawCircle();
  await act(async () => button("Done")!.click());

  let fail!: (error: Error) => void;
  const attempt = new Promise<void>((_, reject) => {
    fail = reject;
  });
  download.mockReturnValueOnce(attempt).mockResolvedValueOnce(undefined);
  await act(async () => button("Save image")!.click());
  await escape();
  expect(confirm).toHaveBeenCalledOnce();
  await act(async () => fail(new Error("Could not save")));
  await act(async () => button("Back to preview")!.click());
  expect(confirm).toHaveBeenCalledTimes(2);

  await act(async () => button("Save image")!.click());
  await escape();
  expect(confirm).toHaveBeenCalledTimes(2);
  expect(button("Mark up image")).toBeDefined();
});

it("says a picture that loads but cannot be drawn may be damaged", async () => {
  await act(async () =>
    root.render(
      <ExpandedImageDialog
        preview={{ index: 0, images: [{ name: "cut.png", src: "data:image/png;base64,AA" }] }}
        onClose={onClose}
      />,
    ),
  );
  await act(async () => find("img[alt='cut.png']")!.dispatchEvent(new Event("error")));
  expect(document.body.textContent).toContain("may be damaged");
});

it("shows the sent size and the full size saved from a large attachment", async () => {
  const name = "photo.jpg";
  const src = "blob:sent";
  const actionsSource = {
    kind: "image" as const,
    name,
    src,
    original: {
      name,
      src: "blob:original",
      mimeType: "image/jpeg" as const,
      sizeBytes: 275654,
      width: 8000,
      height: 5000,
      sentSize: { width: 2000, height: 1250 },
    },
  };
  await act(async () =>
    root.render(
      <ExpandedImageDialog
        preview={{ index: 0, images: [{ name, src, actionsSource }] }}
        onClose={onClose}
      />,
    ),
  );
  expect(document.body.textContent).toContain(
    "Sent to the model at 2000 px · saving full size (8000 × 5000)",
  );
});

it("keeps the zoom and the point being read when the window changes shape", async () => {
  vi.stubGlobal("innerWidth", 1300);
  vi.stubGlobal("innerHeight", 910);
  await act(async () =>
    root.render(
      <ExpandedImageDialog
        preview={{ index: 0, images: [{ name: "shot.png", src: "data:image/png;base64,AA" }] }}
        onClose={onClose}
      />,
    ),
  );
  const viewport = find<HTMLDivElement>('[aria-label="shot.png, zoomable image"]')!;
  const image = viewport.querySelector("img")!;
  Object.defineProperties(image, { naturalWidth: { value: 2000 }, naturalHeight: { value: 1000 } });
  // The wide image fits the available width before and after the resize.
  let top = 0;
  Object.defineProperties(viewport, {
    scrollTop: {
      get: () => top,
      set: (offset: number) => {
        top = Math.max(0, Math.min(offset, viewport.scrollHeight - viewport.clientHeight));
      },
    },
    clientWidth: { get: () => window.innerWidth * 0.92 - 96 },
    clientHeight: { get: () => window.innerHeight - 160 },
    scrollWidth: { get: () => Number.parseFloat(image.style.width) },
    scrollHeight: { get: () => Number.parseFloat(image.style.height) },
  });
  await act(async () => image.dispatchEvent(new Event("load")));
  const press = (key: string) =>
    act(async () => viewport.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));
  await press("Enter");
  viewport.scrollLeft = 660;
  viewport.scrollTop = 165;
  await act(async () => viewport.dispatchEvent(new Event("scroll")));
  vi.stubGlobal("innerWidth", 800);
  vi.stubGlobal("innerHeight", 640);
  await act(async () => window.dispatchEvent(new Event("resize")));
  expect(viewport.parentElement?.textContent).toContain("200% zoom");
  expect(viewport.scrollLeft + viewport.clientWidth / 2).toBeCloseTo(0.55 * viewport.scrollWidth);
  expect(viewport.scrollTop + viewport.clientHeight / 2).toBeCloseTo(
    (540 / 1100) * viewport.scrollHeight,
  );
  // A tall window can temporarily fit the entire height. The browser
  // clamps its scroll position and reports that change as a scroll.
  vi.stubGlobal("innerHeight", 1100);
  await act(async () => window.dispatchEvent(new Event("resize")));
  await act(async () => viewport.dispatchEvent(new Event("scroll")));
  // Partway back the viewport is just shorter than the image. It can now
  // scroll, but the original center would still require a negative offset.
  vi.stubGlobal("innerHeight", 796);
  await act(async () => window.dispatchEvent(new Event("resize")));
  expect(viewport.scrollTop).toBe(0);
  await act(async () => viewport.dispatchEvent(new Event("scroll")));
  vi.stubGlobal("innerHeight", 640);
  await act(async () => window.dispatchEvent(new Event("resize")));
  expect(viewport.scrollTop + viewport.clientHeight / 2).toBeCloseTo(
    (540 / 1100) * viewport.scrollHeight,
  );
  // Chrome can clamp the old image and fire scroll between the resize
  // event and React committing the new image size. Try another resize too.
  vi.stubGlobal("innerWidth", 1200);
  await act(async () => {
    window.dispatchEvent(new Event("resize"));
    viewport.scrollLeft = viewport.scrollWidth - viewport.clientWidth;
    viewport.dispatchEvent(new Event("scroll"));
  });
  vi.stubGlobal("innerWidth", 800);
  await act(async () => window.dispatchEvent(new Event("resize")));
  expect(viewport.scrollLeft + viewport.clientWidth / 2).toBeCloseTo(0.55 * viewport.scrollWidth);
  await press("0");
  expect(viewport.parentElement?.textContent).toContain("100% zoom");
});
