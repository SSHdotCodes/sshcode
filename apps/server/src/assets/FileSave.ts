/**
 * Saving a file as it is: any kind of file, handed out only as a download.
 *
 * A ticket names one file by its real path, device and inode, so it can never be turned into
 * another one. Who may ask for a ticket is decided where it is made (`ws.ts`).
 */
// @effect-diagnostics nodeBuiltinImport:off
import type * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import type { FileSaveFailure } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { saveFileName } from "@t3tools/shared/saveFileName";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";

import { lstatFilePath, openMediaFile, type OpenMediaFile } from "./MediaFile.ts";

/** Linux virtual filesystems whose entries claim S_IFREG while lying about size or streaming kernel state. */
const LINUX_PSEUDO_FS_MAGICS = new Set([
  0x9fa0, // procfs (/proc)
  0x62656572, // sysfs (/sys)
  0x64626720, // debugfs
  0x74726163, // tracefs
  0x73636673, // securityfs
  0x27e0eb, // cgroup
  0x63677270, // cgroup2
  0x62656570, // configfs
  0xde5e81e4, // efivarfs
  0xcafe4a11, // bpf
]);

/** Long enough for the download to start. A download that runs is not cut off by it. */
export const FILE_SAVE_TICKET_TTL_MS = 2 * 60_000;

/** The address ends the same for every file: the name is in the ticket, and long ones stay short. */
export const FILE_SAVE_URL_NAME = "download";

class FileSaveRefused extends Data.TaggedError("FileSaveRefused")<{
  readonly reason: FileSaveFailure;
}> {}

const errorCode = (cause: unknown): string | undefined => {
  for (let error = cause, depth = 0; depth < 5; depth++) {
    if (typeof error !== "object" || error === null) return undefined;
    if ("code" in error && typeof error.code === "string") return error.code;
    error = "cause" in error ? error.cause : undefined;
  }
  return undefined;
};

/** What the system said about a file, as the reason a person is given. */
const refusedBy = (cause: unknown): FileSaveRefused => {
  const code =
    cause instanceof PlatformError.PlatformError
      ? (errorCode(cause.reason.cause) ??
        (cause.reason._tag === "NotFound" ? "ENOENT" : undefined) ??
        (cause.reason._tag === "PermissionDenied" ? "EACCES" : undefined))
      : errorCode(cause);
  return new FileSaveRefused({
    reason:
      code === "ENOENT" || code === "ENOTDIR"
        ? "missing"
        : code === "EACCES" || code === "EPERM"
          ? "no_permission"
          : "unreadable",
  });
};

/** Opens the file behind `realPath`; with `identity`, only while it is still that same file. */
const openRegularFile = Effect.fnUntraced(function* (
  realPath: string,
  identity?: { readonly device: string; readonly inode: string },
) {
  // Asked first, so a folder, a socket or a device gets its own answer and is never opened.
  const before = yield* lstatFilePath(realPath).pipe(Effect.mapError(refusedBy));
  if (!before.isFile())
    return yield* new FileSaveRefused({ reason: identity ? "changed" : "not_a_file" });
  if ((yield* HostProcess.Platform) === "linux") {
    const fsType = yield* Effect.promise(() =>
      NodeFSP.statfs(realPath).then(
        (info) => info.type,
        () => undefined,
      ),
    );
    if (fsType !== undefined && LINUX_PSEUDO_FS_MAGICS.has(fsType))
      return yield* new FileSaveRefused({ reason: identity ? "changed" : "not_a_file" });
  }
  const file = yield* openMediaFile(realPath, identity).pipe(Effect.mapError(refusedBy));
  if (file === null)
    return yield* new FileSaveRefused({ reason: identity ? "changed" : "unreadable" });
  if (!Number.isSafeInteger(Number(file.info.size)))
    return yield* new FileSaveRefused({ reason: identity ? "changed" : "not_a_file" });
  if (file.info.size === 0n) {
    // Portable fallback for virtual files that report size 0 while yielding bytes or EIO/EINVAL.
    const { bytesRead } = yield* Effect.tryPromise({
      try: () => file.handle.read(Buffer.allocUnsafe(1), 0, 1, 0),
      catch: (cause) => {
        const code = errorCode(cause);
        return code === "EIO" || code === "EINVAL"
          ? new FileSaveRefused({ reason: identity ? "changed" : "not_a_file" })
          : refusedBy(cause);
      },
    });
    if (bytesRead > 0)
      return yield* new FileSaveRefused({ reason: identity ? "changed" : "not_a_file" });
  }
  return file;
});

