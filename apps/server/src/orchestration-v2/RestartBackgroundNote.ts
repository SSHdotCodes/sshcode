import { MessageId, type RunId } from "@t3tools/contracts";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProviderTurn,
  OrchestrationV2RestartCancelledBackgroundWork,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { isSlashCommand } from "@t3tools/provider-core/server/orchestrationInstructions";
import { truncateWorkLabel } from "@t3tools/provider-core/server/notification";
import { latestExecutedRun, runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import { isProviderStartedTurn } from "./NotificationMailbox.ts";

export const restartContinuationMessageId = (sourceRunId: RunId) =>
  MessageId.make(`message:restart-continuation:${sourceRunId}`);

type Work = OrchestrationV2RestartCancelledBackgroundWork;
type Attempt = Pick<OrchestrationV2RunAttempt, "id" | "runId">;

export const onlyProviderExitLoss = (work: ReadonlyArray<Work>) =>
  work.length > 0 && work.every((entry) => entry.providerExited);

const MAX_LABEL_LENGTH = 160;

function compactLabel(value: unknown, maxLength = MAX_LABEL_LENGTH): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replaceAll(/\s+/g, " ").trim();
  if (text.length === 0) return undefined;
  return truncateWorkLabel(text, maxLength);
}

function labelWithId(name: unknown, fallback: string, suffix: string): string {
  const budget = MAX_LABEL_LENGTH - suffix.length;
  if (budget < 2) return compactLabel(`${fallback}${suffix}`) ?? fallback;
  return `${compactLabel(name, budget) ?? truncateWorkLabel(fallback, budget)}${suffix}`;
}

/** Describes a background-capable turn item that restart recovery cancels. */
export function cancelledTurnItemWork(
  item: OrchestrationV2TurnItem,
  resumeId?: string,
): Work | undefined {
  switch (item.type) {
    case "subagent": {
      const nativeId =
        item.origin === "provider_native" ? (resumeId ?? item.nativeItemRef?.nativeId) : undefined;
      return {
        kind: "subagent",
        label: labelWithId(
          compactLabel(item.title) === undefined ? item.prompt : item.title,
          "subagent",
          nativeId === undefined ? "" : ` (id ${nativeId})`,
        ),
        id: item.id,
      };
    }
    case "command_execution":
      return {
        kind: item.monitor === true ? "monitor" : "shell",
        ...(item.wakesAgent ? { wakesAgent: true } : {}),
        label: compactLabel(item.input) ?? compactLabel(item.title) ?? "background command",
        id: item.id,
      };
    case "dynamic_tool": {
      const monitor =
        item.input !== null &&
        typeof item.input === "object" &&
        Reflect.get(item.input, "persistent") === true;
      return {
        kind: monitor ? "monitor" : "task",
        label: compactLabel(item.title) ?? compactLabel(item.toolName) ?? "background tool",
        id: item.id,
      };
    }
    default:
      return undefined;
  }
}

/**
 * The provider thread waiting on an item's work. A native subagent can run on
 * its own child provider thread (Codex), but the turn that started it awaits it.
 */
export function awaitingProviderThreadId(
  item: OrchestrationV2TurnItem,
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "providerThreadId">>,
): OrchestrationV2Run["providerThreadId"] | undefined {
  if (
    item.providerThreadId != null &&
    !(item.type === "subagent" && item.origin === "provider_native")
  ) {
    return item.providerThreadId;
  }
  return runs.find((run) => run.id === item.runId)?.providerThreadId ?? item.providerThreadId;
}

function restartWorkKind(task: OrchestrationV2PendingBackgroundTask): Work["kind"] {
  switch (task.kind) {
    case "command":
      return "shell";
    case "subagent":
      return "subagent";
    case "monitor":
      return "monitor";
    case "background_task":
      return "task";
    default:
      task satisfies never;
      return "task";
  }
}

/** Describes a provider-reported background task (the provider-thread roster). */
export function cancelledRosterTaskWork(
  task: OrchestrationV2PendingBackgroundTask,
  kept = false,
): Work {
  // A kept shell is identified by its own task id, even after its parent agent has ended.
  if (!kept && task.parentTaskId !== undefined) {
    return {
      kind: "subagent",
      label: labelWithId(task.description, "background task", ` (subagent ${task.parentTaskId})`),
      id: task.parentTaskId,
    };
  }
  const kind = restartWorkKind(task);
  const description = task.description?.trim();
  return {
    kind,
    label:
      compactLabel(description ? `${description} (id ${task.taskId})` : task.taskId) ??
      "background task",
    id: task.taskId,
    ...(task.kind === "command" && task.wakesAgent ? { wakesAgent: true } : {}),
  };
}

