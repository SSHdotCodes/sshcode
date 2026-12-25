import {
  CommandId,
  MessageId,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type ThreadId,
} from "@t3tools/contracts";
import type { OrchestrationEffectRequestV2 } from "./EffectOutbox.ts";

type FirstTurnRun = Pick<OrchestrationV2Run, "id" | "ordinal" | "status"> &
  Partial<
    Pick<
      OrchestrationV2Run,
      "automaticProviderRetry" | "restartContinuationOfRunId" | "providerRetryContinuationOfRunId"
    >
  >;

const continuedRunId = (run: FirstTurnRun) =>
  run.restartContinuationOfRunId ?? run.providerRetryContinuationOfRunId;

/** Whether `run` ended the created chat's first turn as failed. `runs` holds its restarts and retries. */
export function isFirstCreatedChatFailure(
  run: FirstTurnRun,
  receipt: OrchestrationV2AppThread["createdChat"],
  runs: ReadonlyArray<FirstTurnRun> = [run],
): boolean {
  if (
    receipt === undefined ||
    run.status !== "failed" ||
    receipt.failureNoticeQueued ||
    receipt.startup === "failed" ||
    // The next try speaks for the chat.
    run.automaticProviderRetry?.status === "scheduled" ||
    runs.some((other) => continuedRunId(other) === run.id)
  )
    return false;
  let first: FirstTurnRun | undefined = run;
  for (let hops = 0; first !== undefined && first.ordinal !== 1 && hops < runs.length; hops++) {
    const source = continuedRunId(first);
    first = runs.find((other) => other.id === source);
  }
  return first?.ordinal === 1 && (receipt.firstRunId === null || receipt.firstRunId === first.id);
}

export const CREATED_CHAT_FAILURE_MESSAGE_ID_PREFIX = "message:created-chat-failure:";

export function createdChatFailureCommand(
  childThreadId: ThreadId,
  request: Extract<OrchestrationEffectRequestV2, { type: "created-chat.failure" }>,
) {
  const text = `The chat you created, "${request.title}", failed: ${request.error}`;
  return {
    type: "message.dispatch" as const,
    commandId: CommandId.make(`server:created-chat-failure:${childThreadId}`),
    messageId: MessageId.make(`${CREATED_CHAT_FAILURE_MESSAGE_ID_PREFIX}${childThreadId}`),
    threadId: request.creatorThreadId,
    text,
    notification: {
      source: { kind: "system" as const },
      outcome: "failed" as const,
      summary: text,
    },
    attachments: [],
    dispatchMode: { type: "queue_after_active" as const },
    createdBy: "agent" as const,
    creationSource: "server" as const,
  };
}
