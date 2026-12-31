import { subagentGroupState, type SubagentGroupState } from "./subagentDisplay.ts";
import type {
  EnvironmentId,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { shownRunStatus } from "@t3tools/shared/orchestrationV2ThreadError";

type Agent = OrchestrationV2Subagent;
type Candidate = Pick<Agent, "childThreadId" | "remote" | "status"> &
  Partial<Pick<Agent, "title" | "role" | "usageLimitPause">> & {
    readonly state?: SubagentGroupState;
  };
type Result = ScopedThreadRef & { readonly title: string };
export interface ResultList {
  readonly rows: readonly Result[];
  readonly index: number;
  /** Present even for an unfiltered sheet. Absent for a group in the transcript. */
  readonly query?: string;
}
export type ResultVisit = ResultList & { readonly from: string; readonly direction?: -1 | 1 };
export type OpenSubagent = (
  agent: Pick<Agent, "childThreadId" | "remote" | "title" | "role">,
  results?: ResultList,
) => void;

/** Take the order at the tap, without keeping prompts or reports on the navigation stack. */
export function resultsAt(
  environmentId: EnvironmentId,
  selected: Pick<Agent, "childThreadId" | "remote">,
  agents: readonly Candidate[],
  asking: ReadonlySet<string>,
  sheet?: { query: string; earlier: readonly OrchestrationV2ThreadShell[] },
): ResultList | undefined {
  const rows: Result[] = [];
  const seen = new Set<string>();
  const add = (environmentId: EnvironmentId, threadId: ThreadId, title: string) => {
    const key = JSON.stringify([environmentId, threadId]);
    if (seen.has(key)) return;
    seen.add(key);
    rows.push({ environmentId, threadId, title });
  };
  for (const agent of agents) {
    const id = agent.childThreadId;
    if (!id) continue;
    const state =
      agent.state ?? subagentGroupState(agent.status, asking.has(id), agent.usageLimitPause);
    if (state === "working" || state === "paused" || state === "needs-you") continue;
    add(agent.remote?.environmentId ?? environmentId, id, agent.title || agent.role || "Subagent");
  }
  for (const thread of sheet?.earlier ?? []) {
    const status = earlierSubagentStatus(thread);
    if (thread.deletedAt || status === "Working" || status === "Needs you" || asking.has(thread.id))
      continue;
    add(environmentId, thread.id, thread.title);
  }
  const index = rows.findIndex(
    (row) =>
      row.threadId === selected.childThreadId &&
      row.environmentId === (selected.remote?.environmentId ?? environmentId),
  );
  if (rows.length < 2 || index < 0) return;
  return { rows, index, ...(sheet ? { query: sheet.query } : {}) };
}

/** Web history keeps only the two ids, so a hidden chat name never reaches the URL or history. */
export function resultRefsAt(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  agents: readonly Candidate[],
) {
  const selected = agents.find((agent) => agent.childThreadId === threadId);
  return (
    selected &&
    resultsAt(environmentId, selected, agents, new Set())?.rows.map(
      ({ environmentId, threadId }) => ({ environmentId, threadId }),
    )
  );
}

/** Both the arrows and the sidebar stay within the original list. */
export function resultAt(visit: ResultVisit, index: number) {
  const row = visit.rows[index];
  if (!row || index === visit.index) return;
  const results: ResultVisit = { ...visit, index, direction: index < visit.index ? -1 : 1 };
  return { ...row, results };
}

type ResultAction = 1 | -1 | "archive" | "settle";

/** Only consult the chats we pass. Away computers keep their place. Desktop arrows wrap. */
export function nextResult(
  rows: readonly ScopedThreadRef[],
  index: number,
  action: ResultAction | "delete",
  options?: {
    wrap: boolean;
    deleted: (ref: ScopedThreadRef) => boolean;
    removed?: ScopedThreadRef | undefined;
  },
) {
  const delta = action === -1 ? -1 : 1;
  const wrap = typeof action === "number" && options?.wrap;
  const skipped = new Set<ScopedThreadRef>();
  const removed = action === "delete" ? rows[index] : options?.removed;
  if (removed) skipped.add(removed);
  for (let distance = 1; distance < rows.length; distance++) {
    const cursor = index + delta * distance;
    const at = wrap ? (cursor + rows.length) % rows.length : cursor;
    const row = rows[at];
    if (!row) break;
    if (skipped.has(row)) continue;
    if (!options?.deleted(row)) {
      if (!skipped.size) return { row, rows, index: at };
      const remaining = rows.filter((item) => !skipped.has(item));
      return { row, rows: remaining, index: remaining.indexOf(row) };
    }
    skipped.add(row);
  }
  // A complete lap found only deletions. Keep the current page and correct the count.
  const current = rows[index];
  if (wrap && rows.length > 1 && current && !skipped.has(current))
    return { row: current, rows: [current], index: 0 };
  return;
}

/** At an end a chevron does nothing. Putting away the last result closes the reader. */
export function stepResult(visit: ResultVisit, action: ResultAction) {
  const next = nextResult(visit.rows, visit.index, action);
  return next ? resultAt(visit, next.index) : typeof action === "number" ? undefined : null;
}

/** Only a confirmed deletion removes a row. Offline or not yet loaded still counts. */
export function withoutResult(visit: ResultVisit, index: number): ResultVisit {
  const rows = visit.rows.filter((_, i) => i !== index);
  return { ...visit, rows, index: visit.index - Number(index < visit.index) };
}

export function afterDeletedResult(visit: ResultVisit) {
  const { direction = 1, index } = visit;
  const remaining = withoutResult(visit, index);
  const next = Math.min(
    remaining.rows.length - 1,
    Math.max(0, direction === 1 ? index : index - 1),
  );
  const row = remaining.rows[next];
  return row ? { ...row, results: { ...remaining, index: next } } : null;
}

/** A subagent that is simply done says nothing. */
export function earlierSubagentStatus(
  thread: Pick<
    OrchestrationV2ThreadShell,
    "status" | "activityRunStatus" | "pendingRuntimeRequest" | "providerRetryAt"
  >,
): "" | "Needs you" | "Working" | "Failed" | "Stopped" {
  if (thread.pendingRuntimeRequest !== null) return "Needs you";
  switch (shownRunStatus(thread)) {
    // The reply is done and its files are being saved: every turn ends through this state.
    case "waiting":
    case "queued":
    case "preparing":
    case "starting":
    case "running":
      return "Working";
    case "failed":
      return "Failed";
    case "cancelled":
    case "interrupted":
    case "rolled_back":
      return "Stopped";
    default:
      return "";
  }
}
