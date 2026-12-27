import {
  providerSteeringExecution,
  type ChatAttachment,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import { copySorted } from "@t3tools/shared/Array";
import { projectedUserActions } from "./orchestrationV2Projection.ts";

type Projection = OrchestrationV2ThreadProjection;
type Run = Projection["runs"][number];
type Message = Projection["messages"][number];
type ProviderSession = Projection["providerSessions"][number];
type ThreadSessions = Pick<Projection, "thread" | "runs" | "providerThreads" | "providerSessions">;

const ACTIVE_RUN_STATUSES = new Set<Run["status"]>(["preparing", "starting", "running", "waiting"]);
const MERGE_BACK_RUN_STATUSES = new Set<Run["status"]>(["waiting", "completed"]);
const MERGE_BACK_BLOCKING_RUN_STATUSES = new Set<Run["status"]>([
  "preparing",
  "starting",
  "running",
]);

export interface QueuedThreadRun {
  readonly run: Run;
  readonly awaitingMessage?: true;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  /** Editing replaces this message's content, so its id and context travel with the row. */
  readonly messageId: Message["id"];
  readonly context?: Message["context"];
}

export interface ThreadQueueWorkflowState {
  readonly activeRun: Run | null;
  readonly queuedRuns: ReadonlyArray<QueuedThreadRun>;
  readonly isHeld: boolean;
  readonly canReorder: boolean;
  readonly canPromoteToSteer: boolean;
  readonly canSendSteer: boolean;
  readonly canSendNow: boolean;
  readonly steeringUnavailableReason: string | null;
}

export function resolveActiveThreadRun(projection: Pick<Projection, "runs">): Run | null {
  return projection.runs.findLast((run) => ACTIVE_RUN_STATUSES.has(run.status)) ?? null;
}

/**
 * A successfully finished provider turn remains in `waiting` while its
 * checkpoint is captured. Keep that newest turn available for merge-back
 * instead of falling through to an older fully checkpointed run.
 */
export function resolveLatestMergeBackRun(projection: Pick<Projection, "runs">): Run | null {
  const latestProviderFinishedRun = projection.runs.reduce<Run | null>(
    (latest, run) =>
      MERGE_BACK_RUN_STATUSES.has(run.status) && (latest === null || run.ordinal > latest.ordinal)
        ? run
        : latest,
    null,
  );
  if (latestProviderFinishedRun === null) return null;

  const hasNewerActiveRun = projection.runs.some(
    (run) =>
      run.ordinal > latestProviderFinishedRun.ordinal &&
      MERGE_BACK_BLOCKING_RUN_STATUSES.has(run.status),
  );
  return hasNewerActiveRun ? null : latestProviderFinishedRun;
}

function resolveThreadProviderSession(projection: ThreadSessions): ProviderSession | null {
  const activeRun = resolveActiveThreadRun(projection);
  const providerThreadId = activeRun?.providerThreadId ?? projection.thread.activeProviderThreadId;
  const activeProviderThread =
    providerThreadId === null
      ? null
      : (projection.providerThreads.find((thread) => thread.id === providerThreadId) ?? null);
  const attachedProviderThread =
    activeProviderThread ??
    projection.providerThreads.find(
      (thread) => thread.appThreadId === projection.thread.id && thread.providerSessionId !== null,
    ) ??
    null;
  const sessionId = attachedProviderThread?.providerSessionId ?? null;
  if (sessionId !== null) {
    return projection.providerSessions.find((session) => session.id === sessionId) ?? null;
  }
  return (
    projection.providerSessions.findLast(
      (session) => session.status !== "stopped" && session.status !== "error",
    ) ?? null
  );
}

export function threadSupportsProviderHandoff(projection: Projection | null | undefined): boolean {
  if (projection == null) return false;
  const session = resolveThreadProviderSession(projection);
  if (session !== null) {
    return session.capabilities.sessions.supportsProviderSwitchingViaHandoff;
  }
  if (resolveActiveThreadRun(projection) !== null) return false;
  if (projection.thread.historyOrigin === "v1_import" || projection.runs.length === 0) return true;

  // Detaching a stopped session removes it from the projection, but its native
  // provider thread remains available for the next turn's portable handoff.
  // The thread's selection may already name another instance: a model picked
  // while idle is saved at once, and the provider thread only follows when the
  // next turn starts. That pick must not lock the chat out of a second one.
  // A provider that could not even open the chat has nothing to hand over, and
  // another provider is the only way on.
  const activeProviderThread = projection.providerThreads.find(
    (thread) =>
      thread.id === projection.thread.activeProviderThreadId &&
      thread.appThreadId === projection.thread.id,
  );
  // An orphaned idle chat whose provider thread record is missing has no native
  // session to preserve, so portable handoff is its only way forward.
  if (activeProviderThread === undefined) return true;
  return (
    activeProviderThread.nativeThreadRef !== null ||
    projection.runs.every(
      (run) => run.providerThreadId !== activeProviderThread.id || run.status === "failed",
    )
  );
}

/**
 * The user's queue holds the user's own messages. Automatic completion and
 * notification runs, and messages other agents or the server queued (subagent
 * updates, monitor deliveries, continuations), still run in order but are not
 * shown there.
 */
export function getUserQueuedThreadRuns(
  projection: Pick<Projection, "runs" | "messages">,
): ReadonlyArray<Run> {
  if (!projection.runs.some((run) => run.status === "queued")) return [];

  const automaticCompletionMessageIds = new Set(
    projection.messages
      .filter(
        (message) =>
          message.delegatedCompletion !== undefined ||
          message.notification !== undefined ||
          message.createdBy === "agent" ||
          message.createdBy === "system",
      )
      .map((message) => message.id),
  );
  return projection.runs.filter(
    (run) => run.status === "queued" && !automaticCompletionMessageIds.has(run.userMessageId),
  );
}

export function isActiveThreadRunStopping(
  projection: Pick<Projection, "runs"> & {
    readonly turnItems?: ReadonlyArray<{
      readonly runId: Run["id"] | null;
      readonly type: string;
      readonly forAccountMove?: boolean | undefined;
    }>;
  },
  activeRun: Run | null = resolveActiveThreadRun(projection),
): boolean {
  // Stop reaches the server before the run leaves "running". Account moves also
  // interrupt the provider but keep the user's work active.
  return (
    activeRun !== null &&
    projection.turnItems?.some(
      (item) =>
        item.runId === activeRun.id &&
        item.type === "run_interrupt_request" &&
        !item.forAccountMove,
    ) === true
  );
}

/** What releases a held queue on its own, or null when it waits for the user to send it. */
export function queueHoldExplanation(
  workflow: Pick<ThreadQueueWorkflowState, "isHeld" | "queuedRuns">,
): string | null {
  return workflow.isHeld &&
    workflow.queuedRuns.every(
      ({ run }) => !run.queueHeld || run.queueHoldReason?.kind === "background_work",
    )
    ? "Starts when the earlier background work finishes."
    : null;
}

export function deriveThreadQueueWorkflowState(projection: Projection): ThreadQueueWorkflowState {
  const activeRun = resolveActiveThreadRun(projection);
  const session = resolveThreadProviderSession(projection);
  const capabilities = session?.capabilities.turns;
  const runningTurn =
    activeRun?.status === "running" && activeRun.activeAttemptId !== null
      ? projection.providerTurns.find(
          (turn) =>
            turn.runAttemptId === activeRun.activeAttemptId &&
            turn.nodeId === activeRun.rootNodeId &&
            turn.status === "running",
        )
      : undefined;
  const stopping =
    activeRun !== null &&
    isActiveThreadRunStopping(
      { runs: projection.runs, turnItems: projectedUserActions(projection.turnItems ?? []) },
      activeRun,
    );
  const steering = providerSteeringExecution(session);
  const steeringUnavailableReason =
    runningTurn?.steeringUnavailable === true ||
    (runningTurn !== undefined && session !== null && steering === null)
      ? "The agent can't take messages during this turn. Queued messages go next."
      : null;
  const userQueuedRuns = getUserQueuedThreadRuns(projection);
  const isHeld = userQueuedRuns.some((run) => run.queueHeld === true);
  const queuedRuns = copySorted(
    userQueuedRuns,
    (left, right) =>
      Number(right.sendNext === true) - Number(left.sendNext === true) ||
      (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal) ||
      left.ordinal - right.ordinal,
  ).map((run) => {
    const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
    return {
      run,
      ...(message === undefined ? { awaitingMessage: true as const } : {}),
      text: message?.text ?? "Queued message",
      attachments: message?.attachments ?? [],
      messageId: run.userMessageId,
      ...(message?.context ? { context: message.context } : {}),
    };
  });

  return {
    activeRun,
    queuedRuns,
    isHeld,
    // Restart agent drops the session, but the server still owns the held queue.
    canReorder: capabilities?.supportsQueuedMessages ?? (isHeld && queuedRuns.length > 1),
    canPromoteToSteer:
      !stopping &&
      !isHeld &&
      runningTurn !== undefined &&
      steeringUnavailableReason === null &&
      steering !== null,
    canSendSteer:
      !stopping &&
      activeRun !== null &&
      activeRun.status !== "waiting" &&
      steeringUnavailableReason === null &&
      (session === null || steering !== null),
    canSendNow:
      !stopping &&
      !isHeld &&
      steeringUnavailableReason !== null &&
      capabilities?.supportsInterrupt === true &&
      !userQueuedRuns.some((run) => run.sendNext === true),
    steeringUnavailableReason,
  };
}

export function canForkProjectedAssistantItem(input: {
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly capabilities?: OrchestrationV2ProviderCapabilities | undefined;
}): boolean {
  const item = input.projectedItem.item;
  if (item.type !== "assistant_message" || item.runId === null || item.status !== "completed") {
    return false;
  }
  if (input.capabilities === undefined) {
    // Historical and inherited rows may outlive their provider-session record.
    // Keep the portable server-side fallback available when capability evidence
    // is absent; a known incapable provider is rejected below.
    return true;
  }
  const capabilities = input.capabilities;
  const canForkNatively =
    capabilities.threads.canForkThread &&
    capabilities.threads.canForkFromTurn &&
    capabilities.identity.nativeThreadIds === "strong";
  return canForkNatively || capabilities.context.supportsFullThreadHandoff;
}

export function canDetachThreadProviderSession(projection: ThreadSessions): boolean {
  const session = resolveThreadProviderSession(projection);
  return session !== null && session.status !== "stopped" && session.status !== "error";
}
