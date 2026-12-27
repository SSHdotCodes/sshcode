import {
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import { derive } from "@t3tools/provider-core/server/IdAllocator";

const PREFIX = "import:";

/** The chat a Claude Code or Codex session is imported as: one per account and session. */
export const importedSessionThreadId = (providerInstanceId: string, nativeId: string) =>
  ThreadId.make(`${PREFIX}${providerInstanceId}:${nativeId}`);

/**
 * Whether an imported chat still goes on with the agent and session it came from, which know its
 * history. The import's provider thread is named after that session and keeps its name when the
 * agent goes on in a full copy, or in a new session that got the history as text.
 * A session opened again after its chat was deleted has a number behind its id.
 */
export const continuesImportedSession = (
  threadId: ThreadId,
  providerThread: Pick<OrchestrationV2ProviderThread, "id" | "driver" | "nativeThreadRef">,
) => {
  if (providerThread.nativeThreadRef?.nativeId == null || !threadId.startsWith(PREFIX))
    return false;
  const nativeThreadId = /:([^:]+)(?::\d+)?$/u.exec(threadId)?.[1];
  return (
    nativeThreadId !== undefined &&
    providerThread.id === derive.providerThread({ driver: providerThread.driver, nativeThreadId })
  );
};

/**
 * Whether a chat was opened from an agent's saved session whose messages were never copied here.
 * Until its first turn only that session knows them, so a new one would know nothing of the chat.
 */
export const onlyInAgentSession = (
  thread: Pick<OrchestrationV2AppThread, "id" | "historyOrigin">,
  providerThread: Pick<
    OrchestrationV2ProviderThread,
    "driver" | "providerInstanceId" | "nativeThreadRef"
  >,
) => {
  const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
  if (nativeThreadId == null || thread.historyOrigin === "v1_import") return false;
  const opened = derive.threadFromProviderThread({
    driver: providerThread.driver,
    providerInstanceId: providerThread.providerInstanceId,
    nativeThreadId,
  });
  // One opened again after its chat was deleted has a number behind it.
  return thread.id === opened || /^:\d+$/u.test(thread.id.replace(opened, ""));
};
