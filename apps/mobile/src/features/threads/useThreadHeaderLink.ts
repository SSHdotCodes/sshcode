import { useNavigation } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  linkedChatsSummary,
  linkedPeerIds,
  remoteLinkFolderAccess,
  remoteLinkPeerName,
  remoteLinkRowLabel,
  standingLinkEntries,
  supportsRemoteThreadLinks,
  threadLinkEntries,
} from "@t3tools/client-runtime/thread-links";
import { useCallback, useMemo } from "react";

import { formatTranscriptTimestamp } from "../../lib/time";
import { useEnvironmentServerConfig, useThreadShell, useThreadShells } from "../../state/entities";
import { useThreadLinkMenu } from "./useThreadLinkMenu";

/** The open chat's linked peers, its Link menu items, and how the header opens a chat. */
export function useThreadHeaderLink(thread: EnvironmentThreadShell | null) {
  const navigation = useNavigation();
  const peerId = linkedPeerIds(thread)[0];
  const linkPeer = useThreadShell(
    thread === null || peerId === undefined ? null : scopeThreadRef(thread.environmentId, peerId),
  );
  const shells = useThreadShells();
  const serverConfig = useEnvironmentServerConfig(thread?.environmentId ?? null);
  const remoteSupported = supportsRemoteThreadLinks(serverConfig?.environment.capabilities ?? {});
  const openThread = useCallback(
    (peer: EnvironmentThreadShell) =>
      navigation.navigate("Thread", {
        environmentId: String(peer.environmentId),
        threadId: String(peer.id),
      }),
    [navigation],
  );
  const linkMenu = useThreadLinkMenu(thread, openThread);
  const linkState = useMemo(() => {
    if (thread === null) return { line: null };
    const allEntries = threadLinkEntries(thread);
    const entries = standingLinkEntries(
      remoteSupported ? allEntries : allEntries.filter((entry) => entry.kind === "local"),
    );
    const first = entries[0];
    const titles = new Map(
      shells
        .filter((shell) => shell.environmentId === thread.environmentId)
        .map((shell) => [shell.id, shell.title] as const),
    );
    const firstName =
      first === undefined
        ? null
        : first.kind === "remote"
          ? remoteLinkPeerName(first.remote)
          : (titles.get(first.peerThreadId) ?? "Linked chat");
    const line =
      entries.length === 1 && first?.kind === "remote"
        ? `${remoteLinkRowLabel(
            first.remote,
            first.remote.offlineSince !== undefined
              ? `“${firstName}” · offline since ${formatTranscriptTimestamp(first.remote.offlineSince)}`
              : null,
          )}${first.remote.state === "active" ? ` · Their folder: ${remoteLinkFolderAccess(first.remote.peerFolder)}` : ""}`
        : linkedChatsSummary(firstName, entries.length);
    return { line };
  }, [remoteSupported, shells, thread]);
  const openLinked = useCallback(() => {
    if (thread === null) return;
    if (linkPeer !== null) {
      openThread(linkPeer);
      return;
    }
    const remote = standingLinkEntries(threadLinkEntries(thread)).find(
      (entry) => entry.kind === "remote",
    );
    if (remote !== undefined && remoteSupported) {
      navigation.navigate("LinkSettings", {
        environmentId: String(thread.environmentId),
        threadId: String(thread.id),
        linkId: String(remote.link.id),
      });
    }
  }, [linkPeer, navigation, openThread, remoteSupported, thread]);
  return {
    linkPeer,
    linkLine: linkState.line,
    linkMenu,
    openThread,
    openLinked,
  };
}
