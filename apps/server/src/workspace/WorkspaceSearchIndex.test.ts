import {
  FileFinder,
  type FileItem,
  type GrepCursor,
  type GrepOptions,
  type GrepResult,
  type WatchBatchCallback,
  type WatchEvent,
} from "@ff-labs/fff-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as WorkspaceSearchIndex from "./WorkspaceSearchIndex.ts";

afterEach(() => {
  vi.restoreAllMocks();
});

it.live("keeps leading file filters in case-insensitive regex searches", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-search-regex-filters-" });
    yield* fileSystem.makeDirectory(path.join(cwd, "src"));
    yield* fileSystem.makeDirectory(path.join(cwd, "other"));
    yield* fileSystem.writeFileString(path.join(cwd, "src/app.ts"), "HELLO\n");
    yield* fileSystem.writeFileString(path.join(cwd, "src/api.ts"), "fetch('/API/Users')\n");
    yield* fileSystem.writeFileString(path.join(cwd, "other/app.ts"), "HELLO\n");
    yield* fileSystem.writeFileString(path.join(cwd, "other/app.js"), "HELLO\n");

    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (query: string) =>
      searchIndex.searchContents({
        query,
        limit: 10,
        caseSensitive: false,
        wholeWord: false,
        useRegex: true,
      });
    const paths = (query: string) =>
      search(query).pipe(
        Effect.map((result) => result.matches.map((match) => match.path).toSorted()),
      );

    expect(yield* paths("src/ hello")).toEqual(["src/app.ts"]);
    expect(yield* paths("!other/ hello")).toEqual(["src/app.ts"]);
    expect(yield* paths("*.js hel+o")).toEqual(["other/app.js"]);
    expect(yield* paths("Api/uSERS")).toEqual(["src/api.ts"]);
    expect(yield* paths("src/ api/users")).toEqual(["src/api.ts"]);
    expect(yield* paths("/api/")).toEqual(["src/api.ts"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(
  "filters files before filling a result page without interpreting paths as search text",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "filtered-content-" });
      for (const name of [
        "build/out.ts",
        "src/one.test.ts",
        "src/old draft/two.ts",
        "src/[id]/two.ts",
        "docs/readme.md",
      ]) {
        const file = path.join(cwd, name);
        yield* fs.makeDirectory(path.dirname(file), { recursive: true });
        yield* fs.writeFileString(
          file,
          name === "build/out.ts" ? "Retry\n".repeat(150) : "Retry\n",
        );
      }
      const index = yield* WorkspaceSearchIndex.make(cwd, "content");
      const search = (include: string, exclude: string, limit = 10) =>
        index.searchContents({
          query: "^retry$",
          useRegex: true,
          caseSensitive: false,
          wholeWord: true,
          limit,
          fileFilters: { include, exclude },
        });
      const selected = yield* search("src/**/*.ts, *.md", "*.test.ts, src/old draft/");
      expect(selected.matches.map((match) => match.path).toSorted()).toEqual([
        "docs/readme.md",
        "src/[id]/two.ts",
      ]);
      expect(selected.fileFiltersApplied).toBe(true);
      expect(selected.truncated).toBe(false);
      const single = yield* search("src/[id]/", "", 1);
      expect(single.matches.map((match) => match.path)).toEqual(["src/[id]/two.ts"]);
      expect((yield* search("", "build/, *.ts")).matches.map((match) => match.path)).toEqual([
        "docs/readme.md",
      ]);
      expect((yield* search("*.ts", "**/*.ts")).matches).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("searches for a type: field without consuming it as a file filter", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFileString(
      path.join(cwd, "fields.ts"),
      "type: string;\nname: string;\nmytype: string;\ntype:  string;\n",
    );
    yield* fs.writeFileString(path.join(cwd, "note.txt"), "type: string;");
    const index = yield* WorkspaceSearchIndex.make(cwd, "content");
    const lines = (query: string, useRegex = false, wholeWord = false, caseSensitive = false) =>
      index
        .searchContents({ query, limit: 20, caseSensitive, wholeWord, useRegex })
        .pipe(Effect.map(({ matches }) => matches.map(({ lineNumber }) => lineNumber).sort()));

    expect(yield* lines("type:")).toEqual([1, 1, 3, 4]);
    expect(yield* lines("type: string")).toEqual([1, 1, 3]);
    expect(yield* lines("*.ts TYPE: string", false, true)).toEqual([1]);
    expect(yield* lines("type:  string *.ts")).toEqual([4]);
    expect(yield* lines("*.ts type: str.ng", true)).toEqual([1, 3]);
    expect(yield* lines("type: str.ng", true, false, true)).toEqual([1, 1, 3]);
    expect(yield* lines("type:ts name:")).toEqual([2]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("plain search keeps alignment, tabs and literal backslashes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const lines = [
      "id = 1",
      "  id  =  1  ",
      "a\tb",
      "a b",
      "C:\\new",
      "Å  b.c",
      "Å  bxc",
      "  a = b/c[i];",
      "  ok && !check();",
    ];
    for (const name of ["values.txt", "values.log"])
      yield* fs.writeFileString(path.join(cwd, name), lines.join("\n"));
    const index = yield* WorkspaceSearchIndex.make(cwd, "content");
    for (const caseSensitive of [false, true]) {
      const find = (query: string) =>
        index
          .searchContents({ query, limit: 20, caseSensitive, wholeWord: false, useRegex: false })
          .pipe(Effect.map(({ matches }) => matches.map((match) => match.lineNumber)));
      expect(yield* find("  id  =  1  ")).toEqual([2, 2]);
      expect(yield* find("a\tb")).toEqual([3, 3]);
      expect(yield* find("C:\\new")).toEqual([5, 5]);
      expect(yield* find("\\n")).toEqual([5, 5]);
      expect(yield* find("*.txt id  =  1")).toEqual([2]);
      expect(yield* find("  a = b/c[i];")).toEqual([8, 8]);
      expect(yield* find("  ok && !check();")).toEqual([9, 9]);
      expect(yield* find("å  b.c")).toEqual(caseSensitive ? [] : [6, 6]);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("whole words and phrases still match after more than 100 partial matches", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const lines =
      "WHERE thread_id = 1\n".repeat(110) +
      "WHERE thread.id = 1\nwhere thread\nwhere threadπ\na a a\n";
    yield* fs.writeFileString(path.join(cwd, "query.sql"), lines);
    yield* fs.writeFileString(path.join(cwd, "other.txt"), "WHERE thread\n");
    const index = yield* WorkspaceSearchIndex.make(cwd, "content");
    const search = (query: string, caseSensitive = false) =>
      index.searchContents({ query, limit: 20, caseSensitive, wholeWord: true, useRegex: false });
    for (const query of ["*.sql WHERE thread", "WHERE thread *.sql", "*.sql thread"]) {
      const result = yield* search(query);
      expect(
        result.matches.map(({ lineNumber }) => lineNumber),
        query,
      ).toEqual([111, 112]);
      expect(result.truncated).toBe(false);
    }
    expect(
      (yield* search("WHERE thread", true)).matches
        .map(({ lineNumber }) => lineNumber)
        .sort((a, b) => a - b),
    ).toEqual([1, 111]);
    expect((yield* search("a a")).matches[0]?.matchRanges).toEqual([
      { start: 0, end: 3 },
      { start: 2, end: 5 },
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("regex search preserves indentation before an escaped brace", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped();
    yield* fs.writeFileString(path.join(cwd, "notes.md"), "{ item\n  { item\n  {  item\n");
    const index = yield* WorkspaceSearchIndex.make(cwd, "content");
    for (const caseSensitive of [false, true]) {
      const find = (query: string) =>
        index
          .searchContents({ query, limit: 20, caseSensitive, wholeWord: false, useRegex: true })
          .pipe(Effect.map(({ matches }) => matches.map((match) => match.lineNumber)));
      expect(yield* find("  \\{ item")).toEqual([2]);
      expect(yield* find("*.md   \\{  item")).toEqual([3]);
      expect(yield* find("^ {2}\\{  item")).toEqual([3]);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("finds a file in a folder whose name has square brackets", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-search-brackets-" });
    for (const folder of ["app/users/[id]", "app/[...slug]", "app/i"]) {
      yield* fileSystem.makeDirectory(path.join(cwd, folder), { recursive: true });
      yield* fileSystem.writeFileString(path.join(cwd, folder, "page.tsx"), "x\n");
    }
    const searchIndex = yield* WorkspaceSearchIndex.make(cwd, "paths");
    const first = (query: string) =>
      searchIndex
        .search(query, 10, undefined, false)
        .pipe(Effect.map((result) => result.entries[0]?.path));
    expect(yield* first("[id]/page")).toBe("app/users/[id]/page.tsx");
    expect(yield* first("users/[id")).toBe("app/users/[id]");
    expect(yield* first("[...slug]/pa")).toBe("app/[...slug]/page.tsx");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("lists the shortest of the names that fit equally well first", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-search-names-" });
    yield* fileSystem.makeDirectory(path.join(cwd, "src"));
    for (const name of [
      "_chat.overview.tsx",
      "ChatView.earlySend.test.tsx",
      "ChatView.logic.test.ts",
      "ChatView.logic.ts",
      "ChatView.pointer.ts",
      "ChatView.tsx",
    ])
      yield* fileSystem.writeFileString(path.join(cwd, "src", name), "text");
    const searchIndex = yield* WorkspaceSearchIndex.make(cwd);
    const names = (query: string, limit: number, kind?: "file") =>
      searchIndex
        .search(query, limit, kind)
        .pipe(Effect.map(({ entries }) => entries.map((entry) => entry.path)));
    expect(yield* names("chat view", 1)).toEqual(["src/ChatView.tsx"]);
    expect(yield* names("chat view", 1, "file")).toEqual(["src/ChatView.tsx"]);
    expect((yield* names("chat view", 10)).slice(0, 2)).toEqual([
      "src/ChatView.tsx",
      "src/ChatView.logic.ts",
    ]);
    expect(yield* names("view logic", 1)).toEqual(["src/ChatView.logic.ts"]);
    expect(yield* names("ChatView.logic.test", 1)).toEqual(["src/ChatView.logic.test.ts"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

function fileItem(relativePath: string): FileItem {
  return {
    relativePath,
    fileName: relativePath.slice(relativePath.lastIndexOf("/") + 1),
    size: 1,
    modified: 0,
    accessFrecencyScore: 0,
    modificationFrecencyScore: 0,
    totalFrecencyScore: 0,
    gitStatus: "clean",
  };
}

it.effect("filters image searches before applying the result limit", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const items = [
        ...Array.from({ length: 200 }, (_, index) => fileItem(`src/file-${index}.ts`)),
        fileItem("public/icon.svg"),
      ];
      const fileSearch = vi.fn(() => ({
        ok: true as const,
        value: {
          items,
          scores: [],
          totalMatched: items.length,
          totalFiles: items.length,
        },
      }));
      const finder = {
        destroy: vi.fn(),
        waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: true })),
        fileSearch,
      } as unknown as FileFinder;
      vi.spyOn(FileFinder, "create").mockReturnValueOnce({ ok: true, value: finder });

      const searchIndex = yield* WorkspaceSearchIndex.make("/workspace/project");
      const resultWithoutKind = yield* searchIndex.search("", 200, undefined, true);
      const resultWithDirectoryKind = yield* searchIndex.search("", 200, "directory", true);

      expect(resultWithoutKind.entries).toEqual([{ kind: "file", path: "public/icon.svg" }]);
      expect(resultWithDirectoryKind.entries).toEqual([{ kind: "file", path: "public/icon.svg" }]);
      expect(fileSearch).toHaveBeenCalledTimes(2);
      expect(fileSearch).toHaveBeenCalledWith("", { pageSize: 25_002 });
    }),
  ),
);

it.effect.each(["scanning", "finishing"])(
  "refresh includes a new file while the previous scan is %s",
  (phase) =>
    Effect.scoped(
      Effect.gen(function* () {
        const ok = <A>(value: A) => ({ ok: true as const, value });
        let state = "idle";
        let indexed = [fileItem("before.ts")];
        vi.spyOn(FileFinder, "create").mockReturnValueOnce(
          ok({
            destroy: vi.fn(),
            getScanProgress: () =>
              ok({
                isScanning: state === "scanning" || state === "started",
                isWarmupComplete: true,
              }),
            waitForIndexReady: async () => {
              if (state === "started") indexed = [fileItem("after.ts")];
              state = "idle";
              return ok(true);
            },
            scanFiles: () => {
              // The native finder can acknowledge the request without starting a scan.
              state = state === "idle" ? "started" : "idle";
              return ok(undefined);
            },
            fileSearch: () =>
              ok({ items: indexed, scores: [], totalMatched: indexed.length, totalFiles: 1 }),
          } as unknown as FileFinder),
        );
        const index = yield* WorkspaceSearchIndex.make("/project");
        state = phase;
        const refresh = yield* index.refresh().pipe(Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(refresh);
        expect((yield* index.search("", 10, "file")).entries).toEqual([
          { kind: "file", path: "after.ts" },
        ]);
      }),
    ),
);

it.effect("scans again before the next search once the library may have missed a change", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const onDisk = [fileItem("src/first.ts")];
      let indexed = [...onDisk];
      const ok = <A>(value: A) => ({ ok: true as const, value });
      let report: WatchBatchCallback = () => {};
      let watcherIsUp = false;
      let scanning = false;
      const scanFiles = vi.fn(() => {
        scanning = true;
        indexed = [...onDisk];
        return ok(undefined);
      });
      vi.spyOn(FileFinder, "create").mockReturnValueOnce(
        ok({
          destroy: vi.fn(),
          waitForIndexReady: async () => {
            scanning = false;
            return ok(true);
          },
          getScanProgress: () => ok({ isScanning: scanning, isWarmupComplete: true }),
          scanFiles,
          watch: (callback: WatchBatchCallback) => {
            if (!watcherIsUp) return { ok: false as const, error: "no watcher yet" };
            report = callback;
            return ok(() => {});
          },
          fileSearch: () =>
            ok({ items: indexed, scores: [], totalMatched: indexed.length, totalFiles: 1 }),
        } as unknown as FileFinder),
      );
      const searchIndex = yield* WorkspaceSearchIndex.make("/project");
      const found = searchIndex
        .search("", 9_000, "file")
        .pipe(Effect.map(({ entries }) => entries.length));
      const change = (kind: WatchEvent["kind"], path: string) => ({ kind, path });

      // What changed before the library's watcher was up never reached it.
      expect(yield* found).toBe(1);
      onDisk.push(fileItem("src/early.ts"));
      watcherIsUp = true;
      expect(yield* found).toBe(2);
      expect(scanFiles).toHaveBeenCalledTimes(1);

      // The library follows a few new files and any number of edits by itself.
      report(Array.from({ length: 3_000 }, () => change("modified", "/project/src/first.ts")));
      report(Array.from({ length: 1_000 }, (_, i) => change("created", `/project/${i}.ts`)));
      expect(yield* found).toBe(2);
      expect(scanFiles).toHaveBeenCalledTimes(1);

      // It reports no more than 1,024 new files after a scan, however many there are.
      onDisk.push(...Array.from({ length: 6_000 }, (_, i) => fileItem(`${i}.ts`)));
      report(Array.from({ length: 24 }, (_, i) => change("created", `/project/b${i}.ts`)));
      expect(yield* Effect.all([found, found], { concurrency: 2 })).toEqual([6_002, 6_002]);
      expect(yield* found).toBe(6_002);
      expect(scanFiles).toHaveBeenCalledTimes(2);

      // It answers the first change of the ignore rules with a scan of its own, and no later one.
      for (const kind of ["created", "modified", "removed"] as const) {
        onDisk.pop();
        report([change(kind, "/project/src/.gitignore")]);
        expect(yield* found).toBe(onDisk.length);
      }
      expect(scanFiles).toHaveBeenCalledTimes(5);

      // A healthy-looking watcher can also miss every report. No scans while nobody searches.
      onDisk.push(fileItem("src/silent.ts"));
      yield* TestClock.adjust("2 minutes");
      expect(scanFiles).toHaveBeenCalledTimes(5);
      expect(yield* Effect.all([found, found], { concurrency: 2 })).toEqual([
        onDisk.length,
        onDisk.length,
      ]);
      expect(yield* found).toBe(onDisk.length);
      expect(scanFiles).toHaveBeenCalledTimes(6);
    }),
  ),
);

it.effect("answers from the previous scan while a slow one takes in missed changes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const ok = <A>(value: A) => ({ ok: true as const, value });
      let report: WatchBatchCallback = () => {};
      let ready = async () => ok(true);
      let items = [fileItem("before.ts")];
      const scanFiles = vi.fn(() => ok(undefined));
      vi.spyOn(FileFinder, "create").mockReturnValueOnce(
        ok({
          destroy: vi.fn(),
          waitForIndexReady: () => ready(),
          getScanProgress: () =>
            ok({ isScanning: scanFiles.mock.calls.length > 0, isWarmupComplete: true }),
          scanFiles,
          watch: (callback: WatchBatchCallback) => {
            report = callback;
            return ok(() => {});
          },
          fileSearch: () => ok({ items, scores: [], totalMatched: items.length, totalFiles: 1 }),
        } as unknown as FileFinder),
      );
      const searchIndex = yield* WorkspaceSearchIndex.make("/home/someone");
      const found = searchIndex
        .search("", 10, "file")
        .pipe(Effect.map(({ entries }) => entries.map((entry) => entry.path)));
      const change = () => report([{ kind: "modified", path: "/home/someone/.gitignore" }]);

      const finish = Promise.withResolvers<ReturnType<typeof ok<boolean>>>();
      ready = () => finish.promise;
      change();
      const first = yield* found.pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 second");
      expect(first.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(first)).toEqual(["before.ts"]);
      // The next key typed does not wait for it all over again, and starts no second scan.
      change();
      expect(yield* found).toEqual(["before.ts"]);
      expect(scanFiles).toHaveBeenCalledTimes(1);

      // It outlasts the longest wait: from then on this folder is not scanned again for changes.
      finish.resolve(ok(false));
      yield* Effect.yieldNow;
      items = [fileItem("after.ts")];
      yield* Effect.promise(() => finish.promise);
      yield* Effect.yieldNow;
      change();
      expect(yield* found).toEqual(["after.ts"]);
      expect(scanFiles).toHaveBeenCalledTimes(1);
    }),
  ),
);

it.effect("preserves unexpected FileFinder creation failures", () =>
  Effect.gen(function* () {
    const cause = new Error("native initialization failed");
    vi.spyOn(FileFinder, "create").mockImplementationOnce(() => {
      throw cause;
    });

    const error = yield* Effect.flip(
      Effect.scoped(WorkspaceSearchIndex.make("/workspace/project")),
    );

    expect(error).toMatchObject({
      _tag: "WorkspaceSearchIndexCreateFailed",
      cwd: "/workspace/project",
      reason: "FileFinder.create threw unexpectedly.",
      cause,
    });
  }),
);

it.effect("keeps returned FileFinder creation diagnostics out of the cause chain", () =>
  Effect.gen(function* () {
    vi.spyOn(FileFinder, "create").mockReturnValueOnce({
      ok: false,
      error: "native index rejected the directory",
    });

    const error = yield* Effect.flip(
      Effect.scoped(WorkspaceSearchIndex.make("/workspace/project")),
    );

    expect(error).toMatchObject({
      _tag: "WorkspaceSearchIndexCreateFailed",
      cwd: "/workspace/project",
      reason: "native index rejected the directory",
    });
    expect(error.cause).toBeUndefined();
  }),
);

it.effect(
  "reads ignore rules during content scans and applies the new rules on the next search",
  () =>
    Effect.gen(function* () {
      const ok = <A>(value: A) => ({ ok: true as const, value });
      let scanning = true;
      const reads: boolean[] = [];
      const finder = {
        destroy: vi.fn(),
        waitForIndexReady: async () => {
          scanning = false;
          return ok(true);
        },
        getScanProgress: () => ok({ isScanning: scanning, isWarmupComplete: !scanning }),
        scanFiles: () => {
          scanning = true;
          return ok(undefined);
        },
        grep: () =>
          ok({
            items: ["a.ts", "b.ts"].map((relativePath) => ({
              relativePath,
              lineNumber: 1,
              lineContent: "lamp",
              matchRanges: [[0, 4]],
            })),
            nextCursor: null,
          }),
      } as unknown as FileFinder;
      vi.spyOn(FileFinder, "create").mockReturnValueOnce(ok(finder));
      let ignore = "b.ts";
      const index = yield* WorkspaceSearchIndex.make(
        "/project",
        "content",
        Effect.sync(() => {
          reads.push(scanning);
          return { paths: new Set([ignore]), filters: "" };
        }),
      );
      const paths = index
        .searchContents({
          query: "lamp",
          limit: 10,
          wholeWord: false,
          caseSensitive: false,
          useRegex: false,
        })
        .pipe(Effect.map((result) => result.matches.map((match) => match.path)));
      expect(yield* paths).toEqual(["a.ts"]);
      expect(yield* paths).toEqual(["a.ts"]);
      ignore = "a.ts";
      yield* TestClock.adjust("31 seconds");
      expect(yield* paths).toEqual(["b.ts"]);
      expect(reads).toEqual([true, true]);
    }).pipe(Effect.scoped),
);

it.effect("waits for the full content index warmup before returning", () =>
  Effect.gen(function* () {
    const waitForIndexReady = vi.fn(async () => ({ ok: true as const, value: true }));
    const finder = {
      destroy: vi.fn(),
      waitForIndexReady,
    } as unknown as FileFinder;
    vi.spyOn(FileFinder, "create").mockReturnValueOnce({ ok: true, value: finder });

    yield* Effect.scoped(WorkspaceSearchIndex.make("/workspace/project", "content"));

    expect(waitForIndexReady).toHaveBeenCalledWith(15_000);
  }),
);

it.effect("preserves a full-index warmup timeout as a structured error", () =>
  Effect.gen(function* () {
    const finder = {
      destroy: vi.fn(),
      waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: false })),
    } as unknown as FileFinder;
    vi.spyOn(FileFinder, "create").mockReturnValueOnce({ ok: true, value: finder });

    const error = yield* Effect.flip(
      Effect.scoped(WorkspaceSearchIndex.make("/workspace/project", "content")),
    );

    expect(error).toMatchObject({
      _tag: "WorkspaceSearchIndexScanTimedOut",
      cwd: "/workspace/project",
      timeout: "15 seconds",
    });
  }),
);

