import {
  streamedFileUploadBytes,
  fileAttachmentTooLargeMessage,
} from "@t3tools/client-runtime/state/attachments";
import {
  isProviderSendTurnSupportedImageMimeType,
  IMAGE_ATTACHMENT_ORIGINAL_MAX_BYTES,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type ChatImageOriginal,
  type EnvironmentId,
  type ImageAttachmentDimensions,
  type PastedTextAttachmentSource,
  type UploadChatImageAttachment,
} from "@t3tools/contracts";
import { originalImageMimeType } from "@t3tools/client-runtime/image-attachment-size";
import type { DocumentPickerResult } from "expo-document-picker";
import { downloadFileName } from "./attachmentDownload";
import { estimateBase64ByteSize } from "./base64";
import {
  COMPOSER_ATTACHMENT_DIRECTORY,
  isAttachmentCacheFile,
  isComposerAttachmentFileRetained,
  resolveOwnedComposerAttachmentFileUri,
} from "./composerAttachmentFiles";
import { GENERIC_MIME_TYPES, imageMimeType } from "@t3tools/shared/image";
import { videoMimeType } from "@t3tools/shared/video";
import { fitComposerImage, renderPhoto } from "./composerImageFit";
import { beginForegroundHandoff } from "./foreground-handoff";
import { uuidv4 } from "./uuid";
import { writeFileAtomically } from "./atomic-file";
import { SerializedAsyncQueue } from "./serialized-async-queue";

export interface DraftComposerImageAttachment extends Omit<UploadChatImageAttachment, "dataUrl"> {
  readonly id: string;
  readonly previewUri: string;
  /** Owned image bytes from a file-backed draft. Current writers still use inline bytes. */
  readonly fileUri?: string;
  /** Inline bytes from current writers and older drafts. */
  readonly dataUrl?: string;
  readonly uploadedAttachmentId?: string;
  readonly uploadEnvironmentId?: EnvironmentId;
  readonly originalFileUri?: string;
  readonly original?: ChatImageOriginal;
  readonly sentSize?: ImageAttachmentDimensions;
  readonly originalUploaded?: boolean;
}

export interface DraftComposerFileAttachment {
  readonly id: string;
  readonly type: "file";
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly fileUri: string;
  readonly source?: PastedTextAttachmentSource;
  readonly uploadedAttachmentId?: string;
  readonly uploadEnvironmentId?: EnvironmentId;
}

export async function createPastedTextComposerAttachment(input: {
  readonly text: string;
  readonly name: string;
  readonly maxBytes: number;
}): Promise<DraftComposerFileAttachment> {
  const bytes = new TextEncoder().encode(input.text).byteLength;
  if (bytes <= 0) {
    throw new Error("Clipboard is empty.");
  }
  if (bytes > input.maxBytes) {
    throw new Error(fileAttachmentTooLargeMessage(input.name, input.maxBytes));
  }

  const { Directory, File, Paths } = await import("expo-file-system");
  const directory = new Directory(Paths.document, COMPOSER_ATTACHMENT_DIRECTORY);
  directory.create({ idempotent: true, intermediates: true });
  const file = new File(directory, `${uuidv4()}-${input.name}`);
  await writeFileAtomically(file, input.text);
  return {
    id: uuidv4(),
    type: "file",
    name: input.name,
    mimeType: "text/plain;charset=utf-8",
    sizeBytes: bytes,
    fileUri: file.uri,
    source: { _tag: "pasted-text" },
  };
}

export type DraftComposerAttachment = DraftComposerImageAttachment | DraftComposerFileAttachment;

/**
 * What the strip above the composer shows: media, and nothing else. A thumbnail is the only
 * way to see a picture or a video, so those always preview there. Everything else reads as
 * its inline chip, which carries the name, the type and the size in the line of prose the
 * file belongs to — a square tile showing a generic document glyph says strictly less.
 *
 * The chip is not optional for a non-media file. Every path that attaches one also writes
 * its reference, so a file with no chip means the draft lost it rather than that the strip
 * should stand in. Which attachments carry a chip is therefore not consulted at all; surfaces
 * whose attachments never get chips (a question answer) pass them to the strip directly
 * instead of through this filter.
 */
