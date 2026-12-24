import {
  EventId,
  type ChatAttachment,
  type MessageId,
  type OrchestrationMessageContext,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2TurnItem,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";

/** A message imported without the original provider run. */
export function importedMessageEvents(input: {
  readonly threadId: ThreadId;
  readonly id: MessageId;
  readonly turnItemId: TurnItemId;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly context?: typeof OrchestrationMessageContext.Type | undefined;
  readonly attachments: ReadonlyArray<typeof ChatAttachment.Type>;
  readonly createdAt: DateTime.Utc;
  readonly updatedAt: DateTime.Utc;
  readonly ordinal: number;
  readonly status?: "completed" | "interrupted";
  readonly eventPrefix: string;
}): ReadonlyArray<OrchestrationV2DomainEvent> {
  const { threadId, id: messageId, context, attachments, createdAt, updatedAt } = input;
  const provenance = {
    createdBy: input.role === "user" ? ("user" as const) : ("agent" as const),
    creationSource: "server" as const,
  };
  const message: OrchestrationV2ConversationMessage = {
    ...provenance,
    id: messageId,
    threadId,
    runId: null,
    nodeId: null,
    role: input.role,
    text: input.text,
    ...(context !== undefined ? { context } : {}),
    attachments,
    streaming: false,
    createdAt,
    updatedAt,
  };
  const baseTurnItem = {
    id: input.turnItemId,
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: input.ordinal,
    status: input.status ?? ("completed" as const),
    title: null,
    startedAt: createdAt,
    completedAt: updatedAt,
    updatedAt,
  };
  const turnItem: OrchestrationV2TurnItem =
    input.role === "user"
      ? {
          ...baseTurnItem,
          ...provenance,
          type: "user_message",
          messageId,
          inputIntent: "turn_start",
          text: input.text,
          ...(context !== undefined ? { context } : {}),
          attachments,
        }
      : {
          ...baseTurnItem,
          type: "assistant_message",
          messageId,
          text: input.text,
          ...(attachments.length === 0 ? {} : { attachments }),
          ...(context !== undefined ? { context } : {}),
          streaming: false,
        };
  return [
    {
      id: EventId.make(`${input.eventPrefix}:message:${messageId}`),
      type: "message.updated",
      threadId,
      occurredAt: updatedAt,
      payload: message,
    },
    {
      id: EventId.make(`${input.eventPrefix}:turn-item:${messageId}`),
      type: "turn-item.updated",
      threadId,
      occurredAt: updatedAt,
      payload: turnItem,
    },
  ];
}

export function chunks<A>(items: ReadonlyArray<A>, size: number): Array<ReadonlyArray<A>> {
  const result: Array<ReadonlyArray<A>> = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}
