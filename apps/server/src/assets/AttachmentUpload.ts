// @effect-diagnostics nodeBuiltinImport:off -- Effect's FileSystem does not report free disk space.
import * as NodeFSP from "node:fs/promises";

import {
  ATTACHMENT_UPLOAD_URL_TTL_MS,
  type AttachmentCreateUploadUrlInput,
  AttachmentUploadSigningKeyError,
  IMAGE_ATTACHMENT_ORIGINAL_MAX_BYTES,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";

import {
  attachmentFileExtension,
  createPendingAttachmentId,
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  resolveAttachmentOriginalPathById,
  resolveAttachmentPathById,
  sweepStalePendingAttachments,
} from "../attachmentStore.ts";
import { resolveAttachmentRelativePath } from "../attachmentPaths.ts";
import {
  base64UrlDecodeUtf8,
  base64UrlEncode,
  signPayload,
  timingSafeEqualBase64Url,
} from "../auth/utils.ts";
import * as E2eRequestSession from "../auth/E2eRequestSession.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { inferImageExtension } from "../imageMime.ts";

export const ATTACHMENT_UPLOAD_ROUTE_PREFIX = "/api/attachments/upload";

// Asset download tokens share this key, but their signed claim kind is different.
const SIGNING_SECRET_NAME = "asset-access-signing-key";
const PENDING_ATTACHMENT_SWEEP_INTERVAL_MS = 15 * 60_000;
/** 1 Mbit/s: a large upload on a slow link may resume for as long as it needs at this rate. */
const SLOWEST_UPLOAD_BYTES_PER_MS = 125;
const lastPendingSweepByDirectory = new Map<string, number>();

const AttachmentUploadClaims = Schema.Struct({
  version: Schema.Literal(1),
  kind: Schema.Literal("attachment-upload"),
  type: Schema.Literals(["image", "file", "original"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("image" as const)),
  ),
  attachmentId: Schema.String,
  /** Per-mint identifier so two upload URLs for the same attachmentId (e.g. originals) never share a `.part` file. */
  uploadId: Schema.optionalKey(Schema.String),
  name: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  expiresAt: Schema.Number,
});
export type AttachmentUploadClaims = typeof AttachmentUploadClaims.Type;

const attachmentUploadClaimsJson = Schema.fromJsonString(AttachmentUploadClaims);
const decodeAttachmentUploadClaims = Schema.decodeUnknownOption(attachmentUploadClaimsJson);
const encodeAttachmentUploadClaims = Schema.encodeSync(attachmentUploadClaimsJson);

function decodeClaims(encodedPayload: string): AttachmentUploadClaims | null {
  try {
    return Option.getOrNull(decodeAttachmentUploadClaims(base64UrlDecodeUtf8(encodedPayload)));
  } catch {
    return null;
  }
}

const loadSigningSecret = Effect.gen(function* () {
  const secretStore = yield* ServerSecretStore.ServerSecretStore;
  return yield* secretStore.getOrCreateRandom(SIGNING_SECRET_NAME, 32);
});

export const issueAttachmentUploadUrl = Effect.fn("AttachmentUpload.issueUrl")(function* (
  input: AttachmentCreateUploadUrlInput,
) {
  const secret = yield* loadSigningSecret.pipe(
    Effect.mapError((cause) => new AttachmentUploadSigningKeyError({ cause })),
  );
  const config = yield* ServerConfig.ServerConfig;
  const nowMs = yield* Clock.currentTimeMillis;
  const previousSweep = lastPendingSweepByDirectory.get(config.attachmentsDir);
  if (
    previousSweep === undefined ||
    nowMs - previousSweep >= PENDING_ATTACHMENT_SWEEP_INTERVAL_MS
  ) {
    lastPendingSweepByDirectory.set(config.attachmentsDir, nowMs);
    const swept = sweepStalePendingAttachments({
      attachmentsDir: config.attachmentsDir,
      nowMs,
    });
    if (swept.deleted > 0) {
      yield* Effect.logInfo("Removed expired attachment uploads.", { deleted: swept.deleted });
    }
  }

  const attachmentType = input.type ?? "image";
  const attachmentId =
    input.type === "original"
      ? input.attachmentId
      : createPendingAttachmentId(
          attachmentType === "file" ? attachmentFileExtension(input.name) : undefined,
        );
  const crypto = yield* Crypto.Crypto;
  const uploadId = yield* crypto.randomUUIDv4().pipe(Effect.orDie);
  const expiresAt =
    nowMs + ATTACHMENT_UPLOAD_URL_TTL_MS + Math.ceil(input.sizeBytes / SLOWEST_UPLOAD_BYTES_PER_MS);
  // Minted inside an end-to-end session: usable only inside one (§8.5).
  const encodedPayload = base64UrlEncode(
    E2eRequestSession.flagPayload(
      encodeAttachmentUploadClaims({
        version: 1,
        kind: "attachment-upload",
        type: attachmentType,
        attachmentId,
        uploadId,
        name: input.name,
        mimeType: input.mimeType,
        sizeBytes: input.sizeBytes,
        expiresAt,
      }),
      yield* E2eRequestSession.isInside,
    ),
  );

  return {
    attachmentId,
    relativeUrl: `${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/${encodedPayload}.${signPayload(encodedPayload, secret)}`,
    expiresAt,
  };
});

export const validateAttachmentUploadToken = Effect.fn("AttachmentUpload.validateToken")(function* (
  token: string,
) {
  const [encodedPayload, signature, unexpectedSegment] = token.split(".");
  if (!encodedPayload || !signature || unexpectedSegment) {
    return null;
  }

  const secret = yield* loadSigningSecret.pipe(
    Effect.tapError((cause) =>
      Effect.logError("Failed to load the attachment upload signing key.", { cause }),
    ),
    Effect.orElseSucceed(() => null),
  );
  if (!secret || !timingSafeEqualBase64Url(signature, signPayload(encodedPayload, secret))) {
    return null;
  }

  const claims = decodeClaims(encodedPayload);
  if (!claims || claims.expiresAt <= (yield* Clock.currentTimeMillis)) {
    return null;
  }
  if (
    E2eRequestSession.isFlagged(base64UrlDecodeUtf8(encodedPayload)) &&
    !(yield* E2eRequestSession.isInside)
  ) {
    return null;
  }
  return claims;
});

const LARGE_UPLOAD_FREE_SPACE_RESERVE_BYTES = 1024 * 1024 * 1024;

/** Disk room held for the large uploads in progress, by attachments directory. */
const largeUploadClaimedBytes = new Map<string, number>();

/**
 * Holds disk room for a large upload until the scope closes, or gives false when there is none.
 * A send copies the upload into its thread, so a file needs its size twice, plus a reserve.
 * What an earlier request of the same upload stored is on the disk already.
 * The check and the claim are one synchronous step, so two requests cannot take the same room.
 */
const reserveLargeUploadSpace = (directory: string, sizeBytes: number, storedBytes: number) => {
  const claimBytes = sizeBytes * 2 - storedBytes;
  const claimedBytes = () => largeUploadClaimedBytes.get(directory) ?? 0;
  return Effect.acquireRelease(
    Effect.suspend(() => {
      const claimedAtSample = claimedBytes();
      return Effect.promise(() =>
        NodeFSP.statfs(directory).then(
          (disk) => disk.bavail * disk.bsize,
          // A file system that does not report free space must not block uploads.
          () => Number.POSITIVE_INFINITY,
        ),
      ).pipe(
        Effect.map((freeBytes) => {
          // An upload that ended during the sample may not show in it, so its claim still counts.
          const claimed = Math.max(claimedAtSample, claimedBytes());
          if (freeBytes < LARGE_UPLOAD_FREE_SPACE_RESERVE_BYTES + claimed + claimBytes) {
            return false;
          }
          largeUploadClaimedBytes.set(directory, claimedBytes() + claimBytes);
          return true;
        }),
      );
    }),
    (reserved) =>
      Effect.sync(() => {
        if (reserved) largeUploadClaimedBytes.set(directory, claimedBytes() - claimBytes);
      }),
  );
};

/** The request writing each resumable upload's partial file, by its path. */
const resumableWriters = new Map<
  string,
  { readonly stop: Deferred.Deferred<void>; readonly stopped: Deferred.Deferred<void> }
>();

/**
 * Makes this request the only writer of a partial file until the scope closes. A client resumes
 * before the server can tell that its old connection is gone, so the older request gives way.
 */
const takeOverPartialUpload = (partPath: string) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const previous = resumableWriters.get(partPath);
      const writer = { stop: yield* Deferred.make<void>(), stopped: yield* Deferred.make<void>() };
      resumableWriters.set(partPath, writer);
      if (previous) {
        yield* Deferred.succeed(previous.stop, undefined);
        yield* Deferred.await(previous.stopped);
      }
      return writer;
    }),
    (writer) =>
      Effect.suspend(() => {
        if (resumableWriters.get(partPath) === writer) resumableWriters.delete(partPath);
        return Deferred.succeed(writer.stopped, undefined);
      }),
  );

