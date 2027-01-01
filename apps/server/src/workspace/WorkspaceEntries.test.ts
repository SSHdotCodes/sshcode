import * as NodeServices from "@effect/platform-node/NodeServices";
import { FileFinder } from "@ff-labs/fff-node";
import { it, afterEach, describe, expect } from "@effect/vitest";
import {
  FilesystemBrowseResult,
  ProjectListEntriesResult,
  ProjectSearchContentsResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { diskFiles as NodeFSP } from "./diskFiles.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";

vi.mock("./diskFiles.ts", async (importOriginal) => {
  const { diskFiles } = await importOriginal<typeof import("./diskFiles.ts")>();
  return { diskFiles: { ...diskFiles, readdir: vi.fn(diskFiles.readdir) } };
});

const encodeList = Schema.encodeEffect(ProjectListEntriesResult);
const encodeContents = Schema.encodeEffect(ProjectSearchContentsResult);
const encodeBrowsed = Schema.encodeEffect(FilesystemBrowseResult);

const layerTest = Layer.empty.pipe(
  Layer.provideMerge(WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer))),
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provide(
    ServerConfig.ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-workspace-entries-test-",
    }),
  ),
  Layer.provideMerge(NodeServices.layer),
);

const makeTempDir = Effect.fn(function* (opts?: { prefix?: string; git?: boolean }) {
  const fileSystem = yield* FileSystem.FileSystem;
  const dir = yield* fileSystem.makeTempDirectoryScoped({
    prefix: opts?.prefix ?? "t3code-workspace-entries-",
  });
  if (opts?.git) {
    yield* git(dir, ["init"]);
  }
  return dir;
});

function writeTextFile(
  cwd: string,
  relativePath: string,
  contents = "",
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const absolutePath = path.join(cwd, relativePath);
    yield* fileSystem.makeDirectory(path.dirname(absolutePath), { recursive: true });
    yield* fileSystem.writeFileString(absolutePath, contents);
  });
}

