export const COMPOSER_FOOTER_COMPACT_BREAKPOINT_PX = 620;
export const COMPOSER_FOOTER_WIDE_ACTIONS_COMPACT_BREAKPOINT_PX = 780;
const RESTING_COMPOSER_IMAGE_THUMBNAIL_LIMIT = 3;

export function getRestingComposerImagePreviewCounts(imageCount: number): {
  visibleCount: number;
  overflowCount: number;
} {
  const visibleCount = Math.min(imageCount, RESTING_COMPOSER_IMAGE_THUMBNAIL_LIMIT);
  return {
    visibleCount,
    overflowCount: Math.max(0, imageCount - visibleCount),
  };
}

export function shouldUseCompactComposerFooter(
  width: number | null,
  options?: { hasWideActions?: boolean },
): boolean {
  const breakpoint = options?.hasWideActions
    ? COMPOSER_FOOTER_WIDE_ACTIONS_COMPACT_BREAKPOINT_PX
    : COMPOSER_FOOTER_COMPACT_BREAKPOINT_PX;
  return width !== null && width < breakpoint;
}

export function shouldUseRestingComposerLayout(input: {
  isExistingThread: boolean;
  isMobileViewport: boolean;
  isScrollCollapsed: boolean;
  hasExpandedChrome: boolean;
  hasMultilinePrompt: boolean;
  /** Whether the timeline has more content than fits above the composer. */
  timelineOverflows: boolean;
}): boolean {
  // Multiline drafts stay readable. Resting only clamps a single prompt
  // line and overlays its actions; non-image attachment and context
  // rows keep their natural height above it while image previews move inline.
  // Banners and the tasks badge dock above the surface, so they are absent
  // too. The context strip is optional: collapsed controls use it when
  // present and otherwise occupy a compact row inside the composer.
  //
  // Only a timeline scroll rests the composer: the user asked for it with the
  // gesture, and it lifts on the next composer interaction. Losing focus never
  // rests it, so clicking a message, copying output, or selecting text for a
  // citation leaves the composer where it was.
  //
  // Resting exists to give reading space back to the timeline. A thread that
  // fits above the composer has nothing to reclaim, so it stays expanded and
  // never shows the collapsed row that a fresh thread would otherwise open on.
  return (
    input.isExistingThread &&
    !input.isMobileViewport &&
    input.timelineOverflows &&
    input.isScrollCollapsed &&
    !input.hasMultilinePrompt &&
    !input.hasExpandedChrome
  );
}

/**
 * How much taller the empty expanded composer is than its resting row on
 * desktop widths, from the layout classes in ChatComposer: the body loses
 * 8px of top padding, the prompt clamps from min-h-17.5 (70px) to 32px, and
 * the 48px footer leaves flow.
 */
export const COMPOSER_RESTING_EXPANSION_MIN_PX = 94;

/**
 * The space the timeline reserves at its end for the composer overlay.
 *
 * The overlay is measured live, but a resting composer is much shorter than
 * an expanded one. Reserving only the resting height lets a scroll to the end
 * land flush against the short composer, and the expansion that follows then
 * covers the last rows because the timeline never moves for footer growth.
 * While resting, keep the measured expanded height. Estimate the empty
 * expansion only before that measurement exists: strip mounting can otherwise
 * inflate the estimate mid-transition and move the timeline. An expanded
 * measurement is authoritative and may shrink the reservation.
 */
export function resolveComposerTimelineInset(input: {
  currentInset: number;
  overlayHeight: number;
  isResting: boolean;
  restingOnlyHeight?: number;
}): number {
  return input.isResting
    ? Math.max(
        input.currentInset,
        input.overlayHeight +
          (input.currentInset === 0
            ? COMPOSER_RESTING_EXPANSION_MIN_PX - (input.restingOnlyHeight ?? 0)
            : 0),
      )
    : input.overlayHeight;
}

/**
 * Whether the overlay's composer is resting. Only a mounted composer can be:
 * a status bar in its place (a native subagent thread) never is, even if the
 * composer it replaced last reported resting.
 */
