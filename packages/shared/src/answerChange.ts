/**
 * Changing the answer to an agent's question after it was sent. The agent has the first answer
 * already, so the new one goes to it as a message that says what it replaces.
 *
 * @module answerChange
 */
import {
  type OrchestrationMessageContext,
  type OrchestrationV2UserInputQuestion,
  type UnknownContextRecord,
  UserInputAttachmentAnswerPayload,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { toKindScopedComposerContextId } from "./composerContextReferences.ts";

export const ANSWER_CHANGE_CONTEXT_KIND = "answer-change";
/** The agent wrote the question; its first line is enough to say which one is meant. */
const QUESTION_TEXT_MAX = 240;

/** What is picked for one question: options by value, and the person's own words. */
export interface QuestionChoice {
  readonly options: ReadonlyArray<string>;
  readonly words: string;
}

type Question = OrchestrationV2UserInputQuestion;
type Answers = Readonly<Record<string, unknown>>;

const optionValue = (option: Question["options"][number]) => option.value ?? option.label;

/** Programs answer with a string, a list, or a list inside `answers`. */
function answerParts(answer: unknown): ReadonlyArray<string> {
  if (typeof answer === "string") return [answer];
  if (Array.isArray(answer)) return answer.flatMap(answerParts);
  return answer !== null && typeof answer === "object" && "answers" in answer
    ? answerParts(answer.answers)
    : [];
}

export function questionChoice(question: Question, answer: unknown): QuestionChoice {
  const options: string[] = [];
  const words: string[] = [];
  for (const part of answerParts(answer)) {
    const option = question.options.find(
      (candidate) => optionValue(candidate) === part || candidate.label === part,
    );
    if (option !== undefined) options.push(optionValue(option));
    else if (part.trim()) words.push(part);
  }
  return { options, words: words.join("\n") };
}

function choiceText(question: Question, choice: QuestionChoice): string {
  const labels = question.options.flatMap((option) =>
    choice.options.includes(optionValue(option)) ? [option.label] : [],
  );
  return [...labels, choice.words.trim()].filter(Boolean).join(", ");
}

function questionName(question: Question): string {
  const line = question.question.trim().split("\n", 1)[0]!.trim();
  return line.length > QUESTION_TEXT_MAX ? `${line.slice(0, QUESTION_TEXT_MAX).trimEnd()}…` : line;
}

/**
 * The message for the changed questions, or null while nothing differs from the last answer or a
 * question that needs an answer has none.
 */
export function answerChangeMessage(input: {
  readonly requestId: string;
  readonly questions: ReadonlyArray<Question>;
  /** The answers the agent has now. */
  readonly answers: Answers;
  readonly choices: Readonly<Record<string, QuestionChoice>>;
}): { readonly text: string; readonly context: OrchestrationMessageContext } | null {
  const answers: Record<string, unknown> = { ...input.answers };
  const blocks: string[] = [];
  for (const question of input.questions) {
    const choice = input.choices[question.id];
    if (choice === undefined) continue;
    const next = choiceText(question, choice);
    const before = choiceText(question, questionChoice(question, input.answers[question.id]));
    if (next === before) continue;
    if (next === "" && question.required !== false) return null;
    const words = choice.words.trim();
    const parts = [
      ...question.options.map(optionValue).filter((value) => choice.options.includes(value)),
      ...(words ? [words] : []),
    ];
    answers[question.id] = question.multiSelect === true ? parts : (parts[0] ?? "");
    blocks.push(
      [
        questionName(question),
        `New answer: ${next || "none"}`,
        ...(before ? [`Before: ${before}`] : []),
      ].join("\n"),
    );
  }
  if (blocks.length === 0) return null;
  const text = ["I changed my answer.", ...blocks].join("\n\n");
  const answer: UserInputAttachmentAnswerPayload = {
    requestId: input.requestId,
    questionTextById: Object.fromEntries(
      input.questions.map((question) => [question.id, question.question]),
    ),
    answers,
    attachmentsByQuestionId: {},
  };
  const record: UnknownContextRecord = {
    version: 1,
    contextId: toKindScopedComposerContextId(ANSWER_CHANGE_CONTEXT_KIND, input.requestId),
    kind: ANSWER_CHANGE_CONTEXT_KIND,
    label: "Changed answer",
    payload: { text, answer },
  };
  return {
    text,
    context: { version: 1, records: [record] },
  };
}

const decodeChange = Schema.decodeUnknownOption(
  Schema.Struct({ text: Schema.String, answer: UserInputAttachmentAnswerPayload }),
);

/**
 * The answers a message changed to, when it is one `answerChangeMessage` wrote. One that was
 * reworded while it waited in the queue is an ordinary message.
 */
export function readAnswerChange(message: {
  readonly text: string;
  readonly context?: OrchestrationMessageContext | null | undefined;
}): UserInputAttachmentAnswerPayload | null {
  const record = message.context?.records.find(({ kind }) => kind === ANSWER_CHANGE_CONTEXT_KIND);
  if (record === undefined || !("payload" in record)) return null;
  const change = Option.getOrNull(decodeChange(record.payload));
  return change?.text.trim() === message.text.trim() ? change.answer : null;
}