const uploadRelativePath = (claims: AttachmentUploadClaims) => {
  const extension =
    claims.type === "file"
      ? attachmentFileExtension(claims.name)
      : inferImageExtension({ mimeType: claims.mimeType, fileName: claims.name });
  return `${claims.attachmentId}${claims.type === "original" ? ".original" : ""}${extension}`;
};

const resumablePartRelativePath = (claims: AttachmentUploadClaims) => {
  const relativePath = uploadRelativePath(claims);
  return claims.uploadId ? `${relativePath}.${claims.uploadId}.part` : `${relativePath}.part`;
};

/** How many bytes of a resumable upload the server holds; the whole size once it is stored. */
export const attachmentUploadReceivedBytes = Effect.fn("AttachmentUpload.receivedBytes")(function* (
  claims: AttachmentUploadClaims,
) {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const sizeOf = (relativePath: string) => {
    const path = resolveAttachmentRelativePath({
      attachmentsDir: config.attachmentsDir,
      relativePath,
    });
    return path === null
      ? Effect.succeed(0)
      : fileSystem.stat(path).pipe(
          Effect.map((info) => Number(info.size)),
          Effect.orElseSucceed(() => 0),
        );
  };
  const relativePath = uploadRelativePath(claims);
  if ((yield* sizeOf(relativePath)) === claims.sizeBytes) return claims.sizeBytes;
  // Only the final file counts as stored. When every byte arrived but the server stopped before
  // the rename, ask for the last byte again so the retry finishes the file.
  return Math.min(yield* sizeOf(resumablePartRelativePath(claims)), claims.sizeBytes - 1);
});

