/** Width the root header keeps free at its trailing edge for Settings and Search. */
const TRAILING_BUTTONS_WIDTH = 160;
/** One more header button, such as Recent searches: its 40 pt plus the gap to the next. */
const EXTRA_BUTTON_WIDTH = 56;

/**
 * The widest the root header's title may be. The title is a pressable view, so where it
 * reaches under a trailing button it takes that button's taps: every button beyond
 * Settings and Search must narrow it.
 */
export function workspaceTitleMaxWidth(
  width: number,
  extraTrailingButtons: number,
  horizontalInset = 0,
): number {
  return Math.max(
    0,
    width - horizontalInset - TRAILING_BUTTONS_WIDTH - extraTrailingButtons * EXTRA_BUTTON_WIDTH,
  );
}
