const PENDING_USER_INPUT_MAX_HEIGHT = 560;
const PENDING_USER_INPUT_MIN_HEIGHT = 160;
const PENDING_USER_INPUT_VERTICAL_GAP = 12;
/** Space above the question dock that the floating controls also clear. */
export const DOCK_FADE_CLEARANCE = 8;

/**
 * One clock for the questionnaire expand/collapse choreography: the card's
 * enter/exit and the feed-inset glide must share it or they visibly drift.
 * Sized for the near-full-height slide (the card travels its own height),
 * in the same class as the iOS keyboard's ~250ms.
 */
export const USER_INPUT_TOGGLE_DURATION_MS = 220;

export function derivePendingUserInputMaxHeight(input: {
  readonly windowHeight: number;
  readonly keyboardHeight: number;
  readonly navigationHeaderHeight: number;
  readonly composerOverlapHeight: number;
  readonly floatingControlHeight?: number;
}): number {
  "worklet";
  const availableHeight =
    input.windowHeight -
    Math.max(0, input.keyboardHeight) -
    Math.max(0, input.navigationHeaderHeight) -
    Math.max(0, input.composerOverlapHeight) -
    (input.floatingControlHeight ? input.floatingControlHeight + DOCK_FADE_CLEARANCE : 0) -
    PENDING_USER_INPUT_VERTICAL_GAP;

  return Math.min(
    PENDING_USER_INPUT_MAX_HEIGHT,
    Math.max(PENDING_USER_INPUT_MIN_HEIGHT, availableHeight),
  );
}

/**
 * A blocking question (a harness callback the run waits on) takes the
 * composer's place. An async one, answered by message while the agent keeps
 * working (`ask_user`, Codex's async questions), sits above the composer and
 * leaves it usable.
 */
/**
 * Vertical padding and the two gaps around the scrolling questions.
 * Mobile's rem is 14px: `p-4` is 1rem and `gap-2.5` is 0.625rem.
 */
export const QUESTION_CARD_VERTICAL_CHROME = 14 * 2 + 14 * 0.625 * 2;

/**
 * Height left for the question list once the header and send button are pinned.
 * The list has to be a real scroll viewport: a max height on the card alone
 * clips the custom answer under the keyboard instead of scrolling it up.
 */
export function questionScrollMaxHeight(input: {
  readonly cardMaxHeight: number;
  readonly headerHeight: number;
  readonly footerHeight: number;
}): number {
  "worklet";
  return Math.max(
    0,
    input.cardMaxHeight -
      QUESTION_CARD_VERTICAL_CHROME -
      Math.max(0, input.headerHeight) -
      Math.max(0, input.footerHeight),
  );
}

export function userInputOwnsComposer(
  pendingUserInput: { readonly responseMode?: "message" } | null | undefined,
): boolean {
  return pendingUserInput != null && pendingUserInput.responseMode !== "message";
}

/** Below this window width a card of exactly three picture options still uses two columns. */
const QUESTION_TILE_THREE_COLUMN_MIN_WIDTH = 600;

/** Columns for picture options: two at phone width, three for exactly three on a wide screen. */
export function questionTileColumns(input: {
  readonly optionCount: number;
  readonly windowWidth: number;
}): number {
  return input.optionCount === 3 && input.windowWidth >= QUESTION_TILE_THREE_COLUMN_MIN_WIDTH
    ? 3
    : 2;
}

/**
 * Splits picture options into rows of `columns`. A short last row reports how many columns
 * it leaves empty, so a spacer keeps its tiles as wide as the rest instead of stretching.
 */
export function questionTileRows<Item>(
  items: ReadonlyArray<Item>,
  columns: number,
): ReadonlyArray<{ readonly items: ReadonlyArray<Item>; readonly emptyColumns: number }> {
  const rows: Array<{ items: ReadonlyArray<Item>; emptyColumns: number }> = [];
  for (let start = 0; start < items.length; start += columns) {
    const row = items.slice(start, start + columns);
    rows.push({ items: row, emptyColumns: columns - row.length });
  }
  return rows;
}

const RECOMMENDED_SUFFIX = /\s*\(Recommended\)\s*$/i;

/**
 * An option label without the agent's "(Recommended)" mark; the card shows the mark as a tag
 * beside the label instead, as the Mac's question card does. A label that is only the mark
 * stays as it is.
 */
export function splitRecommendedOptionLabel(label: string): {
  readonly text: string;
  readonly recommended: boolean;
} {
  if (!RECOMMENDED_SUFFIX.test(label)) return { text: label, recommended: false };
  const text = label.replace(RECOMMENDED_SUFFIX, "").trim();
  return text.length > 0 ? { text, recommended: true } : { text: label, recommended: false };
}

/** The line under a question that takes several answers, in the Mac's words. */
export function multiSelectHint(allowCustomAnswer: boolean | undefined): string {
  return allowCustomAnswer === false
    ? "Select one or more options."
    : "Select one or more options. You can add your own words below too.";
}
