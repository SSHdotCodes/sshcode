import {
  inferUserInputSelectedOptionLabels,
  RuntimeRequestId,
  shownUserInputQuestions,
  TurnItemId,
  type ChatAttachment,
  type NodeId,
  type OrchestrationV2ConditionalUserInputQuestion,
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
  type ProviderUserInputAnswers,
  type RunId,
  type ThreadId,
  type UserInputAttachments,
} from "@t3tools/contracts";

export interface ConditionalQuestionStepAnswer {
  readonly question: OrchestrationV2UserInputQuestion;
  readonly answer: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
}

export interface ConditionalQuestionChain {
  readonly rootRequestId: RuntimeRequestId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly rootNodeId: NodeId;
  readonly questions: ReadonlyArray<OrchestrationV2ConditionalUserInputQuestion>;
  readonly askedIds: ReadonlySet<string>;
  readonly currentRequestId: RuntimeRequestId;
  readonly stepIndex: number;
  readonly selectedOptionLabelsByQuestionId: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly answeredByQuestionId: Readonly<Record<string, ConditionalQuestionStepAnswer>>;
}

export type ConditionalQuestionStepOutcome =
  | {
      readonly kind: "next_step";
      readonly requestId: RuntimeRequestId;
      readonly turnItemId: TurnItemId;
      readonly questions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
      readonly chain: ConditionalQuestionChain;
    }
  | {
      readonly kind: "complete";
      readonly replies: ReadonlyArray<string>;
      readonly attachments: ReadonlyArray<ChatAttachment>;
    };

/** Strips server-only `when` metadata so clients only ever see ordinary question cards. */
export function stripQuestionWhen(
  question: OrchestrationV2ConditionalUserInputQuestion,
): OrchestrationV2UserInputQuestion {
  if (question.when === undefined) return question;
  const { when: _when, ...plain } = question;
  return plain;
}

/** Creates the Step 1 chain record for a conditional `ask_user` call. */
export function initialConditionalQuestionChain(input: {
  readonly rootRequestId: RuntimeRequestId;
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly rootNodeId: NodeId;
  readonly questions: ReadonlyArray<OrchestrationV2ConditionalUserInputQuestion>;
  readonly initialQuestions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
}): ConditionalQuestionChain {
  return {
    rootRequestId: input.rootRequestId,
    threadId: input.threadId,
    runId: input.runId,
    rootNodeId: input.rootNodeId,
    questions: input.questions,
    askedIds: new Set(input.initialQuestions.map((question) => question.id)),
    currentRequestId: input.rootRequestId,
    stepIndex: 1,
    selectedOptionLabelsByQuestionId: {},
    answeredByQuestionId: {},
  };
}

/**
 * Evaluates a completed step of a conditional `ask_user` chain and returns either
 * the next follow-up card (keeping original question ids) or the combined final reply
 * across all answered steps in original question order.
 */
export function advanceConditionalQuestionChain(input: {
  readonly chain: ConditionalQuestionChain;
  readonly stepQuestions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
  readonly answers: ProviderUserInputAnswers | undefined;
  readonly attachmentsByQuestionId: UserInputAttachments | undefined;
  readonly selectedOptionLabelsByQuestionId:
    | Readonly<Record<string, ReadonlyArray<string>>>
    | undefined;
  readonly formatAnswer: (value: unknown) => string;
}): ConditionalQuestionStepOutcome {
  const nextSelections: Record<string, ReadonlyArray<string>> = {
    ...input.chain.selectedOptionLabelsByQuestionId,
  };
  const nextAnswered: Record<string, ConditionalQuestionStepAnswer> = {
    ...input.chain.answeredByQuestionId,
  };

  for (const question of input.stepQuestions) {
    nextSelections[question.id] =
      input.selectedOptionLabelsByQuestionId !== undefined
        ? (input.selectedOptionLabelsByQuestionId[question.id] ?? [])
        : inferUserInputSelectedOptionLabels(question, input.answers?.[question.id]);

    const answer = input.formatAnswer(input.answers?.[question.id]);
    const files = input.attachmentsByQuestionId?.[question.id] ?? [];
    if (answer.length > 0 || files.length > 0) {
      nextAnswered[question.id] = { question, answer, attachments: files };
    }
  }

  const triggered = shownUserInputQuestions(input.chain.questions, nextSelections).filter(
    (question) => !input.chain.askedIds.has(question.id),
  );

  if (triggered.length > 0) {
    const nextStepIndex = input.chain.stepIndex + 1;
    const nextRequestId = RuntimeRequestId.make(
      `${input.chain.rootRequestId}:step:${nextStepIndex}`,
    );
    const nextTurnItemId = TurnItemId.make(`turn-item:ask-user-step:${nextRequestId}`);
    const questions = triggered.map(stripQuestionWhen);
    const askedIds = new Set(input.chain.askedIds);
    for (const question of questions) askedIds.add(question.id);
    return {
      kind: "next_step",
      requestId: nextRequestId,
      turnItemId: nextTurnItemId,
      questions,
      chain: {
        ...input.chain,
        askedIds,
        currentRequestId: nextRequestId,
        stepIndex: nextStepIndex,
        selectedOptionLabelsByQuestionId: nextSelections,
        answeredByQuestionId: nextAnswered,
      },
    };
  }

  const replies: string[] = [];
  const attachments: ChatAttachment[] = [];
  for (const question of input.chain.questions) {
    const recorded = nextAnswered[question.id];
    if (recorded === undefined) continue;
    replies.push(
      recorded.answer
        ? `${recorded.question.question}\n${recorded.answer}`
        : recorded.question.question,
    );
    attachments.push(...recorded.attachments);
  }

  return { kind: "complete", replies, attachments };
}

