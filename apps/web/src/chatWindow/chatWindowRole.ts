/**
 * The app can show one chat in a window of its own, with its own page. Most code does not care
 * which window it runs in; this says so for the code that does.
 */

/** Names a browser popup that shows one chat. The name survives reloads of the popup. */
export const CHAT_POPUP_NAME_PREFIX = "sshcode-chat:";

const PENDING_CHAT_POPUPS_KEY = "sshcode:chat-popup-pending:v1";
const CLAIMED_CHAT_POPUP_KEY = "sshcode:chat-popup-claimed:v1";
const PENDING_CHAT_POPUP_TTL_MS = 60_000;
const MAX_PENDING_CHAT_POPUPS = 32;

interface PendingChatPopupEntry {
  readonly name: string;
  readonly expiresAt: number;
}

function readPendingChatPopups(now: number): PendingChatPopupEntry[] {
  try {
    const raw = localStorage.getItem(PENDING_CHAT_POPUPS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is PendingChatPopupEntry =>
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as Record<string, unknown>).name === "string" &&
        typeof (entry as Record<string, unknown>).expiresAt === "number" &&
        (entry as Record<string, number>).expiresAt! > now,
    );
  } catch {
    return [];
  }
}

function writePendingChatPopups(entries: ReadonlyArray<PendingChatPopupEntry>): void {
  try {
    if (entries.length === 0) {
      localStorage.removeItem(PENDING_CHAT_POPUPS_KEY);
    } else {
      localStorage.setItem(
        PENDING_CHAT_POPUPS_KEY,
        JSON.stringify(entries.slice(-MAX_PENDING_CHAT_POPUPS)),
      );
    }
  } catch {
    // Storage unavailable; pop-out falls back to opening as a normal window.
  }
}

/** Records a one-time pop-out name in origin storage before opening the popup window. */
export function registerPendingChatPopup(name: string): void {
  if (!name.startsWith(CHAT_POPUP_NAME_PREFIX)) return;
  const now = Date.now();
  const active = readPendingChatPopups(now).filter((entry) => entry.name !== name);
  active.push({ name, expiresAt: now + PENDING_CHAT_POPUP_TTL_MS });
  writePendingChatPopups(active);
}

/** Removes an unused pending pop-out name when opening the popup was blocked. */
export function cancelPendingChatPopup(name: string): void {
  const now = Date.now();
  const active = readPendingChatPopups(now).filter((entry) => entry.name !== name);
  writePendingChatPopups(active);
}

function consumePendingChatPopup(name: string): boolean {
  const now = Date.now();
  const active = readPendingChatPopups(now);
  const index = active.findIndex((entry) => entry.name === name);
  if (index === -1) {
    writePendingChatPopups(active);
    return false;
  }
  active.splice(index, 1);
  writePendingChatPopups(active);
  return true;
}

const resolvedBrowserRoleByWindow = new WeakMap<object, boolean>();

function resolveBrowserChatWindowRole(): boolean {
  const name = typeof window.name === "string" ? window.name : "";
  if (!name.startsWith(CHAT_POPUP_NAME_PREFIX)) {
    try {
      // A duplicated tab clones sessionStorage without window.name; clear only its own copy.
      if (typeof sessionStorage !== "undefined") {
        sessionStorage.removeItem(CLAIMED_CHAT_POPUP_KEY);
      }
    } catch {
      // Ignore unavailable storage.
    }
    return false;
  }
  try {
    if (typeof sessionStorage === "undefined" || typeof localStorage === "undefined") {
      return false;
    }
    // Reloading an already-claimed pop-out keeps both window.name and its tab-local claim.
    if (sessionStorage.getItem(CLAIMED_CHAT_POPUP_KEY) === name) {
      return true;
    }
    if (!consumePendingChatPopup(name)) {
      return false;
    }
    sessionStorage.setItem(CLAIMED_CHAT_POPUP_KEY, name);
    return true;
  } catch {
    return false;
  }
}

/** Whether this page is a chat's own window and not the main app. Fixed for the page's life. */
export function isChatWindow(): boolean {
  if (typeof window === "undefined") return false;
  if (window.desktopBridge !== undefined) {
    return window.desktopBridge.chatWindow !== undefined;
  }
  const cached = resolvedBrowserRoleByWindow.get(window);
  if (cached !== undefined) return cached;
  const role = resolveBrowserChatWindowRole();
  resolvedBrowserRoleByWindow.set(window, role);
  return role;
}

let unfinished = 0;
let closing = false;

/** Closes this chat window, after the work that was asked to finish first. */
export function closeChatWindow(): void {
  if (unfinished === 0) window.close();
  else closing = true;
}

/** Runs work to its end even when it removes this window's chat, and so closes the window. */
export async function finishBeforeClosing<T>(work: () => Promise<T>): Promise<T> {
  unfinished += 1;
  try {
    return await work();
  } finally {
    unfinished -= 1;
    if (closing && unfinished === 0) window.close();
  }
}
