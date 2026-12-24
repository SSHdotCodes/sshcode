// @effect-diagnostics nodeBuiltinImport:off -- free space has no Effect FileSystem equivalent.
import * as NodeFSP from "node:fs/promises";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

// Enough that a disk with only a few free blocks left counts as full, as it does for a database.
const PROBE_BYTES = 1024 * 1024;

/** What keeps SSHCode from working in its folder, as far as the user can do something about it. */
export type FolderTrouble = "disk-full" | "not-writable";

const errorCode = (cause: unknown): unknown =>
  typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;

/** Writes a file to the folder and takes it away again; null when that works. */
export const findFolderTrouble = Effect.fn("desktop.findFolderTrouble")(function* (
  directory: string,
): Effect.fn.Return<FolderTrouble | null, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const probe = path.join(directory, `.write-check-${process.pid}`);
  return yield* fileSystem.makeDirectory(directory, { recursive: true }).pipe(
    Effect.andThen(fileSystem.writeFile(probe, new Uint8Array(PROBE_BYTES))),
    Effect.as(null),
    Effect.catch((error) => {
      const code = errorCode(error.reason.cause);
      return Effect.succeed<FolderTrouble>(
        code === "ENOSPC" || code === "EDQUOT" ? "disk-full" : "not-writable",
      );
    }),
    Effect.ensuring(fileSystem.remove(probe, { force: true }).pipe(Effect.ignore)),
  );
});

/** Bytes that can still be written under a folder; null when that cannot be read. Tests fake it. */
export const FreeDiskBytes = Context.Reference<(directory: string) => Effect.Effect<number | null>>(
  "@t3tools/desktop/app/folderTrouble/FreeDiskBytes",
  {
    defaultValue: () => (directory) =>
      Effect.tryPromise(() => NodeFSP.statfs(directory)).pipe(
        Effect.map((disk) => disk.bavail * disk.bsize),
        Effect.orElseSucceed(() => null),
      ),
  },
);
