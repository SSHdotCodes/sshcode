import {
  memo,
  useInsertionEffect,
  useLayoutEffect,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { ScrollArea } from "../ui/scroll-area";
import { cn } from "../../lib/utils";
import { Popover, PopoverPopup, PopoverCreateHandle } from "../ui/popover";
import { selectThreadPanelOpen, useRightPanelStore } from "../../rightPanelStore";
import type { ThreadPanelPresentation } from "../../rightPanelLayout";
import { useChatCanvas } from "./ChatCanvasContext";
import { useKeptChatPaneHidden } from "./KeptChatPane";
import { useSplitChatPane } from "./SplitChatPaneContext";
import {
  resolveThreadDetailsCardDensity,
  resolveThreadDetailsCardLayout,
} from "./threadDetailsCardLayout";
import { PopupPortalRef, usePopupLayout } from "../../lib/popupLayout";
import { observeResize } from "../../lib/observeResize";
import { useElementState } from "../../hooks/useElementState";

// Activity detaches refs on hide. Only a new card gets the entrance animation:
// the same card returning with its chat must already be visible on the first frame.
function rememberCard(card: HTMLElement | null) {
  if (!card) return;
  return () => {
    card.dataset.entered = "";
  };
}

type Density = ReturnType<typeof resolveThreadDetailsCardDensity>;

// Measuring the card and placing it on the canvas can take several passes.
// Only build its contents while open, and keep them when just the position changes.
const CardContents = memo(function CardContents({
  density,
  children,
}: {
  density: Density;
  children: (density: Density) => ReactNode;
}) {
  return children(density);
});

/** One card owns its placement and folds content only when that content cannot fit. */
export function ThreadDetailsCard({
  threadRef,
  anchor,
  handle,
  onPresentationChange,
  defaultInlineOpen = true,
  children,
}: {
  threadRef: ScopedThreadRef;
  anchor: RefObject<Element | null>;
  handle: ReturnType<typeof PopoverCreateHandle>;
  onPresentationChange: (presentation: ThreadPanelPresentation) => void;
  defaultInlineOpen?: boolean;
  children: (density: Density) => ReactNode;
}) {
  const canvas = useChatCanvas();
  const paneHidden = useKeptChatPaneHidden();
  const splitPane = useSplitChatPane();
  const forcePopover = splitPane?.splitShown === true;
  const preferredPlacement =
    canvas && !forcePopover
      ? resolveThreadDetailsCardLayout({
          container: canvas.container,
          lane: canvas.lane,
          frame: null,
          topInset: canvas.detailsCardTopInset,
        })
      : null;
  const nextPlacement =
    canvas && !forcePopover
      ? resolveThreadDetailsCardLayout({
          container: canvas.container,
          lane: canvas.lane,
          frame: canvas.layout.frame,
          overlapsDetailsCard: canvas.layout.overlapsDetailsCard,
          topInset: canvas.detailsCardTopInset,
        })
      : null;
  const topInset = canvas?.detailsCardTopInset ?? 0;
  const inlineOpen = useRightPanelStore((state) =>
    selectThreadPanelOpen(
      state.threadPanelVisibilityByThreadKey,
      threadRef,
      "inline",
      defaultInlineOpen,
    ),
  );
  const popoverOpen = useRightPanelStore((state) =>
    selectThreadPanelOpen(state.threadPanelVisibilityByThreadKey, threadRef, "popover"),
  );
  const [contentElement, setContentElement] = useElementState<HTMLDivElement>();
  const measurementKey = `${threadRef.environmentId}:${threadRef.threadId}:${preferredPlacement?.width ?? "popup"}`;
  const [measurements, setMeasurements] = useState({
    key: measurementKey,
    heights: { full: 0, compact: 0 },
    fullContentHeight: 0,
  });
  const contentHeights =
    measurements.key === measurementKey ? measurements.heights : { full: 0, compact: 0 };
  const height = nextPlacement?.height ?? Math.max(0, (canvas?.container.height ?? 0) - 52);
  const [{ placement, density }, portalRef] = usePopupLayout({
    placement: nextPlacement,
    density: resolveThreadDetailsCardDensity(height, contentHeights),
  });
  const mode = placement ? "inline" : "popover";
  const reportDetailsCard = canvas?.reportDetailsCard;
  const cardLeft = preferredPlacement?.x;
  const cardRight = preferredPlacement
    ? preferredPlacement.x + preferredPlacement.width
    : undefined;
  const cardBottom =
    preferredPlacement && measurements.key === measurementKey && measurements.fullContentHeight > 0
      ? preferredPlacement.y + Math.min(measurements.fullContentHeight, preferredPlacement.height)
      : undefined;
  const measures = density !== "essential";
  useLayoutEffect(() => {
    if (!inlineOpen || cardLeft === undefined || cardRight === undefined) reportDetailsCard?.(null);
    else if (cardBottom === undefined && !measures) reportDetailsCard?.(null);
    else reportDetailsCard?.({ left: cardLeft, right: cardRight, bottom: cardBottom ?? null });
  }, [reportDetailsCard, inlineOpen, cardLeft, cardRight, cardBottom, measures]);
  // Gives the space back on unmount only. An <Activity> hide runs layout effect
  // cleanups too, and a kept chat that dropped the card's space would re-lay out
  // its whole canvas on reveal. Insertion effects stay mounted while hidden; the
  // report waits for the commit, since insertion effects must not set state.
  useInsertionEffect(
    () => () => queueMicrotask(() => reportDetailsCard?.(null)),
    [reportDetailsCard],
  );
  useLayoutEffect(() => {
    onPresentationChange(mode);
    // A popover the user opened while the canvas was narrow is a card they asked for:
    // it stays open as the inline card once there is room beside chat again.
    if (mode === "inline" && popoverOpen) {
      const { setThreadPanelOpen } = useRightPanelStore.getState();
      setThreadPanelOpen(threadRef, "popover", false);
      setThreadPanelOpen(threadRef, "inline", true);
    }
  }, [mode, onPresentationChange, threadRef, popoverOpen]);
  useLayoutEffect(() => {
    const element = contentElement;
    if (!element || density === "essential") return;
    // Measure the single content tree before the scroll viewport clips it. Retain each
    // observed height so increasing available space restores the detail it can hold.
    const measure = () => {
      const frame = element.closest<HTMLElement>("[data-thread-details-card]");
      const next = element.offsetHeight + (frame ? frame.offsetHeight - frame.clientHeight : 0);
      // Lineage scrolls as it expands, and an opened fold is detail the user asked
      // for. Counting either toward density would hide sections and workspace
      // controls in answer to a request to see more rows.
      const lineage = element.querySelector<HTMLElement>("[data-thread-relationships-panel]");
      const openFolds = [
        ...element.querySelectorAll<HTMLElement>("[data-thread-details-fold-body]"),
      ].filter((fold) => !lineage?.contains(fold));
      const fittingHeight =
        next -
        (lineage?.offsetHeight ?? 0) -
        openFolds.reduce((height, fold) => height + fold.offsetHeight, 0);
      setMeasurements((current) => {
        const heights = current.key === measurementKey ? current.heights : { full: 0, compact: 0 };
        const fullContentHeight =
          density === "full"
            ? next
            : current.key === measurementKey
              ? current.fullContentHeight
              : 0;
        return current.key === measurementKey &&
          heights[density] === fittingHeight &&
          current.fullContentHeight === fullContentHeight
          ? current
          : {
              key: measurementKey,
              heights: { ...heights, [density]: fittingHeight },
              fullContentHeight,
            };
      });
    };
    // observeResize reports the first size before the paint, with everything else that
    // measures itself, so opening a chat does not lay the page out once for each of them.
    return observeResize(element, measure);
  }, [contentElement, density, measurementKey]);
  const card = (
    <div
      className={cn(
        "dropdown-glass isolate contain-paint grid max-h-full grid-rows-[minmax(0,1fr)] overflow-hidden rounded-3xl",
        mode === "popover" &&
          "max-h-[min(calc(100dvh-6.5rem),calc(var(--available-height,100dvh)-1rem))]",
      )}
      style={placement ? { maxHeight: height } : undefined}
      data-thread-details-card
    >
      <ScrollArea scrollFade className="min-h-0">
        <div ref={setContentElement}>
          <PopupPortalRef value={portalRef}>
            <CardContents density={density}>{children}</CardContents>
          </PopupPortalRef>
        </div>
      </ScrollArea>
    </div>
  );
  return (
    <Popover
      handle={handle}
      open={mode === "popover" && popoverOpen}
      onOpenChange={(open, details) => {
        // The find bar sits beside the card, so clicking or focusing it does not
        // dismiss the card. Escape still does.
        const target =
          details.reason === "focus-out"
            ? (details.event as FocusEvent).relatedTarget
            : details.reason === "outside-press"
              ? details.event.target
              : null;
        if (!open && target instanceof Element && target.closest("[data-thread-find-bar]")) {
          details.cancel();
          return;
        }
        useRightPanelStore.getState().setThreadPanelOpen(threadRef, "popover", open);
      }}
    >
      {placement ? (
        inlineOpen ? (
          <aside
            ref={rememberCard}
            aria-label="Chat details"
            // Slides down to make room for the find bar, but returns in the same frame
            // the bar closes: a floating preview below moves up at once and would
            // otherwise overlap the card mid-slide.
            className={cn(
              "absolute z-20 transition-[opacity,translate,scale] duration-150 ease-drawer motion-safe:starting:not-data-entered:opacity-0 motion-safe:starting:not-data-entered:translate-x-1.5 motion-safe:starting:not-data-entered:scale-98 motion-reduce:transition-none",
              topInset > 0 && "transition-[top,opacity,translate,scale]",
            )}
            style={{
              // Anchored to the right edge like the find bar, so both follow a resizing
              // canvas in the same frame instead of waiting for its next measurement.
              right: placement.right,
              top: placement.y,
              width: placement.width,
              maxHeight: height,
            }}
            data-density={density}
            data-thread-details-panel="inline"
          >
            {card}
          </aside>
        ) : null
      ) : // Drop the anchored popup while its chat is hidden. Keep the open state for the way back.
      paneHidden ? null : (
        <PopoverPopup
          aria-label="Chat details"
          anchor={anchor}
          align="end"
          // The panel viewport pads its card by 8px; offset by 8px so the card's right edge
          // aligns flush with the clicked button's right edge.
          alignOffset={8}
          collisionAvoidance={{ side: "shift", align: "shift", fallbackAxisSide: "none" }}
          side="bottom"
          sideOffset={topInset}
          variant="panel"
          padding="none"
        >
          <div data-density={density} data-thread-details-panel="popover">
            {card}
          </div>
        </PopoverPopup>
      )}
    </Popover>
  );
}
