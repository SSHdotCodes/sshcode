import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLegacyLocalStorage from "./DesktopLegacyLocalStorage.ts";

it.effect("finishes setup without looking for drafts in other desktop profiles", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped();
    const marker = path.join(root, "v1-local-storage-imported");
    const environment = DesktopEnvironment.layer({
      dirname: root,
      homeDirectory: root,
      platform: "darwin",
      processArch: "arm64",
      appVersion: "1.2.3",
      appPath: root,
      isPackaged: true,
      resourcesPath: root,
      runningUnderArm64Translation: false,
    }).pipe(Layer.provide(DesktopConfig.layerTest({})));
    const reads: string[] = [];
    yield* DesktopLegacyLocalStorage.DesktopLegacyLocalStorage.pipe(
      Effect.flatMap((legacy) => legacy.load(root)),
      Effect.provide(DesktopLegacyLocalStorage.layer.pipe(Layer.provide(environment))),
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        readDirectory: (directory, options) => {
          reads.push(directory);
          return fs.readDirectory(directory, options);
        },
      }),
    );
    assert.deepEqual(reads, []);
    assert.isTrue(yield* fs.exists(marker));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
