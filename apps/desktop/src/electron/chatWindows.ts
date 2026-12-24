import * as Electron from "electron";

import type { DesktopIpcInvokeEvent } from "../ipc/DesktopIpc.ts";
import { isTrustedMainFrameSender } from "../ipc/trustedOrigin.ts";
import { chatFromWindowUrl } from "../window/chatWindowPlacement.ts";

/**
 * The windows that show one chat, by identity. Kept outside the services so code that only has a
 * BrowserWindow, or walks all of them, can tell a chat window from the main one.
 */
const chatWindows = new Set<Electron.BrowserWindow>();

export function addChatWindow(window: Electron.BrowserWindow): void {
  chatWindows.add(window);
}

export function removeChatWindow(window: Electron.BrowserWindow): void {
  chatWindows.delete(window);
}

export function isChatWindow(window: unknown): boolean {
  return chatWindows.has(window as Electron.BrowserWindow);
}

export function openChatWindows(): ReadonlyArray<Electron.BrowserWindow> {
  return [...chatWindows].filter((window) => !window.isDestroyed());
}

/**
 * Whether a chat, named as "environment:thread", has a window of its own now. The main window's
 * page brings that one forward when the chat is asked for, so the main window can stay put.
 */
export function hasOwnWindow(chatKey: string): boolean {
  return openChatWindows().some((window) => {
    const chat = chatFromWindowUrl(window.webContents.getURL());
    return chat !== null && `${chat.environmentId}:${chat.threadId}` === chatKey;
  });
}

/**
 * The focused window, unless it shows one chat: with a chat's own window in front, the user is
 * looking at that chat and at nothing else the main window would tell them about.
 */
export function focusedMainWindow(): Electron.BrowserWindow | null {
  const focused = Electron.BrowserWindow.getFocusedWindow();
  return isChatWindow(focused) ? null : focused;
}

/** The app window whose own page sent this event: `main` or a chat window, never anything else. */
export function trustedSenderWindow(
  event: DesktopIpcInvokeEvent | undefined,
  main: Electron.BrowserWindow | null,
  allowedOriginUrl?: string,
): Electron.BrowserWindow | null {
  const candidates = main === null ? openChatWindows() : [main, ...openChatWindows()];
  return (
    candidates.find((window) => isTrustedMainFrameSender({ event, window, allowedOriginUrl })) ??
    null
  );
}
