import { GENERIC_MIME_TYPES } from "./image.ts";

interface Attachment {
  readonly type: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

/** Audio formats the Codex localAudio input understands. File pickers often
 * omit the type. WebM can carry either track, even when labelled video/webm. */
export function audioInputKind(file: Attachment): "audio" | "webm" | null {
  if (file.type !== "file" || !file.sizeBytes) return null;
  const extension = /\.([a-z0-9]+)$/i.exec(file.name)?.[1]?.toLowerCase();
  const mime = file.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const unknown = !mime || GENERIC_MIME_TYPES.has(mime);
  if (extension === "webm" && (unknown || mime === "video/webm")) return "webm";
  if (!unknown && !mime.startsWith("audio/") && mime !== "application/ogg") return null;
  return extension && /^(?:mp3|wav|m4a|ogg|webm)$/.test(extension) ? "audio" : null;
}

export function audioInputLabel(
  files: readonly Attachment[],
  listens: boolean | undefined,
): string | null {
  if (!listens) return null;
  let clips = 0;
  for (const file of files) if (audioInputKind(file) === "audio") clips++;
  if (clips === 0) return null;
  return clips === 1 ? "Audio input" : `Audio input · ${clips} clips`;
}