export function composerStripAttachments(
  attachments: ReadonlyArray<DraftComposerAttachment>,
): ReadonlyArray<DraftComposerAttachment> {
  return attachments.filter(
    (attachment) => isComposerImageAttachment(attachment) || videoMimeType(attachment) !== null,
  );
}

/**
 * Whether a draft attachment is a picture. The document picker types every pick as a plain
 * file, so the answer comes from the attachment itself rather than from which picker made it.
 */
export function isComposerImageAttachment(
  attachment: DraftComposerAttachment,
): attachment is DraftComposerImageAttachment {
  return attachment.type === "image" || imageMimeType(attachment) !== null;
}

/** Any composer attachment whose bytes live in the app-owned attachment directory. */
export type FileBackedComposerAttachment = DraftComposerAttachment & { readonly fileUri: string };

/** Files have a local copy. Images can have one after a file-backed draft is restored. */
export function isFileBackedComposerAttachment(
  attachment: DraftComposerAttachment,
): attachment is FileBackedComposerAttachment {
  return attachment.fileUri !== undefined;
}

/**
 * The bytes a draft attachment can be previewed from without the server. A picture taken from
 * the photo library or the clipboard owns no file and carries its bytes inline, and its
 * `attachmentId` is a local draft id the server has never seen — so falling back to a remote
 * asset for one only ever fails. Returns undefined when the attachment really is remote-only.
 */
export function composerAttachmentInlineUri(
  attachment: DraftComposerAttachment | undefined,
): string | undefined {
  if (attachment === undefined || isFileBackedComposerAttachment(attachment)) return undefined;
  return attachment.type === "image" ? (attachment.dataUrl ?? attachment.previewUri) : undefined;
}

const OWNED_PASTED_IMAGE_DIRECTORY = "t3-composer-paste";
const ATTACHMENT_COPY_CHUNK_BYTES = 64 * 1024;

export async function persistComposerAttachmentFile(
  uri: string,
  name: string,
  maxBytes?: number,
): Promise<string> {
  const { Directory, File, FileMode, Paths } = await import("expo-file-system");
  const directory = new Directory(Paths.document, COMPOSER_ATTACHMENT_DIRECTORY);
  directory.create({ idempotent: true, intermediates: true });
  const safeName =
    Array.from(name, (character) =>
      character === "/" || character === "\\" || character.charCodeAt(0) < 32 ? "-" : character,
    ).join("") || "file";
  const destination = new File(directory, downloadFileName(`${uuidv4()}-${safeName}`));
  const source = new File(uri);
  const sourceSize = source.size;
  if (
    maxBytes !== undefined &&
    (sourceSize === null || (sourceSize === 0 && uri.startsWith("content:")))
  ) {
    destination.create();
    try {
      const reader = source.open(FileMode.ReadOnly);
      try {
        const writer = destination.open(FileMode.WriteOnly);
        try {
          let copiedBytes = 0;
          while (true) {
            const chunk = await reader.readBytes(
              Math.min(ATTACHMENT_COPY_CHUNK_BYTES, maxBytes - copiedBytes + 1),
            );
            if (chunk.byteLength === 0) {
              break;
            }
            copiedBytes += chunk.byteLength;
            if (copiedBytes > maxBytes) {
              throw new Error(fileAttachmentTooLargeMessage(name, maxBytes));
            }
            await writer.writeBytes(chunk);
          }
        } finally {
          writer.close();
        }
      } finally {
        reader.close();
      }
    } catch (error) {
      if (destination.exists) {
        destination.delete();
      }
      throw error;
    }
    return destination.uri;
  }

  if (maxBytes !== undefined && sourceSize !== null && sourceSize > maxBytes) {
    throw new Error(fileAttachmentTooLargeMessage(name, maxBytes));
  }
  try {
    await source.copy(destination);
  } catch (error) {
    // A failed copy can leave a partial destination file behind with no URI
    // returned to release it later; delete it before surfacing the failure.
    try {
      if (destination.exists) {
        destination.delete();
      }
    } catch (cleanupError) {
      console.warn("[composer-attachments] could not remove a partial copy", cleanupError);
    }
    throw error;
  }
  // An Android content: stream can deliver more bytes than the size it
  // reported before the copy. Validate the persisted copy so an oversized
  // file is never retained under a stale recorded size.
  const copiedSize = destination.size;
  if (maxBytes !== undefined && copiedSize !== null && copiedSize > maxBytes) {
    try {
      if (destination.exists) {
        destination.delete();
      }
    } catch (cleanupError) {
      console.warn("[composer-attachments] could not remove an oversized copy", cleanupError);
    }
    throw new Error(fileAttachmentTooLargeMessage(name, maxBytes));
  }
  return destination.uri;
}

