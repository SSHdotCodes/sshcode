import { isMacPlatform } from "@t3tools/shared/keybindings";
import { isEditableFocused } from "./editableFocus";

/** After this long without a new field the letters go back to where the cursor still is. */
const GIVE_UP_MS = 4_000;

let stopCurrent: (() => void) | null = null;

/**
 * Keeps what is typed while a new chat opens for that chat: until its composer takes the
 * cursor, letters would go to the chat being left. Call it on the press; the next field to
 * take focus receives them. Call the result when nothing opens after all.
 */
export function carryTypingToNextField(): () => void {
  stopCurrent?.();
  const from = document.activeElement;
  let typed = "";
  const stop = () => {
    if (stopCurrent !== stop) return;
    stopCurrent = null;
    clearTimeout(timer);
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("focusin", onFocusIn, true);
    if (typed !== "") document.execCommand("insertText", false, typed);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const isAltGraph = event.getModifierState?.("AltGraph") === true;
    const isMacOptionChar =
      isMacPlatform(navigator.platform) && event.altKey && !event.metaKey && !event.ctrlKey;
    if (
      event.isComposing ||
      event.keyCode === 229 ||
      (!isAltGraph && !isMacOptionChar && (event.ctrlKey || event.metaKey || event.altKey))
    )
      return;
    if (event.key.length === 1) typed += event.key;
    else if (typed === "" || (event.key !== "Backspace" && event.key !== "Enter")) return;
    else if (event.key === "Backspace") typed = [...typed].slice(0, -1).join("");
    // Enter falls through to here and does nothing: it must not send the chat being left.
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const onFocusIn = (event: FocusEvent) => {
    // The field places its cursor right after taking focus; the letters go in behind that.
    if (event.target !== from && isEditableFocused(event.target)) queueMicrotask(stop);
  };
  const timer = setTimeout(stop, GIVE_UP_MS);
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("focusin", onFocusIn, true);
  stopCurrent = stop;
  return stop;
}
