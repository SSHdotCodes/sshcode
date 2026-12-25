import {
  EnvironmentId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import { beforeEach, expect, it, vi } from "vite-plus/test";

import { carryClosedQuestionDrafts, questionDraftKey } from "./closedQuestionDrafts";
import { useComposerDraftStore } from "./composerDraftStore";
import {
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "./pendingUserInput";
import { usePendingUserInputDraftStore } from "./pendingUserInputDraftStore";
import { questionAttachmentDraftId } from "./questionAttachments";

const release = vi.hoisted(() => vi.fn());
vi.mock("./lib/attachmentUploadQueue", () => ({ releaseDraftAttachments: release }));

const environmentId = EnvironmentId.make("environment-1");
const threadId = ThreadId.make("thread-1");
const requestId = RuntimeRequestId.make("request-1");
const target = { environmentId, threadId };
const requestKey = questionDraftKey(environmentId, threadId, requestId);
const screenshot = {
  type: "image" as const,
  id: "image-1",
  name: "image.png",
  mimeType: "image/png",
  sizeBytes: 5,
  previewUrl: "blob:question-image",
  file: new File(["image"], "image.png", { type: "image/png" }),
};

const draftText = () => useComposerDraftStore.getState().getComposerDraft(target)?.prompt ?? "";
const typed = (drafts: Record<string, PendingUserInputDraftAnswer>) =>
  usePendingUserInputDraftStore.setState({ answersByRequestKey: { [requestKey]: drafts } });

/** The card as every window sees it once it closed. */
const close = (
  status: "resolved" | "cancelled" | "expired" | "pending",
  answers?: Record<string, string>,
  options: {
    inFlight?: boolean;
    attachmentsByQuestionId?: Record<string, unknown>;
    openQuestion?: { requestKey: string; questionId: string };
    withoutItem?: boolean;
  } = {},
) =>
  carryClosedQuestionDrafts({
    environmentId,
    threadId,
    target,
    inFlight: new Set(options.inFlight ? [requestKey] : []),
    openQuestion: options.openQuestion ?? null,
    projection: {
      runtimeRequests: [{ id: requestId, kind: "user_input", status, answers }],
      turnItems: [
        !options.withoutItem && {
          type: "user_input_request",
          requestId,
          questions: ["scope", "deadline"].map((id) => ({
            id,
            header: id,
            question: `${id}?`,
            options: [],
          })),
          ...(answers === undefined
            ? {}
            : {
                questionAnswer: {
                  requestId,
                  answers,
                  attachmentsByQuestionId: options.attachmentsByQuestionId ?? {},
                },
              }),
        },
      ].filter(Boolean),
    } as unknown as OrchestrationV2ThreadProjection,
  });

beforeEach(() => {
  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
  usePendingUserInputDraftStore.setState({ answersByRequestKey: {} });
  release.mockClear();
});

it.each([
  ["another device answered it", "resolved", { scope: "All of it", deadline: "Monday" }],
  ["its wait ran out", "resolved", { scope: "No answer after 10 minutes, so going with …" }],
  ["Stop cancelled it", "cancelled", undefined],
  ["its program gave up on it", "expired", undefined],
] as const)("keeps what was typed and attached when %s", (_case, status, answers) => {
  const store = useComposerDraftStore.getState();
  const question = questionAttachmentDraftId(environmentId, threadId, requestId, "scope");
  typed({ scope: { customAnswer: "Only the parser" }, deadline: { customAnswer: "Friday" } });
  store.setPrompt(target, "Friday");
  store.addImages(question, [screenshot]);

  close(status, answers);

  expect(draftText()).toBe("Friday\n\nOnly the parser");
  expect(store.getComposerDraft(target)?.images.map((image) => image.id)).toEqual(["image-1"]);
  expect(store.getComposerDraft(question)).toBeNull();
  expect(release).not.toHaveBeenCalled();
  expect(usePendingUserInputDraftStore.getState().answersByRequestKey).toEqual({});
});

it("leaves the draft alone while the card is open or this window's answer is on its way", () => {
  typed({ scope: { customAnswer: "Only the parser" } });
  close("pending");
  close("resolved", { scope: "Only the parser" }, { inFlight: true });
  expect(draftText()).toBe("");
  expect(usePendingUserInputDraftStore.getState().answersByRequestKey).toHaveProperty([requestKey]);
});

it("does not bring back an answer that was sent, such as after a reload in between", () => {
  const store = useComposerDraftStore.getState();
  const question = questionAttachmentDraftId(environmentId, threadId, requestId, "scope");
  typed({ scope: { customAnswer: "Only the parser " } });
  store.addImages(question, [screenshot]);
  close(
    "resolved",
    { scope: "Only the parser", deadline: "Friday" },
    { attachmentsByQuestionId: { scope: [{ type: "image", id: "uploaded" }] } },
  );
  expect(draftText()).toBe("");
  expect(store.getComposerDraft(target)?.images ?? []).toEqual([]);
  expect(usePendingUserInputDraftStore.getState().answersByRequestKey).toEqual({});
});

it("does not double an answer when a code comment was added to the chat meanwhile", () => {
  const store = useComposerDraftStore.getState();
  typed({ scope: { customAnswer: "Only the parser" } });
  store.setPrompt(target, "Only the parser");
  store.addReviewComment(target, {
    id: "comment-1",
    sectionId: "changes",
    sectionTitle: "Changes",
    filePath: "parser.ts",
    startIndex: 0,
    endIndex: 0,
    rangeLabel: "L1",
    text: "Look here",
    diff: "+a",
  });
  close("cancelled");
  expect(draftText().match(/Only the parser/g)).toHaveLength(1);
});

const scope = {
  id: "scope",
  header: "Scope",
  question: "Scope?",
  options: [{ label: "All of it", description: "" }],
  multiSelect: false,
};
it("keeps text that an option took the place of, also after a new answer is typed", () => {
  const written = { scope: { customAnswer: "Leave the tests alone" } };
  const picked = togglePendingUserInputOptionSelection(scope, written.scope, "All of it");
  typed({ scope: setPendingUserInputCustomAnswer(picked, "Only the parser", scope) });
  // The composer shows the new answer, and the draft follows it.
  useComposerDraftStore.getState().setPrompt(target, "Only the parser");
  close("cancelled");
  expect(draftText()).toBe("Only the parser\n\nLeave the tests alone");
});

it("brings back each text that options took the place of once", () => {
  let draft: PendingUserInputDraftAnswer | undefined;
  for (const text of ["Leave the tests alone", "Only the parser"])
    draft = togglePendingUserInputOptionSelection(
      scope,
      setPendingUserInputCustomAnswer(draft, text, scope),
      "All of it",
    );
  typed({ scope: draft! });
  // The last one is still what the draft holds.
  useComposerDraftStore.getState().setPrompt(target, "Only the parser");
  close("resolved", { scope: "All of it" });
  expect(draftText()).toBe("Only the parser\n\nLeave the tests alone");
});

it("does not bring back text an option took the place of when it was sent after all", () => {
  const picked = togglePendingUserInputOptionSelection(
    scope,
    { customAnswer: "Only the parser" },
    "All of it",
  );
  typed({ scope: setPendingUserInputCustomAnswer(picked, "Only the parser, please", scope) });
  close("resolved", { scope: "Only the parser, please" });
  expect(draftText()).toBe("");
});

it("does not put text behind the next question, where its answer would replace it", () => {
  const next = questionDraftKey(environmentId, threadId, RuntimeRequestId.make("request-2"));
  typed({ scope: { customAnswer: "Only the parser" }, deadline: { customAnswer: "Friday" } });
  // The next question took over what the composer showed.
  usePendingUserInputDraftStore.getState().setAnswersByRequestKey((existing) => ({
    ...existing,
    [next]: { color: { customAnswer: "Friday" } },
  }));
  useComposerDraftStore.getState().setPrompt(target, "Friday");
  close("cancelled", undefined, { openQuestion: { requestKey: next, questionId: "color" } });
  expect(draftText()).toBe("Friday");
  expect(usePendingUserInputDraftStore.getState().answersByRequestKey).toEqual({
    [next]: { color: { customAnswer: "Friday", displacedAnswers: ["Only the parser"] } },
  });
});

it("keeps what was typed and attached when a long chat no longer has the question itself", () => {
  const store = useComposerDraftStore.getState();
  typed({ scope: { customAnswer: "Only the parser" } });
  store.addImages(questionAttachmentDraftId(environmentId, threadId, requestId, "scope"), [
    screenshot,
  ]);
  close("cancelled", undefined, { withoutItem: true });
  expect(draftText()).toBe("Only the parser");
  expect(store.getComposerDraft(target)?.images.map((image) => image.id)).toEqual(["image-1"]);
});
