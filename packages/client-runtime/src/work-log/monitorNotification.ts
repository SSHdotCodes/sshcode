import type { OrchestrationV2Run, OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { notificationMessageId } from "./restartNotice.ts";

type NotificationItem = Extract<OrchestrationV2TurnItem, { type: "notification" }>;

type WakeRun = Pick<OrchestrationV2Run, "id"> &
  Partial<Pick<OrchestrationV2Run, "userMessageId" | "startedAt">>;

/** A notification can also join a busy turn. Only its initiating message
 * proves a wake, and a queued message can wait before the agent starts. */
export function notificationWakeStamp(
  item: NotificationItem,
  runs: readonly WakeRun[] | undefined,
  reportedAt: string,
): { label: string; at: string } | null {
  const kind = item.source.kind;
  if (kind === "system") return null;
  const messageId = notificationMessageId(item.id);
  const run = messageId && item.runId ? runs?.findLast((row) => row.id === item.runId) : undefined;
  // A moved chat's runs stayed on the other computer, so its wakes carry the time themselves.
  const wokeAt = item.wokeAt ?? (run?.userMessageId === messageId ? run?.startedAt : undefined);
  if (wokeAt == null) {
    return kind === "monitor" ? { label: "Monitor update", at: reportedAt } : null;
  }
  const label =
    kind === "monitor"
      ? "Woken by monitor"
      : item.source.kind === "delegated_task" && item.source.taskIds.length > 1
        ? `Woken by ${item.source.taskIds.length} subagents`
        : kind === "subagent" || kind === "delegated_task"
          ? "Woken by subagent"
          : kind === "command"
            ? "Woken by command"
            : "Woken by background task";
  return { label, at: DateTime.formatIso(wokeAt) };
}

/** A wake in a moved chat, whose rows have no run to show that a new turn began there. */
export const isMovedWake = (
  item: { readonly type: string; readonly wokeAt?: unknown } | undefined,
) => item?.type === "notification" && item.wokeAt !== undefined;

// The server words a monitor's summary as "<what it watches>: <what happened>".
// The description may hold colons of its own, so what happened is matched by name.
const MONITOR_SUMMARY =
  /^([\s\S]*): (output|wakeOn disabled|no output for [^:]+|stopped(?:: output rate limit exceeded| because this chat no longer has full access)?|timed out|exited with code -?\d+|exited on signal [^\s:]+|Linux closed a program [^:]+(?:ended: [^:]+)?|process failed|process disappeared without an exit receipt|ended: the server restarted[^:]*)$/;

export interface MonitorNotificationParts {
  readonly description: string;
  readonly event: string;
}

export function monitorNotificationParts(item: NotificationItem): MonitorNotificationParts | null {
  if (item.source.kind !== "monitor") return null;
  const match = MONITOR_SUMMARY.exec(item.summary);
  const description = match?.[1]?.trim() ?? "";
  const event = match?.[2];
  return event === undefined || description.length === 0 ? null : { description, event };
}

function monitorEventLead(event: string, updates: number): string | null {
  if (event === "output") return updates > 1 ? `${updates} updates` : null;
  if (event === "exited with code 0") return "Finished";
  if (event === "wakeOn disabled") return "Output matching off";
  return event.charAt(0).toUpperCase() + event.slice(1);
}

/** Keep the same event or update count while the description is hidden. */
export function privateMonitorSummary(item: NotificationItem) {
  const parts = monitorNotificationParts(item);
  const event = parts
    ? monitorEventLead(parts.event, 1)
    : /^(\d+ updates) · /.exec(item.summary)?.[1];
  return event ?? "Monitor update";
}

/** The server stores "delegated task" in what it reports; every client calls that a subagent. */
function subagentSummary(summary: string): string {
  return summary
    .replace(/^((?:\d+ of )?\d+) delegated tasks\b/, "$1 subagents")
    .replace(/^Delegated task\b/, "Subagent");
}

/** The computer puts task titles after the count, or in quotes for a single task. */
export function privateSubagentSummary(item: NotificationItem) {
  if (item.source.kind !== "delegated_task") return null;
  return subagentSummary(item.summary)
    .replace(/^((?:\d+ of )?\d+ subagents (?:finished|stopped|failed)):[\s\S]*$/, "$1")
    .replace(/^Subagent "[\s\S]*" /, "Subagent ");
}

/**
 * Every row from one monitor opens with the same long description, and a
 * one-line row cuts off its end. What happened therefore leads the label.
 * `updates` is how many output reports the row stands for.
 */
export function monitorNotificationLabel(item: NotificationItem, updates = 1): string {
  const parts = monitorNotificationParts(item);
  if (parts === null)
    return item.source.kind === "delegated_task" ? subagentSummary(item.summary) : item.summary;
  const lead = monitorEventLead(parts.event, updates);
  return lead === null ? parts.description : `${lead} · ${parts.description}`;
}

/** True when `next` is one more output report from the monitor that sent `first`. */
export function monitorUpdateContinues(first: NotificationItem, next: NotificationItem): boolean {
  return (
    first.outcome === "updated" &&
    next.outcome === "updated" &&
    first.runId === next.runId &&
    // In a moved chat no row has a run; one that woke the agent began its own.
    next.wokeAt === undefined &&
    first.summary === next.summary &&
    monitorNotificationParts(first)?.event === "output"
  );
}

/** One row for a run of output reports: the first one's identity, all their output. */
export function mergeMonitorUpdates(items: ReadonlyArray<NotificationItem>): NotificationItem {
  const first = items[0]!;
  if (items.length === 1) return first;
  const last = items[items.length - 1]!;
  const detail = items
    .map((item) => item.detail?.trim() ?? "")
    .filter((text) => text.length > 0)
    .join("\n");
  return {
    ...last,
    id: first.id,
    ordinal: first.ordinal,
    startedAt: first.startedAt,
    ...(first.wokeAt === undefined ? {} : { wokeAt: first.wokeAt }),
    summary: monitorNotificationLabel(first, items.length),
    detail,
  };
}
