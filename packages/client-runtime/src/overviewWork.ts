import type { OverviewScopedRow } from "./overviewDigest.ts";
import { formatElapsedLabel, turnWait, turnWaitLabel } from "@t3tools/shared/chatControls";
import { privacyLabel } from "./privacy.ts";
import type {
  OrchestrationV2ThreadShell,
  ThreadCatchUp,
  ThreadCatchUpInput,
} from "@t3tools/contracts";
import { messagePreviewExcerpt } from "@t3tools/shared/messagePreview";
import { formatLocalClockTime, formatLocalComingTime } from "@t3tools/shared/liveProgress";
import * as DateTime from "effect/DateTime";
import type { NeedsYouRow } from "./needsYou.ts";
import { chatIsUnread } from "./state/chatOrder.ts";
import { presentThreadShell } from "./state/models.ts";
import { providerRetryLabel, type ClockTimeFormatter } from "./state/providerErrorPresentation.ts";
import { pendingRequestText, reportedStepText, silentStep } from "./state/sessionBoxes.ts";
import {
  activeSubagentProgress,
  monitorReport,
  presentBackgroundWaitInThreadRow,
} from "./state/threadExecution.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * Keep old requests reachable without treating them as this morning's decisions. A chat that
 * failed since it was last opened leads too, as in the chat list and on the Board; a subagent's
 * failure is its lead's to handle first. A sign-in that stopped chats stands for their failures.
 */
export function overviewAttention<
  T extends Pick<NeedsYouRow, "kind" | "since"> &
    Partial<Pick<NeedsYouRow, "shell" | "stoppedChats">>,
>(rows: readonly T[], now: number) {
  const current: T[] = [];
  const earlier: T[] = [];
  for (const row of rows) {
    const request =
      row.kind === "approval" ||
      row.kind === "question" ||
      row.kind === "plan" ||
      row.kind === "secret" ||
      row.kind === "outside-agent" ||
      row.kind === "remote-link-request" ||
      row.kind === "remote-held" ||
      row.stoppedChats !== undefined ||
      (row.kind === "failed" && row.shell?.lineage.relationshipToParent !== "subagent");
    (request && row.since > now - DAY ? current : earlier).push(row);
  }
  const newest = (a: T, b: T) => b.since - a.since;
  return { current: current.sort(newest), earlier: earlier.sort(newest) };
}

/** Read once at open and once if the job finishes on screen. A fresh
 * request must never inherit the previous turn's results. */
export function overviewWorkInput(
  shell: OrchestrationV2ThreadShell,
  opened: number,
): ThreadCatchUpInput | null {
  if (!opened) return null;
  const last = shell.latestUserAuthoredMessageAt ?? shell.latestUserMessageAt;
  const completed = shell.latestRunCompletedAt;
  const through = completed ? Math.max(opened, DateTime.toEpochMillis(completed)) : opened;
  const since = Math.max(last ? DateTime.toEpochMillis(last) : 0, through - 2 * DAY);
  if (since >= through) return null;
  return {
    threadId: shell.id,
    ...(shell.activeRunId && shell.replyPreview ? { currentRunId: shell.activeRunId } : {}),
    since: DateTime.formatIso(DateTime.makeUnsafe(since)),
    through: DateTime.formatIso(DateTime.makeUnsafe(through)),
  };
}

export interface OverviewUpdate {
  readonly text: string;
  readonly at: number | null;
}

function sameUpdate(a: string, b: string) {
  return (
    a === b ||
    (a.endsWith("…") && b.startsWith(a.slice(0, -1))) ||
    (b.endsWith("…") && a.startsWith(b.slice(0, -1)))
  );
}

