import { GENERIC_MIME_TYPES } from "./image.ts";

const VIDEO_MIME_TYPE_BY_EXTENSION = new Map([
  ["avi", "video/x-msvideo"],
  ["m4v", "video/mp4"],
  ["mkv", "video/x-matroska"],
  ["mov", "video/quicktime"],
  ["mp4", "video/mp4"],
  ["ogv", "video/ogg"],
  ["webm", "video/webm"],
]);

export const VIDEO_FILE_EXTENSIONS = Object.freeze([...VIDEO_MIME_TYPE_BY_EXTENSION.keys()]);

/**
 * A file's declared type without its parameters. File pickers and MIME tables take TypeScript
 * (`.ts`, `.mts`) for an MPEG transport stream or a 3D model; here it is always text.
 */
export function fileMimeType(file: { readonly name: string; readonly mimeType?: string }): string {
  const mimeType = file.mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return /^(?:video|model)\//.test(mimeType) && /\.[cm]?ts$/i.test(file.name)
    ? "text/plain"
    : mimeType;
}

/** Recognizes videos even when the file picker omitted their MIME type. */
export function videoMimeType(attachment: {
  readonly name: string;
  readonly mimeType: string;
}): string | null {
  const mimeType = fileMimeType(attachment);
  if (mimeType.startsWith("video/")) return mimeType;
  // The name is only evidence when nothing recorded what this is. A definite type already
  // answers the question, and a `.mp4` on a PDF must not override it.
  if (mimeType !== "" && !GENERIC_MIME_TYPES.has(mimeType)) return null;
  const dotIndex = attachment.name.lastIndexOf(".");
  return dotIndex < 0
    ? null
    : (VIDEO_MIME_TYPE_BY_EXTENSION.get(attachment.name.slice(dotIndex + 1).toLowerCase()) ?? null);
}
