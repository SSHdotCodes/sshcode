import { createContext, useContext } from "react";
import type { ChatCanvasPreview, resolveChatCanvasLayout } from "./chatCanvasLayout";
import type { PreviewMiniPlayerObstacles } from "../preview/previewMiniPlayerLayout";

/**
 * Where the details card sits. `bottom` is null until its height is measured: chat already makes
 * room beside it, and the last chat's height stands in below it.
 */
export type ReportedDetailsCard = Omit<
  NonNullable<PreviewMiniPlayerObstacles["detailsCard"]>,
  "bottom"
> & { readonly bottom: number | null };

export const ChatCanvasContext = createContext<{
  container: { width: number; height: number };
  lane: { padding: number; minChatWidth: number };
  layout: ReturnType<typeof resolveChatCanvasLayout>;
  previewKey: string | null;
  reportPreview: (preview: ChatCanvasPreview) => void;
  clearPreview: (key: string) => void;
  registerTimeline: (element: HTMLElement | null) => void;
  reportDetailsCard: (card: ReportedDetailsCard | null) => void;
  /** Height reserved above the details card, such as the open find bar. */
  detailsCardTopInset: number;
  /** The details card reaches the corner where the mascot sits. */
  mascotCovered: boolean;
} | null>(null);

export const useChatCanvas = () => useContext(ChatCanvasContext);
