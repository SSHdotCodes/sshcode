import * as Schema from "effect/Schema";
import { CommandId, NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const CHAT_ONLY_WAKE_STREAK_LIMIT = 30;
/** Links one chat can hold; each link still joins exactly two chats. */
export const THREAD_LINKS_LIMIT = 4;

export const ThreadLinkWorkspace = Schema.Struct({
  ownerThreadId: Schema.NullOr(ThreadId),
  directory: Schema.NullOr(TrimmedNonEmptyString),
});
export type ThreadLinkWorkspace = typeof ThreadLinkWorkspace.Type;

/** Who the owner said the other computer belongs to; sets policy defaults only (§6.4). */
export const ThreadLinkRemoteAudience = Schema.Literals(["own", "other"]);
export type ThreadLinkRemoteAudience = typeof ThreadLinkRemoteAudience.Type;

/** This side's own, live per-link policy. Each side enforces its own. */
export const ThreadLinkRemotePolicy = Schema.Struct({
  incoming: Schema.Literals(["deliver", "hold"]),
  folder: Schema.Literals(["off", "read"]),
  /** Effective only when the folder is shared. Absent on links made before writes shipped. */
  folderWrite: Schema.optional(Schema.Boolean),
  showModel: Schema.Boolean,
});
export type ThreadLinkRemotePolicy = typeof ThreadLinkRemotePolicy.Type;

export const ThreadLinkRemoteFolder = Schema.Struct({
  label: Schema.String,
  access: Schema.Literals(["read"]),
  write: Schema.optional(Schema.Boolean),
});
export type ThreadLinkRemoteFolder = typeof ThreadLinkRemoteFolder.Type;

/**
 * `invited`: host made an invite nobody redeemed yet. `pending`: waiting for the host's approval
 * (both sides show `matchCode`). `active`: messages flow. `ended`: stays visible with `endedReason`
 * until the owner unlinks it.
 */
export const ThreadLinkRemoteState = Schema.Literals(["invited", "pending", "active", "ended"]);
export type ThreadLinkRemoteState = typeof ThreadLinkRemoteState.Type;

/**
 * `declined`: the host declined. `peer-unlinked`: the other side ended it (unlink frame or 401).
 * `encryption`: this computer now requires end-to-end encryption. `peer-encryption`: the other
 * computer does. `silent`: 30 days without contact. `expired`: the invite expired unused.
 */
export const ThreadLinkRemoteEndedReason = Schema.Literals([
  "declined",
  "peer-unlinked",
  "encryption",
  "peer-encryption",
  "silent",
  "expired",
]);
export type ThreadLinkRemoteEndedReason = typeof ThreadLinkRemoteEndedReason.Type;

const threadLinkRemoteShellFields = {
  role: Schema.Literals(["host", "dialer"]),
  audience: ThreadLinkRemoteAudience,
  /** Sanitised name from the peer's latest accepted `facts`; "" until the first one. */
  peerName: Schema.String,
  /** Present only when the peer shares its model. */
  peerModel: Schema.optional(Schema.String),
  peerWorking: Schema.Boolean,
  /** The peer's live grant for its own folder; absent = off. */
  peerFolder: Schema.optional(ThreadLinkRemoteFolder),
  policy: ThreadLinkRemotePolicy,
  state: ThreadLinkRemoteState,
  /** Set while the socket is down on an active link. */
  offlineSince: Schema.optional(Schema.String),
  endedReason: Schema.optional(ThreadLinkRemoteEndedReason),
  /** Shown on both sides while `state` is `pending`. */
  matchCode: Schema.optional(Schema.String),
  /** Incoming messages waiting for Deliver or Discard. */
  heldCount: Schema.optional(NonNegativeInt),
  /** Host, `invited`: when the invite stops working. */
  inviteExpiresAt: Schema.optional(Schema.String),
};

export const ThreadLinkRemoteShell = Schema.Struct(threadLinkRemoteShellFields);
export type ThreadLinkRemoteShell = typeof ThreadLinkRemoteShell.Type;

export const ThreadLinkRemote = Schema.Struct({
  ...threadLinkRemoteShellFields,
  /** Host: identifier of the hosted invitation. */
  shareId: Schema.optional(Schema.String),
  /** Dialer: the invite's origin, fixed for the life of the link. */
  origin: Schema.optional(Schema.String),
  lastSeenAt: Schema.optional(Schema.String),
  /** Last `facts.rev` accepted from the peer. */
  peerFactsRev: Schema.optional(NonNegativeInt),
});
export type ThreadLinkRemote = typeof ThreadLinkRemote.Type;

export const ThreadLink = Schema.Struct({
  id: CommandId,
  anchorThreadId: ThreadId,
  memberIds: Schema.Array(ThreadId),
  workspace: ThreadLinkWorkspace,
  waking: Schema.Literal("unlimited"),
  chatOnlyWakes: Schema.optional(NonNegativeInt),
  chatOnlySince: Schema.optional(Schema.String),
  pausedAt: Schema.optional(Schema.String),
  awarenessReceipt: Schema.optional(Schema.String),
  /** Set when the peer is a chat on another computer (§6.7); `memberIds` then holds only this chat. */
  remote: Schema.optional(ThreadLinkRemote),
});
export type ThreadLink = typeof ThreadLink.Type;

/**
 * A chat's wake count across all its links, so adding or removing a link keeps it. It has no
 * pause of its own: reaching the limit pauses the chat's links, each with its own Needs You row.
 */
export const ThreadLinkGuard = Schema.Struct({
  chatOnlyWakes: Schema.optional(NonNegativeInt),
  chatOnlySince: Schema.optional(Schema.String),
});
export type ThreadLinkGuard = typeof ThreadLinkGuard.Type;

export const ThreadLinks = Schema.Array(ThreadLink).check(Schema.isMaxLength(THREAD_LINKS_LIMIT));

export const ThreadLinkShell = Schema.Struct({
  id: CommandId,
  anchorThreadId: ThreadId,
  memberIds: Schema.Array(ThreadId),
  pausedAt: Schema.optional(Schema.String),
  remote: Schema.optional(ThreadLinkRemoteShell),
});
export type ThreadLinkShell = typeof ThreadLinkShell.Type;

export const ThreadLinkShells = Schema.Array(ThreadLinkShell).check(
  Schema.isMaxLength(THREAD_LINKS_LIMIT),
);

export const ThreadLinkPeer = Schema.Struct({
  linkId: CommandId,
  title: Schema.String,
  providerInstanceId: ProviderInstanceId,
  held: Schema.optional(Schema.Literal(true)),
  quiet: Schema.optional(Schema.Literal(true)),
  /** The sender is a chat on another computer; `title` is the link record's peer name. */
  remote: Schema.optional(Schema.Literal(true)),
});
export type ThreadLinkPeer = typeof ThreadLinkPeer.Type;

export const ThreadLinkCommand = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("link"),
    commandId: CommandId,
    threadId: ThreadId,
    peerThreadId: ThreadId,
    workspaceThreadId: Schema.NullOr(ThreadId),
  }),
  Schema.Struct({
    action: Schema.Literals(["continue", "unlink"]),
    commandId: CommandId,
    threadId: ThreadId,
    linkId: CommandId,
  }),
]);
export type ThreadLinkCommand = typeof ThreadLinkCommand.Type;

