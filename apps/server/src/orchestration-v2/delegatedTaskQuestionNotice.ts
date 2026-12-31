import {
  CommandId,
  MessageId,
  OrchestrationV2UserInputQuestion,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Subagent,
  userInputQuestionsForAgent,
  type OrchestrationV2RuntimeRequest,
  RuntimeRequestId,
} from "@t3tools/contracts";
import { reportLabel } from "@t3tools/provider-core/server/notification";
import * as Schema from "effect/Schema";
import { subagentLabel } from "./NotificationMailbox.ts";
import { taskReference } from "./taskReference.ts";

const encodeQuestionArray = Schema.encodeSync(Schema.Array(OrchestrationV2UserInputQuestion));
// Pictures read as file names: an attachment id means nothing to the lead agent.
const encodeQuestions = (questions: ReadonlyArray<OrchestrationV2UserInputQuestion>) =>
  JSON.stringify(userInputQuestionsForAgent(encodeQuestionArray(questions)));

export const DELEGATED_TASK_QUESTION_MESSAGE_ID_PREFIX = "message:delegated-task-question:";

export const delegatedTaskQuestionIds = (threadId: string, requestId: string) => {
  const key = `${threadId}:${requestId}`;
  return {
    commandId: CommandId.make(`server:delegated-task-question:${key}`),
    messageId: MessageId.make(`${DELEGATED_TASK_QUESTION_MESSAGE_ID_PREFIX}${key}`),
  };
};

/** The subagent's question `message` tells its lead of, or undefined for any other message. */
export const delegatedTaskQuestionOf = (
  message: Pick<OrchestrationV2ConversationMessage, "id" | "threadId" | "notification">,
) => {
  const prefix = `${DELEGATED_TASK_QUESTION_MESSAGE_ID_PREFIX}${message.threadId}:`;
  const source = message.notification?.source;
  return message.id.startsWith(prefix) &&
    source?.kind === "delegated_task" &&
    source.childThreadId !== undefined
    ? {
        childThreadId: source.childThreadId,
        requestId: RuntimeRequestId.make(message.id.slice(prefix.length)),
      }
    : undefined;
};

export const delegatedTaskQuestionNotice = (
  task: Pick<
    OrchestrationV2Subagent,
    "id" | "title" | "prompt" | "threadId" | "providerInstanceId" | "model"
  >,
  childThreadId: NonNullable<OrchestrationV2Subagent["childThreadId"]>,
  requestId: OrchestrationV2RuntimeRequest["id"],
  responseType: OrchestrationV2RuntimeRequest["responseCapability"]["type"],
  questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
) => {
  const label = reportLabel(task.title?.trim() || task.prompt);
  const state = responseType === "message" ? "still working" : "blocked";
  const title = subagentLabel(task);
  const name = title === undefined ? "Subagent" : `Subagent "${title}"`;
  const target = `{threadId:${JSON.stringify(taskReference(task.id))},requestId:${JSON.stringify(requestId)}}`;
  const question =
    questions.length > 0 ? `${encodeQuestions(questions)}\n` : "t3_pending_request_read then ";
  return {
    ...delegatedTaskQuestionIds(task.threadId, requestId),
    text: `${name}: question (${task.providerInstanceId}/${task.model ?? "default"}), ${state}.\n${question}t3_pending_request_respond ${target} with answers from task/user instructions. If unclear, ask_user and relay.`,
    notification: {
      source: { kind: "delegated_task" as const, taskIds: [task.id], childThreadId },
      outcome: "updated" as const,
      summary: `Delegated task${label === undefined ? "" : ` "${label}"`} has a question`,
    },
  };
};
