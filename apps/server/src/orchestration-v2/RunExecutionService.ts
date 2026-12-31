import {
  makeReachesProvider,
  rememberLimitPreference,
  retryAfterProviderFailure,
} from "./ProviderRetry.ts";
import { makeAssistantStreamingFilter } from "./assistantStreaming.ts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  isOrchestrationV2WorkActive,
  isOverviewThreadId,
  CommandId,
  type EventId,
  type ModelSelection,
  type NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  type ProviderSessionId,
  type ProviderThreadId,
  type ProviderTurnId,
  type RunAttemptId,
  type ThreadId,
  type TurnItemId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Cause from "effect/Cause";
import * as Channel from "effect/Channel";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  isProviderStorageFailure,
  ProviderStorageRetry,
  retryProviderStorageRead,
} from "../persistence/retrySqliteFull.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as EventSink from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import {
  isLeadManagedTask,
  type InheritedBackgroundTurnItemRoute,
  type ProjectionStoreV2Error,
} from "./ProjectionStore.ts";
import { isSignOutCommand } from "./CommandPolicy.ts";
export { selectInheritedBackgroundTurnItems } from "./ProjectionStore.ts";
import {
  CLIENT_REQUESTED,
  RUNTIME_MODE_CHANGED,
  knownProviderFailureMessage,
  makeProviderFailure,
  makeProviderFailureTurnItem,
  providerFailureRootCause,
} from "@t3tools/provider-core/server/failure";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as OverviewStatus from "../overview/OverviewStatus.ts";
import { OVERVIEW_SYSTEM_PROMPT, overviewPromptText } from "../overview/overviewAgent.ts";

export interface ProviderEventRoutingState {
  readonly ownedThreadIds: ReadonlySet<ThreadId>;
  // Set once this run's root turn ended. A child thread created after that
  // belongs to the run that is live then, so this one no longer adopts it,
  // except a workflow member enrolled below: its coordinator keeps this run
  // open, so the member is this run's to follow.
  readonly rootTurnEnded: boolean;
  /** Member thread id to the coordinator child thread that spawned it. */
  readonly workflowMemberParents: ReadonlyMap<ThreadId, ThreadId>;
  readonly ownedProviderThreadIds: ReadonlySet<ProviderThreadId>;
  readonly ownedProviderTurnIds: ReadonlySet<ProviderTurnId>;
  readonly inheritedBackgroundTurnItems: ReadonlyMap<TurnItemId, InheritedBackgroundTurnItemRoute>;
  readonly rootProviderTurnId: ProviderTurnId | null;
}

export interface ProviderEventRouteIdentity {
  readonly threadId: ThreadId;
  readonly runId: OrchestrationV2Run["id"];
  readonly attemptId: RunAttemptId;
  readonly providerThreadId: ProviderThreadId;
}

type ProviderTerminalEvent = Extract<
  ProviderAdapter.ProviderAdapterV2Event,
  { readonly type: "turn.terminal" }
>;

/**
 * How long a delegated child's result waits for the agent to continue a run that ended on
 * a quiet spell, or whose awaited background work just ended. agy's next step came 4 to 6
 * seconds after such ends on 2026-11-21; Claude's within a second of a background exit.
 */
export const PROVIDER_CONTINUATION_GRACE = { seconds: 30 } as const;

const providerContinuation = (run: OrchestrationV2Run, availableAt?: DateTime.Utc) => ({
  id: `effect:provider-continuation:${run.id}`,
  commandId: CommandId.make(`command:effect:provider-continuation:${run.id}`),
  threadId: run.threadId,
  request: { type: "provider-continuation.await" as const, sourceRunId: run.id },
  ...(availableAt === undefined ? {} : { availableAt }),
});

/** A remote lead has no local task row to recover. Save the check for a limit
 * wait with the failure so a crash before the check cannot lose it. */
export const remoteLimitContinuation = (
  thread: OrchestrationV2AppThread,
  run: OrchestrationV2Run,
  failure: OrchestrationV2ProviderFailure,
) =>
  failure.class === "usage_limit" &&
  failure.resetAt &&
  (thread.lineage.parentEnvironmentId !== undefined || thread.lineage.parentThreadId === null) &&
  isLeadManagedTask(thread)
    ? [providerContinuation(run)]
    : [];

function isTerminalProviderTurnStatus(status: OrchestrationV2ProviderTurn["status"]): boolean {
  return (
    status === "completed" ||
    status === "interrupted" ||
    status === "failed" ||
    status === "cancelled"
  );
}

function isSettledSubagentStatus(status: OrchestrationV2Subagent["status"]): boolean {
  return !isOrchestrationV2WorkActive(status);
}

// Turn item types whose lifecycle can outlive the root turn (background
// commands, monitors/dynamic tools, subagent rows). Ingestion must not stop
// while one of these is still non-terminal, or the late completion event is
// dropped and the item spins forever in the projection.
const backgroundCapableTurnItemTypes: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "command_execution",
  "dynamic_tool",
  "subagent",
]);

// Root tool calls that run inside the provider process and die with it.
const processBoundToolCallTypes: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "command_execution",
  "dynamic_tool",
]);

function isSettledTurnItemStatus(status: OrchestrationV2TurnItem["status"]): boolean {
  return !isOrchestrationV2WorkActive(status);
}

type SubagentTurnItem = Extract<OrchestrationV2TurnItem, { readonly type: "subagent" }>;

type OpenRunOwnedSubagentProjection = {
  readonly subagents: ReadonlyMap<NodeId, OrchestrationV2Subagent>;
  readonly turnItems: ReadonlyMap<NodeId, SubagentTurnItem>;
  readonly childTurnItems: ReadonlyMap<TurnItemId, OrchestrationV2TurnItem>;
  readonly nodes: ReadonlyMap<NodeId, OrchestrationV2ExecutionNode>;
  /** Child threads once linked by a root-run subagent row; kept for cascade. */
  readonly linkedChildThreadIds: ReadonlySet<ThreadId>;
};

export type UnsettledWork = {
  readonly subagents: ReadonlyArray<OrchestrationV2Subagent>;
  readonly nodes: ReadonlyArray<OrchestrationV2ExecutionNode>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
};

/** Tool calls that ended with their provider runtime, and the nodes of theirs still open. */
type LostToolCalls = {
  readonly toolCalls: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly nodes: ReadonlyMap<NodeId, OrchestrationV2ExecutionNode>;
};

const noLostToolCalls: LostToolCalls = { toolCalls: [], nodes: new Map() };

type RunOwnedSubagentTerminalStatus = Extract<
  OrchestrationV2Subagent["status"],
  "interrupted" | "failed" | "cancelled"
>;

function isOpenExecutionNodeStatus(status: OrchestrationV2ExecutionNode["status"]): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

function isRunOwnedSubagentTerminalStatus(
  status: ProviderTerminalEvent["status"],
): status is RunOwnedSubagentTerminalStatus {
  return status === "interrupted" || status === "failed" || status === "cancelled";
}

function childTurnsContinue(terminal: ProviderTerminalEvent): boolean {
  return terminal.status === "failed" && terminal.childTurnsContinue === true;
}

/**
 * Whether a new run takes over a subagent's child thread, so a later message
 * can resume it there. A running subagent stays with the run that launched it,
 * which keeps ingesting until it ends; taking it over too would store its
 * events twice. An interrupted, failed or cancelled one is never resumed.
 */
export function canRouteRelatedSubagent(status: OrchestrationV2Subagent["status"]): boolean {
  return status === "completed";
}

function emptyOpenRunOwnedSubagentProjection(): OpenRunOwnedSubagentProjection {
  return {
    subagents: new Map(),
    turnItems: new Map(),
    childTurnItems: new Map(),
    nodes: new Map(),
    linkedChildThreadIds: new Set(),
  };
}

function withLinkedChildThreadId(
  current: OpenRunOwnedSubagentProjection,
  childThreadId: ThreadId | null,
): OpenRunOwnedSubagentProjection {
  if (childThreadId === null || current.linkedChildThreadIds.has(childThreadId)) {
    return current;
  }
  const linkedChildThreadIds = new Set(current.linkedChildThreadIds);
  linkedChildThreadIds.add(childThreadId);
  return { ...current, linkedChildThreadIds };
}

export function cascadeTerminalizeRunOwnedSubagents(input: {
  readonly run: OrchestrationV2Run;
  readonly open: OpenRunOwnedSubagentProjection;
  readonly status: RunOwnedSubagentTerminalStatus;
  readonly completedAt: DateTime.Utc;
  readonly allocateEventId: () => Effect.Effect<EventId, IdAllocator.IdAllocatorV2AllocationError>;
}): Effect.Effect<
  ReadonlyArray<OrchestrationV2DomainEvent>,
  IdAllocator.IdAllocatorV2AllocationError
> {
  return Effect.gen(function* () {
    const events: Array<OrchestrationV2DomainEvent> = [];
    // Prefer lifetime linkage over currently-open rows: subagent/turn-item
    // snapshots may terminalize before the linked child-thread node settles.
    const childThreadIds = new Set(input.open.linkedChildThreadIds);
    for (const item of [...input.open.subagents.values(), ...input.open.turnItems.values()]) {
      if (item.childThreadId !== null) {
        childThreadIds.add(item.childThreadId);
      }
    }
    const keys = new Set<NodeId>([
      ...input.open.subagents.keys(),
      ...input.open.turnItems.keys(),
      ...input.open.nodes.keys(),
    ]);
    for (const key of keys) {
      const subagent = input.open.subagents.get(key);
      if (subagent !== undefined && !isSettledSubagentStatus(subagent.status)) {
        events.push({
          id: yield* input.allocateEventId(),
          type: "subagent.updated",
          threadId: subagent.threadId,
          runId: input.run.id,
          nodeId: subagent.id,
          driver: subagent.driver,
          providerInstanceId: subagent.providerInstanceId,
          occurredAt: input.completedAt,
          payload: {
            ...subagent,
            status: input.status,
            completedAt: input.completedAt,
            updatedAt: input.completedAt,
          },
        });
      }
      const node = input.open.nodes.get(key);
      if (
        node !== undefined &&
        ((node.threadId === input.run.threadId && node.runId === input.run.id) ||
          childThreadIds.has(node.threadId)) &&
        isOpenExecutionNodeStatus(node.status)
      ) {
        events.push({
          id: yield* input.allocateEventId(),
          type: "node.updated",
          threadId: node.threadId,
          runId: node.runId ?? input.run.id,
          nodeId: node.id,
          providerInstanceId: input.run.providerInstanceId,
          occurredAt: input.completedAt,
          payload: {
            ...node,
            status: input.status,
            completedAt: input.completedAt,
          },
        });
      }
      const turnItem = input.open.turnItems.get(key);
      if (
        turnItem !== undefined &&
        turnItem.runId === input.run.id &&
        !isSettledTurnItemStatus(turnItem.status)
      ) {
        events.push({
          id: yield* input.allocateEventId(),
          type: "turn-item.updated",
          threadId: turnItem.threadId,
          runId: input.run.id,
          ...(turnItem.nodeId === null ? {} : { nodeId: turnItem.nodeId }),
          providerInstanceId: input.run.providerInstanceId,
          occurredAt: input.completedAt,
          payload: {
            ...turnItem,
            status: input.status,
            completedAt: input.completedAt,
            updatedAt: input.completedAt,
          },
        });
      }
    }
    for (const turnItem of input.open.childTurnItems.values()) {
      if (!childThreadIds.has(turnItem.threadId) || isSettledTurnItemStatus(turnItem.status)) {
        continue;
      }
      events.push({
        id: yield* input.allocateEventId(),
        type: "turn-item.updated",
        threadId: turnItem.threadId,
        runId: turnItem.runId ?? input.run.id,
        ...(turnItem.nodeId === null ? {} : { nodeId: turnItem.nodeId }),
        providerInstanceId: input.run.providerInstanceId,
        occurredAt: input.completedAt,
        payload: {
          ...turnItem,
          ...("streaming" in turnItem ? { streaming: false } : {}),
          status: input.status,
          completedAt: input.completedAt,
          updatedAt: input.completedAt,
        },
      });
    }
    return events;
  });
}

