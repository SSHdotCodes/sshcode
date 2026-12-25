// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { ChatAttachment } from "@t3tools/contracts";
import { htmlRenderFromToolItem, mcpAppFromToolItem } from "@t3tools/shared/toolOutput";

import {
  normalizeAttachmentRelativePath,
  resolveAttachmentRelativePath,
} from "./attachmentPaths.ts";
import { inferImageExtension, SAFE_IMAGE_FILE_EXTENSIONS } from "./imageMime.ts";

const ATTACHMENT_FILENAME_EXTENSIONS = [...SAFE_IMAGE_FILE_EXTENSIONS, ".bin"];
export const ATTACHMENT_ID_THREAD_SEGMENT_MAX_CHARS = 80;
const ATTACHMENT_ID_THREAD_SEGMENT_PATTERN = "[a-z0-9_]+(?:-[a-z0-9_]+)*";
const ATTACHMENT_ID_UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const ATTACHMENT_ID_FILE_EXTENSION_PATTERN = "[a-z0-9]{1,10}";
const ATTACHMENT_ID_PATTERN = new RegExp(
  `^(${ATTACHMENT_ID_THREAD_SEGMENT_PATTERN})-(${ATTACHMENT_ID_UUID_PATTERN})(?:-(${ATTACHMENT_ID_FILE_EXTENSION_PATTERN}))?$`,
  "i",
);

export const PENDING_ATTACHMENT_THREAD_SEGMENT = "pending";
const PENDING_ATTACHMENT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const PARTIAL_UPLOAD_MAX_AGE_MS = 60 * 60 * 1000;

export function toSafeThreadAttachmentSegment(threadId: string): string | null {
  const segment = threadId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gi, "-")
    .replace(/-+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, ATTACHMENT_ID_THREAD_SEGMENT_MAX_CHARS)
    .replace(/[-_]+$/g, "");
  if (segment.length === 0) {
    return null;
  }
  return segment === PENDING_ATTACHMENT_THREAD_SEGMENT ? "_pending" : segment;
}

export function attachmentFileExtension(fileName: string): string {
  const extension = NodePath.extname(fileName).toLowerCase();
  // ".part" is reserved for in-flight uploads; a stored "archive.part" would
  // look stale to sweepStalePendingAttachments and get deleted.
  if (extension === ".part" || !/^\.[a-z0-9]{1,10}$/.test(extension)) {
    return ".bin";
  }
  return extension;
}

function attachmentIdExtensionSuffix(extension: string | undefined): string {
  if (!extension) {
    return "";
  }
  const normalized = extension.replace(/^\./, "").toLowerCase();
  return new RegExp(`^${ATTACHMENT_ID_FILE_EXTENSION_PATTERN}$`).test(normalized)
    ? `-${normalized}`
    : "-bin";
}

export function createPendingAttachmentId(extension?: string): string {
  return `${PENDING_ATTACHMENT_THREAD_SEGMENT}-${NodeCrypto.randomUUID()}${attachmentIdExtensionSuffix(extension)}`;
}

export function parseAttachmentUuid(attachmentId: string): string | null {
  const normalizedId = normalizeAttachmentRelativePath(attachmentId);
  if (!normalizedId || normalizedId.includes("/") || normalizedId.includes(".")) {
    return null;
  }
  return normalizedId.match(ATTACHMENT_ID_PATTERN)?.[2]?.toLowerCase() ?? null;
}

export function parseAttachmentFileExtension(attachmentId: string): string | null {
  const normalizedId = normalizeAttachmentRelativePath(attachmentId);
  if (!normalizedId || normalizedId.includes("/") || normalizedId.includes(".")) {
    return null;
  }
  return normalizedId.match(ATTACHMENT_ID_PATTERN)?.[3]?.toLowerCase() ?? null;
}

export function createAttachmentId(threadId: string, extension?: string): string | null {
  const threadSegment = toSafeThreadAttachmentSegment(threadId);
  if (!threadSegment) {
    return null;
  }
  return `${threadSegment}-${NodeCrypto.randomUUID()}${attachmentIdExtensionSuffix(extension)}`;
}

