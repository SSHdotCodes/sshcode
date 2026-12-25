import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type CSSProperties,
} from "react";
import { ChatCanvasContext, type ReportedDetailsCard } from "./ChatCanvasContext";
import {
  detailsCardMeetsMascot,
  laneDetailsCard,
  resolveChatCanvasLayout,
  type ChatCanvasPreview,
} from "./chatCanvasLayout";
import type { PreviewMiniPlayerObstacles } from "../preview/previewMiniPlayerLayout";
import { observeResize } from "../../lib/observeResize";
import { useElementState } from "../../hooks/useElementState";

type DetailsCard = PreviewMiniPlayerObstacles["detailsCard"];

const UNMEASURED = {
  width: 0,
  height: 0,
  padding: 48,
  maxChatWidth: 768,
  minChatWidth: 640,
  composerHeight: 0,
  timelineGutter: 0,
  findBarLeft: 0,
  findBarRight: 0,
  findBarBottom: 0,
  draftHeroTop: -1,
};

/**
 * What the last canvas on screen measured. The next chat opens in the same place, so it
 * starts from this instead of laying out once at zero size and again when measured. Its own
 * measurement still follows before the first paint.
 */
let lastCanvas: { measurements: typeof UNMEASURED; detailsCard: DetailsCard } = {
  measurements: UNMEASURED,
  detailsCard: null,
};

/**
 * Owns the available conversation space. Cards only report where they sit; the
 * canvas decides when chat moves over to make room for them.
 */
