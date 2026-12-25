// @effect-diagnostics nodeBuiltinImport:off - stands in for calls of Effect's Node file system that take many steps.
/**
 * Looks at paths without waiting for the event loop where that is safe.
 *
 * Effect's Node file system resolves a path with one `lstat` for every folder above it, and
 * removes a file with two of them and an `unlink`. Each step waits for its own turn of the event
 * loop, 10 to 40 ms on a server with many busy agents, so naming the folder of a chat took
 * longer than taking its snapshot. The kernel does either in one call. Whether a path is there,
 * what it is and where it leads is answered at once when the path is at hand (`PathsAtHand`).
 *
 * Linux only: macOS would also answer with the letter case a folder has on disk, and stored
 * paths are compared with that answer.
 */
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as BigInt from "effect/BigInt";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";

import * as PathsAtHand from "./PathsAtHand.ts";

// The error of Effect's own calls.
const notFound = (method: "access" | "stat", path: string, cause: NodeJS.ErrnoException) =>
  Effect.fail(
    PlatformError.systemError({
      _tag: "NotFound",
      module: "FileSystem",
      method,
      pathOrDescriptor: path,
      syscall: cause.syscall,
      cause,
    }),
  );

/** What Effect's own `stat` makes of the answer. */
const fileInfo = (stat: NodeFS.BigIntStats): FileSystem.File.Info => ({
  type: stat.isFile()
    ? "File"
    : stat.isDirectory()
      ? "Directory"
      : stat.isBlockDevice()
        ? "BlockDevice"
        : stat.isCharacterDevice()
          ? "CharacterDevice"
          : stat.isFIFO()
            ? "FIFO"
            : stat.isSocket()
              ? "Socket"
              : "Unknown",
  mtime: Option.some(stat.mtime),
  atime: Option.some(stat.atime),
  birthtime: Option.some(stat.birthtime),
  dev: Number(stat.dev),
  rdev: BigInt.toNumber(stat.rdev),
  ino: BigInt.toNumber(stat.ino),
  mode: Number(stat.mode),
  nlink: BigInt.toNumber(stat.nlink),
  uid: BigInt.toNumber(stat.uid),
  gid: BigInt.toNumber(stat.gid),
  size: ByteSize.bytes(stat.size),
  blksize: Option.some(ByteSize.bytes(stat.blksize)),
  blocks: BigInt.toNumber(stat.blocks),
});

/** Runs a look, and tells of it unless nobody waited for its answer. */
const telling = <A, E, R>(path: string, look: Effect.Effect<A, E, R>) =>
  Effect.onExit(look, (exit) =>
    Effect.sync(() => {
      if (!Exit.hasInterrupts(exit)) PathsAtHand.lookedUp(path);
    }),
  );

/** Replaces the provided file system with one that does both in one call where it can. */
export const layerFileSystem = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const native = yield* FileSystem.FileSystem;
    if ((yield* HostProcess.Platform) !== "linux") return native;
    // What fails is asked again the long way, which names the error as callers know it.
    return FileSystem.make({
      ...native,
      access: (path, options) =>
        Effect.suspend(() => {
          if (!PathsAtHand.has(path)) {
            return telling(path, native.access(path, options));
          }
          const { F_OK, R_OK, W_OK } = NodeFS.constants;
          try {
            NodeFS.accessSync(
              path,
              F_OK | (options?.readable ? R_OK : 0) | (options?.writable ? W_OK : 0),
            );
            return Effect.void;
          } catch (error) {
            const cause = error as NodeJS.ErrnoException;
            return cause.code === "ENOENT"
              ? notFound("access", path, cause)
              : native.access(path, options);
          }
        }),
      stat: (path) =>
        Effect.suspend(() => {
          if (!PathsAtHand.has(path)) return telling(path, native.stat(path));
          try {
            return Effect.succeed(fileInfo(NodeFS.statSync(path, { bigint: true })));
          } catch (error) {
            const cause = error as NodeJS.ErrnoException;
            return cause.code === "ENOENT" ? notFound("stat", path, cause) : native.stat(path);
          }
        }),
      realPath: (path) =>
        Effect.suspend(() => {
          const absolute = NodePath.resolve(path);
          if (PathsAtHand.has(absolute)) {
            try {
              return Effect.succeed(NodeFS.realpathSync.native(absolute));
            } catch {
              return native.realPath(path);
            }
          }
          return telling(
            absolute,
            Effect.tryPromise(() => NodeFSP.realpath(absolute)),
          ).pipe(Effect.catch(() => native.realPath(path)));
        }),
      remove: (path, options) =>
        options?.recursive === true
          ? native.remove(path, options)
          : Effect.tryPromise({
              try: () => NodeFSP.unlink(path),
              catch: (cause) => (cause as NodeJS.ErrnoException).code,
            }).pipe(
              Effect.catch((code) =>
                options?.force === true && code === "ENOENT"
                  ? Effect.void
                  : native.remove(path, options),
              ),
            ),
    });
  }),
);
