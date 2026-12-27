// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { PreviewFindBar } from "./PreviewFindBar";

let root: Root;
let page: HTMLElement;
const findInPage = vi.fn((_text: string, _options: object) => 1);
const stopFindInPage = vi.fn((_action: string) => {});
const onClose = vi.fn();
const field = () => document.querySelector<HTMLInputElement>("input")!;
const status = () => document.querySelector("[role=status]")!.textContent;
const type = (value: string) =>
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), value);
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
const press = (key: string, shiftKey = false) =>
  act(() => {
    field().dispatchEvent(
      new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }),
    );
  });
const find = (activeMatchOrdinal: number, matches: number, requestId?: number) =>
  act(() => {
    page.dispatchEvent(
      Object.assign(new Event("found-in-page"), {
        result: {
          activeMatchOrdinal,
          matches,
          ...(requestId === undefined ? {} : { requestId }),
        },
      }),
    );
  });

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("CSS", { escape: (value: string) => value });
  vi.clearAllMocks();
  page = Object.assign(document.createElement("webview"), { findInPage, stopFindInPage });
  page.setAttribute("data-preview-tab", "tab-1");
  page.tabIndex = -1;
  const container = document.createElement("div");
  document.body.append(page, container);
  root = createRoot(container);
  await act(() =>
    root.render(<PreviewFindBar runtimeTabId="tab-1" focusNonce={1} onClose={onClose} />),
  );
});
afterEach(async () => {
  await act(() => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("searches while typing, steps through the matches and says how many there are", async () => {
  expect(document.activeElement).toBe(field());
  await type("tom");
  expect(findInPage).toHaveBeenLastCalledWith("tom", { forward: true, findNext: true });
  await find(1, 12);
  expect(status()).toBe("1 of 12");
  await press("Enter");
  expect(findInPage).toHaveBeenLastCalledWith("tom", { forward: true, findNext: false });
  await press("Enter", true);
  expect(findInPage).toHaveBeenLastCalledWith("tom", { forward: false, findNext: false });
  await type("tomx");
  await find(0, 0);
  expect(status()).toBe("No matches");
  await type("");
  expect(stopFindInPage).toHaveBeenLastCalledWith("clearSelection");
  expect(status()).toBe("");
});

it("starts over on a new page instead of stepping through the old one's matches", async () => {
  await type("tom");
  await find(3, 12);
  await act(() => {
    page.dispatchEvent(new Event("did-navigate"));
  });
  expect(status()).toBe("");
  await press("Enter");
  expect(findInPage).toHaveBeenLastCalledWith("tom", { forward: true, findNext: true });
});

it("Escape closes it and hands the keyboard back to the page", async () => {
  await type("tom");
  await press("Escape");
  expect(onClose).toHaveBeenCalledOnce();
  expect(document.activeElement).toBe(page);
  await act(() => root.render(null));
  expect(stopFindInPage).toHaveBeenLastCalledWith("keepSelection");
});

it("ignores late results from an earlier or cleared search", async () => {
  let nextId = 10;
  findInPage.mockImplementation(() => ++nextId);
  await type("t");
  const firstId = nextId;
  await type("tom");
  const secondId = nextId;
  await find(1, 2, secondId);
  expect(status()).toBe("1 of 2");
  // A slow answer for the shorter prefix must not overwrite the current query's count.
  await find(1, 99, firstId);
  expect(status()).toBe("1 of 2");
  await type("");
  await find(1, 2, secondId);
  expect(status()).toBe("");
});

it("starts over after an in-page navigation in the main frame, not a subframe", async () => {
  await type("tom");
  await find(2, 5);
  expect(status()).toBe("2 of 5");
  await act(() => {
    page.dispatchEvent(Object.assign(new Event("did-navigate-in-page"), { isMainFrame: false }));
  });
  expect(status()).toBe("2 of 5");
  await act(() => {
    page.dispatchEvent(Object.assign(new Event("did-navigate-in-page"), { isMainFrame: true }));
  });
  expect(status()).toBe("");
  await press("Enter");
  expect(findInPage).toHaveBeenLastCalledWith("tom", { forward: true, findNext: true });
});

it("does not crash when the page is not ready for findInPage yet", async () => {
  findInPage.mockImplementationOnce(() => {
    throw new Error("guest not ready");
  });
  await expect(type("tom")).resolves.toBeUndefined();
});
