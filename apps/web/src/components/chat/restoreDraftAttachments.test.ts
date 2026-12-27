// @vitest-environment jsdom
import { EnvironmentId, PROVIDER_SEND_TURN_MAX_ATTACHMENTS, ThreadId } from "@t3tools/contracts";
import { afterEach, expect, it, vi } from "vite-plus/test";

import {
  type ComposerFileAttachment,
  type ComposerImageAttachment,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { fileContextReference, imageContextReference } from "../../lib/composerContextRecords";
import { formatInlineContextReference } from "../../lib/composerContextReferences";
import { toastManager } from "../ui/toast";
import { restoreDraftAttachments } from "./restoreDraftAttachments";

const environmentId = EnvironmentId.make("env-1");
const threadId = ThreadId.make("thread-1");
const target = { environmentId, threadId };

function makeImage(id: string): ComposerImageAttachment {
  return {
    type: "image",
    id,
    name: `${id}.png`,
    mimeType: "image/png",
    sizeBytes: 1,
    previewUrl: `blob:${id}`,
    file: new File(["x"], `${id}.png`, { type: "image/png" }),
  };
}

function makeFile(id: string): ComposerFileAttachment {
  return {
    type: "file",
    id,
    name: `${id}.txt`,
    mimeType: "text/plain",
    sizeBytes: 1,
    file: new File(["x"], `${id}.txt`, { type: "text/plain" }),
  };
}

afterEach(() => {
  useComposerDraftStore.getState().clearComposerContent(target);
  vi.restoreAllMocks();
});

it("drops dangling chips and warns by name when restored attachments exceed the draft limit", () => {
  const notify = vi.spyOn(toastManager, "add");
  const store = useComposerDraftStore.getState();
  const existing = Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 }, (_, index) =>
    makeImage(`existing-${index}`),
  );
  store.addImages(target, existing);

  const keptImage = makeImage("returning-img-1");
  const droppedImage = makeImage("returning-img-2");
  const droppedFile = makeFile("returning-file-1");
  const prompt = [
    "Check",
    formatInlineContextReference(imageContextReference(keptImage)),
    formatInlineContextReference(imageContextReference(droppedImage)),
    formatInlineContextReference(fileContextReference(droppedFile)),
  ].join(" ");
  store.setPrompt(target, prompt);

  const cleanedPrompt = restoreDraftAttachments(target, [keptImage, droppedImage], [droppedFile], {
    allowDuplicates: true,
  });

  const draft = useComposerDraftStore.getState().getComposerDraft(target);
  expect(draft?.images.map((image) => image.id)).toContain("returning-img-1");
  expect(draft?.images.map((image) => image.id)).not.toContain("returning-img-2");
  expect(draft?.files).toHaveLength(0);
  expect(cleanedPrompt).toContain(formatInlineContextReference(imageContextReference(keptImage)));
  expect(cleanedPrompt).not.toContain("returning-img-2");
  expect(cleanedPrompt).not.toContain("returning-file-1");
  expect(draft?.prompt).toBe(cleanedPrompt);
  expect(notify).toHaveBeenCalledTimes(1);
  expect(notify.mock.calls[0]?.[0]).toMatchObject({
    type: "warning",
    title: "Some attachments were not restored",
  });
  expect(String(notify.mock.calls[0]?.[0]?.description)).toContain("returning-img-2.png");
  expect(String(notify.mock.calls[0]?.[0]?.description)).toContain("returning-file-1.txt");
});

it("restores all attachments quietly when the draft has room", () => {
  const notify = vi.spyOn(toastManager, "add");
  const image = makeImage("fit-img");
  const file = makeFile("fit-file");
  const prompt = `Keep ${formatInlineContextReference(imageContextReference(image))}`;
  useComposerDraftStore.getState().setPrompt(target, prompt);

  const nextPrompt = restoreDraftAttachments(target, [image], [file], { allowDuplicates: true });

  expect(nextPrompt).toBe(prompt);
  expect(useComposerDraftStore.getState().getComposerDraft(target)?.images).toHaveLength(1);
  expect(useComposerDraftStore.getState().getComposerDraft(target)?.files).toHaveLength(1);
  expect(notify).not.toHaveBeenCalled();
});
