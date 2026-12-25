import { isQueuedProviderThreadPlaceholder } from "@t3tools/contracts";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2TurnItem,
  OrchestrationV2UserMessageInputIntent,
} from "@t3tools/contracts";

export function withPreviousProviderTurnUsage(
  current: OrchestrationV2ProviderTurn | undefined,
  next: OrchestrationV2ProviderTurn,
): OrchestrationV2ProviderTurn {
  if (next.tokenUsage !== undefined) return next;
  // OpenCode's final step report omits the context size if the session compacted after that step.
  if (
    next.nativeTurnRef?.driver === "opencode" &&
    next.completedAt !== null &&
    next.turnTokenUsage !== undefined
  )
    return next;
  const tokenUsage = current?.tokenUsage;
  return tokenUsage === undefined ? next : { ...next, tokenUsage };
}

/**
 * Whether a provider thread update makes it the chat's active one. It fills an empty pointer only:
 * provider-native subagent threads have no app runs, so their first real provider thread is their
 * active one. It never replaces a pointer that admission already chose.
 */
export function rosterSelectsProviderThread(
  thread: Pick<OrchestrationV2AppThread, "id" | "activeProviderThreadId">,
  providerThread: OrchestrationV2ProviderThread,
): boolean {
  return (
    providerThread.appThreadId === thread.id &&
    thread.activeProviderThreadId === null &&
    !isQueuedProviderThreadPlaceholder(providerThread)
  );
}

/**
 * Whether a run update makes the run's provider thread the chat's active one. Roster and lifecycle
 * updates never do. Admission does, including a held run that starts after a newer submission has
 * already finished, and so does a run that another agent takes over in the middle of its turn.
 */
export function selectsProviderThread(
  current: OrchestrationV2Run | undefined,
  next: OrchestrationV2Run,
): boolean {
  return (
    next.providerThreadId !== null &&
    ["preparing", "starting", "running", "waiting"].includes(next.status) &&
    (current === undefined ||
      current.status === "queued" ||
      current.providerThreadId !== next.providerThreadId)
  );
}

type TimelineRun = Pick<OrchestrationV2Run, "id" | "status" | "retainQueuedMessage">;
type TimelineRunAttempt = Pick<OrchestrationV2RunAttempt, "runId" | "rootNodeId" | "status">;
type TimelineTurnItem = Pick<OrchestrationV2TurnItem, "type" | "runId" | "nodeId"> & {
  readonly inputIntent?: OrchestrationV2UserMessageInputIntent;
};

export function isOrchestrationV2SupersededInterrupt(input: {
  readonly item: TimelineTurnItem;
  readonly attempts: ReadonlyArray<TimelineRunAttempt>;
  readonly items: ReadonlyArray<TimelineTurnItem>;
}): boolean {
  const { item } = input;
  if (item.type !== "run_interrupt_result" || item.runId === null || item.nodeId === null) {
    return false;
  }

  const isSuperseded = input.attempts.some(
    (attempt) =>
      attempt.runId === item.runId &&
      attempt.rootNodeId === item.nodeId &&
      attempt.status === "superseded",
  );
  if (!isSuperseded) {
    return false;
  }

  // Paired stop-then-steer results have a matching request on the same run and
  // must stay visible. Legacy plain-steer results have no request and stay hidden.
  const hasMatchingRequest = input.items.some(
    (candidate) => candidate.type === "run_interrupt_request" && candidate.runId === item.runId,
  );
  return !hasMatchingRequest;
}

export function isOrchestrationV2TurnItemVisible(input: {
  readonly item: TimelineTurnItem;
  readonly runs: ReadonlyArray<TimelineRun>;
  readonly attempts: ReadonlyArray<TimelineRunAttempt>;
  readonly items: ReadonlyArray<TimelineTurnItem>;
}): boolean {
  const { item } = input;
  // The active run is usually the last in ordinal order.
  const run =
    item.runId === null
      ? undefined
      : input.runs.findLast((candidate) => candidate.id === item.runId);
  if (run?.status === "rolled_back") return false;

  // A queued message is composer state, not conversation history. When its run
  // is cancelled the input never reached the provider, so it must not surface
  // as a transcript row.
  if (
    item.type === "user_message" &&
    item.inputIntent === "queued_turn" &&
    run?.status === "cancelled" &&
    !run.retainQueuedMessage
  ) {
    return false;
  }

  return !isOrchestrationV2SupersededInterrupt({
    item,
    attempts: input.attempts,
    items: input.items,
  });
}

/** Index once when reconciling a whole timeline after run/attempt state changes. */
export function createOrchestrationV2TurnItemVisibility(input: {
  readonly runs: ReadonlyArray<TimelineRun>;
  readonly attempts: ReadonlyArray<TimelineRunAttempt>;
  readonly items: ReadonlyArray<TimelineTurnItem>;
}): (item: TimelineTurnItem) => boolean {
  const statuses = new Map(input.runs.map((run) => [run.id, run.status]));
  const retainedQueuedMessages = new Set(
    input.runs.filter((run) => run.retainQueuedMessage).map((run) => run.id),
  );
  const supersededRoots = new Map<
    TimelineRunAttempt["runId"],
    Set<TimelineRunAttempt["rootNodeId"]>
  >();
  for (const attempt of input.attempts) {
    if (attempt.status !== "superseded") continue;
    let roots = supersededRoots.get(attempt.runId);
    if (roots === undefined) supersededRoots.set(attempt.runId, (roots = new Set()));
    roots.add(attempt.rootNodeId);
  }
  const interruptRuns = new Set(
    input.items.filter((item) => item.type === "run_interrupt_request").map((item) => item.runId),
  );
  return (item) => {
    const status = item.runId === null ? undefined : statuses.get(item.runId);
    if (status === "rolled_back") return false;
    if (
      status === "cancelled" &&
      item.type === "user_message" &&
      item.inputIntent === "queued_turn" &&
      !retainedQueuedMessages.has(item.runId!)
    )
      return false;
    return !(
      item.type === "run_interrupt_result" &&
      item.runId !== null &&
      item.nodeId !== null &&
      supersededRoots.get(item.runId)?.has(item.nodeId) === true &&
      !interruptRuns.has(item.runId)
    );
  };
}
