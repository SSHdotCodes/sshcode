import type { EnvironmentId } from "@t3tools/contracts";

import { elementContextToPreviewAnnotation } from "../../lib/elementContext";
import {
  asKnownContextRecord,
  previewAnnotationFromRecord,
  reviewCommentFromRecord,
  terminalContextDraftFromRecord,
} from "../../lib/composerContextRecords";
import {
  producerIdFromComposerContextId,
  removeInlineContextReference,
} from "../../lib/composerContextReferences";
import type {
  ComposerDraftContextRecord,
  ComposerDraftContextRecords,
} from "../composerContextPresentation";
import type { RecoveredQueuedEdit } from "./recoveredQueuedEdits";

/**
 * What the chips of a queued message stand for while it is edited. The edit draft holds only
 * what was added since; the rest still lives on the queued message.
 */
export function queuedEditContextRecords(input: {
  readonly entry: Pick<RecoveredQueuedEdit, "context" | "existingAttachments" | "threadId">;
  readonly environmentId: EnvironmentId;
  /** Where each stored picture can be read, by attachment id. */
  readonly urlByAttachmentId: ReadonlyMap<string, string | null>;
}): ComposerDraftContextRecords {
  const attachments = new Map(
    input.entry.existingAttachments.map((attachment) => [String(attachment.id), attachment]),
  );
  const known = (input.entry.context?.records ?? []).flatMap(
    (record) => asKnownContextRecord(record) ?? [],
  );
  const records = new Map<string, ComposerDraftContextRecord>();
  for (const record of known) {
    // An attachment taken out of the edit is gone, and its chip says so.
    if (
      (record.kind !== "image" && record.kind !== "file") ||
      !attachments.has(record.attachmentId)
    )
      continue;
    const common = {
      id: producerIdFromComposerContextId(record.kind, record.contextId),
      name: record.name,
      mimeType: record.mimeType,
      sizeBytes: record.sizeBytes,
      file: null,
    };
    records.set(
      record.contextId,
      record.kind === "image"
        ? {
            kind: "image",
            record: {
              ...common,
              type: "image",
              previewUrl: input.urlByAttachmentId.get(record.attachmentId) ?? "",
            },
          }
        : {
            kind: "file",
            record: {
              ...common,
              type: "file",
              uploadedAttachmentId: record.attachmentId,
              uploadEnvironmentId: input.environmentId,
            },
          },
    );
  }
  for (const record of known) {
    switch (record.kind) {
      case "terminal":
        records.set(record.contextId, {
          kind: "terminal",
          record: terminalContextDraftFromRecord(record, input.entry.threadId),
        });
        break;
      case "review-comment":
        records.set(record.contextId, {
          kind: "review-comment",
          record: reviewCommentFromRecord(record),
        });
        break;
      case "preview-annotation": {
        const screenshot =
          record.screenshotContextId === undefined
            ? undefined
            : records.get(record.screenshotContextId);
        records.set(record.contextId, {
          kind: "preview-annotation",
          record: previewAnnotationFromRecord(record),
          screenshot: screenshot?.kind === "image" ? screenshot.record : undefined,
        });
        break;
      }
      case "element":
        records.set(record.contextId, {
          kind: "preview-annotation",
          record: elementContextToPreviewAnnotation(
            record,
            producerIdFromComposerContextId("element", record.contextId),
            new Date().toISOString(),
          ),
        });
        break;
      case "thread":
        records.set(record.contextId, { kind: "thread", record });
        break;
    }
  }
  return records;
}

/** The queued message's own pictures and files, to open them from their chips. */
export function queuedEditAttachments(records: ComposerDraftContextRecords) {
  const entries = [...records.values()];
  return {
    images: entries.flatMap((entry) => (entry.kind === "image" ? [entry.record] : [])),
    files: entries.flatMap((entry) => (entry.kind === "file" ? [entry.record] : [])),
  };
}

/** The edit's text once a stored attachment is taken out: its chip goes with it. */
export function promptWithoutQueuedAttachment(
  prompt: string,
  context: RecoveredQueuedEdit["context"],
  attachmentId: string,
): string {
  const record = context?.records.find(
    (candidate) => "attachmentId" in candidate && candidate.attachmentId === attachmentId,
  );
  return record ? removeInlineContextReference(prompt, record.contextId).prompt : prompt;
}