export async function persistComposerImageOriginal(input: {
  readonly name: string;
  readonly mimeType: string;
  readonly width: number;
  readonly height: number;
  readonly uri?: string;
  readonly base64?: string;
}): Promise<{ originalFileUri: string; original: ChatImageOriginal }> {
  const mimeType = originalImageMimeType(input.mimeType);
  if (!mimeType) throw new Error("This image has no savable original.");
  const { Directory, File, Paths } = await import("expo-file-system");
  let fileUri: string | undefined;
  try {
    if (input.uri !== undefined) {
      fileUri = await persistComposerAttachmentFile(
        input.uri,
        input.name,
        IMAGE_ATTACHMENT_ORIGINAL_MAX_BYTES,
      );
    } else {
      if (input.base64 === undefined) throw new Error("The original image has no bytes.");
      const directory = new Directory(Paths.document, COMPOSER_ATTACHMENT_DIRECTORY);
      directory.create({ idempotent: true, intermediates: true });
      const extension = {
        "image/png": "png",
        "image/jpeg": "jpg",
        "image/heic": "heic",
        "image/heif": "heif",
      }[mimeType];
      const file = new File(directory, `${uuidv4()}.${extension}`);
      fileUri = file.uri;
      await writeFileAtomically(file, input.base64, { encoding: "base64" });
    }
    const sizeBytes = new File(fileUri).size;
    if (sizeBytes === null || sizeBytes <= 0 || sizeBytes > IMAGE_ATTACHMENT_ORIGINAL_MAX_BYTES) {
      throw new Error("The original image exceeds the 50 MB limit.");
    }
    return {
      originalFileUri: fileUri,
      original: { name: input.name, mimeType, sizeBytes, width: input.width, height: input.height },
    };
  } catch (error) {
    if (fileUri !== undefined) await removePersistedComposerAttachmentFile(fileUri);
    throw error;
  }
}

export async function removePersistedComposerAttachmentFile(uri: string): Promise<void> {
  try {
    const { File, Paths } = await import("expo-file-system");
    const ownedUri = resolveOwnedComposerAttachmentFileUri(uri, Paths.document.uri);
    if (ownedUri === null || isComposerAttachmentFileRetained(ownedUri)) {
      return;
    }
    const file = new File(ownedUri);
    if (file.exists) {
      file.delete();
    }
  } catch (error) {
    console.warn("[composer-attachments] could not remove local file", error);
  }
}

async function createComposerFileAttachment(input: {
  readonly uri: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number | null;
  readonly maxBytes: number;
}): Promise<DraftComposerFileAttachment> {
  if (input.sizeBytes !== null && input.sizeBytes > input.maxBytes) {
    throw new Error(fileAttachmentTooLargeMessage(input.name, input.maxBytes));
  }
  const { File } = await import("expo-file-system");
  const fileUri = await persistComposerAttachmentFile(input.uri, input.name, input.maxBytes);
  try {
    const sizeBytes = new File(fileUri).size ?? input.sizeBytes ?? 0;
    if (sizeBytes <= 0) {
      throw new Error(`'${input.name}' is empty or could not be read.`);
    }
    if (sizeBytes > input.maxBytes) {
      throw new Error(fileAttachmentTooLargeMessage(input.name, input.maxBytes, sizeBytes));
    }
    return {
      id: uuidv4(),
      type: "file",
      name: input.name,
      mimeType: input.mimeType,
      sizeBytes,
      fileUri,
    };
  } catch (error) {
    await removePersistedComposerAttachmentFile(fileUri);
    throw error;
  }
}

const videoExports = new SerializedAsyncQueue();
const VIDEO_EXPORT_DIRECTORY = "t3-composer-video-exports";
const VIDEO_EXPORT_PRESETS = ["hevc1080", "h264720", "h264480"] as const;

interface ExportedComposerVideo {
  readonly uri: string;
  readonly sizeBytes: number;
  readonly durationSeconds: number;
}

export type ReportComposerVideoCompression = (name: string) => void;

