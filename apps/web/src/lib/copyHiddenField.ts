import type { ClipboardEventHandler } from "react";

/** A deliberate copy of a read-only stand-in should behave like the adjacent Copy button. */
export function copyHiddenField(
  hidden: boolean,
  value: string,
): ClipboardEventHandler<HTMLElement> | undefined {
  if (!hidden) return;
  return (event) => {
    event.preventDefault();
    event.clipboardData.setData("text/plain", value);
  };
}
