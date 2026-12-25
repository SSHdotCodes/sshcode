// @effect-diagnostics nodeBuiltinImport:off - FileSystem cannot create a FIFO.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";

import { vi } from "vite-plus/test";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

vi.mock("node:fs/promises", { spy: true });

const layerProject = WorkspaceFileSystem.layer.pipe(
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer))),
);

const layerTest = Layer.empty.pipe(
  Layer.provideMerge(layerProject),
  Layer.provideMerge(WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer))),
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
  Layer.provide(
    ServerConfig.ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-workspace-files-test-",
    }),
  ),
  Layer.provideMerge(NodeServices.layer),
);

const makeTempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({
    prefix: "t3code-workspace-files-",
  });
});

const writeTextFile = Effect.fn("writeTextFile")(function* (
  cwd: string,
  relativePath: string,
  contents = "",
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const absolutePath = path.join(cwd, relativePath);
  yield* fileSystem
    .makeDirectory(path.dirname(absolutePath), { recursive: true })
    .pipe(Effect.orDie);
  yield* fileSystem.writeFileString(absolutePath, contents).pipe(Effect.orDie);
});

it.effect("stalled previews time out but keep their OS read slots until the calls finish", () =>
  Effect.gen(function* () {
    const workspace = yield* WorkspaceFileSystem.WorkspaceFileSystem;
    const path = yield* Path.Path;
    const cwd = yield* makeTempDir;
    const file = path.join(cwd, "photo");
    yield* writeTextFile(cwd, "photo", "bytes");
    const bothStarted = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const resolved = Promise.withResolvers<void>();
    let opens = 0;
    const open = vi.mocked(NodeFSP.open).mockImplementation(async () => {
      if (++opens === 2) bothStarted.resolve();
      await finish.promise;
      throw new Error("offline");
    });
    const read = workspace.readFile({ cwd, relativePath: file }).pipe(Effect.flip);
    const first = yield* read.pipe(Effect.forkScoped);
    const header = yield* workspace.getMetadata({ paths: [file] }).pipe(Effect.forkScoped);
    yield* Effect.promise(() => bothStarted.promise);
    yield* TestClock.adjust("10 seconds");

    // Both callers have timed out. A third preview still cannot occupy a third worker.
    const realpath = vi.mocked(NodeFSP.realpath).mockImplementationOnce(async () => {
      resolved.resolve();
      return file;
    });
    const third = yield* read.pipe(Effect.forkScoped);
    yield* Effect.promise(() => resolved.promise);
    yield* TestClock.adjust("10 seconds");
    const returned = [first.pollUnsafe(), header.pollUnsafe(), third.pollUnsafe()];
    finish.resolve();
    realpath.mockReset();
    open.mockReset();
    expect(returned.every((result) => result !== undefined)).toBe(true);
    expect(opens).toBe(2);
    for (const request of [first, third]) {
      expect(yield* Fiber.join(request)).toMatchObject({
        _tag: "WorkspaceFileSystemOperationError",
        operation: "read",
      });
    }
    expect((yield* Fiber.join(header)).entries).toEqual([{ kind: "file", byteLength: 5 }]);
    expect((yield* workspace.readFile({ cwd, relativePath: file })).contents).toBe("bytes");
  }).pipe(Effect.provide(layerTest)),
);