it.effect("returns partial path results when the initial scan times out", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const mixedSearch = vi.fn(() => ({
        ok: true as const,
        value: {
          items: [
            {
              type: "directory" as const,
              item: { relativePath: "src", fileName: "src", fileCount: 1 },
            },
            { type: "file" as const, item: fileItem("src/index.ts") },
          ],
          scores: [],
          totalMatched: 2,
          totalFiles: 1,
        },
      }));
      let scanning = true;
      const finder = {
        destroy: vi.fn(),
        isScanning: vi.fn(() => scanning),
        waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: false })),
        mixedSearch,
      } as unknown as FileFinder;
      vi.spyOn(FileFinder, "create").mockReturnValueOnce({ ok: true, value: finder });

      const searchIndex = yield* WorkspaceSearchIndex.make("/workspace/project", "paths");
      const list = yield* searchIndex.list();
      const search = yield* searchIndex.search("src", 10);
      scanning = true;
      mixedSearch.mockImplementationOnce(() => {
        scanning = false;
        return {
          ok: true as const,
          value: {
            items: [
              {
                type: "directory" as const,
                item: { relativePath: "src", fileName: "src", fileCount: 1 },
              },
              { type: "file" as const, item: fileItem("src/index.ts") },
            ],
            scores: [],
            totalMatched: 2,
            totalFiles: 1,
          },
        };
      });
      const searchCompletingDuringQuery = yield* searchIndex.search("src", 10);
      scanning = false;
      const completedSearch = yield* searchIndex.search("src", 10);

      expect(list).toEqual({
        entries: [
          { kind: "directory", path: "src" },
          { kind: "file", path: "src/index.ts" },
        ],
        truncated: true,
      });
      expect(search.truncated).toBe(true);
      expect(searchCompletingDuringQuery.truncated).toBe(true);
      expect(completedSearch.truncated).toBe(false);
      expect(mixedSearch).toHaveBeenCalledTimes(4);
    }),
  ),
);

