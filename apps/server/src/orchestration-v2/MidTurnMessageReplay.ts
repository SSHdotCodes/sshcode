import type {
  ChatAttachment,
  OrchestrationV2ConversationMessage,
  OrchestrationMessageContext,
  OrchestrationV2TurnItem,
  OrchestrationV2Run,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { linkedPeerPrompt } from "@t3tools/provider-core/server/linkedPeerText";
import * as Effect from "effect/Effect";

import type * as ThreadManagementService from "./ThreadManagementService.ts";

/** Marks a re-sent mid-turn message in a continuation prompt. */
const UNREAD_MESSAGE_LABEL = "Sent while you were working, possibly unread:";

/** Turn items only the agent's own tool calls make. */
export const AGENT_WORK_ITEM_TYPES = [
  "command_execution",
  "dynamic_tool",
  "file_change",
  "file_search",
  "web_search",
  "subagent",
  "todo_list",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

type Run = Pick<
  OrchestrationV2Run,
  "id" | "restartContinuationOfRunId" | "providerRetryContinuationOfRunId"
>;

/**
 * A pending steer belongs to a recorded restart/retry until it dispatches or declines.
 * Older adapters only wrote "completed" at dispatch, so keep their last-output heuristic.
 */
export function steerRecovery(
  item: Extract<OrchestrationV2TurnItem, { type: "user_message" }>,
  options: {
    readonly continuation?: boolean;
    readonly lastOutput?: number;
    readonly continuationChain?: ReadonlySet<RunId>;
    readonly stopped?: boolean;
  } = {},
) {
  if (item.inputIntent !== "steer" && item.inputIntent !== "promoted_queued_to_steer")
    return "none";
  if (item.steerDeliveryRunId !== undefined) {
    // A continuation interrupted before its first output may never have delivered its own
    // prompt. Only the same chain can carry it on. A native read is final.
    return options.continuation &&
      item.steerDeliveryRunId !== item.runId &&
      (options.continuationChain?.has(item.steerDeliveryRunId) ?? true)
      ? "replay"
      : "none";
  }
  if (options.stopped || (item.createdBy === "system" && item.messageId.startsWith("team-board:")))
    return "cancel";
  if (item.status === "pending") return options.continuation ? "replay" : "queue";
  if (item.status === "completed" && !options.continuation) return "worker";
  return options.continuation &&
    (item.status === "completed" || item.status === "cancelled") &&
    item.ordinal > (options.lastOutput ?? -Infinity)
    ? "replay"
    : "none";
}

/**
 * Mid-turn messages (steers and question-card answers) that a cut or failed
 * run may never have shown the model. An explicit pending receipt outranks
 * the last-output heuristic. A continuation with no output may not have
 * delivered its own prompt, which re-sent its source's unread messages, so the
 * walk follows it back.
 */
export const unreadMidTurnMessages = Effect.fn("MidTurnMessageReplay.unreadMidTurnMessages")(
  function* (
    threads: Pick<ThreadManagementService.ThreadManagementService["Service"], "getThreadRecords">,
    threadId: ThreadId,
    source: Run,
  ) {
    const unreadIds: Array<OrchestrationV2ConversationMessage["id"]> = [];
    const visited = new Set<RunId>();
    let run: Run | undefined = source;
    while (run !== undefined && !visited.has(run.id)) {
      const runId: RunId = run.id;
      visited.add(runId);
      const { turnItems } = yield* threads.getThreadRecords(threadId, ["turnItems"], {
        turnItemRunIds: [runId],
        turnItemTypes: ["user_message", "assistant_message"],
      });
      const items = turnItems.filter((item) => item.runId === runId);
      const lastOutput = Math.max(
        -Infinity,
        ...items.filter((item) => item.type === "assistant_message").map((item) => item.ordinal),
      );
      unreadIds.unshift(
        ...items
          .sort((left, right) => left.ordinal - right.ordinal)
          .flatMap((item) =>
            item.type === "user_message" &&
            steerRecovery(item, { continuation: true, lastOutput, continuationChain: visited }) ===
              "replay"
              ? [item.messageId]
              : [],
          ),
      );
      // Output in this run proves the model read the prompt that started it.
      if (lastOutput !== -Infinity) break;
      const previousId: RunId | undefined =
        run.restartContinuationOfRunId ?? run.providerRetryContinuationOfRunId;
      if (previousId === undefined) break;
      // So does anything else it did.
      const { turnItems: work } = yield* threads.getThreadRecords(threadId, ["turnItems"], {
        turnItemRunIds: [runId],
        turnItemTypes: [...AGENT_WORK_ITEM_TYPES, "approval_request", "user_input_request"],
      });
      if (work.some((item) => item.runId === runId && item.providerTurnId !== null)) break;
      const previous: { readonly runs: ReadonlyArray<OrchestrationV2Run> } =
        yield* threads.getThreadRecords(threadId, ["runs"], { runIds: [previousId] });
      run = previous.runs.find((candidate) => candidate.id === previousId);
    }
    if (unreadIds.length === 0) return [];
    const { messages } = yield* threads.getThreadRecords(threadId, ["messages"], {
      messageIds: unreadIds,
    });
    return unreadIds.flatMap((id) => messages.filter((message) => message.id === id));
  },
);

export type ReplayableMessage = Pick<
  OrchestrationV2ConversationMessage,
  "text" | "context" | "attachments" | "linkedPeer" | "senderThreadId" | "senderLabel"
>;

/** A stored message as the agent read it, or would have. */
export const replayedText = (message: ReplayableMessage) =>
  linkedPeerPrompt(message.linkedPeer, message.text, message.senderThreadId, message.senderLabel);

const unreadBlock = (message: ReplayableMessage) =>
  `${UNREAD_MESSAGE_LABEL}\n${replayedText(message)}\n\n`;

/** The text of a request without the `unread` messages in front of it, which are sent again. */
export const withoutUnreadMessages = (text: string, unread: ReadonlyArray<ReplayableMessage>) =>
  unread.reduce((left, message) => left.replace(unreadBlock(message), ""), text);

/**
 * A continuation prompt that re-sends `unread` ahead of `prompt`. Their
 * attachments and context come along; the turn start projects the context.
 */
export function withUnreadMessages(
  prompt: string,
  unread: ReadonlyArray<ReplayableMessage>,
): {
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context?: OrchestrationMessageContext;
} {
  const attachments: Array<ChatAttachment> = [];
  for (const attachment of unread.flatMap((message) => message.attachments)) {
    if (!attachments.some((existing) => existing.id === attachment.id))
      attachments.push(attachment);
  }
  const records: Array<OrchestrationMessageContext["records"][number]> = [];
  for (const record of unread.flatMap((message) => message.context?.records ?? [])) {
    if (!records.some((existing) => existing.contextId === record.contextId)) records.push(record);
  }
  return {
    text: [...unread.map(unreadBlock), prompt].join(""),
    attachments,
    ...(records.length === 0 ? {} : { context: { version: 1, records } }),
  };
}