it.layer(layerTest, { excludeTestServices: true })("WorkspaceFileSystemLive", (it) => {
  describe("getMetadata", () => {
    it.effect("expands home-relative paths on the server", () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const home = yield* makeTempDir;
        yield* writeTextFile(home, "file", "hello");
        expect(
          (yield* service
            .getMetadata({ paths: ["~/file"] })
            .pipe(Effect.provideService(HostProcess.HomeDirectory, home))).entries,
        ).toEqual([{ kind: "file", byteLength: 5 }]);
      }),
    );

    it.effect(
      "reports actual kinds for extensionless files, dotfiles, and dotted directories",
      () =>
        Effect.gen(function* () {
          const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          yield* writeTextFile(cwd, "custom-name", "hello");
          yield* writeTextFile(cwd, ".npmrc", "registry=test");
          yield* fs.makeDirectory(path.join(cwd, "folder.ts"));
          const file = path.join(cwd, "custom-name");
          const result = yield* service.getMetadata({
            paths: [
              file,
              path.join(cwd, ".npmrc"),
              path.join(cwd, "folder.ts"),
              file,
              path.join(cwd, "missing"),
              "relative-path",
            ],
          });
          expect(result.entries).toEqual([
            { kind: "file", byteLength: 5 },
            { kind: "file", byteLength: 13 },
            { kind: "directory" },
            { kind: "file", byteLength: 5 },
            null,
            null,
          ]);
        }),
    );

    it.effect("detects an extensionless script and image without returning their contents", () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const script = "#!/usr/bin/env python3\nprint('hello')\n";
        yield* writeTextFile(cwd, "run", script);
        const image = path.join(cwd, "image");
        yield* fs.writeFile(
          image,
          new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        );
        const archive = path.join(cwd, "archive");
        const emptyZip = new Uint8Array(22);
        emptyZip.set([0x50, 0x4b, 0x05, 0x06]);
        yield* fs.writeFile(archive, emptyZip);
        expect(
          (yield* service.getMetadata({ paths: [path.join(cwd, "run"), image, archive] })).entries,
        ).toEqual([
          { kind: "file", byteLength: script.length, mimeType: "text/x-python" },
          { kind: "file", byteLength: 8, mimeType: "image/png" },
          { kind: "file", byteLength: 22, mimeType: "application/zip" },
        ]);
      }),
    );

    it.effect.skipIf(!symlinksSupported)("follows file and directory symlinks", () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "target", "text");
        yield* fs.makeDirectory(path.join(cwd, "directory"));
        const fileLink = path.join(cwd, "file-link");
        const directoryLink = path.join(cwd, "directory-link");
        yield* fs.symlink(path.join(cwd, "target"), fileLink);
        yield* fs.symlink(path.join(cwd, "directory"), directoryLink);
        expect((yield* service.getMetadata({ paths: [fileLink, directoryLink] })).entries).toEqual([
          { kind: "file", byteLength: 4 },
          { kind: "directory" },
        ]);
      }),
    );
  });

  describe("readFile", () => {
    it.effect("reads UTF-8 files relative to the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "src/index.ts", "export const answer = 42;\n");

        const result = yield* workspaceFileSystem.readFile({
          cwd,
          relativePath: "src/index.ts",
        });

        expect(result).toEqual({
          relativePath: "src/index.ts",
          contents: "export const answer = 42;\n",
          byteLength: 26,
          truncated: false,
          revision: expect.any(String),
        });
      }),
    );

    it.effect("reads host files outside the workspace root by absolute path", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const outsideDir = yield* makeTempDir;
        yield* writeTextFile(outsideDir, "cleanup-report.md", "# Report\n");
        const absolutePath = path.join(outsideDir, "cleanup-report.md");

        const result = yield* workspaceFileSystem.readFile({
          cwd,
          relativePath: absolutePath,
        });

        expect(result).toEqual({
          relativePath: absolutePath,
          contents: "# Report\n",
          byteLength: 9,
          truncated: false,
          revision: expect.any(String),
        });
      }),
    );

    // Needs mkfifo; Windows has no FIFOs to reject.
    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "rejects a FIFO without blocking on open",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outsideDir = yield* makeTempDir;
          const fifoPath = path.join(outsideDir, "pipe");
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) =>
                NodeChildProcess.execFile("mkfifo", [fifoPath], (error) =>
                  error ? reject(error) : resolve(),
                ),
              ),
          );

          const error = yield* workspaceFileSystem
            .readFile({ cwd, relativePath: fifoPath })
            .pipe(Effect.flip);

          expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspacePathNotFileError);
          expect((yield* workspaceFileSystem.getMetadata({ paths: [fifoPath] })).entries).toEqual([
            { kind: "other" },
          ]);
        }),
    );

    it.effect("rejects reads outside the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;

        const error = yield* workspaceFileSystem
          .readFile({ cwd, relativePath: "../escape.md" })
          .pipe(Effect.flip);

        expect(error.message).toContain(
          "Workspace file path must be relative to the project root: ../escape.md",
        );
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "rejects symlinks that resolve outside the workspace root",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outsideDir = yield* makeTempDir;
          yield* writeTextFile(outsideDir, "secret.txt", "outside\n");
          yield* fileSystem.symlink(
            path.join(outsideDir, "secret.txt"),
            path.join(cwd, "linked-secret.txt"),
          );

          const error = yield* workspaceFileSystem
            .readFile({ cwd, relativePath: "linked-secret.txt" })
            .pipe(Effect.flip);
          const resolvedWorkspaceRoot = yield* fileSystem.realPath(cwd);
          const resolvedPath = yield* fileSystem.realPath(path.join(outsideDir, "secret.txt"));

          expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
          expect(error).toMatchObject({
            workspaceRoot: cwd,
            relativePath: "linked-secret.txt",
            resolvedWorkspaceRoot,
            resolvedPath,
          });
          expect("cause" in error).toBe(false);
        }),
    );

    it.effect("rejects directories without manufacturing an I/O cause", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* fileSystem.makeDirectory(path.join(cwd, "src"));

        const error = yield* workspaceFileSystem
          .readFile({ cwd, relativePath: "src" })
          .pipe(Effect.flip);
        const resolvedPath = yield* fileSystem.realPath(path.join(cwd, "src"));

        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspacePathNotFileError);
        expect(error).toMatchObject({
          workspaceRoot: cwd,
          relativePath: "src",
          resolvedPath,
        });
        expect("cause" in error).toBe(false);
      }),
    );

    it.effect.each([
      { name: "a NUL byte", bytes: [0x61, 0, 0x62] },
      { name: "invalid UTF-8", bytes: [0x63, 0x61, 0x66, 0xe9] },
    ])("rejects files with $name without leaking their contents", ({ bytes }) =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const absolutePath = path.join(cwd, "asset.bin");
        yield* fileSystem.writeFile(absolutePath, Uint8Array.from(bytes));

        const error = yield* workspaceFileSystem
          .readFile({ cwd, relativePath: "asset.bin" })
          .pipe(Effect.flip);
        const resolvedPath = yield* fileSystem.realPath(absolutePath);

        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceBinaryFileError);
        expect(error).toMatchObject({
          workspaceRoot: cwd,
          relativePath: "asset.bin",
          resolvedPath,
        });
        expect("cause" in error).toBe(false);
        expect("contents" in error).toBe(false);
      }),
    );

    it.effect("preserves the real cause and path for I/O failures", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const resolvedPath = path.join(cwd, "missing.txt");

        const error = yield* workspaceFileSystem
          .readFile({ cwd, relativePath: "missing.txt" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFileSystemOperationError);
        expect(error).toMatchObject({
          workspaceRoot: cwd,
          relativePath: "missing.txt",
          resolvedPath,
          operationPath: resolvedPath,
          operation: "realpath-target",
        });
        expect(error.cause).toBeInstanceOf(Error);
        expect((error.cause as NodeJS.ErrnoException).code).toBe("ENOENT");
      }),
    );
  });

  describe("writeFile", () => {
    it.effect("writes files relative to the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const result = yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "plans/effect-rpc.md",
          contents: "# Plan\n",
        });
        const saved = yield* fileSystem
          .readFileString(path.join(cwd, "plans/effect-rpc.md"))
          .pipe(Effect.orDie);

        expect(result).toEqual({
          relativePath: "plans/effect-rpc.md",
          revision: expect.any(String),
        });
        expect(saved).toBe("# Plan\n");
      }),
    );

    it.effect("saves an edit only on the contents it was made on", () =>
      Effect.gen(function* () {
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const relativePath = "notes.md";
        yield* writeTextFile(cwd, relativePath, "opened\n");
        const opened = yield* files.readFile({ cwd, relativePath });
        const save = (contents: string, ifRevision = opened.revision!) =>
          files.writeFile({ cwd, relativePath, contents, ifRevision });
        const onDisk = fileSystem.readFileString(path.join(cwd, relativePath)).pipe(Effect.orDie);

        // An agent changed the file while it was open.
        yield* writeTextFile(cwd, relativePath, "the agent's\n");
        const refused = yield* save("mine\n").pipe(Effect.flip);
        expect(refused).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFileChangedError);
        expect(yield* onDisk).toBe("the agent's\n");

        const latest = yield* files.readFile({ cwd, relativePath });
        const saved = yield* save("both\n", latest.revision);
        expect(yield* onDisk).toBe("both\n");
        expect(saved.revision).toBe((yield* files.readFile({ cwd, relativePath })).revision);
        // The answer was lost, so the same save came again.
        expect(yield* save("both\n", latest.revision)).toEqual(saved);

        yield* fileSystem.remove(path.join(cwd, relativePath)).pipe(Effect.orDie);
        expect(yield* save("mine\n", saved.revision).pipe(Effect.flip)).toBeInstanceOf(
          WorkspaceFileSystem.WorkspaceFileChangedError,
        );
      }),
    );

    it.effect("lets only one of two windows save over the same contents", () =>
      Effect.gen(function* () {
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const mine = "m".repeat(90_000);
        const theirs = "t".repeat(50_000);
        for (let round = 0; round < 40; round++) {
          const relativePath = `notes-${round}.md`;
          yield* writeTextFile(cwd, relativePath, "o".repeat(20_000));
          const { revision } = yield* files.readFile({ cwd, relativePath });
          const [first, second] = yield* Effect.all(
            [mine, theirs].map((contents) =>
              files
                .writeFile({ cwd, relativePath, contents, ifRevision: revision! })
                .pipe(Effect.result),
            ),
            { concurrency: "unbounded" },
          );
          expect([first!._tag, second!._tag].toSorted()).toEqual(["Failure", "Success"]);
          expect(yield* fileSystem.readFileString(path.join(cwd, relativePath))).toBe(
            first!._tag === "Success" ? mine : theirs,
          );
        }
      }),
    );

    it.effect("does not save over what an agent wrote right after the check", () =>
      Effect.gen(function* () {
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const relativePath = "notes.md";
        const filePath = path.join(cwd, relativePath);
        yield* writeTextFile(cwd, relativePath, "opened\n");
        const { revision } = yield* files.readFile({ cwd, relativePath });
        const { open } = yield* Effect.promise(() =>
          vi.importActual<typeof import("node:fs/promises")>("node:fs/promises"),
        );
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            vi.mocked(NodeFSP.open).mockImplementation(async (target, flags, mode) => {
              // The first open is the check, the second one is the write.
              if (target === filePath && vi.mocked(NodeFSP.open).mock.calls.length === 2)
                await NodeFSP.writeFile(filePath, "the agent's\n");
              return open(target, flags, mode);
            }),
          ),
          () => Effect.sync(() => vi.mocked(NodeFSP.open).mockRestore()),
        );
        vi.mocked(NodeFSP.open).mockClear();

        const refused = yield* files
          .writeFile({ cwd, relativePath, contents: "mine\n", ifRevision: revision! })
          .pipe(Effect.flip);

        expect(refused).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFileChangedError);
        expect(yield* fileSystem.readFileString(filePath)).toBe("the agent's\n");
      }),
    );

    it.effect("keeps the byte-order mark a file starts with", () =>
      Effect.gen(function* () {
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const path = yield* Path.Path;
        const relativePath = "Program.cs";
        const onDisk = Effect.promise(() => NodeFSP.readFile(path.join(cwd, relativePath), "utf8"));
        yield* writeTextFile(cwd, relativePath, "\uFEFFusing System;\r\n");
        const opened = yield* files.readFile({ cwd, relativePath });
        expect(opened.contents).toBe("using System;\r\n");

        const save = files.writeFile({
          cwd,
          relativePath,
          contents: "using System.IO;\r\n",
          ifRevision: opened.revision!,
        });
        const saved = yield* save;
        expect(yield* onDisk).toBe("\uFEFFusing System.IO;\r\n");
        expect(saved.revision).toBe((yield* files.readFile({ cwd, relativePath })).revision);
        // The answer was lost, so the same save came again.
        expect(yield* save).toEqual(saved);

        yield* files.writeFile({ cwd, relativePath, contents: "\uFEFFclass A;\r\n" });
        expect(yield* onDisk).toBe("\uFEFFclass A;\r\n");
      }),
    );

    it.effect("goes on saving a file that an edit takes past the size an editor opens", () =>
      Effect.gen(function* () {
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const relativePath = "data.json";
        const almost = "x".repeat(1024 * 1024);
        yield* writeTextFile(cwd, relativePath, almost);
        let { revision } = yield* files.readFile({ cwd, relativePath });
        for (const contents of [`${almost}a`, `${almost}ab`]) {
          const saved = yield* files.writeFile({
            cwd,
            relativePath,
            contents,
            ifRevision: revision!,
          });
          revision = saved.revision;
        }
      }),
    );

    it.effect.each(["a much longer replacement text\n", "new\n"])(
      "keeps the old file when the disk fills while saving %j",
      (contents) =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const cwd = yield* makeTempDir;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const file = path.join(cwd, "a.ts");
          yield* writeTextFile(cwd, "a.ts", "old text that matters\n");
          vi.mocked(NodeFSP.open).mockImplementationOnce(async (...args) => {
            const handle = await NodeFSP.open(...args);
            const write = handle.write.bind(handle) as (
              ...input: Array<unknown>
            ) => Promise<unknown>;
            let full = true;
            handle.write = (async (
              bytes: Uint8Array,
              offset: number,
              length: number,
              at: number,
            ) => {
              if (!full) return write(bytes, offset, length, at);
              full = false;
              // Part of the text lands before the disk runs out.
              await write(bytes, offset, 2, at);
              throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
            }) as typeof handle.write;
            return handle;
          });

          const error = yield* workspaceFileSystem
            .writeFile({ cwd, relativePath: "a.ts", contents })
            .pipe(Effect.flip);

          expect(error).toMatchObject({ operation: "write-file" });
          expect(yield* fileSystem.readFileString(file).pipe(Effect.orDie)).toBe(
            "old text that matters\n",
          );
        }),
    );

    it.effect("leaves nothing of a longer old file behind and keeps its hard links", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "a.ts", "a long old text\n");
        yield* Effect.promise(() => NodeFSP.link(path.join(cwd, "a.ts"), path.join(cwd, "b.ts")));

        yield* workspaceFileSystem.writeFile({ cwd, relativePath: "a.ts", contents: "new\n" });

        expect(yield* fileSystem.readFileString(path.join(cwd, "b.ts")).pipe(Effect.orDie)).toBe(
          "new\n",
        );
      }),
    );

    it.effect("rejects writes by absolute path", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const outsideDir = yield* makeTempDir;
        const absolutePath = path.join(outsideDir, "cleanup-report.md");

        const error = yield* workspaceFileSystem
          .writeFile({ cwd, relativePath: absolutePath, contents: "# Edited\n" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
      }),
    );

    it.effect("invalidates workspace entry search cache after writes", () =>
      Effect.gen(function* () {
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "src/existing.ts", "export {};\n");

        const beforeWrite = yield* workspaceEntries.list({ cwd });
        expect(beforeWrite.entries.some((entry) => entry.path === "plans/effect-rpc.md")).toBe(
          false,
        );

        yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "plans/effect-rpc.md",
          contents: "# Plan\n",
        });

        const afterWrite = yield* workspaceEntries.list({ cwd });
        expect(afterWrite.entries).toEqual(
          expect.arrayContaining([expect.objectContaining({ path: "plans/effect-rpc.md" })]),
        );
        expect(afterWrite.truncated).toBe(false);
      }),
    );

    it.effect("rejects writes outside the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;

        const error = yield* workspaceFileSystem
          .writeFile({
            cwd,
            relativePath: "../escape.md",
            contents: "# nope\n",
          })
          .pipe(Effect.flip);

        expect(error.message).toContain(
          "Workspace file path must be relative to the project root: ../escape.md",
        );

        const escapedPath = path.resolve(cwd, "..", "escape.md");
        const escapedStat = yield* fileSystem
          .stat(escapedPath)
          .pipe(Effect.orElseSucceed(() => null));
        expect(escapedStat).toBeNull();
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "rejects writes through symlinks that resolve outside the workspace root",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outsideDir = yield* makeTempDir;
          yield* writeTextFile(outsideDir, "existing.md", "outside\n");
          yield* fileSystem.symlink(outsideDir, path.join(cwd, "linked-dir"));
          yield* fileSystem.symlink(
            path.join(outsideDir, "existing.md"),
            path.join(cwd, "linked-file.md"),
          );
          yield* fileSystem.symlink(
            path.join(outsideDir, "missing.md"),
            path.join(cwd, "dangling.md"),
          );

          for (const relativePath of [
            "linked-dir/new.md",
            "linked-dir/nested/new.md",
            "linked-file.md",
          ]) {
            const error = yield* workspaceFileSystem
              .writeFile({ cwd, relativePath, contents: "# nope\n" })
              .pipe(Effect.flip);
            expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
          }
          const danglingError = yield* workspaceFileSystem
            .writeFile({ cwd, relativePath: "dangling.md", contents: "# nope\n" })
            .pipe(Effect.flip);
          expect(danglingError).toBeInstanceOf(
            WorkspaceFileSystem.WorkspaceFileSystemOperationError,
          );
          expect(danglingError).toMatchObject({ operation: "realpath-target" });

          expect((yield* fileSystem.readDirectory(outsideDir)).toSorted()).toEqual(["existing.md"]);
          expect(yield* fileSystem.readFileString(path.join(outsideDir, "existing.md"))).toBe(
            "outside\n",
          );
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "writes through symlinks that stay inside the workspace root",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const parentDir = yield* makeTempDir;
          const cwd = path.join(parentDir, "workspace");
          const cwdAlias = path.join(parentDir, "workspace-alias");
          yield* writeTextFile(cwd, "docs/README.md", "old\n");
          yield* fileSystem.symlink(path.join(cwd, "docs"), path.join(cwd, "docs-alias"));
          yield* fileSystem.symlink("docs/README.md", path.join(cwd, "README.md"));
          yield* fileSystem.symlink(cwd, cwdAlias);

          yield* workspaceFileSystem.writeFile({
            cwd,
            relativePath: "docs-alias/plans/plan.md",
            contents: "# Plan\n",
          });
          yield* workspaceFileSystem.writeFile({
            cwd,
            relativePath: "README.md",
            contents: "new\n",
          });
          yield* workspaceFileSystem.writeFile({
            cwd: cwdAlias,
            relativePath: "notes.md",
            contents: "notes\n",
          });
          // `..` after a link in cwd is resolved by name, as for the relative path.
          yield* fileSystem.symlink(path.join(cwd, "docs/plans"), path.join(cwd, "plans-alias"));
          yield* workspaceFileSystem.writeFile({
            cwd: `${path.join(cwd, "plans-alias")}${path.sep}..`,
            relativePath: "dotdot.md",
            contents: "dotdot\n",
          });

          expect(yield* fileSystem.readFileString(path.join(cwd, "docs/plans/plan.md"))).toBe(
            "# Plan\n",
          );
          expect(yield* fileSystem.readFileString(path.join(cwd, "docs/README.md"))).toBe("new\n");
          expect(yield* fileSystem.readLink(path.join(cwd, "README.md"))).toBe("docs/README.md");
          expect(yield* fileSystem.readFileString(path.join(cwd, "notes.md"))).toBe("notes\n");
          expect(yield* fileSystem.readFileString(path.join(cwd, "dotdot.md"))).toBe("dotdot\n");
        }),
    );

    // On Windows `\` is a separator, so the name cannot exist there.
    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "keeps a backslash in a file name as part of the name",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const cwd = yield* makeTempDir;
          yield* writeTextFile(cwd, "a\\b.md", "old\n");

          yield* workspaceFileSystem.writeFile({ cwd, relativePath: "a\\b.md", contents: "new\n" });

          expect(
            (yield* workspaceFileSystem.readFile({ cwd, relativePath: "a\\b.md" })).contents,
          ).toBe("new\n");
          expect(yield* fileSystem.readDirectory(cwd)).toEqual(["a\\b.md"]);
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "does not follow a symlink swapped in while checking ifRevision",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outsideDir = yield* makeTempDir;
          const secretPath = path.join(outsideDir, "secret.txt");
          yield* writeTextFile(cwd, "note.md", "inside\n");
          yield* writeTextFile(outsideDir, "secret.txt", "outside-secret\n");
          const targetPath = yield* fileSystem.realPath(path.join(cwd, "note.md"));
          const actual = yield* Effect.promise(() =>
            vi.importActual<typeof NodeFSP>("node:fs/promises"),
          );
          let swapped = false;
          const swapToSecret = async () => {
            if (swapped) return;
            swapped = true;
            await actual.rm(targetPath);
            await actual.symlink(secretPath, targetPath);
          };
          const lstatSpy = vi.mocked(NodeFSP.lstat).mockImplementation(async (p, ...args) => {
            const stat = await actual.lstat(p, ...args);
            if (String(p) === targetPath) await swapToSecret();
            return stat;
          });
          const openSpy = vi.mocked(NodeFSP.open).mockImplementation(async (p, flags, ...args) => {
            const handle = await actual.open(p, flags, ...args);
            if (String(p) === targetPath) await swapToSecret();
            return handle;
          });
          try {
            const error = yield* workspaceFileSystem
              .writeFile({
                cwd,
                relativePath: "note.md",
                contents: "outside-secret\n",
                ifRevision: "stale-revision",
              })
              .pipe(Effect.flip);
            expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFileChangedError);
          } finally {
            lstatSpy.mockRestore();
            openSpy.mockRestore();
          }
        }),
    );
  });
});
