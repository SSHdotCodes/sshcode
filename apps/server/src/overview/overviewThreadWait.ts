import {
  OrchestratorMcpThreadWaitInput,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { deriveBlockedOnThreadWait } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import { parseThreadLinkHref } from "@t3tools/shared/threadLinks";
import * as Schema from "effect/Schema";

const decodeWait = Schema.decodeUnknownOption(OrchestratorMcpThreadWaitInput);

export function overviewThreadWaitFields(input: Parameters<typeof deriveBlockedOnThreadWait>[0]): {
  readonly blockedOnThreadWait?: true;
  readonly overviewWaitTargets?: NonNullable<OrchestrationV2ThreadShell["overviewWaitTargets"]>;
} {
  if (!deriveBlockedOnThreadWait(input)) return {};
  const targets: NonNullable<OrchestrationV2ThreadShell["overviewWaitTargets"]>[number][] = [];
  for (const item of input.turnItems) {
    if (
      item.runId !== input.activeRun?.id ||
      item.type !== "dynamic_tool" ||
      (item.status !== "running" && item.status !== "waiting")
    )
      continue;
    // A delegate call in wait mode can still be preparing a child and does not yet name it.
    if (resolveT3McpToolId(item.toolName) !== "t3_thread_wait")
      return { blockedOnThreadWait: true };
    const decoded = decodeWait(item.input);
    if (decoded._tag === "None") return { blockedOnThreadWait: true };
    const { threadId, runId } = decoded.value;
    targets.push({
      reference: parseThreadLinkHref(threadId) ?? threadId,
      ...(runId === undefined ? {} : { runId }),
    });
  }
  return {
    blockedOnThreadWait: true,
    ...(targets.length > 0 ? { overviewWaitTargets: targets } : {}),
  };
}
