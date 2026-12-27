import type { ScopedThreadRef } from "@t3tools/contracts";
import { create } from "zustand";

import { toastManager } from "../components/ui/toast";
import { randomUUID } from "../lib/utils";
import {
  cancelPendingChatPopup,
  CHAT_POPUP_NAME_PREFIX,
  isChatWindow,
  registerPendingChatPopup,
} from "./chatWindowRole";
import { flushDrafts, shareDraftsBetweenWindows } from "./sharedDrafts";

/** A chat that is open in a window of its own. */
export interface OpenChatWindow {
  readonly environmentId: string;
  readonly threadId: string;
  readonly focused: boolean;
  /** The browser popup's own name; absent in the desktop app, which keeps track itself. */
  readonly name?: string;
  /** Where that popup stands. */
  readonly place?: PopupPlace;
}

export interface PopupPlace {
  readonly left: number;
  readonly top: number;
}

/** The chats in windows of their own, as the main window knows them. Empty in a chat window. */
export const useChatWindowsStore = create<{ readonly windows: ReadonlyArray<OpenChatWindow> }>()(
  () => ({ windows: [] }),
);

const shows = (ref: ScopedThreadRef) => (window: OpenChatWindow) =>
  window.environmentId === ref.environmentId && window.threadId === ref.threadId;

export function setOpenChatWindows(windows: ReadonlyArray<OpenChatWindow>): void {
  if (windows.length > 0) shareDraftsBetweenWindows();
  useChatWindowsStore.setState({ windows });
}

export function useHasChatWindow(ref: ScopedThreadRef): boolean {
  return useChatWindowsStore((state) => state.windows.some(shows(ref)));
}

/** Whether the user is looking at this chat in a window of its own right now. */
export function isChatWindowFocused(ref: ScopedThreadRef): boolean {
  return useChatWindowsStore
    .getState()
    .windows.some((window) => window.focused && shows(ref)(window));
}

const POPUP_BOUNDS_KEY = "sshcode:chat-popup-bounds:v1";
const POPUP_SIZE = { width: 760, height: 860 };

/** How far the next popup is moved away from one that stands in its place. */
const POPUP_STEP = 28;

/** The place the last popup had, or the nearest one beside it that no open popup stands in. */
function freePopupPlace(last: PopupPlace, open: ReadonlyArray<PopupPlace>): PopupPlace {
  const isTaken = (place: PopupPlace) =>
    open.some(
      (other) =>
        Math.abs(other.left - place.left) < POPUP_STEP / 2 &&
        Math.abs(other.top - place.top) < POPUP_STEP / 2,
    );
  let place = last;
  for (let step = 1; isTaken(place) && step <= open.length; step += 1)
    place = { left: last.left + step * POPUP_STEP, top: last.top + step * POPUP_STEP };
  return place;
}

/** A popup's size and place, in the words `window.open` takes, beside the ones open now. */
export function popupFeatures(saved: string | null, open: ReadonlyArray<PopupPlace>): string {
  let bounds: Record<string, unknown> = POPUP_SIZE;
  try {
    const parsed: unknown = saved === null ? null : JSON.parse(saved);
    if (typeof parsed === "object" && parsed !== null) bounds = { ...POPUP_SIZE, ...parsed };
  } catch {
    // The usual size, then.
  }
  const number = (name: string) => {
    const value = bounds[name];
    return typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null;
  };
  const left = number("left");
  const top = number("top");
  const place = left === null || top === null ? { left, top } : freePopupPlace({ left, top }, open);
  const size = { width: number("width"), height: number("height") };
  return [
    "popup",
    ...Object.entries({ ...size, ...place }).flatMap(([name, value]) =>
      value === null ? [] : [`${name}=${value}`],
    ),
  ].join(",");
}

/** Remembers where this popup is, for the next one. */
export function savePopupBounds(): void {
  try {
    localStorage.setItem(
      POPUP_BOUNDS_KEY,
      JSON.stringify({
        width: window.innerWidth,
        height: window.innerHeight,
        left: window.screenX,
        top: window.screenY,
      }),
    );
  } catch {
    // Running out of space must not stop the popup announcing its arrival or departure.
  }
}

function readPopupBounds(): string | null {
  try {
    return localStorage.getItem(POPUP_BOUNDS_KEY);
  } catch {
    return null;
  }
}

const chatPath = (ref: ScopedThreadRef) =>
  `/${encodeURIComponent(ref.environmentId)}/${encodeURIComponent(ref.threadId)}`;

