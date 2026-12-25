import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as BoxNamer from "./BoxNamer.ts";
import { boxTitles } from "./boxNamerCache.ts";

it.effect("remembers a renamed chat across a restart where the naming model never runs", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-renames-" });
    const saved = yield* Deferred.make<void>();
    const server = BoxNamer.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          ServerConfig.layerTest(process.cwd(), baseDir),
          Layer.succeed(HostProcess.Platform, "linux"),
        ),
      ),
      Layer.provide(
        Layer.succeed(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fileSystem,
            rename: (from, to) =>
              fileSystem
                .rename(from, to)
                .pipe(Effect.tap(() => Deferred.succeed(saved, undefined))),
          }),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      boxTitles.markByHand("renamed");
      yield* Deferred.await(saved);
    }).pipe(Effect.provide(server));
    boxTitles.clearByHand("renamed");
    assert.isFalse(boxTitles.isByHand("renamed"));

    yield* Effect.sync(() => assert.isTrue(boxTitles.isByHand("renamed"))).pipe(
      Effect.provide(server),
    );
  }).pipe(
    Effect.ensuring(Effect.sync(() => boxTitles.clearByHand("renamed"))),
    Effect.scoped,
    Effect.provide(NodeServices.layer),
  ),
);

it.effect("remembers a chat renamed while the disk was full, or just before the server stops", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const baseDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-renames-" });
    const refused = yield* Deferred.make<void>();
    let full = true;
    const server = BoxNamer.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          ServerConfig.layerTest(process.cwd(), baseDir),
          Layer.succeed(HostProcess.Platform, "linux"),
        ),
      ),
      Layer.provide(
        Layer.succeed(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fileSystem,
            writeFileString: (path, data, options) =>
              full && path.includes("box-titles-by-hand")
                ? Deferred.succeed(refused, undefined).pipe(
                    Effect.andThen(
                      Effect.fail(
                        PlatformError.systemError({
                          _tag: "Unknown",
                          module: "FileSystem",
                          method: "writeFileString",
                          description: "ENOSPC: no space left on device",
                        }),
                      ),
                    ),
                  )
                : fileSystem.writeFileString(path, data, options),
          }),
        ),
      ),
    );

    yield* Effect.gen(function* () {
      boxTitles.markByHand("while-full");
      yield* Deferred.await(refused);
      full = false;
    }).pipe(Effect.provide(server));
    yield* Effect.sync(() => boxTitles.markByHand("at-the-end")).pipe(Effect.provide(server));
    for (const id of ["while-full", "at-the-end"]) boxTitles.clearByHand(id);

    yield* Effect.sync(() => {
      assert.isTrue(boxTitles.isByHand("while-full"));
      assert.isTrue(boxTitles.isByHand("at-the-end"));
    }).pipe(Effect.provide(server));
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        for (const id of ["while-full", "at-the-end"]) boxTitles.clearByHand(id);
      }),
    ),
    Effect.scoped,
    Effect.provide(NodeServices.layer),
  ),
);
