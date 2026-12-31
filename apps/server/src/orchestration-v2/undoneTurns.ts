import {
  type EventId,
  type MessageId,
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
 * The agent forgot their subagents too, so results of those no longer reach it, not even one that
 * already waits in the queue. A result of an earlier turn's subagent that only an undone turn read,
 * or that waited in an undone turn's report, goes along with the next message.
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
  const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], { runIds: [...runIds] });
  // A waiting report of an undone turn may have taken in results of earlier ones.
  const reportedTaskIds = new Set(
    runs.flatMap(({ delegatedCompletion: cohort }) =>
      cohort?.disposition === "open" ? (cohort.delivery?.taskIds ?? []) : [],
    ),
  );
  let stopsKept: Map<NodeId, RunId> | undefined;
  for (const task of subagents) {
    if (task.origin !== "app_owned") continue;
    const { state, observedByRunId, withNextTurn } = task.completionDelivery ?? {};
    const read = state === "delivered" || state === "acknowledged";
    const disposed = { state: "disposed", observedByRunId: null } as const;
    let completionDelivery: OrchestrationV2Subagent["completionDelivery"];
    if (task.runId !== null && runIds.has(task.runId)) {
      if (read || (state === "disposed" && !withNextTurn)) continue;
      completionDelivery = disposed;
    } else {
      // One still being stopped keeps its Stop signal, and the next turn hears of it again.
      const forgotten =
        (read || state === "disposed") && observedByRunId != null && runIds.has(observedByRunId);
      const unreported = state === "claimed" && reportedTaskIds.has(task.id);
      if (!forgotten && !unreported) continue;
      // A completed turn before the one that read the result could only have carried the
      // Stop. Keep that distinction when undoing the result, also for restart recovery.
      if (forgotten && task.status === "completed" && stopsKept === undefined) {
        const { runs: carriers } = yield* projections.getThreadRecords(threadId, ["runs"], {
          recoveryRuns: "carriers",
        });
        stopsKept = new Map();
        for (const carrier of carriers) {
          if (carrier.status !== "completed" || runIds.has(carrier.id)) continue;
          for (const id of carrier.carriedTaskIds ?? []) stopsKept.set(id, carrier.id);
        }
      }
      completionDelivery = {
        state: state === "disposed" ? "disposed" : "pending",
        observedByRunId:
          forgotten && task.status === "completed" ? (stopsKept?.get(task.id) ?? null) : null,
        withNextTurn: true,
      };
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
  const wakeMessageIds: Array<MessageId> = [];
  for (const run of runs) {
    const cohort = run.delegatedCompletion;
    if (cohort?.disposition !== "open") continue;
    if (cohort.delivery !== null) wakeMessageIds.push(cohort.delivery.messageId);
    // One about to be sent is refused from here on.
    events.push({
      id: yield* eventId(),
      type: "run.updated",
      threadId,
      runId: run.id,
      ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
      providerInstanceId: run.providerInstanceId,
      occurredAt: now,
      payload: {
        ...run,
        status: "rolled_back",
        completedAt: now,
        delegatedCompletion: { ...cohort, disposition: "disposed", delivery: null },
      },
    });
  }
  if (wakeMessageIds.length > 0) {
    const { messages } = yield* projections.getThreadRecords(threadId, ["messages"], {
      messageIds: wakeMessageIds,
    });
    const wakeIds = messages.flatMap(({ runId }) => (runId === null ? [] : [runId]));
    const wakes = yield* projections.getThreadRecords(threadId, ["runs", "attempts", "nodes"], {
      runIds: wakeIds,
      attemptRunIds: wakeIds,
      nodeRunIds: wakeIds,
    });
    const cancelled = { status: "cancelled" as const, completedAt: now };
    for (const run of wakes.runs) {
      if (run.status !== "queued") continue;
      const about = { threadId, runId: run.id, occurredAt: now };
      events.push({
        ...about,
        id: yield* eventId(),
        type: "run.updated",
        providerInstanceId: run.providerInstanceId,
        payload: { ...run, ...cancelled, queuePosition: null },
      });
      for (const attempt of wakes.attempts)
        if (attempt.id === run.activeAttemptId)
          events.push({
            ...about,
            id: yield* eventId(),
            type: "run-attempt.updated",
            nodeId: attempt.rootNodeId,
            payload: { ...attempt, ...cancelled },
          });
      for (const node of wakes.nodes)
        if (node.id === run.rootNodeId)
          events.push({
            ...about,
            id: yield* eventId(),
            type: "node.updated",
            nodeId: node.id,
            payload: { ...node, ...cancelled },
          });
    }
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
