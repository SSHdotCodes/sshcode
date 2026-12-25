import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import type { TurnDiffSummary } from "../types";

/**
 * Names the latest thing after which files on disk may have changed: a settled item, the end of a
 * turn, a rewind, or a commit, pull or branch switch in this app (`gitChanges` counts them). File tools are explicit; completed commands are included because a shell
 * command can mutate the workspace without reporting the paths it touched. An undone turn's
 * checkpoint stays in the list as a stale one, so the latest that is kept tells of a rewind.
 */
export function deriveWorkspaceMutationId(
  visibleTurnItems: OrchestrationV2ThreadProjection["visibleTurnItems"],
  turnDiffSummaries: ReadonlyArray<Pick<TurnDiffSummary, "completedAt" | "status">>,
  gitChanges: number,
): string | null {
  const item = visibleTurnItems.findLast(
    ({ item }) =>
      (item.type === "command_execution" || item.type === "file_change") &&
      item.status !== "pending" &&
      item.status !== "running" &&
      item.status !== "waiting",
  )?.item;
  const latest = turnDiffSummaries.at(-1);
  if (item === undefined && latest === undefined && gitChanges === 0) return null;
  const kept = turnDiffSummaries.findLast(({ status }) => status !== "stale");
  return JSON.stringify([
    item?.id ?? null,
    latest?.completedAt ?? null,
    kept?.completedAt ?? null,
    gitChanges,
  ]);
}
