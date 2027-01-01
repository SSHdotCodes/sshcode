import { plainLogLine } from "@t3tools/shared/logLine";
import {
  latestRootProviderFailureItem,
  latestUnheldRun,
  threadErrorSummary,
  usageLimitRunPresentedAsLatest,
} from "@t3tools/shared/orchestrationV2ThreadError";
import {
  isOrchestrationV2WorkActive,
  isProviderNativeSubagentThread,
  type EnvironmentId,
  type ModelSelection,
  type OrchestrationV2NotificationSource,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProviderGoal,
  type OrchestrationV2Run,
  type ServerProviderModel,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2UsageLimitPause,
  orchestrationV2RunWorkStartedAt,
  type ThreadId,
  type RunId,
} from "@t3tools/contracts";
import { formatComingTime } from "@t3tools/shared/dayTime";
import {
  connectionWorkStatus,
  type EnvironmentConnectionPhase,
} from "../connection/presentation.ts";
import {
  backgroundWorkHoldsCompletion,
  DELEGATED_COMPLETION_TASK_ID,
  derivePendingBackgroundWork,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import {
  getProviderOptionCurrentLabel,
  getProviderOptionDescriptors,
  isReasoningSelectDescriptor,
} from "@t3tools/shared/model";
import { formatDuration } from "@t3tools/shared/orchestrationTiming";
import * as DateTime from "effect/DateTime";

import {
  threadRuntimeIsActive,
  type ThreadRunSummary,
  type ThreadRuntimeSummary,
} from "./models.ts";
import type { ClockTimeFormatter } from "./providerErrorPresentation.ts";
import {
  formatSubagentDisplayTitle,
  pausedSubagentsLine,
  subagentUsageLimitStatusLine,
} from "./subagentDisplay.ts";

const ACTIVITY_RUN_STATUSES = new Set(["preparing", "starting", "running", "waiting"]);
const INTERRUPTIBLE_RUN_STATUSES = new Set(["preparing", "starting", "running"]);

function latestMatchingRun(
  projection: OrchestrationV2ThreadProjection,
  predicate: (run: OrchestrationV2ThreadProjection["runs"][number]) => boolean,
): OrchestrationV2ThreadProjection["runs"][number] | null {
  return projection.runs.reduce<OrchestrationV2ThreadProjection["runs"][number] | null>(
    (latest, candidate) =>
      predicate(candidate) && (latest === null || candidate.ordinal > latest.ordinal)
        ? candidate
        : latest,
    null,
  );
}

function summarizeThreadRun(
  projection: OrchestrationV2ThreadProjection,
  run: OrchestrationV2ThreadProjection["runs"][number],
): ThreadRunSummary {
  return {
    runId: run.id,
    status: run.status,
    requestedAt: DateTime.formatIso(run.requestedAt),
    startedAt: run.startedAt === null ? null : DateTime.formatIso(run.startedAt),
    completedAt: run.completedAt === null ? null : DateTime.formatIso(run.completedAt),
    assistantMessageId:
      projection.messages.findLast(
        (message) =>
          message.runId === run.id &&
          message.role === "assistant" &&
          (message.text !== "" || message.attachments.length > 0),
      )?.id ?? null,
    ...(run.sourcePlanRef === undefined ? {} : { sourcePlanRef: run.sourcePlanRef }),
  };
}

function presentedUsageLimitRun(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection["runs"][number] | null {
  const providerSession = projection.providerSessions.findLast(
    (session) => session.providerInstanceId === projection.thread.providerInstanceId,
  );
  return usageLimitRunPresentedAsLatest(
    projection.runs,
    projection.turnItems,
    providerSession?.lastError ?? null,
  );
}

/** The run that stands for the thread's outcome when no run is executing. */
function presentedLatestRun(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection["runs"][number] | null {
  return presentedUsageLimitRun(projection) ?? latestUnheldRun(projection.runs);
}

export function deriveLatestThreadRun(
  projection: OrchestrationV2ThreadProjection,
): ThreadRunSummary | null {
  const run = presentedLatestRun(projection);
  return run === null ? null : summarizeThreadRun(projection, run);
}

/**
 * Returns the run that owns live provider work, falling back to the newest run
 * once the thread is idle. A newer queued run must not make an older executing
 * run look settled in clients that render per-run activity.
 */
export function deriveThreadActivityRun(
  projection: OrchestrationV2ThreadProjection,
): ThreadRunSummary | null {
  const run =
    latestMatchingRun(projection, (candidate) => ACTIVITY_RUN_STATUSES.has(candidate.status)) ??
    presentedLatestRun(projection);
  return run === null ? null : summarizeThreadRun(projection, run);
}

/**
 * Provider-native subagent threads never get app runs: their work is a runless
 * root turn whose status follows the subagent. Returns when that work started
 * while it is still active, so clients can show the same working state (and
 * timer) as a run. Stop, queue, and steer stay run-only.
 */
export function deriveRunlessWorkStartedAt(
  projection: OrchestrationV2ThreadProjection,
): string | null {
  const status = deriveProviderSubagentStatus(projection);
  return status !== null && isOrchestrationV2WorkActive(status.status) ? status.startedAt : null;
}

export interface ProviderSubagentStatus {
  readonly status: OrchestrationV2ExecutionNode["status"];
  readonly startedAt: string | null;
  readonly completedAt: string | null;
}

/**
 * Status of a provider-native subagent thread (see
 * isProviderNativeSubagentThread), read from its runless root turn. Null
 * until that root turn arrives, and for every other thread.
 */
export function deriveProviderSubagentStatus(
  projection: OrchestrationV2ThreadProjection,
): ProviderSubagentStatus | null {
  if (!isProviderNativeSubagentThread(projection.thread)) return null;
  const node = projection.nodes.findLast(
    (candidate) => candidate.kind === "root_turn" && candidate.runId === null,
  );
  if (node === undefined) return null;
  return {
    status: node.status,
    startedAt: node.startedAt === null ? null : DateTime.formatIso(node.startedAt),
    completedAt: node.completedAt === null ? null : DateTime.formatIso(node.completedAt),
  };
}

/** The observed selection belongs to the active provider thread, never a previous handoff. */
export function deriveReportedModelSelection(
  projection: OrchestrationV2ThreadProjection,
): ModelSelection | null {
  const providerThread = projection.providerThreads.find(
    (candidate) =>
      candidate.id === projection.thread.activeProviderThreadId &&
      candidate.providerInstanceId === projection.thread.modelSelection.instanceId,
  );
  return providerThread?.nativeMetadata?.modelSelection ?? null;
}

// Option ids providers use for reasoning effort (Codex, Claude, Grok/ACP, OpenCode, Antigravity, Pi, local models).
export const REASONING_EFFORT_OPTION_IDS = [
  "reasoningEffort",
  "reasoning_effort",
  "effort",
  "reasoning",
  "variant",
  "thinking",
  "thinking_level",
  "thought_level",
] as const;

/**
 * The reasoning effort a thread's model runs at, resolved and named the way
 * the composer's effort picker does: the stored choice when valid, else the
 * descriptor's current value, else the model's default. Null when the
 * provider catalog has no effort option for this model (a subagent on a
 * model the catalog does not describe), rather than guessing.
 */
export function formatModelSelectionEffort(
  selection: ModelSelection,
  models: ReadonlyArray<ServerProviderModel> = [],
  reportedSelection?: ModelSelection | null,
): string | null {
  const caps = models.find((model) => model.slug === selection.model)?.capabilities;
  if (!caps) return null;
  const descriptors = getProviderOptionDescriptors({ caps, selections: selection.options });
  for (const descriptor of descriptors) {
    if (!isReasoningSelectDescriptor(descriptor)) continue;
    const label = getProviderOptionCurrentLabel(descriptor, selection, reportedSelection);
    if (label) return label;
  }
  return null;
}

const SUBAGENT_STATUS_LABELS: Record<OrchestrationV2ExecutionNode["status"], string> = {
  idle: "Idle",
  pending: "Working",
  running: "Working",
  waiting: "Waiting",
  completed: "Completed",
  interrupted: "Interrupted",
  failed: "Failed",
  cancelled: "Cancelled",
  rolled_back: "Cancelled",
};

/**
 * One line for the read-only subagent bar: "Working 12s", "Completed in 34s",
 * or just the status when no duration is known.
 */
export function formatProviderSubagentStatus(
  status: ProviderSubagentStatus | null,
  nowMs: number,
): string {
  if (status === null) return "Starting";
  const label = SUBAGENT_STATUS_LABELS[status.status];
  const live = isOrchestrationV2WorkActive(status.status);
  if (!live && status.status !== "completed") return label;
  const start = status.startedAt === null ? Number.NaN : Date.parse(status.startedAt);
  const end = live
    ? nowMs
    : status.completedAt === null
      ? Number.NaN
      : Date.parse(status.completedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return label;
  // Whole seconds: a ticking label must not flicker through tenths.
  const elapsed = formatDuration(Math.max(1_000, Math.floor((end - start) / 1_000) * 1_000));
  return live ? `${label} ${elapsed}` : `${label} in ${elapsed}`;
}

/**
 * A provider runs its subagents itself, so a message for one goes to the
 * parent chat, which can pass it on (Claude with SendMessage, Codex with
 * send_input) and resumes a finished subagent with its context.
 */
export function providerSubagentRelayText(subagentTitle: string, text: string): string {
  const name = subagentTitle.trim().replaceAll('"', "'") || "your subagent";
  return [
    `Message for your subagent "${name}":`,
    "",
    text.trim(),
    "",
    "Pass this on to that subagent instead of acting on it yourself. If you can't reach it, say so.",
  ].join("\n");
}

/** A message sent to a provider's subagent through its parent, as this device remembers it. */
export interface RelayedSubagentMessage {
  readonly text: string;
  readonly sentAt: number;
}

const RELAYED_SUBAGENT_MESSAGES_KEPT = 5;
const RELAYED_SUBAGENT_MESSAGE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** The messages worth showing: the newest few from the last week, oldest first. */
export function recentRelayedSubagentMessages(
  messages: ReadonlyArray<RelayedSubagentMessage>,
  now: number,
): ReadonlyArray<RelayedSubagentMessage> {
  return messages
    .filter((message) => now - message.sentAt < RELAYED_SUBAGENT_MESSAGE_TTL_MS)
    .sort((a, b) => a.sentAt - b.sentAt)
    .slice(-RELAYED_SUBAGENT_MESSAGES_KEPT);
}

/** Parses what a device stored, dropping anything malformed. */
export function decodeRelayedSubagentMessages(raw: string | null): RelayedSubagentMessage[] {
  if (raw === null) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is RelayedSubagentMessage =>
        typeof entry === "object" &&
        entry !== null &&
        typeof entry.text === "string" &&
        typeof entry.sentAt === "number",
    );
  } catch {
    return [];
  }
}

export function relayedSubagentMessagesStorageKey(threadId: string): string {
  return `t3code:relayed-subagent-messages:${threadId}`;
}

/** "7:42 PM" today, "Oct 27, 7:42 PM" before, in the device's timezone. */
export function formatRelayedSentAt(sentAt: number, now: number): string {
  // @effect-diagnostics-next-line globalDate:off -- Locale formatting at the shared client presentation boundary.
  const sent = new Date(sentAt);
  // @effect-diagnostics-next-line globalDate:off -- Same calendar day on the device.
  return sent.toDateString() === new Date(now).toDateString()
    ? sent.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : sent.toLocaleString([], {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
}

export function deriveThreadPendingBackgroundTasks(
  projection: OrchestrationV2ThreadProjection,
  latestRun = presentedLatestRun(projection),
) {
  return derivePendingBackgroundWork({
    latestRun,
    providerThreads: projection.providerThreads,
    turnItems: projection.turnItems,
    activeProviderThreadId: projection.thread.activeProviderThreadId,
    runs: projection.runs,
    subagents: projection.subagents,
    pullRequests: projection.thread.pullRequests,
  });
}

export function deriveThreadRuntime(
  projection: OrchestrationV2ThreadProjection,
  pendingBackgroundTasks?: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
): ThreadRuntimeSummary | null {
  const providerSession = projection.providerSessions.findLast(
    (session) => session.providerInstanceId === projection.thread.providerInstanceId,
  );
  const usageLimitedRun = presentedUsageLimitRun(projection);
  const latestRunProjection = presentedLatestRun(projection);
  const activityRun = deriveThreadActivityRun(projection);
  const liveActivityRun = latestMatchingRun(projection, (run) =>
    ACTIVITY_RUN_STATUSES.has(run.status),
  );
  // Same rule as the shell runtime: only background work that holds the
  // completion parks the thread at idle; a dev server left running does not.
  const backgroundWorkHoldsRun = backgroundWorkHoldsCompletion(
    pendingBackgroundTasks ?? deriveThreadPendingBackgroundTasks(projection, latestRunProjection),
  );
  // A pull request watch can hold a thread that never ran.
  if (
    latestRunProjection === null &&
    projection.thread.activeProviderThreadId === null &&
    !backgroundWorkHoldsRun
  ) {
    return null;
  }
  const activeRunId =
    latestMatchingRun(projection, (run) => INTERRUPTIBLE_RUN_STATUSES.has(run.status))?.id ?? null;
  const failureItem = latestRootProviderFailureItem(latestRunProjection, projection.turnItems);
  const sessionError = providerSession?.lastError ?? null;
  const parkAtIdle =
    usageLimitedRun === null && backgroundWorkHoldsRun && latestRunProjection?.status !== "failed";
  return {
    status: usageLimitedRun ? "failed" : parkAtIdle ? "idle" : (activityRun?.status ?? "idle"),
    activeRunId,
    ...(parkAtIdle && activeRunId !== null ? { waitingOnBackgroundWork: true as const } : {}),
    activityStartedAt:
      parkAtIdle || liveActivityRun === null
        ? null
        : DateTime.formatIso(orchestrationV2RunWorkStartedAt(liveActivityRun)),
    providerInstanceId: projection.thread.providerInstanceId,
    providerName: providerSession?.driver ?? null,
    ...threadErrorSummary(failureItem?.failure ?? null, sessionError),
    lastErrorSource: threadErrorSource(failureItem, sessionError, projection),
    updatedAt: DateTime.formatIso(projection.updatedAt),
  };
}

const isoOrEmpty = (at: DateTime.Utc | null) => (at === null ? "" : DateTime.formatIso(at));

/**
 * A session error belongs to the latest ended run, as that run's failure when the text matches.
 * Session timestamps are not used: providers rewrite them on unrelated updates.
 */
function threadErrorSource(
  failureItem: ReturnType<typeof latestRootProviderFailureItem>,
  sessionError: string | null,
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems">,
): string | null {
  const itemSource = (item: NonNullable<typeof failureItem>) =>
    `${item.id}@${isoOrEmpty(item.completedAt)}`;
  if (
    failureItem !== null &&
    (sessionError === null || sessionError === failureItem.failure.message)
  ) {
    return itemSource(failureItem);
  }
  if (sessionError === null) return null;
  let ended: OrchestrationV2ThreadProjection["runs"][number] | null = null;
  for (const run of projection.runs) {
    if (run.status !== "failed" && run.status !== "completed") continue;
    if (ended === null || run.ordinal > ended.ordinal) ended = run;
  }
  if (ended === null) return null;
  const endedFailure =
    failureItem?.runId === ended.id
      ? failureItem
      : latestRootProviderFailureItem(ended, projection.turnItems);
  return endedFailure?.failure.message === sessionError
    ? itemSource(endedFailure)
    : `${ended.id}@${isoOrEmpty(ended.completedAt)}`;
}

/**
 * The run Stop ends: the latest one at work. Stop reply (`keepHelpers`) leaves alone a run that
 * only waits for its helpers or for the provider's retry.
 */
export function runToStop(
  runs: ReadonlyArray<OrchestrationV2Run>,
  keepHelpers: boolean,
): OrchestrationV2Run | undefined {
  return runs.findLast(
    (run) =>
      run.status === "preparing" ||
      run.status === "starting" ||
      run.status === "running" ||
      (!keepHelpers &&
        (run.status === "waiting" || run.automaticProviderRetry?.status === "scheduled")),
  );
}

export function threadRuntimeHasInterruptibleRun(
  runtime: ThreadRuntimeSummary | null | undefined,
): boolean {
  return (
    threadRuntimeIsActive(runtime) &&
    runtime?.activeRunId !== null &&
    runtime?.activeRunId !== undefined
  );
}

type BackgroundWorkKind = OrchestrationV2PendingBackgroundTask["kind"] | "timer";

// `order` groups work the way a reader thinks about it: agents first, loose tasks last.
const BACKGROUND_WORK_KINDS: Record<
  BackgroundWorkKind,
  { readonly order: number; readonly singular: string; readonly plural: string }
> = {
  subagent: { order: 0, singular: "subagent", plural: "subagents" },
  timer: { order: 1, singular: "timer", plural: "timers" },
  command: { order: 2, singular: "command", plural: "commands" },
  monitor: { order: 3, singular: "monitor", plural: "monitors" },
  background_task: { order: 4, singular: "background task", plural: "background tasks" },
};

export interface PendingBackgroundWorkItem {
  readonly taskId: string;
  readonly kind: BackgroundWorkKind;
  /** The work's name, or its noun when the provider gave none. */
  readonly label: string;
  /** A subagent's own thread, when it has one. */
  readonly childThreadId: ThreadId | undefined;
  readonly wakeTime?: string;
  readonly usageLimitPause?: Extract<
    OrchestrationV2PendingBackgroundTask,
    { kind: "subagent" }
  >["usageLimitPause"];
  readonly held?: { readonly runId: RunId; readonly since: string };
}

export interface PendingBackgroundWorkPresentation {
  /**
   * "Waiting on subagent Review src/math.ts", "Waiting on 2 subagents and 1 command",
   * or "Running: Start the dev server" when only commands remain. While the lead
   * works it is not waiting: "Subagent Review src/math.ts running", "2 subagents running".
   */
  readonly title: string;
  readonly items: ReadonlyArray<PendingBackgroundWorkItem>;
  /**
   * True when the work will wake the agent.
   */
  readonly waiting: boolean;
  /** False when every outstanding item is held. */
  readonly running: boolean;
}

function joinWithAnd(parts: ReadonlyArray<string>): string {
  if (parts.length <= 1) return parts.join("");
  return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
}

/** A held message's queued date is stable, so it needs no ticking clock. */
export function formatPendingBackgroundWorkItem(
  item: PendingBackgroundWorkItem,
  formatClockTime?: ClockTimeFormatter,
): string {
  if (item.usageLimitPause !== undefined)
    return `${item.label} · ${subagentUsageLimitStatusLine(item.usageLimitPause, formatClockTime)}`;
  if (item.held === undefined) return item.label;
  // @effect-diagnostics-next-line globalDate:off -- Locale formatting at the client presentation boundary.
  const date = new Date(item.held.since).toLocaleDateString([], {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
  return `Held: ${item.label} · since ${date}`;
}

/**
 * Names what a thread's background work still runs, grouped by kind, for the
 * composer strip. `leadWorking` is true while the thread's own agent works.
 */
export function presentPendingBackgroundWork(
  tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
  options?: {
    readonly leadWorking?: boolean;
    readonly timeZone?: string;
    readonly formatClockTime?: ClockTimeFormatter;
  },
): PendingBackgroundWorkPresentation | null {
  const leadWorking = options?.leadWorking === true;
  if (tasks.length === 0) return null;
  const runningTasks = tasks.filter(
    (task) =>
      task.kind !== "subagent" || (task.held === undefined && task.usageLimitPause === undefined),
  );
  const pausedCount = tasks.filter(
    (task) => task.kind === "subagent" && task.usageLimitPause !== undefined,
  ).length;
  const running = runningTasks.length > 0;
  const waiting = backgroundWorkHoldsCompletion(runningTasks);
  const items = tasks
    .map((task): PendingBackgroundWorkItem => {
      const wakeAt = task.kind === "background_task" ? task.wakeAt : undefined;
      const wakeAtMs = wakeAt === undefined ? NaN : Date.parse(wakeAt);
      const wakeTime = Number.isFinite(wakeAtMs)
        ? formatComingTime(
            wakeAtMs,
            // @effect-diagnostics-next-line globalDate:off -- Only names the day, so it needs no ticking clock.
            Date.now(),
            new Intl.DateTimeFormat(undefined, {
              hour: "numeric",
              minute: "2-digit",
              hour12: true,
              timeZone: options?.timeZone,
            }).format,
            options?.timeZone,
          )
        : undefined;
      const kind = wakeTime === undefined ? task.kind : "timer";
      const description = task.description?.trim();
      const label =
        task.kind === "subagent" && description !== undefined
          ? formatSubagentDisplayTitle(description).trim()
          : description;
      return {
        taskId: task.taskId,
        kind,
        label:
          wakeTime !== undefined
            ? `Timer · ${wakeTime}`
            : label === undefined || label.length === 0
              ? BACKGROUND_WORK_KINDS[task.kind].singular
              : label,
        ...(wakeTime === undefined ? {} : { wakeTime }),
        childThreadId: task.kind === "subagent" ? task.childThreadId : undefined,
        ...(task.kind === "subagent" && task.held !== undefined ? { held: task.held } : {}),
        ...(task.kind === "subagent" && task.usageLimitPause !== undefined
          ? { usageLimitPause: task.usageLimitPause }
          : {}),
      };
    })
    // `map` returned a new array; Hermes has no `toSorted`.
    .sort(
      (left, right) =>
        BACKGROUND_WORK_KINDS[left.kind].order - BACKGROUND_WORK_KINDS[right.kind].order,
    );
  const [only] = items;
  if (items.length === 1 && only !== undefined) {
    if (only.taskId === DELEGATED_COMPLETION_TASK_ID)
      return { title: only.label, items, waiting, running };
    if (only.held !== undefined || only.usageLimitPause !== undefined)
      return {
        title: formatPendingBackgroundWorkItem(only, options?.formatClockTime),
        items,
        waiting,
        running,
      };
    if (only.wakeTime !== undefined) {
      const title = leadWorking ? "1 timer running" : "Waiting on a timer";
      return { title: `${title} · ${only.wakeTime}`, items, waiting, running };
    }
    const task = tasks[0];
    if (task?.kind === "command" && task.wakesAgent === true) {
      const title = leadWorking
        ? "1 background command running"
        : "Waiting on 1 background command";
      return {
        title: only.label === "command" ? title : `${title} · ${only.label}`,
        items,
        waiting,
        running,
      };
    }
    const noun = BACKGROUND_WORK_KINDS[only.kind].singular;
    const named = only.label !== noun;
    const title = waiting
      ? only.kind === "monitor" && named
        ? only.label
        : leadWorking
          ? named
            ? `${noun.charAt(0).toUpperCase()}${noun.slice(1)} ${only.label} running`
            : `1 ${noun} running`
          : named
            ? `Waiting on ${noun} ${only.label}`
            : `Waiting on a ${noun}`
      : named
        ? `Running: ${only.label}`
        : `Running a ${noun}`;
    return { title, items, waiting, running };
  }
  const counts = new Map<BackgroundWorkKind, number>();
  for (const item of items) {
    if (item.held === undefined && item.usageLimitPause === undefined)
      counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
  }
  const groups = Array.from(counts, ([kind, count]) => {
    const { singular, plural } = BACKGROUND_WORK_KINDS[kind];
    return `${count} ${count === 1 ? singular : plural}`;
  });
  const heldCount = items.length - runningTasks.length - pausedCount;
  const held = heldCount > 0 ? ` · ${heldCount} held` : "";
  const paused =
    pausedCount > 0 ? `${pausedCount} ${pausedCount === 1 ? "subagent" : "subagents"} paused` : "";
  const title = running
    ? waiting && leadWorking
      ? `${joinWithAnd(groups)} running${held}`
      : `${waiting ? "Waiting on" : "Running"} ${joinWithAnd(groups)}${held}`
    : heldCount > 0
      ? `Held: ${heldCount} ${heldCount === 1 ? "message" : "messages"}`
      : "";
  return { title: [title, paused].filter(Boolean).join(" · "), items, waiting, running };
}

/**
 * Full test suites and builds stay silent for an hour or more, so only a much longer
 * silence is worth an amber line.
 */
const QUIET_COMMAND_MINUTES = 120;

export function antigravityCommandWaitMinutes(
  quietSince: string | undefined,
  nowMs: number,
): number | null {
  if (quietSince === undefined) return null;
  const minutes = Math.floor((nowMs - Date.parse(quietSince)) / 60_000);
  return minutes >= QUIET_COMMAND_MINUTES ? minutes : null;
}

export function antigravityCommandWaitMessage(minutes: number): string {
  return `A command has had no output for ${formatDuration(minutes * 60_000)}. It may be stuck.`;
}

/** The same wait as a chat row's status line. */
export function antigravityCommandWaitLine(minutes: number): string {
  return `Command quiet for ${formatDuration(minutes * 60_000)}`;
}

// A monitor's name is often an instruction ("Watch build and wake me ...").
// Keep the subject on the row. The monitor sheet keeps the complete name.
function monitorSubject(description: string, maxLength: number) {
  const subject =
    description
      .replace(/^(?:watch(?:ing)?|monitor(?:ing)?)(?:\s+|:\s*)/iu, "")
      .replace(/(?:,?\s+(?:and |then )?(?:wake (?:me|the agent)|notify me|report back)\b).*$/iu, "")
      .replace(/\s+\(read[- ]only\)$/iu, "")
      .trim() || description;
  if (subject.length <= maxLength) return subject;
  // Never end on the first half of an emoji.
  return (
    subject
      .slice(0, maxLength - 1)
      .replace(/[\uD800-\uDBFF]$/u, "")
      .trimEnd() + "…"
  );
}

/** A monitor's name describes what to watch. Only its notification reports a result. */
export function monitorReport(
  task: Extract<OrchestrationV2PendingBackgroundTask, { kind: "monitor" }>,
) {
  const description = task.description?.trim() || "monitor";
  const prefix = `${description}:`;
  const raw = task.lastEventSummary?.trim() ?? "";
  // An older server sends a JSON log line as it is.
  const summary = plainLogLine(raw.startsWith(prefix) ? raw.slice(prefix.length).trim() : raw);
  return { subject: monitorSubject(description, summary ? 22 : 48), summary };
}

/** A server attaches the sibling counts once per launch group. A held message is waiting for a
 * decision and isn't a running subagent; `heldLine` names it once nothing else goes on. */
export function activeSubagentProgress(
  tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
  formatClockTime?: ClockTimeFormatter,
  phases?: ReadonlyMap<EnvironmentId, EnvironmentConnectionPhase>,
) {
  const pauses: OrchestrationV2UsageLimitPause[] = [];
  let running = 0;
  let unreachable = 0;
  let held = 0;
  let done = 0;
  let failed = 0;
  let stopped = 0;
  let oldest: string | undefined;
  for (const task of tasks) {
    if (task.kind !== "subagent") continue;
    if (task.held) {
      held++;
      continue;
    }
    if (task.usageLimitPause) {
      pauses.push(task.usageLimitPause);
      continue;
    }
    done += task.finishedSiblingCount ?? 0;
    failed += task.failedSiblingCount ?? 0;
    stopped += task.stoppedSiblingCount ?? 0;
    if (task.remoteEnvironmentId && connectionWorkStatus(phases?.get(task.remoteEnvironmentId))) {
      unreachable++;
      continue;
    }
    running++;
    if (task.startedAt && (!oldest || task.startedAt < oldest)) oldest = task.startedAt;
  }
  const issues = [failed && `${failed} failed`, stopped && `${stopped} stopped`]
    .filter(Boolean)
    .join(" · ");
  const outcomes = [done && `${done} done`, issues].filter(Boolean).join(" · ");
  const pausedLine = pausedSubagentsLine(pauses, running > 0 ? "" : "subagent", formatClockTime);
  const heldLine =
    held > 0 && running === 0 && pausedLine === null
      ? `${held} ${held === 1 ? "message" : "messages"} held`
      : null;
  return {
    running,
    unreachable,
    done,
    oldest,
    issues,
    outcomes,
    paused: pauses.length,
    pausedLine,
    heldLine,
  };
}

/**
 * Compact progress for an idle lead. Its team comes first: how many still run, or failed, says
 * more about the chat than the last line of a log. The id connects the line to live monitor output.
 */
export function waitingChatProgress(
  tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
  nowMs: number,
  formatClockTime?: ClockTimeFormatter,
  phases?: ReadonlyMap<EnvironmentId, EnvironmentConnectionPhase>,
) {
  const age = (at: string | undefined) => {
    const elapsed = at ? nowMs - Date.parse(at) : NaN;
    if (!Number.isFinite(elapsed)) return "";
    const minutes = Math.max(0, Math.floor(elapsed / 60_000));
    if (minutes < 60) return `${minutes}m`;
    if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
    return `${Math.floor(minutes / 1440)}d`;
  };
  let monitor: Extract<OrchestrationV2PendingBackgroundTask, { kind: "monitor" }> | undefined;
  for (const task of tasks) {
    if (
      task.kind === "monitor" &&
      (!monitor || (task.lastEventAt ?? "") > (monitor.lastEventAt ?? ""))
    )
      monitor = task;
  }
  const { running, unreachable, done, oldest, issues, outcomes, paused, pausedLine, heldLine } =
    activeSubagentProgress(tasks, formatClockTime, phases);
  if (!running && !unreachable && !paused && !heldLine && !monitor) return null;
  const oldestAge = age(oldest);
  const elapsed = oldestAge === "0m" ? "" : oldestAge;
  const active = `${running} ${running === 1 ? "subagent" : "subagents"} running`;
  // The team in a few words, for a narrow row that adds `elapsed` itself.
  const away = unreachable
    ? `${unreachable}${running ? "" : unreachable === 1 ? " subagent" : " subagents"} unreachable`
    : null;
  const label =
    !running && !away
      ? paused
        ? `${paused} ${paused === 1 ? "subagent" : "subagents"} paused`
        : heldLine
      : issues || paused || away
        ? [issues, away, paused && `${paused} paused`, running && `${running} running`]
            .filter(Boolean)
            .join(" · ")
        : done
          ? `${done}/${running + done} subagents done`
          : active;
  const duration = elapsed ? ` · ${running > 1 ? "longest " : ""}${elapsed}` : "";
  const team =
    !running && !away
      ? (pausedLine ?? heldLine)
      : issues || paused || away
        ? [outcomes, away, running && active + duration, pausedLine, heldLine]
            .filter(Boolean)
            .join(" · ")
        : label + duration;
  let detail = "";
  let watching: string | null = null;
  if (monitor) {
    const { subject, summary } = monitorReport(monitor);
    const since = age(monitor.lastEventAt);
    detail =
      summary && since ? `${summary} · ${since === "0m" ? "just now" : `${since} ago`}` : summary;
    watching = `Watching ${subject}${detail ? ` · ${detail}` : ""}`;
  }
  return {
    taskId: monitor?.taskId ?? null,
    detail,
    label,
    elapsed,
    team,
    watching,
    line: [team, watching].filter((part) => part !== null).join(" · "),
  };
}

/** Timer and wake-command labels also fit the thread row's compact status. */
export function presentBackgroundWaitInThreadRow(
  tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
): string | null {
  if (
    !tasks.some(
      (task) =>
        (task.kind === "background_task" && task.wakeAt !== undefined) ||
        (task.kind === "command" && task.wakesAgent === true),
    )
  )
    return null;
  return presentPendingBackgroundWork(tasks)?.title ?? null;
}

export interface ProviderGoalPresentation {
  /** "Pursuing goal", "Goal paused", "Goal complete"... */
  readonly title: string;
  readonly objective: string;
  /** "12k / 50k tokens · 4m" for Codex, "2 checks" for Claude; null when nothing is reported. */
  readonly usage: string | null;
  /** All but Claude stop a goal short of done, and only a stopped goal can resume. */
  readonly canResume: boolean;
}

const PROVIDER_GOAL_TITLES: Record<OrchestrationV2ProviderGoal["status"], string> = {
  active: "Pursuing goal",
  paused: "Goal paused",
  blocked: "Goal blocked",
  usage_limited: "Goal hit a usage limit",
  budget_limited: "Goal reached its token budget",
  complete: "Goal complete",
};

function formatGoalTokens(tokens: number): string {
  if (tokens < 1_000) return `${tokens}`;
  // Anything from 999,500 rounds to 1000k, so it belongs to the next unit.
  if (tokens < 999_500) return `${Math.round(tokens / 1_000)}k`;
  return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, "")}m`;
}

/**
 * Status line for a native `/goal`, shared by the web composer row and mobile.
 * An active goal on an idle thread (Claude after Stop) is set, not pursued.
 */
export function presentProviderGoal(
  goal: OrchestrationV2ProviderGoal,
  working: boolean,
): ProviderGoalPresentation {
  const usage: Array<string> = [];
  if (goal.tokensUsed !== undefined && goal.tokensUsed > 0) {
    usage.push(
      goal.tokenBudget == null
        ? `${formatGoalTokens(goal.tokensUsed)} tokens`
        : `${formatGoalTokens(goal.tokensUsed)} / ${formatGoalTokens(goal.tokenBudget)} tokens`,
    );
  }
  if (goal.timeUsedSeconds !== undefined && goal.timeUsedSeconds >= 60) {
    usage.push(formatDuration(goal.timeUsedSeconds * 1_000));
  }
  if (goal.checks !== undefined && goal.checks > 0) {
    usage.push(`${goal.checks} ${goal.checks === 1 ? "check" : "checks"}`);
  }
  return {
    title: goal.status === "active" && !working ? "Goal set" : PROVIDER_GOAL_TITLES[goal.status],
    objective: goal.objective,
    usage: usage.length === 0 ? null : usage.join(" · "),
    canResume: goal.status !== "active" && goal.status !== "complete",
  };
}

/** The thread a notification row opens: that of the one subagent or delegated task it reports. */
export function notificationChildThreadId(
  source: OrchestrationV2NotificationSource,
): ThreadId | undefined {
  switch (source.kind) {
    case "subagent":
    case "delegated_task":
      return source.childThreadId;
    case "command":
    case "monitor":
    case "background_task":
    case "system":
      return undefined;
    default:
      source satisfies never;
      return undefined;
  }
}

/** Delegated notifications identify a task even when several tasks share a child thread. */
export function notificationSubagent<
  A extends { readonly id: string; readonly childThreadId: ThreadId | null },
>(agents: ReadonlyArray<A>, source: OrchestrationV2NotificationSource): A | undefined {
  if (source.kind === "delegated_task") {
    return source.taskIds.length === 1
      ? agents.find((agent) => agent.id === source.taskIds[0])
      : undefined;
  }
  const threadId = notificationChildThreadId(source);
  return threadId === undefined
    ? undefined
    : agents.find((agent) => agent.childThreadId === threadId);
}

/**
 * Options a pick keeps when it only changes the account: the same model on another account of
 * the same harness keeps the chat's effort and speed. Each account still
 * remembers its own options per model, but those are for picking the model, not for moving a
 * chat between accounts. Undefined means "no carry-over".
 */
export function optionsKeptOnAccountSwitch(input: {
  readonly current: Pick<ModelSelection, "instanceId" | "model" | "options"> | null | undefined;
  readonly currentDriver: string | null | undefined;
  readonly nextInstanceId: string;
  readonly nextDriver: string | null | undefined;
  readonly nextModel: string;
}): ModelSelection["options"] | undefined {
  const { current } = input;
  if (current == null || current.instanceId === input.nextInstanceId) return undefined;
  if (current.model !== input.nextModel) return undefined;
  if (input.currentDriver == null || input.currentDriver !== input.nextDriver) return undefined;
  return current.options ?? [];
}
