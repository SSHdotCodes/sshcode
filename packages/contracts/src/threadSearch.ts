import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  MessageId,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";

export const OrchestrationThreadSearchSource = Schema.Literals(["user", "assistant"]);
export type OrchestrationThreadSearchSource = typeof OrchestrationThreadSearchSource.Type;

const MessageSearchPosition = Schema.Struct({
  before: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  skip: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 511 }))),
});
const NameSearchPosition = Schema.Struct({
  score: Schema.Int,
  literal: Schema.optionalKey(Schema.Boolean),
  matchStrength: Schema.optionalKey(Schema.Int),
  closeness: Schema.optionalKey(Schema.Int),
  archived: Schema.Int,
  updatedAt: Schema.String.check(Schema.isMaxLength(32)),
  threadId: ThreadId,
});
const ThreadSearchCursor = Schema.Struct({
  names: Schema.optionalKey(NameSearchPosition),
  exact: Schema.optionalKey(MessageSearchPosition),
  words: Schema.optionalKey(MessageSearchPosition),
  fragments: Schema.optionalKey(MessageSearchPosition),
  corrections: Schema.optionalKey(Schema.NullOr(NameSearchPosition)),
  /** The first page read "today" or "yesterday" beside the topic as a day. */
  dated: Schema.optionalKey(Schema.Boolean),
  /** Keep the first page's ranking across midnight and changes of time zone. */
  activityWindow: Schema.optionalKey(
    Schema.Struct({
      start: Schema.String.check(Schema.isMaxLength(32)),
      end: Schema.String.check(Schema.isMaxLength(32)),
    }),
  ),
});

// Bound input and payload size for remote clients as well as local search.
export const OrchestrationSearchThreadsInput = Schema.Struct({
  query: TrimmedString.check(Schema.isMinLength(2), Schema.isMaxLength(200)),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
  mode: Schema.optionalKey(Schema.Literals(["keyword", "hybrid"])),
  cursor: Schema.optionalKey(ThreadSearchCursor),
});
export type OrchestrationSearchThreadsInput = typeof OrchestrationSearchThreadsInput.Type;

export const OrchestrationThreadSearchMatch = Schema.Struct({
  threadId: ThreadId,
  projectId: ProjectId,
  source: OrchestrationThreadSearchSource,
  snippet: Schema.String.check(Schema.isMaxLength(240)),
  messageCreatedAt: Schema.NullOr(IsoDateTime),
  messageId: Schema.optionalKey(Schema.NullOr(MessageId)),
  title: Schema.optionalKey(Schema.String),
  archived: Schema.optionalKey(Schema.Boolean),
  /** The chat this one became when it moved to another computer. */
  movedTo: Schema.optionalKey(Schema.Struct({ environmentId: EnvironmentId, threadId: ThreadId })),
  matchedPullRequest: Schema.optionalKey(Schema.String),
  matchedModel: Schema.optionalKey(Schema.String),
  matchedHarness: Schema.optionalKey(Schema.String),
  titleCorrection: Schema.optionalKey(Schema.String),
  /** Last chat activity, independent of the timestamp on the excerpt. */
  activityAt: Schema.optionalKey(IsoDateTime),
  /** The title, workspace context or opening user message matched. */
  about: Schema.optionalKey(Schema.Boolean),
  /** Matches the chat's words or identifying details, including typing prefixes. */
  literal: Schema.optionalKey(Schema.Boolean),
  /**
   * Keyword hits start at one, plus any title strength and how well the words belong together.
   * Zero means the words alone say little: `closeness` orders those.
   */
  matchStrength: Schema.optionalKey(Schema.Int),
  /**
   * For hits of strength zero, across computers. Above zero, how close the meaning is; zero, all
   * words are somewhere in a large chat; below zero, how many of the words are missing.
   */
  closeness: Schema.optionalKey(Schema.Int),
});
export type OrchestrationThreadSearchMatch = typeof OrchestrationThreadSearchMatch.Type;

export const ThreadSearchStatus = Schema.Struct({
  indexedMessages: Schema.Number,
  totalMessages: Schema.Number,
  embeddedChunks: Schema.Number,
  totalChunks: Schema.Number,
  model: Schema.String,
  modelStatus: Schema.Literals(["checking", "ready", "unavailable"]),
  paused: Schema.Boolean,
});
export type ThreadSearchStatus = typeof ThreadSearchStatus.Type;

export const OrchestrationSearchThreadsResult = Schema.Struct({
  matches: Schema.Array(OrchestrationThreadSearchMatch),
  status: Schema.optionalKey(ThreadSearchStatus),
  complete: Schema.optionalKey(Schema.Boolean),
  nextCursor: Schema.optionalKey(ThreadSearchCursor),
});
export type OrchestrationSearchThreadsResult = typeof OrchestrationSearchThreadsResult.Type;

export class OrchestrationSearchThreadsError extends Schema.TaggedError<OrchestrationSearchThreadsError>()(
  "OrchestrationSearchThreadsError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