async function removeCachedVideo(uri: string, directoryName: string): Promise<void> {
  try {
    const { Directory, File, Paths } = await import("expo-file-system");
    const directory = new Directory(Paths.cache, directoryName);
    if (isAttachmentCacheFile(uri, directory.uri)) {
      const file = new File(uri);
      if (file.exists) file.delete();
    }
  } catch (error) {
    console.warn("[composer-attachments] could not remove a temporary video", error);
  }
}

export async function createComposerVideoAttachment(input: {
  readonly uri: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number | null;
  readonly maxBytes: number;
  readonly onCompressing?: ReportComposerVideoCompression;
}): Promise<DraftComposerFileAttachment> {
  const { File } = await import("expo-file-system");
  const measuredSize = new File(input.uri).size;
  const sizeBytes =
    measuredSize === null || (measuredSize === 0 && input.uri.startsWith("content:"))
      ? input.sizeBytes
      : measuredSize;
  const maxBytes = streamedFileUploadBytes(input.maxBytes);
  if (sizeBytes === null || sizeBytes <= maxBytes) {
    return createComposerFileAttachment({ ...input, sizeBytes, maxBytes });
  }

  const sizeError = fileAttachmentTooLargeMessage(input.name, maxBytes, sizeBytes);
  const { requireOptionalNativeModule } = await import("expo");
  const native = requireOptionalNativeModule<{
    exportAttachmentVideo?: (
      uri: string,
      preset: (typeof VIDEO_EXPORT_PRESETS)[number],
    ) => Promise<ExportedComposerVideo>;
  }>("T3NativeControls");
  const exportVideo = native?.exportAttachmentVideo;
  if (exportVideo === undefined || !input.uri.startsWith("file:")) {
    throw new Error(sizeError);
  }

  input.onCompressing?.(input.name);
  const endHandoff = beginForegroundHandoff();
  return videoExports
    .run(async () => {
      let longestFittingSeconds = 0;
      for (const preset of VIDEO_EXPORT_PRESETS) {
        let exported: ExportedComposerVideo;
        try {
          exported = await exportVideo(input.uri, preset);
        } catch {
          // HEVC or a particular resolution can be unavailable for this asset or device.
          continue;
        }
        try {
          if (exported.sizeBytes <= maxBytes) {
            return await createComposerFileAttachment({
              uri: exported.uri,
              name: `${input.name.replace(/\.[^.]+$/, "") || "video"}.mp4`,
              mimeType: "video/mp4",
              sizeBytes: exported.sizeBytes,
              maxBytes,
            });
          }
          longestFittingSeconds = Math.max(
            longestFittingSeconds,
            (exported.durationSeconds * maxBytes) / exported.sizeBytes,
          );
        } finally {
          await removeCachedVideo(exported.uri, VIDEO_EXPORT_DIRECTORY);
        }
      }
      if (longestFittingSeconds <= 0) {
        throw new Error(`${sizeError} Could not compress this video.`);
      }
      const useMinutes = longestFittingSeconds >= 120;
      const amount = Math.max(1, Math.floor(longestFittingSeconds / (useMinutes ? 60 : 1)));
      const unit = useMinutes ? "minute" : "second";
      throw new Error(
        `${sizeError} Keep it under about ${amount} ${unit}${amount === 1 ? "" : "s"}.`,
      );
    })
    .finally(endHandoff);
}

/**
 * A picture as the model can take it, whichever way it reached the phone: HEIC becomes a JPEG and
 * a PNG or JPEG is scaled to the longest edge a provider accepts, each keeping its original.
 */
