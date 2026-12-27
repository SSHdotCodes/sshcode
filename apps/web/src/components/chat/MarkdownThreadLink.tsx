import { openQuestThread } from "../../questBridge";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { formatThreadLink, percentDecodedThreadLinkId } from "@t3tools/shared/threadLinks";
import { Link } from "@tanstack/react-router";
import { MessageSquareTextIcon } from "lucide-react";

import { useProject, useLinkedThreadShell } from "../../state/entities";
import { ProjectFavicon } from "../ProjectFavicon";
import { ThreadChipPreview } from "../ThreadChipPreview";
import { Tooltip, TooltipTrigger } from "../ui/tooltip";

/**
 * A `t3-thread://` link in chat. It shows the thread's current title, so a rename
 * reaches every message that links to it, and leads with the thread's project icon
 * the way a web link leads with its favicon. `label` is what the message wrote,
 * shown only when this client cannot see the thread. Opens the thread in the app.
 */
export function MarkdownThreadLink(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly label: string;
}) {
  const decodedId = percentDecodedThreadLinkId(props.threadId);
  const written = useLinkedThreadShell(scopeThreadRef(props.environmentId, props.threadId));
  const decoded = useLinkedThreadShell(
    written === null && decodedId !== null ? scopeThreadRef(props.environmentId, decodedId) : null,
  );
  const thread = written ?? decoded;
  const threadId = thread?.id ?? props.threadId;
  const project = useProject(
    thread === null ? null : scopeProjectRef(props.environmentId, thread.projectId),
  );
  const title = thread?.title.trim() || props.label;
  const firstLetter = [...title][0] ?? "";
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Link
            onClick={(event) => {
              if (openQuestThread({ environmentId: props.environmentId, threadId, title })) {
                event.preventDefault();
                event.stopPropagation();
              }
            }}
            to="/$environmentId/$threadId"
            params={{ environmentId: props.environmentId, threadId }}
            data-markdown-copy={formatThreadLink(threadId, title)}
          >
            {/* A line may end before the icon, not between it and the title. */}
            <span className="whitespace-nowrap">
              <span
                className="ms-[0.25em] me-[0.2em] inline-flex size-[14px] [vertical-align:-0.125em]"
                aria-hidden
              >
                {project === null ? (
                  <MessageSquareTextIcon className="block size-full shrink-0" />
                ) : (
                  <ProjectFavicon project={project} className="size-full" />
                )}
              </span>
              {firstLetter}
            </span>
            {title.slice(firstLetter.length)}
          </Link>
        }
      />
      <ThreadChipPreview shell={thread} title={title} />
    </Tooltip>
  );
}
