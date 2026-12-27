// @effect-diagnostics nodeBuiltinImport:off
/**
 * WorkspaceFileSystem - Effect service contract for workspace file mutations.
 *
 * Owns workspace-root-relative file read/write operations and their associated
 * safety checks and cache invalidation hooks. Reads also accept absolute host
 * paths so clients can show files an agent left outside the workspace; writes
 * never leave the root.
 *
 * @module WorkspaceFileSystem
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import type {
  FilesystemEntryMetadata,
  FilesystemGetMetadataInput,
  FilesystemGetMetadataResult,
  ProjectReadFileInput,
  ProjectReadFileResult,
  ProjectWriteFileInput,
  ProjectWriteFileResult,
} from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";
import * as Schema from "effect/Schema";

import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import { fileHeaderMimeType } from "./fileHeaderMimeType.ts";

const PROJECT_READ_FILE_MAX_BYTES = 1024 * 1024;

const revisionOf = (contents: string | Uint8Array) =>
  NodeCrypto.createHash("sha256").update(contents).digest("base64url");

/** Include one byte past the recorded size to detect a file growing during the read. */
async function fileRevision(handle: NodeFSP.FileHandle, size: number, prefix?: Uint8Array) {
  const hash = NodeCrypto.createHash("sha256");
  if (prefix) hash.update(prefix);
  for await (const chunk of handle.createReadStream({
    autoClose: false,
    start: prefix?.byteLength ?? 0,
    end: size,
  }))
    hash.update(chunk);
  return hash.digest("base64url");
}

/** Windows programs start text files with it. `readFile` leaves it out of the text, so a save keeps it. */
const BYTE_ORDER_MARK = Buffer.from("\uFEFF");
const withByteOrderMark = (bytes: Uint8Array) =>
  BYTE_ORDER_MARK.equals(bytes.subarray(0, BYTE_ORDER_MARK.length))
    ? bytes
    : Buffer.concat([BYTE_ORDER_MARK, bytes]);

export class WorkspaceFileSystemOperationError extends Schema.TaggedError<WorkspaceFileSystemOperationError>()(
  "WorkspaceFileSystemOperationError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
    operationPath: Schema.String,
    operation: Schema.Literals([
      "realpath-workspace-root",
      "realpath-target",
      "open",
      "stat",
      "read",
      "close",
      "make-directory",
      "write-file",
    ]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Workspace file operation '${this.operation}' failed at '${this.operationPath}' for resolved path '${this.resolvedPath}' (requested as '${this.relativePath}' in '${this.workspaceRoot}').`;
  }
}

export class WorkspaceFilePathEscapeError extends Schema.TaggedError<WorkspaceFilePathEscapeError>()(
  "WorkspaceFilePathEscapeError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedWorkspaceRoot: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace file '${this.relativePath}' resolves outside workspace root '${this.workspaceRoot}': ${this.resolvedPath}`;
  }
}

export class WorkspacePathNotFileError extends Schema.TaggedError<WorkspacePathNotFileError>()(
  "WorkspacePathNotFileError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace path '${this.relativePath}' in '${this.workspaceRoot}' is not a file: ${this.resolvedPath}`;
  }
}

export class WorkspaceBinaryFileError extends Schema.TaggedError<WorkspaceBinaryFileError>()(
  "WorkspaceBinaryFileError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace file '${this.relativePath}' in '${this.workspaceRoot}' is binary and cannot be previewed as text.`;
  }
}

export class WorkspaceFileChangedError extends Schema.TaggedError<WorkspaceFileChangedError>()(
  "WorkspaceFileChangedError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace file '${this.relativePath}' in '${this.workspaceRoot}' changed since it was read.`;
  }
}

export const WorkspaceFileSystemError = Schema.Union([
  WorkspaceFileSystemOperationError,
  WorkspaceFilePathEscapeError,
  WorkspacePathNotFileError,
  WorkspaceBinaryFileError,
  WorkspaceFileChangedError,
]);
export type WorkspaceFileSystemError = typeof WorkspaceFileSystemError.Type;

/** Service tag for workspace file operations. */
export class WorkspaceFileSystem extends Context.Service<
  WorkspaceFileSystem,
  {
    readonly getMetadata: (
      input: FilesystemGetMetadataInput,
    ) => Effect.Effect<FilesystemGetMetadataResult>;

    /**
     * Read a UTF-8 text file relative to the workspace root, or any host file by
     * absolute path.
     */
    readonly readFile: (
      input: ProjectReadFileInput,
    ) => Effect.Effect<
      ProjectReadFileResult,
      WorkspaceFileSystemError | WorkspacePaths.WorkspacePathOutsideRootError
    >;
    /**
     * Write a file relative to the workspace root.
     *
     * Creates parent directories as needed and rejects paths that escape the
     * workspace root, symlinks included.
     */
    readonly writeFile: (
      input: ProjectWriteFileInput,
    ) => Effect.Effect<
      ProjectWriteFileResult,
      WorkspaceFileSystemError | WorkspacePaths.WorkspacePathOutsideRootError
    >;
  }
