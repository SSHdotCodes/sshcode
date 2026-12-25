// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { ExpandedImageDialog } from "./ExpandedImageDialog";

const confirm = vi.hoisted(() => vi.fn(() => Promise.resolve(false)));
vi.mock("../../confirmDialog", () => ({
  requestConfirmDialog: confirm,
  isConfirmDialogActive: () => false,
}));
vi.mock("../media/mediaContent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../media/mediaContent")>()),
  readMediaBlob: () => Promise.resolve(new Blob()),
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