const STEP_REQUEST_ID_PATTERN = /^(.+):step:(\d+)$/;
const QUESTION_KEY_ORDINAL_PATTERN = /^q(\d+)$/;

function questionKeyOrdinal(id: string): number {
  const match = QUESTION_KEY_ORDINAL_PATTERN.exec(id);
  return match === null ? Number.POSITIVE_INFINITY : Number.parseInt(match[1]!, 10);
}

/**
 * For a follow-up step card (`<root>:step:<N>` with N >= 2), returns the earlier step
 * request ids (`<root>`, `<root>:step:2`, ..., `<root>:step:<N-1>`) in step order.
 */
export function earlierConditionalStepRequestIds(
  requestId: RuntimeRequestId,
): ReadonlyArray<RuntimeRequestId> {
  const match = STEP_REQUEST_ID_PATTERN.exec(requestId);
  if (match === null) return [];
  const root = match[1]!;
  const stepNumber = Number.parseInt(match[2]!, 10);
  if (!Number.isSafeInteger(stepNumber) || stepNumber < 2 || stepNumber > 16) return [];
  const ids: RuntimeRequestId[] = [RuntimeRequestId.make(root)];
  for (let step = 2; step < stepNumber; step++) {
    ids.push(RuntimeRequestId.make(`${root}:step:${step}`));
  }
  return ids;
}

/**
 * Recovers earlier step cards' saved answers after a server restart (when the in-memory
 * chain store is empty) and combines them with the current step's answers in original
 * question order.
 */
export function combineRecoveredConditionalStepAnswers(input: {
  readonly earlierItems: ReadonlyArray<
    Extract<OrchestrationV2TurnItem, { readonly type: "user_input_request" }>
  >;
  readonly currentQuestions: ReadonlyArray<OrchestrationV2UserInputQuestion>;
  readonly currentAnswers: ProviderUserInputAnswers | undefined;
  readonly currentAttachmentsByQuestionId: UserInputAttachments | undefined;
  readonly formatAnswer: (value: unknown) => string;
}): {
  readonly replies: ReadonlyArray<string>;
  readonly attachments: ReadonlyArray<ChatAttachment>;
} {
  const entries: Array<{
    readonly id: string;
    readonly order: number;
    readonly reply: string;
    readonly attachments: ReadonlyArray<ChatAttachment>;
  }> = [];
  let order = 0;

  for (const item of input.earlierItems) {
    const saved = item.questionAnswer;
    if (saved === undefined) continue;
    for (const question of item.questions) {
      const answer = input.formatAnswer(saved.answers[question.id]);
      const files = saved.attachmentsByQuestionId[question.id] ?? [];
      if (answer.length === 0 && files.length === 0) continue;
      entries.push({
        id: question.id,
        order: order++,
        reply: answer ? `${question.question}\n${answer}` : question.question,
        attachments: files,
      });
    }
  }

  for (const question of input.currentQuestions) {
    const answer = input.formatAnswer(input.currentAnswers?.[question.id]);
    const files = input.currentAttachmentsByQuestionId?.[question.id] ?? [];
    if (answer.length === 0 && files.length === 0) continue;
    entries.push({
      id: question.id,
      order: order++,
      reply: answer ? `${question.question}\n${answer}` : question.question,
      attachments: files,
    });
  }

  entries.sort((left, right) => {
    const leftOrdinal = questionKeyOrdinal(left.id);
    const rightOrdinal = questionKeyOrdinal(right.id);
    return leftOrdinal !== rightOrdinal ? leftOrdinal - rightOrdinal : left.order - right.order;
  });

  return {
    replies: entries.map((entry) => entry.reply),
    attachments: entries.flatMap((entry) => entry.attachments),
  };
}

/** Maximum number of active conditional chains held in memory before evicting the oldest. */
export const MAX_CONDITIONAL_QUESTION_CHAINS = 256;

/**
 * In-memory registry of active conditional `ask_user` chains keyed by the current
 * pending step's request id. Cleared on server restart so a half-finished chain never
 * spawns a follow-up card after process loss, and bounded to drop the oldest entry first.
 */
export class ConditionalQuestionStore {
  private readonly chains = new Map<RuntimeRequestId, ConditionalQuestionChain>();
  private readonly maxEntries: number;

  constructor(maxEntries: number = MAX_CONDITIONAL_QUESTION_CHAINS) {
    this.maxEntries = maxEntries;
  }

  get size(): number {
    return this.chains.size;
  }

  get(requestId: RuntimeRequestId): ConditionalQuestionChain | undefined {
    return this.chains.get(requestId);
  }

  set(chain: ConditionalQuestionChain): void {
    this.chains.delete(chain.currentRequestId);
    this.chains.set(chain.currentRequestId, chain);
    while (this.chains.size > this.maxEntries) {
      const oldest = this.chains.keys().next().value;
      if (oldest === undefined) break;
      this.chains.delete(oldest);
    }
  }

  advance(previousRequestId: RuntimeRequestId, nextChain: ConditionalQuestionChain): void {
    this.chains.delete(previousRequestId);
    this.set(nextChain);
  }

  delete(requestId: RuntimeRequestId): void {
    this.chains.delete(requestId);
  }

  deleteForThread(threadId: ThreadId): void {
    for (const [requestId, chain] of this.chains) {
      if (chain.threadId === threadId) this.chains.delete(requestId);
    }
  }
}
