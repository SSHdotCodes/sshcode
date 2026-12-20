import type { OrchestrationV2TakeOverSubagentsResult } from "@t3tools/contracts";

/** The menu entry, the same on the Mac and the phone. */
export const TAKE_OVER_SUBAGENTS_LABEL = "Take over subagents";
export const TAKE_OVER_SUBAGENTS_EMPTY = "No other chat has subagents working";

/** One source row: the chat and how many of its subagents would come. */
export function subagentTakeoverSourceDetail(count: number): string {
  return count === 1 ? "1 subagent" : `${count} subagents`;
}

/** What a finished takeover says, for a toast or an alert. */
export function subagentTakeoverSummary(
  fromTitle: string,
  result: OrchestrationV2TakeOverSubagentsResult,
): { readonly title: string; readonly description?: string } {
  const stayed = result.skipped.join(" ");
  if (result.moved === 0)
    return {
      title: "Nothing moved",
      description: stayed.length > 0 ? stayed : "Its subagents are done and their results read.",
    };
  return {
    title: `Took over ${subagentTakeoverSourceDetail(result.moved)} from “${fromTitle}”`,
    ...(stayed.length > 0 ? { description: `Some stayed: ${stayed}` } : {}),
  };
}