export async function createComposerImageAttachment(input: {
  readonly uri: string;
  readonly name: string;
  readonly mimeType: string | undefined;
}): Promise<DraftComposerImageAttachment> {
  const { uri, name, mimeType } = input;
  // The picker's reported size is a hint, not a measurement: Android content streams can
  // deliver more bytes than they advertise. Only a size read from the file itself decides
  // whether the original bytes are safe to load into JS.
  let sourceBytes: number | null = null;
  try {
    const { File } = await import("expo-file-system");
    sourceBytes = new File(uri).size;
  } catch {
    sourceBytes = null;
  }
  // Originals the provider can read and that fit the cap pass through byte for byte so
  // transparency and animation survive. Everything else (HEIC/HEIF, oversized JPEGs,
  // unmeasurable sources) is rendered to a bounded JPEG off the JS thread.
  const originalMimeType =
    mimeType !== undefined &&
    isProviderSendTurnSupportedImageMimeType(mimeType) &&
    sourceBytes !== null &&
    sourceBytes > 0 &&
    sourceBytes <= PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
      ? mimeType
      : null;

  let image: { base64: string; mimeType: string; name: string; previewUri: string };
  let fitted: Awaited<ReturnType<typeof fitComposerImage>> | undefined;
  let rendered: Awaited<ReturnType<typeof renderPhoto>> | undefined;
  try {
    if (originalMimeType !== null) {
      const { File } = await import("expo-file-system");
      const base64 = await new File(uri).base64();
      fitted = await fitComposerImage({ uri, mimeType: originalMimeType, base64 });
      image = {
        base64: fitted?.base64 ?? base64,
        mimeType: originalMimeType,
        name,
        previewUri: fitted?.uri ?? uri,
      };
    } else {
      rendered = await renderPhoto(uri);
      image = {
        base64: rendered.base64,
        mimeType: "image/jpeg",
        name: /\.jpe?g$/i.test(name) ? name : `${name.replace(/\.[^.]+$/, "")}.jpg`,
        previewUri: rendered.uri,
      };
    }
  } catch (cause) {
    throw new Error(`Failed to read '${name}'.`, { cause });
  }

  const sizeBytes = estimateBase64ByteSize(image.base64);
  if (sizeBytes <= 0 || sizeBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
    throw new Error(`'${name}' exceeds the 10 MB attachment limit.`);
  }

  const transformed = fitted ?? rendered;
  let original: Awaited<ReturnType<typeof persistComposerImageOriginal>> | undefined;
  if (transformed && originalImageMimeType(mimeType ?? "")) {
    try {
      original = await persistComposerImageOriginal({
        uri,
        name,
        mimeType: mimeType ?? "",
        ...transformed.originalSize,
      });
    } catch {
      // The bounded copy is still sendable when the original exceeds the cap.
    }
  }
  return {
    id: uuidv4(),
    type: "image",
    name: image.name,
    mimeType: image.mimeType,
    sizeBytes,
    dataUrl: `data:${image.mimeType};base64,${image.base64}`,
    previewUri: image.previewUri,
    ...original,
    ...(original && transformed ? { sentSize: transformed.size } : {}),
  };
}

/**
 * A picture chosen through Files that no model takes as it is: HEIC, or over the size a picture
 * may have. Null for everything that can be sent unchanged, which stays a file on disk.
 */
async function convertPickedPhoto(file: {
  readonly uri: string;
  readonly name: string;
  readonly mimeType: string;
}): Promise<DraftComposerImageAttachment | null> {
  const sendable = imageMimeType(file);
  const mimeType = sendable ?? heicMimeType(file);
  if (mimeType === null) return null;
  try {
    const image = await createComposerImageAttachment({ ...file, mimeType });
    return image.previewUri === file.uri ? null : image;
  } catch (cause) {
    // The agent still gets a HEIC this phone cannot decode, as a plain file.
    if (sendable === null) return null;
    throw cause;
  }
}

function heicMimeType(file: { readonly name: string; readonly mimeType: string }): string | null {
  if (/^image\/hei[cf]$/i.test(file.mimeType)) return file.mimeType.toLowerCase();
  const extension = /\.(hei[cf])$/i.exec(file.name)?.[1];
  return extension !== undefined && GENERIC_MIME_TYPES.has(file.mimeType.toLowerCase())
    ? `image/${extension.toLowerCase()}`
    : null;
}

