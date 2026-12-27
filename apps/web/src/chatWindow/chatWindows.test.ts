import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMemoryStorage } from "../lib/storage";
import { toastManager } from "../components/ui/toast";
import { isChatWindow } from "./chatWindowRole";
import {
  bringChatWindowForward,
  chatWindowMenuItems,
  isChatWindowFocused,
  isInAppPath,
  openChatWindow,
  openInMainWindow,
  popupFeatures,
  useChatWindowsStore,
} from "./chatWindows";

const chat = { environmentId: EnvironmentId.make("env 1"), threadId: ThreadId.make("chat") };

function cloneMemoryStorage(source: Storage): Storage {
  const copy = createMemoryStorage();
  for (let index = 0; index < source.length; index += 1) {
    const key = source.key(index);
    if (key !== null) {
      const value = source.getItem(key);
      if (value !== null) copy.setItem(key, value);
    }
  }
  return copy;
}

beforeEach(() => {
  vi.stubGlobal("localStorage", createMemoryStorage());
  vi.stubGlobal("sessionStorage", createMemoryStorage());
  useChatWindowsStore.setState({ windows: [] });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("in a browser", () => {
  const popup = { location: { replace: vi.fn() }, focus: vi.fn() };
  const open = vi.fn((_url: string, _name: string, _features: string) => popup as object | null);

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal("window", Object.assign(new EventTarget(), { open, name: "" }));
  });

  it("opens a popup that knows it shows one chat, keeps role on reload, and rejects forged or replayed names", async () => {
    await openChatWindow(chat);
    const [url, name, features] = open.mock.calls[0]!;
    expect(url).toBe("");
    expect(features).toBe("popup,width=760,height=860");
    expect(popup.location.replace).toHaveBeenCalledExactlyOnceWith("/env%201/chat");

    // The real pop-out claims the one-time pending token in its own sessionStorage.
    const popupSession = createMemoryStorage();
    vi.stubGlobal("sessionStorage", popupSession);
    vi.stubGlobal("window", { name });
    expect(isChatWindow()).toBe(true);
    expect(chatWindowMenuItems()[0]?.label).toBe("Move to main window");

    // Reloading the pop-out creates a new window object with the same name and sessionStorage.
    vi.stubGlobal("window", { name });
    expect(isChatWindow()).toBe(true);

    // Duplicating the tab copies sessionStorage without window.name; it opens as a normal tab
    // and must not break the original pop-out.
    const duplicatedSession = cloneMemoryStorage(popupSession);
    vi.stubGlobal("sessionStorage", duplicatedSession);
    vi.stubGlobal("window", { name: "" });
    expect(isChatWindow()).toBe(false);

    // The original pop-out still keeps its role on reload.
    vi.stubGlobal("sessionStorage", popupSession);
    vi.stubGlobal("window", { name });
    expect(isChatWindow()).toBe(true);

    // Replaying the already-claimed name in another tab is refused (one-time token was consumed).
    vi.stubGlobal("sessionStorage", createMemoryStorage());
    vi.stubGlobal("window", { name });
    expect(isChatWindow()).toBe(false);

    // An external site setting window.name to the prefix is refused.
    vi.stubGlobal("sessionStorage", createMemoryStorage());
    vi.stubGlobal("window", { name: "sshcode-chat:forged-by-other-site" });
    expect(isChatWindow()).toBe(false);
  });

  it("opens at the default size when the saved window position cannot be read", async () => {
    localStorage.getItem = () => {
      throw new Error("Storage unavailable");
    };
    await openChatWindow(chat);
    expect(open.mock.calls[0]?.[2]).toBe("popup,width=760,height=860");
    expect(popup.location.replace).toHaveBeenCalledWith("/env%201/chat");
  });

  it("clears the pending pop-out entry if the browser blocks opening the window", async () => {
    const toast = vi.spyOn(toastManager, "add").mockReturnValue("toast");
    open.mockReturnValueOnce(null);
    await openChatWindow(chat);
    const blockedName = open.mock.calls[0]![1];
    expect(toast).toHaveBeenCalledOnce();

    vi.stubGlobal("sessionStorage", createMemoryStorage());
    vi.stubGlobal("window", { name: blockedName });
    expect(isChatWindow()).toBe(false);
  });

  it("brings the chat's popup forward without loading it again", async () => {
    useChatWindowsStore.setState({
      windows: [{ ...chat, focused: false, name: "sshcode-chat:1" }],
    });
    expect(bringChatWindowForward(chat)).toBe(true);
    expect(open.mock.calls[0]?.[1]).toBe("sshcode-chat:1");
    expect(popup.location.replace).not.toHaveBeenCalled();
    expect(popup.focus).toHaveBeenCalledOnce();
  });

  it("opens the chat again when the browser killed its popup without a word", async () => {
    const name = "sshcode-chat:killed";
    useChatWindowsStore.setState({ windows: [{ ...chat, focused: false, name }] });
    // Its name finds no window any more, so the browser makes a blank one.
    const blank = { location: { href: "about:blank", replace: vi.fn() }, focus: vi.fn() };
    open.mockReturnValueOnce(blank);
    await openChatWindow(chat);
    expect(blank.location.replace).toHaveBeenCalledExactlyOnceWith("/env%201/chat");

    vi.stubGlobal("sessionStorage", createMemoryStorage());
    vi.stubGlobal("window", { name });
    expect(isChatWindow()).toBe(true);
  });

  it("says so when the browser blocks it", async () => {
    const toast = vi.spyOn(toastManager, "add").mockReturnValue("toast");
    open.mockReturnValueOnce(null);
    await openChatWindow(chat);
    expect(toast).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ title: "Could not open a new window" }),
    );
  });

  it("uses the last popup's place and ignores a broken record of it", () => {
    const saved = '{"width":600.4,"height":700,"left":10,"top":-5,"x":"y"}';
    const open = [
      { left: 10, top: -5 },
      { left: 38, top: 23 },
    ];
    expect(popupFeatures(saved, [])).toBe("popup,width=600,height=700,left=10,top=-5");
    expect(popupFeatures(saved, open)).toBe("popup,width=600,height=700,left=66,top=51");
    expect(popupFeatures("{oops", open)).toBe("popup,width=760,height=860");
    expect(popupFeatures('{"width":"1,noopener"}', [])).toBe("popup,height=860");
  });

  it("puts each further popup one step beside the last, however many are open", () => {
    const places = [{ left: 100, top: 50 }];
    for (let count = 1; count < 20; count += 1) {
      // Every popup remembers its own place for the next one.
      const last = JSON.stringify({ width: 600, height: 700, ...places.at(-1) });
      const [, left, top] = /left=(-?\d+),top=(-?\d+)/.exec(popupFeatures(last, places))!;
      places.push({ left: Number(left), top: Number(top) });
    }
    expect(places.at(-1)).toEqual({ left: 100 + 19 * 28, top: 50 + 19 * 28 });
    // Closed and opened again, it comes back where it stood.
    const last = JSON.stringify(places.at(-1));
    expect(popupFeatures(last, places.slice(0, -1))).toContain("left=632,top=582");
  });

  it("refuses off-origin and backslash paths in openInMainWindow and opens safe paths with noopener", async () => {
    expect(isInAppPath("/settings/general?x=1")).toBe(true);
    for (const bad of [
      "https://evil.example/",
      "//evil.example",
      "/\\evil.example",
      "/settings\r\n",
      "javascript:alert(1)",
      "",
    ]) {
      expect(isInAppPath(bad), bad).toBe(false);
      await openInMainWindow(bad);
    }
    expect(open).not.toHaveBeenCalled();

    await openInMainWindow("/settings/general");
    expect(open).toHaveBeenCalledExactlyOnceWith(
      "/settings/general",
      "_blank",
      "noopener,noreferrer",
    );
  });
});

it("tells a focused window of the chat from one that is only open", () => {
  useChatWindowsStore.setState({ windows: [{ ...chat, focused: false }] });
  expect(isChatWindowFocused(chat)).toBe(false);
  expect(bringChatWindowForward({ ...chat, threadId: ThreadId.make("other") })).toBe(false);
  useChatWindowsStore.setState({ windows: [{ ...chat, focused: true }] });
  expect(isChatWindowFocused(chat)).toBe(true);
});

it("offers no entry in a desktop app from before chat windows", () => {
  vi.stubGlobal("window", { desktopBridge: {} });
  expect(chatWindowMenuItems()).toEqual([]);
  vi.stubGlobal("window", { desktopBridge: { chatWindows: {} } });
  expect(chatWindowMenuItems()[0]?.label).toBe("Open in new window");
});
