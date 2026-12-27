import { visibleTurnItemChangeIndex } from "@t3tools/client-runtime/state/orchestration-v2-projection";
import { useMemo, useState } from "react";
import { deriveThreadCheckpointSummaries } from "@t3tools/client-runtime/state/thread-checkpoints";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import { createKeeper, sameFlatEntries } from "../lib/keepValue";
import { inferCheckpointTurnCountByRunId } from "../session-logic";
import type { TurnDiffSummary } from "../types";

// Checkpoints point at the last assistant ID of their run. The message body
// and tool output can change without moving that target, including on paged history.
function sameTargets(
  before: OrchestrationV2ThreadProjection,
  next: OrchestrationV2ThreadProjection,
) {
  if (before.checkpoints !== next.checkpoints) return false;
  if (
    before.messages !== next.messages &&
    (before.messages.length !== next.messages.length ||
      before.messages.some((message, index) => {
        const updated = next.messages[index]!;
        return (
          message !== updated &&
          (message.id !== updated.id ||
            message.role !== updated.role ||
            message.runId !== updated.runId)
        );
      }))
  )
    return false;
  if (before.visibleTurnItems === next.visibleTurnItems) return true;
  const index = visibleTurnItemChangeIndex(before.visibleTurnItems, next.visibleTurnItems);
  if (index === null) return false;
  const a = before.visibleTurnItems[index]?.item;
  const b = next.visibleTurnItems[index]!.item;
  return a?.type === "assistant_message"
    ? b.type === "assistant_message" && a.runId === b.runId && a.messageId === b.messageId
    : b.type !== "assistant_message";
}

export function createTurnDiffSummaries() {
  const keep = createKeeper<ReadonlyArray<TurnDiffSummary>>(sameFlatEntries);
  let previous: OrchestrationV2ThreadProjection | null = null;
  let summaries: ReadonlyArray<TurnDiffSummary> = [];
  return (projection: OrchestrationV2ThreadProjection | null) => {
    if (!projection || !previous || !sameTargets(previous, projection)) {
      summaries = keep(projection === null ? [] : deriveThreadCheckpointSummaries(projection));
    }
    previous = projection;
    return summaries;
  };
}

export function useTurnDiffSummaries(projection: OrchestrationV2ThreadProjection | null) {
  const [summarize] = useState(createTurnDiffSummaries);
  const turnDiffSummaries = useMemo(() => summarize(projection), [summarize, projection]);

  const inferredCheckpointTurnCountByRunId = useMemo(
    () => inferCheckpointTurnCountByRunId(turnDiffSummaries),
    [turnDiffSummaries],
  );

  return { turnDiffSummaries, inferredCheckpointTurnCountByRunId };
}
