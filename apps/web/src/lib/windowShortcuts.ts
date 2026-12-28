import type { KeybindingCommand, ResolvedKeybindingsConfig } from "@t3tools/contracts";
import { dismissCommandPalette, isCommandPaletteOpen } from "../commandPaletteBus";
import { isConfirmDialogActive } from "../confirmDialog";
import {
  isShortcutTaken,
  resolveWindowShortcutCommand,
  type ShortcutMatchContext,
} from "../keybindings";

/** Pickers keep typing to themselves, but New chat still works in their search fields.
 * Other shortcuts wait for the focused control, including native editor Undo. */
export function listenForWindowShortcuts(
  keybindings: ResolvedKeybindingsConfig,
  readContext: (event: KeyboardEvent) => Partial<ShortcutMatchContext>,
  handle: (event: KeyboardEvent, command: KeybindingCommand | null) => void,
) {
  const onKeyDown = (event: KeyboardEvent, capture = false) => {
    if (isShortcutTaken(event) || event.isComposing || event.keyCode === 229) return;
    const command = resolveWindowShortcutCommand(event, keybindings, {
      readContext: () => readContext(event),
    });
    if (command === null && event.key !== "Escape") return;
    const newChat =
      command === "chat.new" || command === "chat.newLocal" || command === "chat.newWithoutProject";
    if (capture && !newChat) return;
    if (event.target instanceof Element && event.target.closest("[data-keybinding-capture]"))
      return;
    if (newChat) {
      if (isConfirmDialogActive()) return;
      if (isCommandPaletteOpen()) {
        if (!event.metaKey && !event.ctrlKey && event.key.length === 1) return;
        if (!event.repeat) dismissCommandPalette();
      }
    } else if (isCommandPaletteOpen()) return;
    handle(event, command);
  };
  const onCapture = (event: KeyboardEvent) => {
    if (!(event.metaKey || event.ctrlKey) || !(event.target instanceof Element)) return;
    if (event.target.closest('[role="dialog"], [data-slot$="popup"]')) onKeyDown(event, true);
  };
  window.addEventListener("keydown", onCapture, true);
  window.addEventListener("keydown", onKeyDown);
  return () => {
    window.removeEventListener("keydown", onCapture, true);
    window.removeEventListener("keydown", onKeyDown);
  };
}
