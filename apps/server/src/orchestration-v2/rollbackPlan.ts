import {
  latestProviderTurnForAttempt,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  type ProviderThreadId,
  type RunId,
} from "@t3tools/contracts";

export interface RollbackPlan {
  readonly discardedRuns: ReadonlyArray<OrchestrationV2Run>;
  /** Every session that answered a discarded run, with the last turn it keeps, if any. */
  readonly rewinds: ReadonlyArray<{
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly kept: KeptTurn | undefined;
    /**
     * Whether the next message can go straight to it. An agent the chat left before, whose account
     * may be gone by now, does not hold up the undo.
     */
    readonly required: boolean;
  }>;
  /** The session that gave the last answer that stays. Undefined at the start of the chat. */
  readonly continuesIn: ProviderThreadId | undefined;
}

interface KeptTurn {
  readonly run: OrchestrationV2Run;
  readonly turn: OrchestrationV2ProviderTurn;
}

/** Which messages the chat held when the undo was asked for. */
export interface RollbackScope {
  readonly lastRunOrdinal: number;
  /** They waited in the queue, so the undo does not concern them either. */
  readonly queuedRunIds: ReadonlyArray<RunId>;
}

export const rollbackScope = (
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal" | "status">>,
): RollbackScope => ({
  lastRunOrdinal: runs.reduce((last, run) => Math.max(last, run.ordinal), 0),
  queuedRunIds: runs.flatMap((run) => (run.status === "queued" ? [run.id] : [])),
});

/**
 * What it takes to bring a chat back to how it was after run `targetOrdinal`. Runs undone earlier
 * no longer count, and the messages in between may have gone to different agents. A message sent
 * after the undo was asked for (`asked`) stays, unless an agent has a turn of it: the agent's
 * session loses that one. Undefined when a run that stays has no recorded turn to go back to.
 */
export function planRollback(
  records: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "attempts" | "providerTurns" | "providerThreads"
  >,
  targetOrdinal: number,
  asked?: RollbackScope,
): RollbackPlan | undefined {
  const { runs } = records;
  if (targetOrdinal > 0 && !runs.some((run) => run.ordinal <= targetOrdinal)) return undefined;
  const keptRuns = runs
    .filter((run) => run.ordinal <= targetOrdinal && run.status !== "rolled_back")
    .toReversed();
  const attemptsById = new Map(records.attempts.map((attempt) => [attempt.id, attempt]));
  const turnsByAttempt = Map.groupBy(records.providerTurns, (turn) => turn.runAttemptId);
  const turnsById = new Map(records.providerTurns.map((turn) => [turn.id, turn]));
  const turnOf = (run: OrchestrationV2Run) => {
    if (run.activeAttemptId === null) return undefined;
    const attempt = attemptsById.get(run.activeAttemptId);
    if (attempt === undefined) return undefined;
    // A goal run can span several native turns; go back to its last.
    return (
      latestProviderTurnForAttempt(turnsByAttempt.get(attempt.id) ?? [], attempt.id) ??
      (attempt.providerTurnId === null ? undefined : turnsById.get(attempt.providerTurnId))
    );
  };
  const lastKept = (providerThreadId?: ProviderThreadId): KeptTurn | "unknown" | undefined => {
    for (const run of keptRuns) {
      const turn = turnOf(run);
      const answeredBy = turn?.providerThreadId ?? run.providerThreadId ?? providerThreadId;
      if (providerThreadId !== undefined && answeredBy !== providerThreadId) continue;
      if (turn !== undefined) return { run, turn };
      // A stopped or failed run that never reached its agent left nothing to go back to.
      if (run.status === "completed") return "unknown";
    }
    return undefined;
  };

  // Stopped and failed runs after the target leave the sessions too, so they must not stay visible.
  const queued = new Set(asked?.queuedRunIds);
  const sentSince = (run: OrchestrationV2Run) =>
    asked !== undefined &&
    (run.ordinal > asked.lastRunOrdinal || queued.has(run.id)) &&
    turnOf(run) === undefined;
  const discardedRuns = runs.filter(
    (run) =>
      run.ordinal > targetOrdinal &&
      !sentSince(run) &&
      (run.status === "completed" ||
        run.status === "interrupted" ||
        run.status === "failed" ||
        run.status === "cancelled"),
  );
  const last = lastKept();
  if (last === "unknown") return undefined;
  const rewinds: Array<RollbackPlan["rewinds"][number]> = [];
  const undoneIn = new Set(
    discardedRuns.map(
      (run) =>
        turnOf(run)?.providerThreadId ??
        run.providerThreadId ??
        records.thread.activeProviderThreadId,
    ),
  );
  for (const providerThread of records.providerThreads) {
    if (!undoneIn.has(providerThread.id)) continue;
    const required =
      providerThread.id === records.thread.activeProviderThreadId ||
      providerThread.id === last?.turn.providerThreadId;
    const kept = lastKept(providerThread.id);
    if (kept !== "unknown") rewinds.push({ providerThread, kept, required });
    else if (required) return undefined;
  }
  return { discardedRuns, rewinds, continuesIn: last?.turn.providerThreadId };
}