export type StoreAttachmentUploadResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly status: number; readonly detail: string };

/**
 * Stores an upload's bytes. With `offset`, the body holds the bytes from there to the end, and an
 * interrupted request keeps what arrived so the client can send only the rest.
 */
export const storeAttachmentUpload = Effect.fn("AttachmentUpload.store")(function* (
  claims: AttachmentUploadClaims,
  body: Uint8Array | HttpServerRequest.HttpServerRequest["stream"],
  offset?: number,
) {
  if (claims.type === "original" && claims.sizeBytes > IMAGE_ATTACHMENT_ORIGINAL_MAX_BYTES) {
    return { ok: false, status: 413, detail: "Original image exceeds the 50 MB limit." };
  }
  const expectedBytes = claims.sizeBytes - (offset ?? 0);
  if (body instanceof Uint8Array && body.byteLength !== expectedBytes) {
    return {
      ok: false,
      status: 400,
      detail: `Body was ${body.byteLength} bytes, expected ${expectedBytes}.`,
    } satisfies StoreAttachmentUploadResult;
  }

  const config = yield* ServerConfig.ServerConfig;
  const relativePath = uploadRelativePath(claims);
  const finalPath = resolveAttachmentRelativePath({
    attachmentsDir: config.attachmentsDir,
    relativePath,
  });
  const crypto = yield* Crypto.Crypto;
  const partId = yield* crypto.randomUUIDv4().pipe(Effect.orDie);
  const partPath = resolveAttachmentRelativePath({
    attachmentsDir: config.attachmentsDir,
    relativePath:
      offset === undefined ? `${relativePath}.${partId}.part` : resumablePartRelativePath(claims),
  });
  if (!finalPath || !partPath) {
    return { ok: false, status: 500, detail: "This file could not be saved. Attach it again." };
  }

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let receivedBytes = offset ?? 0;
  const bodyStream = (body instanceof Uint8Array ? Stream.make(body) : body).pipe(
    Stream.takeWhile((chunk) => {
      receivedBytes += chunk.byteLength;
      return receivedBytes <= claims.sizeBytes;
    }),
  );
  return yield* Effect.gen(function* () {
    const directory = path.dirname(finalPath);
    // Made first, so a new attachments directory still gets its free space checked.
    yield* fileSystem.makeDirectory(directory, { recursive: true });
    const hasRoom =
      claims.sizeBytes > PROVIDER_SEND_TURN_MAX_FILE_BYTES
        ? reserveLargeUploadSpace(directory, claims.sizeBytes, offset ?? 0)
        : Effect.succeed(true);
    const noRoom = {
      ok: false,
      status: 507,
      detail: "Not enough disk space for this file.",
    } satisfies StoreAttachmentUploadResult;
    if (offset === undefined) {
      if (!(yield* hasRoom)) return noRoom;
      yield* Stream.run(bodyStream, fileSystem.sink(partPath));
    } else {
      const writer = yield* takeOverPartialUpload(partPath);
      // A previous request for this same upload may have already finished and renamed the file
      // while we waited to take over; treat it as complete without creating a stray `.part` file.
      const completedBytes = yield* fileSystem.stat(finalPath).pipe(
        Effect.map((info) => Number(info.size)),
        Effect.orElseSucceed(() => -1),
      );
      if (completedBytes === claims.sizeBytes) {
        return { ok: true } satisfies StoreAttachmentUploadResult;
      }
      if (offset > 0) {
        const heldBytes = yield* fileSystem.stat(partPath).pipe(
          Effect.map((info) => Number(info.size)),
          Effect.orElseSucceed(() => 0),
        );
        if (heldBytes < offset) {
          return {
            ok: false,
            status: 409,
            detail: `The upload continues at byte ${heldBytes}.`,
          } satisfies StoreAttachmentUploadResult;
        }
        yield* fileSystem.truncate(partPath, offset);
      }
      // Asked only now: the older request has given its room back, and its bytes are kept.
      if (!(yield* hasRoom)) return noRoom;
      yield* Stream.run(
        bodyStream.pipe(Stream.interruptWhen(Deferred.await(writer.stop))),
        fileSystem.sink(partPath, { flag: offset === 0 ? "w" : "a" }),
      );
      if (yield* Deferred.isDone(writer.stop)) {
        return {
          ok: false,
          status: 409,
          detail: "The upload was resumed by a newer request.",
        } satisfies StoreAttachmentUploadResult;
      }
    }
    if (receivedBytes !== claims.sizeBytes) {
      if (offset !== undefined && receivedBytes > claims.sizeBytes) {
        yield* fileSystem.remove(partPath, { force: true }).pipe(Effect.orElseSucceed(() => {}));
      }
      return {
        ok: false,
        status: 400,
        detail: `Body was ${receivedBytes} bytes, expected ${claims.sizeBytes}.`,
      } satisfies StoreAttachmentUploadResult;
    }
    // Verify the bytes actually reached disk before renaming, so an interrupted sink can never
    // commit a truncated file as complete.
    const writtenBytes = yield* fileSystem.stat(partPath).pipe(
      Effect.map((info) => Number(info.size)),
      Effect.orElseSucceed(() => -1),
    );
    if (writtenBytes !== claims.sizeBytes) {
      return {
        ok: false,
        status: 400,
        detail: `Stored ${writtenBytes} bytes, expected ${claims.sizeBytes}.`,
      } satisfies StoreAttachmentUploadResult;
    }
    if (claims.type === "original") {
      const attachmentPath = resolveAttachmentPathById({
        attachmentsDir: config.attachmentsDir,
        attachmentId: claims.attachmentId,
      });
      if (!attachmentPath || !(yield* fileSystem.exists(attachmentPath))) {
        return { ok: false, status: 404, detail: "The attachment is no longer available." };
      }
      yield* fileSystem.rename(partPath, finalPath);
      if (!(yield* fileSystem.exists(attachmentPath))) {
        yield* fileSystem.remove(finalPath, { force: true });
        return { ok: false, status: 404, detail: "The attachment is no longer available." };
      }
    } else {
      yield* fileSystem.rename(partPath, finalPath);
    }
    return { ok: true } satisfies StoreAttachmentUploadResult;
  }).pipe(
    Effect.scoped,
    Effect.catch((cause) =>
      Effect.logError("Failed to persist attachment upload.", {
        attachmentId: claims.attachmentId,
        cause,
      }).pipe(
        Effect.as({
          ok: false,
          status: 500,
          detail:
            "This file could not be saved. Check that the disk is not full, then attach it again.",
        } satisfies StoreAttachmentUploadResult),
      ),
    ),
    Effect.ensuring(
      // The next request resumes from a partial file; one nobody resumes is swept later.
      offset === undefined
        ? fileSystem.remove(partPath, { force: true }).pipe(Effect.orElseSucceed(() => undefined))
        : Effect.void,
    ),
  );
});

export const deletePendingAttachment = Effect.fn("AttachmentUpload.deletePending")(function* (
  attachmentId: string,
) {
  if (parseThreadSegmentFromAttachmentId(attachmentId) !== PENDING_ATTACHMENT_THREAD_SEGMENT) {
    return;
  }

  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const partEntries = yield* fileSystem
    .readDirectory(config.attachmentsDir)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const partialPaths = partEntries
    .filter((entry) => entry.startsWith(`${attachmentId}.`) && entry.endsWith(".part"))
    .map((entry) =>
      resolveAttachmentRelativePath({
        attachmentsDir: config.attachmentsDir,
        relativePath: entry,
      }),
    );
  const paths = [
    ...partialPaths,
    resolveAttachmentPathById({ attachmentsDir: config.attachmentsDir, attachmentId }),
    resolveAttachmentOriginalPathById({ attachmentsDir: config.attachmentsDir, attachmentId }),
  ];
  yield* Effect.forEach(
    paths,
    (path) =>
      path === null
        ? Effect.void
        : fileSystem.remove(path, { force: true }).pipe(Effect.orElseSucceed(() => {})),
    { discard: true },
  );
});
