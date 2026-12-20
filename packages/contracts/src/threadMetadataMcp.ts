import * as Schema from "effect/Schema";

import {
  CommandId,
  MessageId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import {
  clampedPositiveInt,
  OrchestratorMcpTarget,
  OrchestratorMcpThreadReference,
} from "./orchestratorMcp.ts";
import { ThreadLinkedPullRequest } from "./threadPullRequest.ts";
import { ThreadTitleRegeneration } from "./threadTitle.ts";

function hasOnlyPairedSurrogates(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const nextCodeUnit = value.charCodeAt(index + 1);
      if (index + 1 >= value.length || nextCodeUnit < 0xdc00 || nextCodeUnit > 0xdfff) {
        return false;
      }
      index += 1;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

const ThreadMetadataTitle = TrimmedNonEmptyString.check(Schema.isMaxLength(512)).annotate({
  description: "New concise display title. Required only when action is rename.",
});

const ThreadMetadataClientRequestId = TrimmedNonEmptyString.check(Schema.isMaxLength(256))
  .check(
    Schema.makeFilter((value) =>
      hasOnlyPairedSurrogates(value)
        ? true
        : "clientRequestId must contain valid paired Unicode surrogates.",
    ),
  )
  .annotate({ description: "Stable idempotency key to reuse when retrying this mutation." });

const ThreadMetadataMcpPullRequestUrl = TrimmedNonEmptyString.check(
  Schema.makeFilter((value) =>
    isHttpUrl(value) ? true : "Pull request URL must be a well-formed HTTP(S) URL.",
  ),
).annotate({
  description: "Canonical HTTP(S) pull request URL, including self-hosted repository URLs.",
});

export const ThreadMetadataMcpAction = Schema.Literals([
  "rename",
  "set_model",
  "regenerate_title",
  "link_pull_request",
  "unlink_pull_request",
  "settle",
  "unsettle",
  "list_queued",
  "steer_queued",
  "cancel_queued",
]);
export type ThreadMetadataMcpAction = typeof ThreadMetadataMcpAction.Type;

export const ThreadMetadataMcpPullRequest = Schema.Struct({
  repository: TrimmedNonEmptyString.annotate({
    description: "Repository name as owner/name.",
  }),
  number: PositiveInt.annotate({ description: "Pull request number." }),
  url: ThreadMetadataMcpPullRequestUrl,
});
export type ThreadMetadataMcpPullRequest = typeof ThreadMetadataMcpPullRequest.Type;

export const AgentQueueInput = Schema.Struct({
  action: Schema.Literals(["list", "read", "edit", "cancel", "reorder", "promote_to_steer"]),
  threadId: Schema.optional(OrchestratorMcpThreadReference),
  queuedRunId: Schema.optional(RunId),
  text: Schema.optional(Schema.String.check(Schema.isMaxLength(100000))),
  beforeRunId: Schema.optional(Schema.NullOr(RunId)),
  targetRunId: Schema.optional(RunId),
  cursor: Schema.optional(NonNegativeInt),
  limit: Schema.optional(clampedPositiveInt(100)),
  clientRequestId: Schema.optional(ThreadMetadataClientRequestId),
});
export type AgentQueueInput = typeof AgentQueueInput.Type;

const AgentQueueEntry = Schema.Struct({
  queuedRunId: RunId,
  messageId: MessageId,
  position: PositiveInt,
  queuedAt: IsoDateTime,
  ageSeconds: NonNegativeInt,
  text: Schema.String,
  truncated: Schema.Boolean,
});
const AgentQueuePage = Schema.Struct({
  items: Schema.Array(AgentQueueEntry),
  nextCursor: Schema.NullOr(NonNegativeInt),
});
export const AgentQueueResult = Schema.Union([
  AgentQueuePage,
  AgentQueueEntry,
  Schema.Struct({ sequence: NonNegativeInt }),
]);
export type AgentQueueResult = typeof AgentQueueResult.Type;

export const ThreadModelTarget = Schema.Struct({
  ...OrchestratorMcpTarget.fields,
  userNamedModel: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "True only if the user explicitly asked for this change in this request. Never infer it.",
    }),
  ),
}).check(
  Schema.makeFilter((target) =>
    target.model !== undefined || (target.options?.length ?? 0) > 0
      ? true
      : "set_model needs an exact model or at least one option.",
  ),
);
export type ThreadModelTarget = typeof ThreadModelTarget.Type;