export function createDeterministicAttachmentId(
  threadId: string,
  stableKey: string,
): string | null {
  const threadSegment = toSafeThreadAttachmentSegment(threadId);
  if (!threadSegment) return null;
  const hash = NodeCrypto.createHash("sha256")
    .update(JSON.stringify([threadId, stableKey]))
    .digest("hex")
    .slice(0, 32);
  const uuid = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20)}`;
  return `${threadSegment}-${uuid}`;
}

/**
 * Stable key for an inline chat attachment. A retry resends the same bytes and
 * keeps its id. Editing a queued message reuses the message id, so the bytes
 * also stop a new image from taking an earlier image's id and file. Clients
 * cache attachment images by id, which relies on ids never changing bytes.
 */
export function chatAttachmentStableKey(
  messageId: string,
  index: number,
  bytes: Uint8Array,
): string {
  const digest = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
  return `${messageId}:${index}:${digest}`;
}

export function parseThreadSegmentFromAttachmentId(attachmentId: string): string | null {
  const normalizedId = normalizeAttachmentRelativePath(attachmentId);
  if (!normalizedId || normalizedId.includes("/") || normalizedId.includes(".")) {
    return null;
  }
  const match = normalizedId.match(ATTACHMENT_ID_PATTERN);
  if (!match) {
    return null;
  }
  return match[1]?.toLowerCase() ?? null;
}

/**
 * Attachments a thread's tool calls published: `html_render` pages and
 * captured MCP App documents. Only ids minted for this thread count, so
 * deleting a fork never removes its source's pages.
 */
export function threadHtmlRenderAttachmentIds(
  threadId: string,
  items: Iterable<{ readonly toolName: string | null | undefined; readonly output?: unknown }>,
) {
  const segment = toSafeThreadAttachmentSegment(threadId);
  if (segment === null) return [];
  return Array.from(items).flatMap((item) => {
    const attachmentId =
      htmlRenderFromToolItem(item)?.attachmentId ?? mcpAppFromToolItem(item)?.attachmentId;
    return attachmentId !== undefined &&
      parseThreadSegmentFromAttachmentId(attachmentId) === segment
      ? [attachmentId]
      : [];
  });
}

/**
 * Pictures shown on a thread's ask_user cards, and files the user added to an answer. As with
 * pages, only ids minted for this thread count, so deleting a fork never removes its source's
 * files.
 */
export function threadQuestionImageAttachmentIds(
  threadId: string,
  items: Iterable<{ readonly questions?: unknown; readonly questionAnswer?: unknown }>,
) {
  const segment = toSafeThreadAttachmentSegment(threadId);
  if (segment === null) return [];
  const ownId = (id: unknown) =>
    typeof id === "string" && parseThreadSegmentFromAttachmentId(id) === segment ? [id] : [];
  const imageId = (holder: unknown) =>
    typeof holder === "object" &&
    holder !== null &&
    "image" in holder &&
    typeof holder.image === "object" &&
    holder.image !== null &&
    "attachmentId" in holder.image
      ? ownId(holder.image.attachmentId)
      : [];
  const answerFileIds = (answer: unknown) =>
    typeof answer === "object" &&
    answer !== null &&
    "attachmentsByQuestionId" in answer &&
    typeof answer.attachmentsByQuestionId === "object" &&
    answer.attachmentsByQuestionId !== null
      ? (Object.values(answer.attachmentsByQuestionId).flat() as unknown[]).flatMap((file) =>
          typeof file === "object" && file !== null && "id" in file ? ownId(file.id) : [],
        )
      : [];
  return Array.from(items).flatMap((item) => [
    ...(Array.isArray(item.questions) ? (item.questions as unknown[]) : []).flatMap((question) => [
      ...imageId(question),
      ...(typeof question === "object" &&
      question !== null &&
      "options" in question &&
      Array.isArray(question.options)
        ? (question.options as unknown[]).flatMap(imageId)
        : []),
    ]),
    ...answerFileIds(item.questionAnswer),
  ]);
}

export type AttachmentStoreFileClassification =
  | { readonly kind: "private" }
  | { readonly kind: "thread"; readonly threadSegment: string }
  | { readonly kind: "unowned" };

/**
 * Classifies a file inside `attachmentsDir` from its path segments below the store root:
 * - `"private"`: transfer/move staging (`.chat-send-*`, `.move-*`), `.part` partials, unclaimed
 *   `pending-<uuid>` uploads, or immutable `picture~*` chat avatars (refused for everyone).
 * - `"thread"`: finalized `<threadSegment>-<uuid>` files (including `.original.<ext>` sidecars),
 *   readable only by chats in that thread's allowed tree.
 * - `"unowned"`: loose or subfolder files with no chat segment (such as staged brief files),
 *   readable by unshared own chats and refused for guest-shared or linked callers.
 */
export function classifyAttachmentStoreRelativeSegments(
  segments: ReadonlyArray<string>,
): AttachmentStoreFileClassification {
  if (segments.length === 0) return { kind: "private" };
  if (
    segments.some((segment) => {
      const lower = segment.toLowerCase();
      return lower.startsWith(".chat-send-") || lower.startsWith(".move-");
    })
  ) {
    return { kind: "private" };
  }
  const fileName = segments[segments.length - 1]!;
  if (fileName.toLowerCase().endsWith(".part")) return { kind: "private" };
  const dot = fileName.indexOf(".");
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  if (isThreadPictureAssetId(stem)) return { kind: "private" };
  const segment = parseThreadSegmentFromAttachmentId(stem);
  if (segment === PENDING_ATTACHMENT_THREAD_SEGMENT) return { kind: "private" };
  if (segment !== null) return { kind: "thread", threadSegment: segment };
  return { kind: "unowned" };
}

/** The owning thread segment of a finalized attachment file name, or null for pending/partial/other files. */
export function parseAttachmentFileThreadSegment(fileName: string): string | null {
  const classified = classifyAttachmentStoreRelativeSegments([fileName]);
  return classified.kind === "thread" ? classified.threadSegment : null;
}

/**
 * A private sibling to write before renaming onto `filePath`, so readers never see half a file.
 * One left behind by a crash is swept like a stale partial upload.
 */
export function partialAttachmentPath(filePath: string): string {
  return `${filePath}.${NodeCrypto.randomUUID()}.part`;
}

/** Null for attachment types this build does not know; callers skip those. */
export function attachmentRelativePath(attachment: ChatAttachment): string | null {
  switch (attachment.type) {
    case "image": {
      const extension = inferImageExtension({
        mimeType: attachment.mimeType,
        fileName: attachment.name,
      });
      return `${attachment.id}${extension}`;
    }
    case "file":
      return `${attachment.id}${attachmentFileExtension(attachment.name)}`;
    default:
      return null;
  }
}

export function resolveAttachmentPath(input: {
  readonly attachmentsDir: string;
  readonly attachment: ChatAttachment;
}): string | null {
  const relativePath = attachmentRelativePath(input.attachment);
  if (!relativePath) {
    return null;
  }
  return resolveAttachmentRelativePath({
    attachmentsDir: input.attachmentsDir,
    relativePath,
  });
}

/** The names a stored attachment's file may have, from its id alone. */
export function attachmentFileNamesById(attachmentId: string): ReadonlyArray<string> {
  const normalizedId = normalizeAttachmentRelativePath(attachmentId);
  if (!normalizedId || normalizedId.includes("/") || normalizedId.includes(".")) return [];
  const named = parseAttachmentFileExtension(normalizedId)?.toLowerCase();
  if (named === undefined)
    return ATTACHMENT_FILENAME_EXTENSIONS.map((extension) => `${normalizedId}${extension}`);
  // Pictures agents attached before Dec 24, 2026 carry their name's extension in the id, while
  // the file has the one of their type.
  const extensions = named === "jpeg" || named === "jfif" ? [named, "jpg"] : [named];
  return extensions.map((extension) => `${normalizedId}.${extension}`);
}

export function resolveAttachmentPathById(input: {
  readonly attachmentsDir: string;
  readonly attachmentId: string;
}): string | null {
  for (const relativePath of attachmentFileNamesById(input.attachmentId)) {
    const filePath = resolveAttachmentRelativePath({
      attachmentsDir: input.attachmentsDir,
      relativePath,
    });
    if (filePath && NodeFS.existsSync(filePath)) return filePath;
  }
  return null;
}

/** The types a picture's untouched original is kept as, beside the smaller one agents get. */
export const ATTACHMENT_ORIGINAL_EXTENSIONS = [".png", ".jpg", ".heic", ".heif"] as const;

export function resolveAttachmentOriginalPathById(input: {
  readonly attachmentsDir: string;
  readonly attachmentId: string;
}): string | null {
  const normalizedId = normalizeAttachmentRelativePath(input.attachmentId);
  if (!normalizedId || normalizedId.includes("/") || normalizedId.includes(".")) return null;
  for (const extension of ATTACHMENT_ORIGINAL_EXTENSIONS) {
    const path = resolveAttachmentRelativePath({
      attachmentsDir: input.attachmentsDir,
      relativePath: `${normalizedId}.original${extension}`,
    });
    if (path && NodeFS.existsSync(path)) return path;
  }
  return null;
}

export type AttachmentClaimPlan =
  | {
      readonly ok: true;
      readonly finalId: string;
      readonly currentPath: string;
      readonly finalPath: string;
      readonly currentOriginalPath: string | null;
      readonly finalOriginalPath: string | null;
    }
  | { readonly ok: false; readonly reason: string };

export function planAttachmentClaim(input: {
  readonly attachmentsDir: string;
  readonly threadId: string;
  readonly attachmentId: string;
}): AttachmentClaimPlan {
  const uuid = parseAttachmentUuid(input.attachmentId);
  const requestedSegment = parseThreadSegmentFromAttachmentId(input.attachmentId);
  if (!uuid || !requestedSegment) {
    return { ok: false, reason: "invalid attachment id" };
  }

  if (!toSafeThreadAttachmentSegment(input.threadId)) {
    return { ok: false, reason: "invalid thread id" };
  }
  if (requestedSegment !== PENDING_ATTACHMENT_THREAD_SEGMENT) {
    return { ok: false, reason: "attachment must be a pending upload" };
  }

  const currentPath = resolveAttachmentPathById({
    attachmentsDir: input.attachmentsDir,
    attachmentId: input.attachmentId,
  });
  if (!currentPath) {
    return { ok: false, reason: "attachment not found (removed or expired)" };
  }
  const fileExtension = parseAttachmentFileExtension(input.attachmentId) ?? undefined;
  const finalId = createAttachmentId(input.threadId, fileExtension);
  if (!finalId) {
    return { ok: false, reason: "failed to create attachment id" };
  }

  const expectedFinalPath = resolveAttachmentRelativePath({
    attachmentsDir: input.attachmentsDir,
    relativePath: `${finalId}${NodePath.extname(currentPath)}`,
  });
  if (!expectedFinalPath) {
    return { ok: false, reason: "failed to resolve attachment path" };
  }
  const currentOriginalPath = resolveAttachmentOriginalPathById(input);
  const finalOriginalPath = currentOriginalPath
    ? resolveAttachmentRelativePath({
        attachmentsDir: input.attachmentsDir,
        relativePath: `${finalId}.original${NodePath.extname(currentOriginalPath)}`,
      })
    : null;
  return {
    ok: true,
    finalId,
    currentPath,
    finalPath: expectedFinalPath,
    currentOriginalPath,
    finalOriginalPath,
  };
}

export function sweepStalePendingAttachments(input: {
  readonly attachmentsDir: string;
  readonly nowMs: number;
}): { readonly deleted: number } {
  let entries: string[];
  try {
    entries = NodeFS.readdirSync(input.attachmentsDir);
  } catch {
    return { deleted: 0 };
  }

  let deleted = 0;
  for (const entry of entries) {
    const isPartial = entry.endsWith(".part");
    if (!isPartial) {
      const attachmentId = parseAttachmentIdFromRelativePath(entry);
      if (
        !attachmentId ||
        parseThreadSegmentFromAttachmentId(attachmentId) !== PENDING_ATTACHMENT_THREAD_SEGMENT
      ) {
        continue;
      }
    }

    const resolved = resolveAttachmentRelativePath({
      attachmentsDir: input.attachmentsDir,
      relativePath: entry,
    });
    if (!resolved) {
      continue;
    }
    try {
      const maxAgeMs = isPartial ? PARTIAL_UPLOAD_MAX_AGE_MS : PENDING_ATTACHMENT_MAX_AGE_MS;
      if (input.nowMs - NodeFS.statSync(resolved).mtimeMs > maxAgeMs) {
        NodeFS.unlinkSync(resolved);
        deleted += 1;
      }
    } catch {
      continue;
    }
  }

  return { deleted };
}

function parseAttachmentIdFromRelativePath(relativePath: string): string | null {
  const normalized = normalizeAttachmentRelativePath(relativePath);
  if (!normalized || normalized.includes("/")) {
    return null;
  }
  const extensionIndex = normalized.lastIndexOf(".");
  if (extensionIndex <= 0) {
    return null;
  }
  const id = normalized.slice(0, extensionIndex).replace(/\.original$/, "");
  return id.length > 0 && !id.includes(".") ? id : null;
}

/** Private immutable picture revisions can't be claimed as provider message attachments. */
export function isThreadPictureAssetId(id: string): boolean {
  const normalized = normalizeAttachmentRelativePath(id);
  return normalized !== null && /^picture~[0-9a-f]{64}~[0-9a-f-]{36}$/i.test(normalized);
}
