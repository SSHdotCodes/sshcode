import { ThreadId, type OrchestrationV2ProviderThread } from "@t3tools/contracts";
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
