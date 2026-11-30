import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  linkedPeerIds,
  threadLinkMenuItems,
  threadLinkWith,
  type LinkMenuItemId,
} from "@t3tools/client-runtime/thread-links";
import { CommandId } from "@t3tools/contracts";
import { useCallback, useMemo } from "react";
import { Alert } from "react-native";

import { uuidv4 } from "../../lib/uuid";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentServerConfig } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";

const LINK_MENU_ICONS: Record<LinkMenuItemId, string> = {
  "link-chat": "link",
  "open-linked-chat": "arrow.up.right.square",
  "unlink-chat": "xmark.circle",
};

/**
 * One chat's Link menu items (Link, Open linked chat, Unlink) and what picking one does, for
 * the chat list's long-press menu and the open chat's menu. The Mac sidebar shows the same.
 */
export function useThreadLinkMenu(
  thread: EnvironmentThreadShell | null,
  openThread: (peer: EnvironmentThreadShell) => void,
) {
  const navigation = useNavigation();
  const environmentId = thread?.environmentId ?? null;
  const supported =
    useEnvironmentServerConfig(environmentId)?.environment.capabilities.threadLinks === true;
  const permitted = useAtomValue(
    serverEnvironment.threadLinksCommand.permissionAtom(environmentId),
  );
  const command = useAtomCommand(serverEnvironment.threadLinksCommand, {
    reportFailure: false,
    reportDefect: false,
  });
  const items = useMemo(
    () =>
      thread === null
        ? []
        : threadLinkMenuItems({ thread, supported, permitted }).map((item) => ({
            ...item,
            icon: LINK_MENU_ICONS[item.id],
          })),
    [thread, supported, permitted],
  );

  /** Runs a picked Link item; false when `id` is not one of them. */
  const handle = useCallback(
    (id: string): boolean => {
      if (thread === null || !items.some((item) => item.id === id)) return false;
      const peerId = linkedPeerIds(thread)[0];
      if (id === "open-linked-chat") {
        const peer =
          peerId === undefined
            ? null
            : appAtomRegistry.get(
                environmentThreadShells.threadShellAtom(
                  scopeThreadRef(thread.environmentId, peerId),
                ),
              );
        if (peer) openThread(peer);
        return true;
      }
      // The grant can change while the menu is open.
      if (!appAtomRegistry.get(serverEnvironment.threadLinksCommand.permissionAtom(environmentId)))
        return true;
      if (id === "link-chat") {
        navigation.navigate("LinkChat", {
          environmentId: String(thread.environmentId),
          threadId: String(thread.id),
        });
        return true;
      }
      const link = peerId === undefined ? undefined : threadLinkWith(thread, peerId);
      if (link === undefined) return true;
      void command({
        environmentId: thread.environmentId,
        input: {
          action: "unlink",
          commandId: CommandId.make(uuidv4()),
          threadId: thread.id,
          linkId: link.id,
        },
      }).then((result) => {
        if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
        const error = squashAtomCommandFailure(result);
        Alert.alert(
          "Could not unlink chats",
          error instanceof Error ? error.message : "Try again.",
        );
      });
      return true;
    },
    [command, environmentId, items, navigation, openThread, thread],
  );

  return useMemo(() => ({ items, handle }), [items, handle]);
}