export function overlayComposerIsResting(input: {
  composerMounted: boolean;
  composerReportedResting: boolean;
}): boolean {
  return input.composerMounted && input.composerReportedResting;
}

export function shouldAnimateComposerRestingTransition(input: {
  hasCompletedInitialLayout: boolean;
  stateChanged: boolean;
  hasInterruptedAnimation: boolean;
}): boolean {
  return input.hasCompletedInitialLayout && (input.stateChanged || input.hasInterruptedAnimation);
}

export function shouldUseCompactComposerPrimaryActions(
  width: number | null,
  options?: { hasWideActions?: boolean },
): boolean {
  if (!options?.hasWideActions) {
    return false;
  }
  return width !== null && width < COMPOSER_FOOTER_WIDE_ACTIONS_COMPACT_BREAKPOINT_PX;
}

export interface ComposerControlBlockSpec {
  readonly id: string;
  /**
   * Order in which this block collapses its label to icon-only. Lower numbers give way first.
   */
  readonly iconOnlyPriority?: number;
  /**
   * Order in which this block hides from the inline toolbar. Lower numbers give way first.
   */
  readonly hidePriority?: number;
  /**
   * When true, this block never moves into the `…` overflow menu. Its label only collapses
   * after the flexible model picker shrinks to its minimum readable width.
   */
  readonly neverOverflow?: boolean;
  /**
   * Block id that absorbs this block's control when hidden while that target block remains
   * visible, avoiding an unnecessary `…` overflow button.
   */
  readonly absorbedByBlockId?: string;
}

export interface RestingComposerControlsMeasurement {
  gap: number;
  naturalFixedWidth: number;
  minimumFixedWidth: number;
  blockWidths: readonly number[];
  overflowWidth: number;
  iconOnlyBlockWidths?: readonly number[];
  blockSpecs?: readonly ComposerControlBlockSpec[];
}

export interface RestingComposerControlsLayout {
  hiddenCount: number;
  iconOnlyCount?: number;
  visible: boolean;
  hiddenBlockIds?: readonly string[];
  iconOnlyBlockIds?: readonly string[];
  showOverflow?: boolean;
  step?: number;
}

function restingComposerControlsWidth(
  input: RestingComposerControlsMeasurement,
  hiddenCount: number,
  fixedWidth = input.naturalFixedWidth,
  iconOnlyCount = 0,
): number {
  const { blockWidths, gap } = input;
  const visibleCount = blockWidths.length - hiddenCount;
  return (
    fixedWidth +
    blockWidths
      .slice(0, visibleCount)
      .reduce(
        (sum, width, index) =>
          sum +
          (index >= blockWidths.length - iconOnlyCount
            ? (input.iconOnlyBlockWidths?.[index] ?? width)
            : width),
        0,
      ) +
    (hiddenCount > 0 ? input.overflowWidth : 0) +
    gap * (visibleCount + (hiddenCount > 0 ? 1 : 0))
  );
}

/**
 * The width the resting controls take with nothing moved into overflow.
 *
 * The context strip reserves this much for the composer before deciding
 * whether its own labels may expand. Judging against the currently visible
 * controls instead lets the strip expand into space the composer just gave
 * up, which shrinks the host, hides the controls again, and repeats.
 */
export function resolveRestingComposerControlsNaturalWidth(
  input: RestingComposerControlsMeasurement,
): number {
  return restingComposerControlsWidth(input, 0);
}

/**
 * Fit footer controls using natural widths: remove trailing labels first,
 * then move trailing blocks into overflow. Resting and expanded share this
 * decision, including the slack needed to safely restore controls.
 *
 * Trailing blocks compact before the model picker shrinks. Once they are all in
 * the overflow menu, the picker may contract to its minimum readable width;
 * below that the whole cluster hides rather than clipping.
 */
const RESTING_CONTROLS_SLACK_PX = 1;

