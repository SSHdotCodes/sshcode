import {
  connectionWorkLabel,
  connectionWorkStatus,
  type EnvironmentConnectionPhase,
} from "@t3tools/client-runtime/connection";
import {
  formatSubagentDisplayTitle,
  subagentDetailPreview,
  subagentStatusLabel,
  subagentUsageLimitStatusLine,
} from "@t3tools/client-runtime/state/subagent-display";
import {
  isActiveSubagentStatus,
  isTerminalSubagentStatus,
  subagentPromptTitle,
} from "@t3tools/client-runtime/state/subagentRuntime";
import type { EnvironmentId, OrchestrationV2Subagent, ThreadId } from "@t3tools/contracts";
import { copySorted } from "@t3tools/shared/Array";

export type SubagentRowTone = "needs-you" | "working" | "completed" | "failed" | "stopped";

export interface SubagentRowPresentation {
  readonly title: string;
  /** Live agents lead with progress; settled ones lead with what came out. */
  readonly detail: string | null;
  readonly statusLabel: string;
  readonly tone: SubagentRowTone;
  readonly live: boolean;
  readonly usageLimitPaused?: true;
  /** Provider-native tasks have no thread of their own to open. */
  readonly canOpenThread: boolean;
}

function rowTitle(subagent: Pick<OrchestrationV2Subagent, "title" | "prompt">): string {
  const title = subagent.title?.trim();
  if (title) return formatSubagentDisplayTitle(title);
  const prompt = subagent.prompt.trim();
  if (prompt.length === 0) return "Subagent";
  return subagentPromptTitle(prompt);
}

function rowTone(status: OrchestrationV2Subagent["status"]): SubagentRowTone {
  if (isActiveSubagentStatus(status)) return "working";
  if (status === "completed") return "completed";
  if (status === "failed") return "failed";
  return "stopped";
}

export function resolveSubagentRowPresentation(
  subagent: Pick<
    OrchestrationV2Subagent,
    "title" | "prompt" | "status" | "progress" | "result" | "childThreadId" | "usageLimitPause"
  > & { readonly remote?: OrchestrationV2Subagent["remote"] | undefined },
  phase?: EnvironmentConnectionPhase,
  needsYou = false,
): SubagentRowPresentation {
  if (subagent.usageLimitPause !== undefined) {
    return {
      title: rowTitle(subagent),
      detail: null,
      statusLabel: subagentUsageLimitStatusLine(subagent.usageLimitPause),
      tone: "stopped",
      live: false,
      usageLimitPaused: true,
      canOpenThread: subagent.childThreadId !== null,
    };
  }
  const live = isActiveSubagentStatus(subagent.status);
  const connection = live ? connectionWorkStatus(phase) : null;
  if (connection !== null)
    return {
      title: rowTitle(subagent),
      detail: null,
      statusLabel: needsYou ? "Needs you" : connectionWorkLabel(connection),
      tone: "stopped",
      live: false,
      canOpenThread: subagent.childThreadId !== null,
    };
  const waitingForOwner = live && needsYou;
  return {
    title: rowTitle(subagent),
    detail: subagentDetailPreview(subagent),
    statusLabel: waitingForOwner ? "Needs you" : subagentStatusLabel(subagent.status),
    tone: waitingForOwner ? "needs-you" : rowTone(subagent.status),
    live,
    canOpenThread: subagent.childThreadId !== null,
  };
}

/**
 * Forty rows are several screens, so the sheet opens on the ones that wait for the user, then
 * those that work, then those that failed. Within each, the turn's own order stays.
 */
export function agentsSheetOrder<Subagent extends Pick<OrchestrationV2Subagent, "status">>(
  subagents: ReadonlyArray<Subagent>,
  asks: (subagent: Subagent) => boolean,
): ReadonlyArray<Subagent> {
  const rank = (subagent: Subagent) => {
    if (isActiveSubagentStatus(subagent.status) && asks(subagent)) return 0;
    if (!isTerminalSubagentStatus(subagent.status)) return 1;
    return subagent.status === "failed" ? 2 : 3;
  };
  return copySorted(subagents, (left, right) => rank(left) - rank(right));
}

/**
 * Where a Stop tap on this row goes, or null when the phone can't stop it.
 * App-owned tasks stop by interrupting their child thread, as on the Mac.
 * Provider-native tasks need native task state the phone roster doesn't
 * carry, so their stop stays on the Mac.
 */
export function subagentStopTarget(
  subagent: Pick<
    OrchestrationV2Subagent,
    "origin" | "childThreadId" | "startedAt" | "status" | "remote"
  >,
  environmentId: EnvironmentId,
): { readonly environmentId: EnvironmentId; readonly threadId: ThreadId } | null {
  if (
    subagent.origin !== "app_owned" ||
    subagent.childThreadId === null ||
    subagent.startedAt === null ||
    !isActiveSubagentStatus(subagent.status)
  ) {
    return null;
  }
  return {
    environmentId: subagent.remote?.environmentId ?? environmentId,
    threadId: subagent.childThreadId,
  };
}
