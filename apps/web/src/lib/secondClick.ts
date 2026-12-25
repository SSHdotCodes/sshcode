import type { MouseEvent } from "react";

/**
 * For the `onClickCapture` of a list whose buttons take their row away. The next row moves under
 * the pointer at once, so without this the second half of a double click acts on that one too.
 * Key presses and slow clicks have a `detail` of 0 or 1 and go through.
 */
export function ignoreSecondClick(event: MouseEvent): void {
  if (event.detail > 1) event.stopPropagation();
}
