import type { ScopedThreadRef } from "@t3tools/contracts";

import { RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY } from "../rightPanelLayout";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { useTerminalUiStateStore } from "../terminalUiStateStore";

/** Reveal an existing terminal in the panel that owns it, without opening another PTY. */
export function revealThreadTerminal(threadRef: ScopedThreadRef, terminalId: string) {
  const panels = useRightPanelStore.getState();
  const panel = selectThreadRightPanelState(panels.byThreadKey, threadRef);
  const surface = panel.surfaces.find(
    (surface) => surface.kind === "terminal" && surface.terminalIds.includes(terminalId),
  );
  if (surface) {
    panels.activateTerminal(threadRef, surface.id, terminalId);
    panels.activateSurface(threadRef, surface.id);
    return;
  }
  // A chat can reopen with a sheet or a maximized panel covering the drawer.
  if (panel.isOpen) {
    if (panel.maximized) panels.setMaximized(threadRef, false);
    if (
      typeof window !== "undefined" &&
      window.matchMedia?.(RIGHT_PANEL_INLINE_LAYOUT_MEDIA_QUERY).matches
    ) {
      panels.close(threadRef);
    }
  }
  useTerminalUiStateStore.getState().ensureTerminal(threadRef, terminalId, {
    open: true,
    active: true,
  });
}
