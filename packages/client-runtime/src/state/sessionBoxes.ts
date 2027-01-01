import {
  connectionWorkLabel,
  connectionWorkStatus,
  type EnvironmentConnectionPhase,
} from "../connection/presentation.ts";
import {
  cleanSessionTitle,
  siblingWordShare,
  needsYouReason,
  needsYouScore,
  SESSION_BOX_ACTIVITY_INFO,
  SESSION_BOX_TOPIC_INFO,
  sessionBoxActivity,
  sessionBoxDefaultFace,
  sessionBoxFaceOf,
  sessionBoxFaces,
  sessionBoxHue,
  sessionBoxName,
  sessionBoxTopic,
  type NeedsYouReason,
  type SessionBoxActivity,
  type SessionBoxIconId,
  type SessionBoxTopic,
} from "@t3tools/shared/sessionBoxes";
import * as DateTime from "effect/DateTime";
import {
  SECRET_REQUEST_TURN_ITEM_ID_PREFIX,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import {
  formatElapsedLabel,
  longRunningStatusForShell,
  quietTurnLabel,
  quietTurnSince,
  turnWait,
  turnWaitLabel,
} from "@t3tools/shared/chatControls";
import { hasPausedSubagents } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";

import { arrayElementsEqual } from "./entities.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { providerRetryLabel, type ClockTimeFormatter } from "./providerErrorPresentation.ts";
import { activeSubagentProgress, presentBackgroundWaitInThreadRow } from "./threadExecution.ts";

/**
 * How a chat appears as a session box: a stable painted face (its topic) and color, a
 * short name, and, on top, what it is doing or what it needs from the user. Web and
 * mobile render boxes from this, so both read the same at a glance.
 */
export type SessionBoxTone = "asking" | "working" | "failed" | "unread" | "quiet";

export interface SessionBoxPresentation {
  readonly connectionStatus?: "checking" | "connecting" | "reconnecting" | "offline";
  /** The title, or its strongest words when it doesn't fit; the topic's name for placeholders. */
  readonly label: string;
  /** The opening of the user's latest request, when the chat has moved on from its title. */
  readonly now: string | null;
  readonly topic: SessionBoxTopic;
  readonly hue: number;
  /** The painted face: one of its topic's paintings, kept while the chat works. */
  readonly face: SessionBoxIconId;
  /** A painted badge over the face for what is happening now, if anything. */
  readonly badge: SessionBoxIconId | null;
  readonly activity: SessionBoxActivity | null;
  /** "Running tests", "Your call", "2h ago"… */
  readonly status: string;
  /** The status in a word or two, for small boxes: "Testing", "Your call", "2h ago". */
  readonly statusShort: string;
  readonly reason: NeedsYouReason | null;
  readonly tone: SessionBoxTone;
  /** When the current activity started, for an elapsed timer. */
  readonly since: string | null;
  /** Higher needs the user more. */
  readonly score: number;
  /** While it works: its score once its computer is away, by when it was last heard of. */
  readonly awayScore?: number;
  readonly mascot: "idle" | "working" | "waiting" | "done" | "failed";
  /** Its work is done and only its pull request is still watched, often for days. */
  readonly watchesPullRequestOnly?: boolean;
}

/** Hide stale progress and timers on cached active work while disconnected. */
export function sessionBoxConnectionPresentation(
  box: SessionBoxPresentation,
  phase: EnvironmentConnectionPhase | undefined,
  checking = false,
): SessionBoxPresentation {
  const status = connectionWorkStatus(phase, checking);
  if (
    status === null ||
    box.tone === "asking" ||
    (box.tone !== "working" && box.activity !== "waiting")
  )
    return box;
  const label = connectionWorkLabel(status);
  return {
    ...box,
    // It leaves the working chats, where a turn that never finished counts as very old.
    score: box.awayScore ?? box.score,
    connectionStatus: status,
    status: label,
    statusShort: label,
    tone: "quiet",
    activity: null,
    since: null,
    badge: null,
    mascot: "idle",
  };
}

export interface SessionBoxContext {
  readonly now: number;
  /**
   * `siblingWordShare` of the titles shown beside this one: words most boxes share
   * ("acme ·") drop out of the label.
   */
  readonly siblingShare?: ReadonlyMap<string, number>;
  /** Finished since the user last looked. */
  readonly unseen: boolean;
  readonly hasUnsentDraft?: boolean;
  /** Small boxes: names cut to about two short lines (28 characters, not 36). */
  readonly compact?: boolean;
  /** The client's clock format, when it has a setting beyond the device locale. */
  readonly formatClockTime?: ClockTimeFormatter | undefined;
  /**
   * The chat's painting from `sessionBoxFacesFor` over the chats shown with it, so chats
   * on the same topic differ; without it the chat's id picks one.
   */
  readonly face?: SessionBoxIconId | undefined;
}

type CachedName = {
  readonly siblingShare: SessionBoxContext["siblingShare"];
  readonly name: ReturnType<typeof sessionBoxName>;
};

const names = {
  compact: new WeakMap<EnvironmentThreadShell, CachedName>(),
  full: new WeakMap<EnvironmentThreadShell, CachedName>(),
};

function nameFor(thread: EnvironmentThreadShell, context: SessionBoxContext) {
  const cache = context.compact ? names.compact : names.full;
  const cached = cache.get(thread);
  if (cached && cached.siblingShare === context.siblingShare) return cached.name;
  const name = sessionBoxName(thread.title, {
    ...(context.siblingShare ? { siblingShare: context.siblingShare } : {}),
    ...(context.compact ? { maxChars: 28 } : {}),
  });
  // Clock ticks change age/attention, but do not change the title's model features.
  cache.set(thread, { siblingShare: context.siblingShare, name });
  return name;
}

const REASON_TEXT: Record<NeedsYouReason, string> = {
  approval: "Approve?",
  question: "Question",
  secret: "Needs a key",
  decision: "Your call",
  blocked: "Blocked",
  plan: "Plan ready",
  failed: "Failed",
  results: "Results",
};

const ACTIVE_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);

