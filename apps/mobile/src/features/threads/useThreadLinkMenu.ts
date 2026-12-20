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
  parseThreadLinkActionId,
  supportsRemoteThreadLinks,
  threadLinkActionMenuItems,
  threadLinkEntryById,
  threadLinkWith,
  type ThreadLinkActionMenuEntry,
} from "@t3tools/client-runtime/thread-links";
import { CommandId, type ServerConfig } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useCallback, useMemo } from "react";
import { Alert } from "react-native";

import { uuidv4 } from "../../lib/uuid";
import { linkedPeerTitles, phoneLinkMenuEntries } from "./phoneLinkMenu";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentServerConfigValue } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells } from "../../state/threads";
import { usePrivacyLabel } from "../../state/use-privacy-mode";
import { useAtomCommand } from "../../state/use-atom-command";

export type ThreadLinkMenuItem = {
  readonly id: string;
  readonly label: string;
  readonly icon?: string;
  readonly destructive?: boolean;
  readonly items?: ReadonlyArray<ThreadLinkMenuItem>;
};

const NO_PEER_TITLES: ReadonlyMap<string, string> = new Map();
const NO_PEER_TITLES_ATOM = Atom.make(NO_PEER_TITLES);

/**
 * A chat's linked peer titles, keyed by environment and peer ids. Every chat list row reads
 * one, so it must hold through streaming: a subscription to the whole shell list re-rendered
 * every visible row on each streamed reply.
 */
const linkedPeerTitlesAtom = Atom.family((key: string) => {
  const [environmentId = "", ...peerIds] = key.split("\u0000");
  let previous = NO_PEER_TITLES;
  return Atom.make((get) => {
    previous = linkedPeerTitles<string>(
      get(environmentThreadShells.threadShellsAtom),
      environmentId,
      peerIds,
      previous,
    );
    return previous;
  }).pipe(Atom.withLabel(`mobile-linked-peer-titles:${key}`));
});

function hasMenuItem(items: ReadonlyArray<ThreadLinkMenuItem>, id: string): boolean {
  return items.some((item) => item.id === id || hasMenuItem(item.items ?? [], id));
}

function iconFor(id: string): string | undefined {
  if (id === "link-chat" || id === "linked-chats") return "link";
  if (id.startsWith("open-linked-chat")) return "arrow.up.right.square";
  if (id.startsWith("link-settings")) return "gear";
  if (id.startsWith("unlink-chat")) return "xmark.circle";
  return undefined;
}

function phoneMenuItem(item: ThreadLinkActionMenuEntry): ThreadLinkMenuItem {
  return {
    id: item.id,
    // The long label wraps in iOS phone menus; the sheet itself is still titled Link chats.
    label: item.id === "link-chat" ? "Link chats…" : item.label,
    ...(iconFor(item.id) === undefined ? {} : { icon: iconFor(item.id) }),
    ...(item.destructive === true ? { destructive: true } : {}),
    ...(item.children === undefined ? {} : { items: item.children.map(phoneMenuItem) }),
  };
}

// Booleans, so each chat row's menu re-renders only when a capability changes.
const selectThreadLinks = (config: ServerConfig | null) =>
  config?.environment.capabilities.threadLinks === true;
const selectRemoteThreadLinks = (config: ServerConfig | null) =>
  supportsRemoteThreadLinks(config?.environment.capabilities ?? {});

/**
 * One chat's Link menu items and what picking one does, for the chat list's long-press menu
 * and the open chat's menu. The shape comes from the shared web/phone helper; phone only adds
 * icons and the shorter Link chats label.
 */
export function useThreadLinkMenu(
  thread: EnvironmentThreadShell | null,
  openThread: (peer: EnvironmentThreadShell) => void,
) {
  const navigation = useNavigation();
  const environmentId = thread?.environmentId ?? null;
  const supported = useEnvironmentServerConfigValue(environmentId, selectThreadLinks);
  const remoteSupported = useEnvironmentServerConfigValue(environmentId, selectRemoteThreadLinks);
  const permitted = useAtomValue(
    serverEnvironment.threadLinksCommand.permissionAtom(environmentId),
  );
  const command = useAtomCommand(serverEnvironment.threadLinksCommand, {
    reportFailure: false,
    reportDefect: false,
  });
  const peerIds = thread === null ? [] : linkedPeerIds(thread);
  const peerTitles = useAtomValue(
    thread === null || peerIds.length === 0
      ? NO_PEER_TITLES_ATOM
      : linkedPeerTitlesAtom([thread.environmentId, ...peerIds].join("\u0000")),
  );
  const privateLabel = usePrivacyLabel();
  const items = useMemo<ReadonlyArray<ThreadLinkMenuItem>>(() => {
    if (thread === null) return [];
    const entries = threadLinkActionMenuItems({
      thread,
      supported,
      remoteSupported,
      permitted,
      localPeerLabel: (peerThreadId) => {
        const title = peerTitles.get(peerThreadId);
        return title === undefined ? null : privateLabel("Chat", peerThreadId, title);
      },
    });
    return phoneLinkMenuEntries(entries, remoteSupported).map(phoneMenuItem);
  }, [peerTitles, permitted, privateLabel, remoteSupported, supported, thread]);

  const unlink = useCallback(
    (linkId: CommandId) => {
      if (thread === null) return;
      void command({
        environmentId: thread.environmentId,
        input: {
          action: "unlink",
          commandId: CommandId.make(uuidv4()),
          threadId: thread.id,
          linkId,
        },
      }).then((result) => {
        if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
        const error = squashAtomCommandFailure(result);
        Alert.alert(
          "Could not unlink chats",
          error instanceof Error ? error.message : "Try again.",
        );
      });
    },
    [command, thread],
  );

  /** Runs a picked Link item; false when `id` is not one of them. */
  const handle = useCallback(
    (id: string): boolean => {
      if (thread === null || !hasMenuItem(items, id)) return false;
      const parsed = parseThreadLinkActionId(id);
      if (parsed === null) return false;
      if (parsed.action === "open") {
        const entry = parsed.linkId === "" ? undefined : threadLinkEntryById(thread, parsed.linkId);
        const peerId =
          entry?.kind === "local"
            ? entry.peerThreadId
            : parsed.linkId === ""
              ? linkedPeerIds(thread)[0]
              : undefined;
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
      if (parsed.action === "settings") {
        navigation.navigate("LinkSettings", {
          environmentId: String(thread.environmentId),
          threadId: String(thread.id),
          linkId: parsed.linkId,
        });
        return true;
      }
      // The grant can change while the menu is open.
      if (!appAtomRegistry.get(serverEnvironment.threadLinksCommand.permissionAtom(environmentId)))
        return true;
      if (parsed.action === "link-chat") {
        navigation.navigate("LinkChat", {
          environmentId: String(thread.environmentId),
          threadId: String(thread.id),
        });
        return true;
      }
      const linkId =
        parsed.linkId !== ""
          ? CommandId.make(parsed.linkId)
          : (() => {
              const peerId = linkedPeerIds(thread)[0];
              return peerId === undefined ? undefined : threadLinkWith(thread, peerId)?.id;
            })();
      if (linkId !== undefined) unlink(linkId);
      return true;
    },
    [environmentId, items, navigation, openThread, thread, unlink],
  );

  return useMemo(() => ({ items, handle }), [items, handle]);
}
