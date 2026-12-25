import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import {
  fileContextReference,
  imageContextReference,
  reviewCommentContextRecord,
  reviewCommentContextReference,
  terminalContextRecord,
  terminalContextReference,
  threadContextRecord,
  threadContextReference,
} from "../../lib/composerContextRecords";
import { formatInlineContextReference as chip } from "../../lib/composerContextReferences";
import { sentMessageDraft } from "./sentMessageDraft";

const threadId = ThreadId.make("chat");
const environmentId = EnvironmentId.make("mac");
const picture = new File(["pixels"], "wrong.png", { type: "image/png" });
const log = new File(["lines"], "right.txt", { type: "text/plain" });
const image = { type: "image", id: "p1", name: picture.name, file: picture } as never;
const file = { type: "file", id: "f1", name: log.name, file: log } as never;
const terminal = {
  id: "t1",
  threadId,
  terminalId: "main",
  terminalLabel: "Terminal",
  lineStart: 1,
  lineEnd: 2,
  text: "npm ERR!",
  createdAt: "2026-01-01T00:00:00Z",
};
const review = {
  id: "r1",
  sectionId: "s",
  sectionTitle: "Changes",
  filePath: "src/a.ts",
  startIndex: 0,
  endIndex: 1,
  rangeLabel: "+1",
  text: "Why?",
  diff: "+a",
};
const chat = threadContextRecord({ environmentId, threadId: ThreadId.make("other") }, "Other chat");

const imageChip = chip(imageContextReference(image));
const fileChip = chip(fileContextReference(file));
const text = `In ${imageChip} it is wrong, in ${fileChip} it is right, see ${chip(terminalContextReference(terminal))}, ${chip(reviewCommentContextReference(review))} and ${chip(threadContextReference(chat))}`;
const attachments = [
  { type: "image", id: "stored-1", name: picture.name, mimeType: picture.type, sizeBytes: 6 },
  { type: "file", id: "stored-2", name: log.name, mimeType: log.type, sizeBytes: 5 },
];
const message = {
  text,
  attachments,
  context: {
    version: 1,
    records: [
      ...[imageContextReference(image), fileContextReference(file)].map((reference, index) => ({
        ...reference,
        attachmentId: attachments[index]!.id,
        name: reference.label,
        mimeType: attachments[index]!.mimeType,
        sizeBytes: attachments[index]!.sizeBytes,
      })),
      terminalContextRecord(terminal),
      reviewCommentContextRecord(review),
      chat,
    ],
  },
} as unknown as Parameters<typeof sentMessageDraft>[0]["message"];

beforeEach(() => {
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:picture" }));
});
afterEach(() => vi.unstubAllGlobals());

it("keeps every chip in its place, with what it stands for", () => {
  const draft = sentMessageDraft({
    message,
    files: [picture, log],
    threadId,
    takenIds: new Set(),
  });
  expect(draft.prompt).toBe(text);
  expect(chip(imageContextReference(draft.images[0]!))).toBe(imageChip);
  expect(chip(fileContextReference(draft.files[0]!))).toBe(fileChip);
  expect(draft.images[0]?.file).toBe(picture);
  expect(draft.files[0]?.file).toBe(log);
  expect(draft.terminalContexts).toMatchObject([{ id: "t1", text: "npm ERR!", threadId }]);
  expect(draft.reviewComments).toMatchObject([{ id: "r1", text: "Why?" }]);
  expect(draft.threadContexts).toEqual([chat]);
});

it("leaves no chip without something behind it", () => {
  const gone = sentMessageDraft({ message, files: [], threadId, takenIds: new Set() });
  expect(gone.prompt.startsWith("In it is wrong, in it is right, see ")).toBe(true);

  // The draft it joins holds another picture under that id already.
  const taken = sentMessageDraft({
    message,
    files: [picture, log],
    threadId,
    takenIds: new Set(["p1"]),
  });
  expect(taken.prompt).not.toContain(imageChip);
  expect(taken.images[0]?.id).not.toBe("p1");
  expect(taken.prompt).toContain(fileChip);
});