export async function pickComposerFiles(input: {
  readonly existingCount: number;
  readonly maxBytes?: number;
  readonly onCompressing?: ReportComposerVideoCompression;
}): Promise<{
  readonly files: ReadonlyArray<DraftComposerAttachment>;
  readonly error: string | null;
}> {
  const remainingSlots = PROVIDER_SEND_TURN_MAX_ATTACHMENTS - input.existingCount;
  if (remainingSlots <= 0) {
    return {
      files: [],
      error: `You can attach up to ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} files per message.`,
    };
  }

  const { getDocumentAsync } = await import("expo-document-picker");
  const endHandoff = beginForegroundHandoff();
  let result: DocumentPickerResult;
  try {
    // File providers may expose a URI that FileSystem cannot read directly.
    // Import a readable cache copy before persisting the draft's owned file.
    result = await getDocumentAsync({ multiple: true, copyToCacheDirectory: true });
  } catch (cause) {
    return {
      files: [],
      error: cause instanceof Error ? cause.message : "Could not open the file picker.",
    };
  } finally {
    endHandoff();
  }
  if (result.canceled) {
    return { files: [], error: null };
  }

  const maxBytes = streamedFileUploadBytes(input.maxBytes ?? PROVIDER_SEND_TURN_MAX_FILE_BYTES);
  const attachments: DraftComposerAttachment[] = [];
  let error: string | null = null;
  let exceededAttachmentLimit = false;
  for (const file of result.assets) {
    // A SAF/document picker can hand back a blank display name; the wire
    // contract rejects empty names at send time, so fall back before the name
    // reaches storage, errors, or the attachment itself.
    const name = file.name.trim().length > 0 ? file.name : "file";
    const mimeType = file.mimeType || "application/octet-stream";
    const video = videoMimeType({ name, mimeType });
    try {
      if (attachments.length >= remainingSlots) {
        exceededAttachmentLimit = true;
        continue;
      }
      const photo = await convertPickedPhoto({ uri: file.uri, name, mimeType });
      if (photo !== null) {
        attachments.push(photo);
        continue;
      }
      attachments.push(
        await (video ? createComposerVideoAttachment : createComposerFileAttachment)({
          uri: file.uri,
          name,
          mimeType: video ?? mimeType,
          sizeBytes: file.size ?? null,
          maxBytes,
          onCompressing: input.onCompressing,
        }),
      );
    } catch (cause) {
      error = cause instanceof Error ? cause.message : `Could not read '${name}'.`;
    } finally {
      if (video) await removeCachedVideo(file.uri, "DocumentPicker");
    }
  }
  if (exceededAttachmentLimit) {
    error = `You can attach up to ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} files per message.`;
  }
  return { files: attachments, error };
}

async function loadImagePicker() {
  try {
    return await import("expo-image-picker");
  } catch (error) {
    throw new Error("The photo library is unavailable right now.", { cause: error });
  }
}

async function loadClipboard() {
  try {
    return await import("expo-clipboard");
  } catch (error) {
    throw new Error("Clipboard paste is unavailable right now.", { cause: error });
  }
}

export async function pickComposerImages(input: { readonly existingCount: number }): Promise<{
  readonly images: ReadonlyArray<DraftComposerImageAttachment>;
  readonly error: string | null;
}> {
  const result = await pickComposerMedia(input);
  return {
    images: result.attachments.filter((attachment) => attachment.type === "image"),
    error: result.error,
  };
}

export type ComposerMediaSource = "library" | "camera";

