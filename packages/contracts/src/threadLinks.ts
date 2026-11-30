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

export class ThreadLinkError extends Schema.TaggedError<ThreadLinkError>()("ThreadLinkError", {
  message: Schema.String,
}) {}
