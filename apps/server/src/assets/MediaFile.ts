// @effect-diagnostics nodeBuiltinImport:off - FileSystem lacks bounded directory iteration and no-follow opens.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeStream from "@effect/platform-node/NodeStream";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { diskFiles, namesArchive } from "../workspace/diskFiles.ts";

class MediaFileOpenError extends Schema.TaggedError<MediaFileOpenError>()("MediaFileOpenError", {
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to open media file '${this.path}'.`;
  }
}

class MediaFileReadError extends Schema.TaggedError<MediaFileReadError>()("MediaFileReadError", {
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to read media file '${this.path}'.`;
  }
}

/** The file ended before the bytes it had when it was opened. */
export class MediaFileCutShortError extends Schema.TaggedError<MediaFileCutShortError>()(
  "MediaFileCutShortError",
  { missingBytes: Schema.Number },
) {
  override get message(): string {
    return "The media file got shorter while it was read.";
  }
}

class MediaFileStatError extends Schema.TaggedError<MediaFileStatError>()("MediaFileStatError", {
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to read metadata for media file '${this.path}'.`;
  }
}

/** Holds the file identity and descriptor for one HTTP request, never a copy of its bytes. */
export interface OpenMediaFile {
  readonly handle: NodeFSP.FileHandle;
  readonly info: NodeFS.BigIntStats;
}

// Match QuickFiles when saving an archive. The identity checks and the download
// must all refer to the same file on disk, even while it is still being built.
const filesAt = (filePath: string) => (namesArchive(filePath) ? diskFiles : NodeFSP);

const realpathLikeFileSystem = (filePath: string) => {
  if (namesArchive(filePath)) return diskFiles.realpath(filePath);
  return new Promise<string>((resolve, reject) => {
    NodeFS.realpath(filePath, (error, resolved) => (error ? reject(error) : resolve(resolved)));
  });
};

/** Resolve readable files on drives where the native Windows resolver reports ENOENT. */
export const realPathWithoutNativeResolver = (filePath: string) =>
  Effect.promise(() => realpathLikeFileSystem(filePath).catch(() => null));

const MAX_IMAGE_SEARCH_DEPTH = 4;
const MAX_IMAGE_SEARCH_ENTRIES = 3_000;
const IGNORED_IMAGE_SEARCH_FOLDERS = new Set([
  "node_modules",
  "build",
  "dist",
  "out",
  "target",
  "coverage",
]);

/** Searches only real subfolders of the canonical workspace. */
export async function findUniqueNestedImage(
  workspaceRoot: string,
  relativePath: string,
  signal: AbortSignal,
): Promise<string | null> {
  const suffix = NodePath.sep + relativePath.split("/").join(NodePath.sep);
  const pending = [{ directory: workspaceRoot, depth: 0 }];
  let remaining = MAX_IMAGE_SEARCH_ENTRIES;
  let match = null;
  for (const { directory, depth } of pending) {
    signal.throwIfAborted();
    if ((await realpathLikeFileSystem(directory)) !== directory) return null;
    const entries = await NodeFSP.opendir(directory);
    try {
      for await (const entry of entries) {
        signal.throwIfAborted();
        if (remaining-- === 0) return null;
        const entryPath = NodePath.join(directory, entry.name);
        if (
          entry.isDirectory() &&
          depth < MAX_IMAGE_SEARCH_DEPTH &&
          !entry.name.startsWith(".") &&
          !IGNORED_IMAGE_SEARCH_FOLDERS.has(entry.name.toLowerCase())
        ) {
          pending.push({ directory: entryPath, depth: depth + 1 });
        } else if (
          depth > 0 &&
          entry.isFile() &&
          NodePath.relative(workspaceRoot, entryPath).endsWith(suffix)
        ) {
          if (match !== null) return null;
          match = entryPath;
        }
      }
    } finally {
      // The iterator closes on completion. Close explicitly if iteration could not start.
      await entries.close().catch(() => undefined);
    }
  }
  return match;
}

/** Opens a canonical media path once. Replacements cannot change the response's source. */
export const openMediaFile = Effect.fn("openMediaFile")(function* (
  filePath: string,
  identity?: { readonly device: string; readonly inode: string },
) {
  return yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: async () => {
        const fs = filesAt(filePath);
        const before = await fs.lstat(filePath, { bigint: true });
        if (!before.isFile() || before.ino === 0n) return null;
        if (
          identity &&
          (before.dev.toString() !== identity.device || before.ino.toString() !== identity.inode)
        ) {
          return null;
        }

        // Windows lacks these flags; the descriptor/path identity checks still apply.
        const handle = await fs.open(
          filePath,
          NodeFS.constants.O_RDONLY |
            (NodeFS.constants.O_NOFOLLOW ?? 0) |
            (NodeFS.constants.O_NONBLOCK ?? 0),
        );
        let accepted = false;
        try {
          const info = await handle.stat({ bigint: true });
          if (!info.isFile() || info.dev !== before.dev || info.ino !== before.ino) return null;
          if (
            identity &&
            (info.dev.toString() !== identity.device || info.ino.toString() !== identity.inode)
          ) {
            return null;
          }
          // Callers canonicalise with Effect's FileSystem.realPath, which is
          // Node's JS realpath. fs/promises.realpath is the native binding and
          // on Windows also expands 8.3 short names, so a path that is already
          // canonical by the caller's rules would still look swapped here.
          if ((await realpathLikeFileSystem(filePath)) !== filePath) return null;
          const after = await fs.lstat(filePath, { bigint: true });
          if (!after.isFile() || info.dev !== after.dev || info.ino !== after.ino) return null;
          accepted = true;
          return { handle, info } satisfies OpenMediaFile;
        } finally {
          if (!accepted) await handle.close();
        }
      },
      catch: (cause) => new MediaFileOpenError({ path: filePath, cause }),
    }),
    (file) => (file ? Effect.promise(() => file.handle.close()) : Effect.void),
  );
});

/** Reads the leading bytes of an already-validated media file, never past the end. */
export const readMediaFileHeader = (filePath: string, file: OpenMediaFile, byteCount: number) =>
  Effect.tryPromise({
    try: async () => {
      const buffer = new Uint8Array(byteCount);
      const { bytesRead } = await file.handle.read(buffer, 0, byteCount, 0);
      return buffer.subarray(0, bytesRead);
    },
    catch: (cause) => new MediaFileReadError({ path: filePath, cause }),
  });

/** Reads a whole validated media file through its descriptor. Bound `info.size` first. */
export const readMediaFileBytes = (filePath: string, file: OpenMediaFile) =>
  Effect.tryPromise({
    try: async () => {
      const buffer = new Uint8Array(Number(file.info.size));
      let offset = 0;
      while (offset < buffer.byteLength) {
        const { bytesRead } = await file.handle.read(
          buffer,
          offset,
          buffer.byteLength - offset,
          offset,
        );
        if (bytesRead === 0)
          throw new MediaFileCutShortError({ missingBytes: buffer.byteLength - offset });
        offset += bytesRead;
      }
      if (!sameMediaContents(file.info, await file.handle.stat({ bigint: true })))
        throw new Error("The picture changed while it was read.");
      return buffer;
    },
    catch: (cause) => new MediaFileReadError({ path: filePath, cause }),
  });

/** Check the open file, so a rename alone need not discard a complete copy. */
export const sameMediaContents = (before: NodeFS.BigIntStats, after: NodeFS.BigIntStats) =>
  after.size === before.size && after.mtimeNs === before.mtimeNs;

const identityOf = (info: NodeFS.BigIntStats) => `${info.dev}:${info.ino}`;

/** A directory's identity, or null when it is missing. Compare with `directoryIdentitiesAbove`. */
export const directoryIdentity = (directory: string) =>
  Effect.promise(() =>
    NodeFSP.stat(directory, { bigint: true }).then(
      (info) => (info.isDirectory() ? identityOf(info) : null),
      () => null,
    ),
  );

/**
 * Identities of the folders a file sits in, nearest first. Containment judged by these holds
 * where path text does not: letter case and Unicode form vary on macOS, and a folder can be
 * renamed or mounted elsewhere.
 */
export const directoryIdentitiesAbove = (filePath: string) =>
  Effect.tryPromise({
    try: async () => {
      const identities: string[] = [];
      let directory = NodePath.dirname(filePath);
      for (;;) {
        identities.push(identityOf(await NodeFSP.stat(directory, { bigint: true })));
        const parent = NodePath.dirname(directory);
        if (parent === directory) return identities;
        directory = parent;
      }
    },
    catch: (cause) => new MediaFileStatError({ path: filePath, cause }),
  });

export const statMediaFile = Effect.fn("statMediaFile")(function* (
  filePath: string,
  file: OpenMediaFile,
) {
  return yield* Effect.tryPromise({
    try: () => file.handle.stat({ bigint: true }),
    catch: (cause) => new MediaFileStatError({ path: filePath, cause }),
  });
});

/** Stats a path the way `statMediaFile` stats an open file, change time included. */
export const statFilePath = Effect.fn("statFilePath")(function* (filePath: string) {
  return yield* Effect.tryPromise({
    try: () => NodeFSP.stat(filePath, { bigint: true }),
    catch: (cause) => new MediaFileStatError({ path: filePath, cause }),
  });
});

/** Lstats a path with bigint inode and timestamps without following symlinks. */
export const lstatFilePath = Effect.fn("lstatFilePath")(function* (filePath: string) {
  return yield* Effect.tryPromise({
    try: () => filesAt(filePath).lstat(filePath, { bigint: true }),
    catch: (cause) => new MediaFileStatError({ path: filePath, cause }),
  });
});

/**
 * Fails for a file that got shorter meanwhile. A response has promised its length by then, and one
 * that just ends leaves the browser waiting for the rest until the connection is given up.
 */
export const streamMediaFile = (file: OpenMediaFile, offset: bigint, bytesToRead: bigint) => {
  const start = Number(offset);
  const end = Number(offset + bytesToRead - 1n);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
    return null;
  }
  let missingBytes = end - start + 1;
  return NodeStream.fromReadable<Uint8Array>({
    evaluate: () =>
      file.handle.createReadStream({
        autoClose: false,
        start,
        end,
      }),
  }).pipe(
    Stream.tap((bytes) => Effect.sync(() => void (missingBytes -= bytes.byteLength))),
    Stream.concat(
      Stream.suspend(() =>
        missingBytes > 0 ? Stream.fail(new MediaFileCutShortError({ missingBytes })) : Stream.empty,
      ),
    ),
  );
};