it.effect("preserves FileFinder destroy failures as structured defects", () =>
  Effect.gen(function* () {
    const cause = new Error("native destroy failed");
    const finder = {
      destroy: vi.fn(() => {
        throw cause;
      }),
      waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: true })),
    } as unknown as FileFinder;
    vi.spyOn(FileFinder, "create").mockReturnValueOnce({ ok: true, value: finder });

    const exit = yield* Effect.scoped(WorkspaceSearchIndex.make("/workspace/project")).pipe(
      Effect.exit,
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(Cause.hasDies(exit.cause)).toBe(true);
      const error = Cause.squash(exit.cause);
      expect(error).toBeInstanceOf(WorkspaceSearchIndex.WorkspaceSearchIndexDestroyFailed);
      expect(error).toMatchObject({
        _tag: "WorkspaceSearchIndexDestroyFailed",
        cwd: "/workspace/project",
        cause,
      });
    }
  }),
);

it.effect("preserves search and refresh failures with operation context", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const searchCause = new Error("native search failed");
      const refreshCause = new Error("native scan failed");
      const contentSearchCause = new Error("native grep failed");
      const finder = {
        destroy: vi.fn(),
        waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: true })),
        mixedSearch: vi.fn(() => {
          throw searchCause;
        }),
        grep: vi.fn(() => {
          throw contentSearchCause;
        }),
        getScanProgress: () => ({ ok: true, value: { isScanning: false, isWarmupComplete: true } }),
        scanFiles: vi.fn(() => {
          throw refreshCause;
        }),
      } as unknown as FileFinder;
      vi.spyOn(FileFinder, "create").mockReturnValueOnce({ ok: true, value: finder });

      const searchIndex = yield* WorkspaceSearchIndex.make("/workspace/project");
      const query = "authorization: Bearer secret-token";
      const searchError = yield* Effect.flip(searchIndex.search(query, 3));
      const contentSearchError = yield* Effect.flip(
        searchIndex.searchContents({
          query,
          limit: 3,
          caseSensitive: false,
          wholeWord: false,
          useRegex: false,
        }),
      );
      const refreshError = yield* Effect.flip(searchIndex.refresh());

      expect(searchError).toMatchObject({
        _tag: "WorkspaceSearchIndexSearchFailed",
        cwd: "/workspace/project",
        queryLength: query.length,
        pageSize: 200,
        reason: "FileFinder.mixedSearch threw unexpectedly.",
        cause: searchCause,
      });
      expect(searchError).not.toHaveProperty("query");
      expect(searchError.message).not.toMatch(/Bearer|secret-token/);
      expect(contentSearchError).toMatchObject({
        _tag: "WorkspaceSearchIndexSearchFailed",
        cwd: "/workspace/project",
        queryLength: query.length,
        pageSize: 3,
        reason: "FileFinder.grep threw unexpectedly.",
        cause: contentSearchCause,
      });
      expect(contentSearchError).not.toHaveProperty("query");
      expect(contentSearchError.message).not.toMatch(/Bearer|secret-token/);
      expect(refreshError).toMatchObject({
        _tag: "WorkspaceSearchIndexRefreshFailed",
        cwd: "/workspace/project",
        reason: "FileFinder.scanFiles threw unexpectedly.",
        cause: refreshCause,
      });
    }),
  ),
);

