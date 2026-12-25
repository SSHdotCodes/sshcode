import {
  type OrchestrationV2Actor,
  type OrchestrationV2CreationSource,
  type OrchestrationV2TurnItemStatus,
  type OrchestrationV2UserMessageInputIntent,
  ScheduledTaskId,
  type ThreadLinkPeer,
} from "@t3tools/contracts";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";

/** The name a row shows for a sending chat that has no thread on this computer. */
export function senderLabelField(item: {
  readonly senderLabel?: string | undefined;
  readonly awaySender?: { readonly title?: string | undefined } | undefined;
}): { readonly senderLabel?: string } {
  const senderLabel = item.senderLabel ?? item.awaySender?.title;
  return senderLabel === undefined ? {} : { senderLabel };
}

const LEGACY_AUTOMATION_PREFIX = /^\[Triggered by schedule task: [^\r\n]+\]\r?\n\r?\n/;
const LEGACY_AUTOMATION_MESSAGE_ID = /^scheduled-task-message:(.+):\d+:(?:scheduled|manual)$/;

/** The words of a message as the user typed them: none when only files were sent. */
export const typedMessageText = (
  text: string,
  attachments: ReadonlyArray<unknown> | undefined,
): string =>
  (attachments?.length ?? 0) > 0 && text.trim() === ATTACHMENT_ONLY_BOOTSTRAP_PROMPT ? "" : text;

/**
 * Text and sender label for a user-role message. Older scheduled messages
 * stored their attribution in the prompt itself. Attachment-only bootstrap
 * prompts stay on the wire but have no user-facing body. A message from a
 * linked chat is presented from its stored `linkedPeer` alone: no text in it
 * can make it read as the owner's or a scheduled task's.
 */
export function resolveUserMessagePresentation(message: {
  readonly id?: string;
  readonly role: string;
  readonly text: string;
  readonly attachments?: ReadonlyArray<unknown> | undefined;
  readonly createdBy?: OrchestrationV2Actor;
  readonly creationSource?: OrchestrationV2CreationSource;
  readonly scheduledTaskId?: ScheduledTaskId;
  readonly senderLabel?: string | undefined;
  readonly linkedPeer?: ThreadLinkPeer | undefined;
}): {
  readonly text: string;
  /** Who sent a user-role message the user did not type. */
  readonly attribution: "automation" | "agent" | "t3code" | null;
  readonly scheduledTaskId: ScheduledTaskId | undefined;
} {
  if (message.role !== "user") {
    return { text: message.text, attribution: null, scheduledTaskId: undefined };
  }
  if (message.linkedPeer !== undefined || message.senderLabel !== undefined) {
    return { text: message.text, attribution: "agent", scheduledTaskId: undefined };
  }
  const text = typedMessageText(message.text, message.attachments);
  if (message.scheduledTaskId !== undefined) {
    return {
      text,
      attribution: "automation",
      scheduledTaskId: message.scheduledTaskId,
    };
  }
  const legacyPrefix = LEGACY_AUTOMATION_PREFIX.exec(text);
  const legacyTaskId = legacyPrefix
    ? LEGACY_AUTOMATION_MESSAGE_ID.exec(message.id ?? "")?.[1]
    : undefined;
  if (legacyPrefix !== null && (legacyTaskId !== undefined || message.createdBy === "agent")) {
    return {
      text: text.slice(legacyPrefix[0].length),
      attribution: "automation",
      scheduledTaskId: legacyTaskId === undefined ? undefined : ScheduledTaskId.make(legacyTaskId),
    };
  }
  return {
    text,
    // Restart continuations were sent as the agent before they became notices.
    attribution:
      message.createdBy !== "agent"
        ? null
        : message.creationSource === "server"
          ? "t3code"
          : "agent",
    scheduledTaskId: undefined,
  };
}

/**
 * How a message reached the agent, when it did more than start a turn. One sent while the agent
 * only waited on background work started a new reply, so it says nothing.
 */
export function userMessageIntent(message: {
  readonly inputIntent?: OrchestrationV2UserMessageInputIntent | undefined;
  readonly agentWasWaiting?: boolean | undefined;
}): { readonly label: "From queue" | "Steer"; readonly explanation: string } | null {
  if (message.agentWasWaiting) return null;
  switch (message.inputIntent) {
    case "queued_turn":
      return { label: "From queue", explanation: "Queued while the agent was busy" };
    case "steer":
      return { label: "Steer", explanation: "Steered the active turn" };
    case "promoted_queued_to_steer":
      return {
        label: "Steer",
        explanation: "Originally queued, then promoted to steer the active turn",
      };
    default:
      return null;
  }
}

/** The status a sent message shows. One that arrived, or is still on its way, shows none. */
export function userMessageDeliveryStatus(
  status: OrchestrationV2TurnItemStatus | undefined,
): OrchestrationV2TurnItemStatus | null {
  return status === undefined ||
    status === "completed" ||
    status === "pending" ||
    status === "waiting"
    ? null
    : status;
}

// Delegated tasks open with this role line (OrchestratorMcpService); the task follows it.
const DELEGATED_ROLE_PREAMBLE = /^Act as the [a-z]+ sub-agent for this task\.\s*/;
const AGENT_MESSAGE_PREVIEW_LENGTH = 240;

/** One line saying what an agent-sent message is about, for its collapsed row. */
export function agentMessagePreview(text: string): string {
  // The row shows one line, so a long message only needs its opening scanned.
  return (
    text
      .slice(0, AGENT_MESSAGE_PREVIEW_LENGTH * 8)
      .replace(DELEGATED_ROLE_PREAMBLE, "")
      // A heading runs into the line after it once flattened, so it ends with a colon.
      .replace(/^[ \t]*#{1,6}[ \t]+(.+)$/gm, (_, line: string) => {
        const heading = line.trimEnd();
        return /[.:!?]$/.test(heading) ? heading : `${heading}:`;
      })
      .replace(/^[ \t]*(?:>|[-*+]|\d+\.)[ \t]+/gm, "")
      .replace(/\*\*|`/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, AGENT_MESSAGE_PREVIEW_LENGTH)
  );
}
