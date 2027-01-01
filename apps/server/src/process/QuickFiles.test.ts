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
  // Two length-prefixed records followed by the single byte in the archived file "ab".
  const archive = Buffer.concat([
    Buffer.from(new Uint32Array([4, 48, 44, 40]).buffer),
    Buffer.from('{"files":{"ab":{"size":1,"offset":"0"}}}x'),
  ]);

  it.effect("sees the actual archive before, during and after a download", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = NodeFS.realpathSync(makeTempDir("disk-archive-"));
      const file = `${root}/app.asar`;
      expect(yield* fs.exists(file)).toBe(false);
      for (const bytes of [archive.subarray(0, 4), archive]) {
        NodeFS.writeFileSync(`${root}/download`, bytes);
        NodeFS.renameSync(`${root}/download`, file);
        expect(yield* fs.exists(file)).toBe(true);
        expect(yield* fs.realPath(file)).toBe(file);
        const stat = yield* fs.stat(file);
        expect([stat.type, Number(stat.size)]).toEqual(["File", bytes.length]);
      }
      NodeFS.unlinkSync(file);
      expect(yield* fs.exists(file)).toBe(false);
    }).pipe(Effect.provide(layerQuick)),
  );

  it.effect.each(["app.asar", "APP.ASAR", "Folder.Asar/"])(
    "copies, saves and looks at %s as what it is on disk",
    (name) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = NodeFS.realpathSync(makeTempDir("disk-archive-names-"));
        const at = `${root}/${name}`;
        if (name.endsWith("/")) {
          yield* fs.makeDirectory(at);
          expect((yield* fs.stat(at)).type).toBe("Directory");
        } else {
          // What an attached file goes through on its way into a chat.
          yield* fs.writeFile(`${root}/upload`, archive);
          yield* fs.copyFile(`${root}/upload`, at);
          yield* fs.copyFile(at, `${root}/back`);
          expect(Buffer.from(yield* fs.readFile(`${root}/back`))).toEqual(archive);
          yield* fs.writeFileString(at, "text");
          expect(yield* fs.readFileString(at)).toBe("text");
          expect((yield* fs.stat(at)).type).toBe("File");
        }
        expect(yield* fs.exists(at)).toBe(true);
        expect(yield* fs.realPath(at)).toBe(at.replace(/\/$/, ""));
        yield* fs.remove(at, { recursive: true });
        expect(yield* fs.exists(at)).toBe(false);
      }).pipe(Effect.provide(layerQuick)),
  );

  it.effect("lists only real paths in a project and reads all bytes of its archive", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const file = NodePath.join("build", "app.asar");
      yield* fs.makeDirectory(`${root}/build`);
      yield* fs.writeFile(`${root}/part`, archive);
      yield* fs.rename(`${root}/part`, NodePath.join(root, file));
      const names = yield* fs.readDirectory(root, { recursive: true });
      expect(names.sort()).toEqual(["build", file]);
      expect(Buffer.from(yield* fs.readFile(NodePath.join(root, file)))).toEqual(archive);
    }).pipe(Effect.provide(layerQuick)),
  );

  it.effect("removes the whole transfer folder, including a nested archive", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = makeTempDir("transfer-");
      const staged = yield* Effect.scoped(
        Effect.gen(function* () {
          const dir = yield* fs.makeTempDirectoryScoped({ directory: root });
          NodeFS.mkdirSync(`${dir}/tree`);
          for (const name of ["tree/build.asar", "app.asar"]) {
            NodeFS.writeFileSync(`${dir}/part`, archive);
            NodeFS.renameSync(`${dir}/part`, `${dir}/${name}`);
          }
          yield* fs.remove(`${dir}/tree`, { recursive: true, force: true });
          expect(NodeFS.readdirSync(dir)).toEqual(["app.asar"]);
          return dir;
        }),
      );
      expect(NodeFS.existsSync(staged)).toBe(false);
    }).pipe(Effect.provide(layerQuick)),
  );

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
