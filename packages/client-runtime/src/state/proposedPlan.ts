import type {
  OrchestrationV2PlanArtifact,
  OrchestrationV2ThreadProjection,
  PlanId,
  ProviderInteractionMode,
  RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { projectedPlanItems } from "./orchestrationV2Projection.ts";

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
  const item = projectedPlanItems(projection.turnItems).findLast(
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
  const plans = projection.plans.filter(
    (plan): plan is Extract<OrchestrationV2PlanArtifact, { readonly kind: "proposed_plan" }> =>
      plan.kind === "proposed_plan" && !(plan.status === "superseded" && !plan.markdown),
  );
  const candidates = latestRunId ? plans.filter((plan) => plan.runId === latestRunId) : plans;
  const available = candidates.length > 0 ? candidates : plans;
  if (available.length > 1) {
    // A replaced draft can close last, and an earlier long run can have higher item ordinals
    // than a newer run. Unloaded rows belong to history above the visible plans.
    const runOrdinals = new Map<RunId, number>();
    for (const run of projection.runs) runOrdinals.set(run.id, run.ordinal);
    const positions = new Map<PlanId, number>();
    for (const item of projectedPlanItems(projection.turnItems)) {
      if (item.type === "proposed_plan") positions.set(item.planId, item.ordinal);
    }
    available.sort(
      (left, right) =>
        (left.runId === null ? -1 : (runOrdinals.get(left.runId) ?? -1)) -
          (right.runId === null ? -1 : (runOrdinals.get(right.runId) ?? -1)) ||
        (positions.get(left.id) ?? -1) - (positions.get(right.id) ?? -1) ||
        left.id.localeCompare(right.id),
    );
  }
  const plan = available.at(-1);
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
