import {
  isOrchestrationV2WorkActive,
  isProviderNativeSubagentThread,
  type OrchestrationV2AppThread,
  NodeId,
  CommandId,
  type EventId,
  OrchestrationV2DomainEvent,
  OrchestrationV2StoredEvent,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2Run,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
  type ModelSelection,
  type RuntimeMode,
  type ProviderInteractionMode,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RawEventId,
  RunAttemptId,
  RunId,
  type RuntimeRequestId,
  ThreadId,
  isLiveTurnQuestion,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlError from "effect/sql/SqlError";

import { AgentScope } from "@t3tools/shared/AgentScope";
import { isTemporaryWorktreeBranch } from "@t3tools/shared/git";
import { getModelSelectionStringOptionValue, modelSelectionsEqual } from "@t3tools/shared/model";
import { analyticsModelLabel } from "../telemetry/ModelLabel.ts";
import * as AnalyticsService from "../telemetry/AnalyticsService.ts";
import * as TeamBoard from "../teamBoard/TeamBoard.ts";
import { shouldRefreshAfterTool } from "../teamBoard/TeamBoardGit.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type { PendingOrchestrationEffectV2 } from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeProviderFailureTurnItem } from "@t3tools/provider-core/server/failure";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import { stripUnservedToolOutputImageBytes, withViewedImagePath } from "./toolOutputImageBytes.ts";
import { closeUndoneTurnRequests } from "./undoneTurns.ts";
import { keepViewedImageCopy, linkedImagePaths } from "../assets/viewedImageCopies.ts";
import * as ServerConfig from "../config.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  boundCommandOutputForStorage,
  boundFileChangeForStorage,
  boundStreamingReasoningForStorage,
  makeStreamingThoughtFilter,
} from "./WireProjection.ts";
import {
  isStorageUnavailable,
  ProviderStorageRetry,
  retryProviderStorageRead,
} from "../persistence/retrySqliteFull.ts";

export class ProviderEventNormalizeError extends Schema.TaggedError<ProviderEventNormalizeError>()(
  "ProviderEventNormalizeError",
  {
    providerSessionId: ProviderSessionId,
    threadId: ThreadId,
    providerEvent: ProviderAdapter.ProviderAdapterV2Event,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to normalize provider event ${this.providerEvent.type} for thread ${this.threadId}.`;
  }
}

export class ProviderEventPublishError extends Schema.TaggedError<ProviderEventPublishError>()(
  "ProviderEventPublishError",
  {
    providerSessionId: ProviderSessionId,
    eventCount: Schema.Number,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to publish ${this.eventCount} normalized provider event(s).`;
  }
}

// A write that outlasts busy_timeout at BEGIN IMMEDIATE fails before anything
// commits, and the sink publishes only after a commit, so repeating the whole
// write is safe. Failing it would fail the run over a brief lock.
const isLockTimeout = (error: EventSink.EventSinkV2Error) =>
  SqlError.isSqlError(error.cause) && error.cause.reason._tag === "LockTimeoutError";
const retryLockTimeout = <A, R>(write: Effect.Effect<A, EventSink.EventSinkV2Error, R>) =>
  retryLockTimeoutAs(write, (error) => error);
/** Also words the error, which saves a streamed update one step. */
const retryLockTimeoutAs = <A, E, R>(
  write: Effect.Effect<A, EventSink.EventSinkV2Error, R>,
  wordError: (error: EventSink.EventSinkV2Error) => E,
) =>
  Effect.catch(write, (error) =>
    isLockTimeout(error)
      ? Effect.mapError(
          Effect.retry(failFirst(Effect.fail(error), write), { while: isLockTimeout, times: 2 }),
          wordError,
        )
      : Effect.fail(wordError(error)),
  );

/**
 * Every streamed update comes through here, so a retry is set up only once something failed. The
 * failure already seen then counts as the first try.
 */
const failFirst = <A, E, R>(failure: Effect.Effect<never, E>, effect: Effect.Effect<A, E, R>) => {
  let failed = false;
  return Effect.suspend((): Effect.Effect<A, E, R> => {
    if (failed) return effect;
    failed = true;
    return failure;
  });
};
const retryFailedStorageRead = <A, E, R>(read: Effect.Effect<A, E, R>) =>
  Effect.catchCause(read, (cause) =>
    retryProviderStorageRead(failFirst(Effect.failCause(cause), read)),
  );

export const ProviderEventIngestorV2Error = Schema.Union([
  ProviderEventNormalizeError,
  ProviderEventPublishError,
]);
export type ProviderEventIngestorV2Error = typeof ProviderEventIngestorV2Error.Type;

export interface ProviderTurnAnalyticsContext {
  readonly modelSelection: ModelSelection;
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: ProviderInteractionMode;
}

export class ProviderTurnAnalytics extends Context.Reference<{
  readonly record: (properties: Readonly<Record<string, unknown>>) => Effect.Effect<void>;
}>("t3/orchestration-v2/ProviderTurnAnalytics", {
  defaultValue: () => ({ record: () => Effect.void }),
}) {}

export const layerAnalytics = Layer.effect(
  ProviderTurnAnalytics,
  Effect.gen(function* () {
    const analytics = yield* AnalyticsService.AnalyticsService;
    return {
      record: (properties: Readonly<Record<string, unknown>>) =>
        analytics.record("provider.turn.completed", properties),
    };
  }),
);

