import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { watchFiles } from "./watchFiles.ts";

describe("watchFiles", () => {
  // Live, because the events come from the system.
  it.live("hears of a write, a replacement and a removal, and of no other file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      // Without the real path, macOS reports nothing for a temporary folder behind a link.
      const directory = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
      const file = (name: string) => path.join(directory, name);
      const heard = yield* Queue.unbounded<string>();
      yield* watchFiles(directory, ["settings.json", "keys.json"]).pipe(
        Stream.runForEach((name) => Queue.offer(heard, name)),
        Effect.forkScoped,
      );
      const next = (change: Effect.Effect<void, PlatformError.PlatformError>) =>
        // A watch needs a moment to attach, and one change can be told twice.
        Effect.gen(function* () {
          yield* Queue.takeAll(heard).pipe(Effect.timeoutOption("150 millis"));
          yield* change;
          return yield* Queue.take(heard);
        });

      yield* Effect.sleep("150 millis");
      assert.strictEqual(
        yield* next(fs.writeFileString(file("settings.json"), "{}")),
        "settings.json",
      );
      assert.strictEqual(
        yield* next(
          Effect.gen(function* () {
            yield* fs.writeFileString(file("statev2.sqlite-wal"), "page");
            yield* fs.writeFileString(file("keys.json.tmp"), "[]");
            yield* fs.rename(file("keys.json.tmp"), file("keys.json"));
          }),
        ),
        "keys.json",
      );
      assert.strictEqual(yield* next(fs.remove(file("settings.json"))), "settings.json");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("fails when the folder is missing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const exit = yield* watchFiles(path.join(directory, "gone"), ["settings.json"]).pipe(
        Stream.runDrain,
        Effect.exit,
      );
      assert.isTrue(Exit.isFailure(exit));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
