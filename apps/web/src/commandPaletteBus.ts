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
  readonly open?: "add-project" | "new-thread-in" | "pinned-messages";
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

let openMarkers = 0;

/** The host covers lazy loading, the mounted popup covers its closing animation. */
export function useCommandPalettePopupMount(active = true): void {
  useLayoutEffect(() => {
    if (!active) return;
    openMarkers += 1;
    return () => {
      openMarkers -= 1;
    };
  }, [active]);
}

/** True while the palette owns the keyboard, including loading and closing. */
export function isCommandPaletteOpen(): boolean {
  return openMarkers > 0;
}
