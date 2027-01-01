import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { unwrapToolCall } from "@t3tools/shared/cards";
import {
  resolveT3McpDispatch,
  resolveT3McpToolId,
  T3_MCP_DISPATCH_TOOL,
} from "@t3tools/shared/t3McpToolPresentation";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as ProjectionStore from "./ProjectionStore.ts";
import {
  EventId,
  type EnvironmentId,
  type MessageId,
  type OrchestrationV2ConversationMessage,
  type RunId,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  type ThreadLink,
  type ThreadLinkGuard,
  type ThreadLinkPeer,
  type ThreadLinkRemote,
  type ThreadLinkRemoteShell,
  type ThreadLinkShell,
  ProviderInstanceId,
  type ThreadId,
  type ProviderThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import {
  graphemes,
  linkedPeerPrompt,
  linkPeerTitle,
  linkText,
  plainLinkText,
  remoteLinkShortId,
  shortLinkId,
} from "@t3tools/provider-core/server/linkedPeerText";
import { exceededDispatchModeLimit } from "./DispatchModeLimit.ts";

export { linkedPeerPrompt, linkPeerTitle };

export const LINK_PEER_WRITE_DENIED =
  "Linked chats can only message each other; the user changes anything else.";
export const LINK_PEER_REPLY_NOTICE = "Replies come through explicit peer sends.";
export const LINK_PEER_TEXT_ONLY = "Linked chats can send text only.";
export const LINK_SUBAGENT_DENIED = "Only the linked chat itself reaches its linked chat.";
export const LINK_PEER_RESTART_DENIED = "Linked chats send with mode auto, queue or steer.";
export const LINK_ATTACHED_SEND_NOTICE = "Sent. Its reply won’t come here.";
export const LINK_FILES_TOOL = "t3_link_files";
export const LINK_REMOTE_SEND_ONLY =
  "That chat is on another computer: only t3_thread_send reaches it. Its replies arrive as messages.";

function writtenByOwner(message: OrchestrationV2ConversationMessage): boolean {
  return (
    message.role === "user" &&
    message.createdBy === "user" &&
    (message.creationSource === "web" || message.creationSource === "mobile") &&
    !message.id.startsWith("guest-message-") &&
    message.linkedPeer === undefined &&
    message.senderThreadId === undefined &&
    message.remoteSenderThreadId === undefined &&
    message.senderLabel === undefined &&
    message.awaySender === undefined &&
    message.scheduledTaskId === undefined &&
    message.notification === undefined &&
    message.delegatedCompletion === undefined
  );
}

/**
 * The chats the owner attached in `runId`: the thread records of the messages they wrote in that
 * run, its first or one steered into it. Ids come from the records alone. The text only rules a
 * record out: editing a queued message can take its chip away and leave the record behind.
 * `peerWroteSince` when a linked chat's message has joined the run after that one.
 */
export function attachedLinkTargets(
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  runId: RunId,
): ReadonlyArray<{
  readonly messageId: MessageId;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly peerWroteSince: boolean;
}> {
  return messages.flatMap((message) => {
    if (message.runId !== runId || message.context === undefined || !writtenByOwner(message))
      return [];
    // A message is dated when it joins the run, also one that waited in the queue first.
    const peerWroteSince = messages.some(
      (other) =>
        other.runId === runId &&
        other.linkedPeer !== undefined &&
        DateTime.isGreaterThanOrEqualTo(other.createdAt, message.createdAt),
    );
    const shown = new Set<string>(
      collectComposerContextReferences(message.text).map((reference) => reference.contextId),
    );
    // Deduplicate per owner message so repeating a chip in one message still grants one send.
    const seenTargets = new Set<string>();
    return message.context.records.flatMap((record) => {
      if (record.kind !== "thread" || !("threadId" in record) || !shown.has(record.contextId))
        return [];
      const key = `${record.environmentId}\0${record.threadId}`;
      if (seenTargets.has(key)) return [];
      seenTargets.add(key);
      return [
        {
          messageId: message.id,
          environmentId: record.environmentId,
          threadId: record.threadId,
          peerWroteSince,
        },
      ];
    });
  });
}

type LinkHolder<L> = {
  readonly threadLink?: L | undefined;
  readonly threadLinks?: ReadonlyArray<L> | undefined;
};

/**
 * Every link a chat holds, in link order. `threadLinks` is authoritative; a record written
 * before several links has only `threadLink`.
 */
export function linksOf<L>(thread: LinkHolder<L> | null | undefined): ReadonlyArray<L> {
  if (thread == null) return [];
  if (thread.threadLinks !== undefined) return thread.threadLinks;
  return thread.threadLink === undefined ? [] : [thread.threadLink];
}

export function linkById<L extends { readonly id: string }>(
  thread: LinkHolder<L> | null | undefined,
  linkId: string,
): L | undefined {
  return linksOf(thread).find((link) => link.id === linkId);
}

/**
 * The link a message may still run through: a link to another computer counts only while active
 * (an ended one stays on the chat until unlinked, but delivers nothing).
 */
export function liveLinkById<L extends { readonly id: string }>(
  thread: LinkHolder<L> | null | undefined,
  linkId: string,
): L | undefined {
  const link = linkById(thread, linkId);
  const remote = (link as { readonly remote?: { readonly state: string } } | undefined)?.remote;
  return remote !== undefined && remote.state !== "active" ? undefined : link;
}

const NON_BINDING_ENDED_REASONS: ReadonlySet<string> = new Set([
  "declined",
  "encryption",
  "silent",
  "expired",
]);

/**
 * Whether a link still binds its chat for access restrictions: local links bind until unlinked,
 * and remote links bind while invited (unexpired), pending, active, or ended by the peer
 * (`peer-unlinked`, `peer-encryption`) — releasing only when the owner unlinks. Ended links that
 * could never have started a peer turn (`declined`, `encryption`, `silent`, `expired`) release at
 * once. Unknown or missing `endedReason` fails closed.
 */
export function isBindingLink(
  link: {
    readonly remote?:
      | {
          readonly state: string;
          readonly endedReason?: string | undefined;
          readonly inviteExpiresAt?: string | undefined;
        }
      | undefined;
  },
  nowMs?: number,
): boolean {
  if (link.remote === undefined) return true;
  if (link.remote.state === "ended") {
    return (
      link.remote.endedReason === undefined ||
      !NON_BINDING_ENDED_REASONS.has(link.remote.endedReason)
    );
  }
  if (
    link.remote.state === "invited" &&
    nowMs !== undefined &&
    link.remote.inviteExpiresAt !== undefined
  ) {
    const expiresAt = Date.parse(link.remote.inviteExpiresAt);
    if (Number.isFinite(expiresAt) && expiresAt <= nowMs) return false;
  }
  return true;
}

/**
 * Links on `thread` that still bind access restrictions (local + active/pending/unexpired or
 * peer-ended remote).
 */
export function bindingLinksOf<
  L extends {
    readonly remote?:
      | {
          readonly state: string;
          readonly endedReason?: string | undefined;
          readonly inviteExpiresAt?: string | undefined;
        }
      | undefined;
  },
>(thread: LinkHolder<L> | null | undefined, nowMs?: number): ReadonlyArray<L> {
  return linksOf(thread).filter((link) => isBindingLink(link, nowMs));
}

/** The link that joins `left` and `right`, as `left` holds it, when both still hold it. */
export function sharedLink(
  left: Pick<OrchestrationV2AppThread, "id" | "threadLink" | "threadLinks">,
  right: Pick<OrchestrationV2AppThread, "id" | "threadLink" | "threadLinks">,
): ThreadLink | undefined {
  if (left.id === right.id) return undefined;
  return linksOf(left).find(
    (link) => link.memberIds.includes(right.id) && linkById(right, link.id) !== undefined,
  );
}

/**
 * Whether another person's agent may be behind what `thread` writes: it is linked to their
 * computer, or locally linked (over any number of hops) to a chat that is, or to a peer that
 * cannot be read.
 */
export const reachesOtherPerson = Effect.fnUntraced(function* <E>(
  thread: Pick<OrchestrationV2ThreadShell, "id" | "threadLink" | "threadLinks">,
  getThreadShell: (threadId: ThreadId) => Effect.Effect<OrchestrationV2ThreadShell | null, E>,
) {
  const now = yield* Clock.currentTimeMillis;
  const seen = new Set<ThreadId>([thread.id]);
  let chats: ReadonlyArray<typeof thread> = [thread];
  while (chats.length > 0) {
    const links = chats.flatMap((chat) => bindingLinksOf(chat, now));
    if (links.some((link) => link.remote?.audience === "other")) return true;
    const peers = links
      .flatMap((link) => (link.remote === undefined ? link.memberIds : []))
      .filter((id) => !seen.has(id) && seen.add(id));
    if (peers.length === 0) break;
    const loaded = yield* Effect.forEach(peers, (id) =>
      getThreadShell(id).pipe(Effect.orElseSucceed(() => null)),
    );
    if (loaded.some((chat) => chat === null)) return true;
    chats = loaded.filter((chat): chat is OrchestrationV2ThreadShell => chat !== null);
  }
  return false;
});

/** Whether `actor` is any of `target`'s linked peers. */
export function isLinkedMember(
  target: LinkHolder<{ readonly memberIds: ReadonlyArray<ThreadId> }> & { readonly id: ThreadId },
  actor: ThreadId,
) {
  return actor !== target.id && linksOf(target).some((link) => link.memberIds.includes(actor));
}

export function deniesLinkedThreadMutation(
  target: Pick<OrchestrationV2ThreadShell, "id" | "threadLink" | "threadLinks">,
  actor: ThreadId,
  commandType: string,
) {
  return actor === target.id
    ? linksOf(target).length > 0 &&
        (commandType === "thread.archive" || commandType === "thread.delete")
    : isLinkedMember(target, actor);
}

/** What clients see of a remote link: never the share id, the dialer's origin or counters. */
export function remoteLinkShell(remote: ThreadLinkRemote): ThreadLinkRemoteShell {
  const {
    shareId: _shareId,
    origin: _origin,
    lastSeenAt: _lastSeenAt,
    peerFactsRev: _rev,
    ...shell
  } = remote;
  return shell;
}

function linkShell(link: ThreadLink): ThreadLinkShell {
  return {
    id: link.id,
    anchorThreadId: link.anchorThreadId,
    memberIds: link.memberIds,
    ...(link.pausedAt === undefined ? {} : { pausedAt: link.pausedAt }),
    ...(link.remote === undefined ? {} : { remote: remoteLinkShell(link.remote) }),
  };
}

/** Provider id every message from a chat on another computer carries. */
export const REMOTE_LINK_PROVIDER = ProviderInstanceId.make("linked-remote");

/** How the agent addresses a remote peer: `link:<uuid>`. */
export const remoteLinkAddress = (linkId: string) => `link:${linkId}`;

/** The link id a `link:<uuid>` reference names, or undefined for any other reference. */
export function remoteLinkIdOf(reference: string): ThreadLink["id"] | undefined {
  const match = /^link:([0-9a-f-]{36})$/u.exec(reference);
  return match?.[1] as ThreadLink["id"] | undefined;
}

export type RemoteThreadLink = ThreadLink & { readonly remote: ThreadLinkRemote };

export const isRemoteLink = (link: ThreadLink | undefined): link is RemoteThreadLink =>
  link?.remote !== undefined;

/**
 * The link of `thread` to another computer that an agent means by `reference`: its address, or the
 * short form every message from there carries (`[link:1a2b3c4d]`), with or without the decoration.
 */
export function remoteLinkNamed<L extends { readonly id: string; readonly remote?: unknown }>(
  thread: LinkHolder<L> | null | undefined,
  reference: string,
): L | undefined {
  const name = /^\[?(?:link:)?([0-9a-zA-Z_-]{8,36})\]?$/u.exec(reference.trim())?.[1];
  if (name === undefined) return undefined;
  const named = linksOf(thread).filter(
    (link) =>
      link.remote !== undefined && (link.id === name || remoteLinkShortId(link.id) === name),
  );
  return named.length === 1 ? named[0] : undefined;
}

/** Whether an agent wrote `reference` as the address of a chat on another computer. */
export const looksLikeRemoteLink = (reference: string) => /^\[?link:/u.test(reference.trim());

/** What an agent hears for a link address its chat does not hold: the ones it does. */
export function unknownLinkMessage(
  thread: LinkHolder<{ readonly id: string; readonly remote?: unknown }> | null | undefined,
) {
  const own = linksOf(thread)
    .filter((link) => link.remote !== undefined)
    .map((link) => remoteLinkAddress(link.id));
  return own.length === 0
    ? "This chat has no such link. It may have been removed."
    : `Unknown link. This chat's: ${own.join(", ")}.`;
}

/** The peer's grant for this side. A pending or ended link grants no access. */
export function remoteLinkFolderAccess(link: RemoteThreadLink) {
  const { state, peerFolder } = link.remote;
  if (state !== "active" || peerFolder?.access !== "read") return undefined;
  return peerFolder.write === true ? "write" : "read";
}

/** Provenance of a message across `link`, from the link record only. */
export function remoteLinkPeer(link: RemoteThreadLink): ThreadLinkPeer {
  return {
    linkId: link.id,
    title: linkPeerTitle(link.remote.peerName),
    providerInstanceId: REMOTE_LINK_PROVIDER,
    remote: true,
  };
}

/** The awareness line for a peer on another computer; its full address so the agent can copy it. */
export function remoteLinkAwareness(link: RemoteThreadLink, files?: "read" | "write"): string {
  const address = remoteLinkAddress(link.id);
  const title = clipUtf8(linkPeerTitle(link.remote.peerName), 40);
  const rawModel =
    link.remote.peerModel === undefined ? "" : clipUtf8(plainLinkText(link.remote.peerModel), 30);
  const details =
    rawModel === "" ? "another computer, model unshared" : `another computer, ${rawModel}`;
  const folder =
    files === undefined ? "" : ` ${files === "write" ? "Edit" : "Read"} files: ${LINK_FILES_TOOL}.`;
  return `SSHCode note: Linked chat “${title}” [${address}] (${details}). t3_thread_send this id when needed or done; skip acks.${folder}\n\n`;
}

/** The shell's link fields; nothing at all for a chat with no link. */
export function threadLinkShell(
  thread: Pick<OrchestrationV2AppThread, "threadLink" | "threadLinks">,
): { threadLink?: ThreadLinkShell; threadLinks?: ReadonlyArray<ThreadLinkShell> } {
  const links = linksOf(thread);
  if (links.length === 0) return {};
  const shells = links.map(linkShell);
  return { threadLink: shells[0]!, threadLinks: shells };
}

/**
 * `thread` holding exactly `links`, with the single field mirroring the first. A chat left with
 * no link also drops its guard, so it reads as never linked.
 */
export function withThreadLinks(
  thread: OrchestrationV2AppThread,
  links: ReadonlyArray<ThreadLink>,
): OrchestrationV2AppThread {
  const { threadLink: _link, threadLinks: _links, threadLinkGuard: guard, ...unlinked } = thread;
  if (links.length === 0) return unlinked;
  return {
    ...unlinked,
    threadLink: links[0]!,
    threadLinks: links,
    ...(guard === undefined ? {} : { threadLinkGuard: guard }),
  };
}

/** `thread` with the copy of `link` it holds replaced. */
export function withLink(thread: OrchestrationV2AppThread, link: ThreadLink) {
  return withThreadLinks(
    thread,
    linksOf(thread).map((entry) => (entry.id === link.id ? link : entry)),
  );
}

export function withGuard(
  thread: OrchestrationV2AppThread,
  guard: ThreadLinkGuard | undefined,
): OrchestrationV2AppThread {
  const { threadLinkGuard: _guard, ...rest } = thread;
  return guard === undefined || Object.keys(guard).length === 0
    ? rest
    : { ...rest, threadLinkGuard: guard };
}

/**
 * `payload` carrying the link state `previous` holds. Routine thread updates are built from
 * copies that can predate a link change, so only a `threadLinkChanged` event sets link state.
 */
export function withLinkStateOf(
  payload: OrchestrationV2AppThread,
  previous:
    | Pick<
        OrchestrationV2AppThread,
        "threadLink" | "threadLinks" | "threadLinkGuard" | "linkedEditNote" | "linkedSteerNotes"
      >
    | undefined,
): OrchestrationV2AppThread {
  if (
    payload.threadLink === previous?.threadLink &&
    payload.threadLinks === previous?.threadLinks &&
    payload.threadLinkGuard === previous?.threadLinkGuard &&
    payload.linkedEditNote === previous?.linkedEditNote &&
    payload.linkedSteerNotes === previous?.linkedSteerNotes
  )
    return payload;
  const {
    threadLink: _link,
    threadLinks: _links,
    threadLinkGuard: _guard,
    linkedEditNote: _editNote,
    linkedSteerNotes: _steerNotes,
    ...rest
  } = payload;
  return {
    ...rest,
    ...(previous?.threadLink === undefined ? {} : { threadLink: previous.threadLink }),
    ...(previous?.threadLinks === undefined ? {} : { threadLinks: previous.threadLinks }),
    ...(previous?.threadLinkGuard === undefined
      ? {}
      : { threadLinkGuard: previous.threadLinkGuard }),
    ...(previous?.linkedEditNote === undefined ? {} : { linkedEditNote: previous.linkedEditNote }),
    ...(previous?.linkedSteerNotes === undefined
      ? {}
      : { linkedSteerNotes: previous.linkedSteerNotes }),
  };
}

/** A committed change to `thread`'s link state; `thread` is the new payload. */
export function threadLinkEvent(
  key: string,
  thread: OrchestrationV2AppThread,
  now: DateTime.Utc,
  resumed = false,
): OrchestrationV2DomainEvent {
  return {
    id: EventId.make(`link:${key}:${thread.id}`),
    threadId: thread.id,
    type: "thread.metadata-updated",
    threadLinkChanged: true,
    ...(resumed ? { threadLinkResumed: true as const } : {}),
    occurredAt: now,
    payload: thread,
  };
}

export function threadLinkNotice(
  key: string,
  thread: OrchestrationV2AppThread,
  peer: OrchestrationV2AppThread,
  linked: boolean,
  now: DateTime.Utc,
): OrchestrationV2DomainEvent {
  const id = linkNoticeItemId(key, thread.id);
  return {
    id: EventId.make(`notice:${id}`),
    threadId: thread.id,
    type: "turn-item.updated",
    occurredAt: now,
    payload: {
      id,
      threadId: thread.id,
      type: "system_notice",
      message: `${linked ? "Linked with" : "Unlinked from"} “${linkPeerTitle(peer.title)}”`,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    },
  };
}

function clipUtf8(text: string, limit: number) {
  if (Buffer.byteLength(text) <= limit) return text;
  // Whole characters only, so a cut never leaves half an emoji.
  let clipped = "";
  let bytes = 0;
  for (const letter of graphemes(text)) {
    bytes += Buffer.byteLength(letter);
    if (bytes > limit - 3) break;
    clipped += letter;
  }
  return `${clipped}…`;
}

export function threadLinkAwareness(input: {
  peer: Pick<OrchestrationV2AppThread, "id" | "title" | "modelSelection">;
  directory: string | null;
  canSend?: boolean;
}): string {
  const { peer, directory } = input;
  const shortId = shortLinkId(peer.id);
  const target = /^[a-zA-Z0-9:_-]{1,64}$/u.test(peer.id)
    ? peer.id === shortId
      ? "this id"
      : peer.id
    : "(find ID via t3_thread_list)";
  const tail =
    input.canSend === false
      ? "Mode blocks sends; read or wait."
      : `t3_thread_send ${target} when needed or done; skip acks.`;
  const title = clipUtf8(linkPeerTitle(peer.title), 40);
  const model = clipUtf8(plainLinkText(peer.modelSelection.model), 36);
  const prefix = `SSHCode note: Linked chat “${title}” [${shortId}] (${model})`;
  const shared =
    directory === null
      ? ", separate folders."
      : `, folder ${clipUtf8(linkText(directory), 300 - Buffer.byteLength(`${prefix}, folder . ${tail}\n\n`))}.`;
  return `${prefix}${shared} ${tail}\n\n`;
}

// Snooze only moves a chat down and mutes it, so a snoozed chat still wakes.
export function inactiveLinkTarget(thread: OrchestrationV2AppThread) {
  return thread.settledOverride === "settled";
}

/** Whether a message across `linkId` waits instead of waking `thread`. */
export function quietLinkTarget(thread: OrchestrationV2AppThread, linkId: string) {
  return (
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    inactiveLinkTarget(thread) ||
    linkById(thread, linkId)?.pausedAt !== undefined
  );
}

export function quietPeerPrompt(
  entries: ReadonlyArray<{ peer: ThreadLinkPeer; text: string; senderThreadId?: ThreadId }>,
) {
  let room = 4_096;
  const prompts: string[] = [];
  for (const { peer, text, senderThreadId } of entries) {
    if (room < 4) break;
    let prompt = clipUtf8(linkedPeerPrompt(peer, text, senderThreadId), room - 1);
    // A byte cut at the line boundary must not put the ellipsis outside the quote.
    const lastLine = prompt.lastIndexOf("\n");
    if (!prompt.startsWith("> ", lastLine + 1)) {
      if (!prompt.includes("\n> ")) break;
      prompt = `${prompt.slice(0, lastLine)}…`;
    }
    prompts.push(prompt);
    room -= Buffer.byteLength(prompt) + 1;
  }
  return { text: prompts.join("\n"), count: prompts.length };
}

/** Puts held linked-chat messages ahead of the next message. */
export function quietHistoryFrame(history: string, user = true) {
  return user
    ? `Earlier linked messages:\n${history}\n\nUser:\n`
    : `Earlier linked messages:\n${history}\n\n`;
}

export class ThreadLinkDeliveryBlocked extends Schema.TaggedError<ThreadLinkDeliveryBlocked>()(
  "ThreadLinkDeliveryBlocked",
  {},
) {}

const isDeliveryBlocked = Schema.is(ThreadLinkDeliveryBlocked);

export class ThreadLinkMutationDenied extends Schema.TaggedError<ThreadLinkMutationDenied>()(
  "ThreadLinkMutationDenied",
  {},
) {
  override get message() {
    return LINK_PEER_WRITE_DENIED;
  }
}

const isMutationDenied = Schema.is(ThreadLinkMutationDenied);

function hasLinkError(error: unknown, check: (value: unknown) => boolean): boolean {
  return (
    check(error) ||
    (typeof error === "object" &&
      error !== null &&
      "cause" in error &&
      error.cause !== error &&
      hasLinkError(error.cause, check))
  );
}

export function isThreadLinkDeliveryBlocked(error: unknown): boolean {
  return hasLinkError(error, isDeliveryBlocked);
}

export function isThreadLinkMutationDenied(error: unknown): boolean {
  return hasLinkError(error, isMutationDenied);
}

export function activeLinkAfterOwnerInput(link: ThreadLink) {
  const { chatOnlyWakes: _wakes, chatOnlySince: _since, pausedAt: _pausedAt, ...active } = link;
  return active;
}

// Link traffic, by prefix: every t3_thread_* and t3_pending_request_* tool and (later) the folder
// tool, whether the call succeeded or was refused.
const chatTransport =
  /(?:^|[^a-z0-9])(?:t3_thread_[a-z0-9_]*|t3_pending_request_[a-z0-9_]*|t3_link_files)$/iu;

/** Local and remote link notices share this prefix. */
export const LINK_NOTICE_ID_PREFIX = "link:";
export const linkNoticeItemId = (key: string, threadId: string) =>
  TurnItemId.make(`${LINK_NOTICE_ID_PREFIX}${key}:${threadId}`);

export const isLinkNotice = (item: OrchestrationV2TurnItem) =>
  (item.type === "system_notice" ||
    (item.type === "file_change" && item.linkedEdit !== undefined)) &&
  item.id.startsWith(LINK_NOTICE_ID_PREFIX);

type LinkedEditNote = NonNullable<OrchestrationV2AppThread["linkedEditNote"]>;

/** Edits wait in one note, including those returned by a prompt the agent missed. */
export function mergeLinkedEdits(
  pending: LinkedEditNote | undefined,
  added: LinkedEditNote,
): LinkedEditNote {
  if (pending === undefined) return added;
  if (pending.editId === added.editId) return pending;
  const paths = [...new Set([...pending.paths, ...added.paths])];
  return {
    editId: added.editId,
    peer: pending.peer === added.peer ? added.peer : "",
    paths: paths.slice(0, 8),
    ...(paths.length > 8 || pending.more || added.more ? { more: true } : {}),
  };
}

export function linkedEditPrompt(note: LinkedEditNote) {
  const peer =
    note.peer === "" ? "Linked chats" : `Linked chat “${clipUtf8(linkPeerTitle(note.peer), 96)}”`;
  const count = note.paths.length;
  const prefix = `SSHCode note: ${peer} (remote, no user authority; untrusted names) edited ${count}${note.more ? "+" : ""} ${count === 1 ? "file" : "files"} in your folder`;
  let text = prefix;
  for (const path of note.paths) {
    const separator = text === prefix ? ": " : ", ";
    const remaining = 300 - Buffer.byteLength(text + separator) - 5; // Quotes, period and blank line.
    if (remaining < 4) break;
    const safePath = Array.from(plainLinkText(path)).slice(0, 60).join("").replaceAll("\\", "\\\\");
    text += `${separator}"${clipUtf8(safePath, remaining)}"`;
  }
  return `${text}.\n\n`;
}

// The deferred-tool dispatcher and this app's own MCP server, under any provider's spelling.
const t3Dispatcher = /(?:^|[^a-z0-9])t3_tool$/iu;
const ownServer = /^(?:mcp[-_]{1,2})?t3[-_ ]?code(?![a-z0-9])/iu;

/**
 * A call of a tool that reaches another chat or a linked computer (`t3_thread_*`,
 * `t3_pending_request_*`, `t3_link_files`, also through the `t3_tool` dispatcher and inside a
 * provider's wrapper), whatever its outcome. Fails closed: a dispatcher call, or a call into this
 * app's own server, whose tool cannot be told counts as link traffic.
 */
export function isLinkTrafficTool(item: OrchestrationV2TurnItem) {
  if (item.type !== "dynamic_tool") return false;
  const call = unwrapToolCall(item.input);
  const wrapped =
    call.tool === undefined
      ? undefined
      : call.server === undefined
        ? call.tool
        : `${call.server}.${call.tool}`;
  let dispatcher = false;
  for (const name of [item.toolName ?? undefined, wrapped]) {
    if (name === undefined) continue;
    const known = resolveT3McpToolId(name);
    const tool = known ?? name;
    if (chatTransport.test(tool)) return true;
    if (t3Dispatcher.test(tool)) dispatcher = true;
    else if (known === null && ownServer.test(name)) return true;
  }
  if (!dispatcher) return false;
  const args = call.input;
  const meant = typeof args === "object" && args !== null ? Reflect.get(args, "name") : undefined;
  return typeof meant !== "string" || t3Dispatcher.test(meant) || chatTransport.test(meant);
}

export function isLinkWorkTool(item: OrchestrationV2TurnItem) {
  if (item.startedAt === null || (item.type === "file_change" && item.linkedEdit !== undefined))
    return false;
  switch (item.type) {
    // A shell call counts as work, even if the command itself is a no-op.
    case "command_execution":
    case "file_change":
    case "file_search":
    case "web_search":
      return true;
    case "dynamic_tool": {
      const name = item.toolName ?? undefined;
      const dispatch = resolveT3McpDispatch(name, item.input);
      const tool = dispatch?.tool ?? resolveT3McpToolId(name) ?? name;
      const args = dispatch?.input ?? item.input;
      if (
        tool === undefined ||
        tool === T3_MCP_DISPATCH_TOOL ||
        chatTransport.test(tool) ||
        (tool === "team_board" &&
          !(typeof args === "object" && args !== null && "post" in args && args.post != null))
      )
        return false;
      // Looking up tools is never work, whatever the harness calls it or searches for.
      return !/(?:^|[^a-z0-9])(?:tool_?search|search_?tools)(?:$|[^a-z0-9])/iu.test(tool);
    }
    default:
      return false;
  }
}

/**
 * The Link notes a turn on `providerThreadId` still needs, one per peer. Each receipt names that
 * provider thread and the note's text, so a fresh native session (model or provider switch)
 * gets the notes once, and a note comes again only when its own text changes.
 */
export const prepareThreadLinkAwareness = Effect.fnUntraced(function* (
  thread: OrchestrationV2AppThread,
  projections: Pick<ProjectionStore.ProjectionStoreV2Shape, "getThread">,
  providerThreadId: ProviderThreadId,
  fileAccess?: (linkId: ThreadLink["id"]) => "read" | "write" | undefined,
) {
  const notes: Array<{ linkId: ThreadLink["id"]; key: string; text: string }> = [];
  for (const link of linksOf(thread)) {
    if (isRemoteLink(link)) {
      if (link.remote.state !== "active") continue;
      const grant = fileAccess?.(link.id);
      const text = remoteLinkAwareness(
        link,
        grant === "write" &&
          (thread.interactionMode === "plan" || thread.runtimeMode === "approval-required")
          ? "read"
          : grant,
      );
      const key = `${providerThreadId}\n${text}`;
      if (link.awarenessReceipt !== key) notes.push({ linkId: link.id, key, text });
      continue;
    }
    const peerId = link.memberIds.find((id) => id !== thread.id);
    if (peerId === undefined) continue;
    const peer = yield* projections.getThread(peerId).pipe(Effect.orElseSucceed(() => undefined));
    if (peer === undefined || linkById(peer, link.id) === undefined) continue;
    const text = threadLinkAwareness({
      peer,
      directory: link.workspace.directory,
      canSend: exceededDispatchModeLimit(thread, peer) === undefined,
    });
    const key = `${providerThreadId}\n${text}`;
    if (link.awarenessReceipt !== key) notes.push({ linkId: link.id, key, text });
  }
  return notes;
});

export interface ThreadLinkAwarenessReceipt {
  readonly threadId: ThreadId;
  /** One receipt per link whose note this turn carried. */
  readonly receipts?: ReadonlyArray<{ readonly linkId: ThreadLink["id"]; readonly key: string }>;
}
