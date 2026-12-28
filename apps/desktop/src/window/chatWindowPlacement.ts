import type { DesktopChatRef } from "@t3tools/contracts";

export const DEFAULT_CHAT_WINDOW_SIZE = { width: 760, height: 860 } as const;
export const MIN_CHAT_WINDOW_SIZE = { width: 420, height: 480 } as const;
/** How far the next window moves away from one already standing in its place. */
const CASCADE_STEP = 28;

export interface ScreenArea {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));

function overlap(a: ScreenArea, b: ScreenArea): number {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width > 0 && height > 0 ? width * height : 0;
}

/** Whether a saved window can be used on a screen as it is: it may hang over an edge, but not far. */
export function windowUsableOnDisplay(
  windowBounds: ScreenArea,
  displayBounds: ScreenArea,
): boolean {
  const middleX = windowBounds.x + windowBounds.width / 2;
  const middleY = windowBounds.y + windowBounds.height / 2;
  return (
    windowBounds.width <= displayBounds.width &&
    windowBounds.height <= displayBounds.height &&
    windowBounds.y >= displayBounds.y &&
    middleX >= displayBounds.x &&
    middleX <= displayBounds.x + displayBounds.width &&
    middleY <= displayBounds.y + displayBounds.height
  );
}

function fitInto(bounds: ScreenArea, screen: ScreenArea): ScreenArea {
  // A screen smaller than the smallest window still gets the smallest window.
  const width = Math.max(MIN_CHAT_WINDOW_SIZE.width, Math.min(bounds.width, screen.width));
  const height = Math.max(MIN_CHAT_WINDOW_SIZE.height, Math.min(bounds.height, screen.height));
  return {
    width,
    height,
    x: clamp(bounds.x, screen.x, Math.max(screen.x, screen.x + screen.width - width)),
    y: clamp(bounds.y, screen.y, Math.max(screen.y, screen.y + screen.height - height)),
  };
}

/** The saved place while it can be reached; otherwise the nearest place that is on a screen. */
export function restoreChatWindowBounds(
  saved: ScreenArea,
  screens: ReadonlyArray<ScreenArea>,
): ScreenArea {
  const first = screens[0];
  if (!first || screens.some((screen) => windowUsableOnDisplay(saved, screen))) return saved;
  // Keep an intentionally wide window spanning neighboring displays.
  if (
    screens.length > 1 &&
    screens.reduce((area, screen) => area + overlap(saved, screen), 0) >= saved.width * saved.height
  )
    return saved;
  const nearest = screens.reduce(
    (best, screen) => (overlap(saved, screen) > overlap(saved, best) ? screen : best),
    first,
  );
  return fitInto(saved, nearest);
}

/**
 * Where a new chat window goes: the size and place the last one had, or the default size in the
 * middle of `home` (the main window's screen), stepping away from windows already there.
 */
export function placeNewChatWindow(input: {
  readonly last: ScreenArea | null;
  readonly home: ScreenArea | null;
  readonly screens: ReadonlyArray<ScreenArea>;
  readonly occupied: ReadonlyArray<ScreenArea>;
}): ScreenArea | typeof DEFAULT_CHAT_WINDOW_SIZE {
  const home = input.home ?? input.screens[0];
  if (home === undefined) return input.last ?? DEFAULT_CHAT_WINDOW_SIZE;
  const start =
    input.last === null
      ? fitInto(
          {
            ...DEFAULT_CHAT_WINDOW_SIZE,
            x: Math.round(home.x + (home.width - DEFAULT_CHAT_WINDOW_SIZE.width) / 2),
            y: Math.round(home.y + (home.height - DEFAULT_CHAT_WINDOW_SIZE.height) / 2),
          },
          home,
        )
      : restoreChatWindowBounds(input.last, input.screens);
  const taken = (bounds: ScreenArea) =>
    input.occupied.some(
      (other) =>
        Math.abs(other.x - bounds.x) < CASCADE_STEP / 2 &&
        Math.abs(other.y - bounds.y) < CASCADE_STEP / 2,
    );
  if (!taken(start)) return start;
  // Reverse at the bottom/right edge. On a short screen even the default
  // height fills the available space, so allow a horizontal step alone.
  for (let step = 1; step <= input.occupied.length; step += 1) {
    const distance = step * CASCADE_STEP;
    for (const [dx, dy] of [
      [distance, distance],
      [-distance, -distance],
      [distance, 0],
      [-distance, 0],
      [0, distance],
      [0, -distance],
    ] as const) {
      const next = { ...start, x: start.x + dx, y: start.y + dy };
      if (
        input.screens.some((screen) => overlap(next, screen) === next.width * next.height) &&
        !taken(next)
      )
        return next;
    }
  }
  return start;
}

const MAX_ID_LENGTH = 256;
const MAX_PATH_LENGTH = 2_048;

export function sameChat(left: DesktopChatRef, right: DesktopChatRef): boolean {
  return left.environmentId === right.environmentId && left.threadId === right.threadId;
}

export function isChatRef(chat: DesktopChatRef): boolean {
  return [chat.environmentId, chat.threadId].every(
    (id) => id.length > 0 && id.length <= MAX_ID_LENGTH && id.trim() === id,
  );
}

/** The page a chat window loads: the app itself, at the chat's own address. */
export function chatWindowUrl(applicationUrl: string, chat: DesktopChatRef): string {
  return `${applicationUrl}#/${encodeURIComponent(chat.environmentId)}/${encodeURIComponent(chat.threadId)}`;
}

/** First segments of two-part app addresses that are not chats. */
const NOT_CHATS = new Set(["draft", "settings", "projects", "terminal", "workflows"]);

/** The chat a window's address names, or null on any other page. */
export function chatFromWindowUrl(url: string): DesktopChatRef | null {
  try {
    const path = new URL(url).hash.slice(1).split("?")[0] ?? "";
    const parts = path.split("/").filter((part) => part.length > 0);
    if (parts.length !== 2 || NOT_CHATS.has(parts[0]!)) return null;
    const chat = {
      environmentId: decodeURIComponent(parts[0]!),
      threadId: decodeURIComponent(parts[1]!),
    };
    return isChatRef(chat) ? chat : null;
  } catch {
    return null;
  }
}

/** An address inside the app, as opposed to anything that could leave it. */
export function isInAppPath(path: string): boolean {
  return (
    path.startsWith("/") &&
    !path.startsWith("//") &&
    !path.startsWith("/\\") &&
    // oxlint-disable-next-line no-control-regex -- reject control characters in navigation paths.
    !/[\u0000-\u001f\u007f]/.test(path) &&
    path.length <= MAX_PATH_LENGTH
  );
}
