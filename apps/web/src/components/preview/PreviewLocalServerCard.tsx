import { usePrivacyLabel } from "~/hooks/usePrivacyMode";
import { isLocalLoopbackHost } from "~/browser/browserTargetResolver";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { DiscoveryListRow } from "../ui/discovery-list";

import { PreviewFaviconIcon } from "./PreviewFaviconIcon";
import type { PreviewableServer } from "./useDiscoveredLocalServers";

interface Props {
  threadRef: ScopedThreadRef;
  server: PreviewableServer;
  onOpen: () => void;
}

export function PreviewLocalServerCard({ threadRef, server, onOpen }: Props) {
  const label = usePrivacyLabel();
  const host = isLocalLoopbackHost(server.host)
    ? server.host
    : label("Site", server.host, server.host);
  const subtitle = server.processName
    ? label("Tool", server.processName, server.processName)
    : "Listening";
  return (
    <DiscoveryListRow
      onClick={onOpen}
      icon={<PreviewFaviconIcon threadRef={threadRef} url={server.requestedUrl} />}
      title={subtitle}
      description={`${host}:${server.port}`}
    />
  );
}
