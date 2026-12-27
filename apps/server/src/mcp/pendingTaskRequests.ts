import type {
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
  OrchestratorMcpDelegateTaskResult,
} from "@t3tools/contracts";
import { ProviderRequestKind } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const approvalKind = Schema.is(ProviderRequestKind);

/** The cockpit needs only a discriminator, without reading request text or turn items. */
export function pendingTaskNeeds(projection: {
  readonly runtimeRequests: ReadonlyArray<{ readonly kind: string; readonly status: string }>;
}): "approval" | "input" | undefined {
  let input = false;
  for (const request of projection.runtimeRequests) {
    if (request.status !== "pending") continue;
    if (approvalKind(request.kind)) return "approval";
    if (request.kind === "user_input") input = true;
  }
  return input ? "input" : undefined;
}

/** Include question details only for a direct child on the other computer. */
export function pendingTaskRequests(
  projection: Pick<OrchestrationV2ThreadProjection, "runtimeRequests" | "turnItems">,
  options?: {
    includeQuestions?: boolean;
    finishedRuns?: ReadonlyArray<Pick<OrchestrationV2Run, "id">>;
  },
): NonNullable<OrchestratorMcpDelegateTaskResult["pendingRequests"]> {
  return projection.runtimeRequests
    .filter((request) => request.status === "pending")
    .flatMap((request) => {
      const item = projection.turnItems.find(
        (item) =>
          (item.type === "user_input_request" || item.type === "approval_request") &&
          item.requestId === request.id,
      );
      // The parent gets the report just before finalizeAppOwnedSubagent dismisses
      // this task's async cards. A question from a later turn stays answerable.
      if (
        request.kind === "user_input" &&
        request.responseCapability?.type === "message" &&
        item?.type === "user_input_request" &&
        options?.finishedRuns?.some((run) => run.id === item.runId)
      )
        return [];
      const label =
        item?.type === "user_input_request"
          ? (item.questions[0]?.header ?? item.title ?? request.kind)
          : (item?.title ?? request.kind);
      return {
        id: request.id,
        kind: request.kind,
        label: label.slice(0, 80),
        ...(options?.includeQuestions &&
        request.kind === "user_input" &&
        item?.type === "user_input_request"
          ? { questions: item.questions }
          : {}),
      };
    });
}