const interruptLostToolCalls = Effect.fn("RunExecutionService.interruptLostToolCalls")(
  function* (input: {
    readonly run: OrchestrationV2Run;
    readonly lost: LostToolCalls;
    readonly completedAt: DateTime.Utc;
    readonly allocateEventId: () => Effect.Effect<
      EventId,
      IdAllocator.IdAllocatorV2AllocationError
    >;
  }) {
    const events: Array<OrchestrationV2DomainEvent> = [];
    for (const toolCall of input.lost.toolCalls) {
      const node = toolCall.nodeId === null ? undefined : input.lost.nodes.get(toolCall.nodeId);
      if (node !== undefined) {
        events.push({
          id: yield* input.allocateEventId(),
          type: "node.updated",
          threadId: node.threadId,
          runId: node.runId ?? input.run.id,
          nodeId: node.id,
          providerInstanceId: input.run.providerInstanceId,
          occurredAt: input.completedAt,
          payload: { ...node, status: "interrupted", completedAt: input.completedAt },
        });
      }
      events.push({
        id: yield* input.allocateEventId(),
        type: "turn-item.updated",
        threadId: toolCall.threadId,
        runId: toolCall.runId ?? input.run.id,
        ...(toolCall.nodeId === null ? {} : { nodeId: toolCall.nodeId }),
        providerInstanceId: input.run.providerInstanceId,
        occurredAt: input.completedAt,
        payload: {
          ...toolCall,
          status: "interrupted",
          completedAt: input.completedAt,
          updatedAt: input.completedAt,
        },
      });
    }
    return events;
  },
);

export function finalProviderThreadStatus(
  disposition: ProviderTerminalEvent["threadDisposition"],
): OrchestrationV2ProviderThread["status"] {
  return disposition === "broken" ? "error" : "idle";
}

export function makeProviderEventRoutingState(input: {
  readonly identity: ProviderEventRouteIdentity;
  readonly inheritedBackgroundTurnItems?: ReadonlyArray<InheritedBackgroundTurnItemRoute>;
  readonly providerTurnId: ProviderTurnId | null;
  readonly relatedThreadIds?: ReadonlyArray<ThreadId>;
  readonly relatedProviderThreadIds?: ReadonlyArray<ProviderThreadId>;
}): ProviderEventRoutingState {
  return {
    ownedThreadIds: new Set([input.identity.threadId, ...(input.relatedThreadIds ?? [])]),
    rootTurnEnded: false,
    workflowMemberParents: new Map(),
    ownedProviderThreadIds: new Set([
      input.identity.providerThreadId,
      ...(input.relatedProviderThreadIds ?? []),
    ]),
    ownedProviderTurnIds:
      input.providerTurnId === null ? new Set() : new Set([input.providerTurnId]),
    inheritedBackgroundTurnItems: new Map(
      (input.inheritedBackgroundTurnItems ?? []).map((item) => [item.id, item]),
    ),
    rootProviderTurnId: input.providerTurnId,
  };
}

// The pump can run ahead of ingestion. Keep every possible child from the point it is
// announced, even across handoffs. The ordered router still checks ownership at consumption.
export function makeProviderSnapshotFilter(
  identity: ProviderEventRouteIdentity,
  relatedThreadIds: ReadonlyArray<ThreadId> = [],
  initialTurnId: ProviderTurnId | null = null,
) {
  const threads = new Set([identity.threadId, ...relatedThreadIds]);
  let rootTurnId = initialTurnId;
  let ended = false;
  const possibleOwner = (item: {
    readonly threadId: ThreadId;
    readonly runId: OrchestrationV2Run["id"] | null;
  }) => item.runId === identity.runId || threads.has(item.threadId);
  return (event: ProviderAdapter.ProviderAdapterV2Event) => {
    // Once the root ends, even a rejected event can wake a pending background-work check.
    if (ended) return true;
    switch (event.type) {
      case "app_thread.created": {
        const parent = event.appThread.lineage.parentThreadId;
        if (parent !== null && threads.has(parent)) threads.add(event.appThread.id);
        break;
      }
      case "subagent.updated":
        if (event.subagent.runId === identity.runId && event.subagent.childThreadId !== null)
          threads.add(event.subagent.childThreadId);
        break;
      case "provider_turn.updated":
        if (event.providerTurn.runAttemptId === identity.attemptId)
          rootTurnId = event.providerTurn.id;
        break;
      case "turn.terminal":
        if (event.providerTurnId === rootTurnId) ended = true;
        break;
      case "message.updated":
        return possibleOwner(event.message);
      case "turn_item.updated":
        return possibleOwner(event.turnItem);
      case "node.updated":
        return possibleOwner(event.node);
      case "plan.updated":
        return possibleOwner(event.plan);
    }
    return true;
  };
}

/**
 * How many events from `start` on are rows a turn streams: text, tool calls and their nodes.
 * An error is not one: it is only stored while its run has not moved to another account.
 */
const countStreamedRows = (
  events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
  start: number,
): number => {
  let end = start;
  while (end < events.length) {
    const event = events[end]!;
    if (
      event.type !== "message.updated" &&
      event.type !== "node.updated" &&
      (event.type !== "turn_item.updated" || event.turnItem.type === "error")
    )
      break;
    end += 1;
  }
  return end - start;
};

/** Whether a streamed row says that its work still goes on. */
const isOpenRow = (event: ProviderAdapter.ProviderAdapterV2Event) =>
  event.type === "turn_item.updated"
    ? !isSettledTurnItemStatus(event.turnItem.status)
    : event.type === "node.updated" && isOpenExecutionNodeStatus(event.node.status);

export function routeProviderEvent(
  event: ProviderAdapter.ProviderAdapterV2Event,
  input: ProviderEventRouteIdentity,
  state: ProviderEventRoutingState,
): readonly [boolean, ProviderEventRoutingState] {
  const ownsThread = (threadId: ThreadId): boolean => state.ownedThreadIds.has(threadId);
  const ownsChildThread = (threadId: ThreadId): boolean =>
    threadId !== input.threadId && ownsThread(threadId);
  const ownsRun = (runId: string | null): boolean => runId === input.runId;
  // ACP plan ids are session-scoped, so a turn can update a plan an earlier turn of this
  // thread reported. Only an active root turn adopts those rows, never a lingering run.
  const adoptsEarlierPlan = (threadId: ThreadId): boolean =>
    threadId === input.threadId && !state.rootTurnEnded;
  // Nearly every event names a thread and turn already owned: only a new one copies the sets.
  const addProviderThread = (providerThreadId: ProviderThreadId): ProviderEventRoutingState =>
    state.ownedProviderThreadIds.has(providerThreadId)
      ? state
      : {
          ...state,
          ownedProviderThreadIds: new Set([...state.ownedProviderThreadIds, providerThreadId]),
        };
  const addProviderTurn = (
    providerTurnId: ProviderTurnId,
    root: boolean,
  ): ProviderEventRoutingState =>
    state.ownedProviderTurnIds.has(providerTurnId) &&
    (!root || state.rootProviderTurnId === providerTurnId)
      ? state
      : {
          ...state,
          ownedProviderTurnIds: new Set([...state.ownedProviderTurnIds, providerTurnId]),
          rootProviderTurnId: root ? providerTurnId : state.rootProviderTurnId,
        };

  switch (event.type) {
    case "provider_session.updated":
      // The session manager persists process-wide status once for every
      // attached app thread before broadcasting the adapter event.
      return [false, state];
    case "app_thread.created": {
      // A still-running agent can launch children while another turn is live.
      // Only its owning run may ingest their creation, including after settle.
      if (event.runId !== undefined && !ownsRun(event.runId)) return [false, state];
      if (event.appThread.id === input.threadId) {
        return [true, state];
      }
      const isOwnedSubagent =
        event.appThread.lineage.relationshipToParent === "subagent" &&
        event.appThread.lineage.parentEnvironmentId === undefined &&
        event.appThread.lineage.parentThreadId !== null &&
        ownsThread(event.appThread.lineage.parentThreadId) &&
        (!state.rootTurnEnded ||
          (event.runId !== undefined && ownsRun(event.runId)) ||
          state.workflowMemberParents.get(event.appThread.id) ===
            event.appThread.lineage.parentThreadId);
      if (!isOwnedSubagent) {
        return [false, state];
      }
      return [
        true,
        {
          ...state,
          ownedThreadIds: new Set([...state.ownedThreadIds, event.appThread.id]),
        },
      ];
    }
    case "provider_thread.updated": {
      const belongs =
        state.ownedProviderThreadIds.has(event.providerThread.id) ||
        (event.providerThread.appThreadId !== null && ownsThread(event.providerThread.appThreadId));
      return belongs ? [true, addProviderThread(event.providerThread.id)] : [false, state];
    }
    case "provider_turn.updated": {
      const isRoot = event.providerTurn.runAttemptId === input.attemptId;
      const belongs =
        isRoot ||
        (event.providerTurn.providerThreadId !== input.providerThreadId &&
          state.ownedProviderThreadIds.has(event.providerTurn.providerThreadId)) ||
        state.ownedProviderTurnIds.has(event.providerTurn.id) ||
        (event.threadId !== undefined && ownsChildThread(event.threadId));
      return belongs ? [true, addProviderTurn(event.providerTurn.id, isRoot)] : [false, state];
    }
    case "node.updated": {
      const belongs =
        ownsRun(event.node.runId) ||
        ownsChildThread(event.node.threadId) ||
        ((event.node.kind === "todo_list" || event.node.kind === "plan") &&
          adoptsEarlierPlan(event.node.threadId)) ||
        // Adapters send an item's node before the item, whose settlement ends this route.
        (event.node.threadId === input.threadId &&
          state.inheritedBackgroundTurnItems
            .values()
            .some((item) => item.nodeId === event.node.id && item.runId === event.node.runId));
      if (!belongs || event.node.providerThreadId === null) {
        return [belongs, state];
      }
      return [true, addProviderThread(event.node.providerThreadId)];
    }
    case "subagent.updated": {
      const belongs = ownsRun(event.subagent.runId) || ownsChildThread(event.subagent.threadId);
      const coordinator = event.subagent;
      if (coordinator.remote !== undefined) return [belongs, state];
      // A provider-native subagent's child thread follows the live run it is
      // attributed to. A resume reattributes it to the resuming run, which
      // never saw the child thread created when the subagent was not
      // completed at its start (e.g. cancelled by a server restart).
      const adopted =
        ownsRun(coordinator.runId) &&
        !state.rootTurnEnded &&
        isOrchestrationV2WorkActive(coordinator.status) &&
        coordinator.origin === "provider_native" &&
        coordinator.childThreadId !== null &&
        !ownsThread(coordinator.childThreadId)
          ? {
              ...state,
              ownedThreadIds: new Set([...state.ownedThreadIds, coordinator.childThreadId]),
            }
          : state;
      if (
        !ownsRun(coordinator.runId) ||
        coordinator.workflow === undefined ||
        coordinator.childThreadId === null
      ) {
        return [belongs, adopted];
      }
      const workflowMemberParents = new Map(state.workflowMemberParents);
      for (const member of coordinator.workflow.agents) {
        if (member.childThreadId !== undefined) {
          workflowMemberParents.set(member.childThreadId, coordinator.childThreadId);
        }
      }
      return [true, { ...adopted, workflowMemberParents }];
    }
    case "steer.updated":
      return [event.threadId === input.threadId && ownsRun(event.runId), state];
    case "message.updated":
      return [ownsRun(event.message.runId) || ownsChildThread(event.message.threadId), state];
    case "turn_item.updated": {
      if (
        ownsRun(event.turnItem.runId) ||
        ownsChildThread(event.turnItem.threadId) ||
        ((event.turnItem.type === "todo_list" || event.turnItem.type === "proposed_plan") &&
          adoptsEarlierPlan(event.turnItem.threadId))
      ) {
        return [true, state];
      }
      const inheritedRunId = state.inheritedBackgroundTurnItems.get(event.turnItem.id)?.runId;
      // Preserve the item's original ownership while allowing the one live run
      // to deliver an exact carryover identity selected from the projection.
      const isInheritedBackgroundItem =
        event.turnItem.threadId === input.threadId &&
        event.turnItem.runId !== null &&
        event.turnItem.runId === inheritedRunId &&
        backgroundCapableTurnItemTypes.has(event.turnItem.type);
      if (!isInheritedBackgroundItem) {
        return [false, state];
      }
      if (!isSettledTurnItemStatus(event.turnItem.status)) {
        return [true, state];
      }
      const inheritedBackgroundTurnItems = new Map(state.inheritedBackgroundTurnItems);
      inheritedBackgroundTurnItems.delete(event.turnItem.id);
      return [true, { ...state, inheritedBackgroundTurnItems }];
    }
    case "plan.updated":
      return [
        ownsRun(event.plan.runId) ||
          ownsChildThread(event.plan.threadId) ||
          adoptsEarlierPlan(event.plan.threadId),
        state,
      ];
    case "runtime_request.updated":
      return [
        (event.threadId !== undefined && ownsChildThread(event.threadId)) ||
          (event.runtimeRequest.providerTurnId !== null &&
            state.ownedProviderTurnIds.has(event.runtimeRequest.providerTurnId)),
        state,
      ];
    case "background_work.lost":
    case "command_output.delta":
      // The session manager handles these before ingestion.
      return [false, state];
    case "turn.terminal":
      return event.providerTurnId === state.rootProviderTurnId
        ? [true, { ...state, rootTurnEnded: true }]
        : [false, state];
  }
}

