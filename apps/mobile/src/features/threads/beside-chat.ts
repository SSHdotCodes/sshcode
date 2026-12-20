import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as DateTime from "effect/DateTime";

/** Follow the chat's visible timeline, never the raw event log or reasoning. */
export function besideMessages(
  data: Pick<OrchestrationV2ThreadProjection, "visibleTurnItems" | "messages">,
) {
  const rows: {
    id: string;
    mine: boolean;
    text: string;
    streaming: boolean;
    startedAt: number | null;
  }[] = [];
  const bodies = new Map(data.messages.map((m) => [m.id, m.text]));
  for (let i = data.visibleTurnItems.length - 1; i >= 0 && rows.length < 24; i--) {
    const item = data.visibleTurnItems[i]!.item;
    if (item.type !== "user_message" && item.type !== "assistant_message") continue;
    if (
      item.type === "user_message" &&
      (item.createdBy !== "user" ||
        item.creationSource === "server" ||
        item.creationSource === "provider")
    )
      continue;
    const text = (item.text || bodies.get(item.messageId) || "").trim();
    if (!text) continue;
    const streaming = item.type === "assistant_message" && item.streaming;
    rows.push({
      id: item.messageId,
      mine: item.type === "user_message",
      text,
      streaming,
      startedAt: streaming && item.startedAt ? DateTime.toEpochMillis(item.startedAt) : null,
    });
  }
  return rows;
}

export function besideQuote(draft: string, id: string, title: string, text: string) {
  return (
    (draft && !draft.endsWith("\n") ? "\n" : "") +
    formatThreadLink(id, title) +
    "\n" +
    text.trim().replace(/^/gm, "> ") +
    "\n"
  );
}

/** Measured in window points, so the left rail and side strip do not count as a drop. */
export function droppedBeside(
  x: number,
  y: number,
  dx: number,
  frame: { right: number; top: number; bottom: number } | null,
) {
  return frame !== null && dx > 22 && x > frame.right && y >= frame.top && y <= frame.bottom;
}
