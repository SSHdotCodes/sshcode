import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";

import { findFolderTrouble } from "./folderTrouble.ts";

const layerFailingWrite = (code: string) =>
  Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (fileSystem) => ({
      ...fileSystem,
      writeFile: () =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "Unknown",
            module: "FileSystem",
            method: "writeFile",
            cause: Object.assign(new Error(code), { code }),
          }),
        ),
    })),
  ).pipe(Layer.provideMerge(NodeServices.layer));

describe("findFolderTrouble", () => {
  it.effect("finds nothing wrong with a folder it can write to, and leaves nothing in it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped();
      const folder = path.join(root, "not", "there", "yet");
      assert.isNull(yield* findFolderTrouble(folder));
      assert.deepEqual(yield* fileSystem.readDirectory(folder), []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("tells a full disk from a folder it may not write to", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const folder = yield* fileSystem.makeTempDirectoryScoped();
      for (const [code, trouble] of [
        ["ENOSPC", "disk-full"],
        ["EDQUOT", "disk-full"],
        ["EROFS", "not-writable"],
        ["EACCES", "not-writable"],
      ] as const) {
        assert.equal(
          yield* findFolderTrouble(folder).pipe(Effect.provide(layerFailingWrite(code))),
          trouble,
        );
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
