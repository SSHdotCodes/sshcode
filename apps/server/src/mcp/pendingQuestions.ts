import {
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadProjection,
  type ProviderUserInputAnswers,
  type RuntimeRequestId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";

type Requests = Pick<OrchestrationV2ThreadProjection, "runtimeRequests">;

export const pendingUserQuestionIds = ({ runtimeRequests }: Requests) =>
  runtimeRequests
    .filter((request) => request.kind === "user_input" && request.status === "pending")
    .map((request) => request.id);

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

const decodeQuotedQuestionId = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String));

function unwrapQuotedQuestionId(key: string, questionIds: ReadonlySet<string>): string | undefined {
  if (key.length < 2 || !key.startsWith('"') || !key.endsWith('"')) return undefined;
  const parsed = decodeQuotedQuestionId(key);
  const stripped = key.slice(1, -1);
  if (Option.isSome(parsed) && questionIds.has(parsed.value)) {
    return parsed.value !== stripped && questionIds.has(stripped) ? undefined : parsed.value;
  }
  return questionIds.has(stripped) ? stripped : undefined;
}

/** MCP clients can put literal quotes around keys. Prefer exact ids and
 * leave unknown or ambiguous answers for the normal validation path. */
export function normalizeAnswerKeys(
  answers: ProviderUserInputAnswers,
  questionIds: ReadonlySet<string>,
): ProviderUserInputAnswers {
  const remapped = new Map<string, string>();
  const targetCounts = new Map<string, number>();

  for (const key of Object.keys(answers)) {
    if (questionIds.has(key)) continue;
    const unwrapped = unwrapQuotedQuestionId(key, questionIds);
    if (unwrapped === undefined || Object.hasOwn(answers, unwrapped)) continue;
    remapped.set(key, unwrapped);
    targetCounts.set(unwrapped, (targetCounts.get(unwrapped) ?? 0) + 1);
  }

  if (remapped.size === 0) return answers;

  let changed = false;
  const normalized = Object.fromEntries(
    Object.entries(answers).map(([key, value]) => {
      const target = remapped.get(key);
      if (target !== undefined && targetCounts.get(target) === 1) {
        changed = true;
        return [target, value] as const;
      }
      return [key, value] as const;
    }),
  );
  return changed ? normalized : answers;
}