/** Stable version string for a regular file's bytes and metadata. */
export const fileSaveRevision = (info: NodeFS.BigIntStats) =>
  [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");

/** The one file a new ticket will name. It is opened once, so a refusal comes before the ticket. */
export const inspectFileToSave = Effect.fn("FileSave.inspectFileToSave")(function* (
  requestedPath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = yield* fileSystem.realPath(requestedPath).pipe(Effect.mapError(refusedBy));
  const { info } = yield* openRegularFile(filePath).pipe(Effect.scoped);
  return {
    filePath,
    device: info.dev.toString(),
    inode: info.ino.toString(),
    // What the person clicked, which may be a link to a file of another name.
    fileName: saveFileName(path.basename(path.resolve(requestedPath))),
    fileRevision: fileSaveRevision(info),
  };
});

export interface FileToSave {
  readonly kind: "file-save";
  readonly fileName: string;
  /** The open file, or why it can no longer be handed out. */
  readonly file: OpenMediaFile | FileSaveFailure;
  readonly path: string;
  /** Version at ticket mint time, enforced on ranged resumes so two versions are never stitched. */
  readonly fileRevision?: string;
  /** Minting session id, so an active plaintext save stops if that session is revoked. */
  readonly sessionId?: string;
  /** Minting owner phone key thumbprint, so an active save stops if the phone is removed. */
  readonly trustedOwnerKey?: string;
}

/** Opens what a ticket names. The path is resolved again: a link put in its place leads nowhere. */
export const openFileToSave = Effect.fn("FileSave.openFileToSave")(function* (ticket: {
  readonly filePath: string;
  readonly fileName: string;
  readonly device: string;
  readonly inode: string;
  readonly fileRevision?: string;
  readonly sessionId?: string;
  readonly trustedOwnerKey?: string;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const file = yield* fileSystem.realPath(ticket.filePath).pipe(
    Effect.mapError(refusedBy),
    Effect.flatMap((realPath) =>
      realPath === ticket.filePath
        ? openRegularFile(realPath, ticket)
        : Effect.fail(new FileSaveRefused({ reason: "changed" })),
    ),
    Effect.catchTags({ FileSaveRefused: ({ reason }) => Effect.succeed(reason) }),
  );
  return {
    kind: "file-save",
    fileName: ticket.fileName,
    path: ticket.filePath,
    file,
    ...(ticket.fileRevision !== undefined ? { fileRevision: ticket.fileRevision } : {}),
    ...(ticket.sessionId !== undefined ? { sessionId: ticket.sessionId } : {}),
    ...(ticket.trustedOwnerKey !== undefined ? { trustedOwnerKey: ticket.trustedOwnerKey } : {}),
  } satisfies FileToSave;
});

/** The file's bytes no longer match what the download started with. */
class FileChangedWhileSaving extends Data.TaggedError("FileChangedWhileSaving")<{
  readonly path: string;
  readonly cause?: unknown;
}> {}

const PIECE_BYTES = 256 * 1024;

/** A file that only got longer still starts with the bytes that were sent. */
const kept = (before: NodeFS.BigIntStats, after: NodeFS.BigIntStats) =>
  after.size > before.size || (after.size === before.size && after.mtimeNs === before.mtimeNs);

/**
 * The bytes from `offset` to the size the file had at the start, each piece read when the last one
 * is on its way. It fails, instead of ending, when the file was rewritten or cut short meanwhile.
 * That is checked before the last piece leaves: with it the other side has all it was promised.
 *
 * `reusePieces` reads every piece into the same memory, for a reader that is done with one before
 * it asks for the next. New memory for each piece costs the server's one thread several seconds
 * per gigabyte, mostly in garbage collection, and all other clients wait for that thread.
 */
export const streamFileToSave = (
  path: string,
  { handle }: OpenMediaFile,
  before: NodeFS.BigIntStats,
  offset: number,
  reusePieces: boolean,
) => {
  const size = Number(before.size);
  async function* pieces() {
    let piece: Buffer | undefined;
    for (let at = offset; at < size;) {
      const want = Math.min(PIECE_BYTES, size - at);
      const target = reusePieces
        ? (piece ??= Buffer.allocUnsafeSlow(PIECE_BYTES))
        : Buffer.allocUnsafe(want);
      const { bytesRead } = await handle.read(target, 0, want, at);
      at += bytesRead;
      if (bytesRead === 0 || (at >= size && !kept(before, await handle.stat({ bigint: true }))))
        throw new FileChangedWhileSaving({ path });
      yield target.subarray(0, bytesRead);
      if (!reusePieces || bytesRead < PIECE_BYTES) piece = undefined;
    }
  }
  return Stream.fromAsyncIterable(pieces(), (cause) => new FileChangedWhileSaving({ path, cause }));
};
