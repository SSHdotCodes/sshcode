import { Link2Icon } from "lucide-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  linkedChatsSummary,
  linkedPeerIds,
  remoteLinkPeerName,
  remoteLinkRowLabel,
  standingLinkEntries,
  supportsRemoteThreadLinks,
  threadLinkEntries,
} from "@t3tools/client-runtime/thread-links";
import { usePrivacyLabel } from "~/hooks/usePrivacyMode";
import { useLinkedThreadShell, useServerConfig } from "~/state/entities";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export function LinkedChatGlyph({ thread }: { readonly thread: EnvironmentThreadShell }) {
  const peerId = linkedPeerIds(thread)[0];
  const peer = useLinkedThreadShell(
    peerId === undefined ? null : { environmentId: thread.environmentId, threadId: peerId },
  );
  const privateLabel = usePrivacyLabel();
  const config = useServerConfig(thread.environmentId);
  const remoteSupported = supportsRemoteThreadLinks(config?.environment.capabilities ?? {});
  const allEntries = threadLinkEntries(thread);
  const entries = standingLinkEntries(
    remoteSupported ? allEntries : allEntries.filter((entry) => entry.kind === "local"),
  );
  if (entries.length === 0) return null;
  const first = entries[0]!;
  const firstName =
    first.kind === "remote"
      ? privateLabel("Chat", first.link.id, remoteLinkPeerName(first.remote))
      : peer === null
        ? null
        : privateLabel("Chat", peer.id, peer.title);
  const linkedLabel = linkedChatsSummary(firstName, entries.length) ?? "Linked chat";
  const label =
    entries.length === 1 && first.kind === "remote"
      ? remoteLinkRowLabel(first.remote, linkedLabel)
      : linkedLabel;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span
            role="img"
            aria-label={label}
            className="inline-flex shrink-0 items-center gap-0.5"
          />
        }
      >
        <Link2Icon aria-hidden className="pointer-events-none size-3 text-muted-foreground" />
        {entries.length > 1 ? (
          <span aria-hidden className="text-3xs leading-none text-muted-foreground tabular-nums">
            {entries.length}
          </span>
        ) : null}
      </TooltipTrigger>
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
  );
}
