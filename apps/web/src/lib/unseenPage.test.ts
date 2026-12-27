// @vitest-environment jsdom
import type { DesktopBridge } from "@t3tools/contracts";
import { afterEach, expect, it, onTestFinished, vi } from "vite-plus/test";

import { installUnseenPage } from "./unseenPage";

let uninstall: (() => void) | undefined;

/** The window as the desktop app and Chromium see it, with what the page is told. */
function openWindow() {
  let native: DocumentVisibilityState = "visible";
  vi.spyOn(Document.prototype, "visibilityState", "get").mockImplementation(() => native);
  let tell: (unseen: boolean) => void = () => undefined;
  window.desktopBridge = {
    onPageUnseen: (listener) => {
      tell = listener;
      return () => undefined;
    },
  } as DesktopBridge;
  uninstall = installUnseenPage();
  const told: Array<string> = [];
  const listener = () => told.push(document.visibilityState);
  document.addEventListener("visibilitychange", listener);
  onTestFinished(() => document.removeEventListener("visibilitychange", listener));
  const turn = (next: DocumentVisibilityState) => {
    native = next;
    document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
  };
  return { told, turn, tell: (unseen: boolean) => tell(unseen) };
}

afterEach(() => {
  uninstall?.();
  vi.restoreAllMocks();
  delete window.desktopBridge;
});

it("does not take a screenshot by an agent for someone coming back to the window", () => {
  const { told, turn, tell } = openWindow();
  turn("hidden");
  for (let shot = 0; shot < 3; shot++) {
    tell(true);
    turn("visible");
    expect([document.visibilityState, document.hidden]).toEqual(["hidden", true]);
    turn("hidden");
  }
  expect(told).toEqual(["hidden"]);
  // The person does come back, without any capture.
  turn("visible");
  expect([document.visibilityState, document.hidden]).toEqual(["visible", false]);
  expect(told).toEqual(["hidden", "visible"]);
});

it.each(["focus", "pointermove"])("a %s during a capture shows the window again", (type) => {
  const { told, turn, tell } = openWindow();
  turn("hidden");
  tell(true);
  turn("visible");
  window.dispatchEvent(new Event(type));
  expect(document.visibilityState).toBe("visible");
  expect(told).toEqual(["hidden", "visible"]);
  // The app's own word for it comes once the capture ends, and changes nothing more.
  tell(false);
  expect(told).toEqual(["hidden", "visible"]);
});

it("a window that came into view untouched is shown once the capture ends", () => {
  const { told, turn, tell } = openWindow();
  turn("hidden");
  tell(true);
  turn("visible");
  tell(false);
  expect(document.visibilityState).toBe("visible");
  expect(told).toEqual(["hidden", "visible"]);
});
