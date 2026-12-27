import { splitPromptIntoComposerSegments } from "./composer-editor-mentions";
import type { ThreadContextRecord, UserInputQuestion } from "@t3tools/contracts";
import { stripInlineContextReferences } from "./lib/composerContextReferences";
import { replaceComposerContextReferences } from "@t3tools/shared/composerContextReferences";
import { formatThreadLink } from "@t3tools/shared/threadLinks";

export {
  carryDisplacedCustomAnswerIntoPrompt,
  carryUnsentAnswersIntoPrompt,
} from "@t3tools/client-runtime/state/thread-requests";

/** Question responses carry text, so send thread chips as links with the actual thread IDs. */
export function projectPendingUserInputAnswer(
  answer: unknown,
  threadContexts: ReadonlyArray<ThreadContextRecord>,
  options: UserInputQuestion["options"] = [],
) {
  if (threadContexts.length === 0) return answer;
  // resolvePendingUserInputAnswer puts any typed addition after the option IDs.
  const text: unknown = Array.isArray(answer) ? answer.at(-1) : answer;
  if (typeof text !== "string" || options.some((option) => (option.value ?? option.label) === text))
    return answer;
  const recordsById = new Map(threadContexts.map((record) => [record.contextId, record]));
  const projected = replaceComposerContextReferences(text, (reference) => {
    const record = reference.kind === "thread" ? recordsById.get(reference.contextId) : undefined;
    return record ? formatThreadLink(record.threadId, reference.label) : reference.source;
  });
  if (projected === text) return answer;
  return Array.isArray(answer) ? [...answer.slice(0, -1), projected] : projected;
}

export interface PendingUserInputDraftAnswer {
  selectedOptionValues?: string[];
  customAnswer?: string;
  /** Typed text an option took the place of. It goes to the chat's draft once the question ends. */
  displacedAnswers?: ReadonlyArray<string>;
  /** A pre-existing composer must retain its editor instance, selection and formatting. */
  keepComposerEditor?: boolean;
  attachmentCount?: number;
  attachmentsBlocked?: boolean;
}

export interface PendingUserInputProgress {
  questionIndex: number;
  activeQuestion: UserInputQuestion | null;
  activeDraft: PendingUserInputDraftAnswer | undefined;
  selectedOptionValues: string[];
  customAnswer: string;
  resolvedAnswer: string | string[] | null;
  usingCustomAnswer: boolean;
  answeredQuestionCount: number;
  isLastQuestion: boolean;
  isComplete: boolean;
  canAdvance: boolean;
}

