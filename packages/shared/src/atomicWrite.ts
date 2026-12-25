import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { resolveSymlinkTarget } from "@t3tools/shared/symlink";

/**
 * Replaces a file's contents via a sibling temp file and rename. A symlinked
 * target is resolved first so the link survives and its destination is
 * rewritten, since renaming over the link itself would swap it for a regular file.
 */
export const writeFileStringAtomically = <E = never, R = never>(input: {
  readonly filePath: string;
  readonly contents: string;
  /** Runs once the new contents are on disk; a failure leaves the target untouched. */
  readonly beforeRename?: Effect.Effect<void, E, R>;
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

      yield* fs.writeFileString(tempPath, input.contents);
      if (input.flush) {
        yield* Effect.scoped(
          Effect.flatMap(fs.open(tempPath, { flag: "r+" }), (file) => file.sync),
        );
      }
      if (input.beforeRename !== undefined) yield* input.beforeRename;
      yield* fs.rename(tempPath, targetPath);
    }),
  );
