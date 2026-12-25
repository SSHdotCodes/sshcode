import {
  collectComposerContextReferences,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import type { ComposerContextRecord, ThreadId } from "@t3tools/contracts";

import type { ComposerFileAttachment, ComposerImageAttachment } from "../../composerDraftStore";
import {
  asKnownContextRecord,
  previewAnnotationContextReference,
  previewAnnotationFromRecord,
  reviewCommentFromRecord,
  terminalContextDraftFromRecord,
} from "../../lib/composerContextRecords";
import {
  formatInlineContextReference,
  producerIdFromComposerContextId,
} from "../../lib/composerContextReferences";
import { elementContextToPreviewAnnotation } from "../../lib/elementContext";
import { randomUUID } from "../../lib/utils";
import type { ChatMessage } from "../../types";
import { recallableComposerPrompt } from "./composerPromptHistory";

/** What a message's chips stand for, as a draft holds it. Attachments are not included. */
export function draftContextsFromRecords(
  records: ReadonlyArray<ComposerContextRecord>,
  threadId: ThreadId,
) {
  const known = records.flatMap((record) => asKnownContextRecord(record) ?? []);
  const elementReferences = new Map<string, ReturnType<typeof previewAnnotationContextReference>>();
  return {
    terminalContexts: known.flatMap((record) =>
      record.kind === "terminal" ? [terminalContextDraftFromRecord(record, threadId)] : [],
    ),
    reviewComments: known.flatMap((record) =>
      record.kind === "review-comment" ? [reviewCommentFromRecord(record)] : [],
    ),
    previewAnnotations: known.flatMap((record) => {
      if (record.kind === "preview-annotation") return [previewAnnotationFromRecord(record)];
      if (record.kind !== "element") return [];
      const annotation = elementContextToPreviewAnnotation(
        record,
        producerIdFromComposerContextId("element", record.contextId),
        new Date().toISOString(),
      );
      elementReferences.set(record.contextId, previewAnnotationContextReference(annotation));
      return [annotation];
    }),
    threadContexts: known.filter((record) => record.kind === "thread"),
    /** Page elements from older messages became annotations, so their chips change with them. */
    rewritePrompt: (prompt: string) =>
      replaceComposerContextReferences(prompt, (reference) => {
        const replacement = elementReferences.get(reference.contextId);
        return replacement ? formatInlineContextReference(replacement) : reference.source;
      }),
  };
}

/**
 * A sent message as a draft again, to edit and resend it: its words with every chip in its
 * place, and what the chips stand for. `files` are the bytes of its attachments, in order.
 */
export function sentMessageDraft(input: {
  readonly message: Pick<ChatMessage, "text" | "context" | "attachments">;
  readonly files: ReadonlyArray<File>;
  readonly threadId: ThreadId;
  /** Attachment ids the draft it joins has already. */
  readonly takenIds: ReadonlySet<string>;
}) {
  const { message } = input;
  const records = message.context?.records ?? [];
  const images: ComposerImageAttachment[] = [];
  const files: ComposerFileAttachment[] = [];
  const keptContextIds = new Set<string>();
  input.files.forEach((file, index) => {
    const sent = message.attachments?.[index];
    const record = records.find(
      (candidate) =>
        (candidate.kind === "image" || candidate.kind === "file") &&
        "attachmentId" in candidate &&
        candidate.attachmentId === sent?.id,
    );
    const sentId = record && producerIdFromComposerContextId(record.kind, record.contextId);
    const keepsId = sentId !== undefined && !input.takenIds.has(sentId);
    if (record && keepsId) keptContextIds.add(record.contextId);
    const attachment = {
      id: keepsId ? sentId : randomUUID(),
      name: file.name,
      mimeType: file.type,
      sizeBytes: file.size,
      file,
    };
    if (sent?.type === "image") {
      images.push({ ...attachment, type: "image", previewUrl: URL.createObjectURL(file) });
    } else {
      files.push({ ...attachment, type: "file" });
    }
  });
  for (const record of records) {
    const known = asKnownContextRecord(record);
    if (known && known.kind !== "image" && known.kind !== "file")
      keptContextIds.add(record.contextId);
  }
  const prompt = recallableComposerPrompt(message.text, keptContextIds);
  // A record whose chip is gone from the text would put the chip back when written to the draft.
  const referenced = new Set<string>(
    collectComposerContextReferences(prompt).map((reference) => reference.contextId),
  );
  const contexts = draftContextsFromRecords(
    records.filter((record) => referenced.has(record.contextId)),
    input.threadId,
  );
  return { ...contexts, prompt: contexts.rewritePrompt(prompt), images, files };
}
