import type { OrchestrationV2ThreadProjection, RunId } from "@t3tools/contracts";
import type { ThreadCheckpointSummary } from "./threadCheckpoints.ts";

/** The server may stop at a folder change on an older page whose runs aren't loaded. */
interface ReviewPoint {
  readonly turnCount: number;
  readonly runId: RunId | null;
}

export interface SavedReviewMark extends ReviewPoint {
  readonly previous?: ReviewPoint;
}

/** One undo survives a reload without recording the chat's entire review history. */
export function advanceReviewMark(
  current: SavedReviewMark | undefined,
  next: SavedReviewMark,
): SavedReviewMark {
  if (!current) return next;
  if (current.turnCount === next.turnCount && current.runId === next.runId) return current;
  return { ...next, previous: { runId: current.runId, turnCount: current.turnCount } };
}

export function reviewMarkAt(
  turns: ReadonlyArray<ThreadCheckpointSummary>,
  turnCount: number,
): SavedReviewMark {
  const turn = turns.find(
    (turn) => turn.checkpointTurnCount === turnCount && turn.status === "ready",
  );
  return { turnCount, runId: turn?.runId ?? null };
}

export interface ReviewMark extends ReviewPoint {
  readonly runId: RunId;
}

type Turn = Pick<
  ThreadCheckpointSummary,
  "checkpointTurnCount" | "runId" | "scopeId" | "status"
> & {
  readonly folder?: string | undefined;
  readonly sessionFolder?: string | undefined;
  readonly followsBaseline?: boolean;
};

/** A root checkpoint scope can move with the chat. Use the run's session when it still exists. */
export function reviewTurns(
  turns: readonly ThreadCheckpointSummary[],
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "runs" | "providerThreads" | "providerSessions" | "checkpointScopes"
  > &
    Partial<Pick<OrchestrationV2ThreadProjection, "checkpoints">>,
) {
  const scopes = new Map(projection.checkpointScopes.map((scope) => [scope.id, scope.cwd]));
  const sessions = new Map(projection.providerSessions.map((session) => [session.id, session.cwd]));
  const threads = new Map(
    projection.providerThreads.map((thread) => [
      thread.id,
      thread.providerSessionId && sessions.get(thread.providerSessionId),
    ]),
  );
  const runs = new Map(
    projection.runs.map((run) => [
      run.id,
      run.providerThreadId && threads.get(run.providerThreadId),
    ]),
  );
  // After a rewind the last undone checkpoint can be replaced by a numbered file baseline.
  // It has no run, so the regular turn summaries correctly omit it.
  const baselines = new Set<number>();
  for (const checkpoint of projection.checkpoints ?? [])
    if (checkpoint.runId === null && checkpoint.appRunOrdinal !== null)
      baselines.add(checkpoint.appRunOrdinal);
  return turns.map((turn) => {
    const folder = turn.scopeId && scopes.get(turn.scopeId);
    return {
      ...turn,
      folder,
      sessionFolder: runs.get(turn.runId) ?? folder,
      followsBaseline: baselines.has(turn.checkpointTurnCount - 1),
    };
  });
}

export function reviewActionTitle(end: number, start: number, range: boolean, compact = false) {
  return !range && end > start + 1
    ? "Mark reviewed up to here"
    : compact
      ? "Mark reviewed"
      : `Mark reviewed through turn ${end}`;
}

/** A range starts after the mark and ends at the last turn actually returned. */
export function reviewRangeLabel(
  from: number,
  to: number | undefined,
  latest: number | undefined,
  history: readonly Turn[] = [],
) {
  if (to === undefined || to <= from) return from ? `Since turn ${from}` : "All turns";
  const more = latest !== undefined && latest > to;
  if (!more && from === 0) return "All turns";
  if (!more && to === from + 1) return `Since turn ${from}`;
  // A gap can be an older page or a turn without a snapshot. Only a confirmed rewind
  // breaks the range, and another run at the same number puts that turn back.
  const undone = new Set<number>();
  for (const turn of history) {
    const n = turn.checkpointTurnCount;
    if (n <= from || n > to) continue;
    if (turn.status === "stale" && n < to) undone.add(n);
    if (turn.followsBaseline && n - 1 > from) undone.add(n - 1);
  }
  if (undone.size) {
    for (const turn of history)
      if (turn.status !== "stale") undone.delete(turn.checkpointTurnCount);
  }
  const spans: string[] = [];
  let first = from + 1;
  for (const stop of [...undone, to + 1].sort((a, b) => a - b)) {
    if (first < stop) spans.push(first === stop - 1 ? String(first) : `${first}–${stop - 1}`);
    first = stop + 1;
  }
  const label = to - from - undone.size === 1 ? "Turn" : "Turns";
  return `${label} ${spans.join(", ")}${more ? ` of ${latest}` : ""}`;
}

/** The first uninterrupted stretch in one folder. Marking it starts the next stretch. */
export function checkpointReview(
  mark: ReviewPoint | undefined,
  turns: readonly Turn[],
  pinned?: ReviewPoint,
) {
  const start = mark?.turnCount ?? 0;
  const ready = turns
    .filter((turn) => turn.status === "ready")
    .sort((a, b) => a.checkpointTurnCount - b.checkpointTurnCount);
  const latest = ready.at(-1)?.checkpointTurnCount;
  // A mark absent from a partial history is still usable. A replacement at the same number is not.
  const marked = turns.filter((turn) => turn.checkpointTurnCount === start);
  const gone =
    (mark && latest === undefined) ||
    (latest !== undefined && latest < start) ||
    (marked.length > 0 &&
      !marked.some(
        (turn) => turn.status === "ready" && (mark?.runId == null || turn.runId === mark.runId),
      ));
  if (gone || latest === start || latest === undefined) {
    return {
      title: reviewRangeLabel(start, undefined, latest),
      end: undefined,
      caughtUp: !gone && latest === start,
      message: !mark
        ? null
        : gone
          ? `Turn ${start} is no longer available.`
          : `Reviewed through turn ${start}.`,
    };
  }
  let last: Turn | undefined;
  for (const turn of ready) {
    if (turn.checkpointTurnCount <= start) continue;
    // A pinned comparison can scroll off the loaded page. The server still knows its end.
    if (
      pinned?.runId &&
      pinned.turnCount > start &&
      pinned.turnCount < turn.checkpointTurnCount &&
      !turns.some((item) => item.checkpointTurnCount === pinned.turnCount)
    ) {
      return {
        title: reviewRangeLabel(start, pinned.turnCount, latest, turns),
        end: { turnCount: pinned.turnCount, runId: pinned.runId },
        message: null,
        caughtUp: false,
      };
    }
    if (
      last &&
      ((last.folder ?? last.scopeId) !== (turn.folder ?? turn.scopeId) ||
        last.sessionFolder !== turn.sessionFolder)
    )
      break;
    last = turn;
    if (
      pinned?.turnCount === turn.checkpointTurnCount &&
      (pinned.runId === null || pinned.runId === turn.runId)
    )
      break;
  }
  const end = { turnCount: last!.checkpointTurnCount, runId: last!.runId };
  return {
    title: reviewRangeLabel(start, end.turnCount, latest, turns),
    end,
    message: null,
    caughtUp: false,
  };
}
