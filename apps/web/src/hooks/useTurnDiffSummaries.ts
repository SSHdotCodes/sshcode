import { useMemo, useState } from "react";
import { deriveThreadCheckpointSummaries } from "@t3tools/client-runtime/state/thread-checkpoints";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import { createKeeper, sameFlatEntries } from "../lib/keepValue";
import { inferCheckpointTurnCountByRunId } from "../session-logic";
import type { TurnDiffSummary } from "../types";

export function useTurnDiffSummaries(projection: OrchestrationV2ThreadProjection | null) {
  // The projection changes with every piece of streamed text, the changed files once a turn.
  const [keep] = useState(() => createKeeper<ReadonlyArray<TurnDiffSummary>>(sameFlatEntries));
  const turnDiffSummaries = useMemo(
    () => keep(projection === null ? [] : deriveThreadCheckpointSummaries(projection)),
    [keep, projection],
  );

  const inferredCheckpointTurnCountByRunId = useMemo(
    () => inferCheckpointTurnCountByRunId(turnDiffSummaries),
    [turnDiffSummaries],
  );

  return { turnDiffSummaries, inferredCheckpointTurnCountByRunId };
}
