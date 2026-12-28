// @effect-diagnostics globalTimers:off - Electron input callbacks run outside an Effect fiber.
import type { ShortcutEventLike } from "@t3tools/shared/keybindings";
import { PREVIEW_SHORTCUT_CHANNEL } from "../ipc/channels.ts";
import { isPageShortcut, shortcutId } from "./GuestProtocol.ts";

const PAGE_WAIT_MS = 350;
// Keep the slot after taking a key so a late reply cannot answer the next identical press.
const STALE_AFTER_MS = 5_000;

interface Press {
  id: string;
  at: number;
  approval: ShortcutEventLike | null;
  timer?: ReturnType<typeof setTimeout>;
}

export function guestShortcut(input: Electron.Input) {
  return {
    key: input.key,
    code: input.code,
    metaKey: input.meta,
    ctrlKey: input.control,
    shiftKey: input.shift,
    altKey: input.alt,
  };
}

/**
 * Electron delivers before-input-event for physical keys, then input-event for
 * every key sent to Chromium (including debugger input). Keep their order even
 * when two identical keys arrive before the page answers the first one. Only a
 * key from the first event can reach the host. The page can veto it, never
 * supply a key or command of its own.
 *
 * Answers come back in the order of the keys, but not every key gets one: the
 * page's focus may move into a frame while a key is on its way, or a crashed
 * page never sees it. An answer therefore names its key, and whatever was sent
 * before that key is forgotten.
 */
export function pageShortcutFallback(
  page: Electron.WebContents,
  tabId: string,
  focused: () => boolean,
) {
  let offered: ShortcutEventLike | null = null;
  const pending: Press[] = [];
  function forget(count: number) {
    for (const press of pending.splice(0, count)) clearTimeout(press.timer);
  }
  function reset() {
    offered = null;
    forget(pending.length);
  }
  function forward(press: Press) {
    const shortcut = press.approval;
    press.approval = null;
    if (
      !shortcut ||
      performance.now() - press.at > STALE_AFTER_MS ||
      page.isDestroyed() ||
      !focused()
    )
      return;
    const host = page.hostWebContents;
    if (host && !host.isDestroyed()) host.send(PREVIEW_SHORTCUT_CHANNEL, tabId, shortcut);
  }
  function sent(_event: Electron.Event, event: Electron.InputEvent) {
    if (event.type !== "rawKeyDown" && event.type !== "keyDown") return;
    const approval = offered;
    offered = null;
    // Electron 44 supplies the same keyboard fields as before-input-event.
    const input = event as Electron.Input;
    const key = guestShortcut(input);
    // CDP can supply only a code. Chromium still sends a trusted keydown
    // with an empty key, so it has a reply of its own.
    if (!isPageShortcut(key) || page.focusedFrame !== page.mainFrame) return;
    // A held key or an agent driving the page takes its place in the line
    // without approval, and a stalled page never builds a backlog.
    const press: Press = {
      id: shortcutId(key),
      at: performance.now(),
      approval: approval?.code === input.code ? approval : null,
    };
    if (press.approval) press.timer = setTimeout(() => forward(press), PAGE_WAIT_MS);
    pending.push(press);
    if (pending.length > 64) forget(1);
  }
  function result(event: Electron.IpcMainEvent, id: unknown, used: unknown) {
    if (event.senderFrame !== page.mainFrame) return;
    const since = performance.now() - STALE_AFTER_MS;
    const index = pending.findIndex((key) => key.id === id && key.at >= since);
    if (index === -1) return;
    const press = pending[index]!;
    forget(index + 1);
    if (used === false) forward(press);
  }
  return {
    reset,
    sent,
    result,
    offer(shortcut: ShortcutEventLike) {
      offered = shortcut;
    },
  };
}
