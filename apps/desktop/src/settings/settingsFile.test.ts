import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import { keepLastGood, readSettingsFile, SettingsRepairs } from "./settingsFile.ts";

const Settings = Schema.Struct({
  theme: Schema.optionalKey(Schema.Literals(["light", "dark"])),
  size: Schema.optionalKey(Schema.Number),
  name: Schema.optionalKey(Schema.String),
});
type Settings = typeof Settings.Type;
const decode = Schema.decodeUnknownOption(Settings);

const makeHarness = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped();
  const file = { path: path.join(directory, "app.json"), decode };
  const repairs = yield* SettingsRepairs;
  yield* Ref.set(repairs, []);
  return {
    write: (contents: string) => fileSystem.writeFileString(file.path, contents),
    read: readSettingsFile(file),
    onDisk: fileSystem
      .readFileString(file.path)
      .pipe(Effect.map((raw): unknown => JSON.parse(raw))),
    damaged: Effect.gen(function* () {
      const names = (yield* fileSystem.readDirectory(directory)).filter((name) =>
        name.startsWith("app.damaged-"),
      );
      return yield* Effect.forEach(names, (name) =>
        fileSystem.readFileString(path.join(directory, name)),
      );
    }),
    repairs: Ref.get(repairs),
  };
});

describe("a damaged settings file", () => {
  it.effect("comes back from the last good copy when it is cut off", () =>
    Effect.gen(function* () {
      const file = yield* makeHarness;
      const good = '{"theme":"dark","size":14,"name":"mine"}';
      yield* file.write(good);
      yield* file.read;
      assert.deepEqual(yield* file.repairs, []);

      const cutOff = good.slice(0, 20);
      yield* file.write(cutOff);
      const settings: Settings = { theme: "dark", size: 14, name: "mine" };
      assert.deepEqual(yield* file.read, Option.some(settings));
      assert.deepEqual(yield* file.onDisk, settings);
      assert.deepEqual(yield* file.damaged, [cutOff]);

      // It is said once: the next read finds a good file.
      assert.equal((yield* file.repairs).length, 1);
      assert.include((yield* file.repairs)[0], "The last good copy was used");
      assert.deepEqual(yield* file.read, Option.some(settings));
      assert.equal((yield* file.repairs).length, 1);
      assert.equal((yield* file.damaged).length, 1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("loses only the setting that can't be read", () =>
    Effect.gen(function* () {
      const file = yield* makeHarness;
      yield* file.write('{"theme":"light","size":14,"name":"old"}');
      yield* file.read;

      // As after going back to a build that doesn't know this theme yet.
      yield* file.write('{"theme":"sepia","name":"new"}');
      const settings: Settings = { theme: "light", name: "new" };
      assert.deepEqual(yield* file.read, Option.some(settings));
      assert.deepEqual(yield* file.onDisk, settings);

      // A second damaged file before the next clean read must not bring back the old name or size.
      yield* file.write("{broken");
      assert.deepEqual(yield* file.read, Option.some(settings));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("goes back to the defaults without a good copy, and says so", () =>
    Effect.gen(function* () {
      const file = yield* makeHarness;
      yield* file.write("\u0000\u0000\u0000");
      assert.deepEqual(yield* file.read, Option.some({}));
      assert.deepEqual(yield* file.onDisk, {});
      assert.include((yield* file.repairs)[0], "They are back to their defaults.");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "drops a stale last-good copy when updating it fails so old settings cannot return",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped();
        const settingsPath = path.join(directory, "app.json");
        const lastGood = path.join(directory, "app.last-good.json");
        const file = { path: settingsPath, decode };

        yield* fs.writeFileString(settingsPath, '{"theme":"dark","name":"exposed"}');
        yield* readSettingsFile(file);
        assert.isTrue(yield* fs.exists(lastGood));

        // Saving a new safer state succeeds on the main file, but keeping the backup fails (e.g. disk full).
        const failingFs: FileSystem.FileSystem = {
          ...fs,
          writeFileString: (target, data, options) =>
            target.includes("app.last-good.json")
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "writeFileString",
                    pathOrDescriptor: target,
                    description: "ENOSPC",
                  }),
                )
              : fs.writeFileString(target, data, options),
        };
        yield* keepLastGood(settingsPath, '{"theme":"light","name":"safe"}').pipe(
          Effect.provideService(FileSystem.FileSystem, failingFs),
        );
        assert.isFalse(yield* fs.exists(lastGood));

        // A later damaged file falls back to defaults instead of resurrecting the stale backup.
        yield* fs.writeFileString(settingsPath, "{broken");
        assert.deepEqual(yield* readSettingsFile(file), Option.some({}));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("never follows a symlink at last-good and strips __proto__ when repairing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped();
      const settingsPath = path.join(directory, "app.json");
      const lastGood = path.join(directory, "app.last-good.json");
      const victim = path.join(directory, "victim.txt");
      const file = { path: settingsPath, decode };

      yield* fs.writeFileString(victim, "untouched");
      yield* fs.symlink(victim, lastGood);
      yield* fs.writeFileString(settingsPath, '{"theme":"dark"}');
      yield* readSettingsFile(file);
      assert.strictEqual(yield* fs.readFileString(victim), "untouched");

      // A planted __proto__ key in a damaged settings file is never copied into the repaired file.
      yield* fs.writeFileString(
        settingsPath,
        '{"__proto__":{"theme":"dark"},"theme":"invalid","name":"ok"}',
      );
      yield* readSettingsFile(file);
      const raw = yield* fs.readFileString(settingsPath);
      assert.notInclude(raw, "__proto__");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
