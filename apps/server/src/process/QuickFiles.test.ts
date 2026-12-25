// @effect-diagnostics nodeBuiltinImport:off - makes links and folders for the real file system.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { useTempDirs } from "@t3tools/shared/testing/tempDirs";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as PlatformError from "effect/PlatformError";

import { vi } from "vite-plus/test";

import * as PathsAtHand from "./PathsAtHand.ts";
import * as QuickFiles from "./QuickFiles.ts";

vi.mock("node:fs/promises", { spy: true });

const onLinux = HostProcess.Platform.defaultValue() === "linux";
const layerQuick = QuickFiles.layerFileSystem.pipe(Layer.provide(NodeServices.layer));

describe("QuickFiles", () => {
  const makeTempDir = useTempDirs();

  /** A folder with a file, links to things there and gone, a loop, and a folder inside. */
  const makeTree = () => {
    const root = NodeFS.realpathSync(makeTempDir("quick-files-"));
    const at = (name: string) => NodePath.join(root, name);
    NodeFS.mkdirSync(at("folder/inside"), { recursive: true });
    NodeFS.writeFileSync(at("folder/file"), "text");
    NodeFS.symlinkSync("folder", at("link"));
    NodeFS.symlinkSync("folder/inside", at("deep"));
    NodeFS.symlinkSync("nowhere", at("gone"));
    NodeFS.symlinkSync("loop", at("loop"));
    return root;
  };

  const answers = (
    layer: Layer.Layer<FileSystem.FileSystem>,
    use: (
      fileSystem: FileSystem.FileSystem,
      root: string,
    ) => Effect.Effect<unknown, PlatformError.PlatformError>,
  ) =>
    Effect.gen(function* () {
      const root = makeTree();
      const exit = yield* Effect.exit(use(yield* FileSystem.FileSystem, root));
      const left = NodeFS.readdirSync(root, { recursive: true }).toSorted();
      return JSON.stringify({ exit, left }).replaceAll(root, "ROOT");
    }).pipe(Effect.provide(layer));

  it.effect.each([
    "folder/file",
    "link/file",
    "deep/../file",
    "folder//inside/.",
    "missing/below",
    "gone",
    "loop",
    "folder/file/below",
    "folder\0",
  ])("resolves %j as Effect's file system does", (name) =>
    Effect.gen(function* () {
      const use = (fileSystem: FileSystem.FileSystem, root: string) =>
        fileSystem.realPath(`${root}/${name}`);
      expect(yield* answers(layerQuick, use)).toBe(yield* answers(NodeServices.layer, use));
    }),
  );

  it.effect.each(
    ["folder/file", "link", "gone", "missing", "folder", "folder/file/below"].flatMap((name) =>
      [undefined, { force: true }, { recursive: true }].map((options) => ({ name, options })),
    ),
  )("removes $name with $options as Effect's file system does", ({ name, options }) =>
    Effect.gen(function* () {
      const use = (fileSystem: FileSystem.FileSystem, root: string) =>
        fileSystem.remove(`${root}/${name}`, options);
      expect(yield* answers(layerQuick, use)).toBe(yield* answers(NodeServices.layer, use));
    }),
  );

  it.effect.skipIf(!onLinux)("answers as Effect's file system does for paths at hand", () =>
    Effect.gen(function* () {
      const root = makeTree();
      NodeFS.writeFileSync(`${root}/secret`, "text", { mode: 0o000 });
      const names = [
        "folder",
        "link/file",
        "missing",
        "missing/below",
        "loop",
        "secret",
        "folder/file/below",
      ];
      const all = (fileSystem: FileSystem.FileSystem) =>
        Effect.forEach(names, (name) =>
          Effect.all([
            Effect.exit(fileSystem.access(`${root}/${name}`)),
            Effect.exit(fileSystem.access(`${root}/${name}`, { readable: true, writable: true })),
            Effect.exit(fileSystem.exists(`${root}/${name}`)),
            Effect.exit(fileSystem.stat(`${root}/${name}`)),
            Effect.exit(fileSystem.realPath(`${root}/${name}`)),
          ]),
        ).pipe(
          Effect.map((exits) =>
            JSON.stringify(
              exits,
              (_, value: unknown) => (typeof value === "bigint" ? `${value}n` : value),
              1,
            ),
          ),
        );
      const atHand = (name: string) => PathsAtHand.has(`${root}/${name}`);
      const quick = yield* FileSystem.FileSystem.pipe(Effect.provide(layerQuick));
      const slow = yield* FileSystem.FileSystem.pipe(Effect.provide(NodeServices.layer));
      const expected = yield* all(slow);
      expect(yield* all(quick)).toBe(expected);
      while (!["folder", "link/file", "missing", "missing/below", "secret"].every(atHand)) {
        expect(yield* all(quick)).toBe(expected);
        yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
      }
      expect(yield* all(quick)).toBe(expected);

      // Only that asking is cheap is remembered, never an answer.
      NodeFS.writeFileSync(`${root}/missing`, "here now");
      NodeFS.rmSync(`${root}/folder`, { recursive: true });
      NodeFS.symlinkSync(`${root}/missing`, `${root}/folder`);
      expect(yield* all(quick)).toBe(yield* all(slow));
      expect(yield* quick.exists(`${root}/missing`)).toBe(true);
      expect(yield* quick.realPath(`${root}/folder`)).toBe(`${root}/missing`);
    }),
  );

  it.effect.skipIf(!onLinux)("does not follow a path whose look hung and was given up", () =>
    Effect.gen(function* () {
      const root = makeTree();
      const path = `${root}/folder`;
      const layerHung = QuickFiles.layerFileSystem.pipe(
        Layer.provide(FileSystem.layerNoop({ access: () => Effect.never })),
      );
      const fileSystem = yield* FileSystem.FileSystem.pipe(Effect.provide(layerHung));
      const followed = vi.mocked(NodeFSP.realpath);
      followed.mockClear();
      for (let look = 0; look < 4; look++) {
        const fiber = yield* Effect.forkChild(fileSystem.access(path), { startImmediately: true });
        yield* Fiber.interrupt(fiber);
      }
      expect(followed).not.toHaveBeenCalled();
      expect(PathsAtHand.has(path)).toBe(false);
    }),
  );

  it.effect.skipIf(!onLinux)("leaves neither to the calls that take many steps", () =>
    Effect.gen(function* () {
      const root = makeTree();
      const slow: Array<string> = [];
      const layerCounting = QuickFiles.layerFileSystem.pipe(
        Layer.provide(
          FileSystem.layerNoop({
            realPath: (path) => Effect.sync(() => (slow.push(`realPath ${path}`), path)),
            remove: (path) => Effect.sync(() => void slow.push(`remove ${path}`)),
          }),
        ),
      );
      yield* Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        expect(yield* fileSystem.realPath(`${root}/link/file`)).toBe(`${root}/folder/file`);
        yield* fileSystem.remove(`${root}/folder/file`);
        yield* fileSystem.remove(`${root}/folder/file`, { force: true });
        expect(Exit.isSuccess(yield* Effect.exit(fileSystem.remove(`${root}/link`)))).toBe(true);
      }).pipe(Effect.provide(layerCounting));
      expect(slow).toEqual([]);
      expect(NodeFS.existsSync(`${root}/folder/file`)).toBe(false);
    }),
  );
});
