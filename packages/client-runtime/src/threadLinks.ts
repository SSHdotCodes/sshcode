import {
  isHelperThreadId,
  THREAD_LINKS_LIMIT,
  type ServerProvider,
  type ThreadId,
  type ThreadLinkError,
  type ThreadLinkRemoteEndedReason,
  type ThreadLinkRemoteShell,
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

type ShellLink = NonNullable<EnvironmentThreadShell["threadLinks"]>[number];

/** One link as a client shows it: a local peer thread, or a remote computer from `remote`. */
export type ThreadLinkEntry =
  | {
      readonly kind: "local";
      readonly link: ShellLink;
      readonly peerThreadId: ThreadId;
    }
  | {
      readonly kind: "remote";
      readonly link: ShellLink;
      readonly remote: ThreadLinkRemoteShell;
    };

/**
 * Every visible link of a chat in link order. A remote link deliberately has no local peer id:
 * its `memberIds` contains only this chat, so readers must use `remote` rather than
 * `linkedPeerIds`.
 */
export function threadLinkEntries(
  thread: LinkShell | null | undefined,
): ReadonlyArray<ThreadLinkEntry> {
  const id = thread?.id;
  if (id === undefined) return [];
  return threadLinksOf(thread).flatMap((link): ThreadLinkEntry[] => {
    if (link.remote !== undefined) return [{ kind: "remote" as const, link, remote: link.remote }];
    const peerThreadId = link.memberIds.find((memberId) => memberId !== id);
    return peerThreadId === undefined ? [] : [{ kind: "local" as const, link, peerThreadId }];
  });
}

/** Remote links only, in link order. */
export function remoteThreadLinkEntries(thread: LinkShell | null | undefined) {
  return threadLinkEntries(thread).filter(
    (entry): entry is Extract<ThreadLinkEntry, { kind: "remote" }> => entry.kind === "remote",
  );
}

/** Finds the visible entry for a link id. */
export function threadLinkEntryById(
  thread: LinkShell | null | undefined,
  linkId: string,
): ThreadLinkEntry | undefined {
  return threadLinkEntries(thread).find((entry) => entry.link.id === linkId);
}

/** Both halves of the capability: links exist, and this server speaks `threadLinks.remote`. */
export function supportsRemoteThreadLinks(capabilities: {
  readonly threadLinks?: boolean | undefined;
  readonly threadLinksRemote?: boolean | undefined;
}): boolean {
  return capabilities.threadLinks === true && capabilities.threadLinksRemote === true;
}

/** What an ended remote link says, verbatim from the design. */
export function remoteLinkEndedReasonText(reason: ThreadLinkRemoteEndedReason): string {
  switch (reason) {
    case "declined":
      return "The other side declined";
    case "peer-unlinked":
      return "The other side ended this link";
    case "encryption":
      return "Ended: this computer requires end-to-end encryption";
    case "peer-encryption":
      return "Ended: the other computer requires end-to-end encryption";
    case "silent":
      return "Ended after 30 days without contact";
    case "expired":
      return "The invite expired";
  }
}

/** The screen words for the remote-link failure reasons; anything else is the server's message. */
export function remoteLinkErrorText(error: Pick<ThreadLinkError, "message" | "reason">): string {
  switch (error.reason) {
    case "no-guest-address":
      return "This computer has no guest address, so it cannot create invites. Create the invite on the other computer and paste it here, or set up a guest address in Settings › Connections.";
    case "encryption-required":
      return "Links to other computers are off while this computer requires end-to-end encryption.";
    case "invite-invalid":
      return "This is not a valid SSHCode link invite, or it has expired.";
    case "peer-too-old":
      return "The other SSHCode is too old for linking.";
    case "link-limit":
      return "This chat already has four links.";
    default:
      return error.message;
  }
}

/** A remote peer's screen name when its first facts have not arrived yet. */
export function remoteLinkPeerName(remote: Pick<ThreadLinkRemoteShell, "peerName">): string {
  return remote.peerName.trim() || "The other computer";
}

/** The one-line remote-link row in the chat header. */
export function remoteLinkRowLabel(
  remote: Pick<ThreadLinkRemoteShell, "peerName" | "role" | "state">,
  fallbackLabel?: string | null,
): string {
  if (remote.state === "pending" && remote.role === "dialer") {
    return "Waiting for approval on the other computer";
  }
  return fallbackLabel ?? `Linked with “${remoteLinkPeerName(remote)}” · another computer`;
}

export function linkWriteWarning(peer = "The linked chat"): string {
  return `${peer} can create, change, and delete files in your chat’s folder. SSHCode blocks hidden files, agent settings, secrets, and ignored files. Source and build files can be changed, including code that runs when you or your agent install, build, test, or commit. Allow writing only for people you trust as collaborators.`;
}

export function remoteLinkFolderAccess(folder: ThreadLinkRemoteShell["peerFolder"]): string {
  return folder === undefined ? "Not shared" : folder.write === true ? "Read and write" : "Read";
}

/**
 * A compact linked-with label for the glyph and the chat header (phone and Mac/web). With two or
 * more links it names no peer: a long first title would hide the count.
 */
export function linkedChatsSummary(firstName: string | null, count: number): string | null {
  if (count <= 0) return null;
  if (count > 1) return `${count} linked chats`;
  return firstName === null ? null : `Linked with “${firstName}”`;
}

export type ThreadLinkActionMenuEntry = {
  readonly id: string;
  readonly label: string;
  readonly destructive?: boolean;
  readonly children?: ReadonlyArray<ThreadLinkActionMenuEntry>;
};

const linkedEntryLabel = (
  entry: ThreadLinkEntry,
  localPeerLabel: (peerThreadId: ThreadId) => string | null,
) =>
  entry.kind === "remote"
    ? remoteLinkPeerName(entry.remote)
    : (localPeerLabel(entry.peerThreadId) ?? "Linked chat");

const openAction = (entry: Extract<ThreadLinkEntry, { kind: "local" }>) => ({
  id: `open-linked-chat:${entry.link.id}`,
  label: "Open",
});
const settingsAction = (entry: Extract<ThreadLinkEntry, { kind: "remote" }>) => ({
  id: `link-settings:${entry.link.id}`,
  label: "Link settings…",
});
const unlinkAction = (entry: ThreadLinkEntry) => ({
  id: `unlink-chat:${entry.link.id}`,
  label: "Unlink",
  destructive: true,
});

/**
 * The structured Link actions for the web's native/fallback context menus. Without the remote
 * capability this intentionally returns the pre-L8 flat model, so an old server changes nothing.
 */
export function threadLinkActionMenuItems(input: {
  readonly thread: Parameters<typeof canLinkChat>[0] & LinkShell;
  readonly supported: boolean;
  readonly remoteSupported: boolean;
  readonly permitted: boolean;
  readonly localPeerLabel?: ((peerThreadId: ThreadId) => string | null) | undefined;
}): ReadonlyArray<ThreadLinkActionMenuEntry> {
  // Without links to other computers (the owner's switch is off, or an older server) a chat
  // starts no link: chats on one computer already message each other. What shows or ends an
  // existing link stays.
  if (!input.remoteSupported) {
    return threadLinkMenuItems(input)
      .filter((item) => item.id !== "link-chat")
      .map((item) => ({ id: item.id, label: item.label }));
  }
  if (!input.supported || !canLinkChat(input.thread)) return [];
  const entries = threadLinkEntries(input.thread);
  const localPeerLabel = input.localPeerLabel ?? (() => null);
  const items: ThreadLinkActionMenuEntry[] = [];
  if (entries.length === 1) {
    const entry = entries[0]!;
    items.push(
      entry.kind === "local"
        ? { ...openAction(entry), label: "Open linked chat" }
        : settingsAction(entry),
    );
    if (input.permitted) items.push(unlinkAction(entry));
  } else if (entries.length > 1) {
    items.push({
      id: "linked-chats",
      label: "Linked chats",
      children: entries.map((entry) => ({
        id: `linked-chat:${entry.link.id}`,
        label: linkedEntryLabel(entry, localPeerLabel),
        children: [
          ...(entry.kind === "local" ? [openAction(entry)] : [settingsAction(entry)]),
          ...(input.permitted ? [unlinkAction(entry)] : []),
        ],
      })),
    });
  }
  if (input.permitted && entries.length < THREAD_LINKS_LIMIT) {
    items.push({ id: "link-chat", label: "Link to another chat…" });
  }
  return items;
}

/** Parses the menu ids produced by `threadLinkActionMenuItems`. */
export function parseThreadLinkActionId(
  id: string,
):
  | { readonly action: "link-chat" }
  | { readonly action: "open" | "settings" | "unlink"; readonly linkId: string }
  | null {
  if (id === "link-chat") return { action: "link-chat" };
  const prefix = id.startsWith("open-linked-chat:")
    ? "open-linked-chat:"
    : id.startsWith("link-settings:")
      ? "link-settings:"
      : id.startsWith("unlink-chat:")
        ? "unlink-chat:"
        : null;
  if (prefix === null) {
    // The pre-L8 flat rows still occur on one-link legacy menus.
    if (id === "open-linked-chat" || id === "unlink-chat") {
      return { action: id === "open-linked-chat" ? "open" : "unlink", linkId: "" };
    }
    return null;
  }
  const linkId = id.slice(prefix.length);
  return {
    action:
      prefix === "open-linked-chat:" ? "open" : prefix === "link-settings:" ? "settings" : "unlink",
    linkId,
  };
}

/** Count row shown in Overview when incoming remote messages wait for review. */
export function remoteHeldNeedsYouText(count: number, peerName: string): string {
  return `${count} message${count === 1 ? "" : "s"} from “${peerName}” to review`;
}
