import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts";

import { questionDraftKey } from "../closedQuestionDrafts";
import { useRecoveredQueuedEdits } from "../components/chat/recoveredQueuedEdits";
import { forgetRewinds } from "../components/chat/rewindBackup";
import { useFileCommentDrafts } from "../components/files/fileCommentDrafts";
import { forgetComputer as forgetUnsavedFilesOfComputer } from "../components/files/unsavedFileRecords";
import { useDiffCommentDrafts } from "../components/diffs/diffCommentDrafts";
import { forgetPendingIdeas } from "../components/notes/pendingIdeas";
import { usePullRequestReviewStore } from "../components/pullRequest/pullRequestReviewStore";
import { forgetMissingWorkflowProposals } from "../components/workflows/workflowProposals";
import { forgetDiffFolders } from "./diffFolders";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { forgetKeptState } from "../hooks/useKeptState";
import { keptTextTarget } from "../hooks/useKeptText";
import { usePendingUserInputDraftStore } from "../pendingUserInputDraftStore";
import { questionAttachmentDraftPrefix } from "../questionAttachments";
import { releaseComposerDraftUploads } from "./composerDraftUploads";

const BOX = keptTextTarget("");

/** Drops every kept text whose key `matches`, and the uploads that came with it. */
function forgetDrafts(matches: (key: string) => boolean): void {
  const store = useComposerDraftStore.getState();
  for (const key of Object.keys(store.draftsByThreadKey)) {
    if (!matches(key)) continue;
    const target = DraftId.make(key);
    releaseComposerDraftUploads(target);
    store.clearDraftThread(target);
  }
}

/** Drops the texts of the chats whose keys begin like these, and of the boxes that match. */
function forgetTexts(of: {
  readonly chats: string;
  readonly questions: string;
  readonly answers: string;
  readonly isBox: (key: string) => boolean;
}): void {
  const edits = `queued-edit:${of.chats}`;
  forgetDrafts(
    (key) =>
      (key.startsWith(BOX) && of.isBox(key)) || key.startsWith(edits) || key.startsWith(of.answers),
  );
  const { entries, remove } = useRecoveredQueuedEdits.getState();
  for (const { draftId } of Object.values(entries)) if (draftId.startsWith(edits)) remove(draftId);
  forgetRewinds(of.chats);
  const { answersByRequestKey, clearRequest } = usePendingUserInputDraftStore.getState();
  for (const key of Object.keys(answersByRequestKey)) {
    if (key.startsWith(of.questions)) clearRequest(key);
  }
  const { byScope, setDraft } = useDiffCommentDrafts.getState();
  for (const scope of Object.keys(byScope)) if (scope.startsWith(of.chats)) setDraft(scope, null);
  const { byFile, finishDraft } = useFileCommentDrafts.getState();
  for (const [key, { entry }] of Object.entries(byFile))
    if (key.startsWith(of.chats)) finishDraft(key, entry.id);
}

/**
 * A deleted chat takes along what was half written in the boxes around its message box: side
 * questions, tasks for subagents, answers, edits of queued messages and comments on changes and files.
 * Nothing shows them any more, and they would stay saved for good.
 */
export function forgetUnsentTextsOfChat({ environmentId, threadId }: ScopedThreadRef): void {
  const chat = scopedThreadKey({ environmentId, threadId });
  forgetKeptState(
    (key) =>
      key === `side-chat:${chat}` ||
      key.startsWith(`bot-note:${environmentId}:${encodeURIComponent(threadId)}:`),
  );
  forgetTexts({
    chats: `${chat}:`,
    // Every request of the chat: its key without the empty request id at the end.
    questions: questionDraftKey(environmentId, threadId, "").slice(0, -'""]'.length),
    answers: questionAttachmentDraftPrefix(environmentId, threadId),
    isBox: (key) => key.endsWith(`:${chat}`),
  });
}

/** The same for a removed computer: all its chats, and its boxes outside of them. */
export function forgetUnsentTextsOfComputer(environmentId: EnvironmentId): void {
  void forgetUnsavedFilesOfComputer(environmentId);
  forgetMissingWorkflowProposals(environmentId, []);
  forgetPendingIdeas(environmentId);
  forgetKeptState(
    (key) =>
      key.startsWith(`idea:${environmentId}:`) ||
      key.startsWith(`side-chat:${environmentId}:`) ||
      key.startsWith(`bot-note:${environmentId}:`) ||
      key === `overview-send:${environmentId}`,
  );
  forgetDiffFolders((key) => key.startsWith(`pull-request:${environmentId}:`));
  const id = JSON.stringify(environmentId);
  forgetTexts({
    chats: `${environmentId}:`,
    questions: `[${id},`,
    answers: `${encodeURIComponent(id)}:question-`,
    // A box is named after what it is for, then the computer.
    isBox: (key) => key.slice(BOX.length).split(":")[1] === environmentId,
  });
}

/** The same for a removed project: its chats, and the reviews and comments on its pull requests. */
export function forgetUnsentTextsOfProject(
  { environmentId, projectId }: ScopedProjectRef,
  threadRefs: ReadonlyArray<ScopedThreadRef>,
): void {
  for (const threadRef of threadRefs) forgetUnsentTextsOfChat(threadRef);
  // A pull request's key starts with its project.
  const reviews = `[${JSON.stringify(projectId)},`;
  forgetDiffFolders((key) => key.startsWith(`pull-request:${environmentId}:${reviews}`));
  forgetDrafts(
    (key) => key.startsWith(`${BOX}pull-request-`) && key.includes(`:${environmentId}:${reviews}`),
  );
  const { drafts, summaries } = usePullRequestReviewStore.getState();
  const left = <T>(byKey: Readonly<Record<string, T>>) =>
    Object.fromEntries(Object.entries(byKey).filter(([key]) => !key.startsWith(reviews)));
  usePullRequestReviewStore.setState({ drafts: left(drafts), summaries: left(summaries) });
}
