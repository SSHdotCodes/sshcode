import type { MouseEvent as ReactMouseEvent } from "react";

/**
 * For the pill drawn around a bare search input: a press on its icon or edge starts typing there.
 * Without it the press focuses nothing, and what is typed next lands in the chat's message box.
 */
export function focusFieldOnPress(event: ReactMouseEvent<HTMLElement>): void {
  if (event.target instanceof Element && event.target.closest("input, button")) return;
  event.preventDefault();
  event.currentTarget.querySelector("input")?.focus();
}
