import * as Schema from "effect/Schema";
import {
  CommandId,
  EnvironmentId,
  IsoDateTime,
  MessageId,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import { ChatAttachment } from "./chatAttachment.ts";
import { OrchestrationMessageContext } from "./composerContext.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";

export const MOVED_CHAT_MESSAGE_LIMIT = 6_000;
export const MOVED_CHAT_BATCH_SIZE = 50;
export const MOVED_CHAT_BATCH_BYTES = 4 * 1024 * 1024;
export const MOVED_CHAT_HISTORY_BYTES = 64 * 1024 * 1024;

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

export const MovedChatMessage = Schema.Struct({
  id: MessageId,
  turnItemId: Schema.optional(TurnItemId),
  ordinal: Schema.optional(NonNegativeInt),
  inherited: Schema.optional(Schema.Literal(true)),
  role: Schema.Literals(["user", "assistant"]),
  text: Schema.String,
  context: Schema.optional(OrchestrationMessageContext),
  attachments: Schema.Array(ChatAttachment),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type MovedChatMessage = typeof MovedChatMessage.Type;

export const ThreadImportMovedInput = Schema.Struct({
  commandId: CommandId,
  thread: Schema.Struct({
    id: ThreadId,
    title: TrimmedNonEmptyString,
    modelSelection: ModelSelection,
    runtimeMode: RuntimeMode,
    interactionMode: ProviderInteractionMode,
    projectFolder: TrimmedNonEmptyString,
    scratch: Schema.optional(Schema.Boolean),
    branch: Schema.optional(TrimmedNonEmptyString),
    createdAt: IsoDateTime,
    updatedAt: IsoDateTime,
    movedFrom: ThreadMovedFrom,
  }),
  messages: Schema.Array(MovedChatMessage),
  batch: Schema.optional(
    Schema.Struct({
      offset: NonNegativeInt,
      total: NonNegativeInt,
      hold: Schema.optional(Schema.Boolean),
      publish: Schema.optional(Schema.Boolean),
      discard: Schema.optional(Schema.Boolean),
    }),
  ),
});
export type ThreadImportMovedInput = typeof ThreadImportMovedInput.Type;

export const ThreadImportMovedResult = Schema.Struct({ threadId: ThreadId });

export class ThreadMoveError extends Schema.TaggedError<ThreadMoveError>()("ThreadMoveError", {
  message: Schema.String,
}) {}

export const ThreadMoveRequest = Schema.Struct({
  threadId: ThreadId,
  sourceEnvironmentId: Schema.optional(EnvironmentId),
  confirmedModelSelection: Schema.optional(ModelSelection),
  confirmedRevision: Schema.optional(NonNegativeInt),
  confirmedBackgroundRevision: Schema.optional(Schema.String),
  usedModels: Schema.optional(
    Schema.Array(
      Schema.Struct({
        selection: ModelSelection,
        driver: Schema.NullOr(Schema.String),
      }),
    ),
  ),
});
export type ThreadMoveRequest = typeof ThreadMoveRequest.Type;

export const ThreadMovePreview = Schema.Struct({
  visible: Schema.Boolean,
  allowed: Schema.Boolean,
  reason: Schema.NullOr(Schema.String),
  computer: Schema.String,
  messageCount: NonNegativeInt,
  revision: Schema.optional(NonNegativeInt),
  estimatedTokens: NonNegativeInt,
  shortened: Schema.Boolean,
  folderKind: Schema.NullOr(Schema.Literals(["git", "folder"])),
  folderBytes: NonNegativeInt,
  ignoredFiles: Schema.optional(Schema.Boolean),
  modelSelection: Schema.NullOr(ModelSelection),
  fallback: Schema.NullOr(Schema.Struct({ from: Schema.String, to: Schema.String })),
  backgroundWork: Schema.Boolean,
  backgroundRevision: Schema.optional(Schema.String),
  linkEnds: Schema.optional(Schema.Boolean),
  botStays: Schema.optional(Schema.Boolean),
  sourceComputer: Schema.String,
});
export type ThreadMovePreview = typeof ThreadMovePreview.Type;

export const ThreadMoveProgress = Schema.Struct({
  progress: Schema.NullOr(Schema.String),
  result: Schema.NullOr(ThreadMovedTo),
  failure: Schema.NullOr(Schema.String),
});
export type ThreadMoveProgress = typeof ThreadMoveProgress.Type;

const ThreadMoveFolder = Schema.Struct({
  path: TrimmedNonEmptyString,
  kind: Schema.Literals(["git", "folder"]),
  bytes: NonNegativeInt,
  branch: Schema.optional(TrimmedNonEmptyString),
  origin: Schema.optional(Schema.String),
  ignoredFiles: Schema.optional(Schema.Boolean),
});

export const ThreadMoveSourcePreview = Schema.Struct({
  thread: Schema.Struct({
    id: ThreadId,
    title: TrimmedNonEmptyString,
    modelSelection: ModelSelection,
    runtimeMode: RuntimeMode,
    interactionMode: ProviderInteractionMode,
    createdAt: Schema.DateTimeUtc,
    updatedAt: Schema.DateTimeUtc,
  }),
  hidden: Schema.Boolean,
  revision: NonNegativeInt,
  reason: Schema.NullOr(Schema.String),
  messageCount: NonNegativeInt,
  folder: Schema.NullOr(ThreadMoveFolder),
  scratch: Schema.optional(Schema.Boolean),
  backgroundWork: Schema.Boolean,
  backgroundRevision: Schema.optional(Schema.String),
  linkEnds: Schema.optional(Schema.Boolean),
  botStays: Schema.optional(Schema.Boolean),
  driver: Schema.String,
  modelName: Schema.String,
  providerName: Schema.String,
  estimatedTokens: NonNegativeInt,
  shortened: Schema.Boolean,
});
export type ThreadMoveSourcePreview = typeof ThreadMoveSourcePreview.Type;

export const ThreadMovePageRequest = Schema.Struct({
  threadId: ThreadId,
  offset: NonNegativeInt,
  revision: NonNegativeInt,
  inheritedAfterPosition: Schema.optional(NonNegativeInt),
  localOffset: Schema.optional(NonNegativeInt),
});
export type ThreadMovePageRequest = typeof ThreadMovePageRequest.Type;
export const ThreadMovePage = Schema.Struct({ messages: Schema.Array(MovedChatMessage) });

export const ThreadMoveSeal = Schema.Struct({
  threadId: ThreadId,
  commandId: CommandId,
  destination: ThreadMovedTo,
  revision: NonNegativeInt,
  backgroundRevision: Schema.optional(Schema.String),
});
export type ThreadMoveSeal = typeof ThreadMoveSeal.Type;
