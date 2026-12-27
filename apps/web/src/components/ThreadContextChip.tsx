import { openQuestThread } from "../questBridge";
import type { ThreadContextRecord } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { MessagesSquareIcon } from "lucide-react";

import { useLinkedThreadShell } from "~/state/entities";
import { usePrivacyLabel } from "~/hooks/usePrivacyMode";
import { ContextChip, ContextChipLabel } from "./ContextChip";
import { Tooltip, TooltipTrigger } from "./ui/tooltip";
import { ThreadChipPreview } from "./ThreadChipPreview";

/**
 * Inline chip for an attached thread, in the composer and in sent messages. Prefers the
 * live title so a renamed thread never shows a stale label, and opens the thread on click.
 */
export function ThreadContextChip(props: {
  record: Pick<ThreadContextRecord, "environmentId" | "threadId" | "title">;
  copyMarkdown?: string;
}) {
  const { environmentId, threadId } = props.record;
  const shell = useLinkedThreadShell({ environmentId, threadId });
  const privateLabel = usePrivacyLabel();
  const title = privateLabel("Chat", threadId, shell?.title?.trim() || props.record.title);
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ContextChip
            kind="thread"
            render={
              <Link
                to="/$environmentId/$threadId"
                params={{ environmentId, threadId }}
                draggable={false}
              />
            }
            onClick={(event) => {
              if (openQuestThread({ environmentId, threadId, title })) {
                event.preventDefault();
                event.stopPropagation();
              }
            }}
            aria-label={`Thread, ${title}`}
            data-markdown-copy={props.copyMarkdown}
            className="no-underline"
          >
            <MessagesSquareIcon />
            <ContextChipLabel>{title}</ContextChipLabel>
          </ContextChip>
        }
      />
      <ThreadChipPreview shell={shell} title={title} />
    </Tooltip>
  );
}
