import type {
  EnvironmentId,
  MessageId,
  OrchestrationV2ConversationMessage,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { collectComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";

/**
 * Typed by the owner in their own app. A guest's message is stored as the user's too and only its
 * id tells; wakes, schedules, notices, recoveries and other chats' messages carry their own marks.
 */
function writtenByOwner(message: OrchestrationV2ConversationMessage): boolean {
  return (
    message.role === "user" &&
    message.createdBy === "user" &&
    (message.creationSource === "web" || message.creationSource === "mobile") &&
    !message.id.startsWith("guest-message-") &&
    message.linkedPeer === undefined &&
    message.senderThreadId === undefined &&
    message.remoteSenderThreadId === undefined &&
    message.senderLabel === undefined &&
    message.awaySender === undefined &&
    message.scheduledTaskId === undefined &&
    message.notification === undefined &&
    message.delegatedCompletion === undefined
  );
}

/**
 * The chats the owner attached in `runId`: the thread records of the messages they wrote in that
 * run, its first or one steered into it. Ids come from the records alone. The text only rules a
 * record out: editing a queued message can take its chip away and leave the record behind.
 * `peerWroteSince` when a linked chat's message has joined the run after that one.
 */
export function chatsOwnerAttachedInRun(
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
  runId: RunId,
): ReadonlyArray<{
  readonly messageId: MessageId;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly peerWroteSince: boolean;
}> {
  return messages.flatMap((message) => {
    if (message.runId !== runId || message.context === undefined || !writtenByOwner(message))
      return [];
    // A message is dated when it joins the run, also one that waited in the queue first.
    const peerWroteSince = messages.some(
      (other) =>
        other.runId === runId &&
        other.linkedPeer !== undefined &&
        DateTime.isGreaterThanOrEqualTo(other.createdAt, message.createdAt),
    );
    const shown = new Set<string>(
      collectComposerContextReferences(message.text).map((reference) => reference.contextId),
    );
    // Deduplicate per owner message so repeating a chip in one message still grants one send.
    const seenTargets = new Set<string>();
    return message.context.records.flatMap((record) => {
      if (record.kind !== "thread" || !("threadId" in record) || !shown.has(record.contextId))
        return [];
      const key = `${record.environmentId}\0${record.threadId}`;
      if (seenTargets.has(key)) return [];
      seenTargets.add(key);
      return [
        {
          messageId: message.id,
          environmentId: record.environmentId,
          threadId: record.threadId,
          peerWroteSince,
        },
      ];
    });
  });
}