/** Videos use file uploads; omit maxVideoBytes for image-only destinations. */
export async function pickComposerMedia(input: {
  readonly existingCount: number;
  readonly source?: ComposerMediaSource;
  readonly maxVideoBytes?: number;
  readonly onCompressing?: ReportComposerVideoCompression;
}): Promise<{
  readonly attachments: ReadonlyArray<DraftComposerAttachment>;
  readonly error: string | null;
}> {
  const remainingSlots = PROVIDER_SEND_TURN_MAX_ATTACHMENTS - input.existingCount;
  if (remainingSlots <= 0) {
    return {
      attachments: [],
      error: `You can attach up to ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} attachments per message.`,
    };
  }

  let imagePicker: Awaited<ReturnType<typeof loadImagePicker>>;
  try {
    imagePicker = await loadImagePicker();
  } catch (error) {
    return {
      attachments: [],
      error: error instanceof Error ? error.message : "The photo library is unavailable right now.",
    };
  }

  // The picker covers the Android activity, which reports the app as
  // backgrounded; the guard keeps background-triggered restarts away mid-pick.
  const endHandoff = beginForegroundHandoff();
  let result: Awaited<ReturnType<typeof imagePicker.launchImageLibraryAsync>>;
  try {
    if (input.source === "camera") {
      const permission = await imagePicker.requestCameraPermissionsAsync();
      if (!permission.granted) {
        return {
          attachments: [],
          error: permission.canAskAgain
            ? "Camera access is needed to take a photo. Try again and allow camera access."
            : "Allow camera access in Settings to take a photo.",
        };
      }
      result = await imagePicker.launchCameraAsync({
        mediaTypes: ["images"],
        base64: false,
        quality: 1,
      });
    } else {
      result = await imagePicker.launchImageLibraryAsync({
        mediaTypes: input.maxVideoBytes === undefined ? ["images"] : ["images", "videos"],
        allowsMultipleSelection: true,
        selectionLimit: remainingSlots,
        // Bytes stay in the picker's file until we know how much of them we need. Asking for
        // base64 here made iOS decode and re-encode every camera photo at full resolution and
        // hand JS a 10 MB+ string, which stalled the composer for seconds.
        base64: false,
        quality: 1,
        ...(input.maxVideoBytes !== undefined
          ? {
              // Automatic can hand back a larger H.264 copy of an HEVC recording.
              // HEIC photos from the same picker already take the JPEG rendering path below.
              preferredAssetRepresentationMode:
                imagePicker.UIImagePickerPreferredAssetRepresentationMode.Current,
            }
          : {}),
        shouldDownloadFromNetwork: true,
      });
    }
  } catch (error) {
    return {
      attachments: [],
      error:
        error instanceof Error
          ? error.message
          : input.source === "camera"
            ? "Could not open the camera. Try attaching a photo from your library."
            : "Could not open the photo library.",
    };
  } finally {
    endHandoff();
  }

  if (result.canceled) {
    return {
      attachments: [],
      error: null,
    };
  }

  const attachments: DraftComposerAttachment[] = [];
  let error: string | null = null;

  for (const asset of result.assets) {
    const mimeType = asset.mimeType?.toLowerCase();
    const isVideo = asset.type === "video" || mimeType?.startsWith("video/");
    if (attachments.length >= remainingSlots) {
      error = `You can attach up to ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} attachments per message.`;
      if (isVideo) await removeCachedVideo(asset.uri, "ImagePicker");
      continue;
    }
    if (isVideo) {
      try {
        if (input.maxVideoBytes === undefined) {
          error = "Video attachments are unavailable here.";
          continue;
        }
        const { File } = await import("expo-file-system");
        const file = new File(asset.uri);
        const name = asset.fileName?.trim() || file.name || "video";
        attachments.push(
          await createComposerVideoAttachment({
            uri: asset.uri,
            name,
            mimeType:
              videoMimeType({ name, mimeType: mimeType ?? file.type }) ??
              "application/octet-stream",
            sizeBytes: asset.fileSize ?? null,
            maxBytes: input.maxVideoBytes,
            onCompressing: input.onCompressing,
          }),
        );
      } catch (cause) {
        error =
          cause instanceof Error ? cause.message : `Could not read '${asset.fileName ?? "video"}'.`;
      } finally {
        await removeCachedVideo(asset.uri, "ImagePicker");
      }
      continue;
    }
    if (asset.type !== "image" && !mimeType?.startsWith("image/")) {
      error = `Unsupported file type for '${asset.fileName ?? "image"}'.`;
      continue;
    }

    try {
      attachments.push(
        await createComposerImageAttachment({
          uri: asset.uri,
          name: asset.fileName?.trim() || "image",
          mimeType,
        }),
      );
    } catch (cause) {
      error = cause instanceof Error ? cause.message : "Could not read the image.";
    }
  }

  return {
    attachments,
    error,
  };
}

/** Clipboard images take priority over their alternate text representation. */
export async function pasteComposerClipboard(input: { readonly existingCount: number }): Promise<
  | {
      readonly images: ReadonlyArray<DraftComposerImageAttachment>;
      readonly text: null;
      readonly error: string | null;
    }
  | {
      readonly images: readonly [];
      readonly text: string;
      readonly error: null;
    }
