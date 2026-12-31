import {
  isHelperThreadId,
  THREAD_LINKS_LIMIT,
  type CommandId,
  type EnvironmentId,
  type ServerProvider,
  type ThreadId,
  type ThreadLinkError,
  type ThreadLinkRemoteAudience,
  type ThreadLinkRemoteEndedReason,
  type ThreadLinkRemoteShell,
  type ThreadRemoteLinkCommand,
} from "@t3tools/contracts";
import { parseRemoteLinkInviteDeepLink } from "@t3tools/shared/linkInviteDeepLink";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import { resolveSelectableModel } from "@t3tools/shared/model";

import { goneModelName } from "./composerModelDisplay.ts";
import { ENCRYPTED_ONLY_LABEL } from "./connection/encryptedOnly.ts";
import { displayThreadTitle, privacyLabel } from "./privacy.ts";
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
  return goneModelName(modelSelection.model);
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

/** Only for display. Each no-project chat still has a distinct folder when linking. */
export function linkFolderDisplay(
  path: string | null,
  scratchRoot: string | null | undefined,
  privacy: boolean,
): { readonly label: string; readonly path?: string } {
  if (path === null) return { label: "No folder" };
  if (privacy) return { label: "Folder hidden" };
  if (workspaceRelativeFilePath(path, scratchRoot) !== null) return { label: "No project" };
  return { label: linkShortFolder(path), path };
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

/**
 * The links a chat's header and list row speak of. An ended link stays on its chat until somebody
 * unlinks it; it is only named while no other link is left, and is not counted beside one.
 */
export function standingLinkEntries(
  entries: ReadonlyArray<ThreadLinkEntry>,
): ReadonlyArray<ThreadLinkEntry> {
  const standing = entries.filter(
    (entry) => entry.kind === "local" || entry.remote.state !== "ended",
  );
  return standing.length > 0 ? standing : entries;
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
      return "To create invites here, sign in to T3 Connect in Settings › Connections. Or paste their invite.";
    case "encryption-required":
      return `Turn off “${ENCRYPTED_ONLY_LABEL}” on this computer to link with another one.`;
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
  return displayThreadTitle(remote.peerName.trim()) || "The other computer";
}

/** The one-line remote-link row in the chat header. Only an approved link says "Linked with". */
export function remoteLinkRowLabel(
  remote: Pick<ThreadLinkRemoteShell, "peerName" | "role" | "state">,
  fallbackLabel?: string | null,
): string {
  if (remote.state === "pending" && remote.role === "dialer") {
    return "Waiting for approval on the other computer";
  }
  if (remote.state === "pending") return `“${remoteLinkPeerName(remote)}” wants to link`;
  if (remote.state === "invited") return "Link invite not used yet";
  if (remote.state === "ended") return `Link with “${remoteLinkPeerName(remote)}” ended`;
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
  /** Drawn by the web and desktop menus; the phone picks its own. */
  readonly icon?: string;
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

/** The same named peer actions feed the web, desktop and native phone menus. */
export function threadLinkActionMenuItems(input: {
  readonly thread: Parameters<typeof canLinkChat>[0] & LinkShell;
  readonly supported: boolean;
  readonly remoteSupported: boolean;
  readonly permitted: boolean;
  readonly localPeerLabel?: ((peerThreadId: ThreadId) => string | null) | undefined;
}): ReadonlyArray<ThreadLinkActionMenuEntry> {
  if (!input.supported || !canLinkChat(input.thread)) return [];
  const entries = threadLinkEntries(input.thread).filter(
    (entry) => input.remoteSupported || entry.kind === "local",
  );
  const localPeerLabel = input.localPeerLabel ?? (() => null);
  const peers = entries.map((entry) => {
    const name = linkedEntryLabel(entry, localPeerLabel);
    const linkId = entry.link.id;
    const actions: ThreadLinkActionMenuEntry[] = [
      entry.kind === "local"
        ? {
            id: `open-linked-chat:${linkId}`,
            label: `Open ${name}`,
            icon: "square-arrow-out-up-right",
          }
        : {
            id: `link-settings:${linkId}`,
            label: `Link settings for ${name}…`,
            icon: "settings",
          },
    ];
    if (input.permitted) {
      actions.push({
        id: `unlink-chat:${linkId}`,
        label: `Unlink ${name}`,
        icon: "unlink-2",
        destructive: true,
      });
    }
    return { id: `linked-chat:${linkId}`, label: name, children: actions };
  });

  const items: ThreadLinkActionMenuEntry[] = [];
  if (peers.length === 1) items.push(...peers[0]!.children);
  if (peers.length > 1)
    items.push({ id: "linked-chats", label: "Linked chats", icon: "link-2", children: peers });
  if (input.remoteSupported && input.permitted && peers.length < THREAD_LINKS_LIMIT) {
    items.push({ id: "link-chat", label: "Link to another chat…", icon: "link-2" });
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

/**
 * Resolves the match code for a just-pasted remote link: prefers the live shell entry (which
 * updates when `welcome` arrives from older hosts that omit `match_code` on `/oauth/token`),
 * falling back to the initial paste response. Always returns a non-empty string or `null`,
 * never a blank string.
 */
export function pendingRemoteLinkMatchCode(
  thread: LinkShell | null | undefined,
  linkId: string | null | undefined,
  initialMatchCode?: string | null | undefined,
): string | null {
  const entry = linkId ? threadLinkEntryById(thread, linkId) : undefined;
  const fromShell =
    entry?.kind === "remote" && entry.remote.state === "pending"
      ? entry.remote.matchCode?.trim()
      : undefined;
  if (fromShell) return fromShell;
  const fromInitial = initialMatchCode?.trim();
  return fromInitial ? fromInitial : null;
}

/**
 * What became of a link a screen just made or pasted, for the box that waits on it. `null` while
 * nothing has happened yet, also before the chat has heard of the link.
 */
export function remoteLinkOutcomeText(
  thread: LinkShell | null | undefined,
  linkId: string | null | undefined,
  hideNames = false,
): string | null {
  const entry = linkId ? threadLinkEntryById(thread, linkId) : undefined;
  if (entry?.kind !== "remote") return null;
  const { remote } = entry;
  switch (remote.state) {
    case "active":
      return `Linked with “${privacyLabel(hideNames && !!remote.peerName.trim(), "Chat", entry.link.id, remoteLinkPeerName(remote))}”`;
    case "ended":
      return remote.endedReason
        ? remoteLinkEndedReasonText(remote.endedReason)
        : "This link has ended";
    case "pending":
      return remote.role === "host"
        ? "Your invite was used. Approve the request in this chat."
        : null;
    case "invited":
      return null;
  }
}

/** Default in-memory retention for an unconsumed deep-linked invite (~10 minutes). */
export const PENDING_REMOTE_LINK_INVITE_TTL_MS = 10 * 60 * 1_000;

/**
 * In-memory pre-fill state for a remote link invite opened via a `t3code://link/<host>#v=1&s=…`
 * deep link (or direct `https://<host>/link#v=1&s=…` handoff).
 *
 * Security invariants:
 * - Lives strictly in memory (never persisted to localStorage, URL history, or logs) and expires
 *   automatically after `PENDING_REMOTE_LINK_INVITE_TTL_MS` (~10 minutes) so unconsumed secrets
 *   are not retained indefinitely.
 * - Receiving a deep link NEVER auto-redeems or auto-accepts; the user still picks a chat,
 *   confirms (and enables `remoteLinks` if off), presses Link, and the host still approves.
 */
export interface PendingRemoteLinkInvite {
  /** Monotonic sequence number so repeated clicks on the same invite still signal a fresh arrival. */
  readonly seq: number;
  /** Canonical `https://<host>/link#v=1&s=<secret>` ready to pre-fill the paste input. */
  readonly inviteUrl: string;
  /** Canonical `https://<host>` origin, safe to show in UI without exposing the secret. */
  readonly origin: string;
  /** Hostname (`<host>`), safe to show in UI without exposing the secret. */
  readonly host: string;
  /** Epoch ms when this pending invite was received. */
  readonly receivedAt: number;
  /** Epoch ms after which this pending invite is automatically cleared. */
  readonly expiresAt: number;
}

export interface PendingRemoteLinkInviteStoreOptions {
  readonly ttlMs?: number;
  readonly now?: () => number;
}

export interface PendingRemoteLinkInviteStore {
  readonly get: () => PendingRemoteLinkInvite | null;
  readonly receiveDeepLink: (rawUrl: string) => PendingRemoteLinkInvite | null;
  readonly clear: () => void;
  readonly subscribe: (listener: () => void) => () => void;
  readonly hasSubscribers: () => boolean;
}

export function createPendingRemoteLinkInviteStore(
  options?: PendingRemoteLinkInviteStoreOptions,
): PendingRemoteLinkInviteStore {
  const ttlMs = options?.ttlMs ?? PENDING_REMOTE_LINK_INVITE_TTL_MS;
  // @effect-diagnostics-next-line globalDate:off - synchronous React external store outside Effect runtime.
  const now = options?.now ?? (() => Date.now());
  let current: PendingRemoteLinkInvite | null = null;
  let seq = 0;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const cancelTimer = () => {
    if (expiryTimer !== undefined) {
      clearTimeout(expiryTimer);
      expiryTimer = undefined;
    }
  };
  return {
    get: () => {
      if (current !== null && now() >= current.expiresAt) {
        cancelTimer();
        current = null;
      }
      return current;
    },
    receiveDeepLink: (rawUrl) => {
      const parsed = parseRemoteLinkInviteDeepLink(rawUrl);
      if (parsed === null) return null;
      cancelTimer();
      seq += 1;
      const receivedAt = now();
      const capturedSeq = seq;
      current = {
        seq: capturedSeq,
        inviteUrl: parsed.inviteUrl,
        origin: parsed.origin,
        host: parsed.host,
        receivedAt,
        expiresAt: receivedAt + ttlMs,
      };
      if (ttlMs > 0) {
        // @effect-diagnostics-next-line globalTimers:off - synchronous React external store outside Effect runtime.
        expiryTimer = setTimeout(() => {
          expiryTimer = undefined;
          if (current !== null && current.seq === capturedSeq) {
            current = null;
            notify();
          }
        }, ttlMs);
        if (typeof expiryTimer === "object" && expiryTimer !== null && "unref" in expiryTimer) {
          (expiryTimer as { unref: () => void }).unref();
        }
      }
      notify();
      return current;
    },
    clear: () => {
      cancelTimer();
      if (current === null) return;
      current = null;
      notify();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    hasSubscribers: () => listeners.size > 0,
  };
}

/** App-wide in-memory pre-fill store for deep-linked remote link invites. */
export const pendingRemoteLinkInviteStore = createPendingRemoteLinkInviteStore();

/** How many recent chats an opened invite offers. */
export const INVITE_CHAT_CHOICES = 6;

type InviteComputer = { readonly settings: { readonly remoteLinks?: boolean | undefined } };

/**
 * The chats an opened invite can link, newest first: top-level chats on computers that can link
 * with other computers. `remoteLinks` is absent on computers that can't.
 */
export function remoteLinkInviteChats<T extends EnvironmentThreadShell>(
  shells: ReadonlyArray<T>,
  computers: ReadonlyMap<EnvironmentId, InviteComputer>,
): ReadonlyArray<T> {
  return shells
    .filter(
      (shell) =>
        computers.get(shell.environmentId)?.settings.remoteLinks !== undefined &&
        canLinkChat(shell),
    )
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    .slice(0, INVITE_CHAT_CHOICES);
}

/**
 * The `paste-invite` request for the picked chat, sent to that chat's computer. A computer with
 * linking off turns it on in the same step; the dialog says so first.
 */
export function remoteLinkInviteRequest(input: {
  readonly commandId: CommandId;
  readonly threadId: ThreadId;
  readonly inviteUrl: string;
  readonly audience: ThreadLinkRemoteAudience;
  readonly writing: boolean;
  readonly remoteLinks: boolean | undefined;
}): Extract<ThreadRemoteLinkCommand, { readonly action: "paste-invite" }> {
  return {
    action: "paste-invite",
    commandId: input.commandId,
    threadId: input.threadId,
    inviteUrl: input.inviteUrl,
    audience: input.audience,
    ...(input.writing ? { folderWrite: true } : {}),
    ...(input.remoteLinks === false ? { enableRemoteLinks: true } : {}),
  };
}

/**
 * What linking the picked chat lets the inviter do, shown under "Invite from <host>." The inviter
 * is also the one who approves, so the line says what approval opens instead of promising safety.
 */
export function remoteLinkInviteNote(writing: boolean): string {
  return `Pick a chat here to link with theirs. Once they approve, their agent can message that chat and ${
    writing ? "change" : "read"
  } files in its folder. Only link with people you trust.`;
}