function epoch(value: string | null | undefined): number | null {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : time;
}

/** Counts only full units, like the chat list beside the Board: 1h 45m is "1h ago". */
function relativeAge(time: number | null, now: number): string {
  if (time === null) return "";
  const minutes = Math.max(0, Math.floor((now - time) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return days < 30 ? `${days}d ago` : `${Math.floor(days / 30)}mo ago`;
}

// What a working chat is doing, in words anyone reads at a glance. The command line, file
// name or tool name of the step is left out on purpose: a list is no place for
// `python3 -I - <<'EOF'`, and the chat itself shows the step in full.
const STEP_PHRASE: Record<SessionBoxActivity, string> = {
  thinking: "Thinking",
  replying: "Writing a reply",
  reading: "Reading files",
  searching: "Searching the files",
  editing: "Editing files",
  testing: "Running tests",
  building: "Building",
  running: "Running a command",
  installing: "Installing packages",
  git: "Working with Git",
  browsing: "Browsing the web",
  remote: "Working on another computer",
  gpu: "Using the GPU",
  delegating: "Working with a subagent",
  waiting: "Waiting",
};

/** What the box says about the current step, e.g. "Running tests". */
export function sessionBoxStepText(
  activity: SessionBoxActivity,
  step: { readonly itemType: string } | null,
): string {
  switch (step?.itemType) {
    case "web_search":
      return "Searching the web";
    case "compaction":
      return "Compacting the chat";
    case "dynamic_tool":
    case "mcp_tool_call":
      // A tool that fits no kind of work is not "a command".
      return activity === "running" ? "Using a tool" : STEP_PHRASE[activity];
    default:
      return STEP_PHRASE[activity];
  }
}

/** The timer describes a reported operation. Commands and tools may be
 * arbitrarily named, so don't classify them by their arguments here. */
export function reportedStepText(step: NonNullable<OrchestrationV2ThreadShell["currentStep"]>) {
  if (step.itemType === "command_execution" || step.itemType === "dynamic_tool")
    return sessionBoxStepText("running", step);
  return sessionBoxStepText(sessionBoxActivity(step), step);
}

/** Shorter steps leave a row to the chat's last words, or it would flip with every test run. */
const SILENT_STEP_MS = 5 * 60_000;

/** The running step and its time once it has been silent for long since the chat's last words
 * (epoch ms, 0 without any): those alone would then look stuck. Null while they say enough. */
export function silentStep(
  shell: Pick<OrchestrationV2ThreadShell, "currentStep">,
  lastWordsAt: number,
  now: number,
): { readonly text: string; readonly forMs: number } | null {
  const step = shell.currentStep;
  if (!step?.running || !step.startedAt) return null;
  const startedAt = DateTime.toEpochMillis(step.startedAt);
  return now - startedAt >= SILENT_STEP_MS && lastWordsAt <= startedAt
    ? { text: reportedStepText(step), forMs: now - startedAt }
    : null;
}

/** What the chat's open question or approval waits for; null without one. */
export function pendingRequestText(
  shell: Pick<OrchestrationV2ThreadShell, "pendingRuntimeRequest">,
): string | null {
  const kind = shell.pendingRuntimeRequest?.kind;
  if (kind === undefined || kind === "auth_refresh") return null;
  return kind === "user_input" ? "Waiting for your answer" : "Waiting for approval";
}

/** Evidence behind the working timer. Use the same facts as the chat list,
 * without echoing command arguments, paths or any message body. */
export function workStatusLines(shell: OrchestrationV2ThreadShell, now: number): string[] {
  const status = shell.activityRunStatus === undefined ? shell.status : shell.activityRunStatus;
  const live =
    status === "running" || status === "preparing" || status === "starting" || status === "waiting";
  const active = shell.activityRunStartedAt ?? shell.latestRunStartedAt;
  const started = active ? DateTime.toEpochMillis(active) : null;
  const age = (time: number) =>
    now - time < 60_000 ? "just now" : formatElapsedLabel(now - time) + " ago";
  const asks = pendingRequestText(shell);
  if (asks !== null) return [asks];
  const lines: string[] = [];
  const step = shell.currentStep;
  if (live && step?.running) {
    const title = reportedStepText(step);
    lines.push(
      step.startedAt ? title + " · started " + age(DateTime.toEpochMillis(step.startedAt)) : title,
    );
  }
  const background = longRunningStatusForShell({
    runtimeStatus: null,
    workingStartedAt: null,
    pendingBackgroundTasks: shell.pendingBackgroundTasks ?? [],
    longRunningWork: shell.longRunningWork,
    nowMs: now,
  });
  if (background) lines.push(background);
  if (!live && !background) return [];
  const latest = shell.latestVisibleMessage;
  const lastReply =
    latest?.role === "assistant" &&
    started !== null &&
    DateTime.toEpochMillis(latest.updatedAt) >= started
      ? DateTime.toEpochMillis(latest.updatedAt)
      : null;
  if (!lines.length) {
    const quiet = quietTurnLabel(quietTurnSince(shell), now);
    if (shell.blockedOnThreadWait) lines.push("Waiting on another chat");
    else if (quiet) lines.push(quiet);
    else if (status === "preparing" || status === "starting") lines.push("Starting work");
    else if (lastReply === null) lines.push("Waiting for a progress update");
  }
  const update = step?.lastCommandUpdateAt && Date.parse(step.lastCommandUpdateAt);
  if (
    live &&
    step?.running &&
    typeof update === "number" &&
    Number.isFinite(update) &&
    (!step.startedAt || update > DateTime.toEpochMillis(step.startedAt))
  ) {
    lines.push("Last command update " + age(update));
  }
  if (lastReply !== null) lines.push("Last reply " + age(lastReply));
  else if (live && started !== null && !step?.running && now - started >= 60_000) {
    lines.push("Work started " + age(started));
  }
  return lines;
}

export function presentSessionBox(
  thread: EnvironmentThreadShell,
  context: SessionBoxContext,
): SessionBoxPresentation {
  const name = nameFor(thread, context);
  const topic = name.topic;
  // The server's local model names boxes when it is installed; otherwise the title decides.
  const label =
    thread.source.boxName ?? (name.meaningful ? name.label : SESSION_BOX_TOPIC_INFO[topic].name);
  const runtimeStatus = thread.runtime?.status ?? null;
  // A chat's row lists a request for a key as a question whose id is the key card's.
  const pendingRequest =
    thread.hasPendingApprovals || thread.pendingSubagentRequest === "approval"
      ? ("approval" as const)
      : thread.hasPendingUserInput &&
          thread.source.pendingRuntimeRequest?.id.startsWith(SECRET_REQUEST_TURN_ITEM_ID_PREFIX)
        ? ("secret" as const)
        : thread.hasPendingUserInput || thread.pendingSubagentRequest === "user_input"
          ? ("user_input" as const)
          : null;
  // A failed try that is followed by another one by itself is still work in progress.
  const triesAgain = runtimeStatus === "failed" && thread.runtime?.retryAt !== undefined;
  const working = triesAgain || (runtimeStatus !== null && ACTIVE_STATUSES.has(runtimeStatus));
  const tasks = thread.source.pendingBackgroundTasks ?? [];
  const idle = runtimeStatus === "idle";
  const watchesPullRequestOnly =
    idle &&
    tasks.length > 0 &&
    tasks.every((task) => task.taskId.startsWith("pull-request-watch:"));
  // Paused by a usage limit, its subagents go on by themselves: the chat is not done either.
  const backgroundWaiting =
    idle || (!working && runtimeStatus !== "failed" && hasPausedSubagents(tasks));
  const failed =
    runtimeStatus === "failed" && !triesAgain && thread.runtime?.lastErrorClass !== "usage_limit";
  const limited =
    runtimeStatus === "failed" && !triesAgain && thread.runtime?.lastErrorClass === "usage_limit";
  // A reply given while its subagents still run is not the result yet.
  const attention = working || backgroundWaiting ? null : (thread.source.replyAttention ?? null);
  const completedAt = epoch(thread.latestRun?.completedAt);
  const needsYouInput = {
    pendingRequest,
    attention,
    working,
    failed,
    limited,
    unseen: context.unseen,
    hasActionablePlan: thread.hasActionableProposedPlan,
    hasUnsentDraft: context.hasUnsentDraft ?? false,
    pinned: thread.pinnedAt !== null,
    completedAt,
    lastUserMessageAt: epoch(thread.latestUserAuthoredMessageAt ?? thread.latestUserMessageAt),
    createdAt: epoch(thread.createdAt) ?? context.now,
    now: context.now,
  };
  const reason = needsYouReason(needsYouInput);
  const step = thread.source.currentStep ?? null;
  // A turn that is open but does nothing now says so, in the words the chat list uses.
  const turnWaits = working ? turnWait(thread.source) : null;
  const pauseText = !working
    ? null
    : triesAgain
      ? providerRetryLabel(
          thread.runtime?.retryAt ?? "",
          context.now,
          context.formatClockTime,
          turnWaits,
        )
      : turnWaits !== null
        ? turnWaitLabel(turnWaits)
        : quietTurnLabel(quietTurnSince(thread.source, Date.parse(thread.updatedAt)), context.now);
  // Its folder or its agent is still being made ready, which can take minutes: nobody thinks yet.
  const startsWork =
    working &&
    !step?.running &&
    (thread.source.activityRunStatus === "preparing" ||
      thread.source.activityRunStatus === "starting");
  const activity: SessionBoxActivity | null = !working
    ? backgroundWaiting
      ? "waiting"
      : null
    : pauseText !== null
      ? "waiting"
      : step
        ? sessionBoxActivity({ itemType: step.itemType, detail: step.detail })
        : "thinking";
  const picked = thread.source.boxFace ?? null;
  const face =
    context.face ??
    (picked !== null && sessionBoxFaceOf(picked) !== null
      ? (picked as SessionBoxIconId)
      : sessionBoxDefaultFace(thread.id, topic));
  const badge: SessionBoxIconId | null =
    pendingRequest !== null
      ? "state-asking"
      : activity !== null
        ? `activity-${activity}`
        : limited
          ? "state-limited"
          : failed
            ? "state-failed"
            : reason !== null
              ? "state-asking"
              : context.unseen
                ? "state-done"
                : null;
  const tone: SessionBoxTone =
    pendingRequest !== null || (reason !== null && reason !== "failed" && reason !== "results")
      ? "asking"
      : working
        ? "working"
        : failed || limited
          ? "failed"
          : context.unseen
            ? "unread"
            : "quiet";
  const asking = pendingRequest !== null || (reason !== null && !working);
  const age = relativeAge(completedAt ?? epoch(thread.updatedAt), context.now);
  // A chat that reports its own stages says more with the stage it is on ("Draw the phone
  // cards") than with its latest step ("Running a command").
  const stage =
    working && pauseText === null
      ? (thread.source.liveProgress?.stages
          .find((item) => item.status === "active")
          ?.title.trim() ?? "")
      : "";
  // "12 subagents running" says who the chat waits for; "Waiting" could be for the user.
  const team = activeSubagentProgress(tasks, context.formatClockTime);
  const teamRuns = (thread.source.longRunningWork?.runningSubagentCount ?? team.running) > 0;
  const waitsFor = !backgroundWaiting
    ? pauseText
    : watchesPullRequestOnly
      ? (tasks[0]?.description ?? null)
      : ((teamRuns
          ? null
          : (team.pausedLine ?? team.heldLine ?? presentBackgroundWaitInThreadRow(tasks))) ??
        longRunningStatusForShell({
          runtimeStatus: null,
          workingStartedAt: null,
          pendingBackgroundTasks: tasks,
          longRunningWork: thread.source.longRunningWork,
          nowMs: context.now,
        }));
  const status = asking
    ? REASON_TEXT[reason ?? "question"]
    : activity !== null
      ? stage !== ""
        ? stage
        : (waitsFor ??
          (startsWork ? "Starting work" : sessionBoxStepText(activity, working ? step : null)))
      : limited
        ? "Hit a usage limit"
        : failed
          ? REASON_TEXT.failed
          : age;
  const statusShort = asking
    ? REASON_TEXT[reason ?? "question"]
    : activity !== null
      ? SESSION_BOX_ACTIVITY_INFO[activity].verb
      : limited
        ? "Limit"
        : failed
          ? REASON_TEXT.failed
          : age;
  const waitingSince = turnWaits?.sinceMs ?? null;
  const since = !working
    ? null
    : pauseText !== null
      ? waitingSince !== null
        ? DateTime.formatIso(DateTime.makeUnsafe(waitingSince))
        : null
      : step?.startedAt
        ? DateTime.formatIso(step.startedAt)
        : (thread.runtime?.activityStartedAt ?? null);
  return {
    label,
    now: thread.source.latestRequest ?? null,
    topic,
    hue: sessionBoxHue(thread.id),
    face,
    badge,
    activity,
    status,
    statusShort,
    reason,
    tone,
    since,
    score: needsYouScore(needsYouInput),
    ...(working
      ? {
          awayScore: needsYouScore({
            ...needsYouInput,
            working: false,
            completedAt: epoch(thread.updatedAt),
          }),
        }
      : {}),
    mascot:
      pendingRequest !== null || tone === "asking"
        ? "waiting"
        : working
          ? "working"
          : failed
            ? "failed"
            : context.unseen
              ? "done"
              : "idle",
    ...(watchesPullRequestOnly ? { watchesPullRequestOnly } : {}),
  };
}

export type SessionBoxGroup = "needsYou" | "working" | "recent";

/**
 * Where a box stands. A lead whose turn ended while its subagents or monitors still run is at
 * work: it goes on by itself, as Overview's "In progress" says too, and has nothing to show yet.
 * One that is done and only has its pull request watched would count as working for days.
 */
export function sessionBoxGroup(
  box: Pick<SessionBoxPresentation, "tone" | "activity" | "watchesPullRequestOnly">,
  needsYou: boolean,
): SessionBoxGroup {
  if (needsYou) return "needsYou";
  if (box.tone === "working") return "working";
  return box.activity === "waiting" && !box.watchesPullRequestOnly ? "working" : "recent";
}

/** Most-needed first; equal scores keep the most recently active first. */
export function compareSessionBoxes(
  left: { readonly box: SessionBoxPresentation; readonly updatedAt: string },
  right: { readonly box: SessionBoxPresentation; readonly updatedAt: string },
): number {
  const difference = right.box.score - left.box.score;
  if (Math.abs(difference) > 1e-9) return difference;
  return (epoch(right.updatedAt) ?? 0) - (epoch(left.updatedAt) ?? 0);
}

/**
 * The chat list, the Board and a chat picker show at once, each with its own chats, so each
 * keeps its answer. With one shared slot they would undo each other's on every update.
 */
const REMEMBERED_SURFACES = 4;

/** Newest first; `at` is the entry it replaces, or -1 for one more surface. */
function rememberSurface<T>(recent: T[], entry: T, at: number): T {
  recent.splice(at === -1 ? REMEMBERED_SURFACES - 1 : at, 1);
  recent.unshift(entry);
  return entry;
}

const recentShares: Array<{
  readonly titles: readonly string[];
  readonly share: ReadonlyMap<string, number>;
}> = [];

/** `siblingWordShare` for the titles on screen, reused while they don't change. */
export function sessionBoxSiblingShare(titles: ReadonlyArray<string>): ReadonlyMap<string, number> {
  const same = recentShares.findIndex((recent) => arrayElementsEqual(recent.titles, titles));
  if (same !== -1) return rememberSurface(recentShares, recentShares[same]!, same).share;
  // A chat moving to the top changes no word counts. Preserve the share
  // object so the other rows keep their labels, including duplicate titles.
  const sorted = titles.slice().sort();
  const moved = recentShares.findIndex(
    (recent) =>
      recent.titles.length === titles.length &&
      arrayElementsEqual(recent.titles.slice().sort(), sorted),
  );
  const share = moved === -1 ? siblingWordShare(titles) : recentShares[moved]!.share;
  return rememberSurface(recentShares, { titles: titles.slice(), share }, moved).share;
}

// Retain only the values that affect the paintings, without retaining shell rows.
interface FaceInput {
  readonly environmentId: string;
  readonly id: string;
  readonly title: string;
  readonly topic: SessionBoxTopic;
  readonly createdAt: string;
  readonly preferred: string | null | undefined;
}
let lastFaces: {
  readonly inputs: readonly FaceInput[];
  readonly byId: ReadonlyMap<string, FaceInput>;
  readonly faces: ReadonlyMap<string, SessionBoxIconId>;
} | null = null;
const topicByTitle = new Map<string, SessionBoxTopic>();

function topicOf(title: string): SessionBoxTopic {
  let topic = topicByTitle.get(title);
  if (topic === undefined) {
    // The topic `sessionBoxName` gives it, without shortening the title of every chat there is:
    // the sidebar asks for all of them before it can draw its first row.
    topic = sessionBoxTopic(cleanSessionTitle(title));
    topicByTitle.set(title, topic);
  }
  return topic;
}

/**
 * The canonical full chat set for assigning topic paintings: every non-deleted,
 * non-archived, non-subagent chat. Callers pass this instead of a searched,
 * paged, tab-filtered, or shelf-collapsed subset so a chat keeps one painting
 * everywhere.
 */
export function sessionBoxFaceThreads<
  T extends Pick<EnvironmentThreadShell, "archivedAt" | "lineage"> & {
    readonly deletedAt?: string | null | undefined;
  },
>(threads: ReadonlyArray<T>): T[] {
  return threads.filter(
    (thread) =>
      thread.deletedAt == null &&
      thread.archivedAt === null &&
      thread.lineage.relationshipToParent !== "subagent",
  );
}

/**
 * Paintings for the full chat set, keyed by thread id: a computer's chats on the same topic
 * get different ones (`sessionBoxFaces`). Activity and ordering leave their paintings
 * unchanged, and so do the chats of a computer that answers later or not at all.
 */
export function sessionBoxFacesFor(
  threads: ReadonlyArray<
    Pick<EnvironmentThreadShell, "environmentId" | "id" | "title" | "createdAt" | "source">
  >,
): ReadonlyMap<string, SessionBoxIconId> {
  const previous = lastFaces;
  if (previous && previous.inputs.length === threads.length) {
    const sameOrder = threads.every((thread, index) => {
      const row = previous.inputs[index]!;
      return (
        row.id === thread.id &&
        row.environmentId === thread.environmentId &&
        row.title === thread.title &&
        row.createdAt === thread.createdAt &&
        row.preferred === thread.source.boxFace
      );
    });
    if (sameOrder) return previous.faces;
    // Different order (e.g. a chat moved to the top, or another surface holds the
    // same set in a different order): `sessionBoxFaces` sorts by creation order,
    // so an identical set produces the exact same faces.
    if (previous.byId.size === threads.length) {
      let sameSet = true;
      const seen = new Set<string>();
      for (const thread of threads) {
        if (seen.has(thread.id)) {
          sameSet = false;
          break;
        }
        const row = previous.byId.get(thread.id);
        if (
          row === undefined ||
          row.environmentId !== thread.environmentId ||
          row.title !== thread.title ||
          row.createdAt !== thread.createdAt ||
          row.preferred !== thread.source.boxFace
        ) {
          sameSet = false;
          break;
        }
        seen.add(thread.id);
      }
      if (sameSet) return previous.faces;
    }
  }
  const previousSize = topicByTitle.size;
  const inputs = threads.map((thread) => ({
    environmentId: thread.environmentId,
    id: thread.id,
    title: thread.title,
    topic: topicOf(thread.title),
    createdAt: thread.createdAt,
    preferred: thread.source.boxFace,
  }));
  const byId = new Map<string, FaceInput>();
  const byComputer = new Map<string, FaceInput[]>();
  for (const input of inputs) {
    byId.set(input.id, input);
    const chats = byComputer.get(input.environmentId);
    if (chats) chats.push(input);
    else byComputer.set(input.environmentId, [input]);
  }
  const faces = new Map<string, SessionBoxIconId>();
  for (const chats of byComputer.values()) {
    // If a restored list changes creation times, rebuild its original assignment in order.
    const restored =
      previous &&
      chats.some((chat) => {
        const old = previous.byId.get(chat.id);
        return old?.environmentId === chat.environmentId && old.createdAt !== chat.createdAt;
      });
    const picks =
      !previous || restored
        ? chats
        : chats.map((chat) => {
            const old = previous.byId.get(chat.id);
            if (
              old?.environmentId !== chat.environmentId ||
              old.topic !== chat.topic ||
              old.preferred !== chat.preferred
            )
              return chat;
            return { ...chat, retained: previous.faces.get(chat.id) };
          });
    for (const [id, face] of sessionBoxFaces(picks)) faces.set(id, face);
  }
  lastFaces = { inputs, byId, faces };
  // Prune after a miss. Clearing mid-list makes every reorder of a long
  // list rerun topic classification. Filtering alone can reuse the titles.
  if (topicByTitle.size > 4096 && topicByTitle.size > previousSize) {
    const shown = new Set(threads.map((thread) => thread.title));
    for (const title of topicByTitle.keys()) {
      if (!shown.has(title)) topicByTitle.delete(title);
    }
  }
  return lastFaces.faces;
}

// The sidebar and Board show both sizes at once. Text-only menus and headers that
// skip face assignment must not evict the corresponding boxes with assigned faces.
const presentationCaches = () => ({
  compact: new WeakMap<
    EnvironmentThreadShell,
    { readonly context: SessionBoxContext; readonly box: SessionBoxPresentation }
  >(),
  full: new WeakMap<
    EnvironmentThreadShell,
    { readonly context: SessionBoxContext; readonly box: SessionBoxPresentation }
  >(),
});
const withAssignedFace = presentationCaches();
const withoutAssignedFace = presentationCaches();

/**
 * `presentSessionBox`, returning the same object while the thread and its context are
 * unchanged, so memoized boxes skip re-rendering on unrelated shell updates.
 */
export function presentSessionBoxCached(
  thread: EnvironmentThreadShell,
  context: SessionBoxContext,
): SessionBoxPresentation {
  const presented = context.face === undefined ? withoutAssignedFace : withAssignedFace;
  const cache = context.compact ? presented.compact : presented.full;
  const cached = cache.get(thread);
  if (
    cached &&
    cached.context.now === context.now &&
    cached.context.unseen === context.unseen &&
    cached.context.siblingShare === context.siblingShare &&
    cached.context.compact === context.compact &&
    cached.context.face === context.face &&
    cached.context.hasUnsentDraft === context.hasUnsentDraft &&
    cached.context.formatClockTime === context.formatClockTime
  ) {
    return cached.box;
  }
  const box = presentSessionBox(thread, context);
  cache.set(thread, { context, box });
  return box;
}
