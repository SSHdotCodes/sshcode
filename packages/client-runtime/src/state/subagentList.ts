/** Finding one of a chat's subagents in a long list, telling it something or stopping it from its row. */
import type { EnvironmentId, NodeId, OrchestrationV2Subagent, ThreadId } from "@t3tools/contracts";
import { isActiveSubagentStatus } from "./subagentRuntime.ts";

export const SUBAGENT_FIND_HINT = "Find by name";
export const SUBAGENT_NOT_FOUND = "No subagent by that name.";

/** Takes rows with every word of the search in them, in any order. Null while nothing is searched. */
export function subagentFinder(query: string): ((text: string) => boolean) | null {
  const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return null;
  return (text) => {
    const row = text.toLowerCase();
    return words.every((word) => row.includes(word));
  };
}

export const tellSubagentWords = (working: boolean) =>
  working
    ? {
        placeholder: "Tell it something",
        effect: "It reads this now if it can, or after this turn.",
      }
    : { placeholder: "Give it more to do", effect: "It starts on this right away." };

/** Said when the computer gives no reason of its own. */
export const TELL_SUBAGENT_FAILED = "It could not be sent. Try again.";

export const stopSubagentWords = (title: string) => ({
  title: `Stop subagent “${title}”?`,
  effect: "What it has done so far stays in its chat.",
  failed: "Could not stop subagent",
});
export const stopWorkflowWords = (title: string) => ({
  title: `Stop workflow “${title}”?`,
  effect: "Every subagent it is running stops with it.",
  failed: "Could not stop workflow",
});

interface SubagentStopInput {
  readonly threadId: ThreadId;
  readonly subagentId?: NodeId;
}
type SubagentStop = { readonly environmentId: EnvironmentId } & (
  | { readonly kind: "subagent"; readonly input: SubagentStopInput }
  | { readonly kind: "workflow"; readonly input: Required<SubagentStopInput> }
);

/**
 * What stopping a subagent sends: an interrupt of its own chat, of one of Claude's own subagents by
 * its id, or the end of a whole Claude workflow. Null when it can't be stopped or has nothing left
 * to stop.
 */
export function subagentStop(
  subagent: Pick<
    OrchestrationV2Subagent,
    | "id"
    | "threadId"
    | "runId"
    | "origin"
    | "driver"
    | "childThreadId"
    | "nativeTaskRef"
    | "remote"
    | "startedAt"
    | "status"
    | "usageLimitPause"
    | "workflow"
  >,
  environmentId: EnvironmentId,
): SubagentStop | null {
  if (subagent.startedAt === null) return null;
  const active = isActiveSubagentStatus(subagent.status);
  if (subagent.origin === "app_owned") {
    if (subagent.childThreadId === null || !(active || subagent.usageLimitPause)) return null;
    return {
      kind: "subagent",
      environmentId: subagent.remote?.environmentId ?? environmentId,
      input: { threadId: subagent.childThreadId },
    };
  }
  if (subagent.driver !== "claudeAgent" || subagent.remote || !active) return null;
  const input = { threadId: subagent.threadId, subagentId: subagent.id };
  if (subagent.workflow)
    return subagent.status === "running" ? { kind: "workflow", environmentId, input } : null;
  const native = subagent.nativeTaskRef;
  return subagent.runId !== null && native?.strength === "strong" && native.nativeId !== null
    ? { kind: "subagent", environmentId, input }
    : null;
}
