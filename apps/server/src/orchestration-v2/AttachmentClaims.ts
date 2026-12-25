import * as FileSystem from "effect/FileSystem";
import {
  ChatAttachmentId,
  getProviderAttachmentLimitError,
  IMAGE_ATTACHMENT_ORIGINAL_MAX_BYTES,
  type ChatAttachment,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  planAttachmentClaim,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import { IMAGE_TYPE_HEADER_BYTES, sniffImageMimeType } from "../imageMime.ts";

export class AttachmentClaimError extends Schema.TaggedError<AttachmentClaimError>()(
  "AttachmentClaimError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export const validateAttachmentLimits = Effect.fn("AttachmentClaims.validateAttachmentLimits")(
  function* (attachments: ReadonlyArray<ChatAttachment>) {
    const error = getProviderAttachmentLimitError(attachments);
    if (error) return yield* new AttachmentClaimError({ message: error });
  },
);

export interface ClaimedAttachments {
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly claimedPaths: ReadonlyArray<string>;
}

export function attachmentIsPendingUpload(attachment: ChatAttachment): boolean {
  return parseThreadSegmentFromAttachmentId(attachment.id) === PENDING_ATTACHMENT_THREAD_SEGMENT;
}

/** Remove partial claims only before dispatch, or after proving they were not accepted. */
export const releaseClaimedAttachments = Effect.fn("AttachmentClaims.releaseClaimedAttachments")(
  function* (claimedPaths: ReadonlyArray<string>) {
    if (claimedPaths.length === 0) return;
    const fileSystem = yield* FileSystem.FileSystem;
    yield* Effect.forEach(claimedPaths, (path) => fileSystem.remove(path).pipe(Effect.ignore), {
      concurrency: 1,
      discard: true,
    }).pipe(Effect.uninterruptible);
  },
);

/** A stored picture's type by its first bytes; null when they are no picture a provider takes. */
const storedImageMimeType = (path: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const file = yield* fileSystem.open(path, { flag: "r" });
    const header = yield* file.readAlloc(IMAGE_TYPE_HEADER_BYTES);
    return Option.isSome(header) ? sniffImageMimeType(header.value) : null;
  }).pipe(
    Effect.scoped,
    Effect.orElseSucceed(() => null),
  );

/**
 * Claims pending uploads into the target thread's attachment store before the
 * command enters the orchestrator: verifies the staged file, copies it under a
 * thread-scoped id, and rewrites the attachment ref. A copy, not a move — the
 * pending file stays behind as the retry source for a failed bootstrap, and
 * the periodic pending sweep reclaims it later. Already-claimed attachments
 * pass through untouched.
 */
export const claimPendingAttachments = Effect.fn("AttachmentClaims.claimPendingAttachments")(
  function* (input: {
    readonly threadId: string;
    readonly attachments: ReadonlyArray<ChatAttachment>;
  }) {
    yield* validateAttachmentLimits(input.attachments);
    if (
      new Set(input.attachments.map((attachment) => attachment.id)).size !==
      input.attachments.length
    ) {
      return yield* new AttachmentClaimError({
        message: "The same attachment is in this message twice. Remove one of them.",
      });
    }
    if (!input.attachments.some(attachmentIsPendingUpload)) {
      return { attachments: input.attachments, claimedPaths: [] } satisfies ClaimedAttachments;
    }
    const serverConfig = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const claimedPaths: string[] = [];
    const attachments = yield* Effect.forEach(
      input.attachments,
      (attachment) =>
        Effect.gen(function* () {
          if (!attachmentIsPendingUpload(attachment)) {
            return attachment;
          }
          const claim = planAttachmentClaim({
            attachmentsDir: serverConfig.attachmentsDir,
            threadId: input.threadId,
            attachmentId: attachment.id,
          });
          if (!claim.ok) {
            return yield* new AttachmentClaimError({
              message: `"${attachment.name}" was not sent: its upload is gone. Attach it again.`,
            });
          }
          const info = yield* fileSystem.stat(claim.currentPath).pipe(
            Effect.mapError(
              (cause) =>
                new AttachmentClaimError({
                  message: `"${attachment.name}" was not sent: its upload is gone. Attach it again.`,
                  cause,
                }),
            ),
          );
          if (Number(info.size) !== attachment.sizeBytes) {
            return yield* new AttachmentClaimError({
              message: `"${attachment.name}" was not sent: it did not arrive whole. Attach it again.`,
            });
          }
          let original =
            attachment.type === "image" && "original" in attachment
              ? attachment.original
              : undefined;
          if (original) {
            if (
              !claim.currentOriginalPath ||
              !claim.finalOriginalPath ||
              original.sizeBytes > IMAGE_ATTACHMENT_ORIGINAL_MAX_BYTES
            ) {
              original = undefined;
            } else {
              const originalInfo = yield* fileSystem
                .stat(claim.currentOriginalPath)
                .pipe(Effect.orElseSucceed(() => null));
              if (originalInfo === null || Number(originalInfo.size) !== original.sizeBytes) {
                original = undefined;
              }
            }
          }
          const declared: ChatAttachment = {
            ...attachment,
            id: ChatAttachmentId.make(claim.finalId),
            mimeType: attachment.mimeType.toLowerCase(),
            ...(attachment.type === "image"
              ? {
                  original,
                  ...(original && "sentSize" in attachment && attachment.sentSize
                    ? { sentSize: attachment.sentSize }
                    : {}),
                }
              : {}),
          };
          const expectedPath = resolveAttachmentPath({
            attachmentsDir: serverConfig.attachmentsDir,
            attachment: declared,
          });
          if (expectedPath !== claim.finalPath) {
            return yield* new AttachmentClaimError({
              message: `"${attachment.name}" was not sent: it is another kind of file than it was named. Attach it again.`,
            });
          }
          // Pictures saved from the web are often a JPEG or WebP named ".png". A model refuses one
          // sent under the wrong type, and with it every later request that carries the chat.
          const imageMimeType =
            attachment.type === "image" ? yield* storedImageMimeType(claim.currentPath) : null;
          const normalized: ChatAttachment =
            imageMimeType === null ? declared : { ...declared, mimeType: imageMimeType };
          const finalPath =
            resolveAttachmentPath({
              attachmentsDir: serverConfig.attachmentsDir,
              attachment: normalized,
            }) ?? claim.finalPath;
          const copyClaimedFile = (source: string, destination: string) =>
            fileSystem.copyFile(source, destination).pipe(
              Effect.mapError(
                (cause) =>
                  new AttachmentClaimError({
                    message: `"${attachment.name}" could not be saved. Check that this computer's disk is not full, then try again.`,
                    cause,
                  }),
              ),
              Effect.uninterruptible,
            );
          // A copy, not a hard link: an agent editing the delivered file must
          // not mutate the retry source. Register each destination before its
          // uninterruptible copy settles so rollback also removes partial files.
          claimedPaths.push(finalPath);
          yield* copyClaimedFile(claim.currentPath, finalPath);
          if (original && claim.currentOriginalPath && claim.finalOriginalPath) {
            claimedPaths.push(claim.finalOriginalPath);
            yield* copyClaimedFile(claim.currentOriginalPath, claim.finalOriginalPath);
          }
          return normalized;
        }),
      { concurrency: 1 },
    ).pipe(Effect.onError(() => releaseClaimedAttachments(claimedPaths)));
    return { attachments, claimedPaths } satisfies ClaimedAttachments;
  },
);