interface BlockCompactionAction {
  readonly kind: "iconOnly" | "hide";
  readonly index: number;
  readonly priority: number;
  readonly afterMinimumFixed: boolean;
}

function buildCompactionActions(
  specs: readonly ComposerControlBlockSpec[],
  blockWidths: readonly number[],
  iconOnlyBlockWidths?: readonly number[],
): {
  normal: readonly BlockCompactionAction[];
  afterMinimumFixed: readonly BlockCompactionAction[];
} {
  const normal: BlockCompactionAction[] = [];
  const afterMinimumFixed: BlockCompactionAction[] = [];
  for (let index = 0; index < specs.length; index += 1) {
    const spec = specs[index]!;
    const hasCollapsibleLabel =
      iconOnlyBlockWidths !== undefined &&
      (iconOnlyBlockWidths[index] ?? blockWidths[index]!) < blockWidths[index]!;
    if (spec.iconOnlyPriority !== undefined && hasCollapsibleLabel) {
      const action: BlockCompactionAction = {
        kind: "iconOnly",
        index,
        priority: spec.iconOnlyPriority,
        afterMinimumFixed: spec.neverOverflow === true,
      };
      if (action.afterMinimumFixed) {
        afterMinimumFixed.push(action);
      } else {
        normal.push(action);
      }
    }
    if (spec.neverOverflow !== true && spec.hidePriority !== undefined) {
      normal.push({
        kind: "hide",
        index,
        priority: spec.hidePriority,
        afterMinimumFixed: false,
      });
    }
  }
  const byPriority = (left: BlockCompactionAction, right: BlockCompactionAction) =>
    left.priority - right.priority || right.index - left.index;
  normal.sort(byPriority);
  afterMinimumFixed.sort(byPriority);
  return { normal, afterMinimumFixed };
}

function evaluateSpecState(
  input: RestingComposerControlsMeasurement,
  specs: readonly ComposerControlBlockSpec[],
  actions: readonly BlockCompactionAction[],
  appliedCount: number,
  fixedWidth: number,
): {
  width: number;
  hiddenIndices: ReadonlySet<number>;
  iconOnlyIndices: ReadonlySet<number>;
  showOverflow: boolean;
} {
  const hiddenIndices = new Set<number>();
  const iconOnlyIndices = new Set<number>();
  for (let i = 0; i < appliedCount; i += 1) {
    const action = actions[i]!;
    if (action.kind === "hide") {
      hiddenIndices.add(action.index);
    } else {
      iconOnlyIndices.add(action.index);
    }
  }
  let showOverflow = false;
  for (const hiddenIndex of hiddenIndices) {
    const absorberId = specs[hiddenIndex]?.absorbedByBlockId;
    if (!absorberId) {
      showOverflow = true;
      break;
    }
    const absorberIndex = specs.findIndex((spec) => spec.id === absorberId);
    if (absorberIndex === -1 || hiddenIndices.has(absorberIndex)) {
      showOverflow = true;
      break;
    }
  }
  let visibleCount = 0;
  let blocksWidth = 0;
  for (let i = 0; i < input.blockWidths.length; i += 1) {
    if (hiddenIndices.has(i)) continue;
    visibleCount += 1;
    blocksWidth += iconOnlyIndices.has(i)
      ? (input.iconOnlyBlockWidths?.[i] ?? input.blockWidths[i]!)
      : input.blockWidths[i]!;
  }
  const width =
    fixedWidth +
    blocksWidth +
    (showOverflow ? input.overflowWidth : 0) +
    input.gap * (visibleCount + (showOverflow ? 1 : 0));
  return { width, hiddenIndices, iconOnlyIndices, showOverflow };
}

