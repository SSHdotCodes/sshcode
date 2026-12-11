import {
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadProjection,
  type RuntimeRequestId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

type Requests = Pick<OrchestrationV2ThreadProjection, "runtimeRequests">;

export const pendingUserQuestion = (
  projection: Requests & Pick<OrchestrationV2ThreadProjection, "turnItems">,
  requestId: RuntimeRequestId,
) => {
  const request = projection.runtimeRequests.find(
    (request) =>
      request.id === requestId && request.kind === "user_input" && request.status === "pending",
  );
  const item = projection.turnItems.find(
    (item) => item.type === "user_input_request" && item.requestId === requestId,
  );
  return request !== undefined && item?.type === "user_input_request"
    ? Effect.succeed(item)
    : Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The pending user-input request was not found.",
        }),
      );
};
