import type { StoreApi } from "zustand";

import { forgetDiffFolders } from "./diffFolders";
import { useDiffPanelStore } from "../diffPanelStore";
import { usePreviewMiniPlayerStore } from "../previewMiniPlayerStore";
import { useRightPanelStore } from "../rightPanelStore";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { useUiStateStore } from "../uiStateStore";

/** What each chat has an entry of its own for in the window's storage: this and the chat's key. */
export const CHAT_PANEL_WIDTH = "t3code:preview-panel-width:";
export const CHAT_ICLOUD_NOTICE = "sshcode:icloud-notice:";

function forgetOwnEntries(isGone: (threadKey: string) => boolean): void {
  try {
    for (const name of Object.keys(window.localStorage)) {
      const kind = [CHAT_PANEL_WIDTH, CHAT_ICLOUD_NOTICE].find((start) => name.startsWith(start));
      // A chat's own window has its own width.
      if (kind && isGone(name.slice(kind.length).replace(/:chat-window$/, "")))
        window.localStorage.removeItem(name);
    }
  } catch {
    // Without storage nothing was kept.
  }
}

type RecordKeys<State> = {
  [Key in keyof State]: State[Key] extends Record<string, unknown> ? Key : never;
}[keyof State];

/** One write for all chats that go, and none when a store knows nothing of them: each saves it all. */
function forget<State extends object>(
  store: Pick<StoreApi<State>, "getState" | "setState">,
  recordsByChat: ReadonlyArray<RecordKeys<State>>,
  isGone: (threadKey: string) => boolean,
): void {
  const state = store.getState();
  const left = recordsByChat.flatMap((name) => {
    const entries = Object.entries(state[name] as Record<string, unknown>);
    const kept = entries.filter(([threadKey]) => !isGone(threadKey));
    return kept.length === entries.length ? [] : [[name, Object.fromEntries(kept)] as const];
  });
  if (left.length > 0) store.setState(Object.fromEntries(left) as unknown as Partial<State>);
}

/**
 * How the panels, terminal tabs and file lists of chats that are gone were arranged. Nothing
 * shows it any more, and it would stay saved for good.
 */
export function forgetChatPanels(isGone: (threadKey: string) => boolean): void {
  forget(
    useRightPanelStore,
    [
      "byThreadKey",
      "threadPanelVisibilityByThreadKey",
      "viewedSurfaceIdsByThreadKey",
      "userActionRevisionByThreadKey",
      "closeRevisionByThreadKey",
    ],
    isGone,
  );
  forgetDiffFolders((key) => key.startsWith("diff:") && isGone(key.slice("diff:".length)));
  forget(
    useDiffPanelStore,
    ["byThreadKey", "branchBaseRefByThreadKey", "reviewedByThreadKey"],
    isGone,
  );
  forget(
    useTerminalUiStateStore,
    ["terminalUiStateByThreadKey", "suppressedTerminalIdsByThreadKey"],
    isGone,
  );
  forget(usePreviewMiniPlayerStore, ["byThreadKey"], isGone);
  forget(useUiStateStore, ["threadLastVisitedAtById", "threadChangedFilesExpandedById"], isGone);
  forgetOwnEntries(isGone);
}
