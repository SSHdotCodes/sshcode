import { formatProviderUpdateRequiredNotice } from "@t3tools/client-runtime/providerUpdateRequiredModels";
import {
  EventId,
  MOVE_NOTICE_PREFIX,
  TurnItemId,
  type ThreadId,
  isOrchestrationV2WorkActive,
  isProviderAvailable,
  resolveProjectProviderInstanceEnabled,
  type ModelSelection,
  type CommandId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
  type ProviderSessionId,
  type ProviderTurnId,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type ServerProvider,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import { usageWindowsForModel } from "@t3tools/shared/accountBalance";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { isUsageWindowLimited } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { assertProviderInstanceEnabled } from "./ProviderInstancePolicy.ts";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { restartContinuationRun } from "./RestartContinuation.ts";
import { nextAutomaticProviderRetry } from "./ProviderRetry.ts";
import { WORKSPACE_PREPARATION_INPUT } from "./workspacePreparation.ts";
import {
  EffectOutboxV2,
  pendingAccountMove,
  type PendingOrchestrationEffectV2,
} from "./EffectOutbox.ts";
import { ProviderAdapterRegistryV2 } from "./ProviderAdapterRegistry.ts";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { ProviderSwitchServiceV2, type ProviderSwitchPlanV2 } from "./ProviderSwitchService.ts";
import { accountUnavailable } from "../provider/accountAvailability.ts";
import {
  cancelledRosterTaskWork,
  cancelledTurnItemWork,
  mergeRestartCancelledBackgroundWork,
  rosterTaskWakesAgent,
  withDriverShellWake,
} from "./RestartBackgroundNote.ts";

export class AccountMoveUnavailableError extends Schema.TaggedError<AccountMoveUnavailableError>()(
  "AccountMoveUnavailableError",
  { reason: Schema.String },
) {
  override get message() {
    return this.reason;
  }
}

function accountLimit(provider: ServerProvider, model: string, now: number) {
  return (
    accountUnavailable(provider, now, model)?.reason ??
    (usageWindowsForModel(provider, model).some(
      (window) =>
        isUsageWindowLimited(window) &&
        (window.resetsAt === undefined || Date.parse(window.resetsAt) > now),
    )
      ? "Usage limit reached."
      : undefined)
  );
}

function destinationBlocker(provider: ServerProvider, model: string, now: number) {
  const name = provider.displayName ?? provider.instanceId;
  if (provider.auth.status === "unauthenticated") return `${name} is signed out.`;
  const refusal = accountLimit(provider, model, now);
  if (refusal !== undefined) return `${name}: ${refusal}`;
  if (
    !provider.enabled ||
    !provider.installed ||
    !isProviderAvailable(provider) ||
    provider.status === "error" ||
    provider.status === "disabled"
  )
    return provider.unavailableReason ?? provider.message ?? `${name} is unavailable.`;
  const update = provider.updateRequiredModels?.find((entry) => entry.slug === model);
  if (update)
    return formatProviderUpdateRequiredNotice({
      driver: provider.driver,
      updateRequiredModels: [update],
    });
  return provider.models.find((entry) => entry.slug === model || entry.aliases?.includes(model))
    ?.unavailableReason;
}

type MoveRecords = Pick<
  OrchestrationV2ThreadProjection,
  "runs" | "attempts" | "nodes" | "subagents" | "turnItems" | "providerThreads" | "checkpointScopes"
>;
type WithoutId<Event> = Event extends OrchestrationV2DomainEvent ? Omit<Event, "id"> : never;
type MoveEvent = WithoutId<OrchestrationV2DomainEvent>;

/** A queued run, its attempt, its root and its checkpoint all start on the same native thread. */
export function moveQueue(
  records: MoveRecords,
  queuedRuns: ReadonlyArray<OrchestrationV2Run>,
  previous: ModelSelection,
  target: ModelSelection,
  queueThreadId: NonNullable<OrchestrationV2Run["providerThreadId"]>,
  preserveQueuedOptions: boolean,
  /** A moved turn can no longer take a steer; a turn that stays where it is still can. */
  keepSteer: boolean,
  now: DateTime.Utc,
) {
  const events: MoveEvent[] = [];
  const base = {
    occurredAt: now,
    providerInstanceId: target.instanceId,
  };
  for (const run of queuedRuns) {
    const entry = { ...base, threadId: run.threadId, runId: run.id };
    const { steerWhenLiveRunId, ...queued } = run;
    events.push({
      ...entry,
      type: "run.updated",
      payload: {
        ...queued,
        ...(keepSteer && steerWhenLiveRunId !== undefined ? { steerWhenLiveRunId } : {}),
        // Options a message chose for itself survive an account change; the replaced
        // selection's own options do not.
        modelSelection:
          preserveQueuedOptions &&
          run.modelSelection.model === target.model &&
          !modelSelectionsEqual(run.modelSelection, previous)
            ? { ...run.modelSelection, instanceId: target.instanceId }
            : target,
        providerInstanceId: target.instanceId,
        providerThreadId: queueThreadId,
      },
    });
    const attempt = records.attempts.find((row) => row.id === run.activeAttemptId);
    if (attempt)
      events.push({
        ...entry,
        type: "run-attempt.updated",
        payload: {
          ...attempt,
          providerInstanceId: target.instanceId,
          providerThreadId: queueThreadId,
        },
      });
    const node = records.nodes.find((row) => row.id === run.rootNodeId);
    if (node && node.providerThreadId !== queueThreadId) {
      events.push({
        ...entry,
        type: "node.updated",
        payload: { ...node, providerThreadId: queueThreadId },
      });
      const scope = records.checkpointScopes.find((row) => row.id === node.checkpointScopeId);
      if (scope)
        events.push({
          ...entry,
          type: "checkpoint-scope.created",
          payload: { ...scope, providerThreadId: queueThreadId },
        });
    }
  }
  return events;
}

export const ACCOUNT_MOVE_COMMAND_WAIT_MS = 15 * 60_000;
type PendingMove = NonNullable<OrchestrationV2AppThread["pendingAccountMove"]>;

/** Tell the chat why a pending account switch was called off. */
export function accountMoveCalledOff(
  move: PendingMove,
  threadId: ThreadId,
  reason: string,
  now: DateTime.Utc,
): OrchestrationV2DomainEvent {
  const id = TurnItemId.make(`${MOVE_NOTICE_PREFIX}account:${move.requestId}`);
  return {
    id: EventId.make(`notice:${id}`),
    type: "turn-item.updated",
    threadId,
    occurredAt: now,
    payload: {
      id,
      threadId,
      type: "system_notice",
      message: `Did not switch to ${move.accountName}. ${reason}`,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      // Placed after the chat's latest turn when stored.
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    },
  };
}

export function accountMoveHasDeadline(move: PendingMove | undefined): boolean {
  return move?.waitingForCommand === true || move?.waitingForAgentWake === true;
}

export type AccountMoveBoundary =
  | { readonly type: "deadline" }
  | { readonly type: "session-ended"; readonly providerSessionId: ProviderSessionId }
  | { readonly type: "turn"; readonly runId: OrchestrationV2Run["id"] }
  | {
      readonly type: "step" | "command";
      readonly runId: OrchestrationV2Run["id"] | null;
      readonly providerThreadId: OrchestrationV2Run["providerThreadId"];
      readonly providerTurnId?: ProviderTurnId | null;
      readonly at: DateTime.Utc;
      readonly wakesAgent?: boolean;
    };

/** Read the completion after the adapter's result has committed to the conversation. */
export function accountMoveItemBoundary(
  item: OrchestrationV2TurnItem,
  at: DateTime.Utc,
): AccountMoveBoundary | undefined {
  if (item.providerThreadId == null || item.status !== "completed") return;
  const boundary = {
    runId: item.runId,
    providerThreadId: item.providerThreadId,
    providerTurnId: item.providerTurnId ?? null,
    at,
  };
  switch (item.type) {
    case "command_execution":
      if (item.input !== WORKSPACE_PREPARATION_INPUT) return { ...boundary, type: "command" };
      return;
    case "dynamic_tool":
    case "file_change":
    case "file_search":
    case "web_search":
      return { ...boundary, type: "step" };
    case "subagent":
      if (item.origin === "provider_native") return { ...boundary, type: "step" };
  }
}

const inFlightStatuses = ["pending", "running", "waiting"] as const;

function blocksToolBoundary(item: OrchestrationV2TurnItem): boolean {
  // Active native items can be tools or their open requests. Prose, plans and
  // app-owned work do not participate in the provider's tool lifecycle.
  switch (item.type) {
    case "assistant_message":
    case "reasoning":
    case "proposed_plan":
    case "todo_list":
      return false;
    case "subagent":
      return item.origin === "provider_native";
    case "command_execution":
      return item.input !== WORKSPACE_PREPARATION_INPUT;
    default:
      return true;
  }
}

function workCutByMove(records: MoveRecords, source: OrchestrationV2Run) {
  const native = records.providerThreads.find((row) => row.id === source.providerThreadId);
  if (!native) return [];
  const nativeIds = new Set<string>();
  const work = records.turnItems.flatMap((item) => {
    if (
      (item.status !== "pending" && item.status !== "running" && item.status !== "waiting") ||
      (item.type === "subagent" && item.origin === "app_owned") ||
      (item.type === "command_execution" && item.input === WORKSPACE_PREPARATION_INPUT) ||
      (item.providerThreadId !== native.id && item.runId !== source.id)
    )
      return [];
    const cut = cancelledTurnItemWork(item);
    if (!cut) return [];
    if (item.nativeItemRef?.nativeId) nativeIds.add(item.nativeItemRef.nativeId);
    return [withDriverShellWake(cut, native.driver)];
  });
  for (const task of native.pendingBackgroundTasks ?? []) {
    if (!nativeIds.has(task.taskId))
      work.push(withDriverShellWake(cancelledRosterTaskWork(task), native.driver));
  }
  return work;
}

function cutBackgroundWork(
  records: MoveRecords,
  source: OrchestrationV2Run,
  now: DateTime.Utc,
  work: ReturnType<typeof workCutByMove>,
) {
  const events: MoveEvent[] = [];
  const base = { threadId: source.threadId, occurredAt: now };
  if (work.length)
    events.push({
      ...base,
      providerInstanceId: source.providerInstanceId,
      runId: source.id,
      type: "run.background-work-cancelled",
      payload: {
        runId: source.id,
        restartCancelledBackgroundWork: mergeRestartCancelledBackgroundWork(
          source.restartCancelledBackgroundWork ?? [],
          work,
        ),
      },
    });
  for (const task of records.subagents) {
    if (
      task.origin === "app_owned" &&
      task.runId === source.id &&
      task.completionWake === "settled_only" &&
      isOrchestrationV2WorkActive(task.status)
    )
      events.push({
        ...base,
        providerInstanceId: task.providerInstanceId,
        runId: source.id,
        nodeId: task.id,
        type: "subagent.updated",
        payload: { ...task, completionWake: "always", updatedAt: now },
      });
  }
  return events;
}

export const makeAccountMove = Effect.gen(function* () {
  const store = yield* ProjectionStoreV2;
  const settings = yield* ServerSettingsService;
  const registry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const ids = yield* IdAllocator.IdAllocatorV2;
  const outbox = yield* EffectOutboxV2;
  const switches = yield* ProviderSwitchServiceV2;
  const sessions = yield* ProviderSessionManagerV2;
  const adapters = yield* ProviderAdapterRegistryV2;
  const displayName = (instanceId: ModelSelection["instanceId"]) =>
    Option.isNone(registry)
      ? Effect.succeed(instanceId)
      : registry.value.getProviders.pipe(
          Effect.map(
            (providers) =>
              providers.find((p) => p.instanceId === instanceId)?.displayName ?? instanceId,
          ),
        );
  const prepare = Effect.fn("AccountMove.prepare")(function* (
    current: Pick<OrchestrationV2ThreadProjection, "thread" | "runs">,
    commandId: CommandId,
    target: ModelSelection,
    plan: ProviderSwitchPlanV2,
    now: DateTime.Utc,
    options: { readonly force?: boolean; readonly boundary?: AccountMoveBoundary },
  ) {
    const threadId = current.thread.id;
    const latest = latestExecutedRun(current.runs);
    if (!latest) return;
    const pending = yield* pendingAccountMove(outbox, latest.id);
    const deferred = current.thread.pendingAccountMove;
    const { boundary } = options;
    const sameSource = deferred?.sourceRunId === latest.id;
    if (
      boundary &&
      (!deferred ||
        latest.providerInstanceId !== plan.currentInstanceId ||
        (sameSource &&
          deferred.waitingForAgentWake &&
          boundary.type !== "deadline" &&
          boundary.type !== "session-ended") ||
        (boundary.type === "deadline" && !accountMoveHasDeadline(deferred)) ||
        (boundary.type === "turn" && boundary.runId !== latest.id) ||
        ((boundary.type === "step" || boundary.type === "command") &&
          (boundary.providerThreadId !== latest.providerThreadId ||
            DateTime.toEpochMillis(boundary.at) < deferred.requestedAtMs ||
            (!(
              boundary.type === "command" &&
              boundary.runId === null &&
              deferred.waitingForCommand
            ) &&
              (boundary.runId !== latest.id || boundary.providerTurnId == null)))))
    )
      return { events: [], inFlight: false, deferred };

    const accountChange = plan.instanceChanged && plan.transition.type === "restart_and_resume";
    // Runs queued under the replaced selection follow the person's choice even when nothing moves.
    if (
      !pending &&
      !deferred &&
      !accountChange &&
      !current.runs.some((run) => run.status === "queued")
    )
      return;
    const readRecords = store.getThreadRecords(
      threadId,
      [
        "runs",
        "attempts",
        "nodes",
        "subagents",
        "providerThreads",
        "providerSessions",
        "providerTurns",
        "turnItems",
        "runtimeRequests",
        "checkpointScopes",
      ],
      {
        turnItemTypes: ["command_execution", "dynamic_tool", "subagent"],
        turnItemStatuses: inFlightStatuses,
        liveNodesOnly: true,
      },
    );
    const movableSource = (records: Effect.Success<typeof readRecords>) => {
      const source = latestExecutedRun(records.runs);
      return source &&
        source.providerInstanceId === plan.currentInstanceId &&
        (["running", "starting", "preparing"].includes(source.status) ||
          // A retry is still waiting for this turn to finish. Treat the choice just as if
          // it came before the transient failure, while the provider was still working.
          (source.status === "failed" && source.automaticProviderRetry?.status === "scheduled") ||
          // "Waiting" is checkpoint capture. Work the provider still owns can outlive it.
          ((source.status === "waiting" || source.status === "completed") &&
            (restartContinuationRun(records, now)?.id === source.id ||
              workCutByMove(records, source).some((entry) => entry.kind === "shell"))))
        ? source
        : undefined;
    };
    let records = yield* readRecords;
    const latestRootTurn = (records: Effect.Success<typeof readRecords>, run: OrchestrationV2Run) =>
      records.providerTurns.findLast(
        (turn) => turn.runAttemptId === run.activeAttemptId && turn.nodeId === run.rootNodeId,
      );
    if (boundary?.type === "command" && boundary.runId === null && !sameSource && deferred) {
      // The buffered wake already took over. A roster update cannot cut it
      // before its own safe point or keep a deadline for the shell that ended.
      return {
        events: [],
        inFlight: false,
        deferred: workCutByMove(records, latest).some((entry) => entry.kind === "shell")
          ? deferred
          : { ...deferred, waitingForCommand: false },
      };
    }
    if (boundary?.type === "step" || boundary?.type === "command") {
      const activeTurn = latestRootTurn(records, latest);
      if (
        boundary.runId !== null &&
        (boundary.providerTurnId !== activeTurn?.id ||
          (activeTurn?.status !== "running" &&
            (boundary.type !== "command" || !deferred?.waitingForCommand)))
      )
        return { events: [], inFlight: false, deferred };
      if (
        activeTurn?.status === "running" &&
        (yield* store.getThreadRecords(threadId, ["turnItems"], {
          turnItemRunId: latest.id,
          turnItemStatuses: inFlightStatuses,
        })).turnItems.some(
          (item) => item.providerTurnId === activeTurn.id && blocksToolBoundary(item),
        )
      ) {
        if (
          boundary.type === "command" &&
          deferred?.waitingForCommand &&
          !workCutByMove(records, latest).some((entry) => entry.kind === "shell")
        )
          return {
            events: [],
            inFlight: false,
            deferred: { ...deferred, waitingForCommand: false },
          };
        return { events: [], inFlight: false, deferred };
      }
    }
    let source = pending ? latest : accountChange ? movableSource(records) : undefined;
    let providers: ReadonlyArray<ServerProvider> = [];
    let destination: ServerProvider | undefined;
    // An idle chat has nothing to move: do not wait on a quota refresh for it.
    if (source !== undefined && !boundary) {
      // A bounded quota refresh can outlast the turn. Decide against its state after the probe.
      providers = Option.isNone(registry)
        ? []
        : yield* registry.value.getProvidersForUsageLimits([
            target.instanceId,
            latest.providerInstanceId,
          ]);
      destination = providers.find((p) => p.instanceId === target.instanceId);
      records = yield* readRecords;
      if (!pending) source = movableSource(records);
      // A Stop that already reached the turn wins: the selection applies to the next turn.
      if (
        !pending &&
        source !== undefined &&
        (yield* store.getThreadRecords(threadId, ["turnItems"], {
          turnItemTypes: ["run_interrupt_request"],
          turnItemRunIds: [source.id],
        })).turnItems.some((item) => item.type === "run_interrupt_request" && !item.forAccountMove)
      )
        source = undefined;
    }
    const accountName =
      (boundary ? deferred?.accountName : destination?.displayName) ?? target.instanceId;
    const nowMs = yield* Clock.currentTimeMillis;
    if (!boundary && (source || pending)) {
      yield* assertProviderInstanceEnabled(yield* settings.getProviderPolicy.pipe(Effect.orDie), {
        projectId: records.thread.projectId,
        instanceId: target.instanceId,
      });
      const reason = destination
        ? destinationBlocker(destination, target.model, nowMs)
        : `${accountName} is unavailable.`;
      if (reason) return yield* new AccountMoveUnavailableError({ reason });
    }
    const latestSource = latestExecutedRun(records.runs);
    const failure =
      accountChange && boundary?.type === "turn" && latestSource?.status === "failed"
        ? latestRootProviderFailure(
            latestSource,
            (yield* store.getThreadRecords(threadId, ["turnItems"], {
              turnItemRunId: latestSource.id,
              turnItemTypes: ["error"],
              turnItemStatuses: ["failed"],
            })).turnItems,
          )
        : null;
    const continueFailedSource =
      failure !== null &&
      (failure.class === "usage_limit" ||
        nextAutomaticProviderRetry(failure, undefined, now) !== undefined);
    const sourceTurnSettled =
      latestSource !== null &&
      (latestSource.status === "waiting" ||
        latestSource.status === "completed" ||
        latestRootTurn(records, latestSource)?.status === "completed");
    const sourceThread = records.providerThreads.find(
      (thread) => thread.id === latestSource?.providerThreadId,
    );
    const sourceSessionLive = records.providerSessions.some(
      (session) =>
        session.id === sourceThread?.providerSessionId &&
        session.status !== "stopped" &&
        session.status !== "error",
    );
    // Session release can commit before it clears the command's roster entry.
    if (
      boundary?.type === "session-ended" &&
      (!accountChange ||
        sourceThread?.providerSessionId !== boundary.providerSessionId ||
        sourceSessionLive ||
        !(
          deferred?.waitingForAgentWake ||
          (deferred?.waitingForCommand &&
            sourceTurnSettled &&
            sourceThread.pendingBackgroundTasks?.some(
              (task) => task.kind === "command" && rosterTaskWakesAgent(task, sourceThread.driver),
            ))
        ))
    )
      return { events: [], inFlight: false, deferred };
    const endWakeWait =
      accountChange &&
      (boundary?.type === "session-ended" ||
        (boundary?.type === "deadline" && deferred?.waitingForAgentWake === true));
    const settledCommandExit =
      accountChange &&
      boundary?.type === "command" &&
      deferred?.waitingForCommand === true &&
      sameSource &&
      sourceTurnSettled;
    if (continueFailedSource || settledCommandExit || endWakeWait)
      source = latestSource ?? undefined;
    if (
      source &&
      !pending &&
      boundary &&
      (yield* store.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["run_interrupt_request"],
        turnItemRunIds: [source.id],
      })).turnItems.some((item) => item.type === "run_interrupt_request" && !item.forAccountMove)
    )
      source = undefined;
    const work = source && accountChange ? workCutByMove(records, source) : [];
    const shellRunning = work.some((entry) => entry.kind === "shell");
    const providerFinished =
      source !== undefined && latestRootTurn(records, source)?.status === "completed";
    const working =
      !providerFinished &&
      source !== undefined &&
      ["preparing", "starting", "running"].includes(source.status);
    const oldAccount = providers.find((p) => p.instanceId === latest.providerInstanceId);
    const oldAccountOut =
      oldAccount !== undefined &&
      (oldAccount.auth.status === "unauthenticated" ||
        accountLimit(oldAccount, latest.modelSelection.model, nowMs) !== undefined);
    // An already-started provider turn cannot reach a safe point after its runtime is gone.
    // A preparing or starting run may still be opening its session.
    const lostRunningSession =
      !boundary &&
      source?.status === "running" &&
      latestRootTurn(records, source)?.status === "running" &&
      (sourceThread?.providerSessionId == null ||
        !(yield* sessions.isLive(sourceThread.providerSessionId)));
    if (!options.force && !oldAccountOut && !lostRunningSession && accountChange && !pending) {
      if (!boundary && (working || shellRunning || (sameSource && deferred.waitingForAgentWake))) {
        const request = {
          requestId: commandId,
          sourceRunId: latest.id,
          modelSelection: target,
          accountName,
          requestedAtMs: sameSource ? deferred.requestedAtMs : DateTime.toEpochMillis(now),
          waitingForCommand:
            shellRunning && (!working || (sameSource && deferred.waitingForCommand)),
          ...(sameSource && deferred.waitingForAgentWake ? { waitingForAgentWake: true } : {}),
        } satisfies PendingMove;
        return { events: [], inFlight: false, deferred: request };
      }
      if (
        boundary &&
        deferred &&
        shellRunning &&
        !continueFailedSource &&
        nowMs < deferred.requestedAtMs + ACCOUNT_MOVE_COMMAND_WAIT_MS &&
        boundary.type !== "deadline" &&
        boundary.type !== "session-ended"
      ) {
        const { waitingForAgentWake: _waitingForAgentWake, ...request } = deferred;
        return {
          events: [],
          inFlight: false,
          deferred:
            deferred.waitingForCommand && sameSource
              ? deferred
              : { ...request, sourceRunId: latest.id, waitingForCommand: true },
        };
      }
      if (
        boundary?.type === "command" &&
        settledCommandExit &&
        source !== undefined &&
        boundary.wakesAgent &&
        sourceSessionLive &&
        deferred
      ) {
        return {
          events: [],
          inFlight: false,
          deferred: { ...deferred, waitingForCommand: false, waitingForAgentWake: true as const },
        };
      }
      // Once a settled turn has deferred for a shell, its exit event makes
      // the next decision, including whether the provider will wake itself.
      if (
        boundary?.type === "turn" &&
        sameSource &&
        !continueFailedSource &&
        deferred.waitingForCommand &&
        !shellRunning &&
        sourceTurnSettled
      )
        return { events: [], inFlight: false, deferred };
    }
    // The provider can finish one commit before its run leaves "running".
    // Even a first pick in that gap must not replay the finished turn.
    const justFinished = providerFinished && source?.status === "running" && work.length === 0;
    if (
      (deferred || justFinished) &&
      !working &&
      !shellRunning &&
      !pending &&
      !continueFailedSource &&
      !settledCommandExit &&
      !endWakeWait
    )
      source = undefined;
    const moving = !pending && source !== undefined;
    const queueSource = source ?? latest;
    const native = records.providerThreads.find((row) => row.id === queueSource.providerThreadId);
    if (!native) return;
    // An earlier pick can have moved the queue while the running turn stayed behind.
    const previousSelection =
      moving && source?.providerInstanceId === records.thread.providerInstanceId
        ? source.modelSelection
        : records.thread.modelSelection;
    const queued = records.runs.filter((run) => run.status === "queued");
    const following = queued.filter(
      (run) =>
        run.providerInstanceId === previousSelection.instanceId &&
        run.modelSelection.model === previousSelection.model &&
        !pending?.retainedQueueRunIds?.includes(run.id),
    );
    const events =
      moving && source !== undefined ? cutBackgroundWork(records, source, now, work) : [];
    if (following.length > 0) {
      // Subsequent selections may return to the source or leave its continuation group.
      const bindingPlan =
        native.providerInstanceId !== plan.currentInstanceId
          ? yield* switches.plan({
              projection: records,
              currentInstanceId: native.providerInstanceId,
              targetModelSelection: target,
            })
          : plan;
      const compatibleNative =
        native.providerInstanceId === target.instanceId ||
        (native.nativeThreadRef?.nativeId != null &&
          bindingPlan.transition.type === "restart_and_resume");
      const driver = compatibleNative
        ? native.driver
        : (yield* adapters.get(target.instanceId)).driver;
      const queueThreadId = compatibleNative
        ? native.id
        : (bindingPlan.targetProviderThreadId ??
          ids.derive.providerThread({
            driver,
            nativeThreadId: `account-move:${queueSource.id}:${target.instanceId}`,
          }));
      events.push(
        ...moveQueue(
          records,
          following,
          previousSelection,
          target,
          queueThreadId,
          !pending,
          !moving &&
            !pending &&
            previousSelection.instanceId === target.instanceId &&
            previousSelection.model === target.model,
          now,
        ),
      );
      if (!compatibleNative && bindingPlan.targetProviderThreadId === null) {
        events.unshift({
          type: "provider-thread.updated",
          threadId,
          providerInstanceId: target.instanceId,
          occurredAt: now,
          payload: {
            id: queueThreadId,
            driver,
            appThreadId: threadId,
            ownerNodeId: null,
            providerInstanceId: target.instanceId,
            providerSessionId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "not_loaded",
            firstRunOrdinal: null,
            lastRunOrdinal: null,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        });
      }
    }
    // A move already in flight continues on this selection when its continuation is admitted.
    if (!moving || source === undefined) return { events, inFlight: pending !== undefined };
    const retained = queued.filter((run) => !following.includes(run));
    const continuation: PendingOrchestrationEffectV2 = {
      id: `effect:restart-continuation:${source.id}`,
      commandId,
      threadId,
      request: {
        type: "provider-runtime.continue",
        sourceRunId: source.id,
        accountMove: {
          modelSelection: target,
          accountName,
          ...(retained.length ? { retainedQueueRunIds: retained.map((run) => run.id) } : {}),
          settled: providerFinished || source.status === "waiting" || source.status === "completed",
          ...(boundary || source.status === "failed" ? { quiet: true } : {}),
        },
      },
    };
    return {
      events,
      inFlight: false,
      move: { source, continuation },
      clearsUsageLimit: failure?.class === "usage_limit",
    };
  });
  /** Why the account of a move that waits cannot take the chat any more, as the chat says it. */
  const lostAccount = Effect.fn("AccountMove.lostAccount")(function* (
    thread: OrchestrationV2AppThread,
    { accountName, modelSelection }: PendingMove,
  ) {
    const { instanceId, model } = modelSelection;
    const policy = yield* settings.getProviderPolicy.pipe(Effect.orDie);
    if (
      !resolveProjectProviderInstanceEnabled(policy, thread.projectId, instanceId) ||
      Option.isNone(yield* Effect.option(adapters.get(instanceId)))
    )
      return `${accountName} was turned off or removed.`;
    const provider = Option.isNone(registry)
      ? undefined
      : (yield* registry.value.getProviders).find((entry) => entry.instanceId === instanceId);
    // The initial snapshot says "not installed" until the first probe answers.
    if (
      provider?.refreshing &&
      provider.enabled &&
      !provider.installed &&
      provider.status === "warning" &&
      provider.auth.status === "unknown"
    )
      return accountLimit(provider, model, yield* Clock.currentTimeMillis);
    return (
      (provider && destinationBlocker(provider, model, yield* Clock.currentTimeMillis)) || undefined
    );
  });
  return { prepare, displayName, lostAccount };
});