> {
  let clipboard: Awaited<ReturnType<typeof loadClipboard>>;
  try {
    clipboard = await loadClipboard();
  } catch (error) {
    return {
      images: [],
      text: null,
      error: error instanceof Error ? error.message : "Clipboard paste is unavailable right now.",
    };
  }

  const remainingSlots = PROVIDER_SEND_TURN_MAX_ATTACHMENTS - input.existingCount;

  if (await clipboard.hasImageAsync()) {
    if (remainingSlots <= 0) {
      return {
        images: [],
        text: null,
        error: `You can attach up to ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} images per message.`,
      };
    }
    const image = await clipboard.getImageAsync({ format: "png" });
    if (!image) {
      return {
        images: [],
        text: null,
        error: "Clipboard image is unavailable.",
      };
    }

    const pastedBase64 = image.data.split(",")[1] ?? "";
    const fitted = await fitComposerImage({
      uri: image.data,
      mimeType: "image/png",
      base64: pastedBase64,
    });
    const base64 = fitted?.base64 ?? pastedBase64;
    const dataUrl = fitted ? `data:image/png;base64,${base64}` : image.data;
    const sizeBytes = estimateBase64ByteSize(base64);
    if (sizeBytes <= 0 || sizeBytes > PROVIDER_SEND_TURN_MAX_IMAGE_BYTES) {
      return {
        images: [],
        text: null,
        error: "Clipboard image exceeds the 10 MB attachment limit.",
      };
    }

    let original: Awaited<ReturnType<typeof persistComposerImageOriginal>> | undefined;
    if (fitted) {
      try {
        original = await persistComposerImageOriginal({
          base64: pastedBase64,
          name: "pasted-image.png",
          mimeType: "image/png",
          ...fitted.originalSize,
        });
      } catch {
        // Keep the bounded paste when its original is too large to save.
      }
    }
    return {
      images: [
        {
          id: uuidv4(),
          type: "image",
          name: "pasted-image.png",
          mimeType: "image/png",
          sizeBytes,
          dataUrl,
          previewUri: dataUrl,
          ...original,
          ...(original && fitted ? { sentSize: fitted.size } : {}),
        },
      ],
      text: null,
      error: null,
    };
  }

  if (await clipboard.hasStringAsync()) {
    const text = await clipboard.getStringAsync();
    return {
      images: [],
      ...(text.length > 0 ? { text, error: null } : { text: null, error: "Clipboard is empty." }),
    };
  }

  return {
    images: [],
    text: null,
    error: "Clipboard does not contain pasteable text or image content.",
  };
}

function mimeTypeFromUri(uri: string): string {
  const ext = uri.split(".").pop()?.toLowerCase();
  switch (ext) {
    case "png":
      return "image/png";
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "heic":
      return "image/heic";
    default:
      return "image/png";
  }
}

export function isOwnedPastedImageUri(uri: string): boolean {
  try {
    const url = new URL(uri);
    if (url.protocol !== "file:") {
      return false;
    }
    const segments = url.pathname.split("/").filter(Boolean);
    return segments.at(-2) === OWNED_PASTED_IMAGE_DIRECTORY;
  } catch {
    return false;
  }
}

/** Leave out existingCount when the draft store caps after its duplicate check. */
export async function convertPastedImagesToAttachments(input: {
  readonly uris: ReadonlyArray<string>;
  readonly existingCount?: number;
}): Promise<ReadonlyArray<DraftComposerImageAttachment>> {
  const { File } = await import("expo-file-system");
  const remainingSlots =
    input.existingCount === undefined
      ? Number.POSITIVE_INFINITY
      : PROVIDER_SEND_TURN_MAX_ATTACHMENTS - input.existingCount;
  const results: DraftComposerImageAttachment[] = [];

  for (const [index, uri] of input.uris.entries()) {
    const ownedTemporaryFile = isOwnedPastedImageUri(uri);
    try {
      if (index >= Math.max(0, remainingSlots)) {
        continue;
      }
      // Android pastes a content:// address, which says nothing about the kind of picture.
      const type = new File(uri).type;
      const mimeType = type?.startsWith("image/") ? type : mimeTypeFromUri(uri);
      const image = await createComposerImageAttachment({
        uri,
        name: `pasted-image.${mimeType.split("/")[1] ?? "png"}`,
        mimeType,
      });
      results.push(
        ownedTemporaryFile ? { ...image, previewUri: image.dataUrl ?? image.previewUri } : image,
      );
    } catch (error) {
      console.warn("Failed to read pasted image", uri, error);
    } finally {
      if (ownedTemporaryFile) {
        try {
          const file = new File(uri);
          if (file.exists) {
            file.delete();
          }
        } catch (error) {
          console.warn("Failed to remove temporary pasted image", uri, error);
        }
      }
    }
  }

  return results;
}
