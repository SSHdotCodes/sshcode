import {
  EventId,
  MessageId,
  NodeId,
  PlanId,
  RunId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import { applyOrchestrationV2ProjectionEvent } from "./orchestrationV2Projection.ts";
import { v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import { findLatestProposedPlan, hasActionableProposedPlan } from "./proposedPlan.ts";

const at = (minute: number) =>
  DateTime.makeUnsafe(`2026-06-20T00:${String(minute).padStart(2, "0")}:00.000Z`);

const plan = (
  id: string,
  status: OrchestrationV2PlanArtifact["status"],
): Extract<OrchestrationV2PlanArtifact, { readonly kind: "proposed_plan" }> => ({
  id: PlanId.make(id),
  threadId: v2ThreadId,
  nodeId: NodeId.make(`node-${id}`),
  runId: RunId.make(`run-${id}`),
  kind: "proposed_plan",
  markdown: id,
  status,
});

it("offers the later proposal even when the draft above it closed last", () => {
  const final = plan("answer", "active");
  const draft = { ...plan("draft", "superseded"), runId: final.runId, markdown: "" };
  const projection: OrchestrationV2ThreadProjection = {
    ...v2Projection,
    plans: [final, draft],
    turnItems: [final, draft].map((proposal, index) => ({
      id: TurnItemId.make(`item-${proposal.id}`),
      threadId: v2ThreadId,
      runId: proposal.runId,
      nodeId: proposal.nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 2 - index,
      status: index ? "cancelled" : "completed",
      title: null,
      startedAt: at(2 - index),
      completedAt: at(3 + index),
      updatedAt: at(3 + index),
      type: "proposed_plan",
      planId: proposal.id,
      markdown: proposal.markdown,
      streaming: false,
    })),
  };
  expect(findLatestProposedPlan(projection, final.runId)?.id).toBe(final.id);
});

it("prefers a newer run's plan even when an older run had more than 100 items", () => {
  const olderRun = {
    id: RunId.make("run-1"),
    threadId: v2ThreadId,
    ordinal: 1,
    status: "completed" as const,
    providerInstanceId: v2Projection.thread.providerInstanceId,
    modelSelection: v2Projection.thread.modelSelection,
    runtimeMode: "full-access" as const,
    interactionMode: "plan" as const,
    userMessageId: MessageId.make("user-1"),
    providerThreadId: null,
    rootNodeId: NodeId.make("node-run-1"),
    activeAttemptId: null,
    checkpointId: null,
    contextHandoffId: null,
    requestedAt: at(1),
    startedAt: at(1),
    completedAt: at(2),
    updatedAt: at(2),
    error: null,
  };
  const newerRun = {
    ...olderRun,
    id: RunId.make("run-2"),
    ordinal: 2,
    requestedAt: at(3),
    startedAt: at(3),
    completedAt: at(4),
    updatedAt: at(4),
  };
  const olderPlan = { ...plan("older", "superseded"), runId: olderRun.id, markdown: "Old plan" };
  const newerPlan = { ...plan("newer", "active"), runId: newerRun.id, markdown: "New plan" };
  const projection: OrchestrationV2ThreadProjection = {
    ...v2Projection,
    runs: [olderRun, newerRun],
    plans: [olderPlan, newerPlan],
    turnItems: [
      {
        id: TurnItemId.make("item-older"),
        threadId: v2ThreadId,
        runId: olderRun.id,
        nodeId: olderPlan.nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 221,
        status: "completed",
        title: null,
        startedAt: at(1),
        completedAt: at(2),
        updatedAt: at(2),
        type: "proposed_plan",
        planId: olderPlan.id,
        markdown: olderPlan.markdown,
        streaming: false,
      },
      {
        id: TurnItemId.make("item-newer"),
        threadId: v2ThreadId,
        runId: newerRun.id,
        nodeId: newerPlan.nodeId,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 205,
        status: "completed",
        title: null,
        startedAt: at(3),
        completedAt: at(4),
        updatedAt: at(4),
        type: "proposed_plan",
        planId: newerPlan.id,
        markdown: newerPlan.markdown,
        streaming: false,
      },
    ],
  };
  expect(findLatestProposedPlan(projection, RunId.make("run-question"))?.id).toBe(newerPlan.id);
});

it("ignores an empty withdrawn plan that has a higher ordinal than an active plan", () => {
  const active = plan("active", "active");
  const withdrawn = { ...plan("withdrawn", "superseded"), runId: active.runId, markdown: "" };
  const projection: OrchestrationV2ThreadProjection = {
    ...v2Projection,
    plans: [active, withdrawn],
    turnItems: [active, withdrawn].map((proposal, index) => ({
      id: TurnItemId.make(`item-${proposal.id}`),
      threadId: v2ThreadId,
      runId: proposal.runId,
      nodeId: proposal.nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: index + 1,
      status: index === 0 ? "completed" : "cancelled",
      title: null,
      startedAt: at(index + 1),
      completedAt: at(index + 2),
      updatedAt: at(index + 2),
      type: "proposed_plan",
      planId: proposal.id,
      markdown: proposal.markdown,
      streaming: false,
    })),
  };
  expect(findLatestProposedPlan(projection, active.runId)?.id).toBe(active.id);
});

it("offers the newest plan when an old one is known without its row in the chat", () => {
  // A long chat opens with its open plan, but not with the plan's row far above.
  let projection: OrchestrationV2ThreadProjection = {
    ...v2Projection,
    plans: [plan("plan-b-old", "active")],
  };
  const apply = (
    minute: number,
    change: Pick<
      Extract<OrchestrationV2DomainEvent, { readonly type: "plan.updated" | "turn-item.updated" }>,
      "type" | "payload"
    >,
  ) => {
    projection =
      applyOrchestrationV2ProjectionEvent(projection, {
        id: EventId.make(`event-${minute}-${change.type}-${change.payload.id}`),
        threadId: v2ThreadId,
        occurredAt: at(minute),
        ...change,
      } as OrchestrationV2DomainEvent) ?? projection;
  };
  apply(1, { type: "plan.updated", payload: plan("plan-b-old", "superseded") });
  apply(1, { type: "plan.updated", payload: plan("plan-a-new", "active") });
  apply(1, {
    type: "turn-item.updated",
    payload: {
      id: TurnItemId.make("item-new"),
      threadId: v2ThreadId,
      runId: RunId.make("run-plan-a-new"),
      nodeId: NodeId.make("node-plan-a-new"),
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 100,
      status: "completed",
      title: null,
      startedAt: at(1),
      completedAt: at(1),
      updatedAt: at(1),
      type: "proposed_plan",
      planId: PlanId.make("plan-a-new"),
      markdown: "plan-a-new",
      streaming: false,
    },
  });
  // A question about the plan, answered without a new one.
  apply(2, {
    type: "turn-item.updated",
    payload: {
      id: TurnItemId.make("item-answer"),
      threadId: v2ThreadId,
      runId: RunId.make("run-question"),
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 200,
      status: "completed",
      title: null,
      startedAt: at(2),
      completedAt: at(2),
      updatedAt: at(2),
      type: "reasoning",
      text: "Yes.",
      streaming: false,
    },
  });

  const latest = findLatestProposedPlan(projection, "run-question");
  expect(latest?.planMarkdown).toBe("plan-a-new");
  expect(hasActionableProposedPlan(latest)).toBe(true);
});
