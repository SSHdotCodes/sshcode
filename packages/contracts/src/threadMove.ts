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
