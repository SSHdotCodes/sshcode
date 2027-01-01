// @vitest-environment jsdom
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { Persistence } from "@t3tools/client-runtime/platform";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  type WorkflowsState,
} from "@t3tools/contracts";
import { beforeEach, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { questionDraftKey } from "../closedQuestionDrafts";
import { useRecoveredQueuedEdits } from "../components/chat/recoveredQueuedEdits";
import { backUpRewind } from "../components/chat/rewindBackup";
import { useDiffCommentDrafts, type DiffCommentDraft } from "../components/diffs/diffCommentDrafts";
import {
  fileCommentDraftKey,
  useFileCommentDrafts,
  type FileCommentDraft,
} from "../components/files/fileCommentDrafts";
import {
  pullRequestReviewKey,
  usePullRequestReviewStore,
} from "../components/pullRequest/pullRequestReviewStore";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { layerEnvironmentOwnedDataCleanup } from "../connection/platform";
import { keptTextTarget } from "../hooks/useKeptText";
import { usePendingUserInputDraftStore } from "../pendingUserInputDraftStore";
import { questionAttachmentDraftId } from "../questionAttachments";
import { forgetMissingWorkflowTexts } from "../components/workflows/pendingWorkflows";
import { forgetUnsentTextsOfChat, forgetUnsentTextsOfProject } from "./forgetUnsentTexts";

const mac = EnvironmentId.make("mac");
// One id begins like the other.
const [gone, stays] = ["chat", "chat-2"].map((id) => scopeThreadRef(mac, ThreadId.make(id)));
const onTower = scopeThreadRef(EnvironmentId.make("mac-2"), ThreadId.make("chat"));
const reviewOf = (project: string) =>
  pullRequestReviewKey({
    projectId: ProjectId.make(project),
    repository: "o/r",
    number: 1,
  } as Parameters<typeof pullRequestReviewKey>[0]);

/** Every kept text of this window, by its key. */
const kept = () => [
  ...Object.keys(useComposerDraftStore.getState().draftsByThreadKey),
  ...Object.keys(usePendingUserInputDraftStore.getState().answersByRequestKey),
  ...Object.keys(useDiffCommentDrafts.getState().byScope),
  ...Object.keys(useFileCommentDrafts.getState().byFile),
  ...Object.keys(usePullRequestReviewStore.getState().summaries),
  ...Object.keys(useRecoveredQueuedEdits.getState().entries).map((key) => `saved ${key}`),
  ...Object.keys(localStorage).filter((key) => key.startsWith("t3code:rewinding-message:")),
];
const write = (target: Parameters<ReturnType<typeof composer>["setPrompt"]>[0]) =>
  composer().setPrompt(target, "half a thought");
const composer = () => useComposerDraftStore.getState();

const writeInChat = (chat: typeof gone) => {
  const { environmentId, threadId } = chat!;
  const key = scopedThreadKey(chat!);
  for (const box of ["side-chat", "team-board", "tell-subagent", "new-subagent", "steer-agent"])
    write(keptTextTarget(`${box}:${key}`));
  const edit = DraftId.make(`queued-edit:${key}:run`);
  write(edit);
  useRecoveredQueuedEdits.getState().put({
    draftId: edit,
    threadKey: key,
    threadId,
    runId: RunId.make("run"),
    messageId: MessageId.make("message"),
    originalText: "a thought",
    existingAttachments: [],
  });
  write(questionAttachmentDraftId(environmentId, threadId, "request", "question"));
  backUpRewind(key, {
    requestId: CommandId.make("rewind"),
    message: { id: MessageId.make("sent"), runId: null, text: "a thought" },
    afterOrdinal: 0,
    throughOrdinal: 1,
  });
  usePendingUserInputDraftStore.getState().setAnswersByRequestKey((existing) => ({
    ...existing,
    [questionDraftKey(environmentId, threadId, "request")]: {},
  }));
  useDiffCommentDrafts.getState().setDraft(`${key}:branch`, {
    text: "half a thought",
    file: { fileDiff: null },
  } as DiffCommentDraft);
  useFileCommentDrafts
    .getState()
    .setDraft(fileCommentDraftKey(chat!, environmentId, "/work", "a.ts"), {
      entry: { id: "comment", text: "half a thought" },
    } as FileCommentDraft);
};
const writeInProject = (project: string) => {
  write(keptTextTarget(`pull-request-comment:${mac}:${reviewOf(project)}`));
  usePullRequestReviewStore.getState().setSummary(reviewOf(project), "half a thought");
};

beforeEach(() => {
  useComposerDraftStore.setState({ draftsByThreadKey: {} });
  usePendingUserInputDraftStore.setState({ answersByRequestKey: {} });
  useDiffCommentDrafts.setState({ byScope: {} });
  useFileCommentDrafts.setState({ byFile: {} });
  usePullRequestReviewStore.setState({ drafts: {}, summaries: {} });
  useRecoveredQueuedEdits.setState({ entries: {} });
  localStorage.clear();
});

it("forgets Run again when either the run or its workflow is deleted", () => {
  const task = (id: string) => keptTextTarget(`workflow-rerun:${mac}:${id}`);
  for (const id of ["current", "gone", "orphan"]) write(task(id));
  forgetMissingWorkflowTexts(mac, {
    workflows: [{ id: "first" }],
    runs: [
      { id: "current", workflowId: "first" },
      { id: "orphan", workflowId: "second" },
    ],
  } as unknown as WorkflowsState);
  expect(kept()).toEqual([task("current")]);
});

it("drops the texts of the deleted chat only", () => {
  writeInChat(stays);
  write(keptTextTarget(`note:${mac}`));
  writeInProject("project");
  const others = kept();
  writeInChat(gone);
  expect(kept()).toHaveLength(others.length + 12);
  forgetUnsentTextsOfChat(gone!);
  expect(kept().toSorted()).toEqual(others.toSorted());
});

it("drops the pull request texts of a removed project with those of its chats", () => {
  writeInChat(stays);
  writeInProject("other");
  const others = kept();
  writeInChat(gone);
  writeInProject("project");
  forgetUnsentTextsOfProject(scopeProjectRef(mac, ProjectId.make("project")), [gone!]);
  expect(kept().toSorted()).toEqual(others.toSorted());
});

/** The app's own answer to news of deleted chats and removed computers. */
const cleanup = Persistence.EnvironmentOwnedDataCleanup.pipe(
  Effect.provide(layerEnvironmentOwnedDataCleanup),
);

it.effect("drops the texts of a chat that another device deleted", () =>
  Effect.gen(function* () {
    writeInChat(stays);
    writeInChat(onTower);
    const others = kept();
    writeInChat(gone);
    yield* Effect.flatMap(cleanup, (owned) => owned.forgetThreads!(mac, [gone!.threadId]));
    expect(kept().toSorted()).toEqual(others.toSorted());
  }),
);

it.effect("drops everything half written for a computer that was removed", () =>
  Effect.gen(function* () {
    writeInChat(onTower);
    const others = kept();
    writeInChat(gone);
    writeInChat(stays);
    write(keptTextTarget(`note:${mac}`));
    write(keptTextTarget(`workflow-prompt:${mac}:workflow`));
    write(keptTextTarget(`pull-request-comment:${mac}:${reviewOf("project")}`));
    yield* Effect.flatMap(cleanup, (owned) => owned.clear(mac));
    expect(kept().toSorted()).toEqual(others.toSorted());
  }),
);
