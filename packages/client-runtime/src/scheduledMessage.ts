// @effect-diagnostics globalDate:off -- Local picker inputs use the device calendar and an injectable clock.
import type {
  ScheduledTask,
  ScheduledTaskSetEnabledInput,
  ServerConfig,
  TurnItemId,
} from "@t3tools/contracts";
import type { ConnectionIssue } from "./connection/observation.ts";
import { HELD_BOT_ROUTINE } from "./scheduledTaskHistory.ts";

/**
 * A one-time task with nothing left to do: it already ran, or its time has passed
 * while paused. A failed or running one stays live, since it may need attention.
 */
export function isFinishedOnceTask(
  task: Pick<ScheduledTask, "schedule" | "nextRunAt" | "lastRunStatus">,
  nowMs: number,
): boolean {
  if (task.schedule.type !== "once" || task.nextRunAt !== null) return false;
  if (task.lastRunStatus === "succeeded") return true;
  if (task.lastRunStatus === "running" || task.lastRunStatus === "failed") return false;
  return Date.parse(task.schedule.runAt) <= nowMs;
}

/** What running a task by hand is called right now. A webhook only runs when it is called. */
export function scheduledTaskRunAction(
  task: Pick<ScheduledTask, "schedule" | "nextRunAt" | "lastRunStatus" | "lastRunHeldByBot">,
): { readonly label: string; readonly done: boolean } | null {
  if (task.schedule.type === "webhook") return null;
  if (task.schedule.type !== "once") return { label: "Run now", done: false };
  if (task.lastRunStatus === "succeeded" && task.nextRunAt === null)
    return { label: task.lastRunHeldByBot ? HELD_BOT_ROUTINE : "Already sent", done: true };
  return { label: task.lastRunStatus === "failed" ? "Send again" : "Send now", done: false };
}

/** What is still scheduled in its own order, and one-time tasks that are over, newest first. */
export function splitScheduledTasks(
  tasks: ReadonlyArray<ScheduledTask>,
  nowMs: number,
  needsLook: (task: ScheduledTask) => boolean = () => false,
) {
  const scheduled: ScheduledTask[] = [];
  const finished: ScheduledTask[] = [];
  for (const task of tasks)
    (isFinishedOnceTask(task, nowMs) && !needsLook(task) ? finished : scheduled).push(task);
  const ranAt = (task: ScheduledTask) =>
    task.schedule.type === "once"
      ? Date.parse(
          task.lastRunStatus === "succeeded" && task.lastRunAt
            ? task.lastRunAt
            : task.schedule.runAt,
        )
      : 0;
  return { scheduled, finished: finished.sort((a, b) => ranAt(b) - ranAt(a)) };
}

/** Local picker value; the server stores the selected instant in UTC. */
export function scheduledMessageLocalDateTime(instant: string | number): string {
  const date = new Date(instant);
  if (!Number.isFinite(date.getTime())) return "";
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}T${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** Presets and native pickers know the instant. Keep its offset when the local hour repeats.
 * Only a typed local time needs parsing and a check for skipped daylight-saving times. */
export function scheduledMessageInstant(value: string | number, now = Date.now()): string | null {
  if (typeof value === "number") {
    const minute = new Date(Math.floor(value / 60_000) * 60_000);
    return minute.getTime() > now ? minute.toISOString() : null;
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return null;
  let at = new Date(value).getTime();
  if (!Number.isFinite(at) || scheduledMessageLocalDateTime(at) !== value) return null;
  if (at <= now) {
    // On the night clocks go back, the second of two equal local times can still be ahead.
    const offset = (instant: number) => new Date(instant).getTimezoneOffset();
    at += (offset(at + 3 * 3_600_000) - offset(at)) * 60_000;
    if (at <= now || scheduledMessageLocalDateTime(at) !== value) return null;
  }
  return new Date(at).toISOString();
}

/** A blocked sign-in needs action in Connections before scheduling can resume. */
export function scheduleSignInHint(issue: ConnectionIssue | null): string | null {
  if (issue?.kind === "expired") return "Sign in again with a new pairing link in Connections.";
  if (issue?.kind === "cloud-sign-in") return "Sign in to T3 Connect again in Connections.";
  return null;
}

/** Older environments must opt in before a client offers a one-shot write. */
export function scheduledMessageUnavailableReason(
  config: Pick<ServerConfig, "scheduledMessages"> | null | undefined,
): string | null {
  return config?.scheduledMessages === true
    ? null
    : "Update SSHCode on this computer to schedule messages.";
}

export interface SchedulePauseAction {
  readonly label: string;
  readonly input: ScheduledTaskSetEnabledInput;
}

/**
 * The question, in the chat a schedule runs in, whether to pause it: the line and what it offers.
 * The notice only points at the question. The answers come from the live schedule, so every
 * window and an answer in Settings agree. Once the question was taken back, or the schedule
 * edited or deleted, only the line stays.
 */
export function schedulePauseLine(
  notice: { readonly id: TurnItemId; readonly message: string },
  tasks: ReadonlyArray<ScheduledTask> | undefined,
): { readonly label: string; readonly actions: ReadonlyArray<SchedulePauseAction> } {
  const task = tasks?.find((entry) => entry.pauseQuestion?.id === notice.id);
  if (task === undefined) return { label: notice.message, actions: [] };
  if (!task.enabled)
    return {
      label: "Schedule paused",
      actions: [{ label: "Resume", input: { id: task.id, enabled: true } }],
    };
  if (task.pauseQuestion?.keepsRunning) return { label: "Keeps running", actions: [] };
  return {
    label: notice.message,
    actions: [
      {
        label: "Pause schedule",
        input: { id: task.id, enabled: false, pauseQuestionId: notice.id },
      },
      { label: "Keep running", input: { id: task.id, enabled: true, pauseQuestionId: notice.id } },
    ],
  };
}

/** The schedule's open question in its row in Settings, answered there with "Pause". */
export const openPauseQuestion = (task: Pick<ScheduledTask, "enabled" | "pauseQuestion">) =>
  task.enabled && !task.pauseQuestion?.keepsRunning ? task.pauseQuestion : undefined;
