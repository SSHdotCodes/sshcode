// @vitest-environment jsdom
import { afterEach, beforeAll, expect, it, vi } from "vite-plus/test";

import { answerPageShortcuts } from "./PageShortcuts.ts";

const used = vi.fn();
beforeAll(() => {
  vi.useFakeTimers();
  // jsdom does not know it.
  Object.defineProperty(HTMLElement.prototype, "isContentEditable", { value: false });
  window.addEventListener(
    "keydown",
    answerPageShortcuts((_id, value) => used(value)),
    true,
  );
});
afterEach(() => {
  used.mockClear();
  document.body.replaceChildren();
});

/** One key with what Chromium does for it, and the answer the app gets. */
function press(target: Element, key: string, init: KeyboardEventInit, inputType?: string) {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, ...init }));
  if (inputType) target.dispatchEvent(new InputEvent("beforeinput", { inputType, bubbles: true }));
  vi.runAllTimers();
  return used.mock.lastCall?.[0];
}

it("counts editing the browser does by itself as the page using the key", () => {
  const page = document.body.appendChild(document.createElement("div"));
  expect(press(page, "b", { metaKey: true })).toBe(false);
  expect(press(page, "b", { metaKey: true }, "formatBold")).toBe(true);
  // An edit belongs to its own key, not to the next one.
  expect(press(page, "k", { metaKey: true })).toBe(false);
  // An agent types into the page while the person presses Cmd+K.
  expect(press(page, "k", { metaKey: true }, "insertText")).toBe(false);
});

it("leaves the caret keys of a text field to the page", () => {
  const field = document.body.appendChild(document.createElement("textarea"));
  expect(press(field, "ArrowUp", { altKey: true })).toBe(true);
  expect(press(field, "k", { metaKey: true })).toBe(false);
  expect(press(document.body, "ArrowUp", { altKey: true })).toBe(false);
});
