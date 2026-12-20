import type { DraftComposerAttachment } from "./composerImages";

/** An original belongs to one upload on one computer. Copy the receipt as a
 * unit while keeping the latest local preview and draft edits. */
export function withComposerUploadReference(
  current: DraftComposerAttachment,
  uploaded: DraftComposerAttachment,
): DraftComposerAttachment {
  const originalUploaded = uploaded.type === "image" ? uploaded.originalUploaded : undefined;
  if (
    current.uploadedAttachmentId === uploaded.uploadedAttachmentId &&
    current.uploadEnvironmentId === uploaded.uploadEnvironmentId &&
    (current.type !== "image" || current.originalUploaded === originalUploaded)
  )
    return current;
  return {
    ...current,
    uploadedAttachmentId: uploaded.uploadedAttachmentId,
    uploadEnvironmentId: uploaded.uploadEnvironmentId,
    ...(current.type === "image" ? { originalUploaded } : {}),
  };
}

export function withoutComposerUploadReference(
  attachment: DraftComposerAttachment,
): DraftComposerAttachment {
  const { uploadedAttachmentId: _id, uploadEnvironmentId: _environment, ...local } = attachment;
  if (local.type !== "image") return local;
  const { originalUploaded: _original, ...image } = local;
  return image;
}