/**
 * ERRORS
 */
export class RunExecutionStartError extends Schema.TaggedError<RunExecutionStartError>()(
  "RunExecutionStartError",
  {
    commandId: CommandId,
    runId: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to start orchestration V2 run execution ${this.runId}.`;
  }
}

export class RunExecutionIngestError extends Schema.TaggedError<RunExecutionIngestError>()(
  "RunExecutionIngestError",
  {
    runId: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed while ingesting orchestration V2 run execution ${this.runId}.`;
  }
}

const isRunExecutionIngestError = Schema.is(RunExecutionIngestError);
const isTurnStartError = Schema.is(ProviderAdapter.ProviderAdapterTurnStartError);
/** Whether the provider said that its session never got this prompt. */
export const refusedBeforePrompt = (error: unknown): boolean =>
  (isTurnStartError(error) && error.refusedBeforePrompt === true) ||
  Predicate.isTagged(error, "ClaudeBackgroundWorkBlocksQueryReplacementError") ||
  (Predicate.hasProperty(error, "cause") && refusedBeforePrompt(error.cause));
const isProviderEventStreamError = Schema.is(ProviderAdapter.ProviderAdapterEventStreamError);

export const RunExecutionServiceV2Error = Schema.Union([
  RunExecutionStartError,
  RunExecutionIngestError,
]);
export type RunExecutionServiceV2Error = typeof RunExecutionServiceV2Error.Type;

/**
 * SERVICE DEFINITION
 */
export interface RunExecutionServiceV2StartRootRunInput {
  readonly commandId: CommandId;
  readonly appThread: OrchestrationV2AppThread;
  readonly providerSessionId: ProviderSessionId;
  readonly session: ProviderAdapter.ProviderAdapterV2SessionRuntime;
  readonly run: OrchestrationV2Run;
  readonly rootNode: OrchestrationV2ExecutionNode;
  readonly checkpointScope: OrchestrationV2CheckpointScope;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly attempt: OrchestrationV2RunAttempt;
  readonly attemptId: RunAttemptId;
  readonly providerTurnOrdinal: number;
  readonly nativeThreadHasTurns?: boolean;
  /** Re-read only tracked rows. Stop can settle them after the last provider event. */
  readonly loadUnsettledWork?: (
    threadId: ThreadId,
    nodeIds: ReadonlyArray<NodeId>,
    turnItemIds: ReadonlyArray<TurnItemId>,
  ) => Effect.Effect<UnsettledWork, ProjectionStoreV2Error>;
  readonly loadInheritedBackgroundTurnItems?: () => Effect.Effect<
    ReadonlyArray<InheritedBackgroundTurnItemRoute>,
    unknown
  >;
  readonly relatedThreadIds?: ReadonlyArray<ThreadId>;
  readonly relatedProviderThreadIds?: ReadonlyArray<ProviderThreadId>;
  readonly shouldStartProviderTurn?: () => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly shouldFinalizeRun?: () => Effect.Effect<boolean, ProjectionStoreV2Error>;
  readonly settleInlinePromptDelivery?: (promptDropped: boolean) => Effect.Effect<void>;
  readonly hasUnpairedRunInterruptRequest?: () => Effect.Effect<boolean, never>;
  readonly message: ProviderAdapter.ProviderAdapterV2TurnMessage;
  readonly modelSelection: ModelSelection;
  readonly runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy;
  readonly readLatestProviderTurnOrdinal?: ProviderAdapter.ProviderAdapterV2TurnInput["readLatestProviderTurnOrdinal"];
  readonly recoveryHistory?: ProviderAdapter.ProviderAdapterV2TurnInput["recoveryHistory"];
}

export interface RunExecutionServiceV2Shape {
  readonly startRootRun: (
    input: RunExecutionServiceV2StartRootRunInput,
  ) => Effect.Effect<void, RunExecutionServiceV2Error>;
}

export class RunExecutionServiceV2 extends Context.Service<
  RunExecutionServiceV2,
  RunExecutionServiceV2Shape
>()("t3/orchestration-v2/RunExecutionService/RunExecutionServiceV2") {}

/**
 * A turn that still calls tools this long after its start had its connection back, so what ends it
 * later is new trouble with tries of its own. Quick repeats still run out of them.
 */
const RETRY_WORKED_MS = 10 * 60_000;

/** How long an ended start leaves for the provider's report of a turn it had accepted. */
const CUT_START_REPORT_MS = 250;
/** How long a failed start leaves for the end its provider reported for the turn. */
const FAILED_START_END_MS = 1_000;
/** How long the next turn waits for a cut one to be reported and stopped. */
const UNREPORTED_TURN_WAIT_MS = 10_000;
/** Real providers report on wall time. A scripted provider reports on its simulated clock. */
export const ProviderTurnReportClock = Context.Reference<Clock.Clock>(
  "t3/orchestration-v2/ProviderTurnReportClock",
  { defaultValue: () => Clock.Clock.defaultValue() },
);

/**
 * IMPLEMENTATIONS
 */
export const layer: Layer.Layer<
  RunExecutionServiceV2,
  never,
  | CheckpointService.CheckpointServiceV2
  | EventSink.EventSinkV2
  | IdAllocator.IdAllocatorV2
  | ProviderEventIngestor.ProviderEventIngestorV2
  | ServerSettings.ServerSettingsService
  | McpAppModelContext.McpAppModelContext
