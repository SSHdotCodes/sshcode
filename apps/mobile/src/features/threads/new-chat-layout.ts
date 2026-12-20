/** Top inset of the hero's scroll content under the sheet's see-through header (`ios:pt-[72px]`). */
const HERO_TOP_INSET = 72;
/** Below this the mascot is unreadable, so it leaves instead. */
const SMALLEST_HERO_MASCOT = 44;
/** The hero's `gap-2`, which goes away with the mascot. */
export const HERO_GAP = 8;

/** The scratch hero's height without its mascot, the same whether the mascot shows or not. */
export const scratchHeroTextHeight = (heroHeight: number, heroSize: number) =>
  Math.ceil(heroSize > 0 ? heroHeight - heroSize : heroHeight + HERO_GAP);

export function resolveNewChatLayout(input: {
  readonly platform: string;
  readonly windowHeight: number;
  readonly showsDashboard: boolean;
  readonly fontScale?: number;
  readonly composerTop?: number | null;
  readonly isProjectDraft?: boolean;
  /** Measured height of the scratch hero without its mascot: heading, computer row and gaps. */
  readonly scratchHeroTextHeight?: number | null;
}) {
  const ios = input.platform === "ios";
  const compactNewChatLayout = ios && input.windowHeight < 740;
  const restingHeroHeight =
    ios && input.composerTop != null ? Math.max(0, input.composerTop - 12) : null;
  // The project prompt spans two lines and needs room for the machine below it.
  const compactProjectHero =
    input.isProjectDraft === true &&
    (compactNewChatLayout || (restingHeroHeight !== null && restingHeroHeight < 316));
  const compactProjectMascotSize =
    (input.fontScale ?? 1) >= 1.25 || (restingHeroHeight !== null && restingHeroHeight < 250)
      ? 0
      : 60;
  const baseHeroSize = compactNewChatLayout ? 70 : 96;
  // The computer row under the heading must never slide behind the composer. A taller composer
  // (a note above its controls, larger text) leaves less room, and the mascot gives way first.
  const heroRoom =
    input.showsDashboard &&
    input.isProjectDraft !== true &&
    restingHeroHeight !== null &&
    input.scratchHeroTextHeight != null
      ? Math.floor(restingHeroHeight - HERO_TOP_INSET - input.scratchHeroTextHeight)
      : null;
  const scratchHeroSize =
    heroRoom === null || heroRoom >= baseHeroSize
      ? baseHeroSize
      : heroRoom >= SMALLEST_HERO_MASCOT
        ? heroRoom
        : 0;
  return {
    compactNewChatLayout,
    compactDashboard: input.showsDashboard && compactNewChatLayout,
    compactProjectHero,
    composerPaddingTop: compactNewChatLayout ? 12 : 14,
    heroSize: compactProjectHero ? compactProjectMascotSize : scratchHeroSize,
    heroViewportHeight: input.showsDashboard ? restingHeroHeight : null,
  };
}

/**
 * The band the composer dock paints across the column behind its card. Over the iOS cloud it
 * paints none, keyboard open or closed: only the card keeps its own fill, and the resting cloud
 * shows behind it down to the keyboard. Android's sheet covers the cloud, so there the dock still
 * hides the hero behind it while the cards are away.
 */
export function composerDockFill(input: {
  readonly platform: string;
  readonly showsBackdrop: boolean;
  readonly showsDashboard: boolean;
}) {
  if (input.platform === "android") return input.showsDashboard ? null : "bg-sheet-solid";
  return input.showsBackdrop ? null : "bg-sheet";
}
