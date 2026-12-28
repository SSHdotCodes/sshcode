import type { EnvironmentId, PullRequestLinkedThreadsResult } from "@t3tools/contracts";
import { useLayoutEffect } from "react";

export interface CommandPaletteLinkedThreads {
  readonly environmentId: EnvironmentId;
  readonly threads: PullRequestLinkedThreadsResult["threads"];
}

// Tiny event bus allowing components to programmatically open the command palette
// without owning its React state.
const COMMAND_PALETTE_OPEN_EVENT = "t3code:open-command-palette";

const COMMAND_PALETTE_DISMISS_EVENT = "t3code:dismiss-command-palette";

export function dismissCommandPalette() {
  window.dispatchEvent(new Event(COMMAND_PALETTE_DISMISS_EVENT));
}

export interface CommandPaletteOpenDetail {
  readonly open?: "add-project" | "new-thread-in";
  readonly query?: string;
  readonly linkedThreads?: CommandPaletteLinkedThreads;
}

export function openCommandPalette(detail?: CommandPaletteOpenDetail): void {
  window.dispatchEvent(
    new CustomEvent(COMMAND_PALETTE_OPEN_EVENT, detail ? { detail } : undefined),
  );
}

export function onOpenCommandPalette(
  listener: (detail: CommandPaletteOpenDetail) => void,
  dismiss: () => void,
): () => void {
  const handler = (event: Event) => {
    listener((event as CustomEvent<CommandPaletteOpenDetail>).detail ?? {});
  };
  window.addEventListener(COMMAND_PALETTE_OPEN_EVENT, handler);
  window.addEventListener(COMMAND_PALETTE_DISMISS_EVENT, dismiss);
  return () => {
    window.removeEventListener(COMMAND_PALETTE_OPEN_EVENT, handler);
    window.removeEventListener(COMMAND_PALETTE_DISMISS_EVENT, dismiss);
  };
}

let mountedPopups = 0;

/** Called from inside the popup, so it counts exactly while the popup element is in the DOM. */
export function useCommandPalettePopupMount(): void {
  // Every keydown listener asks whether the popup is on screen; a counter kept at commit time spares them a document query per keystroke.
  useLayoutEffect(() => {
    mountedPopups += 1;
    return () => {
      mountedPopups -= 1;
    };
  }, []);
}

/** True while the palette popup is on screen, including its closing animation. */
export function isCommandPaletteOpen(): boolean {
  return mountedPopups > 0;
}
