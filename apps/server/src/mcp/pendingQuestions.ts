import {
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadProjection,
  type ProviderUserInputAnswers,
  type RuntimeRequestId,
  type OrchestrationV2UserInputQuestion,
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
          message: "No open question matches, so use a requestId from t3_pending_request_list.",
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
  /** The id each other name of a question stands for. */
  names: ReadonlyMap<string, string> = new Map(),
): ProviderUserInputAnswers {
  const remapped = new Map<string, string>();
  const targetCounts = new Map<string, number>();

  for (const key of Object.keys(answers)) {
    if (questionIds.has(key)) continue;
    const meant = unwrapQuotedQuestionId(key, questionIds) ?? names.get(key.trim());
    if (meant === undefined || Object.hasOwn(answers, meant)) continue;
    remapped.set(key, meant);
    targetCounts.set(meant, (targetCounts.get(meant) ?? 0) + 1);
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

type Question = Pick<OrchestrationV2UserInputQuestion, "id" | "header" | "question" | "required">;

/**
 * Answers by question id, as the asking agent reads them. Agents also name a question by its text
 * or heading, which counts when only one question has it. An answer that belongs to no question
 * would be lost without a word, so with one still open the error names the ids.
 */
export function answersToQuestions(
  sent: ProviderUserInputAnswers,
  questions: ReadonlyArray<Question>,
): Effect.Effect<ProviderUserInputAnswers, OrchestratorMcpFailure> {
  const ids = new Set(questions.map(({ id }) => id));
  const named = Map.groupBy(
    questions.flatMap(({ id, header, question }) =>
      [...new Set([header.trim(), question.trim()])].map((name) => ({ id, name })),
    ),
    ({ name }) => name,
  );
  const answers = normalizeAnswerKeys(
    sent,
    ids,
    new Map(
      [...named].flatMap(([name, [one, ...more]]) => (one && !more.length ? [[name, one.id]] : [])),
    ),
  );
  const strays = Object.keys(answers).filter((key) => !ids.has(key));
  const open = questions.filter(
    ({ id, required }) => required !== false && !Object.hasOwn(answers, id),
  );
  return strays.length === 0 || open.length === 0
    ? Effect.succeed(answers)
    : Effect.fail(
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `No question ${strays.map((key) => `"${key}"`).join(", ")}. Answer by id: ${open
            .map(({ id, question }) => `${id} (${question})`)
            .join(", ")}.`,
        }),
      );
}
