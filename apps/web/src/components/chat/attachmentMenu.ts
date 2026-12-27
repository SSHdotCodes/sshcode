import { imageAttachmentOriginalResource } from "@t3tools/client-runtime/image-attachment-size";
import type { ChatFileAttachment, ChatImageAttachment, EnvironmentId } from "@t3tools/contracts";
import type { MouseEvent } from "react";

import { canCopyFile, copyAsset } from "../../lib/copyFile";
import { readLocalApi } from "../../localApi";

/** Copies the attachment as it was sent: a picture that was made smaller for the model, in full. */
export function copyAttachment(
  environmentId: EnvironmentId,
  attachment: ChatImageAttachment | ChatFileAttachment,
): Promise<void> {
  const { id, name, mimeType } = attachment;
  const original = attachment.type === "image" ? imageAttachmentOriginalResource(attachment) : null;
  return original !== null && attachment.type === "image"
    ? copyAsset(environmentId, attachment.original?.name ?? name, original)
    : copyAsset(environmentId, name, {
        _tag: "attachment",
        attachmentId: id,
        fileName: name,
        mimeType,
        disposition: "attachment",
      });
}

/** Right-click on an attachment. Where nobody may copy it, the browser's own menu stays. */
export function showAttachmentMenu(
  event: MouseEvent<HTMLElement>,
  environmentId: EnvironmentId,
  attachment: ChatImageAttachment | ChatFileAttachment,
  actions: { readonly onOpen: () => void; readonly onSave?: () => void },
): void {
  const api = readLocalApi();
  if (!api || !canCopyFile(environmentId)) return;
  event.preventDefault();
  event.stopPropagation();
  const { left, bottom } = event.currentTarget.getBoundingClientRect();
  // The keyboard's menu key has no pointer to open at.
  const position =
    event.clientX === 0 && event.clientY === 0
      ? { x: left, y: bottom }
      : { x: event.clientX, y: event.clientY };
  void api.contextMenu
    .show(
      [
        { id: "open", label: "Open" },
        ...(actions.onSave ? ([{ id: "save", label: "Save file" }] as const) : []),
        { id: "copy-file", label: "Copy file" },
      ],
      position,
    )
    .then((clicked) => {
      if (clicked === "open") actions.onOpen();
      else if (clicked === "save") actions.onSave?.();
      else if (clicked === "copy-file") void copyAttachment(environmentId, attachment);
    });
}
