/**
 * What a chat has out (monitors, background tasks, subagents, a next run) for
 * its row's status line, the per-chat subagents switch, and the day index
 * the server keeps. The Long-running sidebar section was removed (11-19);
 * the server still stores old overrides, but nothing reads them for placement.
 */

import type { OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export const SUBAGENT_ORCHESTRATION_TOOLS = [
  "delegate_task",
  "council",
  "task_status",
  "task_cancel",
  "merge_task",
  "workflow",
] as const;

export type LongRunningOverride = "include" | "exclude";

// Made on first use, so days follow this machine's time zone at that moment.
let localDayFormat: Intl.DateTimeFormat | undefined;

// Every current time zone changes day on a UTC quarter hour, so one answer per quarter hour
// matches the formatter while skipping Intl formatting on shell reads.
const QUARTER_HOUR_MS = 15 * 60_000;
const LOCAL_DAY_BY_QUARTER_HOUR = new Map<number, string>();
const LOCAL_DAY_CACHE_MAX = 4_096;

/** Calendar day in this machine's local time zone, `YYYY-MM-DD`. */
export function localCalendarDay(instantMs: number): string {
  localDayFormat ??= new Intl.DateTimeFormat("en-CA", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  if (!Number.isFinite(instantMs)) return localDayFormat.format(instantMs);
  const quarterHour = Math.floor(instantMs / QUARTER_HOUR_MS);
  const cached = LOCAL_DAY_BY_QUARTER_HOUR.get(quarterHour);
  if (cached !== undefined) return cached;
  const day = localDayFormat.format(instantMs);
  if (LOCAL_DAY_BY_QUARTER_HOUR.size >= LOCAL_DAY_CACHE_MAX) LOCAL_DAY_BY_QUARTER_HOUR.clear();
  LOCAL_DAY_BY_QUARTER_HOUR.set(quarterHour, day);
  return day;
}

export function isSubagentOrchestrationTool(name: string): boolean {
  return (SUBAGENT_ORCHESTRATION_TOOLS as readonly string[]).includes(name);
}

export interface LongRunningFacts {
  readonly working: boolean;
  readonly workingStartedAtMs: number | null;
  readonly monitorCount: number;
  readonly backgroundTaskCount: number;
  readonly runningSubagentCount: number;
  readonly nextScheduledRunAtMs: number | null;
  readonly nowMs: number;
}

export function formatElapsedLabel(elapsedMs: number): string {
  const seconds = Number.isFinite(elapsedMs) ? Math.max(0, Math.floor(elapsedMs / 1000)) : 0;
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** The sidebar dims a silent turn before Overview offers to intervene. */
export const QUIET_TURN_AFTER_MS = 15 * 60_000;
export const NO_PROGRESS_AFTER_MS = 30 * 60_000;

export function hasBackgroundWork(shell: OrchestrationV2ThreadShell): boolean {
  const work = shell.longRunningWork;
  return (
    (shell.pendingBackgroundTasks?.length ?? 0) > 0 ||
    (work !== undefined &&
      work.monitorCount + work.backgroundTaskCount + work.runningSubagentCount > 0)
  );
}

/**
 * The step label of Codex's interruptible `clock.sleep` tool: "Wait 2100s" while it runs,
 * "Waited 2100s" after. Lists read it back with `turnWait`, so the two stay one format.
 */
export function codexSleepLabel(durationMs: number, completed: boolean): string {
  const ms = Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0;
  const duration = ms < 1000 ? `${ms}ms` : `${ms / 1000}s`;
  return `${completed ? "Waited" : "Wait"} ${duration}`;
}

const RUNNING_CODEX_SLEEP = /^Wait (\d+(?:\.\d+)?)(ms|s)$/;

/** A running Codex sleep step's duration, or null for every other step. */
function runningCodexSleepMs(step: OrchestrationV2ThreadShell["currentStep"]): number | null {
  if (!step?.running || step.itemType !== "dynamic_tool" || step.detail === null) return null;
  const match = RUNNING_CODEX_SLEEP.exec(step.detail);
  if (match === null) return null;
  const amount = Number(match[1]);
  return match[2] === "ms" ? amount : amount * 1000;
}

/** A turn waiting on a step or a connection. */
export interface TurnWait {
  readonly connection?: true;
  /** The chat's running subagents: what the turn waits on. 0 when that isn't known. */
  readonly subagents: number;
  /** When a timed wait runs out, epoch ms. A sleep can end sooner, never later. */
  readonly endsAtMs: number | null;
  /** When the wait began, epoch ms, when known. */
  readonly sinceMs: number | null;
}

/**
 * A chat waiting for a connection or a turn that is only waiting on a step. Null while
 * it needs the user, and as soon as it does anything else.
 *
 * Servers that send `turnWait` decide it over everything the turn has in progress (sleeps, waits
 * for agents or chats, foreground subagents; any other work next to them keeps it working).
 * Older servers: its latest step is Codex's sleep, or every step it has in progress waits on
 * other chats (`blockedOnThreadWait`).
 */
export function turnWait(
  shell: Pick<
    OrchestrationV2ThreadShell,
    | "activityRunStatus"
    | "currentStep"
    | "blockedOnThreadWait"
    | "longRunningWork"
    | "pendingRuntimeRequest"
    | "turnWait"
  >,
): TurnWait | null {
  if (shell.pendingRuntimeRequest !== null) return null;
  const connection = shell.turnWait?.connection === true;
  if (connection ? shell.activityRunStatus != null : shell.activityRunStatus !== "running")
    return null;
  if (shell.turnWait !== undefined) {
    if (shell.turnWait === null) return null;
    const at = (value: string | undefined) => {
      const ms = value === undefined ? Number.NaN : Date.parse(value);
      return Number.isFinite(ms) ? ms : null;
    };
    return {
      ...(connection ? { connection: true as const } : {}),
      subagents: shell.turnWait.subagents ?? 0,
      endsAtMs: at(shell.turnWait.until),
      sinceMs: at(shell.turnWait.since),
    };
  }
  const step = shell.currentStep;
  const sleepMs = runningCodexSleepMs(step);
  if (sleepMs === null && shell.blockedOnThreadWait !== true) return null;
  const sinceMs =
    step?.running && step.startedAt != null ? DateTime.toEpochMillis(step.startedAt) : null;
  return {
    subagents: shell.longRunningWork?.runningSubagentCount ?? 0,
    endsAtMs: sleepMs !== null && sinceMs !== null ? sinceMs + sleepMs : null,
    sinceMs,
  };
}

/** "Waiting on 2 subagents", "Waiting on 1 subagent", or "Waiting" when the count is unknown. */
export function turnWaitLabel(wait: TurnWait): string {
  if (wait.connection) return "Waiting for connection";
  return wait.subagents > 0
    ? `Waiting on ${wait.subagents} ${wait.subagents === 1 ? "subagent" : "subagents"}`
    : "Waiting";
}

/**
 * The wait's clock: "23m left" on a timed wait, otherwise how long it has waited ("12m").
 * Null when neither is known, or once a timed wait's time is up.
 */
export function turnWaitClock(wait: TurnWait, nowMs: number): string | null {
  if (wait.endsAtMs !== null) {
    const left = wait.endsAtMs - nowMs;
    return left >= 1000 ? `${formatElapsedLabel(left)} left` : null;
  }
  return wait.sinceMs === null ? null : formatElapsedLabel(nowMs - wait.sinceMs);
}

/** A running step or a live background task can be silent indefinitely. Only count
 * time without a sign of life when there is no such work in the shell. */
export function quietTurnSince(
  shell: OrchestrationV2ThreadShell,
  updatedAtMs: number = DateTime.toEpochMillis(shell.updatedAt),
): number | null {
  if (shell.currentStep?.running || hasBackgroundWork(shell)) return null;
  const at = (value: DateTime.Utc | null | undefined) =>
    value == null ? -Infinity : DateTime.toEpochMillis(value);
  const latest = Math.max(
    Number.isFinite(updatedAtMs) ? updatedAtMs : -Infinity,
    at(shell.activityRunStartedAt ?? shell.latestRunStartedAt ?? shell.latestRunRequestedAt),
    at(shell.latestVisibleMessage?.updatedAt),
    at(shell.currentStep?.startedAt),
    shell.liveProgress?.reportedAt ?? -Infinity,
  );
  return Number.isFinite(latest) ? latest : null;
}

/** How long until a turn last active at `lastActivityMs` reads as quiet; 0 once it does. */
export function msUntilQuietTurn(lastActivityMs: number, now: number): number {
  return Math.max(0, lastActivityMs + QUIET_TURN_AFTER_MS - now);
}

/**
 * "Quiet 22m" for a working turn that has shown nothing for that long, null while it is still
 * lively or its last activity is unknown. Grey, not a warning: quiet is a fact, stuck a guess.
 */
export function quietTurnLabel(lastActivityMs: number | null, nowMs: number): string | null {
  if (lastActivityMs === null || !Number.isFinite(lastActivityMs)) return null;
  if (msUntilQuietTurn(lastActivityMs, nowMs) > 0) return null;
  return `Quiet ${formatElapsedLabel(nowMs - lastActivityMs)}`;
}

export interface LongRunningStatusInput extends LongRunningFacts {
  readonly needsYou: boolean;
  readonly locale?: string;
  readonly timeZone?: string;
}

function nextRunLabel(input: LongRunningStatusInput): string | null {
  const next = input.nextScheduledRunAtMs;
  if (next === null || !Number.isFinite(next)) return null;
  const day = new Intl.DateTimeFormat(input.locale, {
    year: "numeric",
    month: "numeric",
    day: "numeric",
    timeZone: input.timeZone,
  });
  const today = day.format(next) === day.format(input.nowMs);
  const time = new Intl.DateTimeFormat(input.locale, {
    hour: "numeric",
    minute: "2-digit",
    timeZone: input.timeZone,
  }).format(next);
  // A weekday names one of the next six days; later than that only a date does.
  const date = today
    ? ""
    : new Intl.DateTimeFormat(input.locale, {
        ...(next - input.nowMs < 6 * 24 * 60 * 60_000
          ? { weekday: "short" }
          : { month: "short", day: "numeric" }),
        timeZone: input.timeZone,
      }).format(next) + " ";
  return `Next run ${date}${time}`;
}

/** First matching fact replaces the ordinary time label. */
export function longRunningStatusLine(input: LongRunningStatusInput): string | null {
  if (input.needsYou) return "Needs you";
  if (input.working) {
    if (input.workingStartedAtMs === null || !Number.isFinite(input.workingStartedAtMs)) {
      return "Working";
    }
    return `Working ${formatElapsedLabel(input.nowMs - input.workingStartedAtMs)}`;
  }
  if (input.runningSubagentCount > 0) {
    return `${input.runningSubagentCount} ${input.runningSubagentCount === 1 ? "subagent" : "subagents"} running`;
  }
  if (input.monitorCount > 0) {
    return `Waiting on ${input.monitorCount} ${input.monitorCount === 1 ? "monitor" : "monitors"}`;
  }
  if (input.backgroundTaskCount > 0) {
    return `Waiting on ${input.backgroundTaskCount} background ${input.backgroundTaskCount === 1 ? "task" : "tasks"}`;
  }
  return nextRunLabel(input);
}

/**
 * What a pinned or main-list chat has out while its own turn is idle:
 * subagents, monitors, background tasks or its next scheduled run. Without
 * this line a chat with monitors out looked finished. Working and "Needs you"
 * already show in any row's status.
 */
export function pinnedWaitingLine(input: LongRunningStatusInput): string | null {
  return input.needsYou || input.working ? null : longRunningStatusLine(input);
}

const WORKING_STATUSES = new Set(["running", "waiting", "preparing", "starting", "queued"]);

/** Normalize compact shell facts shared by phone and desktop lists. */
export function longRunningFactsForShell(input: {
  readonly hasPendingApprovals?: boolean;
  readonly hasPendingUserInput?: boolean;
  readonly pendingSubagentRequest?: "approval" | "user_input" | null;
  readonly runtimeStatus: string | null;
  readonly workingStartedAt: string | null;
  readonly pendingBackgroundTasks?: ReadonlyArray<{ readonly kind?: string }>;
  readonly longRunningWork?:
    | {
        readonly monitorCount: number;
        readonly backgroundTaskCount: number;
        readonly runningSubagentCount: number;
      }
    | undefined;
  readonly nextScheduledRunAt?: string | null | undefined;
  readonly nowMs: number;
}): LongRunningStatusInput {
  const instant = (value: string | null | undefined) => {
    const parsed = value == null ? NaN : Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  };
  const tasks = input.pendingBackgroundTasks ?? [];
  return {
    needsYou:
      input.hasPendingApprovals === true ||
      input.hasPendingUserInput === true ||
      input.pendingSubagentRequest === "approval" ||
      input.pendingSubagentRequest === "user_input",
    working: input.runtimeStatus !== null && WORKING_STATUSES.has(input.runtimeStatus),
    workingStartedAtMs: instant(input.workingStartedAt),
    monitorCount:
      input.longRunningWork?.monitorCount ?? tasks.filter((task) => task.kind === "monitor").length,
    backgroundTaskCount:
      input.longRunningWork?.backgroundTaskCount ??
      tasks.filter((task) => task.kind !== "monitor" && task.kind !== "subagent").length,
    runningSubagentCount:
      input.longRunningWork?.runningSubagentCount ??
      tasks.filter((task) => task.kind === "subagent").length,
    nextScheduledRunAtMs: instant(input.nextScheduledRunAt),
    nowMs: input.nowMs,
  };
}

export function longRunningStatusForShell(
  input: Parameters<typeof longRunningFactsForShell>[0],
): string | null {
  return longRunningStatusLine(longRunningFactsForShell(input));
}

/**
 * What a still-running subagent is waiting on once its own turn has ended:
 * the work it left running. Null while it is working or has nothing out, so
 * its card keeps the ordinary status.
 */
export function subagentBackgroundWaitLabel(input: {
  readonly runtimeStatus: string | null;
  readonly longRunningWork?:
    | {
        readonly monitorCount: number;
        readonly backgroundTaskCount: number;
        readonly runningSubagentCount: number;
      }
    | undefined;
}): string | null {
  if (input.runtimeStatus !== null && WORKING_STATUSES.has(input.runtimeStatus)) return null;
  const work = input.longRunningWork;
  if (!work) return null;
  const count = (n: number, one: string, many: string) => `Waiting on ${n} ${n === 1 ? one : many}`;
  if (work.runningSubagentCount > 0)
    return count(work.runningSubagentCount, "subagent", "subagents");
  if (work.monitorCount > 0) return count(work.monitorCount, "monitor", "monitors");
  if (work.backgroundTaskCount > 0)
    return count(work.backgroundTaskCount, "background task", "background tasks");
  return null;
}

export function subagentsToggleNeedsConfirm(nextEnabled: boolean): boolean {
  return nextEnabled === false;
}

export function subagentsOffConfirmation(modelLabel: string): {
  readonly question: string;
  readonly detail: string;
  readonly secondary: string;
} {
  const model = modelLabel.trim().length > 0 ? modelLabel.trim() : "This model";
  return {
    question: "Turn off subagents for this chat?",
    detail: `${model} will do all the work itself: no subagents on other models, no council, no SSHCode delegation.`,
    secondary:
      "Separate chats still open with create_threads. Claude Code's Agent tool, its page reader, and Codex's own agents stay.",
  };
}

export const SUBAGENTS_OFF_USER_LINE = "Subagents are off for this chat; do the work yourself.";

export const SUBAGENTS_ON_USER_LINE = "Subagents are back on for this chat.";
