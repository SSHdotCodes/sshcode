import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { shortcutId } from "./GuestProtocol.ts";
import { pageShortcutFallback } from "./GuestShortcuts.ts";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function pageKeys() {
  const frame = {};
  const send = vi.fn();
  const page = {
    mainFrame: frame,
    focusedFrame: frame,
    isDestroyed: () => false,
    hostWebContents: { isDestroyed: () => false, send },
  } as unknown as Electron.WebContents;
  const fallback = pageShortcutFallback(page, "tab", () => true);
  const key = {
    key: "l",
    code: "KeyL",
    metaKey: true,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
  };
  return {
    send,
    reset: fallback.reset,
    press(physical = true) {
      if (physical) fallback.offer(key);
      fallback.sent(
        {} as Electron.Event,
        {
          type: "rawKeyDown",
          key: "l",
          code: "KeyL",
          meta: true,
          control: false,
          alt: false,
          shift: false,
        } as Electron.InputEvent,
      );
    },
    answer(used: boolean) {
      fallback.result({ senderFrame: frame } as Electron.IpcMainEvent, shortcutId(key), used);
    },
  };
}

it("hands a hung page's shortcut to the app once and absorbs its late reply", () => {
  const { send, press, answer } = pageKeys();
  press();
  expect(send).not.toHaveBeenCalled();
  vi.advanceTimersByTime(500);
  expect(send).toHaveBeenCalledExactlyOnceWith(
    "desktop:preview-shortcut",
    "tab",
    expect.objectContaining({ key: "l" }),
  );
  press();
  answer(false);
  answer(true);
  vi.runAllTimers();
  expect(send).toHaveBeenCalledTimes(1);
});

it("cancels the fallback on page use or blur and never gives the app a debugger key", () => {
  const { send, press, answer, reset } = pageKeys();
  press();
  answer(true);
  press();
  reset();
  press(false);
  vi.runAllTimers();
  expect(send).not.toHaveBeenCalled();
});