export function resolveRestingComposerControlsLayout(
  input: RestingComposerControlsMeasurement & {
    hostWidth: number;
    previous?: RestingComposerControlsLayout;
  },
): RestingComposerControlsLayout {
  const { blockWidths, blockSpecs, hostWidth, previous } = input;
  if (blockSpecs && blockSpecs.length === blockWidths.length) {
    const { normal, afterMinimumFixed } = buildCompactionActions(
      blockSpecs,
      blockWidths,
      input.iconOnlyBlockWidths,
    );
    const allActions = [...normal, ...afterMinimumFixed];
    const previousStep = previous?.step ?? 0;
    let step = 0;
    while (
      step < normal.length &&
      evaluateSpecState(input, blockSpecs, allActions, step, input.naturalFixedWidth).width >
        hostWidth - (step < previousStep ? RESTING_CONTROLS_SLACK_PX : 0)
    ) {
      step += 1;
    }
    while (
      step < allActions.length &&
      evaluateSpecState(input, blockSpecs, allActions, step, input.minimumFixedWidth).width >
        hostWidth - (step < previousStep ? RESTING_CONTROLS_SLACK_PX : 0)
    ) {
      step += 1;
    }
    const finalState = evaluateSpecState(
      input,
      blockSpecs,
      allActions,
      step,
      input.minimumFixedWidth,
    );
    const visible =
      previous && !previous.visible
        ? finalState.width <= hostWidth - RESTING_CONTROLS_SLACK_PX
        : finalState.width <= hostWidth;
    const hiddenBlockIds = blockSpecs
      .filter((_, index) => finalState.hiddenIndices.has(index))
      .map((spec) => spec.id);
    const iconOnlyBlockIds = blockSpecs
      .filter((_, index) => finalState.iconOnlyIndices.has(index))
      .map((spec) => spec.id);
    return {
      hiddenCount: hiddenBlockIds.length,
      ...(input.iconOnlyBlockWidths ? { iconOnlyCount: iconOnlyBlockIds.length } : {}),
      visible,
      hiddenBlockIds,
      iconOnlyBlockIds,
      showOverflow: finalState.showOverflow,
      step,
    };
  }
  const iconSteps = input.iconOnlyBlockWidths ? blockWidths.length : 0;
  const previousStep = previous
    ? previous.hiddenCount > 0
      ? iconSteps + Math.min(previous.hiddenCount, blockWidths.length)
      : Math.min(previous.iconOnlyCount ?? 0, iconSteps)
    : 0;
  let step = 0;
  const widthAtStep = (candidate: number, fixedWidth = input.naturalFixedWidth) =>
    restingComposerControlsWidth(
      input,
      Math.max(0, candidate - iconSteps),
      fixedWidth,
      Math.min(candidate, iconSteps),
    );
  // Promotions need a pixel of slack: recovering a flexible picker's natural
  // width can jitter by a fraction of a pixel across renders. Demotions are
  // immediate so a threshold cannot clip or flip React between layouts.
  while (
    step < iconSteps + blockWidths.length &&
    widthAtStep(step) > hostWidth - (step < previousStep ? RESTING_CONTROLS_SLACK_PX : 0)
  ) {
    step += 1;
  }
  const hiddenCount = Math.max(0, step - iconSteps);
  const iconOnlyCount = Math.min(step, iconSteps);
  const minimumWidth = widthAtStep(step, input.minimumFixedWidth);
  const visible =
    previous && !previous.visible
      ? minimumWidth <= hostWidth - RESTING_CONTROLS_SLACK_PX
      : minimumWidth <= hostWidth;
  return { hiddenCount, ...(input.iconOnlyBlockWidths ? { iconOnlyCount } : {}), visible };
}

export function resolveScrollToEndClearance(input: {
  overlayHeight: number;
  mainSurfaceTop: number;
  button: { left: number; right: number };
  attachments: ReadonlyArray<{ top: number; left: number; right: number }>;
}): number {
  let contentTop = input.mainSurfaceTop;
  let top = contentTop;
  for (const attachment of input.attachments) {
    contentTop = Math.min(contentTop, attachment.top);
    if (attachment.left < input.button.right && attachment.right > input.button.left) {
      top = Math.min(top, attachment.top);
    }
  }
  return Math.ceil(input.overlayHeight - (top - contentTop));
}