const git = (cwd: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
  Effect.gen(function* () {
    const process = yield* VcsProcess.VcsProcess;
    const result = yield* process.run({
      operation: "WorkspaceEntries.test.git",
      command: "git",
      cwd,
      args,
      ...(env ? { env } : {}),
      timeoutMs: 10_000,
    });
    return result.stdout.trim();
  });

const searchWorkspaceEntries = (input: {
  cwd: string;
  query: string;
  limit: number;
  kind?: "file" | "directory";
}) =>
  Effect.gen(function* () {
    const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
    return yield* workspaceEntries.search(input);
  });

const appendSeparator = (input: string) =>
  Effect.map(HostProcess.Platform, (platform) =>
    input.endsWith("/") || input.endsWith("\\")
      ? input
      : `${input}${platform === "win32" ? "\\" : "/"}`,
  );

it.layer(layerTest, { excludeTestServices: true })("WorkspaceEntries", (it) => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("list", () => {
    it.effect("lists immediate children including ignored and empty directories", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ git: true });
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "tracked.txt");
        yield* git(cwd, ["add", "tracked.txt"]);
        yield* writeTextFile(cwd, ".gitignore", "node_modules/\n.env\ntracked.txt\n");
        yield* writeTextFile(cwd, ".env", "secret=value");
        const platform = yield* HostProcess.Platform;
        if (platform !== "win32") yield* writeTextFile(cwd, ":(draft).md");
        yield* writeTextFile(cwd, "node_modules/pkg/index.js");
        yield* writeTextFile(cwd, "src/index.ts");
        yield* fileSystem.makeDirectory(path.join(cwd, "empty"));

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const root = yield* workspaceEntries.list({ cwd, directoryPath: "" });
        expect(root.entries).toEqual(
          expect.arrayContaining([
            { path: ".env", kind: "file", ignored: true },
            { path: "node_modules", kind: "directory", ignored: true },
            { path: "src", kind: "directory" },
            { path: "empty", kind: "directory" },
            { path: "tracked.txt", kind: "file" },
            ...(platform === "win32" ? [] : [{ path: ":(draft).md", kind: "file" }]),
          ]),
        );
        expect(root.entries.some((entry) => entry.path.includes("/"))).toBe(false);
        expect(root.entries.some((entry) => entry.path === ".git")).toBe(false);
        expect(root.truncated).toBe(false);
        expect(yield* workspaceEntries.list({ cwd, directoryPath: "node_modules/pkg" })).toEqual({
          entries: [{ path: "node_modules/pkg/index.js", kind: "file", ignored: true }],
          truncated: false,
        });
        expect(yield* workspaceEntries.list({ cwd, directoryPath: "empty" })).toEqual({
          entries: [],
          truncated: false,
        });
      }),
    );

    it.effect("a file named only with a space does not cost the whole list", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const cwd = yield* makeTempDir();
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, " ", "needle");
        yield* writeTextFile(cwd, "a.txt", "needle");
        yield* writeTextFile(cwd, "src/ ", "needle");
        yield* fileSystem.makeDirectory(path.join(cwd, "  "));

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const paths = (result: ProjectListEntriesResult) =>
          result.entries.map((entry) => entry.path).toSorted();

        const root = yield* encodeList(yield* workspaceEntries.list({ cwd, directoryPath: "" }));
        expect(paths(root)).toEqual(["a.txt", "src"]);
        const all = yield* encodeList(yield* workspaceEntries.list({ cwd }));
        expect(paths(all)).toEqual(expect.arrayContaining(["a.txt"]));
        expect(paths(all).filter((entry) => /(^|\/)\s*$/u.test(entry))).toEqual([]);
        expect((yield* workspaceEntries.list({ cwd, directoryPath: "src" })).entries).toEqual([]);
        const contents = yield* workspaceEntries.searchContents({
          cwd,
          query: "needle",
          limit: 10,
          caseSensitive: false,
          wholeWord: false,
          useRegex: false,
        });
        expect(contents.matches.map((match) => match.path)).toEqual(["a.txt"]);
        yield* encodeContents(contents);
        const browsed = yield* workspaceEntries.browse({ partialPath: `${cwd}/` });
        yield* encodeBrowsed(browsed);
        expect(browsed.entries.map((entry) => entry.name)).toEqual(["src"]);
      }),
    );

    it.effect("checks the index only for possible ignores when expanding a source folder", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ git: true });
        yield* writeTextFile(cwd, ".gitignore", "*.map\nvendor/\n");
        yield* Effect.forEach(
          Array.from({ length: 80 }, (_, i) => `src/file-${i}.ts`),
          (name) => writeTextFile(cwd, name),
          { concurrency: 8, discard: true },
        );
        yield* writeTextFile(cwd, "src/vendor/lib/file.ts");
        yield* writeTextFile(cwd, "src/kept.map");
        yield* writeTextFile(cwd, "src/built.map");
        yield* git(cwd, ["add", "-f", "src/kept.map", "src/vendor/lib/file.ts"]);
        const run = vi.spyOn(yield* VcsProcess.VcsProcess, "run");
        const workspace = yield* WorkspaceEntries.WorkspaceEntries;
        const { entries } = yield* workspace.list({ cwd, directoryPath: "src" });
        expect(entries).toHaveLength(83);
        expect(entries.filter((entry) => entry.ignored).map((entry) => entry.path)).toEqual([
          "src/built.map",
        ]);
        const indexed = run.mock.calls.filter(
          ([request]) =>
            request.args.includes("check-ignore") && !request.args.includes("--no-index"),
        );
        expect(
          indexed.flatMap(([request]) => request.stdin?.split("\0").filter(Boolean) ?? []),
        ).toHaveLength(3);
      }),
    );

    it.effect("labels the children of wide folders exactly as git does for each child", () =>
      Effect.gen(function* () {
        // Above 1,000 children, listing first asks whether the whole folder is ignored.
        const cwd = yield* makeTempDir({ git: true });
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcess.Platform;
        yield* writeTextFile(cwd, ".gitignore", "node_modules/\ndist/\n\\[id\\]/\n*.map\n:foo/\n");
        yield* Effect.forEach(
          [
            "node_modules",
            "dist",
            "[id]",
            "src",
            ...(platform !== "win32" ? [":foo"] : []),
          ].flatMap((directory) =>
            Array.from({ length: 1001 }, (_, index) => `${directory}/pkg-${index}.js`),
          ),
          (relativePath) => writeTextFile(cwd, relativePath),
          { concurrency: 32, discard: true },
        );
        for (const relativePath of [
          "dist/kept.js",
          "dist/vendored/index.js",
          "i/page.tsx",
          "[id]/page.tsx",
          "src/bundle.map",
        ]) {
          yield* writeTextFile(cwd, relativePath);
        }
        yield* git(cwd, ["add", "-f", "dist/kept.js", "dist/vendored/index.js", "i/page.tsx"]);
        if (platform !== "win32") {
          yield* fileSystem.symlink(path.join(cwd, "src"), path.join(cwd, "node_modules/link"));
        }

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const run = vi.spyOn(yield* VcsProcess.VcsProcess, "run");
        for (const { directoryPath, ignored, except } of [
          { directoryPath: "node_modules", ignored: true, except: [] },
          // A force-tracked file and a folder holding tracked files stay unignored.
          { directoryPath: "dist", ignored: true, except: ["dist/kept.js", "dist/vendored"] },
          // git reads `[id]/page.tsx` as a pathspec, which matches the tracked `i/page.tsx`.
          { directoryPath: "[id]", ignored: true, except: ["[id]/page.tsx"] },
          { directoryPath: "src", ignored: false, except: ["src/bundle.map"] },
          ...(platform !== "win32"
            ? [
                // git refuses to classify paths beyond a symlink, so nothing there is labelled.
                { directoryPath: "node_modules/link", ignored: false, except: [] },
                // Git reads ./:foo literally, so :foo/ in .gitignore labels the whole folder.
                { directoryPath: ":foo", ignored: true, except: [] },
              ]
            : []),
        ]) {
          run.mockClear();
          const { entries } = yield* workspaceEntries.list({ cwd, directoryPath });
          expect(entries.length, directoryPath).toBeGreaterThan(1000);
          expect(
            entries
              .filter((entry) => (entry.ignored === true) !== ignored)
              .map((entry) => entry.path)
              .toSorted(),
            directoryPath,
          ).toEqual(except);
          if (directoryPath === "src" || directoryPath === "dist") {
            // Git walks its index for each path checked against it.
            const indexed = run.mock.calls.filter(
              ([request]) =>
                request.args.includes("check-ignore") && !request.args.includes("--no-index"),
            );
            expect(
              indexed.flatMap(([request]) => request.stdin?.split("\0").filter(Boolean) ?? []),
            ).toHaveLength(1);
          }
        }
      }),
    );

    it.effect("lists a link to a project archive as a file, never as a folder", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const cwd = yield* makeTempDir();
        const fs = yield* FileSystem.FileSystem;
        const entries = yield* WorkspaceEntries.WorkspaceEntries;
        yield* writeTextFile(cwd, "build/part", "downloading");
        yield* fs.rename(`${cwd}/build/part`, `${cwd}/build/app.asar`);
        yield* fs.symlink("build/app.asar", `${cwd}/latest`);
        const listed = yield* entries.list({ cwd, directoryPath: "" });
        expect(listed.entries).toContainEqual({ path: "latest", kind: "file" });
        expect((yield* entries.browse({ partialPath: `${cwd}/lat` })).entries).toEqual([]);
        yield* fs.rename(`${cwd}/build/app.asar`, `${cwd}/build/part`);
      }),
    );

    it.effect("lists links to files inside the workspace, and no other links", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const cwd = yield* makeTempDir({ git: true });
        const outside = yield* makeTempDir();
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "AGENTS.md", "rules");
        yield* writeTextFile(cwd, "node_modules/.pnpm/react/index.js");
        yield* writeTextFile(cwd, ".gitignore", "node_modules/\n");
        yield* writeTextFile(outside, "private.txt");
        const link = (target: string, name: string) =>
          fileSystem.symlink(target, path.join(cwd, name));
        yield* link("AGENTS.md", "CLAUDE.md");
        yield* link(".pnpm/react", "node_modules/react");
        yield* link(outside, "outside");
        yield* link(path.join(outside, "private.txt"), "outside.txt");
        yield* link("nowhere", "broken");
        yield* link(".git", "internals");
        yield* link("circle", "circle");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const list = (directoryPath: string) =>
          workspaceEntries
            .list({ cwd, directoryPath })
            .pipe(
              Effect.map(({ entries }) =>
                entries.toSorted((left, right) => left.path.localeCompare(right.path)),
              ),
            );
        expect(yield* list("")).toEqual([
          { path: ".gitignore", kind: "file" },
          { path: "AGENTS.md", kind: "file" },
          { path: "CLAUDE.md", kind: "file" },
          { path: "node_modules", kind: "directory", ignored: true },
        ]);
        expect(yield* list("node_modules")).toEqual([
          { path: "node_modules/.pnpm", kind: "directory", ignored: true },
        ]);
      }),
    );

    it.effect(
      "rejects directory traversal, git internals, and symlinks outside the workspace",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTempDir();
          const outside = yield* makeTempDir();
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* writeTextFile(cwd, ".git/HEAD");
          const platform = yield* HostProcess.Platform;
          if (platform !== "win32") yield* fileSystem.symlink(outside, path.join(cwd, "external"));
          const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
          for (const directoryPath of [
            "../",
            outside,
            ".git",
            "missing",
            ...(platform !== "win32" ? ["external"] : []),
          ]) {
            const error = yield* workspaceEntries.list({ cwd, directoryPath }).pipe(Effect.flip);
            expect(error._tag).toBe("WorkspaceEntriesReadDirectoryError");
          }
        }),
    );

    it.effect(
      "browses a workspace with more than 25,000 entries without truncation",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTempDir();
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          for (let directory = 0; directory < 26; directory++) {
            const directoryPath = path.join(cwd, `folder-${directory}`);
            yield* fileSystem.makeDirectory(directoryPath);
            yield* Effect.forEach(
              Array.from({ length: 1000 }, (_, i) => i),
              (i) => fileSystem.writeFileString(path.join(directoryPath, `file-${i}.txt`), ""),
              { concurrency: 32, discard: true },
            );
          }
          const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
          const root = yield* workspaceEntries.list({ cwd, directoryPath: "" });
          expect(root.entries).toHaveLength(26);
          expect(root.truncated).toBe(false);
          for (const directory of root.entries) {
            const result = yield* workspaceEntries.list({ cwd, directoryPath: directory.path });
            expect(result.entries).toHaveLength(1000);
            expect(result.truncated).toBe(false);
            expect(result.entries).toContainEqual({
              path: `${directory.path}/file-999.txt`,
              kind: "file",
            });
          }
        }),
      60_000,
    );

    it.effect("includes images and other binary files in non-git workspace indexes", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir();
        const imagePaths = ["photo.png", "photo.jpg", "photo.jpeg"];
        const binaryPaths = [...imagePaths, "document.pdf", "archive.zip", "data.bin"];
        for (const filePath of binaryPaths) {
          yield* writeTextFile(cwd, filePath, "\0binary contents\n");
        }
        yield* writeTextFile(cwd, "notes.txt", "plain text\n");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const expectedPaths = [...binaryPaths, "notes.txt"].toSorted();
        const listed = yield* workspaceEntries.list({ cwd });
        expect(listed.entries.map((entry) => entry.path).toSorted()).toEqual(expectedPaths);
        expect(listed.truncated).toBe(false);

        const searched = yield* workspaceEntries.search({
          cwd,
          query: "",
          limit: 100,
          kind: "file",
        });
        expect(searched.entries.map((entry) => entry.path).toSorted()).toEqual(expectedPaths);
        expect(searched.truncated).toBe(false);

        const images = yield* workspaceEntries.search({
          cwd,
          query: "",
          limit: 100,
          imageOnly: true,
        });
        expect(images.entries.map((entry) => entry.path).toSorted()).toEqual(imagePaths.toSorted());
        expect(images.truncated).toBe(false);
      }),
    );

    it.effect.each(["deleted", "moved away"])(
      "a folder made anew after the old one was %s is indexed anew",
      (gone) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const base = yield* makeTempDir();
          const cwd = path.join(base, "project");
          yield* writeTextFile(cwd, "old.txt", "needle");
          const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
          const found = Effect.gen(function* () {
            const list = yield* workspaceEntries.list({ cwd });
            const search = yield* workspaceEntries.search({ cwd, query: "txt", limit: 10 });
            const contents = yield* workspaceEntries.searchContents({
              cwd,
              query: "needle",
              limit: 10,
              caseSensitive: false,
              wholeWord: false,
              useRegex: false,
            });
            return [list.entries, search.entries, contents.matches].map((entries) =>
              entries.map((entry) => entry.path),
            );
          });
          expect(yield* found).toEqual([["old.txt"], ["old.txt"], ["old.txt"]]);

          if (gone === "deleted") yield* fileSystem.remove(cwd, { recursive: true });
          else yield* fileSystem.rename(cwd, path.join(base, "elsewhere"));
          yield* writeTextFile(cwd, "new.txt", "needle");
          expect(yield* found).toEqual([["new.txt"], ["new.txt"], ["new.txt"]]);
        }),
    );

    it.effect("returns the complete cached workspace index", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir();
        yield* writeTextFile(cwd, "src/components/Composer.tsx");
        yield* writeTextFile(cwd, "README.md");
        yield* writeTextFile(cwd, "node_modules/pkg/index.js");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* workspaceEntries.list({ cwd });

        expect(result.entries).toEqual(
          expect.arrayContaining([
            { path: "src", kind: "directory" },
            { path: "src/components", kind: "directory" },
            {
              path: "src/components/Composer.tsx",
              kind: "file",
            },
            { path: "README.md", kind: "file" },
          ]),
        );
        expect(result.entries.some((entry) => entry.path.startsWith("node_modules"))).toBe(false);
        expect(result.truncated).toBe(false);
      }),
    );
  });

  describe("search", () => {
    it.effect("returns files and directories relative to cwd", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir();
        yield* writeTextFile(cwd, "src/components/Composer.tsx");
        yield* writeTextFile(cwd, "src/index.ts");
        yield* writeTextFile(cwd, "README.md");
        yield* writeTextFile(cwd, ".git/HEAD");
        yield* writeTextFile(cwd, "node_modules/pkg/index.js");

        const result = yield* searchWorkspaceEntries({ cwd, query: "", limit: 100 });
        const paths = result.entries.map((entry) => entry.path);

        expect(paths).toContain("src");
        expect(paths).toContain("src/components");
        expect(paths).toContain("src/components/Composer.tsx");
        expect(paths).toContain("README.md");
        expect(paths.some((entryPath) => entryPath.startsWith(".git"))).toBe(false);
        expect(paths.some((entryPath) => entryPath.startsWith("node_modules"))).toBe(false);
        expect(result.truncated).toBe(false);
      }),
    );

    it.effect("filters and ranks entries by query", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-query-" });
        yield* writeTextFile(cwd, "src/components/Composer.tsx");
        yield* writeTextFile(cwd, "src/components/composePrompt.ts");
        yield* writeTextFile(cwd, "docs/composition.md");

        const result = yield* searchWorkspaceEntries({ cwd, query: "compo", limit: 5 });

        expect(result.entries.length).toBeGreaterThan(0);
        expect(result.entries.some((entry) => entry.path === "src/components")).toBe(true);
        expect(result.entries.every((entry) => entry.path.toLowerCase().includes("compo"))).toBe(
          true,
        );
      }),
    );

    it.effect("supports fuzzy subsequence queries for composer path search", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-fuzzy-query-" });
        yield* writeTextFile(cwd, "src/components/Composer.tsx");
        yield* writeTextFile(cwd, "src/components/composePrompt.ts");
        yield* writeTextFile(cwd, "docs/composition.md");

        const result = yield* searchWorkspaceEntries({ cwd, query: "cmp", limit: 10 });
        const paths = result.entries.map((entry) => entry.path);

        expect(result.entries.length).toBeGreaterThan(0);
        expect(paths).toContain("src/components");
        expect(paths).toContain("src/components/Composer.tsx");
      }),
    );

    it.effect("prioritizes exact basename matches ahead of broader path matches", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-exact-ranking-" });
        yield* writeTextFile(cwd, "src/components/Composer.tsx");
        yield* writeTextFile(cwd, "docs/composer.tsx-notes.md");

        const result = yield* searchWorkspaceEntries({ cwd, query: "Composer.tsx", limit: 5 });

        expect(result.entries[0]?.path).toBe("src/components/Composer.tsx");
      }),
    );

    it.effect("tracks truncation without sorting every fuzzy match", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-fuzzy-limit-" });
        yield* writeTextFile(cwd, "src/components/Composer.tsx");
        yield* writeTextFile(cwd, "src/components/composePrompt.ts");
        yield* writeTextFile(cwd, "docs/composition.md");

        const result = yield* searchWorkspaceEntries({ cwd, query: "cmp", limit: 1 });

        expect(result.entries).toHaveLength(1);
        expect(result.truncated).toBe(true);
      }),
    );

    it.effect("applies the file filter before limiting search results", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-file-limit-" });
        yield* writeTextFile(cwd, "src/index.ts");
        yield* writeTextFile(cwd, "src/internal.ts");

        const result = yield* searchWorkspaceEntries({
          cwd,
          query: "src",
          limit: 1,
          kind: "file",
        });

        // Native ranking can put either matching file first.
        expect(result.entries).toHaveLength(1);
        expect(result.entries[0]?.kind).toBe("file");
        expect(["src/index.ts", "src/internal.ts"]).toContain(result.entries[0]?.path);
        expect(result.truncated).toBe(true);
      }),
    );

    it.effect("answers an empty file-filtered query with a bounded file listing", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-empty-query-" });
        yield* writeTextFile(cwd, "src/index.ts");
        yield* writeTextFile(cwd, "README.md");

        const result = yield* searchWorkspaceEntries({
          cwd,
          query: "",
          limit: 10,
          kind: "file",
        });

        const paths = result.entries.map((entry) => entry.path);
        expect(paths).toHaveLength(2);
        expect(paths).toContain("src/index.ts");
        expect(paths).toContain("README.md");
        expect(result.entries.every((entry) => entry.kind === "file")).toBe(true);
      }),
    );

    it.effect("returns only directories for the directory filter", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-directory-filter-" });
        yield* writeTextFile(cwd, "src/index.ts");

        const result = yield* searchWorkspaceEntries({
          cwd,
          query: "src",
          limit: 10,
          kind: "directory",
        });

        expect(result.entries).toEqual([{ path: "src", kind: "directory" }]);
        expect(result.truncated).toBe(false);
      }),
    );

    it.effect("keeps the case of glob words, which fff matches case-sensitively", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-glob-case-" });
        yield* writeTextFile(cwd, "README.md");
        yield* writeTextFile(cwd, "src/Components/Button.tsx");
        yield* writeTextFile(cwd, "src/Components/Modal.tsx");
        yield* writeTextFile(cwd, "src/index.ts");

        const search = (query: string) =>
          searchWorkspaceEntries({ cwd, query, limit: 10, kind: "file" }).pipe(
            Effect.map((result) => result.entries.map((entry) => entry.path).toSorted()),
          );

        expect(yield* search("*README*")).toEqual(["README.md"]);
        expect(yield* search("src/Components/*.tsx")).toEqual([
          "src/Components/Button.tsx",
          "src/Components/Modal.tsx",
        ]);
        expect(yield* search("@./src/Components/*.tsx BuTTON")).toEqual([
          "src/Components/Button.tsx",
        ]);
        expect(yield* search("*.TS")).toEqual(["src/index.ts"]);
        expect(yield* search("Readme")).toEqual(["README.md"]);
      }),
    );

    it.effect("finds a name however its accents and Korean letters are stored", () =>
      Effect.gen(function* () {
        // Finder and archives made on a Mac store these letters in parts, a keyboard types them whole.
        const cwd = yield* makeTempDir();
        const parts = ["회의록.md", "docs/café-notes.md"].map((name) => name.normalize("NFD"));
        for (const name of [...parts, "docs/résumé.md", "src/main.ts", "src/other.ts"])
          yield* writeTextFile(cwd, name, "x");

        for (const [query, name] of [
          ["회의", parts[0]],
          ["café", parts[1]],
          ["docs café", parts[1]],
          ["résumé".normalize("NFD"), "docs/résumé.md"],
        ] as const) {
          const result = yield* searchWorkspaceEntries({ cwd, query, limit: 3 });
          expect(result.entries[0]?.path, query).toBe(name);
          expect(result.entries.length).toBeLessThanOrEqual(3);
          expect(new Set(result.entries.map((entry) => entry.path)).size).toBe(
            result.entries.length,
          );
        }
      }),
    );

    it.effect("finds names that contain a question mark", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-question-", git: true });
        for (const file of ["docs/What is new?.md", "src/main.ts", "src/mark?/main.md"])
          yield* writeTextFile(cwd, file);
        const search = (query: string, kind?: "file" | "directory") =>
          searchWorkspaceEntries({ cwd, query, limit: 10, ...(kind && { kind }) }).pipe(
            Effect.map((result) => result.entries.map((entry) => entry.path).toSorted()),
          );
        expect(yield* search("What is new?", "file")).toEqual(["docs/What is new?.md"]);
        expect(yield* search("mark?", "directory")).toEqual(["src/mark?"]);
        expect(yield* search("mark?")).toEqual(["src/mark?", "src/mark?/main.md"]);
        // Still a pattern where it fits one, and the end of a question names no other file.
        expect(yield* search("src/ma?n.ts")).toEqual(["src/main.ts"]);
        expect(yield* search("src/main.ts?")).toEqual([]);
      }),
    );

    it.effect("finds a dotfile first by its name with the dot", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-dotfile-", git: true });
        for (const file of [".env", "env", "env.ts", "src/env/env.ts", ".github/workflows/ci.yml"])
          yield* writeTextFile(cwd, file);
        const first = (query: string) =>
          searchWorkspaceEntries({ cwd, query, limit: 10, kind: "file" }).pipe(
            Effect.map((result) => result.entries[0]?.path),
          );
        expect(yield* first(".env")).toBe(".env");
        expect(yield* first("@.env")).toBe(".env");
        expect(yield* first("./.env")).toBe(".env");
        expect(yield* first("env")).toBe("env");
        expect(yield* first("./src/env")).toBe("src/env/env.ts");
      }),
    );

    it.effect("finds a file by its whole path, as agents print it", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-whole-path-" });
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "src/Button.tsx");
        yield* writeTextFile(cwd, "src/index.ts");
        for (const query of [path.join(cwd, "src/Button.tsx"), ` ${cwd}/src/Button.tsx:12 `]) {
          const result = yield* searchWorkspaceEntries({ cwd, query, limit: 10, kind: "file" });
          expect(result.entries[0]).toEqual({ path: "src/Button.tsx", kind: "file" });
        }
      }),
    );

    it.effect("finds names with brackets, whole or half typed", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-brackets-" });
        for (const file of [
          "app/[id]/page.tsx",
          "app/[slug]/[id].tsx",
          "app/[[...rest]]/route.ts",
          "app/i/page.tsx",
          "app/users/page.tsx",
          "src/{Name}.ts",
        ]) {
          yield* writeTextFile(cwd, file);
        }
        const first = (query: string) =>
          searchWorkspaceEntries({ cwd, query, limit: 10, kind: "file" }).pipe(
            Effect.map((result) => result.entries[0]?.path),
          );

        expect(yield* first("app/[id]/page.tsx")).toBe("app/[id]/page.tsx");
        expect(yield* first("@app/[id]/Pa")).toBe("app/[id]/page.tsx");
        expect(yield* first("[id].tsx")).toBe("app/[slug]/[id].tsx");
        expect(yield* first("[slu")).toBe("app/[slug]/[id].tsx");
        expect(yield* first("[[...rest]]")).toBe("app/[[...rest]]/route.ts");
        expect(yield* first("{Name}")).toBe("src/{Name}.ts");
        expect(
          (yield* searchWorkspaceEntries({ cwd, query: "[id]", limit: 10, kind: "directory" }))
            .entries[0]?.path,
        ).toBe("app/[id]");
      }),
    );

    it.effect("finds linked files that Git tracks, as CLAUDE.md often is", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-linked-files-", git: true });
        const outside = yield* makeTempDir();
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        for (const file of [
          "AGENTS.md",
          "docs/claude-notes.md",
          "src/c/laude.ts",
          "src/include.ts",
        ])
          yield* writeTextFile(cwd, file);
        yield* writeTextFile(outside, "claude-private.md");
        const link = (target: string, name: string) =>
          fileSystem.symlink(target, path.join(cwd, name));
        yield* link("AGENTS.md", "CLAUDE.md");
        yield* link("AGENTS.md", "notes");
        yield* link("AGENTS.md", "notes:12");
        yield* link("../AGENTS.md", "docs/old CLAUDE.md");
        yield* link("docs", "claude-docs");
        yield* link("gone", "claude-gone");
        yield* link(path.join(outside, "claude-private.md"), "claude-private.md");
        yield* git(cwd, ["add", "--all"]);
        const search = (query: string, limit = 10, kind: "file" | "directory" = "file") =>
          searchWorkspaceEntries({ cwd, query, limit, kind }).pipe(
            Effect.map((result) => ({
              paths: result.entries.map((entry) => entry.path),
              truncated: result.truncated,
            })),
          );

        // Names that begin with the word, what else the library finds, then the other links.
        const all = [
          "docs/claude-notes.md",
          "CLAUDE.md",
          "src/c/laude.ts",
          "src/include.ts",
          "docs/old CLAUDE.md",
        ];
        expect(yield* search("claude")).toEqual({ paths: all, truncated: false });
        expect(yield* search("claude", 4)).toEqual({ paths: all.slice(0, 4), truncated: true });
        expect((yield* search("@CLAUDE.md")).paths[0]).toBe("CLAUDE.md");
        expect((yield* search(`${cwd}/CLAUDE.md:3`)).paths[0]).toBe("CLAUDE.md");
        expect((yield* search("CLAUDE.md:3:4-8:7")).paths[0]).toBe("CLAUDE.md");
        expect((yield* search("notes:12")).paths[0]).toBe("notes:12");
        expect((yield* search("docs old")).paths[0]).toBe("docs/old CLAUDE.md");
        expect((yield* search("claude", 10, "directory")).paths).toEqual([]);
        expect((yield* search("*.ts")).paths.toSorted()).toEqual([
          "src/c/laude.ts",
          "src/include.ts",
        ]);
      }),
    );

    it.effect("excludes gitignored paths for git repositories", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-gitignore-", git: true });
        yield* writeTextFile(cwd, ".gitignore", ".convex/\nconvex/\nignored.txt\n");
        yield* writeTextFile(cwd, "src/keep.ts", "export {};");
        yield* writeTextFile(cwd, "ignored.txt", "ignore me");
        yield* writeTextFile(cwd, ".convex/local-storage/data.json", "{}");
        yield* writeTextFile(cwd, "convex/UOoS-l/convex_local_storage/modules/data.json", "{}");

        const result = yield* searchWorkspaceEntries({ cwd, query: "", limit: 100 });
        const paths = result.entries.map((entry) => entry.path);

        expect(paths).toContain("src");
        expect(paths).toContain("src/keep.ts");
        expect(paths).not.toContain("ignored.txt");
        expect(paths.some((entryPath) => entryPath.startsWith(".convex/"))).toBe(false);
        expect(paths.some((entryPath) => entryPath.startsWith("convex/"))).toBe(false);
      }),
    );

    it.effect("excludes tracked paths that match ignore rules", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({
          prefix: "t3code-workspace-tracked-gitignore-",
          git: true,
        });
        yield* writeTextFile(cwd, ".convex/local-storage/data.json", "{}");
        yield* writeTextFile(cwd, "src/keep.ts", "export {};");
        yield* git(cwd, ["add", ".convex/local-storage/data.json", "src/keep.ts"]);
        yield* writeTextFile(cwd, ".gitignore", ".convex/\n");

        const result = yield* searchWorkspaceEntries({ cwd, query: "", limit: 100 });
        const paths = result.entries.map((entry) => entry.path);

        expect(paths).toContain("src");
        expect(paths).toContain("src/keep.ts");
        expect(paths.some((entryPath) => entryPath.startsWith(".convex/"))).toBe(false);
      }),
    );

    it.effect("a linked worktree's own .git file is not among its files", () =>
      Effect.gen(function* () {
        const repository = yield* makeTempDir({ prefix: "t3code-workspace-linked-", git: true });
        const path = yield* Path.Path;
        yield* writeTextFile(repository, "src/index.ts", "gitdir");
        yield* git(repository, ["add", "."]);
        yield* git(repository, [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "-qm",
          "first",
        ]);
        const cwd = path.join(yield* makeTempDir(), "linked");
        yield* git(repository, ["worktree", "add", "-q", cwd]);

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        expect((yield* workspaceEntries.list({ cwd })).entries).toEqual([
          { path: "src", kind: "directory" },
          { path: "src/index.ts", kind: "file" },
        ]);
        expect(
          (yield* workspaceEntries.search({ cwd, query: "git", limit: 5 })).entries.map(
            (entry) => entry.path,
          ),
        ).not.toContain(".git");
      }),
    );

    it.effect("a package folder leaves out what its repository ignores", () =>
      Effect.gen(function* () {
        const repository = yield* makeTempDir({ prefix: "t3code-workspace-package-", git: true });
        const path = yield* Path.Path;
        const cwd = path.join(repository, "packages/app");
        yield* writeTextFile(repository, ".gitignore", "node_modules\ndist/\n*.log\n");
        yield* writeTextFile(cwd, "src/deep/folder/indexOfThings.ts", "needle");
        yield* writeTextFile(cwd, "dist/index.js", "needle");
        yield* writeTextFile(cwd, "run.log", "needle");
        for (let i = 0; i < 300; i++)
          yield* writeTextFile(cwd, `node_modules/p${i}/index.js`, "needle");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const found = Effect.gen(function* () {
          const list = yield* workspaceEntries.list({ cwd });
          const search = yield* workspaceEntries.search({ cwd, query: "index", limit: 5 });
          const contents = yield* workspaceEntries.searchContents({
            cwd,
            query: "needle",
            limit: 5,
            caseSensitive: false,
            wholeWord: false,
            useRegex: false,
          });
          return {
            files: list.entries.flatMap((entry) => (entry.kind === "file" ? [entry.path] : [])),
            search: search.entries.map((entry) => entry.path),
            contents: contents.matches.map((match) => match.path).toSorted(),
          };
        });
        const source = "src/deep/folder/indexOfThings.ts";
        expect(yield* found).toEqual({ files: [source], search: [source], contents: [source] });

        // The rules can change, and then a file they hid shows again.
        yield* writeTextFile(repository, ".gitignore", "node_modules\ndist/\n");
        yield* workspaceEntries.refresh(cwd);
        expect((yield* found).files).toEqual(["run.log", source]);
        // A folder that is itself ignored, as below a home folder kept in Git, still has its files.
        yield* writeTextFile(repository, ".gitignore", "*\n");
        yield* workspaceEntries.refresh(cwd);
        expect((yield* found).files).toContain(source);
      }),
    );

    it.effect("excludes .convex in non-git workspaces", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-non-git-convex-" });
        yield* writeTextFile(cwd, ".convex/local-storage/data.json", "{}");
        yield* writeTextFile(cwd, "src/keep.ts", "export {};");

        const result = yield* searchWorkspaceEntries({ cwd, query: "", limit: 100 });
        const paths = result.entries.map((entry) => entry.path);

        expect(paths).toContain("src");
        expect(paths).toContain("src/keep.ts");
        expect(paths.some((entryPath) => entryPath.startsWith(".convex/"))).toBe(false);
      }),
    );

    it.effect("leaves out hidden files made after the first search in non-git workspaces", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-non-git-late-" });
        yield* writeTextFile(cwd, "src/first.ts", "export {};");
        const paths = searchWorkspaceEntries({ cwd, query: "", limit: 100 }).pipe(
          Effect.map(({ entries }) => entries.map((entry) => entry.path).toSorted()),
        );
        expect(yield* paths).toEqual(["src", "src/first.ts"]);

        yield* writeTextFile(cwd, ".env", "KEY=1");
        yield* writeTextFile(cwd, "src/.env", "KEY=1");
        yield* writeTextFile(cwd, ".convex/local-storage/data.json", "{}");
        yield* writeTextFile(cwd, "src/second.ts", "export {};");
        // The search library hears of the last file after those before it. A Mac can lose such a
        // report for good, so the file is written again every two seconds.
        let found = yield* paths;
        for (let looks = 1; !found.includes("src/second.ts"); looks++) {
          yield* Effect.sleep("20 millis");
          if (looks % 100 === 0) yield* writeTextFile(cwd, "src/second.ts", "export {};");
          found = yield* paths;
        }
        expect(found).toEqual(["src", "src/first.ts", "src/second.ts"]);
      }),
    );

    it.effect("supports typo-resistant file search through fff", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-fff-typo-" });
        yield* writeTextFile(cwd, "src/components/Composer.tsx");

        const result = yield* searchWorkspaceEntries({ cwd, query: "compoesr", limit: 10 });

        expect(result.entries).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ path: "src/components/Composer.tsx" }),
          ]),
        );
      }),
    );

    it.effect("lets go of an index nobody searched for 15 minutes, however many turns end", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-idle-" });
        yield* writeTextFile(cwd, "src/index.ts");
        const destroy = vi.spyOn(FileFinder.prototype, "destroy");
        const scan = vi.spyOn(FileFinder.prototype, "scanFiles");
        // The hours below pass before the library's own watcher is up.
        vi.spyOn(FileFinder.prototype, "watch").mockReturnValue({ ok: true, value: () => {} });
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        yield* TestClock.adjust("1 hour");
        yield* searchWorkspaceEntries({ cwd, query: "index", limit: 10 });
        for (let turn = 0; turn < 4; turn++) {
          yield* TestClock.adjust("6 minutes");
          yield* workspaceEntries.refresh(cwd);
        }
        expect([scan.mock.calls.length, destroy.mock.calls.length]).toEqual([2, 1]);
      }).pipe(Effect.provide(TestClock.layer())),
    );

    it.effect("keeps answering from the index while a slow rescan goes on", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-slow-rescan-" });
        yield* writeTextFile(cwd, "found.ts", "");
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const createSpy = vi.spyOn(FileFinder, "create");
        yield* workspaceEntries.search({ cwd, query: "found", limit: 10 });
        // The library's word for "not done within the longest wait".
        vi.spyOn(FileFinder.prototype, "waitForIndexReady").mockResolvedValueOnce({
          ok: true,
          value: false,
        });
        yield* workspaceEntries.refresh(cwd);
        const result = yield* workspaceEntries.search({ cwd, query: "found", limit: 10 });
        expect(result.entries.map((entry) => entry.path)).toEqual(["found.ts"]);
        expect(createSpy).toHaveBeenCalledTimes(1);
      }),
    );

    it.effect("rebuilds the cached index after refresh fails", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-refresh-failure-" });
        yield* writeTextFile(cwd, "src/index.ts", "export {};\n");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const createSpy = vi.spyOn(FileFinder, "create");
        yield* workspaceEntries.list({ cwd });
        expect(createSpy).toHaveBeenCalledTimes(1);

        vi.spyOn(FileFinder.prototype, "scanFiles").mockReturnValueOnce({
          ok: false,
          error: "scan failed",
        });
        yield* workspaceEntries.refresh(cwd);

        yield* workspaceEntries.list({ cwd });
        expect(createSpy).toHaveBeenCalledTimes(2);
      }),
    );

    it.effect("finds a new file though the library's watcher hangs and its scans do nothing", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-watcher-hangs-" });
        yield* writeTextFile(cwd, "first.ts");
        const create = FileFinder.create;
        const createSpy = vi
          .spyOn(FileFinder, "create")
          .mockImplementation((options) =>
            create.call(FileFinder, { ...options, disableWatch: true }),
          );
        vi.spyOn(FileFinder.prototype, "scanFiles").mockReturnValue({ ok: true, value: undefined });
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const names = Effect.map(workspaceEntries.list({ cwd }), ({ entries }) =>
          entries.map(({ path }) => path),
        );
        expect(yield* names).toEqual(["first.ts"]);
        yield* writeTextFile(cwd, "second.ts");
        expect(yield* names).toEqual(["first.ts"]);

        yield* TestClock.adjust("3 seconds");
        yield* workspaceEntries.refresh(cwd);
        expect(yield* names).toEqual(["first.ts", "second.ts"]);
        expect(createSpy).toHaveBeenCalledTimes(2);
      }).pipe(Effect.provide(TestClock.layer())),
    );
  });

  describe("searchContents", () => {
    it.effect("returns content matches with file paths, line numbers, and ranges", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-search-" });
        yield* writeTextFile(
          cwd,
          "src/shapes.ts",
          "export const square = 4;\nexport const Square = 16;\nexport const squareSize = 8;\n",
        );
        yield* writeTextFile(cwd, "src/other.ts", "const circle = true;\n");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* workspaceEntries.searchContents({
          cwd,
          query: "Square",
          limit: 100,
          caseSensitive: false,
          wholeWord: true,
          useRegex: false,
        });

        expect(result.matches.map((match) => [match.path, match.lineNumber])).toEqual([
          ["src/shapes.ts", 1],
          ["src/shapes.ts", 2],
        ]);
        expect(result.matches[0]?.matchRanges).toEqual([{ start: 13, end: 19 }]);
        expect(result.truncated).toBe(false);
      }),
    );

    it.effect("honors case sensitivity and gitignore rules", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-ignore-", git: true });
        yield* writeTextFile(cwd, ".gitignore", "ignored.txt\n");
        yield* writeTextFile(cwd, "src/keep.ts", "square\nSquare\n");
        yield* writeTextFile(cwd, "ignored.txt", "Square\n");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* workspaceEntries.searchContents({
          cwd,
          query: "Square",
          limit: 100,
          caseSensitive: true,
          wholeWord: false,
          useRegex: false,
        });

        expect(result.matches).toHaveLength(1);
        expect(result.matches[0]).toMatchObject({ path: "src/keep.ts", lineNumber: 2 });
      }),
    );

    it.effect("filters whole-word matches by word boundaries without widening ranges", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-whole-word-" });
        yield* writeTextFile(cwd, "src/words.ts", "note notes denote\nfootnote note\n");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* workspaceEntries.searchContents({
          cwd,
          query: "note",
          limit: 100,
          caseSensitive: true,
          wholeWord: true,
          useRegex: false,
        });

        // "notes", "denote", and "footnote" are word-adjacent and excluded;
        // ranges cover exactly the query, never boundary characters.
        expect(result.matches).toEqual([
          expect.objectContaining({
            path: "src/words.ts",
            lineNumber: 1,
            matchRanges: [{ start: 0, end: 4 }],
          }),
          expect.objectContaining({
            path: "src/words.ts",
            lineNumber: 2,
            matchRanges: [{ start: 9, end: 13 }],
          }),
        ]);
      }),
    );

    it.effect("finds later whole-word matches in a file after rejected raw matches", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-late-whole-word-" });
        yield* writeTextFile(cwd, "src/words.ts", `${"afoo\n".repeat(10)}foo\n`);

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* workspaceEntries.searchContents({
          cwd,
          query: "foo",
          limit: 1,
          caseSensitive: true,
          wholeWord: true,
          useRegex: false,
        });

        expect(result.matches).toEqual([
          expect.objectContaining({
            path: "src/words.ts",
            lineNumber: 11,
            matchRanges: [{ start: 0, end: 3 }],
          }),
        ]);
      }),
    );

    it.effect("treats astral-plane letters as whole word characters", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-astral-word-" });
        yield* writeTextFile(cwd, "src/words.ts", "𐐀foo foo foo𐐀\n");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* workspaceEntries.searchContents({
          cwd,
          query: "foo",
          limit: 100,
          caseSensitive: true,
          wholeWord: true,
          useRegex: false,
        });

        expect(result.matches).toEqual([
          expect.objectContaining({
            path: "src/words.ts",
            lineNumber: 1,
            matchRanges: [{ start: 6, end: 9 }],
          }),
        ]);
      }),
    );

    it.effect("matches punctuation-edged whole-word queries including adjacent occurrences", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-punctuation-" });
        yield* writeTextFile(cwd, "src/words.ts", "-foo- -foo- -foo-\n");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* workspaceEntries.searchContents({
          cwd,
          query: "-foo-",
          limit: 100,
          caseSensitive: true,
          wholeWord: true,
          useRegex: false,
        });

        // Consuming-boundary regex would swallow the separating spaces and
        // drop the middle occurrence; boundary post-filtering keeps all three.
        expect(result.matches).toHaveLength(1);
        expect(result.matches[0]).toMatchObject({
          path: "src/words.ts",
          lineNumber: 1,
          matchRanges: [
            { start: 0, end: 5 },
            { start: 6, end: 11 },
            { start: 12, end: 17 },
          ],
        });
      }),
    );

    it.effect("matches punctuation-edged regex queries as whole words", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-regex-punctuation-" });
        yield* writeTextFile(cwd, "src/words.ts", "foo- foo-\nafoo-b\n");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* workspaceEntries.searchContents({
          cwd,
          query: "foo-",
          limit: 100,
          caseSensitive: true,
          wholeWord: true,
          useRegex: true,
        });

        // wholeWord + useRegex must not silently drop non-word-edged patterns
        // like "foo-", and "afoo-" is excluded because 'a'/'f' are both word
        // characters at the match's left edge.
        expect(result.matches).toHaveLength(1);
        expect(result.matches[0]).toMatchObject({
          path: "src/words.ts",
          lineNumber: 1,
          matchRanges: [
            { start: 0, end: 4 },
            { start: 5, end: 9 },
          ],
        });
      }),
    );

    it.effect("caps matches per file so one dense file cannot fill the page", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-per-file-cap-" });
        yield* writeTextFile(cwd, "src/dense.ts", "needle\n".repeat(300));
        yield* writeTextFile(cwd, "src/other.ts", "needle\n");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* workspaceEntries.searchContents({
          cwd,
          query: "needle",
          limit: 500,
          caseSensitive: true,
          wholeWord: false,
          useRegex: false,
        });

        const byPath = new Map<string, number>();
        for (const match of result.matches) {
          byPath.set(match.path, (byPath.get(match.path) ?? 0) + 1);
        }
        expect(byPath.get("src/dense.ts")).toBe(100);
        expect(byPath.get("src/other.ts")).toBe(1);
      }),
    );

    it.effect("preserves regex escapes during case-insensitive searches", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-regex-" });
        yield* writeTextFile(cwd, "src/shapes.ts", "Square\nsquare\n");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* workspaceEntries.searchContents({
          cwd,
          query: "\\SQUARE",
          limit: 100,
          caseSensitive: false,
          wholeWord: false,
          useRegex: true,
        });

        expect(result.matches.map((match) => match.lineNumber)).toEqual([1, 2]);
      }),
    );

    it.effect("finds capitals beyond A to Z with match case off", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-capitals-", git: true });
        yield* writeTextFile(
          cwd,
          "a.md",
          "Übersicht\nübersicht\nÜBERSICHT/Ärger (neu)\nubersicht\n",
        );
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const lines = (query: string, caseSensitive = false, useRegex = false) =>
          workspaceEntries
            .searchContents({ cwd, query, limit: 20, caseSensitive, wholeWord: false, useRegex })
            .pipe(Effect.map((result) => result.matches.map((match) => match.lineNumber)));

        for (const query of ["Übersicht", "übersicht", "ÜBERSICHT", "*.md Übersicht"])
          expect(yield* lines(query)).toEqual([1, 2, 3]);
        expect(yield* lines("Übersicht/Ärger (NEU)")).toEqual([3]);
        expect(yield* lines("Übersicht", true)).toEqual([1]);
        for (const pattern of ["^Übersicht", "ü{1}ber\\w+", "\\Übersicht|nothing"])
          expect(yield* lines(pattern, false, true)).toEqual([1, 2, 3]);
        expect(yield* lines("Ä[r]ger \\(NEU\\)$", false, true)).toEqual([3]);
        expect(yield* lines("^Übersicht", true, true)).toEqual([1]);
      }),
    );

    it.effect("says there is more when one file has more matches than are shown", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-dense-", git: true });
        yield* writeTextFile(cwd, "exact.txt", "needle\n".repeat(100));
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const search = workspaceEntries.searchContents({
          cwd,
          query: "needle",
          limit: 500,
          caseSensitive: false,
          wholeWord: false,
          useRegex: false,
        });
        const all = yield* search;
        expect([all.matches.length, all.truncated]).toEqual([100, false]);
        yield* writeTextFile(cwd, "exact.txt", "needle\n".repeat(101));
        yield* workspaceEntries.refresh(cwd);
        // The library puts a scan off while the one for the first write is ending, and on a Mac
        // that reports changes late nothing else brings the second write in: ask for it again.
        let cut = yield* search;
        for (let tries = 0; !cut.truncated && tries < 100; tries++) {
          yield* Effect.sleep("50 millis");
          yield* workspaceEntries.refresh(cwd);
          cut = yield* search;
        }
        expect([cut.matches.length, cut.truncated]).toEqual([100, true]);
      }),
    );

    it.effect("finds the end of a line in a file with Windows line endings", () =>
      Effect.gen(function* () {
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const cwd = yield* makeTempDir();
        yield* writeTextFile(cwd, "windows.ts", "price = 41;\r\nprice = 41; // old\r\n");
        yield* writeTextFile(cwd, "unix.ts", "price = 41;\nprice = 41; // old\n");

        for (const caseSensitive of [true, false])
          for (const query of ["41;$", "^price = \\d+;$", "(?:41|42);$"]) {
            const result = yield* workspaceEntries.searchContents({
              cwd,
              query,
              limit: 10,
              caseSensitive,
              wholeWord: false,
              useRegex: true,
            });
            expect(
              result.matches.map((match) => `${match.path}:${match.lineNumber}`).toSorted(),
              query,
            ).toEqual(["unix.ts:1", "windows.ts:1"]);
          }
      }),
    );

    it.effect("finds an escaped star at the start of a regex in both case modes", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-star-regex-", git: true });
        yield* writeTextFile(cwd, "notes.md", "**Bold** text\nplain *.TS text\n");
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const lines = (query: string, caseSensitive: boolean) =>
          workspaceEntries
            .searchContents({
              cwd,
              query,
              limit: 20,
              caseSensitive,
              wholeWord: false,
              useRegex: true,
            })
            .pipe(Effect.map((result) => result.matches.map((match) => match.lineNumber)));

        for (const caseSensitive of [true, false]) {
          expect(yield* lines(String.raw`\*\*Bold\*\*`, caseSensitive)).toEqual([1]);
          expect(yield* lines(String.raw`\*\.TS`, caseSensitive)).toEqual([2]);
          expect(yield* lines(String.raw`*.md \*\.TS`, caseSensitive)).toEqual([2]);
        }
        expect(yield* lines(String.raw`\*\*bold`, true)).toEqual([]);
      }),
    );

    it.effect("preserves invalid regex errors during case-insensitive searches", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-invalid-regex-" });
        yield* writeTextFile(cwd, "src/shapes.ts", "foobar\n");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* workspaceEntries.searchContents({
          cwd,
          query: "foo)bar(",
          limit: 100,
          caseSensitive: false,
          wholeWord: false,
          useRegex: true,
        });

        expect(result.regexFallbackError).toBeDefined();
        expect(result.matches).toEqual([]);
      }),
    );

    it.effect("maps multi-byte lines to string-indexed ranges", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-multibyte-" });
        yield* writeTextFile(cwd, "src/notes.ts", 'const label = "héllo wörld";\n');

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* workspaceEntries.searchContents({
          cwd,
          query: "wörld",
          limit: 100,
          caseSensitive: true,
          wholeWord: false,
          useRegex: false,
        });

        expect(result.matches).toHaveLength(1);
        const match = result.matches[0]!;
        const range = match.matchRanges[0]!;
        expect(match.lineContent.slice(range.start, range.end)).toBe("wörld");
      }),
    );
  });

  describe("browse", () => {
    it.effect("returns matching directories and excludes files", () =>
      Effect.gen(function* () {
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-browse-prefix-" });
        yield* writeTextFile(cwd, "alphabet.txt", "ignore me");
        yield* writeTextFile(cwd, "alpha/index.ts", "export {};\n");
        yield* writeTextFile(cwd, "alpine/index.ts", "export {};\n");

        const result = yield* workspaceEntries.browse({
          partialPath: path.join(cwd, "alp"),
        });

        expect(result).toEqual({
          parentPath: cwd,
          entries: [
            { name: "alpha", fullPath: path.join(cwd, "alpha") },
            { name: "alpine", fullPath: path.join(cwd, "alpine") },
          ],
        });
      }),
    );

    it.effect("completes a folder whose accents a Mac stored in parts", () =>
      Effect.gen(function* () {
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir();
        const folder = "Übungen".normalize("NFD");
        yield* writeTextFile(cwd, `${folder}/a.md`, "x");

        const result = yield* workspaceEntries.browse({
          partialPath: path.join(cwd, "Übu".normalize("NFC")),
        });

        expect(result.entries.map((entry) => entry.name)).toEqual([folder]);
      }),
    );

    it.effect("shows linked folders, as ~/Dropbox is on a Mac", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-browse-links-" });
        const cloud = yield* makeTempDir();
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "Documents/a.txt");
        yield* writeTextFile(cwd, "notes.txt");
        yield* fileSystem.symlink(cloud, path.join(cwd, "Dropbox"));
        yield* fileSystem.symlink(path.join(cwd, "notes.txt"), path.join(cwd, "Downloads.txt"));
        yield* fileSystem.symlink(path.join(cwd, "gone"), path.join(cwd, "Drive"));

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        expect(yield* workspaceEntries.browse({ partialPath: path.join(cwd, "d") })).toEqual({
          parentPath: cwd,
          entries: [
            { name: "Documents", fullPath: path.join(cwd, "Documents") },
            { name: "Dropbox", fullPath: path.join(cwd, "Dropbox") },
          ],
        });
        // Someone who may only read this folder is not told where its links lead.
        const limited = yield* workspaceEntries.browse(
          { partialPath: `${cwd}/` },
          { resolvedParentPath: yield* fileSystem.realPath(cwd) },
        );
        expect(limited.entries.map((entry) => entry.name)).toEqual(["Documents"]);
      }),
    );

    it.effect("shows dot directories in directory mode and hidden-prefix mode", () =>
      Effect.gen(function* () {
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-browse-hidden-" });
        yield* writeTextFile(cwd, ".config/settings.json", "{}");
        yield* writeTextFile(cwd, "config/settings.json", "{}");
        const cwdWithSeparator = yield* appendSeparator(cwd);

        const directoryResult = yield* workspaceEntries.browse({
          partialPath: cwdWithSeparator,
        });
        const hiddenPrefixResult = yield* workspaceEntries.browse({
          partialPath: `${cwdWithSeparator}.c`,
        });

        expect(directoryResult.entries.map((entry) => entry.name)).toEqual([".config", "config"]);
        expect(hiddenPrefixResult).toEqual({
          parentPath: cwd,
          entries: [{ name: ".config", fullPath: path.join(cwd, ".config") }],
        });
      }),
    );

    it.effect("supports relative paths when cwd is provided", () =>
      Effect.gen(function* () {
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-browse-relative-" });
        yield* writeTextFile(cwd, "packages/pkg.json", "{}");

        const result = yield* workspaceEntries.browse({
          cwd,
          partialPath: "./pack",
        });

        expect(result).toEqual({
          parentPath: cwd,
          entries: [{ name: "packages", fullPath: path.join(cwd, "packages") }],
        });
      }),
    );

    it.effect("rejects relative paths without cwd", () =>
      Effect.gen(function* () {
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;

        const error = yield* workspaceEntries
          .browse({
            partialPath: "./src",
          })
          .pipe(Effect.flip);

        expect(error._tag).toBe("WorkspaceEntriesCurrentProjectRequiredError");
        expect(error.message).toBe(
          "A current project is required to browse relative workspace path './src'.",
        );
      }),
    );

    it.effect("returns an empty listing when the OS denies directory access", () =>
      Effect.gen(function* () {
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-browse-eacces-" });

        const denied = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
        vi.mocked(NodeFSP.readdir).mockRejectedValueOnce(denied);

        const result = yield* workspaceEntries.browse({
          partialPath: yield* appendSeparator(cwd),
        });
        expect(result).toEqual({ parentPath: cwd, entries: [] });
      }),
    );
  });
});
