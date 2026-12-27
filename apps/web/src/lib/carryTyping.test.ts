// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { carryTypingToNextField } from "./carryTyping";

const inserted: Array<{ into: Element | null; text: string }> = [];
let oldChat: HTMLTextAreaElement;
let newChat: HTMLTextAreaElement;
let release: () => void;

/** True when the key was left for the field that has focus. */
const press = (key: string, init: KeyboardEventInit = {}) =>
  document.activeElement!.dispatchEvent(
    new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }),
  );
const type = (text: string) => [...text].map((key) => press(key));

beforeEach(() => {
  inserted.length = 0;
  document.execCommand = (_command, _ui, text) =>
    inserted.push({ into: document.activeElement, text: text ?? "" }) > 0;
  oldChat = document.body.appendChild(document.createElement("textarea"));
  newChat = document.body.appendChild(document.createElement("textarea"));
  oldChat.focus();
  release = carryTypingToNextField();
});
afterEach(() => {
  release();
  document.body.replaceChildren();
  vi.useRealTimers();
});

it("gives the letters to the field that takes focus next", async () => {
  expect(type("helo")).toEqual([false, false, false, false]);
  press("Backspace");
  type("lo");
  // Would send the chat being left.
  expect(press("Enter")).toBe(false);
  newChat.focus();
  await Promise.resolve();
  expect(inserted).toEqual([{ into: newChat, text: "hello" }]);
  expect(press("!")).toBe(true);
});

it("leaves shortcuts and half-typed characters of an input method alone", () => {
  expect(press("k", { ctrlKey: true })).toBe(true);
  expect(press("k", { metaKey: true })).toBe(true);
  expect(press("k", { isComposing: true })).toBe(true);
  expect(press("Enter")).toBe(true);
});

it("puts the letters where the cursor still is when nothing opened", () => {
  type("hi");
  release();
  expect(inserted).toEqual([{ into: oldChat, text: "hi" }]);
  expect(press("!")).toBe(true);
});

it("gives up after a while", () => {
  release();
  vi.useFakeTimers();
  release = carryTypingToNextField();
  type("hi");
  vi.advanceTimersByTime(4_000);
  expect(inserted).toEqual([{ into: oldChat, text: "hi" }]);
});

it("carries German Mac Option characters and AltGr characters into the new field", async () => {
  const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
  try {
    expect(press("@", { altKey: true, code: "KeyL" })).toBe(false);
    expect(press("[", { altKey: true, code: "Digit5" })).toBe(false);
    newChat.focus();
    await Promise.resolve();
    expect(inserted).toEqual([{ into: newChat, text: "@[" }]);
  } finally {
    platform.mockRestore();
  }
});