it.effect("keeps returned search diagnostics out of the cause chain", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const finder = {
        destroy: vi.fn(),
        waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: true })),
        mixedSearch: vi.fn(() => ({ ok: false, error: "native query rejected" })),
        getScanProgress: () => ({ ok: true, value: { isScanning: false, isWarmupComplete: true } }),
        scanFiles: vi.fn(() => ({ ok: false, error: "native refresh rejected" })),
      } as unknown as FileFinder;
      vi.spyOn(FileFinder, "create").mockReturnValueOnce({ ok: true, value: finder });

      const searchIndex = yield* WorkspaceSearchIndex.make("/workspace/project");
      const query = "authorization: Bearer secret-token";
      const searchError = yield* Effect.flip(searchIndex.search(query, 3));
      const refreshError = yield* Effect.flip(searchIndex.refresh());

      expect(searchError).toMatchObject({
        _tag: "WorkspaceSearchIndexSearchFailed",
        cwd: "/workspace/project",
        queryLength: query.length,
        pageSize: 200,
        reason: "native query rejected",
      });
      expect(searchError).not.toHaveProperty("query");
      expect(searchError.message).not.toMatch(/Bearer|secret-token/);
      expect(searchError.cause).toBeUndefined();
      expect(refreshError).toMatchObject({
        _tag: "WorkspaceSearchIndexRefreshFailed",
        cwd: "/workspace/project",
        reason: "native refresh rejected",
      });
      expect(refreshError.cause).toBeUndefined();
    }),
  ),
);