// A provider can echo the tool delivery envelope after its reply. Keep the
// actual sentence, leaving the metadata in the chat where it can be inspected.
function overviewQuote(text: string) {
  const line = messagePreviewExcerpt(text, 300);
  if (!line) return null;
  const envelope =
    /(?:^|\s)(?:[\w.-]+ returned:\s*)?\{\s*"(?:content|structuredContent|isError)"\s*:/u.exec(line);
  return envelope ? line.slice(0, envelope.index).trim() || null : line;
}

/** Keep the age clock on the latest signal even with the original visit's frozen history. */
export function overviewReportAt(row: OverviewScopedRow, history?: ThreadCatchUp) {
  const { shell } = row;
  let at = Math.max(
    Date.parse(history?.current?.at ?? "") || 0,
    Date.parse(history?.updates[0]?.at ?? "") || 0,
    shell.liveProgress?.updates[0]?.at ?? 0,
    shell.latestVisibleMessage?.role === "assistant"
      ? DateTime.toEpochMillis(shell.latestVisibleMessage.updatedAt)
      : 0,
  );
  for (const task of shell.pendingBackgroundTasks ?? []) {
    if (task.kind === "monitor" && task.lastEventAt && task.lastEventSummary) {
      at = Math.max(at, Date.parse(task.lastEventAt) || 0);
    }
  }
  return at || row.at;
}

/** Quotes are the agent's actual updates. Never infer an outcome from a command,
 * its filename, how long it has run, or an earlier user request. */
export function overviewWork(
  shell: OrchestrationV2ThreadShell,
  working: boolean,
  now: number,
  history?: ThreadCatchUp,
  formatClockTime?: ClockTimeFormatter,
) {
  const progress = working ? shell.liveProgress : undefined;
  const requestAt = shell.latestUserAuthoredMessageAt ?? shell.latestUserMessageAt;
  const start = requestAt ? DateTime.toEpochMillis(requestAt) : 0;
  const replies = (history?.updates ?? []).map(({ text, at }) => ({ text, at: Date.parse(at) }));
  const preview = shell.replyPreview ? overviewQuote(shell.replyPreview) : null;
  const currentQuote = working && history?.current;
  // Only lengthen the same update still shown in the shell. An old partial
  // reply must never displace a newer update or appear in the history.
  if (currentQuote && preview && sameUpdate(preview, overviewQuote(currentQuote.text) ?? "")) {
    replies.push({ text: currentQuote.text, at: Date.parse(currentQuote.at) });
  }
  const latest = shell.latestVisibleMessage;
  if (latest?.role === "assistant") {
    replies.push({ text: latest.text, at: DateTime.toEpochMillis(latest.updatedAt) });
  }
  const background = working ? (shell.pendingBackgroundTasks ?? []) : [];
  const watchers = background.filter((task) => task.kind === "monitor");
  const monitors = shell.longRunningWork?.monitorCount ?? watchers.length;
  for (const task of watchers) {
    if (!task.lastEventAt || !task.lastEventSummary) continue;
    const { subject, summary } = monitorReport(task);
    // Some jobs emit machine-readable lines. Do not turn a raw payload
    // or the generic "output" event into a headline.
    if (!summary || summary === "output" || /^(?:\{|(?:\[\s*)\{)/u.test(summary)) continue;
    replies.push({
      text: monitors > 1 ? subject + " · " + summary : summary,
      at: Date.parse(task.lastEventAt),
    });
  }
  const updates: OverviewUpdate[] = [];
  const candidates = [...replies, ...(progress?.updates ?? [])]
    .filter((e) => e.at >= start)
    .sort((a, b) => b.at - a.at);
  for (const entry of candidates) {
    const text = overviewQuote(entry.text);
    if (!text || text === shell.title || updates.some((item) => sameUpdate(text, item.text)))
      continue;
    updates.push({ text, at: entry.at });
  }
  // New streaming updates arrive on the shell. The visit's history stays fixed.
  if (
    preview &&
    preview !== shell.title &&
    !updates.some((entry) => sameUpdate(preview, entry.text))
  ) {
    // A waiting lead's final preview can predate a newer monitor event.
    // Use the finish time only if the full, dated reply wasn't available.
    if (!shell.activeRunId && shell.latestRunCompletedAt) {
      const at = DateTime.toEpochMillis(shell.latestRunCompletedAt);
      if (at >= start) {
        const next = updates.findIndex((entry) => (entry.at ?? 0) < at);
        updates.splice(next < 0 ? updates.length : next, 0, { text: preview, at });
      }
    } else {
      updates.unshift({ text: preview, at: null });
    }
  }
  const stage = progress?.stages.find((s) => s.status === "active");
  const lastDone = progress?.stages.findLast((s) => s.status === "done");
  const status: string[] = [];
  if (working) {
    // Only a snoozed chat still asks here; every other one stands under "Needs you".
    const wait = turnWait(shell);
    const asks = pendingRequestText(shell);
    if (asks !== null) status.push(asks);
    if (shell.status === "failed" && shell.providerRetryAt !== undefined) {
      status.push(providerRetryLabel(shell.providerRetryAt, now, formatClockTime, wait));
    }
    const counts = shell.longRunningWork;
    const agents = activeSubagentProgress(background, formatClockTime);
    const children = counts?.runningSubagentCount ?? agents.running;
    if (stage) status.push(stage.title);
    if (typeof progress?.percent === "number") status.push(Math.round(progress.percent) + "%");
    if (progress?.etaAt && progress.etaAt > now)
      status.push("ETA " + formatLocalComingTime(progress.etaAt, now));
    if (children) {
      if (agents.done && !agents.issues && !agents.paused && agents.running === children) {
        status.push(agents.done + "/" + (agents.done + children) + " subagents done");
      } else {
        status.push(children === 1 ? "1 subagent running" : children + " subagents running");
        if ((agents.issues || agents.paused) && agents.outcomes) status.push(agents.outcomes);
      }
    }
    const resting = agents.pausedLine ?? agents.heldLine;
    if (resting) status.push(resting);
    if (monitors) {
      const only = monitors === 1 && watchers.length === 1 ? watchers[0] : undefined;
      status.push(
        only?.description
          ? "Watching " + monitorReport(only).subject
          : monitors === 1
            ? "1 monitor"
            : monitors + " monitors",
      );
    }
    // A chat at rest until its timer or background command is done says so, like its row in the list.
    const rest = shell.activeRunId ? null : presentBackgroundWaitInThreadRow(background);
    if (!status.length && rest !== null) status.push(rest);
    if (!status.length && shell.blockedOnThreadWait) status.push("Waiting on another chat");
    if (!status.length && wait !== null) status.push(turnWaitLabel(wait));
    if (!status.length && shell.currentStep?.running) {
      const silent = silentStep(shell, updates[0]?.at ?? 0, now);
      if (silent !== null) status.push(silent.text + " · " + formatElapsedLabel(silent.forMs));
      else if (!updates.length) status.push(reportedStepText(shell.currentStep));
    }
    if (
      !status.length &&
      (shell.activityRunStatus === "starting" || shell.activityRunStatus === "preparing")
    )
      status.push("Starting work");
  }
  const fallback = working && lastDone ? "Completed " + lastDone.title : null;
  if (!updates.length && !fallback && working && !status.length) {
    status.push("Waiting for the first update");
  }
  const current = status.join(" · ");
  return {
    current: sameUpdate(current, updates[0]?.text ?? "") ? "" : current,
    latest: updates[0] ?? (fallback ? { text: fallback, at: null } : null),
    earlier: updates.slice(1, 4),
  };
}

// A row changes at the job's own minute boundary. Rounding wall time to
// the hour's minute can leave a 1m job reading <1m beside the sidebar.
export function overviewMinute(now: number, started: number, updated: number) {
  const lastTick = (origin: number) => origin + Math.floor((now - origin) / 60_000) * 60_000;
  return Math.max(lastTick(started), lastTick(updated));
}

function updateAge(at: number, now: number) {
  if (now - at < 60_000) return "just now";
  return formatElapsedLabel(now - at) + " ago";
}

export function overviewJob(
  row: OverviewScopedRow,
  working: boolean,
  now: number,
  since: number | null,
  hidden: boolean,
  machine: string | null,
  history?: ThreadCatchUp,
  localLastVisitedAt?: string,
  formatClockTime?: ClockTimeFormatter,
) {
  const work = hidden ? null : overviewWork(row.shell, working, now, history, formatClockTime);
  const latest = work?.latest ?? null;
  const age = latest?.at ? updateAge(latest.at, now) : null;
  const visitedAt = row.shell.lastVisitedAt;
  // Live updates have their own time. A new completion must also be unread in the chat list.
  const seenAt = Math.max(
    since ?? 0,
    visitedAt
      ? DateTime.toEpochMillis(visitedAt)
      : visitedAt === undefined && localLastVisitedAt
        ? Date.parse(localLastVisitedAt) || 0
        : 0,
  );
  const changed =
    since !== null &&
    (working
      ? (latest?.at ?? 0) > seenAt
      : row.at > since &&
        chatIsUnread(presentThreadShell(row.environmentId, row.shell), localLastVisitedAt, now));
  const computer = machine && privacyLabel(hidden, "Computer", row.environmentId, machine);
  const updated = working && age ? (changed ? "New update " : "Updated ") + age : null;
  const isNew = changed && updated === null;
  const line = (...parts: ReadonlyArray<string | false | null>) =>
    parts.filter(Boolean).join(" · ");
  const earlier =
    work?.earlier.map((update) => ({
      ...update,
      when: update.at
        ? now - update.at < HOUR
          ? updateAge(update.at, now)
          : formatLocalClockTime(update.at) + " · " + updateAge(update.at, now)
        : "",
    })) ?? [];
  // Only offer a disclosure when it can reveal more text. Short previews
  // from older servers are already clipped, even with the row fully open.
  const excerpt =
    latest && latest.text.length > 198
      ? latest.text.slice(0, 194).replace(/\s+\S*$/u, "") + "…"
      : latest?.text;
  return {
    source: line(computer, updated, isNew && "New", hidden && "Preview hidden"),
    /** The same without "New", for a row that marks new results beside their time. */
    note: line(computer, updated, hidden && "Preview hidden"),
    isNew,
    /** Something came that was not seen yet, here or in the chat. */
    changed,
    earlier,
    latest,
    excerpt,
    current: work?.current,
    time: working
      ? now - row.at < 60_000
        ? "<1m"
        : formatElapsedLabel(now - row.at)
      : updateAge(row.at, now),
    expandable: earlier.length > 0 || excerpt !== latest?.text,
  };
}
