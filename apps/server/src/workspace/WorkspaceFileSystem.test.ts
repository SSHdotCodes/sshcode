// @effect-diagnostics nodeBuiltinImport:off - FileSystem cannot create a FIFO.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import { vi } from "vite-plus/test";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import type { ProjectChangeEntryInput } from "@t3tools/contracts";
import { createPendingAttachmentId } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as QuickFiles from "../process/QuickFiles.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import { diskFiles as NodeFSP } from "./diskFiles.ts";
import { forgetOldDeletedEntries } from "./entryChanges.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

vi.mock("./diskFiles.ts", { spy: true });

const layerProject = WorkspaceFileSystem.layer.pipe(
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer))),
);

const layerTest = Layer.empty.pipe(
  Layer.provideMerge(layerProject),
  Layer.provideMerge(WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer))),
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
  Layer.provideMerge(
    ServerConfig.ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-workspace-files-test-",
    }),
  ),
  Layer.provideMerge(QuickFiles.layerFileSystem),
  Layer.provideMerge(NodeServices.layer),
);

/** A finished upload, as a drop leaves it before it is saved in the project. */
const makeUpload = Effect.fn("makeUpload")(function* (contents: string) {
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const attachmentId = createPendingAttachmentId(".bin");
  yield* writeTextFile(attachmentsDir, `${attachmentId}.bin`, contents);
  return { attachmentId, sizeBytes: Buffer.byteLength(contents) };
});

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

    it.effect("checks a save against the part of a long file beyond its preview", () =>
      Effect.gen(function* () {
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const relativePath = "long.txt";
        const prefix = "x".repeat(1024 * 1024);
        yield* writeTextFile(cwd, relativePath, prefix + "a");
        const preview = yield* files.readFile({ cwd, relativePath });
        expect(preview.truncated).toBe(true);
        expect(preview.revision).toBeUndefined();
        const read = files.readFile({ cwd, relativePath, includeTruncatedRevision: true });
        const first = yield* read;
        expect(first.contents.length).toBe(prefix.length);
        expect(first.revision).toBeDefined();
        yield* writeTextFile(cwd, relativePath, prefix + "b");
        const save = (ifRevision: string) =>
          files.writeFile({ cwd, relativePath, ifRevision, contents: "edit" });
        const failure = yield* save(first.revision!).pipe(Effect.flip);
        expect(failure).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFileChangedError);
        yield* save((yield* read).revision!);
        expect((yield* read).contents).toBe("edit");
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

    it.effect("does not take a name that ends with a space for the one without", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "notes.txt", "plain\n");
        yield* writeTextFile(cwd, "notes.txt ", "with a space\n");
        const relativePath = "notes.txt ";
        const file = yield* workspaceFileSystem.readFile({ cwd, relativePath });
        expect(file.contents).toBe("with a space\n");
        yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath,
          contents: "edited\n",
          ifRevision: file.revision!,
        });
        const read = (name: string) =>
          Effect.promise(() => NodeFSP.readFile(NodePath.join(cwd, name), "utf8"));
        expect([yield* read("notes.txt"), yield* read("notes.txt ")]).toEqual([
          "plain\n",
          "edited\n",
        ]);
      }),
    );

    it.effect("reads other encodings only for a client that will not save over them", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const read = (anyEncoding?: true) =>
          workspaceFileSystem.readFile({
            cwd,
            relativePath: "export.csv",
            ...(anyEncoding ? { anyEncoding } : {}),
          });
        const write = (bytes: Uint8Array) =>
          fileSystem.writeFile(path.join(cwd, "export.csv"), bytes);

        yield* write(Buffer.from("Name;Preis\r\nMüller;12,50", "latin1"));
        expect(yield* read(true)).toMatchObject({
          contents: "Name;Preis\r\nMüller;12,50",
          encoding: "Windows-1252",
          byteLength: 24,
        });
        expect(yield* read().pipe(Effect.flip)).toBeInstanceOf(
          WorkspaceFileSystem.WorkspaceBinaryFileError,
        );

        yield* write(Buffer.from("\uFEFFMüller", "utf16le"));
        expect(yield* read(true)).toMatchObject({ contents: "Müller", encoding: "UTF-16" });

        yield* write(Buffer.from("Müller"));
        expect(yield* read(true)).not.toHaveProperty("encoding");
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

  describe("saving an upload", () => {
    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "keeps a new script executable without giving other users execute permission",
      () =>
        Effect.gen(function* () {
          const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const cwd = yield* makeTempDir;
          const upload = yield* makeUpload("#!/bin/sh\n");
          const script = { cwd, relativePath: "run", upload, executeBits: 0o100 };
          const mode = () =>
            Effect.promise(
              async () => (await NodeFSP.stat(NodePath.join(cwd, "run"))).mode & 0o111,
            );
          yield* service.writeFile(script);
          expect(yield* mode()).toBe(0o100);
          const plain = { cwd, relativePath: "run", upload };
          const asked = yield* service.writeFile(plain);
          yield* service.writeFile({ ...plain, ifRevision: asked.conflict!.revision! });
          expect(yield* mode()).toBe(0o100);
        }),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "takes a name a Mac spells in parts for the same name",
      () =>
        Effect.gen(function* () {
          const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const cwd = yield* makeTempDir;
          const upload = yield* makeUpload("new");
          const stored = "docs/Übersicht.txt".normalize("NFC");
          const dropped = stored.normalize("NFD");
          yield* writeTextFile(cwd, stored, "old");

          const asked = yield* service.writeFile({ cwd, relativePath: dropped, upload });
          expect(asked.conflict?.revision).toBeTypeOf("string");
          const saved = yield* service.writeFile({
            cwd,
            relativePath: dropped,
            upload,
            ifRevision: asked.conflict!.revision!,
          });
          expect(saved).toEqual({ relativePath: stored });

          // A new one is spelled the way Git, agents and other computers write it.
          const another = "docs/é.txt".normalize("NFD");
          expect(yield* service.writeFile({ cwd, relativePath: another, upload })).toEqual({
            relativePath: another.normalize("NFC"),
          });
          const names = yield* Effect.promise(() => NodeFSP.readdir(NodePath.join(cwd, "docs")));
          expect(names.toSorted()).toEqual(
            ["Übersicht.txt", "é.txt"].map((n) => n.normalize("NFC")),
          );
          expect(
            yield* Effect.promise(() => NodeFSP.readFile(NodePath.join(cwd, stored), "utf8")),
          ).toBe("new");
        }),
    );
  });

  it.effect("checks a lost upload reply against all bytes without writing again", () =>
    Effect.gen(function* () {
      const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
      const cwd = yield* makeTempDir;
      const relativePath = "movie.bin";
      const prefix = "x".repeat(1024 * 1024);
      const upload = yield* makeUpload(prefix + "a");
      const input = { cwd, relativePath, upload };
      const check = { ...input, checkOnly: true } as const;
      yield* service.writeFile(input);
      expect((yield* service.writeFile(check)).conflict).toBeUndefined();
      expect((yield* service.writeFile(input)).conflict).toBeDefined();
      yield* writeTextFile(cwd, relativePath, prefix + "b");
      expect((yield* service.writeFile(check)).conflict).toBeDefined();
      expect((yield* service.writeFile({ ...check, relativePath: "gone" })).conflict).toBeDefined();
      expect(yield* Effect.promise(() => NodeFSP.readdir(cwd))).toEqual([relativePath]);
      const empty = { ...input, relativePath: "empty", upload: null };
      yield* service.writeFile(empty);
      expect((yield* service.writeFile({ ...empty, checkOnly: true })).conflict).toBeUndefined();
    }),
  );

  it.effect("saves an upload on a drive without hard links that has room for it only once", () =>
    Effect.gen(function* () {
      const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
      const cwd = yield* makeTempDir;
      const refuse = (code: string) => async () => {
        throw Object.assign(new Error(code), { code });
      };
      const link = vi.mocked(NodeFSP.link).mockImplementation(refuse("ENOTSUP"));
      const copy = vi.mocked(NodeFSP.copyFile).mockImplementation(refuse("ENOSPC"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          link.mockReset();
          copy.mockReset();
        }),
      );
      const input = { cwd, relativePath: "notes.txt", upload: yield* makeUpload("new") };
      const both = yield* Effect.all([service.writeFile(input), service.writeFile(input)], {
        concurrency: 2,
      });
      expect(both.filter((result) => result.conflict)).toHaveLength(1);
      const target = NodePath.join(cwd, "notes.txt");
      expect(yield* Effect.promise(() => NodeFSP.readFile(target, "utf8"))).toBe("new");

      // A rename that fails takes the name it had claimed back.
      const rename = vi.mocked(NodeFSP.rename).mockImplementationOnce(refuse("EIO"));
      yield* service.writeFile({ ...input, relativePath: "again.txt" }).pipe(Effect.flip);
      rename.mockReset();
      expect(yield* Effect.promise(() => NodeFSP.readdir(cwd))).toEqual(["notes.txt"]);
    }),
  );

  it.effect("git add -A during a drop cannot stage the unpublished file", () =>
    Effect.gen(function* () {
      const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
      const cwd = yield* makeTempDir;
      const git = (...args: string[]) =>
        NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" });
      git("init", "-q");
      const real = yield* Effect.promise(() => vi.importActual<typeof NodeFSP>("node:fs/promises"));
      let staged: string | undefined;
      const link = vi.mocked(NodeFSP.link).mockImplementationOnce(async (source, destination) => {
        git("add", "-A");
        staged = git("ls-files");
        return real.link(source, destination);
      });
      yield* service
        .writeFile({ cwd, relativePath: "movie.mov", upload: yield* makeUpload("data") })
        .pipe(Effect.ensuring(Effect.sync(() => link.mockReset())));
      expect(staged).toBe("");
      git("add", "-A");
      expect(git("ls-files")).toBe("movie.mov\n");
    }),
  );

  it.effect("clears away the half copy of a server that was killed, and nothing else", () =>
    Effect.gen(function* () {
      const { attachmentsDir } = yield* ServerConfig.ServerConfig;
      const cwd = yield* makeTempDir;
      const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
      const upload = yield* makeUpload("new");
      // What is on the disk at the moment a kill would hit, both folders.
      const killed: Array<[string, string]> = [];
      const link = vi.mocked(NodeFSP.link).mockImplementationOnce(async () => {
        for (const folder of [cwd, attachmentsDir])
          for (const name of await NodeFSP.readdir(folder))
            if (name.endsWith(".part")) {
              const file = NodePath.join(folder, name);
              if ((await NodeFSP.lstat(file)).isDirectory()) {
                for (const leaf of await NodeFSP.readdir(file)) {
                  const path = NodePath.join(file, leaf);
                  killed.push([path, await NodeFSP.readFile(path, "utf8")]);
                }
              } else killed.push([file, await NodeFSP.readFile(file, "utf8")]);
            }
        throw new Error("killed");
      });
      yield* service.writeFile({ cwd, relativePath: "film.mov", upload }).pipe(Effect.flip);
      link.mockReset();
      const parts = (folder: string) =>
        Effect.promise(async () =>
          (await NodeFSP.readdir(folder)).filter((name) => name.endsWith(".part")),
        );
      expect([...(yield* parts(cwd)), ...(yield* parts(attachmentsDir))]).toEqual([]);

      expect(killed.some(([, contents]) => contents === "new")).toBe(true);
      for (const [file, contents] of killed)
        yield* writeTextFile(NodePath.dirname(file), NodePath.basename(file), contents);
      const legacy = ".sshcode-00000000-0000-4000-8000-000000000001.part";
      yield* writeTextFile(cwd, legacy, "partial");
      yield* writeTextFile(attachmentsDir, legacy, NodePath.join(cwd, legacy));
      // A note can only ever name a copy of its own.
      yield* writeTextFile(cwd, "mine.txt", "keep");
      const forged = ".sshcode-00000000-0000-4000-8000-000000000000.part";
      yield* writeTextFile(attachmentsDir, forged, NodePath.join(cwd, "mine.txt"));
      const real = yield* Effect.promise(() => vi.importActual<typeof NodeFSP>("node:fs/promises"));
      const notes = new Set([
        ...killed.map(([file]) => file).filter((file) => file.startsWith(attachmentsDir)),
        NodePath.join(attachmentsDir, forged),
        NodePath.join(attachmentsDir, legacy),
      ]);
      expect(notes.size).toBe(3);
      const tidied = Promise.withResolvers<void>();
      const unlink = vi.mocked(NodeFSP.unlink).mockImplementation(async (file) => {
        await real.unlink(file);
        if (notes.delete(String(file)) && notes.size === 0) tidied.resolve();
      });
      yield* Effect.gen(function* () {
        const next = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        yield* next.writeFile({ cwd, relativePath: "film.mov", upload });
        yield* Effect.promise(() => tidied.promise);
      }).pipe(Effect.provide(Layer.fresh(layerProject)));
      unlink.mockReset();
      expect((yield* Effect.promise(() => NodeFSP.readdir(cwd))).toSorted()).toEqual([
        "film.mov",
        "mine.txt",
      ]);
      expect(yield* parts(attachmentsDir)).toEqual([]);
    }),
  );

  describe("writeFile", () => {
    it.effect("only recreates a missing file once, even if the answer was lost", () =>
      Effect.gen(function* () {
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const input = {
          cwd,
          relativePath: "notes.md",
          contents: "mine\n",
          createOnly: true,
        } as const;
        const saved = yield* files.writeFile(input);
        expect(yield* files.writeFile(input)).toEqual(saved);
        yield* writeTextFile(cwd, input.relativePath, "agent\n");
        const result = yield* files.writeFile(input).pipe(Effect.result);
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "WorkspaceFileChangedError" },
        });
        expect((yield* files.readFile(input)).contents).toBe("agent\n");
      }),
    );

    it.effect.each([
      "restore",
      "before first byte",
      "new file",
      "replaced",
      "edited in place",
      "existing empty file",
    ] as const)("a full disk leaves only files that were already there (%s)", (scenario) =>
      Effect.gen(function* () {
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const target = path.join(cwd, "notes.md");
        const edited = scenario === "replaced" || scenario === "edited in place";
        const createOnly = scenario === "restore" || scenario === "before first byte" || edited;
        const input = {
          cwd,
          relativePath: "notes.md",
          contents: "my edit",
          ...(createOnly ? { createOnly: true as const } : {}),
        };
        if (scenario === "existing empty file") yield* writeTextFile(cwd, input.relativePath, "");
        const { open } = yield* Effect.promise(() =>
          vi.importActual<typeof NodeFSP>("node:fs/promises"),
        );
        const full = Object.assign(new Error("disk full"), { code: "ENOSPC" });
        const patch = vi.mocked(NodeFSP.open).mockImplementation(async (...args) => {
          const handle = await open(...args);
          const write = handle.write.bind(handle);
          handle.write = async () => {
            if (scenario !== "before first byte") await write(Buffer.from("my"), 0, 2, 0);
            if (scenario === "replaced") await NodeFSP.unlink(target);
            if (edited) await NodeFSP.writeFile(target, "theirs");
            throw full;
          };
          return handle;
        });
        const error = yield* files
          .writeFile(input)
          .pipe(Effect.flip, Effect.ensuring(Effect.sync(() => patch.mockRestore())));
        expect(error).toMatchObject({ operation: "write-file", cause: full });
        if (edited) {
          expect((yield* files.readFile(input)).contents).toBe("theirs");
          expect(yield* files.writeFile(input).pipe(Effect.flip)).toBeInstanceOf(
            WorkspaceFileSystem.WorkspaceFileChangedError,
          );
          return;
        }
        expect(yield* Effect.promise(() => NodeFSP.readdir(cwd))).toEqual(
          scenario === "existing empty file" ? [input.relativePath] : [],
        );
        const result = yield* files.writeFile(input);
        expect(yield* files.writeFile(input)).toEqual(result);
        expect((yield* files.readFile(input)).contents).toBe(input.contents);
      }),
    );

    it.effect("refuses to recreate a file an agent puts back just before the open", () =>
      Effect.gen(function* () {
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const input = {
          cwd,
          relativePath: "notes.md",
          contents: "mine\n",
          createOnly: true,
        } as const;
        const { open } = yield* Effect.promise(() =>
          vi.importActual<typeof NodeFSP>("node:fs/promises"),
        );
        vi.mocked(NodeFSP.open).mockImplementationOnce(async (...args) => {
          await NodeFSP.writeFile(args[0], "agent\n");
          return open(...args);
        });
        const result = yield* files.writeFile(input).pipe(Effect.result);
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "WorkspaceFileChangedError" },
        });
        expect((yield* files.readFile(input)).contents).toBe("agent\n");
      }),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "never waits for the end of a pipe when saving a file",
      () =>
        Effect.gen(function* () {
          const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const relativePath = "notes.md";
          const target = path.join(cwd, relativePath);
          yield* writeTextFile(cwd, relativePath, "before\n");
          const { revision } = yield* files.readFile({ cwd, relativePath });
          const { open } = yield* Effect.promise(() =>
            vi.importActual<typeof NodeFSP>("node:fs/promises"),
          );
          // Between the revision check and the write, the file becomes a pipe.
          const readPipe = vi.fn().mockRejectedValue(new Error("would block forever"));
          vi.mocked(NodeFSP.open)
            .mockImplementationOnce(open)
            .mockImplementationOnce(async (...args) => {
              await NodeFSP.unlink(target);
              NodeChildProcess.execFileSync("mkfifo", [target]);
              const handle = await open(...args);
              // Opening a FIFO read-write keeps its own writer alive. Never actually wait for EOF.
              handle.readFile = readPipe;
              return handle;
            });

          const failure = yield* files
            .writeFile({ cwd, relativePath, contents: "edit", ifRevision: revision! })
            .pipe(Effect.flip);
          expect(readPipe).not.toHaveBeenCalled();
          expect(failure).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFileChangedError);
        }),
    );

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

    it.effect("lets only one window save through two hard links to the same file", () =>
      Effect.gen(function* () {
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const first = path.join(cwd, "first.md");
        const second = path.join(cwd, "second.md");
        yield* writeTextFile(cwd, "first.md", "opened\n");
        yield* Effect.promise(() => NodeFSP.link(first, second));
        const { revision } = yield* files.readFile({ cwd, relativePath: "first.md" });
        const saves = yield* Effect.all(
          ["first.md", "second.md"].map((relativePath) =>
            files
              .writeFile({ cwd, relativePath, contents: relativePath, ifRevision: revision! })
              .pipe(Effect.result),
          ),
          { concurrency: "unbounded" },
        );
        expect(saves.map((save) => save._tag).toSorted()).toEqual(["Failure", "Success"]);
        expect(yield* Effect.promise(() => NodeFSP.readFile(first, "utf8"))).toBe(
          saves[0]!._tag === "Success" ? "first.md" : "second.md",
        );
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

    it.effect.each(["retry", "before writing", "during writing"])(
      "reports a conflict when an editor replaces the open file (%s)",
      (when) =>
        Effect.gen(function* () {
          const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const relativePath = "notes.md";
          const target = path.join(cwd, relativePath);
          const backup = path.join(cwd, "old.md");
          yield* writeTextFile(cwd, relativePath, "opened\n");
          const { revision } = yield* files.readFile({ cwd, relativePath });
          const replace = async () => {
            await NodeFSP.rename(target, backup);
            await NodeFSP.writeFile(target, "agent\n");
          };
          const { open } = yield* Effect.promise(() =>
            vi.importActual<typeof NodeFSP>("node:fs/promises"),
          );
          if (when !== "retry") vi.mocked(NodeFSP.open).mockImplementationOnce(open);
          vi.mocked(NodeFSP.open).mockImplementationOnce(async (...args) => {
            const handle = await open(...args);
            if (when === "during writing") {
              const truncate = handle.truncate.bind(handle);
              handle.truncate = async (length) => {
                await truncate(length);
                await replace();
              };
            } else await replace();
            return handle;
          });

          const result = yield* files
            .writeFile({
              cwd,
              relativePath,
              ifRevision: revision!,
              contents: when === "retry" ? "opened\n" : "mine\n",
            })
            .pipe(Effect.result);
          expect(result).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "WorkspaceFileChangedError" },
          });
          expect(yield* Effect.promise(() => NodeFSP.readFile(target, "utf8"))).toBe("agent\n");
          if (when === "before writing")
            expect(yield* Effect.promise(() => NodeFSP.readFile(backup, "utf8"))).toBe("opened\n");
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

  describe("changeEntry", () => {
    const deletedId = (number: number) =>
      `5b1f0c9e-3d0a-4b7e-9c55-${`${number}`.padStart(12, "0")}`;
    const setup = Effect.gen(function* () {
      const { changeEntry } = yield* WorkspaceFileSystem.WorkspaceFileSystem;
      const cwd = yield* makeTempDir;
      const at = (name: string) => NodePath.join(cwd, name);
      const change = (input: ProjectChangeEntryInput["change"]) =>
        changeEntry({ cwd, change: input });
      return {
        cwd,
        at,
        change,
        /** Why it was refused. */
        refused: (input: ProjectChangeEntryInput["change"]) =>
          change(input).pipe(
            Effect.flip,
            Effect.map((error) => error.failure),
          ),
        read: (name: string) => Effect.promise(() => NodeFSP.readFile(at(name), "utf8")),
        names: (folder = "") =>
          Effect.promise(async () => (await NodeFSP.readdir(at(folder))).toSorted()),
      };
    });

    it.effect("creates files and folders, and never over something that is there", () =>
      Effect.gen(function* () {
        const { cwd, change, refused, read, names } = yield* setup;
        yield* change({ kind: "create", path: "src/new/a.ts", entryKind: "file" });
        yield* change({ kind: "create", path: "docs", entryKind: "directory" });
        expect(yield* read("src/new/a.ts")).toBe("");
        expect(yield* names()).toEqual(["docs", "src"]);

        yield* writeTextFile(cwd, "docs/plan.md", "words");
        for (const entryKind of ["file", "directory"] as const)
          expect(yield* refused({ kind: "create", path: "docs/plan.md", entryKind })).toBe(
            "exists",
          );
        expect(yield* read("docs/plan.md")).toBe("words");
      }),
    );

    it.effect("renames and moves, and never over something that is there", () =>
      Effect.gen(function* () {
        const { cwd, change, refused, read, names } = yield* setup;
        yield* writeTextFile(cwd, "a.txt", "a");
        yield* writeTextFile(cwd, "b.txt", "b");
        yield* writeTextFile(cwd, "folder/inner.txt", "inner");

        expect(yield* change({ kind: "move", path: "a.txt", to: "deep/er/A.txt" })).toEqual({
          path: "deep/er/A.txt",
        });
        expect(yield* read("deep/er/A.txt")).toBe("a");
        yield* change({ kind: "move", path: "folder", to: "renamed" });
        expect(yield* names()).toEqual(["b.txt", "deep", "renamed"]);

        expect(yield* refused({ kind: "move", path: "b.txt", to: "deep/er/A.txt" })).toBe("exists");
        expect(yield* refused({ kind: "move", path: "deep", to: "renamed" })).toBe("exists");
        expect(yield* refused({ kind: "move", path: "deep", to: "deep/er/deep" })).toBe(
          "inside_itself",
        );
        expect(yield* refused({ kind: "move", path: "a.txt", to: "c.txt" })).toBe("gone");
        expect([yield* read("deep/er/A.txt"), yield* read("b.txt")]).toEqual(["a", "b"]);
      }),
    );

    it.effect("does not delete or edit a lookalike when the requested name is gone", () =>
      Effect.gen(function* () {
        const { cwd, change, refused, read } = yield* setup;
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        yield* writeTextFile(cwd, "note", "same");
        const { revision } = yield* files.readFile({ cwd, relativePath: "note" });
        const reread = files.readFile({
          cwd,
          relativePath: "note ",
          includeTruncatedRevision: true,
        });
        expect(yield* reread.pipe(Effect.result)).toMatchObject({
          failure: { _tag: "WorkspaceFileSystemOperationError" },
        });
        const save = files.writeFile({
          cwd,
          relativePath: "note ",
          contents: "edit",
          ifRevision: revision!,
        });
        expect(yield* save.pipe(Effect.result)).toMatchObject({
          failure: { _tag: "WorkspaceFileChangedError" },
        });
        expect(yield* refused({ kind: "delete", path: "note ", deletedId: deletedId(21) })).toBe(
          "gone",
        );
        expect(yield* read("note")).toBe("same");

        const spaced = { path: " note", deletedId: deletedId(22) };
        yield* writeTextFile(cwd, spaced.path, "original");
        yield* change({ kind: "delete", ...spaced });
        yield* change({ kind: "restore", ...spaced });
        expect(yield* read(spaced.path)).toBe("original");
      }),
    );

    it.effect(
      "does not substitute an accent twin when deleting on a disk that distinguishes them",
      () =>
        Effect.gen(function* () {
          const { cwd, at, refused, read } = yield* setup;
          yield* writeTextFile(cwd, "é", "other");
          const path = "é".normalize("NFD");
          if (
            yield* Effect.promise(() =>
              NodeFSP.lstat(at(path)).then(
                () => true,
                () => false,
              ),
            )
          )
            return;
          expect(yield* refused({ kind: "delete", path, deletedId: deletedId(23) })).toBe("gone");
          expect(yield* read("é")).toBe("other");
        }),
    );

    it.effect("copies beside the original under a free name", () =>
      Effect.gen(function* () {
        const { cwd, change, read, names } = yield* setup;
        yield* writeTextFile(cwd, "notes.md", "words");
        yield* writeTextFile(cwd, "notes copy.md", "someone's");
        yield* writeTextFile(cwd, "v1.2/deep/a.txt", "a");
        expect((yield* change({ kind: "duplicate", path: "notes.md" })).path).toBe(
          "notes copy 2.md",
        );
        expect((yield* change({ kind: "duplicate", path: "v1.2" })).path).toBe("v1.2 copy");
        expect(yield* names()).toEqual([
          "notes copy 2.md",
          "notes copy.md",
          "notes.md",
          "v1.2",
          "v1.2 copy",
        ]);
        expect(yield* read("notes copy.md")).toBe("someone's");
        expect(yield* read("notes copy 2.md")).toBe("words");
        expect(yield* read("v1.2 copy/deep/a.txt")).toBe("a");
      }),
    );

    it.effect("copies and restores a project archive as one file, even inside Electron", () =>
      Effect.gen(function* () {
        const { cwd, at, change, names, read } = yield* setup;
        yield* writeTextFile(cwd, "build/download", "still downloading");
        yield* Effect.promise(() => NodeFSP.rename(at("build/download"), at("build/app.asar")));
        yield* change({ kind: "duplicate", path: "build" });
        yield* change({ kind: "duplicate", path: "build/app.asar" });
        const deletion = { path: "build/app.asar", deletedId: deletedId(31) };
        yield* change({ kind: "delete", ...deletion });
        expect(yield* names("build")).toEqual(["app copy.asar"]);
        yield* change({ kind: "restore", ...deletion });
        for (const path of ["build/app.asar", "build/app copy.asar", "build copy/app.asar"]) {
          yield* change({ kind: "move", path, to: path + ".bin" });
          expect(yield* read(path + ".bin")).toBe("still downloading");
        }
      }),
    );

    it.effect("opens, saves and measures a file named .asar on disk", () =>
      Effect.gen(function* () {
        const { cwd, at, change, read } = yield* setup;
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const relativePath = "download.asar";
        yield* change({ kind: "create", path: relativePath, entryKind: "file" });
        const { revision } = yield* files.readFile({ cwd, relativePath });
        yield* files.writeFile({ cwd, relativePath, contents: "partial", ifRevision: revision! });
        expect((yield* files.getMetadata({ paths: [at(relativePath)] })).entries).toEqual([
          { kind: "file", byteLength: 7 },
        ]);
        yield* change({ kind: "move", path: relativePath, to: "saved" });
        expect(yield* read("saved")).toBe("partial");
      }),
    );

    it.effect("puts back exactly what was deleted, unless the name is taken", () =>
      Effect.gen(function* () {
        const { cwd, at, change, refused, read, names } = yield* setup;
        yield* writeTextFile(cwd, "tool/run.sh", "echo hi");
        yield* writeTextFile(cwd, "kept.txt", "kept");
        yield* Effect.promise(async () => {
          await NodeFSP.chmod(at("tool/run.sh"), 0o755);
          await NodeFSP.symlink("../kept.txt", at("tool/link"));
        });
        const deletion = { path: "tool", deletedId: deletedId(1) };
        yield* change({ kind: "delete", ...deletion });
        expect(yield* names()).toEqual(["kept.txt"]);
        const back = { kind: "restore", ...deletion } as const;

        yield* writeTextFile(cwd, "tool", "a new one");
        expect(yield* refused(back)).toBe("exists");
        // An id that already holds something never takes a second thing.
        expect(yield* refused({ kind: "delete", ...deletion })).toBe("failed");
        expect(yield* read("tool")).toBe("a new one");
        yield* change({ kind: "move", path: "tool", to: "newer" });
        // Another project cannot take it, and neither can another name.
        const other = yield* setup;
        expect(yield* other.refused(back)).toBe("gone");
        expect(yield* refused({ ...back, path: "elsewhere" })).toBe("gone");
        expect(yield* refused({ ...back, deletedId: "../attachments" })).toBe("gone");
        expect(yield* refused({ kind: "delete", path: "newer", deletedId: "../x" })).toBe("failed");

        yield* change(back);
        expect(yield* read("tool/run.sh")).toBe("echo hi");
        const info = yield* Effect.promise(async () => ({
          mode: (await NodeFSP.stat(at("tool/run.sh"))).mode & 0o777,
          link: await NodeFSP.readlink(at("tool/link")),
        }));
        expect(info).toEqual({ mode: 0o755, link: "../kept.txt" });
        expect(yield* refused(back)).toBe("gone");
      }),
    );

    it.effect("keeps Undo available when a deleted file's record cannot be read once", () =>
      Effect.gen(function* () {
        const { cwd, change, refused, read } = yield* setup;
        const deletion = { path: "plan.txt", deletedId: deletedId(27) };
        yield* writeTextFile(cwd, deletion.path, "draft");
        yield* change({ kind: "delete", ...deletion });
        const restore = { kind: "restore", ...deletion } as const;
        vi.mocked(NodeFSP.readFile).mockRejectedValueOnce(
          Object.assign(new Error("disk unavailable"), { code: "EIO" }),
        );
        // "gone" tells the window to permanently forget this Undo.
        expect(yield* refused(restore)).toBe("failed");
        yield* change(restore);
        expect(yield* read(deletion.path)).toBe("draft");
        expect(yield* refused(restore)).toBe("gone");
      }),
    );

    it.effect("keeps what was deleted for a week", () =>
      Effect.gen(function* () {
        const { cwd, change, refused, read } = yield* setup;
        const deletedDir = NodePath.join(
          (yield* ServerConfig.ServerConfig).stateDir,
          "deleted-files",
        );
        yield* writeTextFile(cwd, "old/a.txt", "a");
        yield* writeTextFile(cwd, "new.txt", "new");
        const old = { path: "old", deletedId: deletedId(2) };
        const recent = { path: "new.txt", deletedId: deletedId(3) };
        yield* change({ kind: "delete", ...old });
        yield* change({ kind: "delete", ...recent });
        yield* Effect.promise(async () => {
          const now = (await NodeFSP.stat(NodePath.join(deletedDir, recent.deletedId))).mtimeMs;
          const eightDaysAgo = now / 1000 - 8 * 24 * 60 * 60;
          await NodeFSP.utimes(
            NodePath.join(deletedDir, old.deletedId),
            eightDaysAgo,
            eightDaysAgo,
          );
          await forgetOldDeletedEntries(deletedDir, now);
        });
        expect(yield* refused({ kind: "restore", ...old })).toBe("gone");
        yield* change({ kind: "restore", ...recent });
        expect(yield* read("new.txt")).toBe("new");
      }),
    );

    it.effect("changes a link itself, and never leaves the project or touches Git's data", () =>
      Effect.gen(function* () {
        const { cwd, at, change, refused, names } = yield* setup;
        const outside = yield* makeTempDir;
        yield* writeTextFile(outside, "precious.txt", "p");
        yield* writeTextFile(cwd, ".git/config", "[core]");
        yield* Effect.promise(async () => {
          await NodeFSP.symlink(outside, at("way-out"));
          await NodeFSP.symlink(NodePath.join(outside, "precious.txt"), at("link.txt"));
        });
        for (const path of ["way-out/precious.txt", "../x", "way-out/new/x"]) {
          expect(yield* refused({ kind: "delete", path, deletedId: deletedId(11) })).toBe(
            "outside",
          );
          expect(yield* refused({ kind: "create", path, entryKind: "file" })).toBe("outside");
          expect(yield* refused({ kind: "move", path: ".git", to: path })).toBe("git_data");
          expect(yield* refused({ kind: "move", path: "link.txt", to: path })).toBe("outside");
        }
        for (const path of [".git", ".git/config", "sub/.git/hooks/x", ".G\u200cit/config"])
          expect(yield* refused({ kind: "delete", path, deletedId: deletedId(12) })).toBe(
            "git_data",
          );
        yield* change({ kind: "delete", path: "link.txt", deletedId: deletedId(13) });
        yield* change({ kind: "delete", path: "way-out", deletedId: deletedId(14) });
        expect(yield* names()).toEqual([".git"]);
        expect(yield* Effect.promise(() => NodeFSP.readdir(outside))).toEqual(["precious.txt"]);
      }),
    );

    it.effect("does not move, duplicate or delete a nested Git worktree with its parent", () =>
      Effect.gen(function* () {
        const { cwd, refused, read } = yield* setup;
        yield* writeTextFile(cwd, "folder/sub/.git", "gitdir: ../../.git/modules/sub");
        yield* writeTextFile(cwd, "other/sub/.GiT", "gitdir: /repo/.git/worktrees/sub");
        for (const path of ["folder", "other"]) {
          expect(yield* refused({ kind: "move", path, to: "renamed" })).toBe("git_data");
          expect(yield* refused({ kind: "duplicate", path })).toBe("git_data");
          expect(yield* refused({ kind: "delete", path, deletedId: deletedId(25) })).toBe(
            "git_data",
          );
        }
        expect(yield* read("folder/sub/.git")).toBe("gitdir: ../../.git/modules/sub");
      }),
    );

    it.effect("keeps a repository that another worktree still points to in place", () =>
      Effect.gen(function* () {
        const { cwd, refused, read } = yield* setup;
        const path = "folder";
        const record = "folder/repo/.git/worktrees/edit/gitdir";
        yield* writeTextFile(cwd, record, "/other/edit/.git");
        expect(yield* refused({ kind: "move", path, to: "renamed" })).toBe("git_data");
        expect(yield* refused({ kind: "delete", path, deletedId: deletedId(28) })).toBe("git_data");
        expect(yield* refused({ kind: "duplicate", path })).toBe("git_data");
        expect(yield* read(record)).toBe("/other/edit/.git");
      }),
    );

    it.effect("takes an ordinary clone along with its folder, and back with Undo", () =>
      Effect.gen(function* () {
        const { cwd, change, read } = yield* setup;
        yield* writeTextFile(cwd, "other/repo/.git/HEAD", "ref: refs/heads/main");
        yield* change({ kind: "move", path: "other", to: "renamed" });
        yield* change({ kind: "delete", path: "renamed", deletedId: deletedId(26) });
        yield* change({ kind: "restore", path: "renamed", deletedId: deletedId(26) });
        expect(yield* read("renamed/repo/.git/HEAD")).toBe("ref: refs/heads/main");
      }),
    );

    it.effect("does not begin a copy that would fill the disk", () =>
      Effect.gen(function* () {
        const { cwd, at, refused, names } = yield* setup;
        yield* writeTextFile(cwd, "data/huge.bin", "");
        // It takes no room itself: nothing is written in it.
        yield* Effect.promise(() => NodeFSP.truncate(at("data/huge.bin"), 8 * 1024 ** 4));
        for (const path of ["data", "data/huge.bin"])
          expect(yield* refused({ kind: "duplicate", path })).toBe("failed");
        expect([yield* names(), yield* names("data")]).toEqual([["data"], ["huge.bin"]]);
      }),
    );

    // Nothing is refused to root, and Windows has no such rights.
    it.effect.skipIf((process.getuid?.() ?? 0) === 0)(
      "leaves everything where it was when the disk refuses",
      () =>
        Effect.gen(function* () {
          const { cwd, at, change, refused, read, names } = yield* setup;
          yield* writeTextFile(cwd, "locked/a.txt", "a");
          yield* writeTextFile(cwd, "b.txt", "b");
          yield* Effect.promise(() => NodeFSP.chmod(at("locked"), 0o555));
          expect(
            yield* refused({ kind: "delete", path: "locked/a.txt", deletedId: deletedId(15) }),
          ).toBe("failed");
          expect(yield* refused({ kind: "duplicate", path: "locked/a.txt" })).toBe("failed");
          expect(yield* refused({ kind: "move", path: "b.txt", to: "locked/b.txt" })).toBe(
            "failed",
          );
          expect([yield* read("locked/a.txt"), yield* read("b.txt")]).toEqual(["a", "b"]);
          yield* Effect.promise(() => NodeFSP.chmod(at("locked"), 0o755));
          expect(yield* names("locked")).toEqual(["a.txt"]);
          yield* change({ kind: "delete", path: "locked", deletedId: deletedId(16) });
        }),
    );
  });
});
