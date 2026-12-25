import type {
  EnvironmentId,
  OrchestrationV2ThreadProjection,
  ScopedThreadRef,
  ThreadId,
  UserInputQuestion,
} from "@t3tools/contracts";

import { appendUnsentAnswers } from "@t3tools/client-runtime/state/thread-requests";

import { type ComposerThreadTarget, useComposerDraftStore } from "./composerDraftStore";
import { holdsText, type PendingUserInputDraftAnswer } from "./pendingUserInput";
import { usePendingUserInputDraftStore } from "./pendingUserInputDraftStore";
import { questionAttachmentDraftId } from "./questionAttachments";

export const questionDraftKey = (
  environmentId: EnvironmentId,
  threadId: ThreadId,
  requestId: string | undefined,
): string => JSON.stringify([environmentId, threadId, requestId]);

/** Whether the answer the card closed with already holds this text. */
const wasSent = (answer: unknown, text: string | undefined): boolean => {
  const typed = text?.trim();
  return (
    !!typed &&
    (Array.isArray(answer) ? answer : [answer]).some(
      (part) => typeof part === "string" && part.includes(typed),
    )
  );
};

interface OpenQuestion {
  readonly requestKey: string;
  readonly questionId: string;
}

/**
 * Moves text typed for a question that ended, and never sent with `answers`, after what the
 * chat's own draft already holds. Returns the questions whose text the draft now has. While the next question is
 * open the draft only follows its answer, so the text waits with that question instead.
 */
export function putBackUnsentAnswers(input: {
  readonly target: ComposerThreadTarget;
  readonly questions: ReadonlyArray<Pick<UserInputQuestion, "id" | "initialAnswer">>;
  readonly drafts: Readonly<Record<string, PendingUserInputDraftAnswer>>;
  readonly answers: Readonly<Record<string, unknown>> | undefined;
  /** The question the composer shows now. */
  readonly openQuestion?: OpenQuestion | null;
}): string[] {
  const { target, drafts, answers } = input;
  const composerDrafts = useComposerDraftStore.getState();
  const currentPrompt = composerDrafts.getComposerDraft(target)?.prompt ?? "";
  const typedIds: string[] = [];
  const unsent: string[] = [];
  for (const { id, initialAnswer } of input.questions) {
    const draft = drafts[id];
    // The draft follows the visible answer, so its text is usually there already.
    for (const text of [draft?.customAnswer, ...(draft?.displacedAnswers ?? [])]) {
      if (!text?.trim() || text === initialAnswer || wasSent(answers?.[id], text)) continue;
      typedIds.push(id);
      if (!holdsText(currentPrompt, text)) unsent.push(text);
    }
  }
  if (unsent.length === 0) return typedIds;
  const open = input.openQuestion;
  const openDrafts =
    open && usePendingUserInputDraftStore.getState().answersByRequestKey[open.requestKey];
  if (open && openDrafts) {
    const draft = openDrafts[open.questionId];
    const displacedAnswers = [...(draft?.displacedAnswers ?? []), ...unsent];
    usePendingUserInputDraftStore.getState().setAnswersByRequestKey((existing) => ({
      ...existing,
      [open.requestKey]: { ...openDrafts, [open.questionId]: { ...draft, displacedAnswers } },
    }));
    return [];
  }
  composerDrafts.setPrompt(target, appendUnsentAnswers(currentPrompt, unsent));
  return typedIds;
}

/**
 * A question can close with an answer half written here: Stop cancels it, its program gives up on
 * it, another device answers it, or its wait runs out. What was typed or attached for it was
 * never sent, so it moves into the chat's own draft (not a queued-message edit the composer may
 * be showing). A question closed while another chat was open is handled when its chat is opened
 * again.
 */
export function carryClosedQuestionDrafts(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly target: ScopedThreadRef;
  readonly projection: Pick<OrchestrationV2ThreadProjection, "runtimeRequests" | "turnItems">;
  /** Requests this window is answering or dismissing right now; it clears those itself. */
  readonly inFlight: ReadonlySet<string>;
  readonly openQuestion: OpenQuestion | null;
}): void {
  const { environmentId, threadId, target, projection } = input;
  const answerDrafts = usePendingUserInputDraftStore.getState();
  // This runs on every projection update; nothing typed means nothing to carry.
  let hasAnswerDrafts = false;
  for (const _key in answerDrafts.answersByRequestKey) {
    hasAnswerDrafts = true;
    break;
  }
  if (!hasAnswerDrafts) return;
  for (const request of projection.runtimeRequests) {
    if (request.kind !== "user_input" || request.status === "pending") continue;
    const requestKey = questionDraftKey(environmentId, threadId, request.id);
    const drafts = answerDrafts.answersByRequestKey[requestKey];
    if (drafts === undefined || input.inFlight.has(requestKey)) continue;
    const item = projection.turnItems.findLast(
      (candidate) => candidate.type === "user_input_request" && candidate.requestId === request.id,
    );
    const question = item?.type === "user_input_request" ? item : undefined;
    // A long chat loads its latest part only, which can leave the question itself out.
    const questions = question?.questions ?? Object.keys(drafts).map((id) => ({ id }));
    const answers = request.answers ?? question?.questionAnswer?.answers;
    const composerDrafts = useComposerDraftStore.getState();
    const carriedQuestionIds = putBackUnsentAnswers({
      target,
      questions,
      drafts,
      answers,
      openQuestion: input.openQuestion,
    });
    for (const { id } of questions) {
      const questionDraftId = questionAttachmentDraftId(environmentId, threadId, request.id, id);
      const questionDraft = composerDrafts.getComposerDraft(questionDraftId);
      if (questionDraft === null) continue;
      if (carriedQuestionIds.includes(id))
        composerDrafts.addThreadContexts(target, questionDraft.threadContexts, {
          appendReference: false,
        });
      if (question?.questionAnswer?.attachmentsByQuestionId?.[id]?.length) continue;
      // Emptied without releasing the files: their uploads now belong to the chat's draft.
      composerDrafts.addImages(target, questionDraft.images);
      composerDrafts.addFiles(target, questionDraft.files);
      composerDrafts.clearComposerContent(questionDraftId);
    }
    answerDrafts.clearRequest(requestKey);
  }
}
