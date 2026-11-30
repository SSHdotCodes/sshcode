import { Link2Icon } from "lucide-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { linkedPeerIds } from "@t3tools/client-runtime/thread-links";
import { usePrivacyLabel } from "~/hooks/usePrivacyMode";
import { useLinkedThreadShell } from "~/state/entities";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export function LinkedChatGlyph({ thread }: { readonly thread: EnvironmentThreadShell }) {
  const peerId = linkedPeerIds(thread)[0];
  const peer = useLinkedThreadShell(
    peerId === undefined ? null : { environmentId: thread.environmentId, threadId: peerId },
  );
  const privateLabel = usePrivacyLabel();
  const label =
    peer === null ? "Linked chat" : `Linked with “${privateLabel("Chat", peer.id, peer.title)}”`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span role="img" aria-label={label} className="inline-flex shrink-0 items-center" />
        }
      >
        <Link2Icon aria-hidden className="pointer-events-none size-3 text-muted-foreground" />
      </TooltipTrigger>
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
  );
}