export function ChatCanvas({
  composerOverlayElement,
  detailsCardTopInset = 0,
  draftHero = false,
  children,
  ...props
}: Omit<ComponentProps<"div">, "className" | "style" | "ref"> & {
  composerOverlayElement: HTMLElement | null;
  detailsCardTopInset?: number;
  /** A new chat's centered headline and composer, marked by `data-draft-hero-top`. */
  draftHero?: boolean;
}) {
  const elementRef = useRef<HTMLDivElement | null>(null);
  const widthProbeRef = useRef<HTMLDivElement | null>(null);
  const [timelineElement, registerTimeline] = useElementState<HTMLElement>();
  const [preview, setPreview] = useState<ChatCanvasPreview | null>(null);
  const [details, setDetails] = useState({ card: lastCanvas.detailsCard, reported: false });
  const detailsCard = details.card;
  const reportDetailsCard = useCallback((next: ReportedDetailsCard | null) => {
    setDetails((current) => {
      const card = next && { ...next, bottom: next.bottom ?? current.card?.bottom ?? 0 };
      return current.reported &&
        current.card?.left === card?.left &&
        current.card?.right === card?.right &&
        current.card?.bottom === card?.bottom
        ? current
        : { card, reported: true };
    });
  }, []);
  // The card reports in its own layout effect, which runs first. A chat without a card
  // must not keep the room the last one took.
  useLayoutEffect(() => {
    setDetails((current) =>
      current.reported || current.card === null ? current : { card: null, reported: false },
    );
  }, []);
  const [measurements, setMeasurements] = useState(() => lastCanvas.measurements);
  // Layout effects stop while a kept chat is hidden, so only a canvas on screen writes this.
  useLayoutEffect(() => {
    lastCanvas = {
      // The find bar and a new chat's headline belong to one chat, not to the space.
      measurements: {
        ...measurements,
        findBarLeft: 0,
        findBarRight: 0,
        findBarBottom: 0,
        draftHeroTop: -1,
      },
      detailsCard,
    };
  }, [measurements, detailsCard]);
  const reportPreview = useCallback((next: ChatCanvasPreview) => {
    setPreview((current) =>
      current?.key === next.key &&
      current.width === next.width &&
      current.lastInteraction === next.lastInteraction &&
      current.position?.x === next.position?.x &&
      current.position?.y === next.position?.y &&
      current.source.width === next.source.width &&
      current.source.height === next.source.height
        ? current
        : next,
    );
  }, []);
  const clearPreview = useCallback(
    (key: string) => setPreview((current) => (current?.key === key ? null : current)),
    [],
  );
  useLayoutEffect(() => {
    const element = elementRef.current;
    const probe = widthProbeRef.current;
    if (!element || !probe) return;
    const findBar =
      detailsCardTopInset > 0 ? element.querySelector<HTMLElement>("[data-thread-find-bar]") : null;
    const heroTop = draftHero ? element.querySelector<HTMLElement>("[data-draft-hero-top]") : null;
    const measure = () => {
      const canvasBounds = element.getBoundingClientRect();
      const findBarBounds = findBar?.getBoundingClientRect();
      const heroBounds = heroTop?.getBoundingClientRect();
      const styles = getComputedStyle(probe);
      const measured = {
        findBarLeft: findBarBounds ? findBarBounds.left - canvasBounds.left : 0,
        findBarRight: findBarBounds ? findBarBounds.right - canvasBounds.left : 0,
        findBarBottom: findBarBounds ? findBarBounds.bottom - canvasBounds.top : 0,
        draftHeroTop: heroBounds ? heroBounds.top - canvasBounds.top : -1,
        width: element.clientWidth,
        height: element.clientHeight,
        padding: Number.parseFloat(styles.paddingLeft),
        maxChatWidth: Number.parseFloat(styles.width),
        minChatWidth: Number.parseFloat(styles.minWidth),
      };
      const composerHeight = composerOverlayElement?.getBoundingClientRect().height;
      const timelineGutter =
        timelineElement && (timelineElement.offsetWidth - timelineElement.clientWidth) / 2;
      setMeasurements((current) => {
        // The composer and transcript register after the canvas; until then their size is unknown.
        const next = {
          ...measured,
          composerHeight: composerHeight ?? current.composerHeight,
          timelineGutter: timelineGutter ?? current.timelineGutter,
        };
        return Object.keys(next).every(
          (key) => current[key as keyof typeof current] === next[key as keyof typeof next],
        )
          ? current
          : next;
      });
    };
    measure();
    const observed: Element[] = [element, probe];
    if (findBar) observed.push(findBar);
    if (heroTop) observed.push(heroTop);
    if (composerOverlayElement) observed.push(composerOverlayElement);
    if (timelineElement) observed.push(timelineElement);
    return observeResize(observed, measure);
  }, [composerOverlayElement, timelineElement, detailsCardTopInset, draftHero]);
  const context = useMemo(() => {
    const container = { width: measurements.width, height: measurements.height };
    const findBar =
      detailsCardTopInset > 0
        ? {
            left: measurements.findBarLeft,
            right: measurements.findBarRight,
            bottom: measurements.findBarBottom,
          }
        : null;
    return {
      container,
      lane: { padding: measurements.padding, minChatWidth: measurements.minChatWidth },
      layout: resolveChatCanvasLayout({
        ...measurements,
        container,
        preview,
        detailsCard: laneDetailsCard(
          detailsCard,
          measurements.draftHeroTop >= 0 ? measurements.draftHeroTop : null,
        ),
        findBar,
      }),
      previewKey: preview?.key ?? null,
      reportPreview,
      clearPreview,
      registerTimeline,
      reportDetailsCard,
      detailsCardTopInset: findBar?.bottom ?? 0,
      mascotCovered: detailsCardMeetsMascot(detailsCard, container),
    };
  }, [
    measurements,
    preview,
    detailsCard,
    reportPreview,
    clearPreview,
    registerTimeline,
    reportDetailsCard,
    detailsCardTopInset,
  ]);
  const { layout } = context;
  return (
    <ChatCanvasContext value={context}>
      <div
        {...props}
        ref={elementRef}
        data-chat-canvas
        data-preview-overlaps-chat={layout.overlapsChat || undefined}
        className="relative flex min-h-0 min-w-0 flex-1 flex-col"
        style={
          {
            "--chat-timeline-gutter": `${measurements.timelineGutter}px`,
            "--chat-lane-inset-start": `${layout.chat.insetStart}px`,
            "--chat-lane-inset-end": `${layout.chat.insetEnd}px`,
            // Bounds composer cards, which grow upward from the bottom of the canvas.
            ...(measurements.height > 0 && { "--chat-canvas-height": `${measurements.height}px` }),
          } as CSSProperties
        }
      >
        <div
          ref={widthProbeRef}
          aria-hidden
          className="pointer-events-none invisible absolute h-0 w-(--chat-content-max-width) min-w-[40rem] box-content ps-3 sm:ps-12"
        />
        {children}
      </div>
    </ChatCanvasContext>
  );
}
