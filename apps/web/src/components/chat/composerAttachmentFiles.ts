import {
  type ClipboardFile,
  type EnvironmentId,
  isProviderSendTurnSupportedImageMimeType,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts";
import {
  fileAttachmentTooLargeMessage,
  streamedFileUploadBytes,
} from "@t3tools/client-runtime/state/attachments";

import { GENERIC_MIME_TYPES, imageMimeType } from "@t3tools/shared/image";
import type { ComposerFileAttachment, ComposerImageAttachment } from "../../composerDraftStore";
import {
  dataUrlToFile,
  isHeicImageFile,
  MAX_COMPRESSIBLE_SOURCE_BYTES,
} from "../../lib/imageCompression";
import { isVideoAttachment, videoMimeType } from "../../types";

type ComposerAttachmentFileKind = "image" | "file";

interface FileAttachmentCapabilityState {
  readonly attachmentUploadsCapabilityKnown: boolean;
  readonly supportsAttachmentUploads: boolean;
  readonly maxFileAttachmentBytes: number | null;
}

/**
 * Some sources (drags from other apps, files piped through a shell) hand over
 * a `File` with an empty or generic MIME type. Maps the extension to a
 * provider-supported image type so a plain `photo.jpg` still lands on the
 * image path; anything unrecognized stays a generic file.
 */
export function inferImageMimeTypeFromName(name: string): string | null {
  const dotIndex = name.lastIndexOf(".");
  if (dotIndex <= 0) {
    return null;
  }
  return imageMimeType({ name, mimeType: "" });
}

function inferImageMimeTypeForUnknownFile(file: Pick<File, "name" | "type">): string | null {
  const mimeType = file.type.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (mimeType === "image/jpg") return "image/jpeg";
  if (mimeType !== "" && !GENERIC_MIME_TYPES.has(mimeType)) {
    return null;
  }
  return inferImageMimeTypeFromName(file.name);
}

/** Give extension-recognized images a concrete type before compression. */
export function normalizeComposerImageFileMimeType(file: File): File {
  const inferredMimeType = inferImageMimeTypeForUnknownFile(file);
  if (!inferredMimeType) {
    return file;
  }
  return new File([file], file.name, {
    type: inferredMimeType,
    lastModified: file.lastModified,
  });
}

/**
 * A picture no model takes (SVG, TIFF, AVIF), or too big to be made smaller here, goes along as a
 * plain file the agent can open.
 */
export function classifyComposerAttachmentFile(
  file: Pick<File, "name" | "type"> & { readonly size?: number },
): ComposerAttachmentFileKind {
  if (file.size !== undefined && file.size > MAX_COMPRESSIBLE_SOURCE_BYTES) return "file";
  if (isHeicImageFile(file)) {
    return "image";
  }
  if (inferImageMimeTypeForUnknownFile(file)) {
    return "image";
  }
  return isProviderSendTurnSupportedImageMimeType(file.type) ? "image" : "file";
}

export function isPreviewableComposerVideo(
  file: ComposerFileAttachment,
  environmentId: EnvironmentId,
): boolean {
  return (
    isVideoAttachment(file) &&
    (file.file !== null ||
      (file.uploadedAttachmentId !== undefined && file.uploadEnvironmentId === environmentId))
  );
}

/** Non-media files without an inline reference still need the legacy attachment row. */
export function composerOtherFilesForPresentation(
  files: ReadonlyArray<ComposerFileAttachment>,
  environmentId: EnvironmentId,
  inlineFileIds: ReadonlySet<string>,
): ComposerFileAttachment[] {
  return files.filter(
    (file) => !isPreviewableComposerVideo(file, environmentId) && !inlineFileIds.has(file.id),
  );
}

/** The type a plain file is sent with. Only pictures a model gets count as one for its limits. */
export function composerFileMimeType(file: Pick<File, "name" | "type">): string {
  return (
    videoMimeType({ name: file.name, mimeType: file.type }) ??
    (file.type && !isProviderSendTurnSupportedImageMimeType(file.type)
      ? file.type
      : "application/octet-stream")
  );
}

/** Byte limit for adding a generic file to the local composer draft. */
export function fileAttachmentStagingLimit(input: FileAttachmentCapabilityState): number | null {
  if (!input.attachmentUploadsCapabilityKnown) {
    return PROVIDER_SEND_TURN_MAX_FILE_BYTES;
  }
  if (!input.supportsAttachmentUploads || input.maxFileAttachmentBytes === null) {
    return null;
  }
  return streamedFileUploadBytes(input.maxFileAttachmentBytes);
}

/** Why retained generic files cannot send with the current server config. */
export function fileAttachmentCapabilityBlockReason(
  input: FileAttachmentCapabilityState & {
    readonly files: ReadonlyArray<{ readonly name: string; readonly sizeBytes: number }>;
  },
): string | null {
  if (input.files.length === 0) {
    return null;
  }
  if (!input.attachmentUploadsCapabilityKnown) {
    return "Waiting for the server before file attachments can send";
  }
  const maxFileAttachmentBytes = fileAttachmentStagingLimit(input);
  if (maxFileAttachmentBytes === null) {
    return "This server does not accept file attachments right now. Remove the files to send.";
  }
  const oversizedFile = input.files.find((file) => file.sizeBytes > maxFileAttachmentBytes);
  if (oversizedFile) {
    return fileAttachmentTooLargeMessage(oversizedFile.name, maxFileAttachmentBytes);
  }
  return null;
}

/**
 * When `capabilities.attachmentUploads` flips off (reconnect, version skew),
 * tear down only uploads that have not been persisted onto a draft file.
 * Once `uploadedAttachmentId` is stamped, the draft references that server
 * copy after reload even if its local `File` is still available in memory.
 * Explicit attachment removal releases persisted uploads through
 * `releaseDraftAttachment`.
 */
export function attachmentsToReleaseOnUploadCapabilityLoss(
  attachments: ReadonlyArray<ComposerImageAttachment | ComposerFileAttachment>,
): Array<ComposerImageAttachment | ComposerFileAttachment> {
  return attachments.filter(
    (attachment) => !(attachment.type === "file" && attachment.uploadedAttachmentId !== undefined),
  );
}

/**
 * Whether a paste's files should be claimed as composer attachments instead of
 * falling through to the default text paste. Deliberately no capacity or
 * pending-plan-question gate here: `addComposerAttachments` owns those limits
 * and reports them, while a gate at this layer would swallow the paste with no
 * feedback.
 */
/**
 * Chromium pastes a file copied in Finder as its icon. When the desktop app can
 * read the copied files, attach those instead; any other paste keeps its files.
 * With `linkTooLarge` (the chat runs on this Mac), files over the limit come
 * back as paths to link where they are rather than as an error.
 */
export async function resolvePastedComposerFiles(
  files: ReadonlyArray<File>,
  readClipboardFiles: (() => Promise<ReadonlyArray<ClipboardFile>>) | undefined,
  linkTooLarge = false,
): Promise<{
  readonly files: Array<File | { path: string }>;
  /** Of everything copied, also what is too large to paste. */
  readonly names: ReadonlyArray<string>;
  readonly error: string | null;
}> {
  const copied = (await readClipboardFiles?.().catch(() => [])) ?? [];
  if (copied.length === 0) {
    return { files: [...files], names: files.map((file) => file.name), error: null };
  }
  const result: Array<File | { path: string }> = [];
  let error: string | null = null;
  for (const file of copied) {
    if (file.data !== null) result.push(new File([file.data as BlobPart], file.name));
    else if (linkTooLarge && file.path) result.push({ path: file.path });
    else error ??= `'${file.name}' is too large to paste. Drag it into the message instead.`;
  }
  return { files: result, names: copied.map((file) => file.name), error };
}

function isImageAttachmentFile(file: Pick<File, "name" | "type">): boolean {
  return (
    file.type.toLowerCase().startsWith("image/") || classifyComposerAttachmentFile(file) === "image"
  );
}

/** Web pages embed blanks for pictures still to load, and little icons. Neither is a picture. */
const SMALLEST_EMBEDDED_PICTURE_BYTES = 2_048;

/** Safari may give Chromium only HTML and text for a selection with pictures.
 * Read just the bytes on the clipboard. Never load a page's links or local files. */
export function embeddedClipboardPictures(html: string): File[] {
  if (!/data:image\//i.test(html)) return [];
  const template = document.createElement("template");
  template.innerHTML = html;
  const files: File[] = [];
  for (const image of template.content.querySelectorAll("img[src]")) {
    const source = image.getAttribute("src")?.trim() ?? "";
    const mime = /^data:(image\/[a-z]+);base64,/i.exec(source)?.[1]?.toLowerCase();
    if (!mime || !isProviderSendTurnSupportedImageMimeType(mime)) continue;
    const name = `image${files.length ? `-${files.length + 1}` : ""}.${mime.slice(6)}`;
    try {
      const file = dataUrlToFile(source, name, mime);
      if (file.size >= SMALLEST_EMBEDDED_PICTURE_BYTES) files.push(file);
    } catch {
      // A malformed picture must not cost the rest of the selection.
    }
    // Leave one over the limit for the normal attachment error.
    if (files.length > PROVIDER_SEND_TURN_MAX_ATTACHMENTS) break;
  }
  return files;
}

/** Whether copied HTML is tables and nothing else: no words around them, no pictures in them. */
function holdsOnlyTables(html: string): boolean {
  if (/<(?:img|picture|video|svg|object|v:imagedata)\b/i.test(html)) return false;
  const body = html.replace(
    /<!--[\s\S]*?-->|<(head|style|script|title)\b[\s\S]*?<\/\1\s*>|<![^>]*>/gi,
    "",
  );
  const hasWords = (text: string) => text.replaceAll(/&nbsp;|&#160;/gi, "").trim() !== "";
  let depth = 0;
  let from = 0;
  let sawTable = false;
  for (const tag of body.matchAll(/<(\/?)([a-z][\w:-]*)[^>]*>/gi)) {
    if (depth === 0 && hasWords(body.slice(from, tag.index))) return false;
    from = tag.index + tag[0].length;
    if (tag[2]!.toLowerCase() !== "table") continue;
    sawTable = true;
    depth = Math.max(0, depth + (tag[1] ? -1 : 1));
  }
  return sawTable && !hasWords(body.slice(from));
}

/** Rows of cells as spreadsheets write them: the same number of tabs in every line. */
function isTabSeparated(text: string): boolean {
  const tabs = text
    .replace(/(?:\r\n?|\n)+$/, "")
    .split(/\r\n?|\n/)
    .map((line) => line.split("\t").length - 1);
  return tabs[0]! > 0 && tabs.every((count) => count === tabs[0]);
}

/**
 * Spreadsheets (Excel, Numbers, Google Sheets) add a picture of the cells they copy. The cells are
 * what belongs in the message, so that picture is left out. A page or a Word document with a table
 * and pictures of its own is no such copy.
 */
function isSpreadsheetTableClipboard(input: {
  readonly files: ReadonlyArray<File>;
  readonly plainText: string;
  readonly html?: string;
}): boolean {
  const [file, ...more] = input.files;
  if (!file || more.length > 0 || !isImageAttachmentFile(file)) return false;
  if (input.plainText.trim() === "") return false;
  return input.html ? holdsOnlyTables(input.html) : isTabSeparated(input.plainText);
}

/**
 * True when a clipboard holding pasted files also carries real accompanying prose (not just the
 * files' own names or a lone image URL) that should stay in the message alongside the attachment.
 */
export function shouldPreserveTextWithPastedFiles(
  fileNames: ReadonlyArray<string>,
  plainText: string,
): boolean {
  const trimmed = plainText.trim();
  if (trimmed.length === 0) return false;
  if (/^(?:https?|file):\/\/\S+$/i.test(trimmed)) return false;
  return !onlyNamesFiles(fileNames, plainText);
}

function onlyNamesFiles(fileNames: ReadonlyArray<string>, plainText: string): boolean {
  // Finder parts the names with a bare CR, and leaves out an ending it is told to hide.
  const names = new Set(
    fileNames.flatMap((name) => {
      const composed = name.normalize("NFC");
      return [composed, composed.replace(/(?<=.)\.[^.]*$/, "")];
    }),
  );
  return plainText
    .split(/\r\n?|\n/)
    .map((line) => line.trim().normalize("NFC"))
    .every((line) => line === "" || names.has(line));
}

/**
 * A photo copied on the phone comes to the Mac only when somebody pastes it. Until it is there the
 * clipboard holds a picture without bytes: an item with no file, or an empty file.
 */
export function clipboardPictureNotReady(transfer: DataTransfer): boolean {
  if (transfer.types.some((type) => type !== "Files")) return false;
  const files = Array.from(transfer.files);
  if (files.length > 0) {
    return files.every(
      (file) => file.size === 0 && classifyComposerAttachmentFile(file) === "image",
    );
  }
  return Array.from(transfer.items ?? []).some(
    (item) => item.kind === "file" && item.type.toLowerCase().startsWith("image/"),
  );
}

export function shouldHandleComposerAttachmentPaste(input: {
  readonly files: ReadonlyArray<File>;
  readonly plainText: string;
  readonly html?: string;
  readonly bypassAutoAttachment?: boolean;
}): boolean {
  if (input.bypassAutoAttachment && input.plainText.length > 0) return false;
  if (isSpreadsheetTableClipboard(input)) return false;
  if (input.files.some((file) => isImageAttachmentFile(file))) {
    return true;
  }

  if (input.plainText.length > 0) {
    return (
      input.plainText.trim() !== "" &&
      onlyNamesFiles(
        input.files.map((file) => file.name),
        input.plainText,
      )
    );
  }

  return input.files.some((file) => classifyComposerAttachmentFile(file) === "file");
}