/**
 * Remote-link commands (`threadLinks.remote`). Unlinking a remote link uses `threadLinks.command`
 * `unlink` like a local one.
 */
export const ThreadRemoteLinkCommand = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("create-invite"),
    commandId: CommandId,
    threadId: ThreadId,
    audience: ThreadLinkRemoteAudience,
    folderWrite: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literal("paste-invite"),
    commandId: CommandId,
    threadId: ThreadId,
    inviteUrl: Schema.String.check(Schema.isMaxLength(2048)),
    audience: ThreadLinkRemoteAudience,
    folderWrite: Schema.optional(Schema.Boolean),
    /** Owner-only: turn on the server's `remoteLinks` switch in the same step before redeeming. */
    enableRemoteLinks: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literals(["revoke-invite", "approve", "decline", "list-held"]),
    commandId: CommandId,
    threadId: ThreadId,
    linkId: CommandId,
    folderWrite: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literal("set-policy"),
    commandId: CommandId,
    threadId: ThreadId,
    linkId: CommandId,
    incoming: Schema.optional(Schema.Literals(["deliver", "hold"])),
    folder: Schema.optional(Schema.Literals(["off", "read"])),
    folderWrite: Schema.optional(Schema.Boolean),
    showModel: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literals(["deliver-held", "discard-held"]),
    commandId: CommandId,
    threadId: ThreadId,
    linkId: CommandId,
    heldId: Schema.String,
  }),
]);
export type ThreadRemoteLinkCommand = typeof ThreadRemoteLinkCommand.Type;

export const ThreadLinkEditsCommand = Schema.Struct({
  action: Schema.Literals(["status", "undo", "undo-all"]),
  threadId: ThreadId,
  linkId: CommandId,
  editId: Schema.optional(Schema.String.check(Schema.isPattern(/^[0-9a-f-]{36}$/u))),
});
export type ThreadLinkEditsCommand = typeof ThreadLinkEditsCommand.Type;

export const ThreadLinkEditsResult = Schema.Struct({
  available: Schema.Boolean,
  conflicts: Schema.optional(Schema.Array(Schema.String)),
  undone: Schema.optional(NonNegativeInt),
});
export type ThreadLinkEditsResult = typeof ThreadLinkEditsResult.Type;

/** An incoming message waiting for review; clients show it through `visibleGuestPrompt`. */
export const ThreadLinkHeldMessage = Schema.Struct({
  heldId: Schema.String,
  text: Schema.String,
  receivedAt: Schema.String,
});
export type ThreadLinkHeldMessage = typeof ThreadLinkHeldMessage.Type;

export const ThreadRemoteLinkResult = Schema.Struct({
  linkId: Schema.optional(CommandId),
  /** create-invite only; the secret is never stored where clients can read it again. */
  inviteUrl: Schema.optional(Schema.String),
  inviteExpiresAt: Schema.optional(Schema.String),
  matchCode: Schema.optional(Schema.String),
  /** list-held only. */
  held: Schema.optional(Schema.Array(ThreadLinkHeldMessage)),
});
export type ThreadRemoteLinkResult = typeof ThreadRemoteLinkResult.Type;

/** Failures a screen words differently; anything else is shown by `message`. */
export const ThreadLinkErrorReason = Schema.Literals([
  "no-guest-address",
  "encryption-required",
  "invite-invalid",
  "peer-too-old",
  "link-limit",
]);
export type ThreadLinkErrorReason = typeof ThreadLinkErrorReason.Type;

export class ThreadLinkError extends Schema.TaggedError<ThreadLinkError>()("ThreadLinkError", {
  message: Schema.String,
  reason: Schema.optional(ThreadLinkErrorReason),
}) {}
