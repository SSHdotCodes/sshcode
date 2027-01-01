import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import {
  presentThreadShell,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { pendingThreadSearchJumpAtom } from "@t3tools/client-runtime/state/thread-search";
import { THREAD_PINNED_MESSAGE_PREVIEW_LENGTH, type EnvironmentId } from "@t3tools/contracts";
import { messagePreviewExcerpt } from "@t3tools/shared/messagePreview";
import { focusThreadSearchSnippet } from "@t3tools/shared/threadSearch";
import { useNavigate } from "@tanstack/react-router";
import { PinIcon } from "lucide-react";
import { useMemo } from "react";

import { useArchivedThreadSnapshots } from "../../lib/archivedThreadsState";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  holdChatRows,
  type CommandPaletteActionItem,
} from "../CommandPalette.logic";
import { HighlightedSearchText } from "../ThreadSearchMatch";

export const pinnedMessagesView = {
  addonIcon: <PinIcon className={ADDON_ICON_CLASS} />,
  groups: [{ value: "pinned-messages", label: "Pinned messages", items: [] }],
};

const NONE: readonly EnvironmentId[] = [];

/** The chat list already carries pin previews. Read archives only while the list is open. */
export function usePinnedMessages(input: {
  open: boolean;
  query: string;
  hidden: boolean;
  heldKeys: readonly string[] | undefined;
  threads: readonly EnvironmentThreadShell[];
  computers: ReadonlyMap<EnvironmentId, string>;
  connected: readonly EnvironmentId[];
  projects: ReadonlyMap<string, { title: string }>;
}) {
  const { open, query, hidden, heldKeys, threads, computers, connected, projects } = input;
  const ids = open ? connected : NONE;
  const { snapshots, failedEnvironmentIds, isLoading, refresh } = useArchivedThreadSnapshots(ids);
  const navigate = useNavigate();

  const pins = useMemo(() => {
    if (!open) return [];
    const selected = new Set(ids);
    const seen = new Set<string>();
    const projectNames = new Map(projects);
    for (const { environmentId, snapshot } of snapshots) {
      for (const project of snapshot.projects) {
        const projectKey = `${environmentId}:${project.id}`;
        if (!projectNames.has(projectKey)) projectNames.set(projectKey, project);
      }
    }
    const collect = (thread: EnvironmentThreadShell) => {
      const { environmentId, id, projectId, pinnedMessages } = thread;
      if (!selected.has(environmentId)) return [];
      const ref = scopeThreadRef(environmentId, id);
      const key = scopedThreadKey(ref);
      if (seen.has(key)) return [];
      seen.add(key);
      if (thread.deletedAt || !pinnedMessages?.length) return [];

      const chat = privacyLabel(hidden, "Chat", id, thread.title || "New chat");
      const computer = privacyLabel(
        hidden,
        "Computer",
        environmentId,
        computers.get(environmentId) ?? "Computer",
      );
      const project = projectNames.get(`${environmentId}:${projectId}`);
      const details = [
        thread.archivedAt ? "Archived" : null,
        !hidden && chat,
        computer,
        project && privacyLabel(hidden, "Project", projectId, project.title),
      ]
        .filter(Boolean)
        .join(" · ");
      return pinnedMessages.map(({ messageId, pinnedAt, preview }, index) => {
        const excerpt =
          !hidden && preview
            ? messagePreviewExcerpt(preview, THREAD_PINNED_MESSAGE_PREVIEW_LENGTH)
            : null;
        const title = hidden
          ? `${chat} · Pin ${index + 1}`
          : (excerpt ?? `Pinned message ${index + 1}`);
        return {
          title,
          details,
          pinnedAt,
          ref,
          projectId,
          messageId,
          // A fork starts with the pins of the chat it came from.
          copied: pinnedAt < thread.createdAt,
          text: `${title} ${details}`.toLowerCase(),
        };
      });
    };
    const rows = threads.flatMap(collect);
    for (const { environmentId, snapshot } of snapshots) {
      for (const thread of snapshot.threads) {
        if (thread.pinnedMessages?.length)
          rows.push(...collect(presentThreadShell(environmentId, thread)));
      }
    }
    const shown = new Set<string>();
    return rows
      .sort((a, b) => Number(a.copied) - Number(b.copied))
      .filter(({ ref, messageId }) => {
        const pin = `${ref.environmentId}:${messageId}`;
        if (shown.has(pin)) return false;
        shown.add(pin);
        return true;
      })
      .sort((a, b) => b.pinnedAt.localeCompare(a.pinnedAt));
  }, [open, ids, threads, hidden, projects, computers, snapshots]);

  if (!open) return null;
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
  const items: CommandPaletteActionItem[] = pins
    .filter((pin) => words.every((word) => pin.text.includes(word)))
    .map(({ title, details, pinnedAt, ref, projectId, messageId }) => ({
      kind: "action",
      value: `pin:${JSON.stringify([ref.environmentId, ref.threadId, messageId])}`,
      icon: <PinIcon className={ITEM_ICON_CLASS} />,
      title: query ? (
        <HighlightedSearchText text={focusThreadSearchSnippet(title, query, 18)} query={query} />
      ) : (
        title
      ),
      description: <span className="block truncate">{details}</span>,
      searchTerms: [],
      activityAt: pinnedAt,
      run: async () => {
        const match = {
          ...ref,
          projectId,
          messageId,
          messageCreatedAt: null,
          source: "assistant" as const,
          snippet: "",
        };
        appAtomRegistry.set(pendingThreadSearchJumpAtom, match);
        try {
          await navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
        } catch (error) {
          if (appAtomRegistry.get(pendingThreadSearchJumpAtom) === match)
            appAtomRegistry.set(pendingThreadSearchJumpAtom, null);
          throw error;
        }
      },
    }));
  const offline = [...computers.keys()].some((id) => !ids.includes(id));
  const failed = failedEnvironmentIds.length > 0;
  const status = [
    offline && ids.length > 0 ? "Only connected computers are shown." : null,
    isLoading ? "Loading archived chats…" : failed ? "Could not load some archived chats." : null,
  ]
    .filter(Boolean)
    .join(" ");
  return {
    groups: items.length
      ? [
          {
            value: "pinned-messages",
            label: "Pinned messages",
            items: holdChatRows(items, heldKeys),
          },
        ]
      : [],
    empty: !ids.length
      ? "Connect a computer to see pinned messages."
      : isLoading
        ? "Looking for pinned messages…"
        : query.trim()
          ? "No matching pinned messages."
          : failed || offline
            ? "No pins in the available chats."
            : "Choose Pin message on an agent reply to save it here.",
    status: isLoading && !items.length && !offline ? null : status,
    retry: !isLoading && failed ? refresh : null,
  };
}
