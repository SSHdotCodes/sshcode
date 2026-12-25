import {
  type EventId,
  type NodeId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type * as ProjectionStore from "./ProjectionStore.ts";

/**
 * Closes the plans, questions and secret cards that undone turns left open, as if the user had
 * dismissed them. They leave the chat with their turns, but the chat list would still say the chat
 * waits for the user, and a question nobody answers sets the agent to work again after a while.
 * The agent forgot their subagents too, so results of those no longer reach it. A result of an
 * earlier turn's subagent that only an undone turn read goes along with the next message.
 */
export const closeUndoneTurnRequests = Effect.fn("closeUndoneTurnRequests")(function* <E, R>(
  projections: Pick<
    ProjectionStore.ProjectionStoreV2Shape,
    "getOpenProposedPlans" | "getThreadRecords"
  >,
  input: {
    readonly threadId: ThreadId;
    readonly runIds: ReadonlySet<RunId>;
    readonly now: DateTime.Utc;
    readonly eventId: () => Effect.Effect<EventId, E, R>;
  },
) {
  const { threadId, runIds, now, eventId } = input;
  const events: Array<OrchestrationV2DomainEvent> = [];
  if (runIds.size === 0) return events;
  for (const plan of yield* projections.getOpenProposedPlans(threadId)) {
    if (plan.runId === null || !runIds.has(plan.runId)) continue;
    events.push({
      id: yield* eventId(),
      type: "plan.updated",
      threadId,
      runId: plan.runId,
      nodeId: plan.nodeId,
      occurredAt: now,
      payload: { ...plan, status: "superseded" },
    });
  }
  const { runtimeRequests, turnItems, subagents } = yield* projections.getThreadRecords(
    threadId,
    ["runtimeRequests", "turnItems", "subagents"],
    {
      pendingRuntimeRequestsOnly: true,
      turnItemRunIds: [...runIds],
      turnItemTypes: ["user_input_request", "secret_request"],
      turnItemStatuses: ["waiting"],
    },
  );
  for (const task of subagents) {
    if (task.origin !== "app_owned") continue;
    const { state, observedByRunId } = task.completionDelivery ?? {};
    const read = state === "delivered" || state === "acknowledged";
    let completionDelivery: OrchestrationV2Subagent["completionDelivery"];
    if (task.runId !== null && runIds.has(task.runId)) {
      if (read || state === "disposed") continue;
      completionDelivery = { state: "disposed", observedByRunId: null };
    } else {
      if (!read || observedByRunId == null || !runIds.has(observedByRunId)) continue;
      completionDelivery = { state: "pending", observedByRunId: null, withNextTurn: true };
    }
    events.push({
      id: yield* eventId(),
      type: "subagent.updated",
      threadId,
      ...(task.runId === null ? {} : { runId: task.runId }),
      nodeId: task.id,
      driver: task.driver,
      providerInstanceId: task.providerInstanceId,
      occurredAt: now,
      payload: { ...task, completionDelivery, updatedAt: now },
    });
  }
  const closeItem = Effect.fnUntraced(function* (item: OrchestrationV2TurnItem) {
    events.push({
      id: yield* eventId(),
      type: "turn-item.updated",
      threadId,
      ...(item.runId === null ? {} : { runId: item.runId }),
      ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
      occurredAt: now,
      payload: item,
    });
  });
  const ended = { status: "cancelled" as const, completedAt: now, updatedAt: now };
  const questionNodeIds: Array<NodeId> = [];
  for (const item of turnItems) {
    if (item.type === "secret_request" && item.secretStatus === "pending") {
      yield* closeItem({ ...item, ...ended, secretStatus: "cancelled" });
      continue;
    }
    if (item.type !== "user_input_request") continue;
    const request = runtimeRequests.find((candidate) => candidate.id === item.requestId);
    if (request?.status !== "pending") continue;
    events.push({
      id: yield* eventId(),
      type: "runtime-request.updated",
      threadId,
      ...(item.runId === null ? {} : { runId: item.runId }),
      nodeId: request.nodeId,
      occurredAt: now,
      payload: { ...request, status: "resolved", decision: "cancel", resolvedAt: now },
    });
    questionNodeIds.push(request.nodeId);
    yield* closeItem({ ...item, ...ended });
  }
  if (questionNodeIds.length === 0) return events;
  const { nodes } = yield* projections.getThreadRecords(threadId, ["nodes"], {
    nodeIds: questionNodeIds,
  });
  for (const node of nodes) {
    events.push({
      id: yield* eventId(),
      type: "node.updated",
      threadId,
      ...(node.runId === null ? {} : { runId: node.runId }),
      nodeId: node.id,
      occurredAt: now,
      payload: { ...node, status: "cancelled", completedAt: now },
    });
  }
  return events;
});