>()("t3/workspace/WorkspaceFileSystem") {}

const statTarget = (target: string) =>
  NodeFSP.lstat(target, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });

// Another editor may rename a new file into place. The open handle still reads and
// writes the old one, even after its last name is gone.
async function stillAtPath(target: string, opened: NodeFS.BigIntStats) {
  const current = await statTarget(target);
  return current?.dev === opened.dev && current.ino === opened.ino;
}

// An editor can write in place while the failed save unwinds. Remove only a
// prefix of our own write, still at the same path and unchanged during the read.
async function removeFailedCreation(target: string, handle: NodeFSP.FileHandle, text: Uint8Array) {
  const opened = await handle.stat({ bigint: true });
  if (opened.size > text.byteLength) return;
  const partial = Buffer.alloc(Number(opened.size));
  const { bytesRead } = await handle.read(partial, 0, partial.length, 0);
  if (bytesRead !== partial.length || !partial.equals(text.subarray(0, bytesRead))) return;
  const current = await statTarget(target);
  if (
    current?.dev === opened.dev &&
    current.ino === opened.ino &&
    current.ctimeNs === opened.ctimeNs
  )
    await NodeFSP.unlink(target);
}

/**
 * Writes over a file where it is, so its hard links and permissions stay. The
 * room a longer text needs is taken before any old byte changes, and a failed
 * write puts the old bytes back: a full disk must not cost the file.
 *
 * Gives the revision it wrote. With `ifRevision` it gives null, and writes
 * nothing, for a file that somebody changed since that was checked.
 */
