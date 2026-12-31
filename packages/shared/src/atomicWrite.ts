import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { resolveSymlinkTarget } from "@t3tools/shared/symlink";

/**
 * Replaces a file's contents via a sibling temp file and rename. A symlinked
 * target is resolved first so the link survives and its destination is
 * rewritten, since renaming over the link itself would swap it for a regular file.
 */
export const writeFileStringAtomically = <E = never, R = never, A = void>(input: {
  readonly filePath: string;
  readonly contents: string | Uint8Array;
  /** Runs on the staged file. A failure leaves the target untouched. The result is
   * returned only once the rename succeeds. */
  readonly beforeRename?: Effect.Effect<A, E, R> | ((tempPath: string) => Effect.Effect<A, E, R>);
  /**
   * Waits until the disk has the new contents, so a power cut leaves the old file or the new one
   * and never an empty one. Costs several milliseconds: for files nothing can rebuild.
   */
  readonly flush?: boolean;
}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const targetPath = yield* resolveSymlinkTarget(input.filePath);
      const targetDirectory = path.dirname(targetPath);

      yield* fs.makeDirectory(targetDirectory, { recursive: true });
      // The temp directory is cleanup, not part of the write: failing to remove
      // it (a virus scanner holding it on Windows) must not fail a write that
      // already landed.
      const tempDirectory = yield* Effect.acquireRelease(
        fs.makeTempDirectory({
          directory: targetDirectory,
          prefix: `${path.basename(targetPath)}.`,
        }),
        (directory) => fs.remove(directory, { recursive: true }).pipe(Effect.ignore({ log: true })),
      );
      const tempPath = path.join(tempDirectory, "contents.tmp");

      yield* typeof input.contents === "string"
        ? fs.writeFileString(tempPath, input.contents)
        : fs.writeFile(tempPath, input.contents);
      if (input.flush) {
        yield* Effect.scoped(
          Effect.flatMap(fs.open(tempPath, { flag: "r+" }), (file) => file.sync),
        );
      }
      const check =
        typeof input.beforeRename === "function"
          ? input.beforeRename(tempPath)
          : input.beforeRename;
      const result = check === undefined ? undefined : yield* check;
      yield* fs.rename(tempPath, targetPath);
      return result;
    }),
  );
