import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { beforeEach, expect, it } from "vite-plus/test";
import { composerFileNeedsReattach, useComposerDraftStore } from "../../composerDraftStore";
import {
  fileContextReference,
  imageContextReference,
  reviewCommentContextReference,
  threadContextRecord,
  threadContextReference,
} from "../../lib/composerContextRecords";
import { formatInlineContextReference } from "../../lib/composerContextReferences";
import { carryMovedDraft } from "./useCarryMovedDraft";

const onMac = { environmentId: EnvironmentId.make("mac"), threadId: ThreadId.make("original") };
const onTower = { environmentId: EnvironmentId.make("tower"), threadId: ThreadId.make("arrived") };
const prompt = (ref: typeof onMac) =>
  useComposerDraftStore.getState().getComposerDraft(ref)?.prompt ?? "";

beforeEach(() => useComposerDraftStore.setState({ draftsByThreadKey: {} }));

it("carries a half-written message to the chat's new computer", () => {
  useComposerDraftStore.getState().setPrompt(onMac, "Half-written idea");
  carryMovedDraft(onMac, onTower);
  expect(prompt(onTower)).toBe("Half-written idea");
  expect(prompt(onMac)).toBe("");
});

it("keeps what is already typed in the arrived chat", () => {
  useComposerDraftStore.getState().setPrompt(onMac, "Old text");
  useComposerDraftStore.getState().setPrompt(onTower, "New text");
  carryMovedDraft(onMac, onTower);
  expect(prompt(onTower)).toBe("New text");
  // Reopening the arrived chat with nothing left behind must not empty its box.
  useComposerDraftStore.getState().setPrompt(onMac, "");
  carryMovedDraft(onMac, onTower);
  expect(prompt(onTower)).toBe("New text");
});

it("carries the files, pictures, chats and comments the message points at", () => {
  const store = useComposerDraftStore.getState();
  const bytes = new File(["plan"], "plan.txt", { type: "text/plain" });
  const plan = {
    type: "file" as const,
    id: "plan",
    name: "plan.txt",
    mimeType: "text/plain",
    sizeBytes: 4,
    file: bytes,
    uploadedAttachmentId: "on-mac",
    uploadEnvironmentId: onMac.environmentId,
  };
  // After a restart only the Mac still has the bytes of this one.
  const notes = { ...plan, id: "notes", name: "notes.txt", sizeBytes: 9, file: null };
  const shot = {
    type: "image" as const,
    id: "shot",
    name: "shot.png",
    mimeType: "image/png",
    sizeBytes: 3,
    previewUrl: "blob:shot",
    file: new File(["png"], "shot.png", { type: "image/png" }),
  };
  const older = threadContextRecord(
    { environmentId: onMac.environmentId, threadId: ThreadId.make("older") },
    "Older chat",
  );
  const comment = {
    id: "comment",
    sectionId: "section",
    sectionTitle: "Changes",
    filePath: "a.ts",
    startIndex: 0,
    endIndex: 0,
    rangeLabel: "L1",
    text: "rename this",
    diff: "+a",
  };
  store.addFiles(onMac, [plan, notes]);
  store.addImages(onMac, [shot]);
  store.addThreadContexts(onMac, [older], { appendReference: false });
  store.addReviewComment(onMac, comment, { appendReference: false });
  const text = [
    "do",
    fileContextReference(plan),
    fileContextReference(notes),
    "like",
    imageContextReference(shot),
    threadContextReference(older),
    reviewCommentContextReference(comment),
    "please",
  ]
    .map((part) => (typeof part === "string" ? part : formatInlineContextReference(part)))
    .join(" ");
  store.setPrompt(onMac, text);

  carryMovedDraft(onMac, onTower);

  const arrived = store.getComposerDraft(onTower)!;
  expect(arrived.prompt).toBe(text);
  expect(arrived.files.map((file) => [file.id, composerFileNeedsReattach(file)])).toEqual([
    ["plan", false],
    ["notes", true],
  ]);
  expect(arrived.files[0]?.uploadEnvironmentId).toBeUndefined();
  expect(arrived.images.map((image) => image.id)).toEqual(["shot"]);
  expect(arrived.threadContexts).toEqual([older]);
  expect(arrived.reviewComments).toEqual([comment]);
  expect(store.getComposerDraft(onMac)).toBeNull();
});

it("brings the review comments, terminal lines, browser notes and chats added to it", () => {
  const store = useComposerDraftStore.getState();
  store.setPrompt(onMac, "Fix this: ");
  store.addReviewComment(onMac, {
    id: "comment",
    sectionId: "file:a/b.ts",
    sectionTitle: "File comment",
    filePath: "a/b.ts",
    startIndex: 3,
    endIndex: 3,
    rangeLabel: "L4",
    text: "Why?",
    diff: "const x = 1;",
  });
  store.setPrompt(onMac, `${prompt(onMac)}and the rest`);
  store.addTerminalContexts(onMac, [
    {
      id: "terminal",
      threadId: onMac.threadId,
      terminalId: "default",
      terminalLabel: "Terminal 1",
      lineStart: 4,
      lineEnd: 5,
      text: "git status",
      createdAt: "2026-03-13T12:00:00.000Z",
    },
  ]);
  store.addPreviewAnnotation(onMac, {
    id: "note",
    pageUrl: "http://localhost:3000/",
    pageTitle: "Home",
    comment: "Bigger",
    elements: [],
    regions: [],
    strokes: [],
    styleChanges: [],
    screenshot: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  store.addThreadContexts(onMac, [
    threadContextRecord(scopeThreadRef(onMac.environmentId, ThreadId.make("other")), "Other chat"),
  ]);
  const left = store.getComposerDraft(onMac)!;

  carryMovedDraft(onMac, onTower);

  expect(store.getComposerDraft(onTower)).toMatchObject({
    prompt: left.prompt,
    reviewComments: left.reviewComments,
    terminalContexts: [{ ...left.terminalContexts[0], threadId: onTower.threadId }],
    previewAnnotations: left.previewAnnotations,
    threadContexts: left.threadContexts,
  });
  expect(store.getComposerDraft(onMac)).toBeNull();
});

it("brings review comments nobody wrote a message to yet", () => {
  const store = useComposerDraftStore.getState();
  store.addReviewComment(onMac, {
    id: "comment",
    sectionId: "file:a/b.ts",
    sectionTitle: "File comment",
    filePath: "a/b.ts",
    startIndex: 3,
    endIndex: 3,
    rangeLabel: "L4",
    text: "Why?",
    diff: "const x = 1;",
  });
  // A chip is text too; a person can delete it and keep the comment.
  store.setPrompt(onMac, "");
  carryMovedDraft(onMac, onTower);
  expect(store.getComposerDraft(onTower)?.reviewComments).toMatchObject([{ text: "Why?" }]);
});
