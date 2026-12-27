import type { DesktopBridge } from "@t3tools/contracts";

/**
 * Edit > Undo and Edit > Redo of the Mac menu bar, picked with the mouse. Rich editors keep a
 * history of their own and listen for the browser's request to use it, but Chromium only sends
 * that for edits it made itself: a pasted picture could not be undone, and nothing ever redone.
 */
export function installDesktopEditHistory(
  bridge: Pick<DesktopBridge, "onMenuAction"> | undefined,
): (() => void) | undefined {
  return bridge?.onMenuAction((action) => {
    if (action !== "undo" && action !== "redo") return;
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused.isContentEditable) {
      const handled = !focused.dispatchEvent(
        new InputEvent("beforeinput", {
          inputType: action === "undo" ? "historyUndo" : "historyRedo",
          bubbles: true,
          cancelable: true,
        }),
      );
      if (handled) return;
    }
    document.execCommand(action);
  });
}
