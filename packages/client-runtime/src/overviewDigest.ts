import {
  hasBackgroundWork,
  quietTurnSince,
  NO_PROGRESS_AFTER_MS,
} from "@t3tools/shared/chatControls";
import {
  isHelperThreadId,
  isLiveSubagentShell,
  type OrchestrationV2ThreadShell,
  type OverviewSummary,
  type ThreadId,
} from "@t3tools/contracts";
import { delegatedTaskHandle } from "@t3tools/shared/delegatedTaskHandle";
import { shownRunStatus } from "@t3tools/shared/orchestrationV2ThreadError";
import {
  backgroundWorkTaskHoldsCompletion,
  hasPausedSubagents,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { sessionBoxActivity } from "@t3tools/shared/sessionBoxes";
import * as DateTime from "effect/DateTime";

import { failureWords, type NeedsYouRow } from "./needsYou.ts";
import { displayThreadTitle } from "./privacy.ts";
import { sessionBoxStepText } from "./state/sessionBoxes.ts";
import { subagentPause } from "./state/subagentRuntime.ts";
import { activeSubagentProgress } from "./state/threadExecution.ts";
import { formatLocalClockTime, formatLocalComingTime } from "@t3tools/shared/liveProgress";
import { linksAsWords } from "@t3tools/shared/messagePreview";
import { formatThreadLink } from "@t3tools/shared/threadLinks";

export {
  overviewMinute,
  overviewReportAt,
  overviewJob,
  overviewWorkInput,
  overviewAttention,
} from "./overviewWork.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
export const OVERVIEW_INITIAL_LOOKBACK_MS = DAY / 2;
export const OVERVIEW_FINISHED_LIMIT = 6;

export { formatLocalClockTime as formatOverviewTime } from "@t3tools/shared/liveProgress";

/** A briefing asked for earlier still shows when Overview opens again, as long as its clock time is clear. */
export const isRecentOverviewSummary = (summary: OverviewSummary, now: number): boolean =>
  !summary.failed &&
  summary.generatedAt !== null &&
  now - summary.generatedAt < OVERVIEW_INITIAL_LOOKBACK_MS;

/** The summary as one plain line for small places: link titles stay, markup and breaks go. */
export function overviewSummaryPlainText(markdown: string): string {
  return linksAsWords(markdown)
    .replace(/^\s{0,3}(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s?)/gm, "")
    .replace(/(\*\*|__|`)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export type OverviewStuckKind = "finished-subagents" | "no-progress" | "failed";

export interface OverviewDigestRow {
  readonly shell: OrchestrationV2ThreadShell;
  readonly at: number;
  readonly detail: string | null;
}

export interface OverviewStuckRow extends OverviewDigestRow {
  readonly kind: OverviewStuckKind;
  readonly detail: string;
}

const DIGEST_ROWS = 20;
/** Rows each state gets before the more urgent ones fill the rest. */
const DIGEST_ROWS_PER_STATE = 4;

/** What Overview's model reads: the most urgent chats first, and how many it does not list. */
export function compactOverviewDigest(
  digest: {
    readonly finished: ReadonlyArray<OverviewDigestRow>;
    readonly working: ReadonlyArray<OverviewDigestRow>;
    readonly stuck: ReadonlyArray<OverviewDigestRow>;
  },
  attention: ReadonlyArray<{
    readonly shell: OrchestrationV2ThreadShell;
    readonly at: number;
    readonly detail: string | null;
  }>,
  now: number,
): string {
  const clip = (value: string, limit: number) => value.replace(/\s+/gu, " ").trim().slice(0, limit);
  const seen = new Set<ThreadId>();
  const encoder = new TextEncoder();
  const states = (
    [
      ["Needs you", attention],
      ["Stuck", digest.stuck],
      ["Finished", digest.finished],
      ["Working", digest.working],
    ] as const
  ).map(([state, rows]) => ({
    state,
    lines: rows.flatMap(({ shell, at, detail }) => {
      if (seen.has(shell.id)) return [];
      seen.add(shell.id);
      const title = clip(displayThreadTitle(shell.title), 80);
      const eta =
        state === "Working" &&
        shell.liveProgress?.etaAt !== undefined &&
        shell.liveProgress.etaAt > now
          ? ` · ETA ${formatLocalComingTime(shell.liveProgress.etaAt, now)}`
          : "";
      return [
        `- ${formatThreadLink(shell.id, title)} · ${state} · ${formatLocalClockTime(at)}${eta}${detail ? ` · ${clip(detail, 160)}` : ""}`,
      ];
    }),
  }));
  const listed = new Set<string>();
  let bytes = 0;
  const list = (line: string) => {
    const size = encoder.encode(line).length + 1;
    if (listed.has(line) || listed.size === DIGEST_ROWS || bytes + size > 7_000) return;
    listed.add(line);
    bytes += size;
  };
  // Many waiting or stopped chats must not make the running ones look as if there were none.
  for (const { lines } of states) lines.slice(0, DIGEST_ROWS_PER_STATE).forEach(list);
  for (const { lines } of states) lines.forEach(list);
  const left = states.flatMap(({ state, lines }) => {
    const count = lines.filter((line) => !listed.has(line)).length;
    return count === 0 ? [] : [`${count} ${state.toLowerCase()}`];
  });
  return [
    `Now ${formatLocalClockTime(now)}. Finished rows cover the past 3 hours.${left.length === 0 ? "" : ` Not listed: ${left.join(", ")}.`}`,
    ...states.flatMap(({ lines }) => lines.filter((line) => listed.has(line))),
  ].join("\n");
}

const at = (instant: DateTime.Utc | null | undefined) =>
  instant == null ? 0 : DateTime.toEpochMillis(instant);

const turnStartedAt = (shell: OrchestrationV2ThreadShell) =>
  at(shell.activityRunStartedAt ?? shell.latestRunStartedAt ?? shell.latestRunRequestedAt) ||
  at(shell.createdAt);

export function hasActiveRun(shell: OrchestrationV2ThreadShell): boolean {
  return (
    shell.activeRunId !== null ||
    isLiveSubagentShell({
      activityRunStatus: shell.activityRunStatus,
      status: shownRunStatus(shell),
      pendingRuntimeRequest: null,
      pendingBackgroundTasks: [],
    })
  );
}

/** A command left running, such as a dev server, doesn't hold the result. Neither does a chat
 * whose work is done and that only watches its pull request. Older snapshots may only have
 * counts, without the tasks that say what wakes the agent. */
function waitingForWork(shell: OrchestrationV2ThreadShell): boolean {
  if (!shell.pendingBackgroundTasks?.length) return hasBackgroundWork(shell);
  // The server includes each pull request watch in both the task list and the monitor count.
  let watches = 0;
  for (const task of shell.pendingBackgroundTasks) {
    if (task.kind === "monitor" && task.taskId.startsWith("pull-request-watch:")) {
      watches++;
    } else if (backgroundWorkTaskHoldsCompletion(task)) {
      return true;
    }
  }
  return (
    (shell.longRunningWork?.monitorCount ?? 0) > watches ||
    (shell.longRunningWork?.runningSubagentCount ?? 0) > 0
  );
}

function finishedWaitAt(
  shell: OrchestrationV2ThreadShell,
  byId: ReadonlyMap<string, OrchestrationV2ThreadShell>,
  byTask: ReadonlyMap<string, OrchestrationV2ThreadShell>,
): number {
  // A previously completed child cannot make a different foreground step look stuck.
  if (shell.currentStep?.running && !shell.blockedOnThreadWait) return 0;
  const targets = shell.overviewWaitTargets;
  const completedChildAt = (child: OrchestrationV2ThreadShell | undefined) =>
    !child ||
    child.lineage.relationshipToParent !== "subagent" ||
    child.lineage.parentThreadId !== shell.id ||
    child.lineage.parentEnvironmentId !== undefined ||
    // A usage limit ended its turn; it goes on by itself.
    subagentPause(undefined, child) !== undefined ||
    hasActiveRun(child) ||
    waitingForWork(child)
      ? 0
      : at(child.latestRunCompletedAt);
  let finishedAt = 0;
  if (targets && targets.length > 0) {
    for (const { reference, runId } of targets) {
      const child = byId.get(reference) ?? byTask.get(`${shell.id}\n${reference}`);
      if (runId !== undefined && runId !== child?.latestRunId) return 0;
      const completedAt = completedChildAt(child);
      if (completedAt === 0) return 0;
      finishedAt = Math.max(finishedAt, completedAt);
    }
    return finishedAt;
  }
  if ((shell.longRunningWork?.runningSubagentCount ?? 0) > 0) return 0;
  for (const task of shell.pendingBackgroundTasks ?? []) {
    if (task.kind !== "subagent") continue;
    if (task.held || task.usageLimitPause || task.childThreadId === undefined) return 0;
    const completedAt = completedChildAt(byId.get(task.childThreadId));
    if (completedAt === 0) return 0;
    finishedAt = Math.max(finishedAt, completedAt);
  }
  return finishedAt;
}

export function overviewDigest(
  shells: ReadonlyArray<OrchestrationV2ThreadShell>,
  since: number,
  now: number,
  needsYou: ReadonlySet<ThreadId> = new Set(),
  /** When its computer was last heard from. Silence after that says nothing about a chat. */
  heardAt = now,
): {
  readonly finished: ReadonlyArray<OverviewDigestRow>;
  readonly working: ReadonlyArray<OverviewDigestRow>;
  readonly stuck: ReadonlyArray<OverviewStuckRow>;
} {
  const byId = new Map<string, OrchestrationV2ThreadShell>(
    shells.map((shell) => [shell.id, shell]),
  );
  const byTask = new Map<string, OrchestrationV2ThreadShell>();
  if (shells.some((shell) => shell.overviewWaitTargets?.length)) {
    for (const shell of shells) {
      if (shell.forkedFrom?.type !== "node" || shell.lineage.parentThreadId === null) continue;
      const taskId = shell.forkedFrom.nodeId;
      const parentId = shell.lineage.parentThreadId;
      byTask.set(`${parentId}\n${taskId}`, shell);
      byTask.set(`${parentId}\n${delegatedTaskHandle(taskId)}`, shell);
    }
  }
  /** Leads with subagents at work, and when the one running longest started. */
  const teamStartedAt = new Map<ThreadId, number>();
  for (const shell of shells) {
    const { parentThreadId, parentEnvironmentId, relationshipToParent } = shell.lineage;
    if (
      relationshipToParent !== "subagent" ||
      parentEnvironmentId !== undefined ||
      parentThreadId === null ||
      (!hasActiveRun(shell) && !waitingForWork(shell))
    )
      continue;
    const startedAt = turnStartedAt(shell);
    let parentId: ThreadId | null = parentThreadId;
    while (parentId !== null && startedAt < (teamStartedAt.get(parentId) ?? Infinity)) {
      teamStartedAt.set(parentId, startedAt);
      const parent = byId.get(parentId);
      parentId =
        parent?.lineage.relationshipToParent === "subagent" &&
        parent.lineage.parentEnvironmentId === undefined
          ? parent.lineage.parentThreadId
          : null;
    }
  }

  const finished: OverviewDigestRow[] = [];
  const working: OverviewDigestRow[] = [];
  const stuck: OverviewStuckRow[] = [];
  for (const shell of shells) {
    if (
      shell.deletedAt !== null ||
      shell.archivedAt !== null ||
      isHelperThreadId(shell.id) ||
      needsYou.has(shell.id)
    )
      continue;
    const active = hasActiveRun(shell);
    const settled =
      (shell.settledAt !== null && shell.settledOverride !== "active") ||
      shell.settledOverride === "settled";
    const background =
      waitingForWork(shell) ||
      teamStartedAt.has(shell.id) ||
      (!settled && hasPausedSubagents(shell.pendingBackgroundTasks));
    // Settling puts quiet chats away; a lead with a turn or subagents still running stays visible.
    if (settled && !active && !background) continue;
    const completedAt = at(shell.latestRunCompletedAt);
    const waitingSince = finishedWaitAt(shell, byId, byTask);
    const startedAt = turnStartedAt(shell);
    const lastOutputAt = active && !background ? quietTurnSince(shell) : null;
    if (waitingSince > 0 && heardAt - waitingSince >= 2 * MINUTE) {
      stuck.push({
        shell,
        at: waitingSince,
        kind: "finished-subagents",
        detail: "Says it's waiting, but its subagents are done",
      });
    } else if (
      lastOutputAt !== null &&
      shell.pendingRuntimeRequest === null &&
      heardAt - lastOutputAt >= NO_PROGRESS_AFTER_MS
    ) {
      stuck.push({
        shell,
        at: lastOutputAt,
        kind: "no-progress",
        detail: `No new output for ${Math.floor((heardAt - lastOutputAt) / MINUTE)} min`,
      });
    } else if (
      shell.lineage.relationshipToParent !== "subagent" &&
      shell.status === "failed" &&
      !active &&
      completedAt > 0 &&
      now - completedAt < DAY &&
      at(shell.latestUserMessageAt) <= completedAt
    ) {
      stuck.push({
        shell,
        at: completedAt,
        kind: "failed",
        detail: `Stopped: ${failureWords(shell.lastError?.trim() ? null : shell.lastErrorClass, shell.lastError).replace(/^Stopped: /u, "")}`,
      });
    } else if (shell.lineage.relationshipToParent !== "subagent") {
      if (active || background) {
        const step = shell.currentStep ?? null;
        const activity = active ? (step ? sessionBoxActivity(step) : "thinking") : "waiting";
        const bgStartedAt =
          shell.backgroundWaitStartedAt === undefined
            ? completedAt
            : Date.parse(shell.backgroundWaitStartedAt);
        const jobStartedAt = active ? startedAt : bgStartedAt || startedAt;
        // Every report of a subagent starts a turn of its lead. The job, and its clock, go on.
        const teamAt = Math.min(
          teamStartedAt.get(shell.id) ?? Infinity,
          Date.parse(activeSubagentProgress(shell.pendingBackgroundTasks ?? []).oldest ?? "") ||
            Infinity,
        );
        working.push({
          shell,
          at: Math.min(jobStartedAt, teamAt),
          detail:
            shell.liveProgress?.stages.find((stage) => stage.status === "active")?.title ??
            shell.liveProgress?.updates[0]?.text ??
            shell.pendingBackgroundTasks?.find((task) => task.description)?.description ??
            (active && step?.running ? sessionBoxStepText(activity, step) : null) ??
            (active ? shell.replyPreview?.trim() || null : null) ??
            shell.latestRequest ??
            shell.boxName ??
            sessionBoxStepText(activity, step),
        });
      } else if (
        shell.status === "completed" &&
        shell.pendingRuntimeRequest === null &&
        completedAt > since &&
        at(shell.latestUserMessageAt) <= completedAt
      ) {
        finished.push({ shell, at: completedAt, detail: shell.replyPreview ?? null });
      }
    }
  }
  const newestFirst = (a: OverviewDigestRow, b: OverviewDigestRow) =>
    b.at - a.at || a.shell.id.localeCompare(b.shell.id);
  return {
    finished: finished.sort(newestFirst),
    working: working.sort(newestFirst),
    stuck: stuck.sort(newestFirst),
  };
}

export interface OverviewScopedRow extends OverviewDigestRow {
  readonly environmentId: NeedsYouRow["environmentId"];
}

export interface OverviewScopedStuckRow extends OverviewStuckRow {
  readonly environmentId: NeedsYouRow["environmentId"];
}

export function overviewDigestByEnvironment(
  shells: ReadonlyArray<{
    readonly source: OrchestrationV2ThreadShell;
    readonly environmentId: NeedsYouRow["environmentId"];
  }>,
  needsYou: ReadonlyArray<NeedsYouRow>,
  since: number,
  now: number,
  /** The computers that answer now; without it, all of them. */
  connected?: ReadonlyArray<NeedsYouRow["environmentId"]>,
) {
  const grouped = new Map<NeedsYouRow["environmentId"], OrchestrationV2ThreadShell[]>();
  for (const { environmentId, source } of shells) {
    const group = grouped.get(environmentId);
    if (group) group.push(source);
    else grouped.set(environmentId, [source]);
  }
  const finished: OverviewScopedRow[] = [];
  const working: OverviewScopedRow[] = [];
  const stuck: OverviewScopedStuckRow[] = [];
  for (const [environmentId, group] of grouped) {
    const attention = needsYou.filter((row) => row.environmentId === environmentId);
    // The chat can keep working or finish independently of a failed watch or schedule.
    const threadIds = new Set<ThreadId>();
    for (const row of attention) {
      if (row.threadId && row.kind !== "monitor-died" && row.kind !== "scheduled-task")
        threadIds.add(row.threadId);
    }
    const heardAt =
      connected === undefined || connected.includes(environmentId)
        ? now
        : group.reduce((latest, shell) => Math.max(latest, at(shell.updatedAt)), 0);
    const digest = overviewDigest(group, since, now, threadIds, heardAt);
    finished.push(...digest.finished.map((row) => ({ ...row, environmentId })));
    working.push(...digest.working.map((row) => ({ ...row, environmentId })));
    stuck.push(...digest.stuck.map((row) => ({ ...row, environmentId })));
  }
  const byTime = (a: OverviewScopedRow, b: OverviewScopedRow) => b.at - a.at;
  return {
    finished: finished.sort(byTime),
    working: working.sort(byTime),
    stuck: stuck.sort(byTime),
  };
}

/** Keep the warning on a quiet job, but silence alone is not a request for a decision. */
export function overviewListRows(digest: ReturnType<typeof overviewDigestByEnvironment>) {
  const quiet = digest.stuck.filter((row) => row.kind === "no-progress");
  if (!quiet.length) return digest;
  return {
    finished: digest.finished,
    working: [...quiet, ...digest.working],
    stuck: digest.stuck.filter((row) => row.kind !== "no-progress"),
  };
}

/** These counts and jump targets must describe the rows currently on screen,
 * even if the last generated summary is still cached or unavailable. */
export function overviewSections(
  digest: ReturnType<typeof overviewDigestByEnvironment>,
  needs: number,
) {
  const { working, stuck } = overviewListRows(digest);
  return [
    { key: "needs", label: "Needs you", count: needs + stuck.length },
    { key: "working", label: "Working", count: working.length },
    { key: "finished", label: "Finished", count: digest.finished.length },
  ] as const;
}
