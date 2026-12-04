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

// Metadata for existing chat records received from another server.
export const ThreadMovedFrom = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  label: TrimmedNonEmptyString,
  destinationThreadId: Schema.optional(ThreadId),
  movedAt: Schema.optional(IsoDateTime),
  estimatedContextTokens: Schema.optional(NonNegativeInt),
});
export type ThreadMovedFrom = typeof ThreadMovedFrom.Type;

export const ThreadMovedTo = Schema.Struct({
  environmentId: EnvironmentId,
  threadId: ThreadId,
  movedAt: IsoDateTime,
  label: Schema.optional(TrimmedNonEmptyString),
});
export type ThreadMovedTo = typeof ThreadMovedTo.Type;

export const MovedChatImportState = Schema.Struct({
  commandId: CommandId,
  total: NonNegativeInt,
  received: NonNegativeInt,
  receivedBytes: Schema.optional(NonNegativeInt),
});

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