> = Layer.effect(
  RunExecutionServiceV2,
  Effect.gen(function* () {
    const checkpointService = yield* CheckpointService.CheckpointServiceV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const providerEventIngestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const mcpAppModelContext = yield* McpAppModelContext.McpAppModelContext;
    const finalizationObserver = yield* RunFinalizationService.RunFinalizationObserver;
    const overviewStatus = yield* OverviewStatus.OverviewStatus;
    const reachesProvider = yield* makeReachesProvider;
    const reportClock = yield* ProviderTurnReportClock;

    const writeFinalRunEvents = (input: {
      readonly appThread: OrchestrationV2AppThread;
      readonly run: OrchestrationV2Run;
      readonly rootNode: OrchestrationV2ExecutionNode;
      readonly checkpointScope: OrchestrationV2CheckpointScope;
      readonly providerThread: OrchestrationV2ProviderThread;
      readonly attempt: OrchestrationV2RunAttempt;
      readonly shouldFinalizeRun?: () => Effect.Effect<boolean, ProjectionStoreV2Error>;
      readonly hasUnpairedRunInterruptRequest?: () => Effect.Effect<boolean, never>;
      /** A sign-out is never asked for again by itself. */
      readonly signOut: boolean;
      readonly openRunOwnedSubagents?: OpenRunOwnedSubagentProjection;
      /** Root tool calls whose provider runtime is gone; they settle as interrupted. */
      readonly lostToolCalls?: LostToolCalls;
      readonly stoppedByUser?: boolean;
      readonly stoppedProviderTurn?: OrchestrationV2ProviderTurn;
      readonly terminal: ProviderTerminalEvent;
      /** The turn worked on for long, so earlier automatic retries no longer count. */
      readonly retryWorked?: boolean;
      readonly failureItemPersisted: boolean;
      readonly refreshAfterTurn: Effect.Effect<void>;
      readonly writeIfRunCurrent?: {
        readonly activeAttemptId: RunAttemptId;
        readonly expectedStatus: OrchestrationV2Run["status"];
      };
    }) =>
      Effect.gen(function* () {
        const completedAt = yield* DateTime.now;
        // A deliberate detach closes the stream with an error. Keep its explanation,
        // but settle the turn and its open children just as an interrupt would.
        const status = input.stoppedByUser ? "interrupted" : input.terminal.status;
        const finalizedAttempt: OrchestrationV2RunAttempt | null = {
          ...input.attempt,
          ...(input.stoppedProviderTurn === undefined
            ? {}
            : { providerTurnId: input.stoppedProviderTurn.id }),
          status,
          completedAt,
        };
        const shouldFinalizeRun =
          input.shouldFinalizeRun === undefined
            ? true
            : yield* input.shouldFinalizeRun().pipe(retryProviderStorageRead);
        if (!shouldFinalizeRun) {
          // Superseded attempt (steer / selection restart). Emit
          // run_interrupt_result only when hard Stop left an unpaired request
          // for this run; plain steers and already-paired stops emit nothing.
          if (status === "interrupted") {
            const hasUnpairedRequest =
              input.hasUnpairedRunInterruptRequest === undefined
                ? false
                : yield* input.hasUnpairedRunInterruptRequest();
            if (hasUnpairedRequest) {
              yield* eventSink.writeWithEffects({
                effects: [],
                events: [
                  {
                    id: yield* idAllocator.allocate.event({ threadId: input.run.threadId }),
                    type: "turn-item.updated" as const,
                    threadId: input.run.threadId,
                    runId: input.run.id,
                    nodeId: input.rootNode.id,
                    providerInstanceId: input.run.providerInstanceId,
                    occurredAt: completedAt,
                    payload: makeInterruptResultTurnItem({
                      idAllocator,
                      run: input.run,
                      rootNode: input.rootNode,
                      providerThread: input.providerThread,
                      completedAt,
                    }),
                  },
                ],
              });
              yield* input.refreshAfterTurn;
            }
          }
          return;
        }
        const allocateEventId = () => idAllocator.allocate.event({ threadId: input.run.threadId });
        const open = input.openRunOwnedSubagents ?? emptyOpenRunOwnedSubagentProjection();
        const hasOpenSubagentProjection =
          open.subagents.size > 0 ||
          open.turnItems.size > 0 ||
          open.childTurnItems.size > 0 ||
          open.nodes.size > 0;
        const cascadedSubagentEvents =
          isRunOwnedSubagentTerminalStatus(status) &&
          !childTurnsContinue(input.terminal) &&
          hasOpenSubagentProjection
            ? yield* cascadeTerminalizeRunOwnedSubagents({
                run: input.run,
                open,
                status,
                completedAt,
                allocateEventId,
              })
            : [];
        const lostToolCallEvents = yield* interruptLostToolCalls({
          run: input.run,
          lost: input.lostToolCalls ?? noLostToolCalls,
          completedAt,
          allocateEventId,
        });
        const persistedStatus = status === "completed" ? "waiting" : status;
        // Completion cohorts are advanced by Orchestrator while a provider
        // turn is in flight. Do not replay the run snapshot captured at start
        // over a newer acknowledgement, successor, or Stop barrier.
        const { delegatedCompletion: _delegatedCompletion, ...runWithoutDelegatedCompletion } =
          input.run;
        const stopRequested =
          input.stoppedByUser === true ||
          (input.terminal.status === "failed" &&
            input.hasUnpairedRunInterruptRequest !== undefined &&
            (yield* input.hasUnpairedRunInterruptRequest()));
        const automaticProviderRetry =
          !stopRequested &&
          !input.signOut &&
          input.terminal.status === "failed" &&
          input.terminal.threadDisposition === "reusable" &&
          input.providerThread.nativeThreadRef?.strength === "strong" &&
          !childTurnsContinue(input.terminal)
            ? yield* retryAfterProviderFailure(
                input.terminal.failure,
                input.retryWorked === true ? undefined : input.run.automaticProviderRetry,
                completedAt,
                reachesProvider(input.run.providerInstanceId),
                input.terminal.retry !== undefined ||
                  // Antigravity records the prompt in its native history before the
                  // first model response. Even an early disconnect leaves it there.
                  (input.terminal.driver === "antigravity" &&
                    (input.terminal.failure.code === "NETWORK_ERROR" ||
                      input.terminal.failure.code === "STREAM_IDLE_TIMEOUT")),
              )
            : undefined;
        const finalizedRun: OrchestrationV2Run = {
          ...runWithoutDelegatedCompletion,
          ...(!stopRequested && !input.signOut && input.terminal.status === "failed"
            ? yield* rememberLimitPreference(input.terminal.failure, serverSettings.getSettings)
            : {}),
          ...(automaticProviderRetry === undefined ? {} : { automaticProviderRetry }),
          status: persistedStatus,
          completedAt: input.terminal.status === "completed" ? null : completedAt,
        };
        const finalizedRootNode: OrchestrationV2ExecutionNode = {
          ...input.rootNode,
          status: persistedStatus,
          completedAt: input.terminal.status === "completed" ? null : completedAt,
          checkpointScopeId: input.checkpointScope.id,
        };
        // Session-scoped background work can update the roster independently of this run.
        const finalizedProviderThread = EventSink.providerThreadStatusWrite(
          {
            ...input.providerThread,
            status: finalProviderThreadStatus(input.terminal.threadDisposition),
            updatedAt: completedAt,
          },
          { preserveBackgroundRoster: input.terminal.threadDisposition === "reusable" },
        );
        const runEventId = yield* allocateEventId();
        const nodeEventId = yield* allocateEventId();
        const providerThreadEventId = yield* allocateEventId();
        const checkpointCaptureCommandId = CommandId.make(
          `command:effect:checkpoint.capture:${input.run.id}`,
        );
        // Even a failed turn can have edited files. Capture its rollback point
        // before the next turn starts on this thread's effect lane.
        const finalization = {
          effects: [
            {
              id: `effect:checkpoint.capture:${input.run.id}`,
              commandId: checkpointCaptureCommandId,
              threadId: input.run.threadId,
              request: {
                type: "checkpoint.capture" as const,
                runId: input.run.id,
                scopeId: input.checkpointScope.id,
              },
            },
            ...(input.terminal.status === "completed" &&
            input.terminal.continuationExpected === true
              ? [
                  providerContinuation(
                    input.run,
                    DateTime.add(completedAt, PROVIDER_CONTINUATION_GRACE),
                  ),
                ]
              : !stopRequested && !input.signOut && input.terminal.status === "failed"
                ? remoteLimitContinuation(input.appThread, input.run, input.terminal.failure)
                : []),
          ],
          events: [
            // Terminalize open run-owned subagent rows before the root run
            // settles so projections never keep a forever-running subagent card.
            ...cascadedSubagentEvents,
            ...lostToolCallEvents,
            ...(input.stoppedProviderTurn === undefined
              ? []
              : [
                  {
                    id: yield* allocateEventId(),
                    type: "provider-turn.updated" as const,
                    threadId: input.run.threadId,
                    runId: input.run.id,
                    nodeId: input.rootNode.id,
                    providerInstanceId: input.run.providerInstanceId,
                    occurredAt: completedAt,
                    payload: isTerminalProviderTurnStatus(input.stoppedProviderTurn.status)
                      ? input.stoppedProviderTurn
                      : { ...input.stoppedProviderTurn, status, completedAt },
                  },
                ]),
            ...(finalizedAttempt === null
              ? []
              : [
                  {
                    id: yield* allocateEventId(),
                    type: "run-attempt.updated" as const,
                    threadId: input.run.threadId,
                    runId: input.run.id,
                    nodeId: input.rootNode.id,
                    providerInstanceId: input.run.providerInstanceId,
                    occurredAt: completedAt,
                    payload: finalizedAttempt,
                  },
                ]),
            ...(input.terminal.status === "interrupted"
              ? [
                  {
                    id: yield* allocateEventId(),
                    type: "turn-item.updated" as const,
                    threadId: input.run.threadId,
                    runId: input.run.id,
                    nodeId: input.rootNode.id,
                    providerInstanceId: input.run.providerInstanceId,
                    occurredAt: completedAt,
                    payload: makeInterruptResultTurnItem({
                      idAllocator,
                      run: input.run,
                      rootNode: input.rootNode,
                      providerThread: input.providerThread,
                      completedAt,
                    }),
                  },
                ]
              : []),
            ...(input.terminal.status === "failed" &&
            (!input.failureItemPersisted || automaticProviderRetry !== undefined)
              ? [
                  {
                    id: yield* allocateEventId(),
                    type: "turn-item.updated" as const,
                    threadId: input.run.threadId,
                    runId: input.run.id,
                    nodeId: input.rootNode.id,
                    providerInstanceId: input.run.providerInstanceId,
                    occurredAt: completedAt,
                    payload: {
                      ...makeProviderFailureTurnItem({
                        driver: input.terminal.driver,
                        threadId: input.run.threadId,
                        runId: input.run.id,
                        nodeId: input.rootNode.id,
                        providerThreadId: input.terminal.providerThreadId,
                        providerTurnId: input.terminal.providerTurnId,
                        itemOrdinal: input.terminal.failureItemOrdinal,
                        failure: input.terminal.failure,
                        occurredAt: completedAt,
                      }),
                      // Keep the error item status "failed" (with TURN_STOPPED_CODE) so older
                      // web/phone clients still render the stopped notice prominently; the run,
                      // attempt, provider turn and thread shell are all "interrupted".
                      ...(automaticProviderRetry === undefined ? {} : { automaticProviderRetry }),
                    },
                  },
                ]
              : []),
            {
              id: runEventId,
              type: "run.updated",
              threadId: input.run.threadId,
              runId: input.run.id,
              nodeId: input.rootNode.id,
              providerInstanceId: input.run.providerInstanceId,
              occurredAt: completedAt,
              payload: finalizedRun,
            },
            {
              id: nodeEventId,
              type: "node.updated",
              threadId: input.run.threadId,
              runId: input.run.id,
              nodeId: input.rootNode.id,
              providerInstanceId: input.run.providerInstanceId,
              occurredAt: completedAt,
              payload: finalizedRootNode,
            },
            {
              id: providerThreadEventId,
              type: "provider-thread.updated",
              threadId: input.run.threadId,
              providerInstanceId: input.run.providerInstanceId,
              occurredAt: completedAt,
              payload: finalizedProviderThread,
            },
          ],
        } satisfies Parameters<typeof eventSink.writeWithEffects>[0];
        if (input.writeIfRunCurrent !== undefined) {
          const result = yield* eventSink.writeIfRunCurrent({
            threadId: input.run.threadId,
            runId: input.run.id,
            activeAttemptId: input.writeIfRunCurrent.activeAttemptId,
            expectedStatus: input.writeIfRunCurrent.expectedStatus,
            events: finalization.events,
            effects: finalization.effects,
          });
          if (!result.committed) {
            return;
          }
        } else {
          yield* eventSink.writeWithEffects(finalization);
        }
        yield* input.refreshAfterTurn;
      });

    /**
     * Turns a provider was asked to start and has not reported yet. Stop ends such a run at
     * once, and the chat's next message can follow in the same moment. Its turn must not
     * overlap the one still on its way, nor take that one's number.
     */
    const unreportedTurns = new Map<ProviderThreadId, Deferred.Deferred<void>>();
    /**
     * The newest turn of each chat that still listens. An older one can listen on for its
     * background work, or to stop a turn it asked for: what a newer turn starts is not its own.
     */
    const listeningTurns = new Map<ThreadId, { superseded: boolean }>();
    const afterUnreportedTurn = Effect.fnUntraced(function* (
      input: RunExecutionServiceV2StartRootRunInput,
    ) {
      const unreported = unreportedTurns.get(input.providerThread.id);
      if (unreported === undefined) return input;
      yield* Deferred.await(unreported).pipe(
        Effect.timeoutOption(UNREPORTED_TURN_WAIT_MS),
        Effect.provideService(Clock.Clock, reportClock),
      );
      const latestOrdinal = yield* (
        input.readLatestProviderTurnOrdinal?.({
          threadId: input.run.threadId,
          providerThreadId: input.providerThread.id,
        }) ?? Effect.succeed(0)
      );
      return {
        ...input,
        providerTurnOrdinal: Math.max(input.providerTurnOrdinal, latestOrdinal + 1),
      };
    });

    return RunExecutionServiceV2.of({
      startRootRun: (requested) =>
        Effect.gen(function* () {
          const input = yield* afterUnreportedTurn(requested);
          let executionAttempt = input.attempt;
          // Startup failure and stream shutdown can report the same attempt.
          const refreshAfterTurn = yield* Effect.cached(
            finalizationObserver.refreshAfterTurn(input.appThread.projectId).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("failed to refresh pull requests after run termination", {
                  threadId: input.run.threadId,
                  runId: input.run.id,
                  cause,
                }),
              ),
            ),
          );
          const makeFailedTerminalEvent = (
            failure: OrchestrationV2ProviderFailure,
            failureItemOrdinal: number,
            providerTurnId?: ProviderTurnId,
          ): ProviderTerminalEvent => ({
            type: "turn.terminal",
            driver: input.providerThread.driver,
            providerThreadId: input.providerThread.id,
            providerTurnId:
              providerTurnId ??
              input.attempt.providerTurnId ??
              idAllocator.derive.providerTurn({
                driver: input.providerThread.driver,
                nativeTurnId: `failed:${input.attempt.id}`,
              }),
            runOrdinal: input.run.ordinal,
            failureItemOrdinal,
            status: "failed",
            failure,
            threadDisposition: "reusable",
          });
          const responseStreamingMode = yield* Effect.gen(function* () {
            const responseStreamingMode = yield* serverSettings.getSettings.pipe(
              Effect.map(
                (settings) =>
                  resolveProjectSettings(settings, input.appThread.projectId).settings
                    .responseStreamingMode,
              ),
            );
            yield* checkpointService
              .captureBaseline({
                scope: input.checkpointScope,
                ordinalWithinScope: Math.max(0, input.run.ordinal - 1),
              })
              .pipe(
                Effect.catchCause((cause) =>
                  Cause.hasInterruptsOnly(cause)
                    ? Effect.failCause(cause)
                    : Effect.logWarning(
                        "orchestration V2 checkpoint baseline capture failed; starting provider without a baseline",
                        { runId: input.run.id },
                      ),
                ),
              );
            if (
              input.shouldStartProviderTurn !== undefined &&
              !(yield* input.shouldStartProviderTurn())
            ) {
              return null;
            }
            return responseStreamingMode;
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.gen(function* () {
                if (Cause.hasInterruptsOnly(cause)) {
                  return yield* Effect.failCause(cause);
                }
                yield* Effect.logError("orchestration V2 run preparation failed", {
                  runId: input.run.id,
                  cause,
                });
                const rootCause = providerFailureRootCause(cause);
                yield* writeFinalRunEvents({
                  appThread: input.appThread,
                  run: input.run,
                  signOut: isSignOutCommand(input.message),
                  rootNode: input.rootNode,
                  checkpointScope: input.checkpointScope,
                  providerThread: input.providerThread,
                  attempt: executionAttempt,
                  terminal: makeFailedTerminalEvent(
                    makeProviderFailure({
                      cause: Cause.squash(cause),
                      // The persisted item keeps the bounded, redacted cause;
                      // the logged cause has the full chain.
                      message:
                        knownProviderFailureMessage(cause) ??
                        rootCause.message ??
                        "The agent could not start this turn. Try again.",
                      code: rootCause.kind,
                      class: "unknown",
                    }),
                    input.providerTurnOrdinal * 100 + 1,
                  ),
                  failureItemPersisted: false,
                  refreshAfterTurn,
                  writeIfRunCurrent: {
                    activeAttemptId: input.attemptId,
                    expectedStatus: "running",
                  },
                }).pipe(
                  // The run is already running, so no retry of the start would end it.
                  Effect.provideService(ProviderStorageRetry, "until_available"),
                );
                return null;
              }),
            ),
            Effect.mapError(
              (cause) =>
                new RunExecutionStartError({
                  commandId: input.commandId,
                  runId: input.run.id,
                  cause,
                }),
            ),
          );
          if (responseStreamingMode === null) {
            return;
          }
          const terminalEvent = yield* Ref.make<ProviderTerminalEvent | null>(null);
          const latestTurnItemOrdinal = yield* Ref.make(input.providerTurnOrdinal * 100);
          const latestProviderThread = yield* Ref.make(input.providerThread);
          const latestRootProviderTurn = yield* Ref.make<OrchestrationV2ProviderTurn | undefined>(
            undefined,
          );
          const routeIdentity: ProviderEventRouteIdentity = {
            threadId: input.run.threadId,
            runId: input.run.id,
            attemptId: input.attempt.id,
            providerThreadId: input.providerThread.id,
          };
          const eventSubscription =
            input.session.subscribeFilteredEvents &&
            input.session.providerSession.capabilities.sessions
              .supportsMultipleProviderThreadsPerSession
              ? yield* input.session.subscribeFilteredEvents(
                  makeProviderSnapshotFilter(
                    routeIdentity,
                    input.relatedThreadIds,
                    input.attempt.providerTurnId,
                  ),
                )
              : input.session.subscribeEvents === undefined
                ? { events: input.session.events, close: Effect.void }
                : yield* input.session.subscribeEvents;
          const inheritedBackgroundTurnItems = yield* (
            input.loadInheritedBackgroundTurnItems?.() ?? Effect.succeed([])
          ).pipe(
            Effect.onError(() => eventSubscription.close),
            Effect.mapError(
              (cause) =>
                new RunExecutionStartError({
                  commandId: input.commandId,
                  runId: input.run.id,
                  cause,
                }),
            ),
          );
          const inheritedBackgroundTurnItemsById = new Map(
            inheritedBackgroundTurnItems.map((item) => [item.id, item.runId]),
          );
          let eventRouting = makeProviderEventRoutingState({
            identity: routeIdentity,
            inheritedBackgroundTurnItems,
            providerTurnId: input.attempt.providerTurnId,
            ...(input.relatedThreadIds === undefined
              ? {}
              : { relatedThreadIds: input.relatedThreadIds }),
            ...(input.relatedProviderThreadIds === undefined
              ? {}
              : { relatedProviderThreadIds: input.relatedProviderThreadIds }),
          });
          const rootTerminalSeen = yield* Ref.make(false);
          const rootTerminalRead = yield* Deferred.make<void>();
          const rootRunFinalized = yield* Ref.make(false);
          const providerThreadOwnerLost = yield* Ref.make(false);
          const activeChildProviderTurns = yield* Ref.make<ReadonlySet<ProviderTurnId>>(new Set());
          const activeChildSubagents = yield* Ref.make<ReadonlySet<NodeId>>(new Set());
          const activeBackgroundTurnItems = yield* Ref.make<
            ReadonlySet<OrchestrationV2TurnItem["id"]>
          >(new Set(inheritedBackgroundTurnItemsById.keys()));
          const clock = yield* Clock.Clock;
          const eventsSince = clock.currentTimeMillisUnsafe();
          let lastToolCallAt = eventsSince;
          const openRunOwnedSubagents = yield* Ref.make(emptyOpenRunOwnedSubagentProjection());
          const openRootToolCalls = new Map<TurnItemId, NodeId | null>();
          const messageUserInputNodeIds = new Set<NodeId>();
          const finalizeRootRun = (terminal: ProviderTerminalEvent) =>
            Effect.gen(function* () {
              if (yield* Ref.get(rootRunFinalized)) {
                return;
              }
              if (input.settleInlinePromptDelivery !== undefined) {
                const turn = yield* Ref.get(latestRootProviderTurn);
                yield* input.settleInlinePromptDelivery(turn?.promptDropped === true);
              }
              const providerThread = yield* Ref.get(latestProviderThread);
              const openSubagents = yield* Ref.get(openRunOwnedSubagents);
              yield* writeFinalRunEvents({
                appThread: input.appThread,
                run: input.run,
                signOut: isSignOutCommand(input.message),
                rootNode: input.rootNode,
                checkpointScope: input.checkpointScope,
                providerThread,
                attempt: executionAttempt,
                ...(input.shouldFinalizeRun === undefined
                  ? {}
                  : {
                      shouldFinalizeRun: input.shouldFinalizeRun,
                      // Stop may commit between the ownership read and this
                      // terminal write. Gate the events and checkpoint together.
                      writeIfRunCurrent: {
                        activeAttemptId: input.attempt.id,
                        expectedStatus: "running" as const,
                      },
                    }),
                ...(input.hasUnpairedRunInterruptRequest === undefined
                  ? {}
                  : {
                      hasUnpairedRunInterruptRequest: input.hasUnpairedRunInterruptRequest,
                    }),
                openRunOwnedSubagents: openSubagents,
                terminal,
                retryWorked: lastToolCallAt - eventsSince >= RETRY_WORKED_MS,
                failureItemPersisted: terminal.status === "failed",
                refreshAfterTurn,
              }).pipe(
                Effect.provideService(ProviderStorageRetry, "bounded"),
                Effect.mapError(
                  (cause) => new RunExecutionIngestError({ runId: input.run.id, cause }),
                ),
              );
              if (
                isRunOwnedSubagentTerminalStatus(terminal.status) &&
                !childTurnsContinue(terminal)
              ) {
                yield* Ref.set(openRunOwnedSubagents, emptyOpenRunOwnedSubagentProjection());
              }
              yield* Ref.set(rootRunFinalized, true);
            });
          // The stored rows of the work this run still tracks as open on the given threads.
          const loadTrackedWork = Effect.fn("RunExecutionService.loadTrackedWork")(function* (
            threadIds: Iterable<ThreadId>,
          ) {
            const open = yield* Ref.get(openRunOwnedSubagents);
            const subagents = new Map<NodeId, OrchestrationV2Subagent>();
            const nodes = new Map<NodeId, OrchestrationV2ExecutionNode>();
            const turnItems = new Map<TurnItemId, OrchestrationV2TurnItem>();
            if (input.loadUnsettledWork === undefined) return { subagents, nodes, turnItems };
            const trackedItemIds = new Set<TurnItemId>([
              ...openRootToolCalls.keys(),
              ...open.childTurnItems.keys(),
              ...[...open.turnItems.values()].map((item) => item.id),
            ]);
            if (trackedItemIds.size === 0 && open.subagents.size === 0)
              return { subagents, nodes, turnItems };
            const toolCallNodeIds = new Set(
              [...openRootToolCalls.values()].filter((nodeId) => nodeId !== null),
            );
            for (const threadId of new Set(threadIds)) {
              const stored = yield* input.loadUnsettledWork(
                threadId,
                [
                  ...[...open.nodes.values(), ...open.subagents.values()]
                    .filter((record) => record.threadId === threadId)
                    .map((record) => record.id),
                  ...(threadId === input.run.threadId ? toolCallNodeIds : []),
                ],
                [...trackedItemIds],
              );
              for (const subagent of stored.subagents) {
                if (open.subagents.has(subagent.id) && !isSettledSubagentStatus(subagent.status)) {
                  subagents.set(subagent.id, subagent);
                }
              }
              for (const node of stored.nodes) {
                if (
                  (open.nodes.has(node.id) || toolCallNodeIds.has(node.id)) &&
                  isOpenExecutionNodeStatus(node.status)
                ) {
                  nodes.set(node.id, node);
                }
              }
              for (const item of stored.turnItems) {
                if (trackedItemIds.has(item.id) && !isSettledTurnItemStatus(item.status)) {
                  turnItems.set(item.id, item);
                }
              }
            }
            return { subagents, nodes, turnItems };
          });
          const loadLostRootToolCalls = loadTrackedWork([input.run.threadId]).pipe(
            Effect.map(({ turnItems, nodes }) => ({
              toolCalls: [...turnItems.values()].filter((item) => openRootToolCalls.has(item.id)),
              nodes,
            })),
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) =>
                Effect.logWarning(
                  "orchestration V2 failed to read tool calls lost with the provider runtime",
                  { runId: input.run.id, cause },
                ).pipe(Effect.as(noLostToolCalls)),
            ),
          );
          /** Stops a turn whose end nobody would store any more. */
          const interruptUnrecordedTurn = Effect.fnUntraced(function* (
            providerTurn: OrchestrationV2ProviderTurn,
          ) {
            if (isTerminalProviderTurnStatus(providerTurn.status)) return;
            const providerThread = yield* Ref.get(latestProviderThread);
            yield* Effect.suspend(() =>
              input.session.interruptTurn({ providerThread, providerTurnId: providerTurn.id }),
            ).pipe(
              Effect.timeout("25 seconds"),
              // A released adapter can interrupt its own stop request. The run still needs a terminal event.
              Effect.catchCause(() =>
                Effect.logWarning("Could not interrupt the unrecorded provider turn", {
                  runId: input.run.id,
                }),
              ),
            );
          });
          // Subagents and tool calls that outlived the root run die with the provider runtime. Stop
          // can settle them meanwhile, so each write holds only while its stored row is unchanged.
          const endWorkLostAfterRootRun = Effect.fn("RunExecutionService.endWorkLostAfterRootRun")(
            function* (completedAt: DateTime.Utc) {
              const allocateEventId = () =>
                idAllocator.allocate.event({ threadId: input.run.threadId });
              const open = yield* Ref.get(openRunOwnedSubagents);
              const stored = yield* loadTrackedWork([
                input.run.threadId,
                ...[
                  ...open.subagents.values(),
                  ...open.nodes.values(),
                  ...open.childTurnItems.values(),
                ].map((record) => record.threadId),
              ]);
              for (const subagent of stored.subagents.values()) {
                const subagentItemId = open.turnItems.get(subagent.id)?.id;
                const subagentItem =
                  subagentItemId === undefined ? undefined : stored.turnItems.get(subagentItemId);
                const events = yield* cascadeTerminalizeRunOwnedSubagents({
                  run: input.run,
                  open: {
                    subagents: new Map([[subagent.id, subagent]]),
                    turnItems: new Map(
                      subagentItem?.type === "subagent" ? [[subagent.id, subagentItem]] : [],
                    ),
                    childTurnItems: new Map(
                      [...stored.turnItems].filter(
                        ([id, item]) =>
                          open.childTurnItems.has(id) && item.threadId === subagent.childThreadId,
                      ),
                    ),
                    nodes: new Map(
                      [...stored.nodes].filter(
                        ([id, node]) =>
                          id === subagent.id || node.threadId === subagent.childThreadId,
                      ),
                    ),
                    linkedChildThreadIds: new Set(
                      subagent.childThreadId === null ? [] : [subagent.childThreadId],
                    ),
                  },
                  status: "failed",
                  completedAt,
                  allocateEventId,
                });
                yield* eventSink.writeIfSubagentUnchanged({ expected: subagent, events });
              }
              for (const toolCall of stored.turnItems.values()) {
                if (!openRootToolCalls.has(toolCall.id)) continue;
                yield* eventSink.writeIfTurnItemUnchanged({
                  expected: toolCall,
                  events: yield* interruptLostToolCalls({
                    run: input.run,
                    lost: { toolCalls: [toolCall], nodes: stored.nodes },
                    completedAt,
                    allocateEventId,
                  }),
                });
              }
              yield* Ref.set(openRunOwnedSubagents, emptyOpenRunOwnedSubagentProjection());
              openRootToolCalls.clear();
            },
            (effect) =>
              effect.pipe(
                Effect.catchCauseIf(
                  (cause) => !Cause.hasInterruptsOnly(cause),
                  (cause) =>
                    Effect.logWarning(
                      "orchestration V2 failed to end work lost with the provider runtime",
                      { runId: input.run.id, cause },
                    ),
                ),
              ),
          );
          const trackChildEvent = Effect.fnUntraced(function* (
            event: ProviderAdapter.ProviderAdapterV2Event,
            deliverable: boolean,
            routing: ProviderEventRoutingState,
          ) {
            if (event.type === "provider_turn.updated") {
              const isRoot =
                event.providerTurn.runAttemptId === input.attempt.id ||
                event.providerTurn.id === routing.rootProviderTurnId;
              if (!isRoot) {
                yield* Ref.update(activeChildProviderTurns, (current) => {
                  const next = new Set(current);
                  if (isTerminalProviderTurnStatus(event.providerTurn.status)) {
                    next.delete(event.providerTurn.id);
                  } else {
                    next.add(event.providerTurn.id);
                  }
                  return next;
                });
              }
            }
            if (event.type === "subagent.updated") {
              const belongsToRootRun = event.subagent.runId === input.run.id;
              const belongsToOwnedChildThread =
                event.subagent.threadId !== input.run.threadId &&
                routing.ownedThreadIds.has(event.subagent.threadId);
              if (belongsToRootRun || belongsToOwnedChildThread) {
                yield* Ref.update(activeChildSubagents, (current) => {
                  const next = new Set(current);
                  if (isSettledSubagentStatus(event.subagent.status)) {
                    next.delete(event.subagent.id);
                  } else {
                    next.add(event.subagent.id);
                  }
                  return next;
                });
              }
              // Snapshot run-owned subagents for interrupt cascade.
              // Preserve childThreadId linkage for the root-run lifetime even
              // after the subagent row terminalizes, so open child-thread
              // nodes can still be proven linked on a later root interrupt.
              // A provider records nested native subagents on the child
              // thread, runless; they die with this run too.
              if (
                belongsToRootRun ||
                (belongsToOwnedChildThread &&
                  event.subagent.runId === null &&
                  event.subagent.origin === "provider_native")
              ) {
                yield* Ref.update(openRunOwnedSubagents, (current) => {
                  const withLink = withLinkedChildThreadId(current, event.subagent.childThreadId);
                  const subagents = new Map(withLink.subagents);
                  if (isSettledSubagentStatus(event.subagent.status)) {
                    subagents.delete(event.subagent.id);
                  } else {
                    subagents.set(event.subagent.id, event.subagent);
                  }
                  return { ...withLink, subagents };
                });
              }
            }
            if (event.type === "node.updated") {
              // Stop can land after the provider opens an approval or question node
              // but before it sends the request. No answer or request cancellation
              // can close it then.
              const endsWithRoot =
                (event.node.kind === "subagent" ||
                  event.node.kind === "approval_request" ||
                  (event.node.kind === "user_input_request" &&
                    !messageUserInputNodeIds.has(event.node.id))) &&
                event.node.runId === input.run.id;
              const belongsToOwnedChildThread =
                event.node.threadId !== input.run.threadId &&
                routing.ownedThreadIds.has(event.node.threadId);
              if (
                !endsWithRoot &&
                !(
                  belongsToOwnedChildThread &&
                  (event.node.runId === null || event.node.runId === input.run.id)
                )
              ) {
                return;
              }
              yield* Ref.update(openRunOwnedSubagents, (current) => {
                const nodes = new Map(current.nodes);
                if (isOpenExecutionNodeStatus(event.node.status)) {
                  nodes.set(event.node.id, event.node);
                } else {
                  nodes.delete(event.node.id);
                }
                return { ...current, nodes };
              });
            }
            if (
              event.type === "runtime_request.updated" &&
              event.runtimeRequest.kind === "user_input" &&
              event.runtimeRequest.responseCapability.type === "message"
            ) {
              // Message-capability questions can outlive a failed turn once persisted.
              messageUserInputNodeIds.add(event.runtimeRequest.nodeId);
              yield* Ref.update(openRunOwnedSubagents, (current) => {
                if (!current.nodes.has(event.runtimeRequest.nodeId)) return current;
                const nodes = new Map(current.nodes);
                nodes.delete(event.runtimeRequest.nodeId);
                return { ...current, nodes };
              });
            }
            if (event.type === "turn_item.updated") {
              const belongsToRootRun = event.turnItem.runId === input.run.id;
              if (
                belongsToRootRun &&
                event.turnItem.threadId === input.run.threadId &&
                processBoundToolCallTypes.has(event.turnItem.type)
              ) {
                if (isSettledTurnItemStatus(event.turnItem.status)) {
                  openRootToolCalls.delete(event.turnItem.id);
                } else {
                  openRootToolCalls.set(event.turnItem.id, event.turnItem.nodeId);
                }
              }
              const belongsToOwnedChildThread =
                event.turnItem.threadId !== input.run.threadId &&
                routing.ownedThreadIds.has(event.turnItem.threadId);
              const belongsToInheritedBackgroundItem =
                event.turnItem.threadId === input.run.threadId &&
                event.turnItem.runId !== null &&
                inheritedBackgroundTurnItemsById.get(event.turnItem.id) === event.turnItem.runId;
              if (
                backgroundCapableTurnItemTypes.has(event.turnItem.type) &&
                (belongsToRootRun || belongsToOwnedChildThread || belongsToInheritedBackgroundItem)
              ) {
                yield* Ref.update(activeBackgroundTurnItems, (current) => {
                  const next = new Set(current);
                  if (isSettledTurnItemStatus(event.turnItem.status)) {
                    next.delete(event.turnItem.id);
                  } else {
                    next.add(event.turnItem.id);
                  }
                  return next;
                });
              }
              if (
                belongsToOwnedChildThread &&
                (event.turnItem.runId === null || belongsToRootRun) &&
                deliverable
              ) {
                yield* Ref.update(openRunOwnedSubagents, (current) => {
                  const childTurnItems = new Map(current.childTurnItems);
                  if (isSettledTurnItemStatus(event.turnItem.status)) {
                    childTurnItems.delete(event.turnItem.id);
                  } else {
                    childTurnItems.set(event.turnItem.id, event.turnItem);
                  }
                  return { ...current, childTurnItems };
                });
              }
              if (belongsToRootRun && event.turnItem.type === "subagent") {
                const subagentItem = event.turnItem;
                yield* Ref.update(openRunOwnedSubagents, (current) => {
                  const withLink = withLinkedChildThreadId(current, subagentItem.childThreadId);
                  const turnItems = new Map(withLink.turnItems);
                  if (isSettledTurnItemStatus(subagentItem.status)) {
                    turnItems.delete(subagentItem.subagentId);
                  } else {
                    turnItems.set(subagentItem.subagentId, subagentItem);
                  }
                  return { ...withLink, turnItems };
                });
              }
            }
          });
          const trackChildLifecycle = (
            event: ProviderAdapter.ProviderAdapterV2Event,
            deliverable: boolean,
          ) => {
            // Streamed text of this run's own thread is nearly every event, and tracks nothing.
            const text =
              event.type === "turn_item.updated"
                ? event.turnItem.type === "assistant_message" || event.turnItem.type === "reasoning"
                  ? event.turnItem
                  : undefined
                : event.type === "message.updated"
                  ? event.message
                  : undefined;
            if (text !== undefined && text.threadId === input.run.threadId) return Effect.void;
            return trackChildEvent(event, deliverable, eventRouting);
          };
          let storedRosterHasWork = false;
          // Claude background Bash has no turn-item projection. Keep the
          // stream open while this root's provider thread still reports
          // pending roster work so late empty updates can clear Waiting.
          // Use only the thread-scoped probe: session-wide pending work
          // (siblings, wake buffers, session subagents) must not pin this
          // root subscription. Session idle release still uses
          // hasPendingBackgroundWork via ProviderSessionManager.
          const threadHasPendingBackgroundWork = Effect.gen(function* () {
            // The probe reads the adapter's own list, which can be ahead of the events read
            // here. Until the end of the listed work is stored too, the chat would go on waiting.
            if (storedRosterHasWork) return true;
            if (input.session.hasPendingBackgroundWorkForThread === undefined) return false;
            return yield* input.session
              .hasPendingBackgroundWorkForThread(yield* Ref.get(latestProviderThread))
              .pipe(Effect.catchCause(() => Effect.succeed(false)));
          });
          const shouldStopProviderEventIngestion = Effect.gen(function* () {
            if (!(yield* Ref.get(rootTerminalSeen))) {
              return false;
            }
            const terminal = yield* Ref.get(terminalEvent);
            // Terminals that end all owned work drop background tracking immediately.
            if (
              terminal !== null &&
              terminal.status !== "completed" &&
              !childTurnsContinue(terminal)
            ) {
              // A failed turn can leave background commands running in a live process.
              return (
                terminal.status !== "failed" ||
                (yield* Ref.get(providerThreadOwnerLost)) ||
                !(yield* threadHasPendingBackgroundWork)
              );
            }
            const childProviderTurns = yield* Ref.get(activeChildProviderTurns);
            if (childProviderTurns.size > 0) {
              return false;
            }
            const childSubagents = yield* Ref.get(activeChildSubagents);
            if (childSubagents.size > 0) {
              return false;
            }
            // Keep ingesting past root settlement while background-capable
            // items owned by this run (or an owned child thread) are still
            // non-terminal, so their late completion events reach the
            // projection (stuck-spinner fix). Completed runs and failed roots with
            // surviving children keep tracking; other terminals drop it rather than
            // pinning the stream open. Newly owned items depend on
            // adapters emitting a non-terminal event before the root terminal.
            // Exact inherited items are seeded from their selected durable rows.
            //
            // Owner loss (a newer run claimed lastRunOrdinal) must not close
            // this stream while these sets are non-empty: turn_item.updated
            // writes are not ownership-gated, so late completions still land.
            const backgroundItems = yield* Ref.get(activeBackgroundTurnItems);
            if (backgroundItems.size > 0) {
              return false;
            }
            // Owner loss means do not hold the stream open solely for the
            // roster probe; once background sets are empty, release.
            if (yield* Ref.get(providerThreadOwnerLost)) {
              return true;
            }
            return !(yield* threadHasPendingBackgroundWork);
          });
          const listening = { superseded: false };
          const earlier = listeningTurns.get(input.run.threadId);
          if (earlier !== undefined) earlier.superseded = true;
          listeningTurns.set(input.run.threadId, listening);
          const consumerReleased = yield* Ref.make(false);
          const releaseConsumer = Ref.modify(consumerReleased, (released) => [
            !released,
            true,
          ]).pipe(
            Effect.flatMap((shouldRelease) =>
              shouldRelease
                ? Effect.andThen(
                    Effect.sync(() => {
                      if (listeningTurns.get(input.run.threadId) === listening)
                        listeningTurns.delete(input.run.threadId);
                    }),
                    eventSubscription.close,
                  ).pipe(
                    Effect.andThen(
                      McpSessionRegistry.clearActiveMcpRun(input.run.threadId, input.run.id),
                    ),
                  )
                : Effect.void,
            ),
          );
          const filterAssistantEvent = makeAssistantStreamingFilter(responseStreamingMode);
          const reportedTurn = yield* Deferred.make<void>();
          const releaseNextTurn = Effect.suspend(() => {
            if (unreportedTurns.get(input.providerThread.id) === reportedTurn)
              unreportedTurns.delete(input.providerThread.id);
            return Effect.andThen(
              eventSink.setUnrecordedTurnInterrupt(input.attemptId, undefined),
              Deferred.succeed(reportedTurn, undefined),
            );
          });
          let interruptSent = false;
          const interruptReportedTurn = Effect.fnUntraced(function* (
            turn: OrchestrationV2ProviderTurn,
          ) {
            if (interruptSent) return;
            interruptSent = true;
            // Its terminal event releases the next turn.
            const providerThread = yield* Ref.get(latestProviderThread);
            yield* Effect.suspend(() =>
              input.session.interruptTurn({ providerThread, providerTurnId: turn.id }),
            ).pipe(
              // The run has ended and another Stop cannot reach this turn anymore.
              Effect.retry({ times: 2, schedule: Schedule.spaced("500 millis") }),
              Effect.timeout("25 seconds"),
              Effect.catch((cause) =>
                Effect.logWarning("Could not stop a provider turn that started after Stop", {
                  runId: input.run.id,
                  cause,
                }).pipe(Effect.andThen(releaseNextTurn)),
              ),
            );
          });
          let stopCheckedForStartedTurn = false;
          const ingestInput = {
            analyticsContext: {
              modelSelection: input.modelSelection,
              runtimeMode: input.runtimePolicy.runtimeMode,
              interactionMode: input.runtimePolicy.interactionMode,
            },
            providerSessionId: input.providerSessionId,
            providerInstanceId: input.run.providerInstanceId,
            threadId: input.run.threadId,
            runId: input.run.id,
            nodeId: input.rootNode.id,
          };
          const ifThreadOwner = {
            writeIfProviderThreadOwner: {
              providerThreadId: input.providerThread.id,
              runId: input.run.id,
              activeAttemptId: input.attempt.id,
              expectedLastRunOrdinal: input.run.ordinal,
            },
          };
          const noteItemOrdinal = (event: ProviderAdapter.ProviderAdapterV2Event) => {
            if (
              event.type !== "turn_item.updated" ||
              event.turnItem.providerTurnId !== eventRouting.rootProviderTurnId ||
              event.turnItem.ordinal <= Ref.getUnsafe(latestTurnItemOrdinal)
            )
              return Effect.void;
            if (processBoundToolCallTypes.has(event.turnItem.type))
              lastToolCallAt = clock.currentTimeMillisUnsafe();
            return Ref.set(latestTurnItemOrdinal, event.turnItem.ordinal);
          };
          /** Stores one routed event. True once this run needs no further events. */
          const consumeEvent = Effect.fnUntraced(function* (
            event: ProviderAdapter.ProviderAdapterV2Event,
          ) {
            if (
              event.type === "provider_turn.updated" &&
              event.providerTurn.runAttemptId === input.attemptId
            ) {
              yield* Ref.set(latestRootProviderTurn, event.providerTurn);
              if (
                !stopCheckedForStartedTurn &&
                !isTerminalProviderTurnStatus(event.providerTurn.status)
              ) {
                // Stop can commit while ingestion is backing off on a full disk.
                yield* eventSink.setUnrecordedTurnInterrupt(
                  input.attemptId,
                  interruptReportedTurn(event.providerTurn),
                );
              }
            }
            let storedEventCount = 0;
            const eventAt = clock.currentTimeMillisUnsafe();
            // Text still held back is stored ahead of the tool call that follows it,
            // so it keeps its place in the chat.
            for (const releasedEvent of filterAssistantEvent.releaseBefore(event, eventAt)) {
              yield* providerEventIngestor.ingestNormalized({
                ...ingestInput,
                event: releasedEvent,
              });
            }
            const deliveredEvent = filterAssistantEvent(event, eventAt);
            if (deliveredEvent) {
              // Root provider_thread.updated always uses an ownership gate:
              // pre-terminal writeIfRunCurrent (attempt still running), or
              // post-terminal writeIfProviderThreadOwner so late roster
              // clears still land while this attempt owns the run and this
              // run owns lastRunOrdinal.
              const rootTerminalAlreadySeen = Ref.getUnsafe(rootTerminalSeen);
              const isRootProviderThreadUpdate =
                event.type === "provider_thread.updated" &&
                event.providerThread.id === input.providerThread.id;
              const reportsRunFailure =
                (event.type === "turn.terminal" && event.status === "failed") ||
                (event.type === "provider_turn.updated" &&
                  event.providerTurn.runAttemptId === input.attempt.id &&
                  event.providerTurn.status === "failed") ||
                (event.type === "turn_item.updated" &&
                  event.turnItem.type === "error" &&
                  event.turnItem.runId === input.run.id);
              let storedEvents = yield* providerEventIngestor.ingestNormalized({
                ...ingestInput,
                event: deliveredEvent,
                ...(isRootProviderThreadUpdate && rootTerminalAlreadySeen
                  ? ifThreadOwner
                  : isRootProviderThreadUpdate
                    ? {
                        writeIfRunCurrent: {
                          runId: input.run.id,
                          activeAttemptId: input.attempt.id,
                          expectedStatus: "running" as const,
                        },
                      }
                    : reportsRunFailure
                      ? { unlessMovedRunId: input.run.id }
                      : {}),
              });
              // Stop can end the run before the turn's last reports are read here. One of
              // them clears the background work that died with the turn.
              if (
                event.type === "provider_thread.updated" &&
                isRootProviderThreadUpdate &&
                !rootTerminalAlreadySeen &&
                storedEvents.length === 0 &&
                (event.providerThread.pendingBackgroundTasks?.length ?? 0) === 0
              ) {
                storedEvents = yield* providerEventIngestor.ingestNormalized({
                  ...ingestInput,
                  event:
                    event.providerThread.status === "active"
                      ? {
                          ...event,
                          providerThread: { ...event.providerThread, status: "idle" },
                        }
                      : event,
                  ...ifThreadOwner,
                });
              }
              storedEventCount = storedEvents.length;
              if (isRootProviderThreadUpdate && rootTerminalAlreadySeen && storedEventCount === 0) {
                // Ownership lost (or thread row missing). Stop pinning the
                // stream on this run's background probe.
                yield* Ref.set(providerThreadOwnerLost, true);
              }
            }
            if (
              !stopCheckedForStartedTurn &&
              event.type === "provider_turn.updated" &&
              event.providerTurn.runAttemptId === input.attemptId
            ) {
              stopCheckedForStartedTurn = true;
              yield* eventSink.setUnrecordedTurnInterrupt(input.attemptId, undefined);
              // A Stop before the provider even reported this turn could not
              // signal it. Recheck ownership once the report is durable.
              if (
                input.shouldFinalizeRun === undefined ||
                isTerminalProviderTurnStatus(event.providerTurn.status) ||
                (yield* input.shouldFinalizeRun().pipe(retryProviderStorageRead))
              )
                yield* releaseNextTurn;
              else yield* interruptReportedTurn(event.providerTurn);
            }
            if (
              event.type === "provider_thread.updated" &&
              event.reportedRuntimeMode === undefined
            ) {
              if (event.providerThread.id === input.providerThread.id && storedEventCount > 0) {
                yield* Ref.set(latestProviderThread, event.providerThread);
                storedRosterHasWork =
                  (event.providerThread.pendingBackgroundTasks?.length ?? 0) > 0;
              }
            }
            yield* noteItemOrdinal(event);
            if (event.type === "turn.terminal") {
              yield* Ref.set(terminalEvent, event);
              yield* Ref.set(rootTerminalSeen, true);
              yield* Deferred.succeed(rootTerminalRead, undefined);
              yield* finalizeRootRun(event);
              yield* releaseNextTurn;
            }
            const tracked = trackChildLifecycle(event, deliveredEvent !== null);
            if (tracked !== Effect.void) yield* tracked;
            return Ref.getUnsafe(rootTerminalSeen)
              ? yield* shouldStopProviderEventIngestion
              : false;
          });
          /** `consumeEvent` for streamed rows of a running turn that arrived together. */
          const consumeRows = Effect.fnUntraced(function* (
            events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
          ) {
            const eventAt = clock.currentTimeMillisUnsafe();
            const delivered: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
            const kept = events.map((event) => {
              delivered.push(...filterAssistantEvent.releaseBefore(event, eventAt));
              const deliveredEvent = filterAssistantEvent(event, eventAt);
              if (deliveredEvent) delivered.push(deliveredEvent);
              return deliveredEvent !== null;
            });
            const track = (open: boolean) =>
              Effect.forEach(
                events,
                (event, index) =>
                  open && !isOpenRow(event)
                    ? Effect.void
                    : trackChildLifecycle(event, kept[index]!),
                { discard: true },
              );
            if (delivered.length > 0) {
              yield* providerEventIngestor
                .ingestTogether(delivered.map((event) => ({ ...ingestInput, event })))
                .pipe(
                  // Some rows can be stored all the same. What they left open ends with the run,
                  // which reads the stored rows first.
                  Effect.tapError(() => track(true)),
                );
            }
            for (const event of events) yield* noteItemOrdinal(event);
            yield* track(false);
          });
          /**
           * Routes the events that arrived together, then stores the ones this run owns in order.
           * One loop, because this runs for every streamed update of every agent.
           */
          const consumeBatch = Effect.fnUntraced(function* (
            batch: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
          ) {
            if (listening.superseded) {
              if (!eventRouting.rootTurnEnded)
                eventRouting = { ...eventRouting, rootTurnEnded: true };
              // Prompts are taken in order: once the newer one is, this one never will be.
              const taken =
                Ref.getUnsafe(latestRootProviderTurn) === undefined
                  ? batch.find(
                      (event) =>
                        event.type === "provider_turn.updated" &&
                        event.providerTurn.providerThreadId === input.providerThread.id &&
                        event.providerTurn.runAttemptId !== null,
                    )
                  : undefined;
              if (
                taken?.type === "provider_turn.updated" &&
                taken.providerTurn.runAttemptId !== input.attemptId
              ) {
                neverTaken = true;
                return false;
              }
            }
            const routed = batch.filter((event) => {
              const [belongs, routing] = routeProviderEvent(event, routeIdentity, eventRouting);
              eventRouting = routing;
              return belongs;
            });
            let next = 0;
            while (next < routed.length) {
              const rows = Ref.getUnsafe(rootTerminalSeen) ? 0 : countStreamedRows(routed, next);
              if (rows > 1) {
                yield* consumeRows(routed.slice(next, next + rows));
                next += rows;
              } else if (yield* consumeEvent(routed[next++]!)) return false;
            }
            return true;
          });
          let neverTaken = false;
          const consumeEvents = Stream.toChannel(eventSubscription.events).pipe(
            Channel.runForEachWhile(consumeBatch),
            Effect.mapError((cause) => new RunExecutionIngestError({ runId: input.run.id, cause })),
            Effect.flatMap(() =>
              Effect.gen(function* () {
                if (neverTaken) return;
                const terminal = yield* Ref.get(terminalEvent);
                if (terminal === null) {
                  // A session release interrupts or fails the stream; a clean
                  // end without a terminal means the run would never settle.
                  return yield* new RunExecutionIngestError({
                    runId: input.run.id,
                    cause: new ProviderAdapter.ProviderAdapterEventStreamError({
                      raisedByT3: true,
                      driver: input.providerThread.driver,
                      providerSessionId: input.providerSessionId,
                      cause: "Provider event stream ended without a root terminal.",
                    }),
                  });
                }
                yield* finalizeRootRun(terminal);
              }),
            ),
            // A detached consumer must stop its native turn. Otherwise a
            // successful native result can disappear with the subscription.
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) =>
                Effect.gen(function* () {
                  yield* Effect.logWarning("orchestration V2 provider event ingestion failed", {
                    runId: input.run.id,
                    cause,
                  });
                  const squashed = Cause.squash(cause);
                  const streamError =
                    isRunExecutionIngestError(squashed) &&
                    isProviderEventStreamError(squashed.cause)
                      ? squashed.cause
                      : undefined;
                  if (yield* Ref.get(rootRunFinalized)) {
                    // After settlement only the provider can confirm a runtime loss.
                    if (streamError && !streamError.raisedByT3)
                      yield* endWorkLostAfterRootRun(yield* DateTime.now);
                    return;
                  }
                  const providerThread = yield* Ref.get(latestProviderThread);
                  const providerTurn = yield* Ref.get(latestRootProviderTurn);
                  const rootEnded = yield* Ref.get(rootTerminalSeen);
                  if (providerTurn !== undefined && !rootEnded)
                    yield* interruptUnrecordedTurn(providerTurn);
                  const latestItemOrdinal = yield* Ref.get(latestTurnItemOrdinal);
                  const openSubagents = yield* Ref.get(openRunOwnedSubagents);
                  // An active turn loses its calls even on a server-side release, e.g.
                  // a workspace handoff closing its own session. A failed write alone does not.
                  const lostToolCalls = streamError
                    ? yield* loadLostRootToolCalls
                    : noLostToolCalls;
                  const settle = writeFinalRunEvents({
                    appThread: input.appThread,
                    run: input.run,
                    signOut: isSignOutCommand(input.message),
                    rootNode: input.rootNode,
                    checkpointScope: input.checkpointScope,
                    providerThread,
                    attempt: executionAttempt,
                    ...(providerTurn === undefined || rootEnded
                      ? {}
                      : { stoppedProviderTurn: providerTurn }),
                    writeIfRunCurrent: {
                      activeAttemptId: input.attempt.id,
                      expectedStatus: "running",
                    },
                    openRunOwnedSubagents: openSubagents,
                    stoppedByUser:
                      streamError?.raisedByT3 === true &&
                      (streamError.cause === CLIENT_REQUESTED ||
                        streamError.cause === RUNTIME_MODE_CHANGED),
                    lostToolCalls,
                    terminal: makeFailedTerminalEvent(
                      makeProviderFailure({
                        cause: Cause.squash(cause),
                        ...(isProviderStorageFailure(cause)
                          ? {
                              message:
                                "The server stopped this turn because it could not save the conversation. Check the server's disk space and try again.",
                            }
                          : {}),
                        class: "unknown",
                      }),
                      latestItemOrdinal + 1,
                      providerTurn?.id,
                    ),
                    failureItemPersisted: false,
                    refreshAfterTurn,
                  }).pipe(
                    // Retain only the terminal write after the provider stops.
                    // Recover it on the first successful transaction, or let
                    // startup recovery take over if the server shuts down first.
                    Effect.provideService(ProviderStorageRetry, "until_available"),
                    Effect.mapError(
                      (writeCause) =>
                        new RunExecutionIngestError({
                          runId: input.run.id,
                          cause: { ingest: cause, write: writeCause },
                        }),
                    ),
                  );
                  yield* settle;
                }),
            ),
            // The subscription closes once the run has settled: whatever
            // waits for the close may read the run straight after it.
            Effect.ensuring(releaseConsumer),
            Effect.ensuring(releaseNextTurn),
          );

          // Install the consumer's finalizers before Stop can interrupt startup. Bind the active
          // MCP run before starting the consumer so a fast-ending stream never clears before bind.
          // Once we submit the turn, the consumer must outlive the startup worker.
          const prepared = yield* Effect.acquireUseRelease(
            Effect.gen(function* () {
              yield* McpSessionRegistry.bindActiveMcpRun(input.run.threadId, input.run.id);
              return yield* consumeEvents.pipe(Effect.forkDetach);
            }),
            (providerEventFiber) =>
              Effect.gen(function* () {
                // A context read that fails costs the agent the apps' notes for
                // this turn, not the turn itself.
                const overviewQuestion = isOverviewThreadId(input.run.threadId);
                const appContext = (
                  overviewQuestion
                    ? []
                    : yield* mcpAppModelContext.forThread(input.run.threadId).pipe(
                        Effect.catch((cause) =>
                          Effect.logWarning("Failed to read MCP app model context.", {
                            cause,
                          }).pipe(Effect.as([])),
                        ),
                      )
                ).map((entry) => ({
                  // The item id alone is unique and needs no escaping; server and
                  // tool names are free text that would break the tag Codex wraps
                  // the context in.
                  key: `mcp_app_${entry.itemId.replace(/[^\w.-]/g, "_")}`,
                  text: entry.text,
                }));
                // Overview starts every turn knowing what every chat is doing.
                const overviewText = yield* overviewStatus.forThread(
                  input.run.threadId,
                  input.run.id,
                );
                if (overviewText !== null) {
                  appContext.unshift({
                    key: OverviewStatus.OVERVIEW_STATUS_CONTEXT_KEY,
                    text: overviewText,
                  });
                }
                // Check after the context read: ingestion can settle the run while
                // it awaits. A failed ownership read fails the start below.
                const shouldStart =
                  input.shouldStartProviderTurn === undefined
                    ? Exit.succeed(true)
                    : yield* Effect.exit(input.shouldStartProviderTurn());
                if (Exit.isSuccess(shouldStart) && !shouldStart.value) return null;
                return { providerEventFiber, overviewQuestion, appContext, shouldStart };
              }),
            (fiber, exit) =>
              Exit.isFailure(exit) || exit.value === null
                ? Fiber.interrupt(fiber).pipe(Effect.andThen(releaseConsumer))
                : Effect.void,
          );
          if (prepared === null) return;
          const { providerEventFiber, overviewQuestion, appContext, shouldStart } = prepared;
          const turnInput = {
            appThread: input.appThread,
            threadId: input.run.threadId,
            runId: input.run.id,
            runOrdinal: input.run.ordinal,
            providerTurnOrdinal: input.providerTurnOrdinal,
            ...(input.nativeThreadHasTurns === undefined
              ? {}
              : { nativeThreadHasTurns: input.nativeThreadHasTurns }),
            ...(input.run.restartContinuationOfRunId === undefined
              ? {}
              : {
                  restartContinuationOfRunId: input.run.restartContinuationOfRunId,
                }),
            attemptId: input.attemptId,
            rootNodeId: input.rootNode.id,
            providerThread: input.providerThread,
            message:
              overviewQuestion && input.session.driver !== "claudeAgent"
                ? {
                    ...input.message,
                    text: `${OVERVIEW_SYSTEM_PROMPT}\n\n${overviewPromptText({
                      threadId: input.run.threadId,
                      message: input.message,
                      appContext,
                    })}`,
                  }
                : input.message,
            modelSelection: input.modelSelection,
            runtimePolicy: input.runtimePolicy,
            ...(input.readLatestProviderTurnOrdinal === undefined
              ? {}
              : { readLatestProviderTurnOrdinal: input.readLatestProviderTurnOrdinal }),
            ...(input.recoveryHistory === undefined
              ? {}
              : { recoveryHistory: input.recoveryHistory }),
            ...(appContext.length === 0 ? {} : { appContext }),
          };

          const compact =
            input.message.attachments.length === 0 &&
            input.message.text.trim().toLowerCase() === "/compact";
          const startTurn = Effect.suspend(() =>
            compact
              ? (input.session.compactThread?.(turnInput) ??
                Effect.fail(
                  new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: input.session.driver,
                    threadId: input.run.threadId,
                    providerThreadId: input.providerThread.id,
                    runId: input.run.id,
                    cause: "This provider does not support context compaction.",
                  }),
                ))
              : input.session.startTurn(turnInput),
          );
          const requestProviderStart = Effect.gen(function* () {
            if (input.run.providerRetryContinuationOfRunId !== undefined) {
              // This records request intent, not acceptance. Once it commits,
              // recovery must treat an absent native turn as uncertain too.
              const requested = yield* eventSink
                .writeIfRunCurrent({
                  threadId: input.run.threadId,
                  runId: input.run.id,
                  activeAttemptId: input.attempt.id,
                  expectedStatus: "running",
                  events: [
                    {
                      id: yield* idAllocator.allocate.event({ threadId: input.run.threadId }),
                      type: "run-attempt.updated",
                      threadId: input.run.threadId,
                      runId: input.run.id,
                      nodeId: input.rootNode.id,
                      providerInstanceId: input.run.providerInstanceId,
                      occurredAt: yield* DateTime.now,
                      payload: { ...input.attempt, providerStartRequested: true },
                    },
                  ],
                })
                .pipe(Effect.provideService(ProviderStorageRetry, "bounded"));
              if (!requested.committed) {
                yield* Fiber.interrupt(providerEventFiber);
                return;
              }
              executionAttempt = { ...executionAttempt, providerStartRequested: true };
            }
            unreportedTurns.set(input.providerThread.id, reportedTurn);
            yield* startTurn.pipe(
              // Adapters report the turn before they return. One that has not by now had not taken
              // the prompt, so the next message need not wait. A late one is still stopped.
              Effect.onExit(() =>
                Effect.sleep(CUT_START_REPORT_MS).pipe(
                  Effect.andThen(Ref.get(latestRootProviderTurn)),
                  Effect.flatMap((turn) => (turn === undefined ? releaseNextTurn : Effect.void)),
                  Effect.provideService(Clock.Clock, reportClock),
                  Effect.forkDetach,
                ),
              ),
            );
          });
          const settleFailedStart = Effect.fnUntraced(function* (cause: Cause.Cause<unknown>) {
            yield* Effect.logError("orchestration V2 provider turn start failed", {
              runId: input.run.id,
              cause,
            });
            // Some adapters end the turn they reported before they say that its start failed.
            if (Ref.getUnsafe(latestRootProviderTurn) !== undefined) {
              const ended = yield* Deferred.await(rootTerminalRead).pipe(
                Effect.timeoutOption(FAILED_START_END_MS),
              );
              if (Option.isSome(ended)) return;
            }
            yield* Fiber.interrupt(providerEventFiber);
            // Nobody listens any more, so the turn and its tool calls end here.
            const reportedTurn = yield* Ref.get(latestRootProviderTurn);
            if (reportedTurn !== undefined) yield* interruptUnrecordedTurn(reportedTurn);
            const failure = Cause.squash(cause);
            yield* writeFinalRunEvents({
              appThread: input.appThread,
              run: input.run,
              signOut: isSignOutCommand(input.message),
              rootNode: input.rootNode,
              checkpointScope: input.checkpointScope,
              providerThread: yield* Ref.get(latestProviderThread),
              attempt: executionAttempt,
              ...(reportedTurn === undefined
                ? {}
                : {
                    stoppedProviderTurn: refusedBeforePrompt(failure)
                      ? { ...reportedTurn, promptDropped: true }
                      : reportedTurn,
                    lostToolCalls: yield* loadLostRootToolCalls,
                  }),
              // Checked in the write transaction, not by another
              // read that can fail like the one before the start.
              writeIfRunCurrent: {
                activeAttemptId: input.attempt.id,
                expectedStatus: "running",
              },
              openRunOwnedSubagents: yield* Ref.get(openRunOwnedSubagents),
              terminal: makeFailedTerminalEvent(
                makeProviderFailure({
                  cause: failure,
                  // A failed ownership read is not the provider's fault.
                  class: Exit.isFailure(shouldStart) ? "unknown" : "provider_error",
                }),
                (yield* Ref.get(latestTurnItemOrdinal)) + 1,
                reportedTurn?.id,
              ),
              failureItemPersisted: false,
              refreshAfterTurn,
            }).pipe(
              // The run is already running, so no retry of the start would end it.
              Effect.provideService(ProviderStorageRetry, "until_available"),
            );
          });
          yield* Effect.andThen(shouldStart, requestProviderStart).pipe(
            Effect.catchCause((cause) =>
              settleFailedStart(cause).pipe(
                Effect.mapError(
                  (writeCause) =>
                    new RunExecutionStartError({
                      commandId: input.commandId,
                      runId: input.run.id,
                      cause: { start: cause, write: writeCause },
                    }),
                ),
              ),
            ),
          );
        }),
    } satisfies RunExecutionServiceV2Shape);
  }),
);

export function makeInterruptResultTurnItem(input: {
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly run: OrchestrationV2Run;
  readonly rootNode: OrchestrationV2ExecutionNode;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly completedAt: DateTime.Utc;
}): OrchestrationV2TurnItem {
  return {
    id: input.idAllocator.derive.runSignalTurnItem({
      runId: input.run.id,
      signal: "interrupt-result",
    }),
    threadId: input.run.threadId,
    runId: input.run.id,
    nodeId: input.rootNode.id,
    providerThreadId: input.providerThread.id,
    providerTurnId: input.rootNode.providerTurnId,
    nativeItemRef: null,
    parentItemId: input.idAllocator.derive.runSignalTurnItem({
      runId: input.run.id,
      signal: "interrupt-request",
    }),
    ordinal: input.run.ordinal * 100 + 98,
    status: "interrupted",
    title: "Interrupted",
    startedAt: input.completedAt,
    completedAt: input.completedAt,
    updatedAt: input.completedAt,
    type: "run_interrupt_result",
    message: "Run interrupted by user",
  };
}