function providerTurnAnalyticsProperties(input: {
  readonly driver: ProviderAdapter.ProviderAdapterV2Event["driver"];
  readonly providerTurn: OrchestrationV2ProviderTurn;
  readonly context?: ProviderTurnAnalyticsContext;
}): Readonly<Record<string, unknown>> {
  const usage = input.providerTurn.turnTokenUsage;
  const modelSelection = input.context?.modelSelection;
  const effort = modelSelection
    ? (getModelSelectionStringOptionValue(modelSelection, "reasoningEffort") ??
      getModelSelectionStringOptionValue(modelSelection, "effort"))
    : undefined;
  return {
    provider: input.driver,
    terminalStatus: input.providerTurn.status,
    usageStatus: usage?.usageStatus ?? "unavailable",
    usageScope: usage?.usageScope ?? "main_agent",
    ...(usage ? { hasSubagents: usage.hasSubagents } : {}),
    ...(usage?.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens }),
    ...(usage?.cachedInputTokens === undefined
      ? {}
      : { cachedInputTokens: usage.cachedInputTokens }),
    ...(usage?.cacheCreationTokens === undefined
      ? {}
      : { cacheCreationTokens: usage.cacheCreationTokens }),
    ...(usage?.outputTokens === undefined ? {} : { outputTokens: usage.outputTokens }),
    ...(usage?.reasoningTokens === undefined ? {} : { reasoningTokens: usage.reasoningTokens }),
    ...(modelSelection
      ? { model: analyticsModelLabel(input.driver, modelSelection.model), mixedModels: false }
      : {}),
    ...(effort ? { effort } : {}),
    ...(input.context?.runtimeMode ? { runtimeMode: input.context.runtimeMode } : {}),
    ...(input.context?.interactionMode ? { interactionMode: input.context.interactionMode } : {}),
    ...(input.providerTurn.startedAt && input.providerTurn.completedAt
      ? {
          durationMs: Math.max(
            0,
            DateTime.toEpochMillis(input.providerTurn.completedAt) -
              DateTime.toEpochMillis(input.providerTurn.startedAt),
          ),
        }
      : {}),
  };
}

type TodoListPlan = Extract<OrchestrationV2PlanArtifact, { readonly kind: "todo_list" }>;

function withPlanStepDurations(
  plan: TodoListPlan,
  previous: TodoListPlan | undefined,
  occurredAt: DateTime.Utc,
): TodoListPlan {
  const occurredAtIso = DateTime.formatIso(occurredAt);
  const occurredAtMs = DateTime.toEpochMillis(occurredAt);
  const previousById = new Map(previous?.steps.map((step) => [step.id, step]));
  // Provider step IDs may be positional. Changed text must not inherit another task's timing.
  const previousStep = (step: TodoListPlan["steps"][number]) => {
    const prior = previousById.get(step.id);
    return prior?.text === step.text ? prior : undefined;
  };
  const hasNewCompletion = plan.steps.some((step) => {
    const prior = previousStep(step);
    return step.status === "completed" && prior?.status !== "completed";
  });
  let fallbackCompletionConsumed = false;

  return {
    ...plan,
    steps: plan.steps.map((step) => {
      const prior = previousStep(step);
      const baseStep = { id: step.id, text: step.text, status: step.status };
      if (step.status === "completed") {
        if (prior?.status === "completed") {
          return {
            ...baseStep,
            ...(prior.durationMs === undefined ? {} : { durationMs: prior.durationMs }),
          };
        }
        const durationAnchorAt =
          prior?.status === "running" || !fallbackCompletionConsumed
            ? prior?.durationAnchorAt
            : occurredAtIso;
        fallbackCompletionConsumed = true;
        const anchorMs =
          durationAnchorAt === undefined ? occurredAtMs : Date.parse(durationAnchorAt);
        const durationMs = Number.isFinite(anchorMs) ? Math.max(0, occurredAtMs - anchorMs) : 0;
        return {
          ...baseStep,
          ...(durationMs > 0 ? { durationMs } : {}),
        };
      }
      if (step.status === "running") {
        return {
          ...baseStep,
          durationAnchorAt:
            prior?.status === "running" ? (prior.durationAnchorAt ?? occurredAtIso) : occurredAtIso,
        };
      }
      return {
        ...baseStep,
        durationAnchorAt:
          hasNewCompletion || prior?.status !== "pending"
            ? occurredAtIso
            : (prior.durationAnchorAt ?? occurredAtIso),
      };
    }),
  };
}

/** Settled runs that carried conversation to the provider. */
const CONVERSATION_RUN_STATUSES = new Set<OrchestrationV2Run["status"]>([
  "completed",
  "interrupted",
  "failed",
]);

/** After a rewind outside SSHCode, stops the subagents of the turns that fell off with it. */
const stopRewoundSubagents = (
  input: ProviderEventIngestInput,
  events: ReadonlyArray<OrchestrationV2DomainEvent>,
): ReadonlyArray<PendingOrchestrationEffectV2> => {
  if (
    input.event.type !== "provider_thread.updated" ||
    input.event.retainedNativeTurnIds === undefined
  )
    return [];
  const undone = events.find((event) => event.type === "run.updated");
  if (undone?.type !== "run.updated") return [];
  const commandId = CommandId.make(`command:rewound:${undone.payload.id}`);
  return [
    {
      id: `effect:${commandId}:delegated-tasks.stop`,
      commandId,
      threadId: undone.threadId,
      request: { type: "delegated-tasks.stop", undoneTurnsOnly: true },
    },
  ];
};

/**
 * Settled runs on a provider thread that a native rewind left off the active
 * branch. A run whose provider turn has a strong native ref is judged by that
 * ref. A run without one cannot be located, so it falls with everything after
 * the last run still on the branch.
 */
function runsOffNativeBranch(input: {
  readonly projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts" | "providerTurns">;
  readonly providerThreadId: ProviderThreadId;
  readonly retainedNativeTurnIds: ReadonlySet<string>;
  readonly reportingRunId: RunId | undefined;
}): ReadonlyArray<OrchestrationV2Run> {
  const { attempts, providerTurns, runs } = input.projection;
  const nativeTurnId = (run: OrchestrationV2Run) => {
    const attempt = attempts.find((candidate) => candidate.id === run.activeAttemptId);
    if (attempt === undefined) return null;
    const ref = providerTurns.find(
      (turn) => turn.id === attempt.providerTurnId || turn.runAttemptId === attempt.id,
    )?.nativeTurnRef;
    return ref?.strength === "strong" ? ref.nativeId : null;
  };
  const settled = runs.flatMap((run) =>
    run.providerThreadId === input.providerThreadId &&
    run.id !== input.reportingRunId &&
    CONVERSATION_RUN_STATUSES.has(run.status)
      ? [{ run, nativeTurnId: nativeTurnId(run) }]
      : [],
  );
  const lastRetainedOrdinal = settled.reduce(
    (last, { run, nativeTurnId }) =>
      nativeTurnId !== null && input.retainedNativeTurnIds.has(nativeTurnId)
        ? Math.max(last, run.ordinal)
        : last,
    0,
  );
  return settled
    .filter(({ run, nativeTurnId }) =>
      nativeTurnId === null
        ? run.ordinal > lastRetainedOrdinal
        : !input.retainedNativeTurnIds.has(nativeTurnId),
    )
    .map(({ run }) => run);
}