const MAX_NOTE_ENTRIES = 10;
/** From here on, running a command again costs enough to say how to protect it. */
const LONG_COMMAND_SECONDS = 10 * 60;

const listed = <A>(entries: ReadonlyArray<A>, line: (entry: A) => string) => {
  const omitted = entries.length - MAX_NOTE_ENTRIES;
  return [
    ...entries.slice(0, MAX_NOTE_ENTRIES).map((entry) => `- ${line(entry)}`),
    ...(omitted > 0 ? [`- and ${omitted} more`] : []),
  ];
};

const ranFor = (seconds: number | undefined) => {
  if (seconds === undefined || seconds < 60) return "";
  const minutes = Math.floor(seconds / 60);
  return ` (ran ${minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`})`;
};

/** A durable job of the chat that runs on: its own, or a command this restart kept. */
export interface RunningJob {
  readonly monitorId: string;
  readonly description: string;
  readonly logPath?: string | undefined;
}

function runningJobsNote(
  jobs: ReadonlyArray<RunningJob>,
  recorded: ReadonlyArray<Work>,
): ReadonlyArray<string> {
  if (jobs.length === 0) return [];
  if (jobs.length > MAX_NOTE_ENTRIES) {
    const kept = new Set(recorded.map((entry) => entry.monitorId));
    jobs = [...jobs].sort((a, b) => Number(kept.has(b.monitorId)) - Number(kept.has(a.monitorId)));
  }
  return [
    "Still running. Don't start these again; each wakes you when it ends:",
    ...listed(
      jobs,
      ({ monitorId, description, logPath }) =>
        `${compactLabel(description) ?? "job"} (${[monitorId, logPath].filter(Boolean).join(", ")})`,
    ),
    ...(jobs.length > MAX_NOTE_ENTRIES
      ? ["Check monitor_list before starting anything again."]
      : []),
  ];
}

/**
 * Provider-facing text for work the model still expects to hear back from.
 * Bounded (entries and label length) so it cannot crowd out the turn's context.
 */
export function restartCancelledBackgroundWorkNote(
  recorded: ReadonlyArray<Work>,
  accountMove = false,
  jobs: ReadonlyArray<RunningJob> = [],
): string {
  const work = recorded.filter((entry) => entry.monitorId === undefined);
  if (work.length === 0) return runningJobsNote(jobs, recorded).join("\n");
  return [
    accountMove
      ? "The account changed and this background work was interrupted before it finished. It will not report back:"
      : onlyProviderExitLoss(work)
        ? "The provider exited. This work stopped and won't report back."
        : "SSHCode restarted and stopped this work. Resume or restart what you need and wait for results.",
    ...listed(work, (entry) => `${entry.kind}: ${entry.label}${ranFor(entry.ranSeconds)}`),
    ...(work.some((entry) => (entry.ranSeconds ?? 0) >= LONG_COMMAND_SECONDS)
      ? ["Start a long command again with monitor_start and durable:true: restarts don't stop it."]
      : []),
    ...runningJobsNote(jobs, recorded),
  ].join("\n");
}

type ProviderTurnState = Pick<
  OrchestrationV2ProviderTurn,
  "runAttemptId" | "providerThreadId" | "status"
>;

/**
 * A provider thread's latest started run: the last turn that provider saw.
 * Restart recovery records the thread's cancelled background work on it, and
 * the next run on the same provider thread delivers it with its input.
 */
export function latestStartedRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
  providerThreadId: OrchestrationV2Run["providerThreadId"],
) {
  return latestExecutedRun(
    runs.filter((run) => run.providerThreadId === providerThreadId && run.status !== "rolled_back"),
  );
}

/**
 * A run whose turn had settled before the restart cancelled its background
 * work. Continuing it prompts the provider with the note. A run cut mid-turn
 * instead resumes that turn, which Codex does natively without a prompt.
 */
export function isRestartNoteSource(
  source: Pick<OrchestrationV2Run, "status" | "activeAttemptId" | "restartCancelledBackgroundWork">,
  providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "status">>,
): boolean {
  return (
    // A failed or interrupted run is never continued. Recovery cancels a
    // waiting run it cannot checkpoint, so a cancelled one still qualifies.
    (source.status === "completed" ||
      source.status === "waiting" ||
      source.status === "cancelled") &&
    (source.restartCancelledBackgroundWork?.length ?? 0) > 0 &&
    !providerTurns.some(
      (turn) =>
        turn.runAttemptId === source.activeAttemptId &&
        (turn.status === "cancelled" || turn.status === "failed"),
    )
  );
}

/**
 * Work an agent ends its turn to wait for: a monitor, a subagent, or a
 * background task. A restart that cancels it wakes the settled turn, because
 * nothing else will. A shell usually does not: most are dev servers that
 * nobody waits on, so their note waits for the next user message. A shell
 * whose exit wakes the agent anyway (`wakesAgent`) is awaited.
 */
export function isAwaitedWork(work: Pick<Work, "kind" | "wakesAgent" | "monitorId">): boolean {
  // One that goes on wakes the agent itself, when it ends.
  if (work.monitorId !== undefined) return false;
  return work.kind !== "shell" || work.wakesAgent === true;
}

/**
 * Drivers whose agent is woken when any of its background commands ends.
 * Claude Code reports every background Bash exit to the agent, so a Claude
 * agent that ended its turn with one running was waiting on it.
 */
const SHELL_EXIT_WAKES_AGENT_DRIVERS: ReadonlySet<string> = new Set(["claudeAgent"]);

/** Marks a cancelled shell that its driver would have woken the agent for. */
export function withDriverShellWake(work: Work, driver: string | null | undefined): Work {
  return work.kind === "shell" &&
    driver != null &&
    SHELL_EXIT_WAKES_AGENT_DRIVERS.has(driver) &&
    work.wakesAgent !== true
    ? { ...work, wakesAgent: true }
    : work;
}

/** Whether the end of this roster work starts the agent's next turn by itself. */
export function rosterTaskWakesAgent(
  task: OrchestrationV2PendingBackgroundTask,
  driver: string | null | undefined,
): boolean {
  return isAwaitedWork(withDriverShellWake(cancelledRosterTaskWork(task), driver));
}

/**
 * A run's status as its waiter should read it: a delegating parent,
 * `task_status`, or `t3_thread_wait`. A turn that ended to wait on work the
 * restart then cancelled did not finish, so it is "interrupted", not
 * "completed", and its last message is not a final result.
 */
export function runOutcome(
  run: Pick<OrchestrationV2Run, "status" | "restartCancelledBackgroundWork">,
): OrchestrationV2Run["status"] {
  return (run.status === "completed" || run.status === "cancelled") &&
    (run.restartCancelledBackgroundWork ?? []).some(isAwaitedWork)
    ? "interrupted"
    : run.status;
}

/**
 * Whether a restart continuation may prompt from `source`: a turn the restart
 * cut mid-way, or a settled turn that lost awaited work in the restart.
 */
export function isRestartContinuationSource(
  source: Pick<OrchestrationV2Run, "status" | "activeAttemptId" | "restartCancelledBackgroundWork">,
  providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "status">>,
): boolean {
  return isRestartNoteSource(source, providerTurns)
    ? (source.restartCancelledBackgroundWork ?? []).some(isAwaitedWork)
    : source.status === "cancelled";
}

/**
 * The note a restart continuation of `source` carries, and whether the turn it
 * continues had settled (the note is then the whole prompt). A continuation cut
 * before its provider turn completed may not have delivered its own note:
 * adapters can announce a running turn before accepting the prompt. Carry the
 * note forward until a completed turn proves delivery.
 */
export function restartContinuationNote(
  source: OrchestrationV2Run,
  runs: ReadonlyArray<OrchestrationV2Run>,
  providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "status">>,
  attempts: ReadonlyArray<Attempt>,
): { readonly work: ReadonlyArray<Work>; readonly settled: boolean } {
  const completedAttempts = new Set(
    providerTurns.filter((turn) => turn.status === "completed").map((turn) => turn.runAttemptId),
  );
  const completedRuns = new Set(
    attempts.filter((attempt) => completedAttempts.has(attempt.id)).map((attempt) => attempt.runId),
  );
  let current = source;
  let work = current.restartCancelledBackgroundWork ?? [];
  const visited = new Set([current.id]);
  while (
    current.restartContinuationOfRunId !== undefined &&
    !completedRuns.has(current.id) &&
    !(current.activeAttemptId !== null && completedAttempts.has(current.activeAttemptId))
  ) {
    const previous = runs.find((candidate) => candidate.id === current.restartContinuationOfRunId);
    if (previous === undefined || visited.has(previous.id)) break;
    visited.add(previous.id);
    current = previous;
    work = mergeRestartCancelledBackgroundWork(current.restartCancelledBackgroundWork ?? [], work);
  }
  return { work, settled: isRestartNoteSource(current, providerTurns) };
}

/**
 * A restart continuation prompted with the note rather than a native resume.
 * A turn cut mid-way that lost background work is prompted too, so the note
 * is delivered with it; only a continuation without a note resumes natively.
 */
export function isRestartNoteContinuation(
  run: Pick<OrchestrationV2Run, "restartContinuationOfRunId">,
  runs: ReadonlyArray<OrchestrationV2Run>,
  providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId" | "status">>,
  attempts: ReadonlyArray<Attempt>,
): boolean {
  const source =
    run.restartContinuationOfRunId === undefined
      ? undefined
      : runs.find((candidate) => candidate.id === run.restartContinuationOfRunId);
  return (
    source !== undefined &&
    restartContinuationNote(source, runs, providerTurns, attempts).work.length > 0
  );
}

/**
 * The messages nothing told once went along with: a command reaches the agent as typed, and the
 * text of a turn the agent began itself never reaches it.
 */
export const messageIdsWithoutNotes = (
  messages: ReadonlyArray<OrchestrationV2ConversationMessage>,
): ReadonlySet<string> =>
  new Set(
    messages.flatMap((message) =>
      isProviderStartedTurn(message) ||
      (isSlashCommand(message.text) &&
        message.linkedPeer === undefined &&
        message.senderLabel === undefined)
        ? [message.id]
        : [],
    ),
  );

/**
 * Work cancelled by a restart that the run's provider thread has not been told
 * about yet. The note belongs to the provider thread that lost the work: turns
 * on another provider (after a switch) neither owe it nor deliver it. A later
 * completed turn on the same provider thread proves delivery, so the pending
 * set is derived rather than cleared. Commands,
 * turns the agent began itself and resumed turns carry no note, and a rolled-back run left native history, so
 * none of them counts as delivery. A note continuation's own prompt is the note.
 */
export function pendingRestartCancelledBackgroundWork(input: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly providerTurns: ReadonlyArray<ProviderTurnState>;
  readonly messageIdsWithoutNotes: ReadonlySet<string>;
  readonly run: Pick<
    OrchestrationV2Run,
    | "id"
    | "ordinal"
    | "completedAt"
    | "userMessageId"
    | "providerThreadId"
    | "restartContinuationOfRunId"
    | "activeAttemptId"
  >;
  /** Include earlier attempts: a steer replaces the attempt but not the run. */
  readonly attempts: ReadonlyArray<Attempt>;
}): ReadonlyArray<Work> {
  const tookNoNote = (run: typeof input.run) => input.messageIdsWithoutNotes.has(run.userMessageId);
  if (input.run.providerThreadId === null || tookNoNote(input.run)) return [];
  const providerThreadId = input.run.providerThreadId;
  const deliveredAttemptIds = new Set(
    input.providerTurns
      .filter((turn) => turn.providerThreadId === providerThreadId && turn.status === "completed")
      .map((turn) => turn.runAttemptId),
  );
  const sameThread = input.runs.filter((run) => run.providerThreadId === providerThreadId);
  const prompted = sameThread.filter(
    (candidate) =>
      candidate.id !== input.run.id &&
      candidate.activeAttemptId !== null &&
      candidate.status !== "rolled_back" &&
      (deliveredAttemptIds.has(candidate.activeAttemptId) ||
        input.attempts.some(
          (attempt) => attempt.runId === candidate.id && deliveredAttemptIds.has(attempt.id),
        )) &&
      !tookNoNote(candidate) &&
      (candidate.restartContinuationOfRunId === undefined ||
        isRestartNoteContinuation(candidate, input.runs, input.providerTurns, input.attempts)),
  );
  // A steer restarts this run on a new attempt: an earlier attempt that already
  // reached the provider delivered the note, so the replacement must not repeat it.
  const alreadyDelivered = input.attempts.some(
    (attempt) =>
      attempt.runId === input.run.id &&
      attempt.id !== input.run.activeAttemptId &&
      deliveredAttemptIds.has(attempt.id),
  );
  if (alreadyDelivered) return [];
  if (input.run.restartContinuationOfRunId !== undefined) {
    // Ordinary continuations already carry the note. Before provider startup
    // SSHCode replays the original message, so add the lost work alongside it.
    const source = sameThread.find((run) => run.id === input.run.restartContinuationOfRunId);
    return source && restartStartsOver(source, input.runs, input.attempts, input.providerTurns)
      ? restartContinuationNote(source, input.runs, input.providerTurns, input.attempts).work
      : [];
  }
  return sameThread
    .filter(
      (source) =>
        runRanAfter(input.run, source) &&
        (source.restartCancelledBackgroundWork?.length ?? 0) > 0 &&
        !prompted.some((later) => runRanAfter(later, source)),
    )
    .reduce<ReadonlyArray<Work>>(
      (work, source) =>
        mergeRestartCancelledBackgroundWork(work, source.restartCancelledBackgroundWork ?? []),
      [],
    );
}

export function mergeRestartCancelledBackgroundWork(
  current: ReadonlyArray<Work>,
  added: ReadonlyArray<Work>,
): ReadonlyArray<Work> {
  // Rows recorded before ids existed fall back to kind + label.
  const identity = (entry: Work) => entry.id ?? `${entry.kind}\u0000${entry.label}`;
  const seen = new Set(current.map(identity));
  const merged = [...current];
  for (const entry of added) {
    const key = identity(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
  }
  return merged;
}

/** The prompt of a restart continuation that only resumes the cut turn. */
export const QUIET_ACCOUNT_MOVE_PROMPT = "Continue.";
// Explicit on purpose: a bare "Continue where you left off." made Codex subagents answer with a
// status summary and end their turn, which their lead then took as the finished result.
export const RESTART_CONTINUE_PROMPT =
  "SSHCode restarted and cut your last turn short. Continue the task from where it stopped; this is not a request for a status update.";
const LEGACY_RESTART_CONTINUE_PROMPT = "Continue where you left off.";

/** A continuation that carries nothing but the resume prompt (current or from older builds). */
export function isBareRestartContinuePrompt(text: string) {
  return text === RESTART_CONTINUE_PROMPT || text === LEGACY_RESTART_CONTINUE_PROMPT;
}

/** Told to a continued turn whose question or approval card the restart closed. */
export const RESTART_LOST_REQUEST_NOTE =
  "Your open question or approval was lost in the restart; ask again if needed.";

/**
 * Whether nothing shows that `run` reached its provider, so a restart starts it over from
 * its message instead of resuming it. The app marks a run running before it asks the
 * provider, with the workspace's baseline capture in between, and every adapter reports a
 * turn before anything that turn does. So a run with no provider turn did no work anyone
 * saw, even when a request may have been on its way: sending the message again is right,
 * and giving up on it would lose the message or the whole delegated task.
 */
export function neverReachedProvider(
  run: Pick<OrchestrationV2Run, "id" | "activeAttemptId">,
  attempts: ReadonlyArray<Attempt>,
  providerTurns: ReadonlyArray<Pick<OrchestrationV2ProviderTurn, "runAttemptId" | "promptDropped">>,
): boolean {
  return (
    !attempts.some(
      (candidate) => candidate.runId === run.id && candidate.id !== run.activeAttemptId,
    ) &&
    // A turn that dropped its prompt left nothing to resume either.
    !providerTurns.some((turn) => turn.runAttemptId === run.activeAttemptId && !turn.promptDropped)
  );
}

/**
 * Whether `run` continues a turn on another provider instance (an account move), through
 * restart continuations that never reached their provider. The source turn was interrupted
 * explicitly, so there is no cut turn for the destination to resume natively.
 */
export function continuesAccountMove(
  run: Pick<
    OrchestrationV2Run,
    "id" | "providerInstanceId" | "restartContinuationOfRunId" | "accountMoveContinuation"
  >,
  runs: ReadonlyArray<OrchestrationV2Run>,
  attempts: ReadonlyArray<Attempt>,
  providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId">>,
): boolean {
  const visited = new Set<string>([run.id]);
  let current = run;
  while (current.restartContinuationOfRunId !== undefined) {
    if (current.accountMoveContinuation) return true;
    const source = runs.find((candidate) => candidate.id === current.restartContinuationOfRunId);
    if (source === undefined || visited.has(source.id)) return false;
    if (source.providerInstanceId !== current.providerInstanceId) return true;
    if (!neverReachedProvider(source, attempts, providerTurns)) return false;
    visited.add(source.id);
    current = source;
  }
  return false;
}

/**
 * Whether a restart continuation of `source` starts its work over: no run in
 * its restart chain ever reached the provider, so there is no turn to resume.
 */
export function restartStartsOver(
  source: Pick<OrchestrationV2Run, "id" | "activeAttemptId" | "restartContinuationOfRunId">,
  runs: ReadonlyArray<OrchestrationV2Run>,
  attempts: ReadonlyArray<Attempt>,
  providerTurns: ReadonlyArray<Pick<ProviderTurnState, "runAttemptId">>,
): boolean {
  const visited = new Set<string>();
  for (
    let run: typeof source | undefined = source;
    run !== undefined && !visited.has(run.id);
    run = runs.find((candidate) => candidate.id === run?.restartContinuationOfRunId)
  ) {
    visited.add(run.id);
    if (!neverReachedProvider(run, attempts, providerTurns)) return false;
    if (run.restartContinuationOfRunId === undefined) return true;
  }
  return false;
}
