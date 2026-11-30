import {
  isHelperThreadId,
  THREAD_LINKS_LIMIT,
  type ServerProvider,
  type ThreadId,
} from "@t3tools/contracts";
import { formatModelSlugName, resolveSelectableModel } from "@t3tools/shared/model";

import type { EnvironmentThreadShell } from "./state/models.ts";

type LinkShell = Pick<EnvironmentThreadShell, "id" | "threadLink" | "threadLinks">;

/** Every link record of a chat, in link order; an older server sends only `threadLink`. */
export function threadLinksOf<L>(
  thread:
    | {
        readonly threadLink?: L | undefined;
        readonly threadLinks?: ReadonlyArray<L> | undefined;
      }
    | null
    | undefined,
): ReadonlyArray<L> {
  if (thread == null) return [];
  if (thread.threadLinks !== undefined) return thread.threadLinks;
  return thread.threadLink === undefined ? [] : [thread.threadLink];
}

/** The chats this chat is linked with, one per link. Every client reads a chat's links here. */
export function linkedPeerIds(thread: LinkShell | null | undefined): ReadonlyArray<ThreadId> {
  return threadLinksOf(thread).flatMap((link) => link.memberIds.filter((id) => id !== thread?.id));
}

/** The link record that joins this chat to `peerId`, for its id and pause state. */
export function threadLinkWith(thread: LinkShell | null | undefined, peerId: ThreadId) {
  return threadLinksOf(thread).find((link) => link.memberIds.includes(peerId));
}

/** Subagents, archived or deleted chats, comparisons and helper chats never take a link. */
export function canLinkChat(
  thread: Pick<EnvironmentThreadShell, "id" | "lineage" | "archivedAt" | "deletedAt" | "source">,
) {
  return (
    thread.lineage.relationshipToParent !== "subagent" &&
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    !thread.source.comparison &&
    !isHelperThreadId(thread.id)
  );
}

const runtimeRank = { "approval-required": 0, "auto-accept-edits": 1, auto: 2, "full-access": 3 };

/** The server only lets a chat send to one whose modes are no wider than its own. */
export function linkDirectionNote(
  first: Pick<EnvironmentThreadShell, "runtimeMode" | "interactionMode">,
  second: Pick<EnvironmentThreadShell, "runtimeMode" | "interactionMode">,
  firstTitle: string,
  secondTitle: string,
) {
  const canSend = (from: typeof first, to: typeof second) =>
    runtimeRank[from.runtimeMode] >= runtimeRank[to.runtimeMode] &&
    (from.interactionMode === "default" || to.interactionMode === "plan");
  const forward = canSend(first, second);
  const reverse = canSend(second, first);
  if (forward && reverse) return null;
  if (!forward && !reverse) return "These chats’ modes block sends in both directions.";
  return forward
    ? `Only “${firstTitle}” can send to “${secondTitle}”.`
    : `Only “${secondTitle}” can send to “${firstTitle}”.`;
}

/**
 * Chats `source` can link to: same server, not itself, not already linked to it, under the link
 * limit, newest first.
 */
export function linkCandidates<T extends EnvironmentThreadShell>(
  threads: ReadonlyArray<T>,
  source: Pick<EnvironmentThreadShell, "id" | "environmentId"> & Partial<LinkShell>,
): T[] {
  const linked = new Set(linkedPeerIds(source));
  if (threadLinksOf(source).length >= THREAD_LINKS_LIMIT) return [];
  return threads
    .filter(
      (thread) =>
        thread.environmentId === source.environmentId &&
        thread.id !== source.id &&
        !linked.has(thread.id) &&
        threadLinksOf(thread).length < THREAD_LINKS_LIMIT &&
        canLinkChat(thread),
    )
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

export type LinkMenuItemId = "link-chat" | "open-linked-chat" | "unlink-chat";

/**
 * The Link items of one chat's menu. `supported` is the server capability, `permitted` the
 * client's grant for the Link command; a click must recheck the grant before it acts.
 */
export function threadLinkMenuItems(input: {
  readonly thread: Parameters<typeof canLinkChat>[0] & LinkShell;
  readonly supported: boolean;
  readonly permitted: boolean;
}): Array<{ readonly id: LinkMenuItemId; readonly label: string; readonly icon: string }> {
  if (!input.supported || !canLinkChat(input.thread)) return [];
  if (linkedPeerIds(input.thread).length > 0)
    return [
      { id: "open-linked-chat", label: "Open linked chat", icon: "square-arrow-out-up-right" },
      ...(input.permitted
        ? [{ id: "unlink-chat" as const, label: "Unlink", icon: "unlink-2" }]
        : []),
    ];
  return input.permitted
    ? [{ id: "link-chat", label: "Link to another chat…", icon: "link-2" }]
    : [];
}

/** Human-readable model name for a chat in the Link picker, matching the model picker. */
export function linkModelDisplayName(
  modelSelection: Pick<EnvironmentThreadShell["modelSelection"], "instanceId" | "model">,
  providers: ReadonlyArray<ServerProvider>,
): string {
  const provider = providers.find((entry) => entry.instanceId === modelSelection.instanceId);
  const resolvedSlug = provider
    ? resolveSelectableModel(provider.driver, modelSelection.model, provider.models)
    : null;
  const known = provider?.models.find(
    (candidate) => candidate.slug === (resolvedSlug ?? modelSelection.model),
  );
  if (known) return known.name;
  return formatModelSlugName(modelSelection.model);
}

export type LinkFolderChoice = "from" | "other" | "separate";

/** The chat whose folder both agents are told to use, or null when each keeps its own. */
export function linkWorkspaceThreadId(input: {
  readonly sourceId: ThreadId;
  readonly peerId: ThreadId;
  readonly sameFolder: boolean;
  readonly choice: LinkFolderChoice;
}): ThreadId | null {
  if (input.sameFolder || input.choice === "from") return input.sourceId;
  return input.choice === "other" ? input.peerId : null;
}

/** The last segment of a folder path, as the picker's short label. */
export function linkShortFolder(path: string): string {
  const parts = path.split(/[/\\]/u).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

/** Whether any of a candidate's shown values contains the search text. */
export function matchesLinkSearch(values: ReadonlyArray<string>, query: string): boolean {
  const search = query.trim().toLowerCase();
  return values.some((value) => value.toLowerCase().includes(search));
}
