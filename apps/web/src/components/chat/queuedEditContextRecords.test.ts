import { EnvironmentId, ThreadId, type ChatAttachment } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import {
  buildMessageContext,
  imageContextReference,
  threadContextRecord,
} from "../../lib/composerContextRecords";
import { formatInlineContextReference } from "../../lib/composerContextReferences";
import {
  promptWithoutQueuedAttachment,
  queuedEditAttachments,
  queuedEditContextRecords,
} from "./queuedEditContextRecords";

const environmentId = EnvironmentId.make("env");
const threadId = ThreadId.make("chat");
const image = {
  type: "image" as const,
  id: "local-image",
  name: "a.png",
  mimeType: "image/png",
  sizeBytes: 3,
  previewUrl: "blob:gone",
  file: new File(["png"], "a.png"),
};
const file = {
  type: "file" as const,
  id: "local-file",
  name: "notes.txt",
  mimeType: "text/plain",
  sizeBytes: 5,
  file: new File(["notes"], "notes.txt"),
};
const chat = threadContextRecord({ environmentId, threadId: ThreadId.make("other") }, "Other chat");
const context = buildMessageContext({
  terminalContexts: [],
  reviewComments: [],
  previewAnnotations: [],
  threadContexts: [chat],
  attachments: [
    { attachment: image, attachmentId: "stored-image" },
    { attachment: file, attachmentId: "stored-file" },
  ],
});
const stored = (id: string, from: typeof image | typeof file) =>
  ({
    type: from.type,
    id,
    name: from.name,
    mimeType: from.mimeType,
    sizeBytes: from.sizeBytes,
  }) as ChatAttachment;
const records = (existingAttachments: ReadonlyArray<ChatAttachment>) =>
  queuedEditContextRecords({
    entry: { threadId, context, existingAttachments },
    environmentId,
    urlByAttachmentId: new Map([["stored-image", "http://server/a.png"]]),
  });

it("finds every chip of the queued message, so none reads as no longer available", () => {
  const found = records([stored("stored-image", image), stored("stored-file", file)]);

  expect([...found.keys()].sort()).toEqual(
    context!.records.map((record) => String(record.contextId)).sort(),
  );
  expect(queuedEditAttachments(found)).toMatchObject({
    images: [{ id: "local-image", name: "a.png", previewUrl: "http://server/a.png" }],
    files: [
      {
        id: "local-file",
        uploadedAttachmentId: "stored-file",
        uploadEnvironmentId: environmentId,
      },
    ],
  });
});

it("leaves out an attachment that was taken out of the edit", () => {
  const found = records([stored("stored-file", file)]);
  expect(queuedEditAttachments(found).images).toEqual([]);
  expect(found.has("image_local-image")).toBe(false);
});

it("takes the chip out of the text with its attachment", () => {
  const chip = formatInlineContextReference(imageContextReference(image));
  expect(promptWithoutQueuedAttachment(`look at ${chip} please`, context, "stored-image")).toBe(
    "look at please",
  );
  expect(promptWithoutQueuedAttachment(`look at ${chip}`, context, "another")).toContain(chip);
});
