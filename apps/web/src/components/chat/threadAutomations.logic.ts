import { isFinishedOnceTask } from "@t3tools/client-runtime/scheduled-message";
import type { ScheduledTask } from "@t3tools/contracts";

import { nextRunLabel } from "../settings/scheduledTasksSettings.logic";

const runsAt = (task: ScheduledTask) =>
  task.enabled && task.nextRunAt ? Date.parse(task.nextRunAt) : Number.POSITIVE_INFINITY;

/**
 * Splits a chat's automations into the rows worth a glance and the rest.
 * Shown: failed runs (the owner must act), running tasks, and the one next event.
 * Folded: later and paused tasks, then finished one-time tasks, newest first.
 */
export function groupThreadAutomations(
  tasks: ReadonlyArray<ScheduledTask>,
  nowMs: number,
): {
  readonly shown: ReadonlyArray<ScheduledTask>;
  readonly folded: ReadonlyArray<ScheduledTask>;
  /** Names what the fold holds; finished tasks alone are history, not "other" work. */
  readonly foldLabel: string;
} {
  const finished = tasks
    .filter((task) => isFinishedOnceTask(task, nowMs))
    .toSorted(
      (a, b) => Date.parse(b.lastRunAt ?? b.updatedAt) - Date.parse(a.lastRunAt ?? a.updatedAt),
    );
  const pending = tasks.filter((task) => !isFinishedOnceTask(task, nowMs));
  const failed = pending.filter((task) => task.lastRunStatus === "failed");
  const running = pending.filter((task) => task.lastRunStatus === "running");
  // Paused tasks sort last: their next run is not coming until someone resumes them.
  const waiting = pending
    .filter((task) => task.lastRunStatus !== "failed" && task.lastRunStatus !== "running")
    .toSorted((a, b) => runsAt(a) - runsAt(b) || Number(b.enabled) - Number(a.enabled));
  const next = waiting.filter((task) => Number.isFinite(runsAt(task))).slice(0, 1);
  const later = waiting.filter((task) => !next.includes(task));
  const foldLabel = later.length === 0 ? "Finished" : "Other scheduled tasks";
  // A fold that hides a single row saves no space.
  return later.length === 1 && finished.length === 0
    ? { shown: [...failed, ...running, ...next, ...later], folded: [], foldLabel }
    : { shown: [...failed, ...running, ...next], folded: [...later, ...finished], foldLabel };
}

/** The one short word or time a row ends with. Amber is kept for what the owner must act on. */
export function threadAutomationStatus(
  task: ScheduledTask,
  nowMs: number,
): { readonly label: string; readonly tone: "attention" | "working" | "quiet" } {
  if (task.lastRunStatus === "failed") return { label: "Failed", tone: "attention" };
  if (task.lastRunStatus === "running") return { label: "Sending", tone: "working" };
  if (isFinishedOnceTask(task, nowMs)) {
    if (task.lastRunHeldByBot) return { label: "Held", tone: "quiet" };
    return { label: task.lastRunStatus === "succeeded" ? "Done" : "Not sent", tone: "quiet" };
  }
  if (!task.enabled) return { label: "Paused", tone: "quiet" };
  if (task.nextRunAt)
    return { label: nextRunLabel(task.nextRunAt, nowMs, "compact"), tone: "quiet" };
  return { label: task.schedule.type === "webhook" ? "Webhook" : "", tone: "quiet" };
}
