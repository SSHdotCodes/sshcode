import type {
  EnvironmentId,
  OrchestrationV2ThreadProjection,
  ScopedThreadRef,
  ThreadId,
  UserInputQuestion,
} from "@t3tools/contracts";

import { appendUnsentAnswers } from "@t3tools/client-runtime/state/thread-requests";

import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "./composerDraftStore";
import { holdsText, type PendingUserInputDraftAnswer } from "./pendingUserInput";
import { usePendingUserInputDraftStore } from "./pendingUserInputDraftStore";
import { clearQuestionAttachmentDraft, questionAttachmentDraftId } from "./questionAttachments";

export const questionDraftKey = (
  environmentId: EnvironmentId,
  threadId: ThreadId,
  requestId: string | undefined,
): string => JSON.stringify([environmentId, threadId, requestId]);

const requestIdOfKey = (key: string): string => (JSON.parse(key) as [string, string, string])[2];

/** Compare whole answers. A provider can append the uploaded file paths to a text answer. */
const wasSent = (answer: unknown, text: string | undefined): boolean => {
  const typed = text?.trim();
  return (
    !!typed &&
    (Array.isArray(answer) ? answer : [answer]).some(
      (part) =>
        typeof part === "string" &&
        (part.trim() === typed || part.startsWith(`${typed}\n\nAttached `)),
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
  let promptHasLocalAnswer = false;
  for (const { id, initialAnswer } of input.questions) {
    const draft = drafts[id];
    const sentCustom = wasSent(answers?.[id], draft?.customAnswer);
    // The draft follows the visible answer, so its text is usually there already.
    for (const text of [draft?.customAnswer, ...(draft?.displacedAnswers ?? [])]) {
      if (!text?.trim() || text === initialAnswer) continue;
      // An option can displace some text that the user later puts back and extends.
      if (sentCustom && draft?.customAnswer?.includes(text.trim())) continue;
      if (wasSent(answers?.[id], text)) continue;
      typedIds.push(id);
      if (holdsText(currentPrompt, text)) promptHasLocalAnswer = true;
      else unsent.push(text);
    }
  }
  if (unsent.length === 0) return typedIds;
  const open = input.openQuestion;
  if (open) {
    usePendingUserInputDraftStore.getState().setAnswersByRequestKey((existing) => {
      const openDrafts = existing[open.requestKey] ?? {};
      const draft = openDrafts[open.questionId];
      const displacedAnswers = [...(draft?.displacedAnswers ?? []), ...unsent];
      return {
        ...existing,
        [open.requestKey]: { ...openDrafts, [open.questionId]: { ...draft, displacedAnswers } },
      };
    });
    return [];
  }
  // Draft sync can deliver the other window's answer before its submission arrives.
  // Appending to that text would put the sent answer into the next message.
  const sentPrompt =
    !promptHasLocalAnswer && typedIds.some((id) => wasSent(answers?.[id], currentPrompt));
  composerDrafts.setPrompt(target, appendUnsentAnswers(sentPrompt ? "" : currentPrompt, unsent));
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
  /** Whether the server sent `projection` just now: every question that is open is in it. */
  readonly live: boolean;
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
  const ended: Array<{
    readonly id: string;
    readonly answers?: Readonly<Record<string, unknown>> | undefined;
  }> = projection.runtimeRequests.filter(
    (request) => request.kind === "user_input" && request.status !== "pending",
  );
  if (input.live) {
    // A long chat loads its latest part only: its open questions, but not one that closed before.
    const here = questionDraftKey(environmentId, threadId, "").slice(0, -'""]'.length);
    for (const key in answerDrafts.answersByRequestKey) {
      if (!key.startsWith(here) || key === input.openQuestion?.requestKey) continue;
      const id = requestIdOfKey(key);
      if (!projection.runtimeRequests.some((request) => request.id === id)) ended.push({ id });
    }
  }
  for (const request of ended) {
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
      // Older answers have only the claimed ID. Match those by name and size once each.
      const sent = [...(question?.questionAnswer?.attachmentsByQuestionId[id] ?? [])];
      const unsent = (file: ComposerFileAttachment | ComposerImageAttachment) => {
        const index = sent.findIndex((item) =>
          item.draftAttachmentId !== undefined
            ? item.draftAttachmentId === file.id
            : item.type === file.type &&
              (item.name === undefined || item.name === file.name) &&
              (item.sizeBytes === undefined || item.sizeBytes === file.sizeBytes),
        );
        if (index < 0) return true;
        sent.splice(index, 1);
        return false;
      };
      composerDrafts.addImages(target, questionDraft.images.filter(unsent));
      // The next keystroke removes files without a chip. Add it in the same edit.
      composerDrafts.addFiles(target, questionDraft.files.filter(unsent), {
        appendReference: true,
      });
      // addFiles returns only appends, but replacing a reattach marker moves the upload too.
      const draft = composerDrafts.getComposerDraft(target);
      const moved = new Set(draft && [...draft.images, ...draft.files].map((file) => file.id));
      clearQuestionAttachmentDraft(questionDraftId, moved);
    }
    answerDrafts.clearRequest(requestKey);
  }
}