it.effect("maps Unicode highlights even when byte ranges overlap or split a character", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const lineContent = "é🟢aa中";
      const finder = {
        destroy: vi.fn(),
        waitForIndexReady: async () => ({ ok: true, value: true }),
        grep: () => ({
          ok: true,
          value: {
            items: [
              {
                relativePath: "words.txt",
                lineContent,
                lineNumber: 1,
                matchRanges: [
                  [-1, 2],
                  [2, 4],
                  [2, 6],
                  [6, 8],
                  [0, 11],
                  [8, 99],
                ],
              },
            ],
            nextCursor: null,
          },
        }),
      } as unknown as FileFinder;
      vi.spyOn(FileFinder, "create").mockReturnValueOnce({ ok: true, value: finder });
      const index = yield* WorkspaceSearchIndex.make("/workspace/project", "content");
      const result = yield* index.searchContents({
        query: ".",
        limit: 10,
        caseSensitive: true,
        wholeWord: false,
        useRegex: true,
      });
      expect(result.matches[0]?.matchRanges).toEqual([
        { start: 0, end: 1 },
        { start: 1, end: 2 },
        { start: 1, end: 3 },
        { start: 3, end: 5 },
        { start: 0, end: 6 },
        { start: 5, end: 6 },
      ]);
    }),
  ),
);