function openChatPopup(ref: ScopedThreadRef): boolean {
  const { windows } = useChatWindowsStore.getState();
  const open = windows.find(shows(ref));
  const name = open?.name ?? `${CHAT_POPUP_NAME_PREFIX}${randomUUID()}`;
  if (open === undefined) registerPendingChatPopup(name);
  // Asking for a name that is open returns that popup as it is; any other name opens a blank one.
  const popup = window.open(
    "",
    name,
    popupFeatures(
      readPopupBounds(),
      windows.flatMap((window) => window.place ?? []),
    ),
  );
  if (popup === null) {
    if (open === undefined) cancelPendingChatPopup(name);
    return false;
  }
  // A popup that the browser killed never said that it is gone, so a blank one came in its place.
  const isGone = open !== undefined && popup.location.href === "about:blank";
  if (isGone) registerPendingChatPopup(name);
  if (open === undefined || isGone) popup.location.replace(chatPath(ref));
  popup.focus();
  return true;
}

/** Shows a chat in a window of its own, or brings forward the window it already has. */
export async function openChatWindow(ref: ScopedThreadRef): Promise<void> {
  // The new window starts from what is saved, so an unfinished message comes along.
  flushDrafts();
  const bridge = window.desktopBridge?.chatWindows;
  const opened = bridge ? await bridge.open(ref).catch(() => false) : openChatPopup(ref);
  if (opened) return;
  toastManager.add({
    type: "error",
    title: "Could not open a new window",
    description: bridge
      ? "Try again."
      : "Your browser blocked it. Allow pop-ups for this page and try again.",
  });
}

/** Whether this app can open one: not in a desktop build from before chat windows. */
export function canOpenChatWindow(): boolean {
  if (typeof window === "undefined") return false;
  return window.desktopBridge === undefined || window.desktopBridge.chatWindows !== undefined;
}

/** Brings forward the window that shows this chat; false when it has none. */
export function bringChatWindowForward(ref: ScopedThreadRef): boolean {
  if (!useChatWindowsStore.getState().windows.some(shows(ref))) return false;
  void openChatWindow(ref);
  return true;
}

/** The browser event with which a popup asks the window that opened it to show a page. */
export const OPEN_PATH_EVENT = "sshcode:open-path";

const MAX_IN_APP_PATH_LENGTH = 2_048;

/** An address inside the app, rejecting scheme-relative (`//`, `/\`) and control characters. */
export function isInAppPath(path: string): boolean {
  return (
    path.startsWith("/") &&
    !path.startsWith("//") &&
    !path.startsWith("/\\") &&
    // oxlint-disable-next-line no-control-regex -- reject control characters in navigation paths.
    !/[\u0000-\u001f\u007f]/.test(path) &&
    path.length <= MAX_IN_APP_PATH_LENGTH
  );
}

/** From a chat's own window: shows a page of the app in the main window. */
export async function openInMainWindow(path: string): Promise<void> {
  if (!isInAppPath(path)) return;
  flushDrafts();
  const bridge = window.desktopBridge?.chatWindow;
  if (bridge) return bridge.openInMainWindow(path);
  try {
    const opener = window.opener as Window | null;
    // Only the app's own page can read this event; another site's page throws here.
    if (opener && !opener.closed && opener.location.origin === window.location.origin) {
      opener.dispatchEvent(new CustomEvent(OPEN_PATH_EVENT, { detail: path }));
      opener.focus();
      return;
    }
  } catch {
    // Opened from elsewhere, or that window went to another site.
  }
  window.open(path, "_blank", "noopener,noreferrer");
}

/** From a chat's own window: this chat in the main window instead, and this window gone. */
export async function moveChatToMainWindow(ref: ScopedThreadRef): Promise<void> {
  await openInMainWindow(chatPath(ref));
  window.close();
}

/** The menu entry for this, the same in every menu. */
export const CHAT_WINDOW_MENU_ID = "chat-window";
export type ChatWindowMenuId = typeof CHAT_WINDOW_MENU_ID;

export function chatWindowMenuItems(): ReadonlyArray<{
  readonly id: ChatWindowMenuId;
  readonly label: string;
  readonly icon: string;
}> {
  if (isChatWindow())
    return [{ id: CHAT_WINDOW_MENU_ID, label: "Move to main window", icon: "app-window" }];
  return canOpenChatWindow()
    ? [{ id: CHAT_WINDOW_MENU_ID, label: "Open in new window", icon: "app-window" }]
    : [];
}

export function runChatWindowMenuItem(ref: ScopedThreadRef): void {
  void (isChatWindow() ? moveChatToMainWindow(ref) : openChatWindow(ref));
}
