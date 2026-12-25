import {
  EventId,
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
