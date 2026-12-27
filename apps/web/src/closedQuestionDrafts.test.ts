import {
  EnvironmentId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import { beforeEach, expect, it, vi } from "vite-plus/test";

import {
  carryClosedQuestionDrafts,
  putBackUnsentAnswers,
  questionDraftKey,
} from "./closedQuestionDrafts";
import { useComposerDraftStore } from "./composerDraftStore";
import { reconcileAttachmentContextReferences } from "./components/chat/composerContextUndo";
import { collectInlineContextIds } from "./lib/composerContextReferences";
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
    live: true,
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

it.each([
  ["Do not change the tests", "Try docs only"],
  ["no", "do not edit tests"],
])("recovers only the local answer %j when a synced draft was sent elsewhere", (local, remote) => {
  typed({ scope: { customAnswer: local } });
  useComposerDraftStore.getState().setPrompt(target, remote);
  close("resolved", { scope: remote });
  expect(draftText()).toBe(local);
});

it("keeps a separate message while recovering an answer that occurs inside another word", () => {
  typed({ scope: { customAnswer: "no" } });
  useComposerDraftStore.getState().setPrompt(target, "Next message");
  close("resolved", { scope: "do not edit tests" });
  expect(draftText()).toBe("Next message\n\nno");
});

it("keeps a local answer even when another question was answered with the same words", () => {
  typed({ scope: { customAnswer: "Only the parser" }, deadline: { customAnswer: "Later" } });
  useComposerDraftStore.getState().setPrompt(target, "Later");
  close("resolved", { scope: "Later", deadline: "Monday" });
  expect(draftText()).toBe("Later\n\nOnly the parser");
});

it("recognizes an answer sent with attachment paths appended by the provider", () => {
  typed({ scope: { customAnswer: "Only the parser" } });
  close("resolved", { scope: 'Only the parser\n\nAttached file "notes": "/tmp/notes"' });
  expect(draftText()).toBe("");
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

it("keeps local files when another window answers the same question with a different upload", () => {
  const store = useComposerDraftStore.getState();
  const question = questionAttachmentDraftId(environmentId, threadId, requestId, "scope");
  const notes = {
    type: "file" as const,
    id: "local-file",
    name: "my-notes.txt",
    mimeType: "text/plain",
    sizeBytes: 5,
    file: new File(["notes"], "my-notes.txt", { type: "text/plain" }),
  };
  typed({});
  store.addFiles(question, [notes]);
  close(
    "resolved",
    { scope: "Second" },
    {
      attachmentsByQuestionId: {
        scope: [
          { type: "file", id: "sent", name: "alternate.txt", mimeType: "text/plain", sizeBytes: 5 },
        ],
      },
    },
  );
  const recovered = store.getComposerDraft(target)!;
  expect(recovered.files).toEqual([notes]);
  const typing = reconcileAttachmentContextReferences({
    previousContextIds: new Set(collectInlineContextIds(recovered.prompt)),
    referencedContextIds: new Set(
      collectInlineContextIds(`${recovered.prompt}Read the attached review`),
    ),
    files: recovered.files,
    images: recovered.images,
    previewAnnotations: recovered.previewAnnotations,
    retained: { files: new Map(), images: new Map(), previewAnnotations: new Map() },
  });
  expect(typing.filesToRemove).toEqual([]);
  expect(store.getComposerDraft(question)).toBeNull();
  expect(release).not.toHaveBeenCalled();
});

it("keeps the recovered upload when it replaces a file that needed reattaching", () => {
  const store = useComposerDraftStore.getState();
  const question = questionAttachmentDraftId(environmentId, threadId, requestId, "scope");
  const details = {
    type: "file" as const,
    name: "review.txt",
    mimeType: "text/plain",
    sizeBytes: 5,
  };
  const recovered = { ...details, id: "new", file: new File(["notes"], details.name) };
  store.addFiles(target, [{ ...details, id: "old", file: null }], { appendReference: true });
  store.addFiles(question, [recovered]);
  typed({});
  close("cancelled");
  expect(store.getComposerDraft(target)?.files).toEqual([recovered]);
  expect(release).not.toHaveBeenCalled();
});

it("keeps just the extra picture when the other window submitted the shared one", () => {
  const store = useComposerDraftStore.getState();
  const question = questionAttachmentDraftId(environmentId, threadId, requestId, "scope");
  const extra = { ...screenshot, id: "extra", previewUrl: "blob:extra", sizeBytes: 6 };
  typed({});
  store.addImages(question, [screenshot, extra]);
  const { type, name, mimeType, sizeBytes } = screenshot;
  close(
    "resolved",
    { scope: "Second" },
    {
      attachmentsByQuestionId: { scope: [{ type, name, mimeType, sizeBytes, id: "sent" }] },
    },
  );
  expect(store.getComposerDraft(target)?.images).toEqual([extra]);
  expect(release).toHaveBeenCalledWith([screenshot]);
  expect(store.getComposerDraft(question)).toBeNull();
});

it("distinguishes versions with the same name and byte count after a question closes", () => {
  const store = useComposerDraftStore.getState();
  const question = questionAttachmentDraftId(environmentId, threadId, requestId, "scope");
  const version = (id: string) => ({
    type: "file" as const,
    id,
    name: "review.txt",
    mimeType: "text/plain",
    sizeBytes: 9,
    file: new File([`version ${id}`], "review.txt", { type: "text/plain" }),
  });
  const local = version("A");
  const shared = version("B");
  typed({});
  store.addFiles(question, [local, shared], { allowDuplicates: true });
  close(
    "resolved",
    { scope: "Second" },
    {
      attachmentsByQuestionId: {
        scope: [
          {
            type: shared.type,
            id: "saved",
            draftAttachmentId: shared.id,
            name: shared.name,
            mimeType: shared.mimeType,
            sizeBytes: shared.sizeBytes,
          },
        ],
      },
    },
  );
  expect(store.getComposerDraft(target)?.files).toEqual([local]);
  expect(release).toHaveBeenCalledWith([shared]);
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

it("holds unsent words on the next open question even before that question has its own draft", () => {
  const next = questionDraftKey(environmentId, threadId, RuntimeRequestId.make("request-2"));
  typed({ scope: { customAnswer: "Only the parser" } });
  close("cancelled", undefined, { openQuestion: { requestKey: next, questionId: "color" } });
  expect(draftText()).toBe("");
  expect(usePendingUserInputDraftStore.getState().answersByRequestKey).toEqual({
    [next]: { color: { displacedAnswers: ["Only the parser"] } },
  });
});

it("recovers earlier answers after picking options on the next multiple-choice card", () => {
  const next = questionDraftKey(environmentId, threadId, RuntimeRequestId.make("request-2"));
  typed({
    scope: { customAnswer: "Only the parser" },
    deadline: { customAnswer: "Run all checks" },
  });
  close(
    "resolved",
    { scope: "All of it", deadline: "Today" },
    {
      openQuestion: { requestKey: next, questionId: "checks" },
    },
  );

  const checks = {
    ...scope,
    id: "checks",
    multiSelect: true,
    options: [
      { label: "Tests", description: "" },
      { label: "Lint", description: "" },
    ],
  };
  const held = usePendingUserInputDraftStore.getState().answersByRequestKey[next]?.checks;
  const first = togglePendingUserInputOptionSelection(checks, held, "Tests");
  const both = togglePendingUserInputOptionSelection(checks, first, "Lint");
  putBackUnsentAnswers({
    target,
    questions: [checks],
    drafts: { checks: both },
    answers: { checks: ["Tests", "Lint"] },
  });
  expect(draftText()).toBe("Only the parser\n\nRun all checks");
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

it("brings the words back when a long chat no longer has the closed question at all", () => {
  const store = useComposerDraftStore.getState();
  const other = questionDraftKey(environmentId, ThreadId.make("thread-10"), requestId);
  typed({ scope: { customAnswer: "Only the parser" } });
  usePendingUserInputDraftStore.setState(({ answersByRequestKey }) => ({
    answersByRequestKey: { ...answersByRequestKey, [other]: { scope: { customAnswer: "Mine" } } },
  }));
  store.addImages(questionAttachmentDraftId(environmentId, threadId, requestId, "scope"), [
    screenshot,
  ]);
  const open = (live: boolean) =>
    carryClosedQuestionDrafts({
      environmentId,
      threadId,
      target,
      inFlight: new Set(),
      openQuestion: null,
      live,
      projection: { runtimeRequests: [], turnItems: [] },
    });
  // A saved copy can be older than the question.
  open(false);
  expect(draftText()).toBe("");
  open(true);
  open(true);
  expect(draftText()).toBe("Only the parser");
  expect(store.getComposerDraft(target)?.images.map((image) => image.id)).toEqual(["image-1"]);
  expect(Object.keys(usePendingUserInputDraftStore.getState().answersByRequestKey)).toEqual([
    other,
  ]);
});