async function overwriteFile(
  target: string,
  text: Uint8Array,
  { ifRevision, createOnly }: ProjectWriteFileInput,
) {
  const { O_RDWR, O_CREAT, O_EXCL, O_NOFOLLOW, O_NONBLOCK } = NodeFS.constants;
  // A symlink swapped in after the check is not followed. Windows lacks O_NOFOLLOW.
  const flags = O_RDWR | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0);
  // Only an exclusive create tells us that a failed save should remove the file.
  // An empty file that was already there has to stay.
  const existing = createOnly
    ? null
    : await NodeFSP.open(target, flags).catch((error: NodeJS.ErrnoException) => {
        if (ifRevision === undefined && error.code === "ENOENT") return null;
        throw error;
      });
  const handle =
    existing ??
    (await NodeFSP.open(target, flags | O_CREAT | O_EXCL).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") return null;
      throw error;
    }));
  if (!handle) return null;
  try {
    const opened = await handle.stat({ bigint: true });
    // A FIFO can replace the file after the revision check. O_RDWR keeps its writer open forever.
    if (!opened.isFile()) return null;
    const previous = await handle.readFile();
    if (!existing && previous.length > 0) return null;
    if (ifRevision !== undefined && revisionOf(previous) !== ifRevision) return null;
    if (!(await stillAtPath(target, opened))) return null;
    const next = previous.subarray(0, BYTE_ORDER_MARK.length).equals(BYTE_ORDER_MARK)
      ? withByteOrderMark(text)
      : text;
    const writeRange = async (bytes: Uint8Array, from: number, to: number) => {
      for (let at = from; at < to;) {
        at += (await handle.write(bytes, at, to - at, at)).bytesWritten;
      }
    };
    try {
      await writeRange(next, previous.length, next.length);
      await writeRange(next, 0, Math.min(previous.length, next.length));
      await handle.truncate(next.length);
    } catch (error) {
      if (existing) {
        await writeRange(previous, 0, previous.length).catch(() => undefined);
        await handle.truncate(previous.length).catch(() => undefined);
      } else {
        await removeFailedCreation(target, handle, next).catch(() => undefined);
      }
      throw error;
    }
    return (await stillAtPath(target, opened)) ? revisionOf(next) : null;
  } finally {
    await handle.close();
  }
}

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;

  // Two windows can save the same file at the same moment. Together they would both find it
  // unchanged, and their bytes would mix.
  const writeLocks = yield* KeyedLock.make<string>();

  // Stalled iCloud downloads can occupy libuv workers even after cancellation.
  // Leave two of the default four available for other server work.
  const readSlots = yield* Semaphore.make(2);
  const boundedRead = <A, E>(read: Effect.Effect<A, E>) =>
    Effect.uninterruptibleMask((restore) =>
      restore(readSlots.take(1)).pipe(
        Effect.andThen(Effect.forkDetach(Effect.ensuring(read, readSlots.release(1)))),
        Effect.flatMap((fiber) => restore(Fiber.join(fiber))),
      ),
    ).pipe(Effect.timeout("10 seconds"));

  const metadataForPath = Effect.fnUntraced(function* (requestedPath: string) {
    const expandedPath = expandHomePath(requestedPath, yield* HostProcess.HomeDirectory);
    if (!path.isAbsolute(expandedPath)) return null;
    const stat = yield* fileSystem.stat(expandedPath).pipe(Effect.option);
    if (stat._tag === "None") return null;
    if (stat.value.type === "Directory") return { kind: "directory" } as const;
    if (stat.value.type !== "File") return { kind: "other" } as const;
    let mimeType: string | undefined;
    // Named extensions already choose the icon without a content read. For an
    // extensionless regular file, read at most 512 bytes, never the whole file.
    if (path.extname(expandedPath) === "" && stat.value.size > 0) {
      mimeType = yield* boundedRead(
        Effect.tryPromise({
          try: async () => {
            const handle = await NodeFSP.open(
              expandedPath,
              NodeFS.constants.O_RDONLY | NodeFS.constants.O_NONBLOCK,
            );
            try {
              if (!(await handle.stat()).isFile()) return undefined;
              const buffer = Buffer.alloc(512);
              const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
              return fileHeaderMimeType(buffer.subarray(0, bytesRead));
            } finally {
              await handle.close();
            }
          },
          catch: () => undefined,
        }),
      ).pipe(Effect.orElseSucceed(() => undefined));
    }
    return {
      kind: "file",
      byteLength: Number(stat.value.size),
      ...(mimeType === undefined ? {} : { mimeType }),
    } satisfies FilesystemEntryMetadata;
  });

  const getMetadata: WorkspaceFileSystem["Service"]["getMetadata"] = Effect.fn(
    "WorkspaceFileSystem.getMetadata",
  )(function* (input) {
    const paths = [...new Set(input.paths)];
    const entries = yield* Effect.forEach(paths, metadataForPath, { concurrency: 8 });
    const byPath = new Map(paths.map((value, index) => [value, entries[index] ?? null]));
    return { entries: input.paths.map((value) => byPath.get(value) ?? null) };
  });

  /** Both paths must already be real paths. */
  const isInsideRealRoot = (realWorkspaceRoot: string, realPath: string) => {
    const relative = path.relative(realWorkspaceRoot, realPath);
    return !(
      relative.startsWith(`..${path.sep}`) ||
      relative === ".." ||
      path.isAbsolute(relative)
    );
  };

  /**
   * Resolves the file a read targets. Workspace-relative paths must stay inside the
   * root, symlinks included. An absolute path reads a host file in place, such as a
   * report an agent wrote to a temp directory; it gets no root check.
   */
  const resolveReadTarget = Effect.fn("WorkspaceFileSystem.resolveReadTarget")(function* (
    input: ProjectReadFileInput,
  ) {
    const requestedPath = input.relativePath.trim();
    if (path.isAbsolute(requestedPath)) {
      const realTargetPath = yield* Effect.tryPromise({
        try: () => NodeFSP.realpath(requestedPath),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: requestedPath,
            operationPath: requestedPath,
            operation: "realpath-target",
            cause,
          }),
      });
      return { relativePath: requestedPath, realTargetPath };
    }

    const target = yield* workspacePaths.resolveRelativePathWithinRoot({
      workspaceRoot: input.cwd,
      relativePath: input.relativePath,
    });

    const realWorkspaceRoot = yield* Effect.tryPromise({
      try: () => NodeFSP.realpath(input.cwd),
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: input.cwd,
          operation: "realpath-workspace-root",
          cause,
        }),
    });
    const realTargetPath = yield* Effect.tryPromise({
      try: () => NodeFSP.realpath(target.absolutePath),
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: target.absolutePath,
          operation: "realpath-target",
          cause,
        }),
    });
    if (!isInsideRealRoot(realWorkspaceRoot, realTargetPath)) {
      return yield* new WorkspaceFilePathEscapeError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedWorkspaceRoot: realWorkspaceRoot,
        resolvedPath: realTargetPath,
      });
    }
    return { relativePath: target.relativePath, realTargetPath };
  });

  const readFile: WorkspaceFileSystem["Service"]["readFile"] = Effect.fn(
    "WorkspaceFileSystem.readFile",
  )(function* (input) {
    const target = yield* resolveReadTarget(input);
    const realTargetPath = target.realTargetPath;

    const read = Effect.acquireUseRelease(
      Effect.tryPromise({
        // Non-blocking so a FIFO cannot hang the open; the stat below rejects
        // it. O_NOFOLLOW ensures a symlink swapped in after realpath is not
        // followed. Regular files ignore O_NONBLOCK; Windows lacks both.
        try: () =>
          NodeFSP.open(
            realTargetPath,
            NodeFS.constants.O_RDONLY |
              (NodeFS.constants.O_NONBLOCK ?? 0) |
              (NodeFS.constants.O_NOFOLLOW ?? 0),
          ),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: realTargetPath,
            operationPath: realTargetPath,
            operation: "open",
            cause,
          }),
      }),
      (handle) =>
        Effect.gen(function* () {
          const stat = yield* Effect.tryPromise({
            try: () => handle.stat(),
            catch: (cause) =>
              new WorkspaceFileSystemOperationError({
                workspaceRoot: input.cwd,
                relativePath: input.relativePath,
                resolvedPath: realTargetPath,
                operationPath: realTargetPath,
                operation: "stat",
                cause,
              }),
          });
          if (!stat.isFile()) {
            return yield* new WorkspacePathNotFileError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
            });
          }

          const bytesToRead = Math.min(stat.size, PROJECT_READ_FILE_MAX_BYTES);
          const buffer = Buffer.alloc(bytesToRead);
          const readError = (cause: unknown) =>
            new WorkspaceFileSystemOperationError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
              operationPath: realTargetPath,
              operation: "read",
              cause,
            });
          const { bytesRead } = yield* Effect.tryPromise({
            try: () => handle.read(buffer, 0, bytesToRead, 0),
            catch: readError,
          });
          const fileBytes = buffer.subarray(0, bytesRead);
          const truncated = stat.size > PROJECT_READ_FILE_MAX_BYTES;
          const binaryFileError = () =>
            new WorkspaceBinaryFileError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
            });
          if (fileBytes.includes(0)) return yield* binaryFileError();
          // Fatal decoding rejects invalid UTF-8, since U+FFFD contents would corrupt the file on save.
          // Streaming decode drops a character the byte limit split, instead of rejecting it.
          const contents = yield* Effect.try({
            try: () =>
              new TextDecoder("utf-8", { fatal: true }).decode(fileBytes, { stream: truncated }),
            catch: binaryFileError,
          });
          // Ordinary previews stop at the byte limit. Only a pending overwrite needs the rest.
          const revision = !truncated
            ? revisionOf(fileBytes)
            : input.includeTruncatedRevision
              ? yield* Effect.tryPromise({
                  try: () => fileRevision(handle, stat.size, fileBytes),
                  catch: readError,
                })
              : undefined;
          return {
            relativePath: target.relativePath,
            contents,
            byteLength: stat.size,
            truncated,
            ...(revision === undefined ? {} : { revision }),
          };
        }),
      (handle) =>
        Effect.tryPromise({
          try: () => handle.close(),
          catch: (cause) =>
            new WorkspaceFileSystemOperationError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
              operationPath: realTargetPath,
              operation: "close",
              cause,
            }),
        }),
    );
    return yield* boundedRead(read).pipe(
      Effect.catchTags({
        TimeoutError: (cause) =>
          Effect.fail(
            new WorkspaceFileSystemOperationError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
              operationPath: realTargetPath,
              operation: "read",
              cause,
            }),
          ),
      }),
    );
  });

  /**
   * Resolves the file a write targets. The deepest existing ancestor resolves to
   * its real path before the root check, so neither the file nor the directories
   * created for it can follow a symlink out of the root. A dangling symlink is
   * rejected rather than written through.
   */
  const resolveWriteTarget = Effect.fn("WorkspaceFileSystem.resolveWriteTarget")(function* (
    input: ProjectWriteFileInput,
  ) {
    const target = yield* workspacePaths.resolveRelativePathWithinRoot({
      workspaceRoot: input.cwd,
      relativePath: input.relativePath,
    });
    const realWorkspaceRoot = yield* Effect.tryPromise({
      // Resolve `..` in cwd the way the relative path was resolved, before following links.
      try: () => NodeFSP.realpath(path.resolve(input.cwd)),
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: input.cwd,
          operation: "realpath-workspace-root",
          cause,
        }),
    });

    // Split the host path, not the display relativePath: on POSIX `\` is a file name character.
    const segments = path.relative(input.cwd, target.absolutePath).split(path.sep);
    const realTargetPath = yield* Effect.tryPromise({
      try: async () => {
        for (let depth = segments.length; depth > 0; depth--) {
          const candidate = path.join(realWorkspaceRoot, ...segments.slice(0, depth));
          try {
            return path.join(await NodeFSP.realpath(candidate), ...segments.slice(depth));
          } catch (error) {
            // Only a missing entry is skipped; one that exists but cannot resolve is a dangling link.
            const exists = await NodeFSP.lstat(candidate).then(
              () => true,
              () => false,
            );
            if ((error as NodeJS.ErrnoException).code !== "ENOENT" || exists) throw error;
          }
        }
        return path.join(realWorkspaceRoot, ...segments);
      },
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: target.absolutePath,
          operation: "realpath-target",
          cause,
        }),
    });
    if (!isInsideRealRoot(realWorkspaceRoot, realTargetPath)) {
      return yield* new WorkspaceFilePathEscapeError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedWorkspaceRoot: realWorkspaceRoot,
        resolvedPath: realTargetPath,
      });
    }
    return { relativePath: target.relativePath, realTargetPath };
  });

  /**
   * Null for a file that is gone, or replaced by a link or special file. Read in pieces: an
   * editor's own save can be longer than what it can open.
   */
  const revisionOnDisk = async (filePath: string): Promise<string | null> => {
    let handle: NodeFSP.FileHandle | undefined;
    try {
      handle = await NodeFSP.open(
        filePath,
        NodeFS.constants.O_RDONLY |
          (NodeFS.constants.O_NONBLOCK ?? 0) |
          (NodeFS.constants.O_NOFOLLOW ?? 0),
      );
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile()) return null;
      const revision = await fileRevision(handle, Number(stat.size));
      return (await stillAtPath(filePath, stat)) ? revision : null;
    } catch {
      return null;
    } finally {
      await handle?.close().catch(() => undefined);
    }
  };

  /** Gives the revision now on disk. Holds the file's lock. */
  const writeResolved = Effect.fnUntraced(function* (
    input: ProjectWriteFileInput,
    realTargetPath: string,
  ) {
    const text = Buffer.from(input.contents);
    const changed = () =>
      new WorkspaceFileChangedError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedPath: realTargetPath,
      });

    if (input.ifRevision !== undefined) {
      if (input.createOnly) return yield* changed();
      const current = yield* Effect.promise(() => revisionOnDisk(realTargetPath));
      // A write sent again after a lost answer finds its own contents there.
      if (current === revisionOf(text) || current === revisionOf(withByteOrderMark(text)))
        return current;
      if (current !== input.ifRevision) return yield* changed();
    }

    yield* fileSystem.makeDirectory(path.dirname(realTargetPath), { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: realTargetPath,
            operationPath: path.dirname(realTargetPath),
            operation: "make-directory",
            cause,
          }),
      ),
    );
    const revision = yield* Effect.tryPromise({
      try: () => overwriteFile(realTargetPath, text, input),
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: realTargetPath,
          operationPath: realTargetPath,
          operation: "write-file",
          cause,
        }),
    });
    if (revision === null && input.createOnly) {
      // A restore sent again after losing the reply may find its own file.
      const current = yield* Effect.promise(() => revisionOnDisk(realTargetPath));
      if (current === revisionOf(text)) return current;
    }
    return revision ?? (yield* changed());
  });

  const writeFile: WorkspaceFileSystem["Service"]["writeFile"] = Effect.fn(
    "WorkspaceFileSystem.writeFile",
  )(function* (input) {
    const target = yield* resolveWriteTarget(input);
    // The path lock also covers creation. Two different hard links share only the file lock.
    const save = Effect.gen(function* () {
      const info = yield* Effect.tryPromise({
        try: () => statTarget(target.realTargetPath),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: target.realTargetPath,
            operationPath: target.realTargetPath,
            operation: "stat",
            cause,
          }),
      });
      const write = writeResolved(input, target.realTargetPath);
      return yield* info !== null && info.nlink > 1n
        ? writeLocks.withLock(`inode:${info.dev}:${info.ino}`, write)
        : write;
    });
    // A write that started goes on when its window leaves, and keeps the lock until it is done.
    const writing = yield* writeLocks
      .withLock(target.realTargetPath, save)
      .pipe(Effect.forkDetach({ startImmediately: true }));
    const revision = yield* Fiber.join(writing);
    yield* workspaceEntries.refresh(input.cwd);
    return { relativePath: target.relativePath, revision };
  });

  return WorkspaceFileSystem.of({ getMetadata, readFile, writeFile });
});

export const layer = Layer.effect(WorkspaceFileSystem, make);