export interface ProviderEventIngestInput {
  readonly providerSessionId: ProviderSessionId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly commandId?: CommandId;
  readonly threadId: ThreadId;
  readonly runId?: RunId;
  readonly nodeId?: NodeId;
  readonly rawEventId?: RawEventId;
  readonly event: ProviderAdapter.ProviderAdapterV2Event;
  readonly analyticsContext?: ProviderTurnAnalyticsContext;
}

export interface ProviderEventIngestorV2Shape {
  readonly normalize: (
    input: ProviderEventIngestInput,
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2DomainEvent>, ProviderEventIngestorV2Error>;
  /**
   * Stores updates of one run that arrived together, in order, in as few writes as they allow.
   * Each write waits its turn among all chats, so on a busy server a chat that stored them one
   * by one would show its text later and later.
   */
  readonly ingestTogether: (
    inputs: ReadonlyArray<ProviderEventIngestInput>,
  ) => Effect.Effect<void, ProviderEventIngestorV2Error>;
  readonly ingestNormalized: (
    input: ProviderEventIngestInput & {
      readonly unlessMovedRunId?: RunId;
      /**
       * Atomically reject mutable provider state emitted by an attempt that
       * lost ownership while the adapter event was in flight.
       */
      readonly writeIfRunCurrent?: {
        readonly runId: RunId;
        readonly activeAttemptId: RunAttemptId;
        readonly expectedStatus: OrchestrationV2Run["status"];
      };
      /**
       * Atomically reject provider-thread snapshots from an attempt that no
       * longer owns the run or from a run that no longer owns the thread.
       */
      readonly writeIfProviderThreadOwner?: {
        readonly providerThreadId: ProviderThreadId;
        readonly runId: RunId;
        readonly activeAttemptId: RunAttemptId;
        readonly expectedLastRunOrdinal: number;
      };
    },
  ) => Effect.Effect<ReadonlyArray<OrchestrationV2StoredEvent>, ProviderEventIngestorV2Error>;
}

export class ProviderEventIngestorV2 extends Context.Service<
  ProviderEventIngestorV2,
  ProviderEventIngestorV2Shape
>()("t3/orchestration-v2/ProviderEventIngestor/ProviderEventIngestorV2") {}

const decodeAnyDomainEvent = Schema.decodeUnknownEffect(OrchestrationV2DomainEvent);
type TurnItemEventMember = Extract<
  (typeof OrchestrationV2DomainEvent.members)[number],
  { readonly Type: { readonly type: "turn-item.updated" } }
>;
const domainEventDecoders = new Map<string, typeof decodeAnyDomainEvent>(
  OrchestrationV2DomainEvent.members.flatMap((member) => {
    const decode = Schema.decodeUnknownEffect(member);
    const { type } = member.fields;
    return ("literals" in type ? type.literals : [type.literal]).map(
      (literal) => [literal, decode] as const,
    );
  }),
);
const turnItemEvent = OrchestrationV2DomainEvent.members.find(
  (member): member is TurnItemEventMember =>
    "literal" in member.fields.type && member.fields.type.literal === "turn-item.updated",
)!;
const turnItemEventDecoders = new Map<string, typeof decodeAnyDomainEvent>(
  OrchestrationV2TurnItem.members.map((payload) => [
    payload.fields.type.literal,
    Schema.decodeUnknownEffect(Schema.Struct({ ...turnItemEvent.fields, payload })),
  ]),
);
/**
 * The union checks every key that could tell its members apart before it decodes the one that
 * fits, which costs more than the decoding. The type alone names that member, and so it does for
 * the item inside a turn item's event.
 */
const decodeDomainEvent: typeof decodeAnyDomainEvent = (event) => {
  const { type, payload } = event as { readonly type: string; readonly payload?: unknown };
  const decode =
    type === "turn-item.updated"
      ? turnItemEventDecoders.get((payload as OrchestrationV2TurnItem | undefined)?.type ?? "")
      : domainEventDecoders.get(type);
  const decoded = decode?.(event);
  // The union words the error, so it decodes whatever its member rejects.
  return decoded !== undefined && Exit.isExit(decoded) && Exit.isSuccess(decoded)
    ? decoded
    : decodeAnyDomainEvent(event);
};

export const layer: Layer.Layer<
  ProviderEventIngestorV2,
  never,
  | EventSink.EventSinkV2
  | GitVcsDriver.GitVcsDriver
  | IdAllocator.IdAllocatorV2
  | ProjectionStore.ProjectionStoreV2
  | ServerConfig.ServerConfig
  | ThreadCommandExecutor.ThreadCommandExecutor
> = Layer.effect(
  ProviderEventIngestorV2,
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const teamBoard = Option.getOrUndefined(yield* Effect.serviceOption(TeamBoard.TeamBoard));
    const git = yield* GitVcsDriver.GitVcsDriver;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const analytics = yield* ProviderTurnAnalytics;
    const agentScope = yield* AgentScope;
    const completedTurnAnalytics = new Set<string>();
    const isNewTurnItemState = makeStreamingThoughtFilter();

    const makeDomainEvent = (
      input: ProviderEventIngestInput,
      payloadInput: {
        readonly type: OrchestrationV2DomainEvent["type"];
        readonly payload: OrchestrationV2DomainEvent["payload"];
        readonly threadId?: ThreadId;
        readonly runId?: RunId | null;
        readonly nodeId?: NodeId | null;
        readonly occurredAt?: DateTime.Utc;
      },
    ) => {
      const threadId = payloadInput.threadId ?? input.threadId;
      const eventAt = (eventId: EventId, occurredAt: DateTime.Utc) => {
        const runId = payloadInput.runId ?? input.runId;
        const nodeId = payloadInput.nodeId ?? input.nodeId;
        // Optional keys must be absent, not undefined.
        return decodeDomainEvent({
          id: eventId,
          type: payloadInput.type,
          threadId,
          ...(runId === undefined ? undefined : { runId }),
          ...(nodeId === undefined ? undefined : { nodeId }),
          ...(input.event.driver === undefined ? undefined : { driver: input.event.driver }),
          ...(input.providerInstanceId === undefined
            ? undefined
            : { providerInstanceId: input.providerInstanceId }),
          ...(input.rawEventId === undefined ? undefined : { rawEventId: input.rawEventId }),
          occurredAt,
          ...(payloadInput.payload === undefined ? undefined : { payload: payloadInput.payload }),
        });
      };
      return Effect.flatMap(
        idAllocator.allocate.event({ threadId, providerSessionId: input.providerSessionId }),
        (eventId) =>
          payloadInput.occurredAt === undefined
            ? Effect.clockWith((clock) =>
                eventAt(eventId, DateTime.makeUnsafe(clock.currentTimeMillisUnsafe())),
              )
            : eventAt(eventId, payloadInput.occurredAt),
      );
    };

    const dismissNativeUserInputs = Effect.fn("ProviderEventIngestor.dismissNativeUserInputs")(
      function* (
        input: ProviderEventIngestInput,
        providerTurnId: ProviderTurnId,
        threadId = input.threadId,
        retained: ReadonlyArray<RuntimeRequestId> = [],
      ) {
        const pending = yield* projections.getPendingNativeUserInputs(threadId, providerTurnId);
        const now = yield* DateTime.now;
        const events: Array<OrchestrationV2DomainEvent> = [];
        const kept = new Set(retained);
        for (const request of pending.runtimeRequests) {
          if (kept.has(request.id)) continue;
          events.push(
            yield* makeDomainEvent(input, {
              type: "runtime-request.updated",
              threadId,
              nodeId: request.nodeId,
              payload: { ...request, status: "cancelled", resolvedAt: now },
            }),
          );
        }
        for (const node of pending.nodes) {
          if (node.runtimeRequestId !== null && kept.has(node.runtimeRequestId)) continue;
          events.push(
            yield* makeDomainEvent(input, {
              type: "node.updated",
              threadId,
              nodeId: node.id,
              runId: node.runId,
              payload: { ...node, status: "cancelled", completedAt: now },
            }),
          );
        }
        for (const item of pending.turnItems) {
          if (item.type === "user_input_request" && kept.has(item.requestId)) continue;
          events.push(
            yield* makeDomainEvent(input, {
              type: "turn-item.updated",
              threadId,
              nodeId: item.nodeId,
              runId: item.runId,
              payload: { ...item, status: "cancelled", completedAt: now, updatedAt: now },
            }),
          );
        }
        return events;
      },
    );

    /**
     * A native subagent's thread starts on the parent's model when the
     * provider names the real one later (a Claude agent file's model arrives
     * with the subagent's first reply). Clients read the thread's model and
     * effort, so move the thread to the reported selection, or to the reported
     * model alone when the provider reports no selection. Thread commands
     * rewrite the whole thread row under the thread's lock, so this read and
     * write take it too.
     */
    const syncNativeSubagentThread = Effect.fn("ProviderEventIngestor.syncNativeSubagentThread")(
      function* (input: ProviderEventIngestInput, subagent: OrchestrationV2Subagent) {
        const { childThreadId, model, startedAt } = subagent;
        if (subagent.origin !== "provider_native" || childThreadId === null) return [];
        const live = startedAt !== null && isOrchestrationV2WorkActive(subagent.status);
        if (!live && model === null && subagent.modelSelection === undefined) return [];
        // A manual settlement made after the task started still wins.
        const resumed = (thread: OrchestrationV2AppThread) =>
          live &&
          isProviderNativeSubagentThread(thread) &&
          thread.settledOverride === "settled" &&
          thread.settledAt !== null &&
          DateTime.isLessThanOrEqualTo(thread.settledAt, startedAt);
        const reportedSelection = ({ modelSelection }: { modelSelection: ModelSelection }) =>
          subagent.modelSelection ??
          (model === null || model === modelSelection.model
            ? modelSelection
            : // The parent's options belong to the parent's model.
              { instanceId: modelSelection.instanceId, model });
        const staleThread = projections.getThread(childThreadId).pipe(
          retryProviderStorageRead,
          Effect.map((thread) =>
            !resumed(thread) &&
            modelSelectionsEqual(thread.modelSelection, reportedSelection(thread))
              ? null
              : thread,
          ),
          Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }),
        );
        // Nearly every update already matches; only a mismatch takes the lock.
        if ((yield* staleThread) === null) return [];
        return yield* threadCommands.withLock(
          childThreadId,
          Effect.gen(function* () {
            const thread = yield* staleThread;
            if (thread === null) return [];
            const now = yield* DateTime.now;
            const payload = {
              ...thread,
              modelSelection: reportedSelection(thread),
              updatedAt: now,
            };
            const events: OrchestrationV2DomainEvent[] = [];
            if (!modelSelectionsEqual(thread.modelSelection, payload.modelSelection)) {
              events.push(
                yield* makeDomainEvent(input, {
                  type: "thread.model-selection-updated",
                  threadId: thread.id,
                  payload,
                  occurredAt: now,
                }),
              );
            }
            if (resumed(thread)) {
              events.push(
                yield* makeDomainEvent(input, {
                  type: "thread.unsettled",
                  threadId: thread.id,
                  payload: { ...payload, settledOverride: null, settledAt: null, unsettledAt: now },
                  occurredAt: now,
                }),
              );
            }
            return yield* eventSink.write({ events }).pipe(retryLockTimeout);
          }),
        );
      },
    );

    /**
     * The provider rewound its conversation outside T3. Retire the runs that
     * fell off its active branch with the same run, root-node, checkpoint and
     * request updates CheckpointRollbackService writes for a T3 revert. The run
     * reporting the rewind performed it and stays, so it keeps lastRunOrdinal.
     */
    const rollBackRewoundRuns = Effect.fn("ProviderEventIngestor.rollBackRewoundRuns")(function* (
      input: ProviderEventIngestInput,
      rewind: {
        readonly threadId: ThreadId;
        readonly providerThreadId: ProviderThreadId;
        readonly retainedNativeTurnIds: ReadonlySet<string>;
      },
    ) {
      const projection = yield* projections.getThreadRecords(rewind.threadId, [
        "runs",
        "attempts",
        "providerTurns",
        "nodes",
        "checkpoints",
      ]);
      const runs = runsOffNativeBranch({
        projection,
        providerThreadId: rewind.providerThreadId,
        retainedNativeTurnIds: rewind.retainedNativeTurnIds,
        reportingRunId: input.runId,
      });
      if (runs.length === 0) return [];
      const now = yield* DateTime.now;
      const eventId = () =>
        idAllocator.allocate.event({
          threadId: rewind.threadId,
          providerSessionId: input.providerSessionId,
        });
      const runIds = new Set(runs.map((run) => run.id));
      const events: Array<OrchestrationV2DomainEvent> = [];
      for (const checkpoint of projection.checkpoints) {
        if (checkpoint.status !== "ready" || checkpoint.runId === null) continue;
        if (!runIds.has(checkpoint.runId)) continue;
        events.push({
          id: yield* eventId(),
          type: "checkpoint.captured",
          threadId: rewind.threadId,
          runId: checkpoint.runId,
          nodeId: checkpoint.nodeId,
          providerInstanceId: input.providerInstanceId,
          occurredAt: now,
          payload: { ...checkpoint, status: "stale" },
        });
      }
      for (const run of runs) {
        const rootNode = projection.nodes.find((node) => node.id === run.rootNodeId);
        events.push({
          id: yield* eventId(),
          type: "run.updated",
          threadId: rewind.threadId,
          runId: run.id,
          ...(rootNode === undefined ? {} : { nodeId: rootNode.id }),
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...run, status: "rolled_back", completedAt: now },
        });
        if (rootNode !== undefined) {
          events.push({
            id: yield* eventId(),
            type: "node.updated",
            threadId: rewind.threadId,
            runId: run.id,
            nodeId: rootNode.id,
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: { ...rootNode, status: "rolled_back", completedAt: now },
          });
        }
      }
      events.push(
        ...(yield* closeUndoneTurnRequests(projections, {
          threadId: rewind.threadId,
          runIds,
          now,
          eventId,
        })),
      );
      return events;
    });

    const { stateDir } = yield* ServerConfig.ServerConfig;
    const homeDirectory = yield* HostProcess.HomeDirectory;
    const keptImages = new Set<string>();
    /**
     * Copies the pictures an item shows from a file path, so the chat still has
     * them after an agent deletes its temporary files. Each item and path is
     * copied once, off the ingest path.
     */
    const keepShownImages = (item: OrchestrationV2TurnItem) => {
      const filePaths =
        item.type === "assistant_message"
          ? item.streaming
            ? []
            : linkedImagePaths(item.text, homeDirectory)
          : "viewedImagePath" in item && typeof item.viewedImagePath === "string"
            ? [expandHomePath(item.viewedImagePath, homeDirectory)]
            : [];
      if (filePaths.length === 0) return Effect.void;
      return Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        for (const filePath of filePaths) {
          const kept = `${item.id}\n${filePath}`;
          if (keptImages.has(kept)) continue;
          if (keptImages.size >= 4096) keptImages.clear();
          keptImages.add(kept);
          yield* Effect.promise(() =>
            keepViewedImageCopy({ stateDir, threadId: item.threadId, filePath, now }),
          ).pipe(Effect.forkIn(scope, { startImmediately: true }));
        }
      });
    };
    const normalizeTurnItem = (
      input: ProviderEventIngestInput,
      turnItem: OrchestrationV2TurnItem,
    ) =>
      Effect.clockWith((clock) => {
        const payload = boundStreamingReasoningForStorage(
          boundCommandOutputForStorage(
            boundFileChangeForStorage(
              withViewedImagePath(stripUnservedToolOutputImageBytes(turnItem)),
            ),
          ),
        );
        if (!isNewTurnItemState(payload, clock.currentTimeMillisUnsafe())) {
          return Effect.succeed([]);
        }
        const events = Effect.map(
          makeDomainEvent(input, {
            type: "turn-item.updated",
            threadId: payload.threadId,
            payload,
            runId: payload.runId,
            nodeId: payload.nodeId,
          }),
          (event) => [event],
        );
        const kept = keepShownImages(payload);
        return kept === Effect.void ? events : Effect.andThen(kept, events);
      });
    const normalizeInput = (input: ProviderEventIngestInput) =>
      Effect.mapError(
        // Most events are items, streamed word by word; the others may read what is stored.
        input.event.type === "turn_item.updated"
          ? normalizeTurnItem(input, input.event.turnItem)
          : normalizeEvent(input),
        (cause) =>
          new ProviderEventNormalizeError({
            providerSessionId: input.providerSessionId,
            threadId: input.threadId,
            providerEvent: input.event,
            cause,
          }),
      );
    const normalizeEvent = Effect.fnUntraced(function* (input: ProviderEventIngestInput) {
      switch (input.event.type) {
        case "app_thread.created": {
          const offered = input.event.appThread;
          const existing = yield* projections.getThread(offered.id).pipe(
            Effect.catchTags({
              ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
            }),
          );
          if (
            existing !== null &&
            (input.event.createOnly === true ||
              (existing.title === offered.title &&
                modelSelectionsEqual(existing.modelSelection, offered.modelSelection)))
          )
            return [];
          const now = yield* DateTime.now;
          return [
            yield* makeDomainEvent(input, {
              type: existing === null ? "thread.created" : "thread.metadata-updated",
              threadId: offered.id,
              payload:
                existing === null
                  ? offered
                  : {
                      ...existing,
                      title: offered.title,
                      modelSelection: offered.modelSelection,
                      updatedAt: now,
                    },
              occurredAt: now,
            }),
          ];
        }
        case "provider_session.updated":
          return [
            yield* makeDomainEvent(input, {
              type: "provider-session.updated",
              payload: input.event.providerSession,
            }),
          ];
        case "provider_thread.updated": {
          const threadId = input.event.providerThread.appThreadId ?? input.threadId;
          const mode = input.event.reportedRuntimeMode;
          if (mode !== undefined) {
            const thread = yield* projections.getThread(threadId).pipe(
              Effect.catchTags({
                ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
              }),
            );
            if (
              thread === null ||
              thread.activeProviderThreadId !== input.event.providerThread.id ||
              thread.providerInstanceId !== input.providerInstanceId ||
              thread.runtimeMode !== mode.previous
            )
              return [];
            const now = yield* DateTime.now;
            return [
              yield* makeDomainEvent(input, {
                type: "thread.runtime-mode-updated",
                threadId,
                payload: { ...thread, runtimeMode: mode.current },
                occurredAt: now,
              }),
            ];
          }
          const updated = yield* makeDomainEvent(input, {
            type: "provider-thread.updated",
            threadId,
            payload: input.event.providerThread,
          });
          return input.event.retainedNativeTurnIds === undefined
            ? [updated]
            : [
                updated,
                ...(yield* rollBackRewoundRuns(input, {
                  threadId,
                  providerThreadId: input.event.providerThread.id,
                  retainedNativeTurnIds: new Set(input.event.retainedNativeTurnIds),
                })),
              ];
        }
        case "provider_turn.updated":
          return [
            ...(["completed", "interrupted", "failed", "cancelled"].includes(
              input.event.providerTurn.status,
            )
              ? yield* dismissNativeUserInputs(
                  input,
                  input.event.providerTurn.id,
                  input.event.threadId,
                  input.event.retainedRuntimeRequestIds,
                )
              : []),
            yield* makeDomainEvent(input, {
              type: "provider-turn.updated",
              ...(input.event.threadId === undefined ? {} : { threadId: input.event.threadId }),
              payload: input.event.providerTurn,
              nodeId: input.event.providerTurn.nodeId,
            }),
          ];
        case "node.updated":
          // Adapters send an unchanged node again with each text delta. Compare with the
          // stored node, not the last one sent, because the server also writes nodes.
          if (yield* projections.isNodeStored(input.event.node)) return [];
          return [
            yield* makeDomainEvent(input, {
              type: "node.updated",
              threadId: input.event.node.threadId,
              payload: input.event.node,
              runId: input.event.node.runId,
              nodeId: input.event.node.id,
            }),
          ];
        case "subagent.updated":
          return [
            yield* makeDomainEvent(input, {
              type: "subagent.updated",
              threadId: input.event.subagent.threadId,
              payload: input.event.subagent,
              runId: input.event.subagent.runId,
              nodeId: input.event.subagent.id,
            }),
          ];
        case "message.updated":
          return [
            yield* makeDomainEvent(input, {
              type: "message.updated",
              threadId: input.event.message.threadId,
              payload: input.event.message,
              runId: input.event.message.runId,
              nodeId: input.event.message.nodeId,
            }),
          ];
        case "turn_item.updated":
          return yield* normalizeTurnItem(input, input.event.turnItem);
        case "steer.updated": {
          const item = yield* projections.getTurnItem({
            threadId: input.event.threadId,
            itemId: idAllocator.derive.userTurnItem({ messageId: input.event.messageId }),
          });
          // Even after a carrier was admitted, a later native read prevents another
          // restart from carrying the original prompt through a silent continuation.
          // Only a matched Claude prompt UUID, Codex client id or Muse command id can exclude
          // a message from replay. Pi and older Codex infer the row in FIFO order.
          const confirmsRead =
            (input.event.driver === "claudeAgent" ||
              input.event.driver === "codex" ||
              input.event.driver === "muse") &&
            item?.type === "user_message" &&
            input.event.status === "completed" &&
            !input.event.unconfirmed &&
            item.steerDeliveryRunId !== input.event.runId;
          if (
            (item?.type !== "user_message" && item?.type !== "notification") ||
            item.runId !== input.event.runId ||
            (item.type === "user_message" &&
              item.inputIntent !== "steer" &&
              item.inputIntent !== "promoted_queued_to_steer") ||
            (!confirmsRead &&
              ((item.type === "user_message" && item.steerDeliveryRunId !== undefined) ||
                item.status === input.event.status)) ||
            (item.status !== "pending" && item.status !== "completed")
          ) {
            return [];
          }
          const occurredAt = yield* DateTime.now;
          return [
            yield* makeDomainEvent(input, {
              type: "turn-item.updated",
              threadId: item.threadId,
              payload: {
                ...item,
                ...(confirmsRead ? { steerDeliveryRunId: input.event.runId } : {}),
                status: input.event.status,
                completedAt: input.event.status === "pending" ? null : occurredAt,
                updatedAt: occurredAt,
              },
              runId: item.runId,
              nodeId: item.nodeId,
              occurredAt,
            }),
          ];
        }
        case "runtime_request.updated":
          return [
            yield* makeDomainEvent(input, {
              type: "runtime-request.updated",
              ...(input.event.threadId === undefined ? {} : { threadId: input.event.threadId }),
              payload: input.event.runtimeRequest,
              nodeId: input.event.runtimeRequest.nodeId,
            }),
          ];
        case "plan.updated": {
          const occurredAt = yield* DateTime.now;
          const plan = input.event.plan;
          const previous = yield* projections.getPlan(plan.threadId, plan.id);
          // A new proposal replaces the ones before it, or its chat would still say "Plan ready"
          // for them after this one is carried out.
          const replaced =
            plan.kind === "proposed_plan" &&
            plan.status === "active" &&
            (previous === undefined || previous.status === "draft")
              ? yield* projections.getOpenProposedPlans(plan.threadId)
              : [];
          const payload =
            plan.kind === "todo_list"
              ? withPlanStepDurations(
                  plan,
                  previous?.kind === "todo_list" ? previous : undefined,
                  occurredAt,
                )
              : plan;
          return yield* Effect.forEach(
            [...replaced.map((open) => ({ ...open, status: "superseded" as const })), payload],
            (changed) =>
              makeDomainEvent(input, {
                type: "plan.updated",
                threadId: changed.threadId,
                payload: changed,
                runId: changed.runId,
                nodeId: changed.nodeId,
                occurredAt,
              }),
          );
        }
        case "background_work.lost":
        case "command_output.delta":
          // The session manager handles these before ingestion.
          return [];
        case "turn.terminal":
          const dismissed = yield* dismissNativeUserInputs(
            input,
            input.event.providerTurnId,
            undefined,
            input.event.retainedRuntimeRequestIds,
          );
          if (input.event.status === "completed" && input.event.emptyWakeMessageId !== undefined) {
            const item = yield* projections.getTurnItem({
              threadId: input.threadId,
              itemId: idAllocator.derive.userTurnItem({
                messageId: input.event.emptyWakeMessageId,
              }),
            });
            // Keep the delivery complete. Cancelling it would requeue the notification.
            if (
              item?.type === "notification" &&
              item.runId === input.runId &&
              item.source.kind === "background_task" &&
              item.outcome === "updated" &&
              item.status === "completed" &&
              !item.emptyWake &&
              !item.modelSwitch
            ) {
              return [
                ...dismissed,
                yield* makeDomainEvent(input, {
                  type: "turn-item.updated",
                  payload: { ...item, emptyWake: true, updatedAt: yield* DateTime.now },
                  runId: item.runId,
                  nodeId: item.nodeId,
                }),
              ];
            }
          }
          if (input.event.status !== "failed") {
            return dismissed;
          }
          const occurredAt = yield* DateTime.now;
          // A turn that failed because the kernel killed the agent for
          // memory would otherwise read as a plain provider crash.
          const failure = (yield* agentScope.oomKilled(input.threadId))
            ? { ...input.event.failure, message: "Killed: out of memory.", code: "oom_kill" }
            : input.event.failure;
          return [
            ...dismissed,
            yield* makeDomainEvent(input, {
              type: "turn-item.updated",
              payload: makeProviderFailureTurnItem({
                driver: input.event.driver,
                threadId: input.threadId,
                runId: input.runId ?? null,
                nodeId: input.nodeId ?? null,
                providerThreadId: input.event.providerThreadId,
                providerTurnId: input.event.providerTurnId,
                itemOrdinal: input.event.failureItemOrdinal,
                failure,
                ...(input.event.retry === undefined ? {} : { retry: input.event.retry }),
                ...(input.event.retryStartedAt === undefined
                  ? {}
                  : { retryStartedAt: input.event.retryStartedAt }),
                occurredAt,
              }),
            }),
          ];
      }
    });

    type IngestInput = Parameters<ProviderEventIngestorV2Shape["ingestNormalized"]>[0];
    const scope = yield* Scope.Scope;
    const storeEvents = Effect.fnUntraced(function* (input: IngestInput) {
      const events = yield* retryFailedStorageRead(normalizeInput(input));
      if (events.length === 0) {
        return [];
      }
      const mapWriteError = (cause: unknown) =>
        new ProviderEventPublishError({
          providerSessionId: input.providerSessionId,
          eventCount: events.length,
          cause,
        });
      const update = events[0];
      const placement =
        input.event.type === "steer.updated" &&
        input.event.status === "completed" &&
        input.event.atPromptStart &&
        update?.type === "turn-item.updated" &&
        update.payload.type === "user_message"
          ? { moveTurnItemToEnd: update.payload.id }
          : {};
      const effects = stopRewoundSubagents(input, events);
      if (input.writeIfProviderThreadOwner !== undefined) {
        const ownerResult = yield* eventSink
          .writeIfProviderThreadOwner({
            guardPendingUserInputCancellations: true,
            ...placement,
            ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
            ...input.writeIfProviderThreadOwner,
            events,
            effects,
          })
          .pipe((write) => retryLockTimeoutAs(write, mapWriteError));
        return ownerResult.storedEvents;
      }
      if (input.writeIfRunCurrent === undefined && effects.length > 0) {
        return yield* eventSink
          .writeWithEffects({ events, effects })
          .pipe((write) => retryLockTimeoutAs(write, mapWriteError));
      }
      if (input.writeIfRunCurrent === undefined) {
        return yield* eventSink
          .write({
            ...(input.unlessMovedRunId === undefined
              ? {}
              : { unlessMovedRunId: input.unlessMovedRunId }),
            guardPendingUserInputCancellations: true,
            ...placement,
            ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
            events,
          })
          .pipe((write) => retryLockTimeoutAs(write, mapWriteError));
      }
      const result = yield* eventSink
        .writeIfRunCurrent({
          guardPendingUserInputCancellations: true,
          ...placement,
          ...(input.commandId === undefined ? {} : { commandId: input.commandId }),
          threadId: input.threadId,
          ...input.writeIfRunCurrent,
          events,
          effects,
        })
        .pipe((write) => retryLockTimeoutAs(write, mapWriteError));
      return result.storedEvents;
    });

    const recheckWorktreeBranch = (
      input: IngestInput,
      threadId: ThreadId,
      storedEvents: ReadonlyArray<OrchestrationV2StoredEvent>,
    ) =>
      Effect.gen(function* () {
        const created = storedEvents.find((stored) => stored.event.type === "thread.created");
        if (created?.event.type !== "thread.created") return storedEvents;
        const child = created.event.payload;
        if (
          child.worktreePath === null ||
          child.branch === null ||
          // Configured prefixes can also be empty, nested or flattened by a collision.
          (!isTemporaryWorktreeBranch(child.branch) && !/(?:^|[-/])[a-f0-9]{8}$/.test(child.branch))
        )
          return storedEvents;
        // Git renames before scanning committed threads. If that scan missed this
        // creation, HEAD already has the new name, even if the parent moved away.
        const branch = yield* git.resolveBranchName(child.worktreePath, "HEAD");
        if (branch === null || branch === child.branch) return storedEvents;
        const now = yield* DateTime.now;
        const event = yield* makeDomainEvent(input, {
          type: "thread.metadata-updated",
          threadId: child.id,
          payload: { ...child, branch, updatedAt: now },
          occurredAt: now,
        });
        const synced = yield* eventSink.write({ events: [event] });
        return [...storedEvents, ...synced];
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Native thread worktree branch recheck failed", {
            threadId,
            cause,
          }).pipe(Effect.as(storedEvents)),
        ),
      );

    const recordTurnAnalytics = (
      input: IngestInput,
      driver: ProviderAdapter.ProviderAdapterV2Event["driver"],
      providerTurn: OrchestrationV2ProviderTurn,
    ) => {
      if (
        providerTurn.status !== "completed" &&
        providerTurn.status !== "failed" &&
        providerTurn.status !== "interrupted" &&
        providerTurn.status !== "cancelled"
      )
        return Effect.void;
      const key = `${input.providerInstanceId}:${providerTurn.id}`;
      if (completedTurnAnalytics.has(key)) return Effect.void;
      completedTurnAnalytics.add(key);
      if (completedTurnAnalytics.size > 4096) {
        const oldest = completedTurnAnalytics.values().next().value;
        if (oldest !== undefined) completedTurnAnalytics.delete(oldest);
      }
      return analytics.record(
        providerTurnAnalyticsProperties({
          driver,
          providerTurn,
          ...(input.analyticsContext === undefined ? {} : { context: input.analyticsContext }),
        }),
      );
    };

    /** Stores the event, with the follow-up its type needs. Most types need none. */
    const ingest = (
      input: IngestInput,
    ): Effect.Effect<
      ReadonlyArray<OrchestrationV2StoredEvent>,
      ProviderEventNormalizeError | ProviderEventPublishError
    > => {
      const event = input.event;
      const stored = storeEvents(input);
      switch (event.type) {
        case "app_thread.created":
          return threadCommands.withLock(
            event.appThread.id,
            Effect.flatMap(stored, (storedEvents) =>
              recheckWorktreeBranch(input, event.appThread.id, storedEvents),
            ),
          );
        case "subagent.updated":
          return Effect.flatMap(stored, (storedEvents) =>
            storedEvents.length === 0
              ? Effect.succeed(storedEvents)
              : syncNativeSubagentThread(input, event.subagent).pipe(
                  Effect.map((synced) => [...storedEvents, ...synced]),
                  Effect.mapError(
                    (cause) =>
                      new ProviderEventPublishError({
                        providerSessionId: input.providerSessionId,
                        eventCount: 1,
                        cause,
                      }),
                  ),
                ),
          );
        case "turn_item.updated":
          return teamBoard === undefined || !shouldRefreshAfterTool(event.turnItem)
            ? stored
            : Effect.tap(stored, (storedEvents) =>
                storedEvents.length === 0
                  ? Effect.void
                  : teamBoard.refreshAfterTool(event.turnItem.threadId),
              );
        case "provider_turn.updated":
          return Effect.tap(stored, (storedEvents) =>
            storedEvents.length === 0
              ? Effect.void
              : recordTurnAnalytics(input, event.driver, event.providerTurn),
          );
        case "steer.updated":
          return threadCommands.withLock(event.threadId, stored);
        case "provider_thread.updated":
          return event.reportedRuntimeMode === undefined
            ? stored
            : threadCommands.withLock(event.providerThread.appThreadId ?? input.threadId, stored);
        case "runtime_request.updated":
          return isLiveTurnQuestion(event.runtimeRequest)
            ? // A steer checks for the new question under the same lock.
              threadCommands.withLock(event.threadId ?? input.threadId, stored)
            : stored;
        default:
          return stored;
      }
    };

    /** Whether the event is only a row to store, so it can share a write with its neighbours. */
    const isPlainRow = ({ event }: ProviderEventIngestInput) => {
      switch (event.type) {
        case "message.updated":
        case "node.updated":
        case "turn_item.updated":
          return true;
        default:
          return false;
      }
    };
    // Everything that stands in the line goes before a Stop that comes next. So a chat with many
    // rows waiting takes a few at a time. Four saves most of what sharing a write saves.
    const MAX_ROWS_TOGETHER = 4;
    const storeRowsTogether = Effect.fnUntraced(function* (
      inputs: ReadonlyArray<ProviderEventIngestInput>,
    ) {
      const [first] = inputs;
      if (first === undefined) return;
      if (inputs.length === 1) return yield* Effect.asVoid(ingest(first));
      const events: Array<OrchestrationV2DomainEvent> = [];
      const usedTools = new Set<ThreadId>();
      // The rows before one that cannot be read are stored before it fails the run.
      const read = yield* Effect.forEach(
        inputs,
        (input) =>
          Effect.map(retryFailedStorageRead(normalizeInput(input)), (normalized) => {
            events.push(...normalized);
            if (
              normalized.length > 0 &&
              input.event.type === "turn_item.updated" &&
              shouldRefreshAfterTool(input.event.turnItem)
            )
              usedTools.add(input.event.turnItem.threadId);
          }),
        { discard: true },
      ).pipe(Effect.exit);
      if (events.length === 0) return yield* read;
      const save = (rows: ReadonlyArray<OrchestrationV2DomainEvent>) =>
        eventSink
          .write({ guardPendingUserInputCancellations: true, events: rows })
          .pipe(retryLockTimeout);
      yield* save(events).pipe(
        // Nothing of a failed write is stored. The rows before a bad one still belong in the chat.
        // Storage that is away has been waited for already, and is away for each of them.
        Effect.catchIf(
          (error) => !isStorageUnavailable(error),
          () => Effect.forEach(events, (event) => save([event]), { discard: true }),
        ),
        Effect.mapError(
          (cause) =>
            new ProviderEventPublishError({
              providerSessionId: first.providerSessionId,
              eventCount: events.length,
              cause,
            }),
        ),
      );
      if (teamBoard !== undefined) {
        for (const threadId of usedTools) yield* teamBoard.refreshAfterTool(threadId);
      }
      return yield* read;
    });
    const ingestTogether: ProviderEventIngestorV2Shape["ingestTogether"] = Effect.fnUntraced(
      function* (inputs) {
        let rows: Array<ProviderEventIngestInput> = [];
        // A node is compared with its stored row, so its next state needs the last one stored.
        const nodes = new Set<NodeId>();
        const storeRows = Effect.suspend(() => {
          const ready = rows;
          rows = [];
          nodes.clear();
          return storeRowsTogether(ready);
        });
        for (const input of inputs) {
          if (!isPlainRow(input)) {
            yield* storeRows;
            yield* ingest(input);
            continue;
          }
          const node = input.event.type === "node.updated" ? input.event.node.id : undefined;
          if (rows.length === MAX_ROWS_TOGETHER || (node !== undefined && nodes.has(node)))
            yield* storeRows;
          if (node !== undefined) nodes.add(node);
          rows.push(input);
        }
        yield* storeRows;
      },
    );
    return ProviderEventIngestorV2.of({
      normalize: (input) => normalizeInput(input),
      ingestTogether: (inputs) =>
        ingestTogether(inputs).pipe(Effect.provideService(ProviderStorageRetry, "bounded")),
      ingestNormalized: (input) =>
        ingest(input).pipe(Effect.provideService(ProviderStorageRetry, "bounded")),
    });
  }),
);
