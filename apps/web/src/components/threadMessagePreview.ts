import type { OrchestrationV2ThreadShell } from "@t3tools/contracts";
import { messagePreviewExcerpt } from "@t3tools/shared/messagePreview";
import {
  isTeamBoardNoteMessageId,
  isTeamBoardNoteText,
  noticeSummary,
} from "@t3tools/shared/teamBoardNote";

/** Longer than the two lines a card has room for. */
const REPLY_PREVIEW_CHARS = 240;

/**
 * A chat's last message for the sidebar and hover cards. An agent's reads without its Markdown
 * marks, as in the chat list. A team board note is never the
 * person's: it reads "Team board" whether its id survived (shells, turn items) or only its text
 * did (previews stored before this rule).
 */
export function threadMessagePreview(
  message:
    | (Pick<NonNullable<OrchestrationV2ThreadShell["latestVisibleMessage"]>, "role" | "text"> & {
        readonly id?: string;
        /** A linked chat's message is named by that chat, never as the person's own. */
        readonly linkedPeerTitle?: string;
      })
    | null,
): { readonly label: string; readonly text: string } | null {
  const text = message?.text.trim().replace(/\s+/g, " ");
  if (!message || !text) return null;
  if (message.role === "user" && message.linkedPeerTitle !== undefined)
    return {
      // The timeline's form, so a chat renamed "You" never reads as the person.
      label: `From “${message.linkedPeerTitle}”`,
      text: text.length > 480 ? `${text.slice(0, 480).trimEnd()}…` : text,
    };
  if (
    message.role === "user" &&
    (isTeamBoardNoteMessageId(message.id ?? "") || isTeamBoardNoteText(text))
  )
    return { label: "Team board", text: noticeSummary(text).replace(/^Team board: /u, "") };
  if (message.role === "assistant") {
    // A reply that is only code has no words of its own.
    const words = messagePreviewExcerpt(message.text, REPLY_PREVIEW_CHARS);
    if (words !== null) return { label: "Agent", text: words };
  }
  return {
    label: message.role === "user" ? "You" : message.role === "assistant" ? "Agent" : "System",
    text: text.length > 480 ? `${text.slice(0, 480).trimEnd()}…` : text,
  };
}