export const ThreadMetadataMcpUpdateInput = Schema.Struct({
  threadId: Schema.optional(OrchestratorMcpThreadReference).annotate({
    description: "Thread to update. Omit to update the calling thread.",
  }),
  action: ThreadMetadataMcpAction,
  target: Schema.optional(ThreadModelTarget).annotate({
    description:
      "set_model only. Same shape as delegate_task. Options alone update this chat's current model.",
  }),
  cursor: Schema.optional(NonNegativeInt),
  title: Schema.optional(ThreadMetadataTitle),
  pullRequest: Schema.optional(ThreadMetadataMcpPullRequest).annotate({
    description: "Pull request to link. Required only when action is link_pull_request.",
  }),
  runId: Schema.optional(RunId).annotate({
    description: "Run from list_queued for steer_queued or cancel_queued.",
  }),
  clientRequestId: Schema.optional(ThreadMetadataClientRequestId),
}).check(
  Schema.makeFilter((input) => {
    if (input.target !== undefined && input.action !== "set_model")
      return "target is only allowed for set_model.";
    if (input.cursor !== undefined && input.action !== "list_queued")
      return "cursor is only allowed for list_queued.";
    if (
      input.action !== "cancel_queued" &&
      input.action !== "steer_queued" &&
      input.runId !== undefined
    ) {
      return "runId is only allowed for steer_queued and cancel_queued.";
    }
    switch (input.action) {
      case "set_model":
        return input.target !== undefined &&
          input.title === undefined &&
          input.pullRequest === undefined
          ? true
          : "set_model requires target and does not accept title or pullRequest.";
      case "rename":
        return input.title !== undefined && input.pullRequest === undefined
          ? true
          : "rename requires title and does not accept pullRequest.";
      case "link_pull_request":
        return input.pullRequest !== undefined && input.title === undefined
          ? true
          : "link_pull_request requires pullRequest and does not accept title.";
      case "steer_queued":
      case "cancel_queued":
        return input.runId !== undefined &&
          input.title === undefined &&
          input.pullRequest === undefined
          ? true
          : `${input.action} requires runId only.`;
      case "list_queued":
      case "regenerate_title":
      case "unlink_pull_request":
      case "settle":
      case "unsettle":
        return input.title === undefined && input.pullRequest === undefined
          ? true
          : `${input.action} does not accept title or pullRequest.`;
    }
  }),
);
export type ThreadMetadataMcpUpdateInput = typeof ThreadMetadataMcpUpdateInput.Type;

export const ThreadMetadataMcpUpdateMetadataResult = Schema.Struct({
  threadId: ThreadId,
  action: ThreadMetadataMcpAction,
  commandId: CommandId,
  sequence: NonNegativeInt,
  title: Schema.String,
  titleRegeneration: Schema.NullOr(ThreadTitleRegeneration),
  linkedPullRequest: Schema.NullOr(ThreadLinkedPullRequest),
  /** Whether the thread is out of the active list. */
  settled: Schema.Boolean,
  updatedAt: IsoDateTime,
});
export type ThreadMetadataMcpUpdateMetadataResult =
  typeof ThreadMetadataMcpUpdateMetadataResult.Type;

export const ThreadModelUpdateResult = Schema.Struct({
  action: Schema.Literal("set_model"),
  threadId: ThreadId,
  sequence: NonNegativeInt,
  changed: Schema.Boolean,
  modelSelection: ModelSelection,
  applies: Schema.Literal("next_turn"),
  notice: Schema.optional(Schema.String),
});
export type ThreadModelUpdateResult = typeof ThreadModelUpdateResult.Type;

export const ThreadMetadataMcpUpdateResult = Schema.Union([
  ThreadModelUpdateResult,
  ThreadMetadataMcpUpdateMetadataResult,
  Schema.Struct({
    threadId: ThreadId,
    action: Schema.Literal("list_queued"),
    ...AgentQueuePage.fields,
  }),
  Schema.Struct({
    threadId: ThreadId,
    action: Schema.Literals(["cancel_queued", "steer_queued"]),
    runId: RunId,
    sequence: NonNegativeInt,
  }),
  Schema.Struct({ settlesWhenTurnEnds: Schema.Literal(true) }),
]);
export type ThreadMetadataMcpUpdateResult = typeof ThreadMetadataMcpUpdateResult.Type;
