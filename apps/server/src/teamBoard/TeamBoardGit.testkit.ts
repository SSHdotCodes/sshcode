import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

/**
 * For tests that mock Git over made-up `/lab/...` checkouts: the board skips Git for a checkout
 * that is not on disk, so these must look present. Every other path is the real file system.
 */
export const layerLabCheckouts = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return FileSystem.FileSystem.of({
      ...fs,
      exists: (path) => (path.startsWith("/lab/") ? Effect.succeed(true) : fs.exists(path)),
    });
  }),
);
