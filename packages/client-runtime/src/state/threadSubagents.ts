/**
 * The subagent roster for one turn, and the compact label the mobile composer
 * pill renders for it.
 *
 * Scoped to a run rather than the whole thread: a thread accumulates every
 * subagent it ever spawned, while the pill and its sheet answer "what is this
 * turn doing right now". Agents an earlier turn started count too while they
 * are still working, since a later turn (a steer, a child's wake-up) doesn't
 * stop them, and once they finish during this turn's work, since this turn is
 * the one reading their results. A wake turn's work began with the prompt it
 * continues, so the tasks whose results woke it stay listed while it reads them.
 * Statuses come from the v2 projection directly, so this stays a pure fold
 * over `runs` and `subagents`.
 */
import * as DateTime from "effect/DateTime";
import {
  orchestrationV2RunWorkStartedAt,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import { copySorted } from "@t3tools/shared/Array";

import { isActiveSubagentStatus, isTerminalSubagentStatus } from "./subagentRuntime.ts";
import { resolveActiveThreadRun } from "./threadWorkflows.ts";

type Projection = OrchestrationV2ThreadProjection;
type Subagent = OrchestrationV2Subagent;
type RunId = Projection["runs"][number]["id"];

export interface ThreadTurnSubagents {
  /**
   * The run the roster belongs to: the active one, else the most recent one that spawned agents.
   * The roster also carries agents from earlier runs that are still working.
   */
  readonly runId: RunId | null;
  readonly turnActive: boolean;
  /**
   * Working agents first, then ones not yet running, then finished ones; each
   * group in spawn order (startedAt, falling back to updatedAt for agents that
   * never started).
   */
  readonly subagents: ReadonlyArray<Subagent>;
  readonly liveCount: number;
  readonly settledCount: number;
}

export interface SubagentPillSegment {
  readonly label: string;
  readonly accessibilityLabel: string;
}

function orderKey(subagent: Subagent): number {
  return DateTime.toEpochMillis(subagent.startedAt ?? subagent.updatedAt);
}

/** What is still happening reads first, as in Claude Code's and Codex's agent lists. */
function statusRank(subagent: Subagent): number {
  if (isActiveSubagentStatus(subagent.status)) return 0;
  return isTerminalSubagentStatus(subagent.status) ? 2 : 1;
}

/**
 * The subagents an open chat came with, plus the `finished` ones of turns it did not load, in the
 * order they started. The chat's own record of a subagent is the newer one.
 */
export function withFinishedSubagents(
  loaded: ReadonlyArray<Subagent>,
  finished: ReadonlyArray<Subagent>,
): ReadonlyArray<Subagent> {
  const known = new Set(loaded.map((subagent) => subagent.id));
  const missing = finished.filter((subagent) => !known.has(subagent.id));
  return missing.length === 0
    ? loaded
    : copySorted([...missing, ...loaded], (left, right) => orderKey(left) - orderKey(right));
}

/** Working now. One paused until its plan's limit resets keeps its status, but does nothing. */
export function isWorkingSubagent(subagent: Pick<Subagent, "status" | "usageLimitPause">): boolean {
  return subagent.usageLimitPause === undefined && isActiveSubagentStatus(subagent.status);
}

/** A settled child missing from a settled family read was archived or deleted. */
function isGoneChildSubagent(subagent: Subagent, shellIds: ReadonlySet<ThreadId>): boolean {
  return (
    subagent.childThreadId !== null &&
    !shellIds.has(subagent.childThreadId) &&
    !isActiveSubagentStatus(subagent.status)
  );
}

/** null when the thread has never spawned a subagent. */
export function deriveThreadTurnSubagents(
  projection: Pick<Projection, "runs" | "subagents">,
  family?: {
    readonly shells: ReadonlyArray<Pick<OrchestrationV2ThreadShell, "id">>;
    /** True once a settled family read backs `shells`, so a missing child shell means it is gone. */
    readonly childShellsComplete?: boolean | undefined;
  },
): ThreadTurnSubagents | null {
  const shellIds =
    family?.childShellsComplete === true ? new Set(family.shells.map((shell) => shell.id)) : null;
  const eligible =
    shellIds === null
      ? projection.subagents
      : projection.subagents.filter((subagent) => !isGoneChildSubagent(subagent, shellIds));
  if (eligible.length === 0) return null;
  const activeRun = resolveActiveThreadRun(projection);
  // With no live run the newest roster is still worth showing: a turn that
  // just finished leaves results the user has not read yet.
  const latestUpdated = eligible.reduce((latest, subagent) =>
    DateTime.toEpochMillis(subagent.updatedAt) > DateTime.toEpochMillis(latest.updatedAt)
      ? subagent
      : latest,
  );
  const runId = activeRun?.id ?? latestUpdated.runId;
  const turnStartedMs =
    activeRun === null ? null : DateTime.toEpochMillis(orchestrationV2RunWorkStartedAt(activeRun));
  const finishedDuringTurn = (subagent: Subagent) =>
    turnStartedMs !== null &&
    isTerminalSubagentStatus(subagent.status) &&
    DateTime.toEpochMillis(subagent.completedAt ?? subagent.updatedAt) >= turnStartedMs;
  const subagents = copySorted(
    eligible.filter(
      (subagent) =>
        subagent.runId === runId ||
        isActiveSubagentStatus(subagent.status) ||
        finishedDuringTurn(subagent),
    ),
    (left, right) =>
      statusRank(left) - statusRank(right) ||
      orderKey(left) - orderKey(right) ||
      left.id.localeCompare(right.id),
  );
  if (subagents.length === 0) return null;

  let liveCount = 0;
  let settledCount = 0;
  for (const subagent of subagents) {
    if (isWorkingSubagent(subagent)) liveCount += 1;
    else if (isTerminalSubagentStatus(subagent.status)) settledCount += 1;
  }
  return { runId, turnActive: activeRun !== null, subagents, liveCount, settledCount };
}

/**
 * What the pill's agents segment says, or null while it should stay hidden.
 * The segment is for work in flight: once the turn settles it goes away
 * rather than leaving a stale count above the composer. Paused agents are
 * still to come, so they keep it.
 */
export function resolveSubagentPillSegment(
  turn: ThreadTurnSubagents | null,
): SubagentPillSegment | null {
  if (turn === null) return null;
  const total = turn.subagents.length;
  const paused = turn.subagents.filter((subagent) => subagent.usageLimitPause !== undefined).length;
  if (!turn.turnActive && turn.liveCount === 0 && paused === 0) return null;
  if (turn.liveCount > 0) {
    return {
      label: `${turn.liveCount}/${total}`,
      accessibilityLabel: `${turn.liveCount} of ${total} agents working`,
    };
  }
  if (paused > 0) {
    return {
      label: `${paused} paused`,
      accessibilityLabel: `${paused} of ${total} agents paused until their plan resets`,
    };
  }
  return {
    label: `${total} done`,
    accessibilityLabel: `${total} ${total === 1 ? "agent" : "agents"} done`,
  };
}
