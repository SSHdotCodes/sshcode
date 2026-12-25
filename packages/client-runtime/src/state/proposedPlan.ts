import type {
  OrchestrationV2PlanArtifact,
  OrchestrationV2ThreadProjection,
  PlanId,
  ProviderInteractionMode,
  RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export interface LatestProposedPlanState {
  readonly id: PlanId;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly runId: RunId | null;
  readonly planMarkdown: string;
  readonly status: OrchestrationV2PlanArtifact["status"];
}

function loadedPlanItemTime(
  projection: OrchestrationV2ThreadProjection,
  planId: PlanId,
): string | null {
  const item = projection.turnItems.findLast(
    (candidate) =>
      (candidate.type === "proposed_plan" || candidate.type === "todo_list") &&
      candidate.planId === planId,
  );
  return item === undefined ? null : DateTime.formatIso(item.updatedAt);
}

export function planItemTime(projection: OrchestrationV2ThreadProjection, planId: PlanId): string {
  return loadedPlanItemTime(projection, planId) ?? DateTime.formatIso(projection.updatedAt);
}

function toLatestProposedPlanState(
  projection: OrchestrationV2ThreadProjection,
  plan: Extract<OrchestrationV2PlanArtifact, { readonly kind: "proposed_plan" }>,
): LatestProposedPlanState {
  const updatedAt = planItemTime(projection, plan.id);
  return {
    id: plan.id,
    createdAt: updatedAt,
    updatedAt,
    runId: plan.runId,
    planMarkdown: plan.markdown,
    status: plan.status,
  };
}

export function findLatestProposedPlan(
  projection: OrchestrationV2ThreadProjection | null,
  latestRunId: RunId | string | null | undefined,
): LatestProposedPlanState | null {
  if (projection === null) return null;
  const plans = projection.plans.filter((plan) => plan.kind === "proposed_plan");
  const candidates = latestRunId ? plans.filter((plan) => plan.runId === latestRunId) : plans;
  // A plan whose row is not loaded is from the history above, so older than every loaded one.
  const orderTime = (planId: PlanId) => loadedPlanItemTime(projection, planId) ?? "";
  const plan = [...(candidates.length > 0 ? candidates : plans)]
    .sort(
      (left, right) =>
        orderTime(left.id).localeCompare(orderTime(right.id)) || left.id.localeCompare(right.id),
    )
    .at(-1);
  return plan === undefined ? null : toLatestProposedPlanState(projection, plan);
}

export function hasActionableProposedPlan(plan: LatestProposedPlanState | null): boolean {
  return plan?.status === "active";
}

/** Whether the message box offers to carry out the plan the last turn ended with. */
export function shouldShowPlanFollowUpPrompt(input: {
  pendingUserInputCount: number;
  interactionMode: ProviderInteractionMode;
  latestTurnSettled: boolean;
  hasActionableProposedPlan: boolean;
  hasComposerAttachments: boolean;
}): boolean {
  return (
    input.pendingUserInputCount === 0 &&
    input.interactionMode === "plan" &&
    input.latestTurnSettled &&
    input.hasActionableProposedPlan &&
    !input.hasComposerAttachments
  );
}
