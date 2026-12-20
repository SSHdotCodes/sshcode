import type {
  EnvironmentId,
  OrchestrationV2ConversationMessage,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import { encodeRequestPart } from "./taskReference.ts";

/** Set only by a trusted MCP handler or paired controller. Never accept the sender from tool arguments. */
export interface QueueSender {
  readonly threadId: ThreadId;
  readonly peerEnvironmentId?: EnvironmentId;
}
export const AgentQueueOwner = Context.Reference<QueueSender | undefined>(
  "t3/orchestration-v2/AgentQueueOwner",
  { defaultValue: () => undefined },
);

export function ownsQueuedSend(
  sender: QueueSender,
  message: Pick<
    OrchestrationV2ConversationMessage,
    | "id"
    | "createdBy"
    | "creationSource"
    | "senderThreadId"
    | "notification"
    | "delegatedCompletion"
    | "linkedPeer"
  >,
): boolean {
  if (
    message.createdBy !== "agent" ||
    message.creationSource !== "mcp" ||
    message.notification !== undefined ||
    message.delegatedCompletion !== undefined ||
    message.linkedPeer !== undefined
  )
    return false;
  const parts = message.id.split(":");
  if (parts.length !== 5 || parts[0] !== "message" || parts[1] !== "mcp") return false;
  return sender.peerEnvironmentId === undefined
    ? message.senderThreadId === sender.threadId && parts[3] === "thread-send"
    : parts[3] ===
        encodeRequestPart(`other-computer-send:${sender.peerEnvironmentId}:${sender.threadId}`);
}
