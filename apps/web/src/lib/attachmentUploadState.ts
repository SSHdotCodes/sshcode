import type { ChatImageOriginal, EnvironmentId } from "@t3tools/contracts";

export type ReadyAttachmentUpload = {
  readonly status: "ready";
  readonly environmentId: EnvironmentId;
  readonly attachmentId: string;
  readonly original?: ChatImageOriginal;
};

export type AttachmentUploadState =
  | {
      readonly status: "uploading";
      readonly environmentId: EnvironmentId;
      readonly progress: number;
      readonly previous?: ReadyAttachmentUpload;
    }
  | ReadyAttachmentUpload
  | {
      readonly status: "failed";
      readonly environmentId: EnvironmentId;
      readonly reason: string;
      /**
       * A pending upload the queue minted for this failed attempt. Retry and
       * release delete it, so it must never carry a draft's persisted
       * attachment id.
       */
      readonly attachmentId?: string;
      readonly previous?: ReadyAttachmentUpload;
    };

export function attachmentUploadBlockReason(input: {
  readonly imageIds: ReadonlyArray<string>;
  readonly uploadsByImageId: Readonly<Record<string, AttachmentUploadState>>;
  readonly environmentId: EnvironmentId;
}): string | null {
  let pending = 0;
  let failed = 0;

  for (const imageId of input.imageIds) {
    const upload = input.uploadsByImageId[imageId];
    if (upload?.status === "failed" && upload.environmentId === input.environmentId) {
      failed += 1;
    } else if (upload?.status !== "ready" || upload.environmentId !== input.environmentId) {
      pending += 1;
    }
  }

  if (failed > 0) {
    return failed === 1
      ? "Try the failed attachment again or remove it"
      : "Try the failed attachments again or remove them";
  }
  if (pending > 0) {
    return pending === 1 ? "Attachment still uploading" : "Attachments still uploading";
  }
  return null;
}

interface SentAttachment {
  readonly id: string;
  readonly sizeBytes: number;
}

/** How much of a sent message's files has arrived, from 0 to 1. Null once none is on its way. */
export function sentFilesProgress(
  attachments: ReadonlyArray<SentAttachment>,
  uploadsByImageId: Readonly<Record<string, AttachmentUploadState>>,
): number | null {
  let uploading = false;
  let total = 0;
  let arrived = 0;
  for (const { id, sizeBytes } of attachments) {
    const upload = uploadsByImageId[id];
    if (upload?.status === "uploading") uploading = true;
    total += sizeBytes;
    arrived += sizeBytes * (upload?.status === "uploading" ? upload.progress : 1);
  }
  return uploading && total > 0 ? arrived / total : null;
}

export function formatAttachmentUploadProgress(progress: number): string {
  const bounded = Math.max(0, Math.min(1, Number.isFinite(progress) ? progress : 0));
  return `${Math.floor(bounded * 100)}%`;
}