function normalizeDraftAnswer(value: string | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeSelectedOptionValues(value: string[] | undefined): string[] {
  if (!Array.isArray(value)) {
    return [];
  }

  // Provider option IDs must stay unchanged, including whitespace.
  return Array.from(new Set(value.filter((entry) => typeof entry === "string")));
}

export function resolvePendingUserInputAnswer(
  question: UserInputQuestion & { readonly required?: boolean | undefined },
  draft: PendingUserInputDraftAnswer | undefined,
): string | string[] | null {
  if (draft?.attachmentsBlocked) return null;
  const customAnswer =
    question.allowCustomAnswer === false
      ? null
      : question.initialAnswer !== undefined
        ? (draft?.customAnswer ?? null)
        : normalizeDraftAnswer(draft?.customAnswer);
  const selectedOptionValues = normalizeSelectedOptionValues(draft?.selectedOptionValues).filter(
    (value) => question.options.some((option) => (option.value ?? option.label) === value),
  );
  if (customAnswer !== null && customAnswer.length > 0) {
    // A multiple-choice answer can be both: the chosen options, then the user's own words.
    return question.multiSelect && selectedOptionValues.length > 0
      ? [...selectedOptionValues, customAnswer]
      : customAnswer;
  }
  if (question.required === false && question.options.length === 0) {
    return "";
  }

  if (question.multiSelect) {
    return selectedOptionValues.length > 0
      ? selectedOptionValues
      : (customAnswer ??
          (question.allowCustomAnswer !== false && (draft?.attachmentCount ?? 0) > 0 ? "" : null));
  }

  return (
    selectedOptionValues[0] ??
    customAnswer ??
    (question.allowCustomAnswer !== false && (draft?.attachmentCount ?? 0) > 0 ? "" : null)
  );
}

export function setPendingUserInputCustomAnswer(
  draft: PendingUserInputDraftAnswer | undefined,
  customAnswer: string,
  question?: Pick<UserInputQuestion, "initialAnswer" | "multiSelect">,
): PendingUserInputDraftAnswer {
  // Typing replaces the choice of a single-choice question and adds to a multiple-choice one.
  const selectedOptionValues =
    question?.initialAnswer !== undefined ||
    (customAnswer.trim().length > 0 && question?.multiSelect !== true)
      ? undefined
      : normalizeSelectedOptionValues(draft?.selectedOptionValues);

  return {
    ...(draft?.keepComposerEditor ? { keepComposerEditor: true } : {}),
    ...(draft?.displacedAnswers ? { displacedAnswers: draft.displacedAnswers } : {}),
    customAnswer,
    ...(selectedOptionValues && selectedOptionValues.length > 0 ? { selectedOptionValues } : {}),
  };
}

/** The chat's chips point at records the question does not own. Only its words can be adopted. */
export function questionDraftText(prompt: string): string {
  const words = stripInlineContextReferences(prompt);
  return words !== prompt && !words.trim() ? "" : words;
}

/** Adopt only on arrival; navigating to another question must not copy the previous answer. */
export function initializePendingUserInputDraft(
  questions: ReadonlyArray<UserInputQuestion>,
  drafts: Record<string, PendingUserInputDraftAnswer> | undefined,
  questionIndex: number,
  prompt: string,
): Record<string, PendingUserInputDraftAnswer> {
  if (drafts !== undefined) return drafts;
  const question = questions[Math.max(0, Math.min(questionIndex, questions.length - 1))];
  const text = questionDraftText(prompt);
  return question && question.allowCustomAnswer !== false && text.length > 0
    ? {
        [question.id]: {
          ...setPendingUserInputCustomAnswer(undefined, text, question),
          ...(question.initialAnswer !== undefined ? { keepComposerEditor: true } : {}),
        },
      }
    : {};
}

/** Read the editor at the event boundary, including a keystroke not rendered into the answer yet. */
export function pendingUserInputAnswersForSend(
  questions: ReadonlyArray<UserInputQuestion>,
  drafts: Record<string, PendingUserInputDraftAnswer>,
  questionIndex: number,
  prompt: string,
) {
  const question = questions[questionIndex];
  return buildPendingUserInputAnswers(
    questions,
    question && question.allowCustomAnswer !== false
      ? {
          ...drafts,
          [question.id]: {
            ...drafts[question.id],
            ...setPendingUserInputCustomAnswer(drafts[question.id], prompt, question),
          },
        }
      : drafts,
  );
}

/**
 * Whether the chat's draft shows an answer that was just sent. A code comment or page element
 * added to the chat meanwhile has its chip in the draft but not in the answer.
 */
export function promptHoldsSentAnswer(
  prompt: string,
  answers: Readonly<Record<string, unknown>>,
): boolean {
  const words = (text: unknown) =>
    typeof text === "string" ? stripInlineContextReferences(text).trim() : null;
  return Object.values(answers)
    .flat()
    .some((answer) => words(answer) === words(prompt));
}

/** Whether `prompt` has these words as paragraphs of its own. Chips count only without words. */
export function holdsText(prompt: string, text: string): boolean {
  if (!stripInlineContextReferences(text).trim()) return prompt.includes(text.trim());
  const paragraphs = (value: string) => `\n\n${stripInlineContextReferences(value).trim()}\n\n`;
  return paragraphs(prompt).includes(paragraphs(text));
}

/** Answers carry text; retain chips and their normal-draft payloads for a later message. */
export function promptAfterPendingUserInputSubmit(
  prompt: string,
  submitted: string,
  draftThreads: ReadonlyArray<ThreadContextRecord> = [],
): string {
  // Compared by words: a code comment added while the answer was on its way is one more chip.
  if (
    stripInlineContextReferences(prompt).trim() !== stripInlineContextReferences(submitted).trim()
  )
    return prompt;
  const chips = splitPromptIntoComposerSegments(prompt)
    .filter((segment) => segment.type !== "text" && segment.type !== "github-link")
    // A chat mentioned in the answer belongs to the question's own draft. Only
    // keep a mention here if the chat draft itself holds the matching record.
    .filter(
      (segment) =>
        segment.type !== "context-reference" ||
        segment.kind !== "thread" ||
        draftThreads.some((record) => record.contextId === segment.contextId),
    )
    .map((segment) => segment.source);
  return chips.length > 0 ? `${chips.join(" ")} ` : "";
}

export function togglePendingUserInputOptionSelection(
  question: UserInputQuestion,
  draft: PendingUserInputDraftAnswer | undefined,
  optionValue: string,
): PendingUserInputDraftAnswer {
  if (question.multiSelect) {
    const selectedOptionValues = normalizeSelectedOptionValues(draft?.selectedOptionValues);
    const nextSelectedOptionValues = selectedOptionValues.includes(optionValue)
      ? selectedOptionValues.filter((value) => value !== optionValue)
      : [...selectedOptionValues, optionValue];

    return {
      ...(draft?.keepComposerEditor ? { keepComposerEditor: true } : {}),
      ...(draft?.displacedAnswers ? { displacedAnswers: draft.displacedAnswers } : {}),
      customAnswer: draft?.customAnswer ?? "",
      ...(nextSelectedOptionValues.length > 0
        ? { selectedOptionValues: nextSelectedOptionValues }
        : {}),
    };
  }

  const typed = draft?.customAnswer ?? "";
  // The same text comes back with undo, so it can be displaced twice.
  const displacedAnswers = [
    ...(draft?.displacedAnswers ?? []).filter((earlier) => !holdsText(typed, earlier)),
    ...(typed.trim() ? [typed] : []),
  ];
  return {
    customAnswer: "",
    selectedOptionValues: [optionValue],
    ...(displacedAnswers.length > 0 ? { displacedAnswers } : {}),
  };
}

export function buildPendingUserInputAnswers(
  questions: ReadonlyArray<UserInputQuestion>,
  draftAnswers: Record<string, PendingUserInputDraftAnswer>,
): Record<string, string | string[]> | null {
  const entries: Array<[string, string | string[]]> = [];

  for (const question of questions) {
    const answer = resolvePendingUserInputAnswer(question, draftAnswers[question.id]);
    if (answer === null) {
      return null;
    }
    entries.push([question.id, answer]);
  }

  return Object.fromEntries(entries);
}

export function countAnsweredPendingUserInputQuestions(
  questions: ReadonlyArray<UserInputQuestion>,
  draftAnswers: Record<string, PendingUserInputDraftAnswer>,
): number {
  return questions.reduce((count, question) => {
    return resolvePendingUserInputAnswer(question, draftAnswers[question.id]) !== null
      ? count + 1
      : count;
  }, 0);
}

export function findFirstUnansweredPendingUserInputQuestionIndex(
  questions: ReadonlyArray<UserInputQuestion>,
  draftAnswers: Record<string, PendingUserInputDraftAnswer>,
): number {
  const unansweredIndex = questions.findIndex(
    (question) => resolvePendingUserInputAnswer(question, draftAnswers[question.id]) === null,
  );

  return unansweredIndex === -1 ? Math.max(questions.length - 1, 0) : unansweredIndex;
}

export function derivePendingUserInputProgress(
  questions: ReadonlyArray<UserInputQuestion>,
  draftAnswers: Record<string, PendingUserInputDraftAnswer>,
  questionIndex: number,
): PendingUserInputProgress {
  const normalizedQuestionIndex =
    questions.length === 0 ? 0 : Math.max(0, Math.min(questionIndex, questions.length - 1));
  const activeQuestion = questions[normalizedQuestionIndex] ?? null;
  const activeDraft = activeQuestion ? draftAnswers[activeQuestion.id] : undefined;
  const resolvedAnswer = activeQuestion
    ? resolvePendingUserInputAnswer(activeQuestion, activeDraft)
    : null;
  const customAnswer =
    activeQuestion?.allowCustomAnswer === false ? "" : (activeDraft?.customAnswer ?? "");
  const answeredQuestionCount = countAnsweredPendingUserInputQuestions(questions, draftAnswers);
  const isLastQuestion =
    questions.length === 0 ? true : normalizedQuestionIndex >= questions.length - 1;

  return {
    questionIndex: normalizedQuestionIndex,
    activeQuestion,
    activeDraft,
    selectedOptionValues: normalizeSelectedOptionValues(activeDraft?.selectedOptionValues),
    customAnswer,
    resolvedAnswer,
    usingCustomAnswer:
      (activeQuestion?.initialAnswer !== undefined ? customAnswer : customAnswer.trim()).length > 0,
    answeredQuestionCount,
    isLastQuestion,
    isComplete: buildPendingUserInputAnswers(questions, draftAnswers) !== null,
    canAdvance: resolvedAnswer !== null,
  };
}
