import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ScheduledTaskState from "../scheduledTasks/ScheduledTaskState.ts";
import { loadStateFile } from "./stateFile.ts";

const makeRoot = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "state-file-" });
  yield* fs.makeDirectory(`${root}/userdata`, { recursive: true });
  return root;
});
/** What the damaged files in `folder` held, by the name each had. */
const setAside = (folder: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const kept = (yield* fs.readDirectory(folder)).filter((name) => name.includes(".unreadable-"));
    return yield* Effect.forEach(kept, (name) =>
      fs
        .readFileString(`${folder}/${name}`)
        .pipe(Effect.map((contents) => [name.replace(/\.unreadable-\d+$/, ""), contents])),
    );
  });

const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.Number)));
const load = (filePath: string) => loadStateFile({ filePath, decode, empty: [] });

it.layer(NodeServices.layer)("loadStateFile", (it) => {
  it.effect("reads a file, and takes only a missing one for empty", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* makeRoot;
      const file = `${root}/userdata/list.json`;
      assert.deepEqual(yield* load(file), []);
      yield* fs.writeFileString(file, "[1,2]");
      assert.deepEqual(yield* load(file), [1, 2]);
      assert.deepEqual(yield* setAside(`${root}/userdata`), []);
      // Something is there that cannot even be read: nobody may write over it.
      const folder = `${root}/userdata/folder.json`;
      yield* fs.makeDirectory(folder);
      assert.isTrue(Exit.isFailure(yield* Effect.exit(load(folder))));
      assert.isTrue(yield* fs.exists(folder));
    }),
  );

  it.effect("reads a file again that the disk failed for a moment", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* makeRoot;
      const file = `${root}/userdata/list.json`;
      yield* fs.writeFileString(file, "[1,2]");
      let reads = 0;
      const loaded = yield* load(file).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFileString: (path, encoding) =>
            Effect.suspend(() =>
              ++reads <= 2
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "Unknown",
                      module: "FileSystem",
                      method: "readFile",
                      pathOrDescriptor: path,
                    }),
                  )
                : fs.readFileString(path, encoding),
            ),
        }),
        TestClock.withLive,
      );
      assert.deepEqual(loaded, [1, 2]);
    }),
  );

  const startScheduledTasks = Effect.fnUntraced(function* (root: string) {
    yield* Layer.build(
      ScheduledTaskState.layer.pipe(Layer.provide(ServerConfig.layerTest(root, root))),
    );
  }, Effect.orDie);
  // Each of these stopped the whole server from starting.
  it.effect.each(
    ["", '{"version":1,"runs":[{"id'].map((contents) => ({
      name: "scheduled-task-state.json",
      start: startScheduledTasks,
      contents,
    })),
  )("starts the service of $name when it holds '$contents', and keeps that", (damaged) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* makeRoot;
      yield* fs.writeFileString(`${root}/userdata/${damaged.name}`, damaged.contents);
      yield* damaged.start(root);
      assert.deepEqual(yield* setAside(`${root}/userdata`), [[damaged.name, damaged.contents]]);
    }),
  );
});
