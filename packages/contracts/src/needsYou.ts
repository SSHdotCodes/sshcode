import * as Schema from "effect/Schema";

import { RunId, RuntimeRequestId, ThreadId, TurnItemId } from "./baseSchemas.ts";
import { UserInputImage } from "./chatAttachment.ts";

/**
 * Overview's "Needs you" list: what one environment knows that waits on the
 * person and that clients cannot read from the thread shells they already stream.
 *
 * `kind` is an open string so a client skips kinds a newer server adds. Every
 * other field is optional and plain, so a new value never fails the whole list.
 * Kinds today: `approval`, `question`, `secret`, `plan`, `board-question`,
 * `restart-stopped`, `monitor-died`.
 */
export const NeedsYouQuestion = Schema.Struct({
  id: Schema.String,
  header: Schema.optionalKey(Schema.String),
  question: Schema.String,
  /** The card's pictures, so Overview shows them small instead of offering blind answers. */
  image: Schema.optionalKey(UserInputImage),
  options: Schema.Array(
    Schema.Struct({
      label: Schema.String,
      description: Schema.optionalKey(Schema.String),
      value: Schema.optionalKey(Schema.String),
      image: Schema.optionalKey(UserInputImage),
    }),
  ),
  multiSelect: Schema.optionalKey(Schema.Boolean),
});
export type NeedsYouQuestion = typeof NeedsYouQuestion.Type;

export const NeedsYouItem = Schema.Struct({
  kind: Schema.String,
  /** Stable across refreshes, so a client keeps a row's error while it is still listed. */
  id: Schema.String,
  threadId: ThreadId,
  /** When it started waiting. */
  at: Schema.DateTimeUtc,
  /** What is asked: the command or prompt, the secret's label, the plan title, the monitor. */
  text: Schema.optionalKey(Schema.String),
  /** A secondary line: the app asking, or who posted. */
  detail: Schema.optionalKey(Schema.String),
  requestId: Schema.optionalKey(RuntimeRequestId),
  requestKind: Schema.optionalKey(Schema.String),
  /** `live`, `message` or `not_resumable`, as on the runtime request. */
  responseCapability: Schema.optionalKey(Schema.String),
  /** Approval choices the provider advertised; absent means the usual Approve and Deny. */
  approvalOptions: Schema.optionalKey(
    Schema.Array(Schema.Struct({ decision: Schema.String, label: Schema.String })),
  ),
  questions: Schema.optionalKey(Schema.Array(NeedsYouQuestion)),
  turnItemId: Schema.optionalKey(TurnItemId),
  runId: Schema.optionalKey(RunId),
  /** `restart-stopped`: `limit` (restarted too many times in a row) or `setting` (continuing is off). */
  reason: Schema.optionalKey(Schema.String),
  monitorId: Schema.optionalKey(Schema.String),
  postId: Schema.optionalKey(Schema.String),
});
export type NeedsYouItem = typeof NeedsYouItem.Type;

export const NeedsYouInput = Schema.Struct({
  /** Threads whose shell shows a plan ready, so the server reads only those plans. */
  planThreadIds: Schema.optionalKey(Schema.Array(ThreadId).check(Schema.isMaxLength(100))),
});
export type NeedsYouInput = typeof NeedsYouInput.Type;

export const NeedsYouSnapshot = Schema.Struct({
  items: Schema.Array(NeedsYouItem),
});
export type NeedsYouSnapshot = typeof NeedsYouSnapshot.Type;

export class NeedsYouError extends Schema.TaggedError<NeedsYouError>()("NeedsYouError", {
  message: Schema.String,
}) {}
