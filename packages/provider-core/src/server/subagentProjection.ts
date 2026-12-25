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
import { isOrchestrationV2WorkActive } from "@t3tools/contracts";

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
  // How the lead got its model says nothing about the child's.
  const {
    accountTipDismissed: _accountTipDismissed,
    // Read from the lead, whose alerts are the subagent's: a copy would outlive an unmute.
    notificationsMuted: _notificationsMuted,
    autoModel: _autoModel,
    ...parentThread
  } = input.parentThread;
  return {
    ...parentThread,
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
  readonly priorReport?: { readonly itemId: OrchestrationV2TurnItem["id"]; readonly text: string };
} {
  // Messages that ended in the same millisecond, such as all of them when their turn ends,
  // are told apart by their place in the chat.
  const placeOf = (message: OrchestrationV2ConversationMessage) =>
    projection.turnItems.find(
      (item) => item.type === "assistant_message" && item.messageId === message.id,
    )?.ordinal ?? 0;
  const message =
    projection.messages
      .filter(
        (candidate) =>
          candidate.runId === run.id &&
          candidate.role === "assistant" &&
          candidate.text.trim().length > 0,
      )
      .sort(
        (left, right) =>
          DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt) ||
          placeOf(right) - placeOf(left),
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
  const text =
    (failure?.type === "error"
      ? priorReport === undefined
        ? failure.failure.message
        : `${failure.failure.message}\n\nLast assistant message before the run failed:\n\n${priorReport.text}`
      : undefined) ??
    message?.text ??
    turnItem?.text ??
    (run.status === "completed"
      ? EMPTY_CHILD_RESULT_TEXT
      : `Child task ended with status ${run.status}.`);
  return {
    text,
    messageId: failure === undefined ? (message?.id ?? turnItem?.messageId ?? null) : null,
    turnItemId: failure?.id ?? turnItem?.id ?? null,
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
      Partial<Pick<OrchestrationV2ConversationMessage, "runId">>
  >;
}

/** A reply this long is a report, and one shorter may only answer the news that came after it. */
const REPORT_CHARS = 300;

/**
 * The report that a short last reply came after in the same turn: news can arrive while the
 * agent writes its report, and it then answers that news before the turn ends.
 */
function reportBeforeNews(
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "turnItems">,
  run: OrchestrationV2Run,
  context: DelegatedTaskResultContext,
): ReturnType<typeof subagentResultForRun> | undefined {
  const readNews = context.messages.some(
    (message) =>
      message.runId === run.id &&
      message.id !== run.userMessageId &&
      (message.notification !== undefined || message.delegatedCompletion !== undefined),
  );
  if (run.status !== "completed" || !readNews) return undefined;
  const [last, before] = projection.turnItems
    .flatMap((item) =>
      item.runId === run.id && item.type === "assistant_message" && item.text.trim().length > 0
        ? [item]
        : [],
    )
    .toSorted((left, right) => right.ordinal - left.ordinal);
  if (
    last === undefined ||
    before === undefined ||
    last.text.length >= REPORT_CHARS ||
    before.text.length < REPORT_CHARS
  )
    return undefined;
  const text = projection.messages.find((message) => message.id === before.messageId)?.text;
  return { text: text ?? before.text, messageId: before.messageId, turnItemId: before.id };
}

/**
 * Earlier completed runs of the task whose reply may be the real report: a
 * completed result run that an automatic wake started (a watch or subagent
 * ending after the report) often answers in a line. Failed, cancelled,
 * interrupted and rolled-back runs never count: their text is a draft.
 */
export function delegatedTaskEarlierRuns(
  run: OrchestrationV2Run,
  context: DelegatedTaskResultContext,
): ReadonlyArray<OrchestrationV2Run> {
  if (run.status !== "completed") return [];
  const message = context.messages.find((candidate) => candidate.id === run.userMessageId);
  if (message?.notification === undefined && message?.delegatedCompletion === undefined) return [];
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
    readonly itemId: OrchestrationV2TurnItem["id"] | null;
    readonly messageId: OrchestrationV2ConversationMessage["id"] | null;
    readonly text: string;
  };
} {
  const earlierRuns = delegatedTaskEarlierRuns(run, context);
  const records = new Map<
    RunId,
    {
      messages: Array<OrchestrationV2ConversationMessage>;
      turnItems: Array<OrchestrationV2TurnItem>;
    }
  >([run, ...earlierRuns].map((candidate) => [candidate.id, { messages: [], turnItems: [] }]));
  for (const message of projection.messages)
    if (message.runId !== null) records.get(message.runId)?.messages.push(message);
  for (const item of projection.turnItems)
    if (item.runId !== null) records.get(item.runId)?.turnItems.push(item);
  const result = subagentResultForRun(records.get(run.id)!, run);
  let earlier = reportBeforeNews(records.get(run.id)!, run, context);
  for (const candidate of earlierRuns) {
    const reply = subagentResultForRun(records.get(candidate.id)!, candidate);
    if (reply.turnItemId === null && reply.messageId === null) continue;
    if (reply.text.length > (earlier?.text.length ?? 0)) earlier = reply;
  }
  if (earlier === undefined) return result;
  const earlierReply = {
    itemId: earlier.turnItemId,
    messageId: earlier.messageId,
    text: earlier.text,
  };
  if (result.turnItemId === null && result.messageId === null)
    return { ...result, text: earlier.text, earlierReply };
  if (earlier.text.length <= result.text.length) return result;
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
    Pick<OrchestrationV2ThreadProjection["subagents"][number], "status" | "completionDelivery">
  >;
  readonly providerThreads: ReadonlyArray<
    Pick<OrchestrationV2ThreadProjection["providerThreads"][number], "pendingBackgroundTasks">
  >;
}) {
  const terminal = (status: string) =>
    ["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(status);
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
  // A held queue waits for the user to resume it (after Stop, a restart, or a
  // provider failure), so its runs are not work the task still owes.
  // Monitor output wakes still owe a turn, but only the final exit wake supplies a result.
  const active = projection.runs.some(
    (run) =>
      ((run.status === "failed" || run.status === "cancelled") &&
        run.automaticProviderRetry?.status === "scheduled") ||
      (!terminal(run.status) && !(run.status === "queued" && run.queueHeld === true)),
  );
  const children =
    projection.hasOpenMonitors === true ||
    projection.subagents.some(
      (task) =>
        isOrchestrationV2WorkActive(task.status) ||
        // Publishing a child's result precedes scheduling its parent's wake.
        // The parent still owes that follow-up even between those transactions.
        completionWakeOutstanding(task.completionDelivery),
    ) ||
    projection.providerThreads.some((thread) => (thread.pendingBackgroundTasks?.length ?? 0) > 0);
  const resultRun = workRuns
    .filter(
      (run) =>
        terminal(run.status) &&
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