it.effect("continues whole-word searches after a filtered grep page", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const nextCursor = {
        __brand: "GrepCursor",
        _offset: 1,
      } as GrepCursor;
      const grepResult = (
        lineContent: string,
        matchRanges: Array<[number, number]>,
        cursor: GrepCursor | null,
      ): GrepResult => ({
        items: [
          {
            relativePath: "src/words.ts",
            fileName: "words.ts",
            gitStatus: "unmodified",
            size: lineContent.length,
            modified: 0,
            isBinary: false,
            totalFrecencyScore: 0,
            accessFrecencyScore: 0,
            modificationFrecencyScore: 0,
            lineNumber: 1,
            col: 0,
            byteOffset: 0,
            lineContent,
            matchRanges,
          },
        ],
        totalMatched: 1,
        totalFilesSearched: 1,
        totalFiles: 1,
        filteredFileCount: 1,
        nextCursor: cursor,
      });
      const grep = vi.fn((_query: string, options?: GrepOptions) =>
        options?.cursor
          ? { ok: true as const, value: grepResult("needle", [[0, 6]], null) }
          : {
              ok: true as const,
              value: grepResult("needleSuffix", [[0, 6]], nextCursor),
            },
      );
      const finder = {
        destroy: vi.fn(),
        waitForIndexReady: vi.fn(async () => ({ ok: true as const, value: true })),
        grep,
      } as unknown as FileFinder;
      vi.spyOn(FileFinder, "create").mockReturnValueOnce({ ok: true, value: finder });

      const searchIndex = yield* WorkspaceSearchIndex.make("/workspace/project", "content");
      const result = yield* searchIndex.searchContents({
        query: "needle",
        limit: 1,
        caseSensitive: true,
        wholeWord: true,
        useRegex: false,
      });

      expect(result).toEqual({
        matches: [
          {
            path: "src/words.ts",
            lineNumber: 1,
            lineContent: "needle",
            matchRanges: [{ start: 0, end: 6 }],
          },
        ],
        truncated: false,
      });
      expect(grep).toHaveBeenCalledTimes(2);
      expect(grep.mock.calls[1]?.[1]?.cursor).toBe(nextCursor);
    }),
  ),
);
