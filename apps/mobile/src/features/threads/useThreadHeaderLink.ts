import { useNavigation } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { linkedPeerIds } from "@t3tools/client-runtime/thread-links";
import { useCallback } from "react";

import { useThreadShell } from "../../state/entities";
import { useThreadLinkMenu } from "./useThreadLinkMenu";

/** The open chat's linked peer, its Link menu items, and how the header opens a chat. */
export function useThreadHeaderLink(thread: EnvironmentThreadShell | null) {
  const navigation = useNavigation();
  const peerId = linkedPeerIds(thread)[0];
  const linkPeer = useThreadShell(
    thread === null || peerId === undefined ? null : scopeThreadRef(thread.environmentId, peerId),
  );
  const openThread = useCallback(
    (peer: EnvironmentThreadShell) =>
      navigation.navigate("Thread", {
        environmentId: String(peer.environmentId),
        threadId: String(peer.id),
      }),
    [navigation],
  );
  const linkMenu = useThreadLinkMenu(thread, openThread);
  return { linkPeer, linkMenu, openThread };
}
