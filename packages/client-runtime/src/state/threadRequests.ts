import type {
  OrchestrationV2ThreadProjection,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2UserInputQuestion,
  ProviderApprovalOption,
  ProviderRequestKind,
  RuntimeRequestId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import {
  isSingleRowReplacement,
  replaceVisibleTurnItem,
  visibleTurnItemsRevision,
} from "./orchestrationV2Projection.ts";

export interface ThreadPendingApproval {
  readonly requestId: RuntimeRequestId;
  readonly requestKind: ProviderRequestKind;
  readonly createdAt: string;
  readonly detail?: string;
  /** App requesting access for mcp-elicitation approvals (#8058). */
  readonly appName?: string;
  /** Approval choices advertised by the provider (#8058); defaults apply when absent. */
  readonly options?: ReadonlyArray<ProviderApprovalOption>;
  readonly responseCapability: "live" | "not_resumable";
}

export interface ThreadUserInputQuestion extends Omit<
  OrchestrationV2UserInputQuestion,
  "multiSelect"
> {
  readonly multiSelect: boolean;
}

export interface ThreadPendingUserInput {
  readonly requestId: RuntimeRequestId;
  readonly createdAt: string;
  readonly questions: ReadonlyArray<ThreadUserInputQuestion>;
  readonly responseCapability: OrchestrationV2RuntimeRequest["responseCapability"]["type"];
  readonly responseMode?: "message";
  readonly dismissible: boolean;
}

export interface PendingThreadRequests {
  readonly approvals: ReadonlyArray<ThreadPendingApproval>;
  readonly userInputs: ReadonlyArray<ThreadPendingUserInput>;
}

/** Seed each question once. Existing edits, cleared answers, and option selections win. */
export function seedUserInputDraftAnswers<Draft extends { readonly customAnswer?: string }>(
  questions: ReadonlyArray<
    Pick<OrchestrationV2UserInputQuestion, "id" | "allowCustomAnswer" | "initialAnswer">
  >,
  drafts: Record<string, Draft>,
): Record<string, Draft | { customAnswer: string }> {
  // Entries, not assignment, so an id such as `__proto__` becomes an own draft.
  const seeds = questions.flatMap((question) =>
    question.initialAnswer === undefined ||
    question.allowCustomAnswer === false ||
    Object.hasOwn(drafts, question.id)
      ? []
      : [[question.id, { customAnswer: question.initialAnswer }] as const],
  );
  return seeds.length === 0 ? drafts : { ...drafts, ...Object.fromEntries(seeds) };
}

/** Joins pending request entities to the request items that carry display data. */
/**
 * A pending question renders from its `user_input_request` item. A saved copy
 * of the thread can hold the request without that item (older servers left it
 * out of bounded snapshots), and resuming from the copy never delivers it.
 */
export function hasPendingUserInputWithoutItem(
  projection: Pick<OrchestrationV2ThreadProjection, "runtimeRequests" | "turnItems">,
): boolean {
  const missing = new Set<string>();
  for (const request of projection.runtimeRequests) {
    if (request.status === "pending" && request.kind === "user_input") {
      missing.add(String(request.id));
    }
  }
  if (missing.size === 0) return false;
  for (const item of projection.turnItems) {
    if (item.type === "user_input_request") missing.delete(String(item.requestId));
  }
  return missing.size > 0;
}

export function derivePendingThreadRequests(
  projection: Pick<OrchestrationV2ThreadProjection, "runtimeRequests" | "turnItems">,
): PendingThreadRequests {
  const approvals: ThreadPendingApproval[] = [];
  const userInputs: ThreadPendingUserInput[] = [];

  for (const request of projection.runtimeRequests) {
    if (request.status !== "pending") continue;
    const responseCapability = request.responseCapability.type;
    if (request.kind === "user_input") {
      const item = projection.turnItems.findLast(
        (candidate) =>
          candidate.type === "user_input_request" && candidate.requestId === request.id,
      );
      if (item === undefined || item.type !== "user_input_request") continue;
      userInputs.push({
        requestId: request.id,
        createdAt: DateTime.formatIso(request.createdAt),
        questions: item.questions.map((question) => ({
          ...question,
          multiSelect: question.multiSelect ?? false,
        })),
        responseCapability,
        dismissible: item.responseMode === "message" || responseCapability === "message",
        ...(item.responseMode === "message" || responseCapability === "message"
          ? { responseMode: "message" as const }
          : {}),
      });
      continue;
    }

    if (request.kind === "auth_refresh" || request.kind === "dynamic_tool_call") continue;
    const item = projection.turnItems.findLast(
      (candidate) => candidate.type === "approval_request" && candidate.requestId === request.id,
    );
    approvals.push({
      requestId: request.id,
      requestKind: request.kind,
      createdAt: DateTime.formatIso(request.createdAt),
      ...(item?.type === "approval_request" && item.prompt ? { detail: item.prompt } : {}),
      ...(item?.type === "approval_request" && item.appName ? { appName: item.appName } : {}),
      ...(item?.type === "approval_request" && item.options !== undefined
        ? { options: item.options }
        : {}),
      responseCapability: responseCapability === "live" ? "live" : "not_resumable",
    });
  }

  return { approvals, userInputs };
}

/** Older V2 answers were saved on requests without updating their timeline items. */
export function createQuestionHistoryProjector() {
  type Rows = OrchestrationV2ThreadProjection["visibleTurnItems"];
  type Requests = OrchestrationV2ThreadProjection["runtimeRequests"];
  let previousRows: Rows | undefined;
  let previousRevision: ReturnType<typeof visibleTurnItemsRevision> | undefined;
  let previousRequests: Requests | undefined;
  let previousResult: Rows | undefined;
  let byId = new Map<Requests[number]["id"], Requests[number]>();
  const cache = new WeakMap<Rows[number], { request: Requests[number]; row: Rows[number] }>();
  const projectRow = (row: Rows[number]): Rows[number] => {
    const item = row.item;
    const request =
      item.type === "user_input_request" && !item.questionAnswer
        ? byId.get(item.requestId)
        : undefined;
    if (
      item.type !== "user_input_request" ||
      request?.status !== "resolved" ||
      request.answers === undefined
    )
      return row;
    const cached = cache.get(row);
    const next =
      cached?.request === request
        ? cached.row
        : {
            ...row,
            item: {
              ...item,
              questionAnswer: {
                requestId: request.id,
                answers: request.answers,
                attachmentsByQuestionId: {},
                questionTextById: Object.fromEntries(
                  item.questions.map((question) => [question.id, question.question]),
                ),
              },
            },
          };
    cache.set(row, { request, row: next });
    return next;
  };
  return (
    projection: Pick<OrchestrationV2ThreadProjection, "visibleTurnItems" | "runtimeRequests">,
  ): Rows => {
    const { visibleTurnItems: rows, runtimeRequests: requests } = projection;
    if (rows === previousRows && requests === previousRequests && previousResult)
      return previousResult;
    const update = visibleTurnItemsRevision(rows);
    let result: Rows;
    if (
      previousResult &&
      previousRevision &&
      requests === previousRequests &&
      isSingleRowReplacement(previousRevision, update) &&
      update.index !== null
    ) {
      const row = rows[update.index]!;
      const next = projectRow(row);
      result =
        previousResult === previousRows && next === row
          ? rows
          : replaceVisibleTurnItem(previousResult, update.index, next);
    } else {
      byId = new Map(requests.map((request) => [request.id, request]));
      let projected: Rows[number][] | undefined;
      for (const [index, row] of rows.entries()) {
        const next = projectRow(row);
        if (next !== row) projected ??= rows.slice(0, index);
        projected?.push(next);
      }
      result = projected ?? rows;
    }
    previousRows = rows;
    previousRevision = update;
    previousRequests = requests;
    previousResult = result;
    return result;
  };
}

/**
 * One frame shape for a card's option pictures, from the pictures' own sizes, so tall
 * screenshots get a tall frame instead of shrinking inside a wide one. The middle shape wins
 * and is kept between 3:4 and 2:1 so a sliver or a strip still reads.
 */
export function questionTileAspectRatio(
  images: ReadonlyArray<
    { readonly width?: number | undefined; readonly height?: number | undefined } | undefined
  >,
): number {
  const ratios = images
    .flatMap((image) => (image?.width && image.height ? [image.width / image.height] : []))
    .sort((a, b) => a - b);
  const middle = ratios[Math.floor(ratios.length / 2)];
  return middle === undefined ? 16 / 10 : Math.min(2, Math.max(3 / 4, middle));
}

/** Typed answer text an option selection replaced, which belongs in the thread's draft; "" when none. */
export function displacedCustomAnswer(
  before: { readonly customAnswer?: string } | undefined,
  after: { readonly customAnswer?: string },
): string {
  const text = before?.customAnswer?.trim() ?? "";
  return text.length > 0 && after.customAnswer !== before?.customAnswer ? text : "";
}

/** The composer text with unsent answers after it, each in its own paragraph. */
export function appendUnsentAnswers(draftText: string, answers: ReadonlyArray<string>): string {
  const text = draftText.trimEnd();
  const body = answers.map((answer) => answer.trim()).filter((answer) => answer.length > 0);
  if (body.length === 0) return draftText;
  return text.length > 0 ? `${text}\n\n${body.join("\n\n")}` : body.join("\n\n");
}

/**
 * Selecting an option of a single-choice question replaces the custom answer. Text the user
 * typed into the answer field must not vanish on that tap: it moves back into the chat's draft,
 * after whatever was already waiting there. A multiple-choice question keeps the text as part
 * of the answer, so nothing is displaced there.
 */
export function carryDisplacedCustomAnswerIntoPrompt(
  prompt: string,
  customAnswer: string | undefined,
): string {
  return prompt === customAnswer ? prompt : appendUnsentAnswers(prompt, [customAnswer ?? ""]);
}

/** Well inside the ten minutes the server waits before it answers a question itself. */
const KEEP_QUESTION_OPEN_EVERY_MS = 2 * 60_000;

/**
 * Whether work on a question card (a pick, a typed letter, opening its chat) should tell the
 * server to start its wait over. A card answered soon after it appears never needs it.
 */
export function shouldKeepQuestionOpen(
  request: Pick<ThreadPendingUserInput, "createdAt" | "questions" | "responseCapability">,
  lastKeptOpenAt: number | undefined,
  now: number,
): boolean {
  return (
    request.responseCapability !== "not_resumable" &&
    !request.questions.some((question) => question.waitsForUser === true) &&
    now - Math.max(Date.parse(request.createdAt), lastKeptOpenAt ?? 0) >=
      KEEP_QUESTION_OPEN_EVERY_MS
  );
}

/**
 * Stop cancels an open question and a provider timeout expires it; neither sends
 * the typed answers, so they go back into the thread draft after whatever is
 * already there. A seeded suggestion the user never edited is not their text.
 */
export function carryUnsentAnswersIntoPrompt<Draft extends { readonly customAnswer?: string }>(
  prompt: string,
  questions: ReadonlyArray<Pick<OrchestrationV2UserInputQuestion, "id" | "initialAnswer">>,
  drafts: Readonly<Record<string, Draft>>,
): { prompt: string; carriedQuestionIds: string[] } {
  let nextPrompt = prompt;
  const carriedQuestionIds: string[] = [];
  for (const question of questions) {
    const customAnswer = drafts[question.id]?.customAnswer;
    if (customAnswer === undefined || customAnswer === question.initialAnswer) continue;
    if (customAnswer === prompt && customAnswer.trim().length > 0) {
      carriedQuestionIds.push(question.id);
      continue;
    }
    const carried = carryDisplacedCustomAnswerIntoPrompt(nextPrompt, customAnswer);
    if (carried === nextPrompt) continue;
    nextPrompt = carried;
    carriedQuestionIds.push(question.id);
  }
  return { prompt: nextPrompt, carriedQuestionIds };
}
