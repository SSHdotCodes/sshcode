import type {
  EventId,
  MessageId,
  ModelSelection,
  NodeId,
  OrchestrationV2AppThread,
  OrchestrationV2Actor,
  OrchestrationV2ConversationMessage,
  OrchestrationV2CreationSource,
  OrchestrationV2DomainEvent,
  OrchestrationV2DelegatedCompletionTaskDelivery,
  OrchestrationV2ProviderFailureClass,
  OrchestrationV2ProviderRef,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import { titleFromText } from "@t3tools/shared/secretText";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { isOrchestrationV2WorkActive, isTerminalRunStatus } from "@t3tools/contracts";
import { providerFailureReport } from "./failure.ts";

/** A child run that completed without writing any text. */
export const EMPTY_CHILD_RESULT_TEXT = "Child task completed without an assistant result.";

function trimmed(value: string | null | undefined): string | undefined {
  const result = value?.trim();
  return result && result.length > 0 ? result : undefined;
}

export function subagentThreadTitle(input: {
  readonly parentTitle: string;
  readonly title?: string | null;
  readonly prompt: string;
  /** Tells untitled ones apart when the prompt can be empty. */
  readonly ordinal?: number;
}): string {
  const detail = trimmed(input.title) ?? trimmed(input.prompt);
  if (detail === undefined) {
    return `${input.parentTitle} subagent${input.ordinal === undefined ? "" : ` ${input.ordinal}`}`;
  }
  const title = titleFromText(detail, 73);
  return title.length > 72 ? `${title.slice(0, 69)}...` : title;
}

/** A chat without what only itself was told, chose or is in the middle of, for one made from it. */
export function threadWithoutOwnState(thread: OrchestrationV2AppThread) {
  const {
    accountTipDismissed: _accountTipDismissed,
    // Muting belongs to the chat it was chosen for. A subagent's alerts follow its lead's.
    notificationsMuted: _notificationsMuted,
    autoModel: _autoModel,
    createdChat: _createdChat,
    agentSelectionAfterRunId: _agentSelectionAfterRunId,
    agentSelectionAt: _agentSelectionAt,
    pendingAccountMove: _pendingAccountMove,
    limitRecovery: _limitRecovery,
    delegatedLimitWaits: _delegatedLimitWaits,
    titleRegeneration: _titleRegeneration,
    titleRegenerationFailure: _titleRegenerationFailure,
    rollbackRequestId: _rollbackRequestId,
    rollbackFailure: _rollbackFailure,
    lastSnoozeWakeAt: _lastSnoozeWakeAt,
    ...rest
  } = thread;
  return rest;
}

export function makeSubagentChildThread(input: {
  readonly teamBoard?: boolean | undefined;
  readonly parentThread: OrchestrationV2AppThread;
  readonly childThreadId: ThreadId;
  readonly parentNodeId: NodeId;
  readonly activeProviderThreadId: ProviderThreadId | null;
  readonly providerInstanceId: ProviderInstanceId;
  readonly modelSelection: ModelSelection;
  readonly title: string;
  readonly now: DateTime.Utc;
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
}): OrchestrationV2AppThread {
  // A pinned lead, and the replies pinned in it, say nothing about this chat.
  const {
    pinnedAt: _pinnedAt,
    pinOrderKey: _pinOrderKey,
    pinnedMessages: _pinnedMessages,
    ...lead
  } = threadWithoutOwnState(input.parentThread);
  return {
    ...lead,
    // The lead's picture file is its own: a copied reference would let this chat's cleanup delete it.
    appearance: undefined,
    detectedPicture: undefined,
    createdBy: input.createdBy,
    creationSource: input.creationSource,
    id: input.childThreadId,
    title: input.title,
    titleRegeneration: null,
    linkedPullRequest: null,
    pullRequests: [],
    historyOrigin: undefined,
    movedFrom: undefined,
    movedTo: undefined,
    moveImport: undefined,
    providerInstanceId: input.providerInstanceId,
    modelSelection: input.modelSelection,
    activeProviderThreadId: input.activeProviderThreadId,
    lineage: {
      parentThreadId: input.parentThread.id,
      ...(input.teamBoard === undefined ? {} : { teamBoard: input.teamBoard }),
      relationshipToParent: "subagent",
      rootThreadId: input.parentThread.lineage.rootThreadId,
    },
    forkedFrom: {
      type: "node",
      nodeId: input.parentNodeId,
    },
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

export function makeSubagentConversationArtifacts(input: {
  readonly messageId: MessageId;
  readonly senderThreadId?: ThreadId;
  readonly turnItemId: TurnItemId;
  readonly threadId: ThreadId;
  readonly rootNodeId: NodeId;
  readonly providerThreadId: ProviderThreadId | null;
  readonly providerTurnId: ProviderTurnId | null;
  readonly nativeItemRef: OrchestrationV2ProviderRef | null;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly ordinal: number;
  readonly now: DateTime.Utc;
}): {
  readonly message: OrchestrationV2ConversationMessage;
  readonly turnItem: OrchestrationV2TurnItem;
} {
  const message: OrchestrationV2ConversationMessage = {
    createdBy: "agent",
    creationSource: "provider",
    id: input.messageId,
    threadId: input.threadId,
    runId: null,
    nodeId: input.rootNodeId,
    role: input.role,
    ...(input.role === "user" && input.senderThreadId !== undefined
      ? { senderThreadId: input.senderThreadId }
      : {}),
    text: input.text,
    attachments: [],
    streaming: false,
    createdAt: input.now,
    updatedAt: input.now,
  };
  const base = {
    id: input.turnItemId,
    threadId: input.threadId,
    runId: null,
    nodeId: input.rootNodeId,
    providerThreadId: input.providerThreadId,
    providerTurnId: input.providerTurnId,
    nativeItemRef: input.nativeItemRef,
    parentItemId: null,
    ordinal: input.ordinal,
    status: "completed" as const,
    title: null,
    startedAt: input.now,
    completedAt: input.now,
    updatedAt: input.now,
    messageId: input.messageId,
    text: input.text,
  };
  const turnItem: OrchestrationV2TurnItem =
    input.role === "user"
      ? {
          ...base,
          createdBy: "agent",
          creationSource: "provider",
          type: "user_message",
          ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
          inputIntent: "turn_start",
          attachments: [],
        }
      : {
          ...base,
          type: "assistant_message",
          streaming: false,
        };
  return { message, turnItem };
}

export function subagentResultForRun(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "turnItems">,
  run: OrchestrationV2Run,
): {
  readonly text: string;
  readonly messageId: OrchestrationV2ConversationMessage["id"] | null;
  readonly turnItemId: OrchestrationV2TurnItem["id"] | null;
  readonly attachedPlan?: {
    readonly itemId: OrchestrationV2TurnItem["id"];
    readonly markdown: string;
  };
  readonly failureClass?: OrchestrationV2ProviderFailureClass;
  readonly priorReport?: { readonly itemId: OrchestrationV2TurnItem["id"]; readonly text: string };
} {
  // The last message is the one furthest down the chat. One that was cut off can close long
  // after the report was written, so its time says little.
  const places = new Map(
    projection.turnItems.flatMap((item) =>
      item.type === "assistant_message" ? [[item.messageId, item.ordinal] as const] : [],
    ),
  );
  const latestMessage =
    projection.messages
      .filter(
        (candidate) =>
          candidate.runId === run.id &&
          candidate.role === "assistant" &&
          candidate.text.trim().length > 0,
      )
      .sort(
        (left, right) =>
          (places.get(right.id) ?? -1) - (places.get(left.id) ?? -1) ||
          DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
      )[0] ?? null;
  const turnItem =
    projection.turnItems
      .filter(
        (
          candidate,
        ): candidate is Extract<OrchestrationV2TurnItem, { readonly type: "assistant_message" }> =>
          candidate.runId === run.id &&
          candidate.type === "assistant_message" &&
          candidate.text.trim().length > 0,
      )
      .sort((left, right) => right.ordinal - left.ordinal)[0] ?? null;
  // The row and its message are separate records. Never pair the final row's ID
  // with text from a known earlier message when only the row survived.
  const message =
    latestMessage &&
    turnItem?.status === "completed" &&
    !turnItem.streaming &&
    (places.get(latestMessage.id) ?? turnItem.ordinal) < turnItem.ordinal
      ? null
      : latestMessage;
  const failure =
    run.status === "failed"
      ? projection.turnItems
          .filter((item) => item.runId === run.id && item.type === "error")
          .sort((left, right) => right.ordinal - left.ordinal)[0]
      : undefined;
  // A run can fail after the child already answered (a checkpoint or provider
  // error at the end); keep that answer, but only one written before the failure.
  // A message that only says what the failure says (Antigravity's quota notice) is
  // the failure, not an answer.
  const reportBeforeFailure =
    failure === undefined
      ? undefined
      : projection.turnItems
          .filter(
            (
              candidate,
            ): candidate is Extract<
              OrchestrationV2TurnItem,
              { readonly type: "assistant_message" }
            > =>
              candidate.runId === run.id &&
              candidate.type === "assistant_message" &&
              candidate.ordinal < failure.ordinal &&
              candidate.text.trim().length > 0 &&
              (failure.type !== "error" || candidate.text.trim() !== failure.failure.message),
          )
          .sort((left, right) => right.ordinal - left.ordinal)[0];
  const priorReport =
    reportBeforeFailure === undefined
      ? undefined
      : {
          itemId: reportBeforeFailure.id,
          text:
            projection.messages.find((candidate) => candidate.id === reportBeforeFailure.messageId)
              ?.text ?? reportBeforeFailure.text,
        };
  // A child can hand in the plan as a card alone, or just say "see the plan".
  // Carry the final proposal in the same completion as its reply.
  const reply = message?.text ?? turnItem?.text;
  const plan =
    run.status === "completed"
      ? projection.turnItems
          .filter(
            (item) =>
              item.runId === run.id &&
              item.type === "proposed_plan" &&
              item.parentItemId === null &&
              item.status === "completed" &&
              !item.streaming &&
              item.markdown.trim() !== "",
          )
          .sort((left, right) => right.ordinal - left.ordinal)[0]
      : undefined;
  if (plan?.type === "proposed_plan") {
    if (reply === undefined) return { text: plan.markdown, messageId: null, turnItemId: plan.id };
    if (!reply.includes(plan.markdown)) {
      return {
        text: `${reply}\n\n${plan.markdown}`,
        messageId: message?.id ?? turnItem?.messageId ?? null,
        turnItemId: turnItem?.id ?? null,
        attachedPlan: { itemId: plan.id, markdown: plan.markdown },
      };
    }
  }
  const text =
    (failure?.type === "error"
      ? priorReport === undefined
        ? providerFailureReport(failure.failure)
        : `${providerFailureReport(failure.failure)}\n\nLast assistant message before the run failed:\n\n${priorReport.text}`
      : undefined) ??
    reply ??
    (run.status === "completed"
      ? EMPTY_CHILD_RESULT_TEXT
      : `Child task ended with status ${run.status}.`);
  return {
    text,
    messageId: failure === undefined ? (message?.id ?? turnItem?.messageId ?? null) : null,
    turnItemId: failure?.id ?? turnItem?.id ?? null,
    ...(failure?.type === "error" ? { failureClass: failure.failure.class } : {}),
    ...(priorReport === undefined ? {} : { priorReport }),
  };
}

/** Sits between a wake reply and the earlier report `delegatedTaskResult` attaches to it. */
export const EARLIER_REPLY_SEPARATOR = "\n\nEarlier reply in this task:\n\n";

/** The task's runs, and their user messages, that decide what its result is. */
export interface DelegatedTaskResultContext {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<
    Pick<OrchestrationV2ConversationMessage, "id" | "notification" | "delegatedCompletion"> &
      Partial<Pick<OrchestrationV2ConversationMessage, "runId" | "role" | "createdBy">>
  >;
}

/** A reply this long is a report, and one shorter may only answer the news that came after it. */
const REPORT_CHARS = 300;

/**
 * The report that a short last reply came after in the same turn: news can arrive while the
 * agent writes its report, and it then answers that news before the turn ends.
 */
function reportBeforeNews(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "turnItems"> & {
    readonly notices: number;
  },
  run: OrchestrationV2Run,
): ReturnType<typeof subagentResultForRun> | undefined {
  if (run.status !== "completed" || projection.notices === 0) return undefined;
  const [last, ...beforeLast] = projection.turnItems
    .flatMap((item) =>
      item.runId === run.id && item.type === "assistant_message" && item.text.trim().length > 0
        ? [item]
        : [],
    )
    .toSorted((left, right) => right.ordinal - left.ordinal);
  if (last === undefined || last.text.length >= REPORT_CHARS) return undefined;
  // Each piece of news can add a short reply. Don't reach back into unrelated progress.
  const before = beforeLast
    .slice(0, projection.notices)
    .find((item) => item.text.length >= REPORT_CHARS);
  if (before === undefined) return undefined;
  const text = projection.messages.find((message) => message.id === before.messageId)?.text;
  return { text: text ?? before.text, messageId: before.messageId, turnItemId: before.id };
}

// The server gives an automatic continuation its own prompt. A short answer
// after recovery may still be acknowledging the news that woke the original run.
function wakePrompt(run: OrchestrationV2Run, context: DelegatedTaskResultContext) {
  const previous = (step: OrchestrationV2Run) =>
    step.providerRetryContinuationOfRunId ??
    step.delegatedLimitContinuationOfRunId ??
    step.restartContinuationOfRunId;
  let source = run;
  let id = previous(source);
  if (id !== undefined) {
    const runs = new Map(context.runs.map((candidate) => [candidate.id, candidate]));
    while (id !== undefined) {
      const parent = runs.get(id);
      if (!parent) return undefined;
      runs.delete(id);
      source = parent;
      id = previous(parent);
    }
  }
  return context.messages.find((message) => message.id === source.userMessageId);
}

/** News for an agent asks for nothing: a wake or notice, or the answer to its own question. */
const bringsNews = (message: DelegatedTaskResultContext["messages"][number]) =>
  message.notification !== undefined ||
  message.delegatedCompletion !== undefined ||
  message.id.startsWith("async-answer:");

function isRequestPrompt(
  message: DelegatedTaskResultContext["messages"][number] | undefined,
): boolean {
  return (
    message !== undefined &&
    !bringsNews(message) &&
    message.role === "user" &&
    (message.createdBy === "agent" || message.createdBy === "user")
  );
}

/**
 * Earlier completed runs of the task whose reply may be the real report: a
 * completed result run that news started (a watch or subagent ending after the
 * report, the answer to a question) often answers in a line. Failed, cancelled,
 * interrupted and rolled-back runs never count: their text is a draft.
 */
export function delegatedTaskEarlierRuns(
  run: OrchestrationV2Run,
  context: DelegatedTaskResultContext,
): ReadonlyArray<OrchestrationV2Run> {
  if (run.status !== "completed") return [];
  const message = wakePrompt(run, context);
  if (message === undefined || !bringsNews(message)) return [];
  return context.runs.filter(
    (candidate) =>
      candidate.id !== run.id && candidate.status === "completed" && runRanAfter(run, candidate),
  );
}

/** Runs whose assistant records `delegatedTaskResult` needs for `run`. */
export function delegatedTaskResultRunIds(
  run: OrchestrationV2Run,
  context: DelegatedTaskResultContext,
): ReadonlyArray<RunId> {
  return [run.id, ...delegatedTaskEarlierRuns(run, context).map((candidate) => candidate.id)];
}

/**
 * A delegated task's result. A reply to news never replaces an earlier, longer
 * report: the result then carries both, the later reply first, and
 * `earlierReply` names the report it attached. A wake run that wrote nothing
 * delivers the report alone. `projection` holds the result run's assistant
 * and error records plus the earlier runs' assistant records.
 */
export function delegatedTaskResult(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "turnItems">,
  run: OrchestrationV2Run,
  context: DelegatedTaskResultContext,
): ReturnType<typeof subagentResultForRun> & {
  readonly earlierReply?: {
    readonly attachedPlan?: ReturnType<typeof subagentResultForRun>["attachedPlan"];
    readonly itemId: OrchestrationV2TurnItem["id"] | null;
    readonly messageId: OrchestrationV2ConversationMessage["id"] | null;
    readonly text: string;
  };
} {
  const earlierRuns = delegatedTaskEarlierRuns(run, context);
  const records = new Map<
    RunId,
    {
      prompt: MessageId;
      followUp: boolean;
      notices: number;
      messages: Array<OrchestrationV2ConversationMessage>;
      turnItems: Array<OrchestrationV2TurnItem>;
    }
  >(
    [run, ...earlierRuns].map((candidate) => [
      candidate.id,
      {
        prompt: candidate.userMessageId,
        followUp: isRequestPrompt(wakePrompt(candidate, context)),
        notices: 0,
        messages: [],
        turnItems: [],
      },
    ]),
  );
  for (const message of context.messages) {
    if (message.runId == null) continue;
    const record = records.get(message.runId);
    if (!record) continue;
    if (bringsNews(message) && message.id !== record.prompt) record.notices++;
  }
  for (const message of projection.messages)
    if (message.runId !== null) records.get(message.runId)?.messages.push(message);
  for (const item of projection.turnItems)
    if (item.runId !== null) records.get(item.runId)?.turnItems.push(item);
  const result = subagentResultForRun(records.get(run.id)!, run);
  let earlier = reportBeforeNews(records.get(run.id)!, run);
  let earlierFromFollowUp = false;
  // A lead can ask for a correction that takes fewer words. Choose the
  // longest report since the last answered request, newest first on a tie.
  // A held queue can execute out of submission order.
  const ordered = [...earlierRuns].sort((a, b) =>
    runRanAfter(a, b) ? -1 : runRanAfter(b, a) ? 1 : 0,
  );
  for (const [index, candidate] of ordered.entries()) {
    const record = records.get(candidate.id)!;
    const reply = reportBeforeNews(record, candidate) ?? subagentResultForRun(record, candidate);
    if (reply.turnItemId === null && reply.messageId === null) continue;
    if (reply.text.length > (earlier?.text.length ?? 0)) {
      earlier = reply;
      earlierFromFollowUp = record.followUp && index < ordered.length - 1;
    }
    if (record.followUp) break;
  }
  if (earlier === undefined) return result;
  const earlierReply = {
    ...(earlier.attachedPlan === undefined ? {} : { attachedPlan: earlier.attachedPlan }),
    itemId: earlier.turnItemId,
    messageId: earlier.messageId,
    text: earlier.text,
  };
  if (result.turnItemId === null && result.messageId === null)
    return { ...result, text: earlier.text, earlierReply };
  if (
    earlier.text.length <= result.text.length &&
    !(
      earlierFromFollowUp &&
      result.text.length < REPORT_CHARS &&
      result.text.trim() !== earlier.text.trim()
    )
  )
    return result;
  return {
    ...result,
    text: `${result.text}${EARLIER_REPLY_SEPARATOR}${earlier.text}`,
    earlierReply,
  };
}

/** An unread result carried on the next independent turn has no wake left to wait for. */
export function completionWakeOutstanding(
  delivery: OrchestrationV2DelegatedCompletionTaskDelivery | undefined,
): boolean {
  return delivery?.state === "claimed" || (delivery?.state === "pending" && !delivery.withNextTurn);
}

/** A scheduled retry goes on by itself. A held queue needs the user to resume it. */
export function delegatedRunHasWork(run: OrchestrationV2Run): boolean {
  return (
    ((run.status === "failed" || run.status === "cancelled") &&
      run.automaticProviderRetry?.status === "scheduled") ||
    (!isTerminalRunStatus(run.status) && !(run.status === "queued" && run.queueHeld === true))
  );
}

/**
 * Tasks whose results wait in a queue that only a person resumes, as after a provider failure.
 * A restart and background work let their queues go by themselves.
 */
export function resultsHeldInQueue(projection: {
  readonly runs: ReadonlyArray<
    Pick<OrchestrationV2Run, "status" | "queueHeld" | "queueHoldReason" | "userMessageId">
  >;
  readonly messages: ReadonlyArray<
    Pick<OrchestrationV2ConversationMessage, "id" | "delegatedCompletion">
  >;
}): ReadonlySet<NodeId> {
  const held = new Set(
    projection.runs
      .filter(
        ({ queueHeld, queueHoldReason: reason, status }) =>
          status === "queued" &&
          queueHeld === true &&
          reason?.kind !== "restart" &&
          reason?.kind !== "background_work",
      )
      .map((run) => run.userMessageId),
  );
  return new Set(
    projection.messages.flatMap((message) =>
      held.has(message.id) ? (message.delegatedCompletion?.taskIds ?? []) : [],
    ),
  );
}

/** A finished turn can still own live children or queued completion follow-ups. */
export function delegatedTaskProgress(projection: {
  readonly hasOpenMonitors?: boolean;
  readonly initialRunId?: RunId | undefined;
  readonly runs: OrchestrationV2ThreadProjection["runs"];
  readonly messages: ReadonlyArray<
    Pick<
      OrchestrationV2ConversationMessage,
      "id" | "runId" | "notification" | "delegatedCompletion"
    >
  >;
  readonly subagents: ReadonlyArray<
    Pick<
      OrchestrationV2ThreadProjection["subagents"][number],
      "id" | "status" | "completionDelivery"
    >
  >;
  readonly providerThreads: ReadonlyArray<
    Pick<OrchestrationV2ThreadProjection["providerThreads"][number], "pendingBackgroundTasks">
  >;
}) {
  const monitorMessages = new Set(
    projection.messages
      .filter(
        (message) =>
          message.notification?.source.kind === "monitor" &&
          message.notification.outcome === "updated",
      )
      .map((message) => message.id),
  );
  const finalMonitorRuns = new Set(
    projection.messages
      .filter(
        (message) =>
          message.notification?.source.kind === "monitor" &&
          message.notification.outcome !== "updated",
      )
      .map((message) => message.runId),
  );
  const workRuns = projection.runs.filter(
    (run) =>
      (run.id === projection.initialRunId ||
        !monitorMessages.has(run.userMessageId) ||
        finalMonitorRuns.has(run.id)) &&
      run.status !== "rolled_back",
  );
  // Monitor output wakes still owe a turn, but only the final exit wake supplies a result.
  const active = projection.runs.some(delegatedRunHasWork);
  const heldResults = resultsHeldInQueue(projection);
  const children =
    projection.hasOpenMonitors === true ||
    projection.subagents.some(
      (task) =>
        isOrchestrationV2WorkActive(task.status) ||
        // Publishing a child's result precedes scheduling its parent's wake.
        // The parent still owes that follow-up even between those transactions.
        // One that a person has to let go is no work the task still owes, either.
        (completionWakeOutstanding(task.completionDelivery) && !heldResults.has(task.id)),
    ) ||
    projection.providerThreads.some((thread) => (thread.pendingBackgroundTasks?.length ?? 0) > 0);
  const resultRun = workRuns
    .filter(
      (run) =>
        isTerminalRunStatus(run.status) &&
        (run.startedAt !== null ||
          run.ordinal === 1 ||
          run.id === projection.initialRunId ||
          run.delegatedLimitContinuationOfRunId !== undefined ||
          // A completion wake can fail opening its session before it ever starts.
          ((run.status === "failed" || run.status === "interrupted") &&
            projection.messages.some(
              (message) =>
                message.id === run.userMessageId && message.delegatedCompletion !== undefined,
            ))),
    )
    .sort((a, b) => (runRanAfter(a, b) ? -1 : runRanAfter(b, a) ? 1 : 0))[0];
  return {
    state:
      active || resultRun === undefined
        ? ("working" as const)
        : children
          ? ("waiting_for_children" as const)
          : ("result_available" as const),
    resultRun,
  };
}

/** Ids that `emitted` already wrote with an event of `type`. */
function writtenIds(
  emitted: ReadonlyArray<OrchestrationV2DomainEvent>,
  type: "subagent.updated" | "node.updated" | "turn-item.updated" | "provider-turn.updated",
): ReadonlySet<string> {
  return new Set(emitted.flatMap((event) => (event.type === type ? [event.payload.id] : [])));
}

/**
 * Ends a provider-native subagent, its node and its turn item once the provider
 * process that ran it is gone, since no terminal event will come from it. Each
 * record is skipped if already settled or already ended by `emitted`.
 */
export const endOrphanedNativeSubagent = <E>(input: {
  readonly projection: Pick<OrchestrationV2ThreadProjection, "nodes" | "subagents" | "turnItems">;
  readonly subagentId: NodeId;
  readonly status: "completed" | "failed" | "interrupted" | "cancelled";
  readonly completedAt?: DateTime.Utc;
  readonly result?: string | null;
  readonly now: DateTime.Utc;
  readonly emitted: ReadonlyArray<OrchestrationV2DomainEvent>;
  readonly allocateEventId: () => Effect.Effect<EventId, E>;
}) =>
  Effect.gen(function* () {
    const { now, status, subagentId, completedAt = now } = input;
    const subagent = input.projection.subagents.find((entry) => entry.id === subagentId);
    if (subagent?.origin !== "provider_native") return [];
    const node = input.projection.nodes.find((entry) => entry.id === subagentId);
    const item = input.projection.turnItems.find(
      (entry) => entry.type === "subagent" && entry.subagentId === subagentId,
    );
    const scope = {
      threadId: subagent.threadId,
      ...(subagent.runId === null ? {} : { runId: subagent.runId }),
      nodeId: subagentId,
      providerInstanceId: subagent.providerInstanceId,
      occurredAt: now,
    };
    const events: Array<OrchestrationV2DomainEvent> = [];
    if (
      isOrchestrationV2WorkActive(subagent.status) &&
      !writtenIds(input.emitted, "subagent.updated").has(subagentId)
    ) {
      events.push({
        ...scope,
        id: yield* input.allocateEventId(),
        type: "subagent.updated",
        driver: subagent.driver,
        payload: {
          ...subagent,
          status,
          completedAt,
          updatedAt: now,
          ...(input.result === undefined ? {} : { result: input.result }),
        },
      });
    }
    if (
      node !== undefined &&
      isOrchestrationV2WorkActive(node.status) &&
      !writtenIds(input.emitted, "node.updated").has(subagentId)
    ) {
      events.push({
        ...scope,
        id: yield* input.allocateEventId(),
        type: "node.updated",
        payload: { ...node, status, completedAt },
      });
    }
    if (
      item !== undefined &&
      isOrchestrationV2WorkActive(item.status) &&
      !writtenIds(input.emitted, "turn-item.updated").has(item.id)
    ) {
      events.push({
        ...scope,
        id: yield* input.allocateEventId(),
        type: "turn-item.updated",
        payload: {
          ...item,
          status,
          completedAt,
          updatedAt: now,
          ...(input.result === undefined ? {} : { result: input.result }),
        },
      });
    }
    return events;
  });

/**
 * Ends a provider-native subagent thread's work, a runless root turn plus the
 * items under it (Claude's live progress), which only the provider process that
 * ran it could settle. Skips records `emitted` already ended.
 */
export const endRunlessRootTurns = <E>(input: {
  readonly threadId: ThreadId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly projection: Pick<
    OrchestrationV2ThreadProjection,
    "nodes" | "providerTurns" | "turnItems"
  >;
  readonly status: "completed" | "failed" | "interrupted" | "cancelled";
  readonly completedAt?: DateTime.Utc;
  readonly now: DateTime.Utc;
  readonly emitted: ReadonlyArray<OrchestrationV2DomainEvent>;
  readonly allocateEventId: () => Effect.Effect<EventId, E>;
}) =>
  Effect.gen(function* () {
    const { now, status, completedAt = now } = input;
    const endedNodeIds = writtenIds(input.emitted, "node.updated");
    const endedItemIds = writtenIds(input.emitted, "turn-item.updated");
    const endedProviderTurnIds = writtenIds(input.emitted, "provider-turn.updated");
    const scope = {
      threadId: input.threadId,
      providerInstanceId: input.providerInstanceId,
      occurredAt: now,
    };
    const events: Array<OrchestrationV2DomainEvent> = [];
    for (const node of input.projection.nodes) {
      if (
        node.kind !== "root_turn" ||
        node.runId !== null ||
        !isOrchestrationV2WorkActive(node.status)
      ) {
        continue;
      }
      // Recovery may have ended this node through one of its items; its other
      // items still need ending.
      if (!endedNodeIds.has(node.id)) {
        events.push({
          ...scope,
          id: yield* input.allocateEventId(),
          type: "node.updated",
          nodeId: node.id,
          payload: { ...node, status, completedAt },
        });
      }
      for (const item of input.projection.turnItems) {
        if (
          item.nodeId !== node.id ||
          item.runId !== null ||
          !isOrchestrationV2WorkActive(item.status) ||
          endedItemIds.has(item.id)
        ) {
          continue;
        }
        events.push({
          ...scope,
          id: yield* input.allocateEventId(),
          type: "turn-item.updated",
          nodeId: node.id,
          payload: {
            ...item,
            status:
              status === "completed" &&
              (item.type === "command_execution" || item.type === "dynamic_tool")
                ? "failed"
                : status,
            completedAt,
            updatedAt: now,
            ...(item.type === "reasoning" || item.type === "assistant_message"
              ? { streaming: false }
              : {}),
          },
        });
      }
      for (const providerTurn of input.projection.providerTurns) {
        if (
          providerTurn.nodeId !== node.id ||
          providerTurn.runAttemptId !== null ||
          !isOrchestrationV2WorkActive(providerTurn.status) ||
          endedProviderTurnIds.has(providerTurn.id)
        )
          continue;
        events.push({
          ...scope,
          id: yield* input.allocateEventId(),
          type: "provider-turn.updated",
          nodeId: node.id,
          payload: { ...providerTurn, status, completedAt },
        });
      }
    }
    return events;
  });
