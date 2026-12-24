import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  CommandId,
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

// What a chat's own record says about a move. Apart from `threadMove.ts`, whose messages use the
// chat schemas that contain this record.

export const ThreadMovedFrom = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  /** The id assigned on arrival, which can differ from the source thread id. */
  destinationThreadId: Schema.optional(ThreadId),
  label: TrimmedNonEmptyString,
  movedAt: Schema.optional(IsoDateTime),
  estimatedContextTokens: Schema.optional(NonNegativeInt),
  /** Pre-filled continuation draft for a Link-moved chat that lands without auto-starting a run. */
  continuationDraft: Schema.optional(Schema.String),
  /** Agent settings or instruction files added or changed by a Link move bundle. */
  changedAgentSettingsFiles: Schema.optional(Schema.Array(Schema.String)),
  /** True when the receiver could not check every file in the move for agent settings/scripts. */
  agentSettingsScanIncomplete: Schema.optional(Schema.Boolean),
  /** Receiver-verified counts for a Link-moved chat. */
  verifiedCommitCount: Schema.optional(NonNegativeInt),
  verifiedFileCount: Schema.optional(NonNegativeInt),
  verifiedMessageCount: Schema.optional(NonNegativeInt),
});
export type ThreadMovedFrom = typeof ThreadMovedFrom.Type;

/** True when `thread` was imported from another computer over SSHCode Link (`chat.move/1`). */
export function isLinkImportedThread(
  thread: { readonly movedFrom?: { readonly threadId: string } | undefined } | null | undefined,
): boolean {
  return thread?.movedFrom?.threadId.startsWith("link:") === true;
}

export function getThreadMovedFrom(
  thread: {
    readonly id: ThreadId;
    readonly lineage: { readonly parentThreadId: ThreadId | null };
    readonly createdAt: DateTime.Utc;
  },
  movedFrom: ThreadMovedFrom | undefined,
): ThreadMovedFrom | undefined {
  if (movedFrom === undefined) return undefined;
  if (movedFrom.destinationThreadId !== undefined) {
    return movedFrom.destinationThreadId === thread.id ? movedFrom : undefined;
  }
  // The legacy importer assigned a new id and recorded the import as a root chat.
  // A legacy receipt on a descendant can only match by id and date.
  if (thread.lineage.parentThreadId === null) return movedFrom;
  if (movedFrom.threadId !== thread.id) return undefined;
  if (movedFrom.movedAt === undefined) return movedFrom;
  const movedAt = DateTime.make(movedFrom.movedAt);
  return Option.isSome(movedAt) && DateTime.isGreaterThan(thread.createdAt, movedAt.value)
    ? undefined
    : movedFrom;
}

export const ThreadMovedTo = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  movedAt: IsoDateTime,
  label: Schema.optional(TrimmedNonEmptyString),
  /** Set when the chat continued on a linked computer over SSHCode Link (`chat.move/1`). */
  linkId: Schema.optional(CommandId),
  /** The local chat holding `linkId`, when different from this source chat. */
  linkThreadId: Schema.optional(ThreadId),
});
export type ThreadMovedTo = typeof ThreadMovedTo.Type;

export const MovedChatImportState = Schema.Struct({
  commandId: CommandId,
  total: NonNegativeInt,
  received: NonNegativeInt,
  receivedBytes: Schema.optional(NonNegativeInt),
});
