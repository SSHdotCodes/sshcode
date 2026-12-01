// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { LINK_LIMITS } from "@t3tools/contracts";
import { decodeLinkFrame } from "@t3tools/shared/linkFrames";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as LinkFolderReader from "./LinkFolderReader.ts";

const layerTest = Layer.empty.pipe(
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(NodeServices.layer),
);

const makeFolder = Effect.fn(function* (prefix = "t3-link-review-") {
  const fileSystem = yield* FileSystem.FileSystem;
  const dir = yield* fileSystem.makeTempDirectoryScoped({ prefix });
  return yield* Effect.promise(() => NodeFSP.realpath(dir));
});

const write = (root: string, relativePath: string, contents: string | Uint8Array = "") =>
  Effect.promise(async () => {
    const target = NodePath.join(root, relativePath);
    await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true });
    await NodeFSP.writeFile(target, contents);
  });

const git = (cwd: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const vcs = yield* VcsProcess.VcsProcess;
    yield* vcs.run({ operation: "LinkFolderReader.review.git", command: "git", cwd, args });
  });

const gitInit = (cwd: string) => git(cwd, ["init", "-q"]);

const makeReader = (options?: {
  readonly wrapGit?: (real: VcsProcess.VcsProcess["Service"]) => VcsProcess.VcsProcess["Service"];
  readonly afterResolve?: (absolutePath: string) => Effect.Effect<void>;
}) =>
  Effect.gen(function* () {
    const real = yield* VcsProcess.VcsProcess;
    const vcs = options?.wrapGit ? options.wrapGit(real) : real;
    return yield* LinkFolderReader.make(
      options?.afterResolve ? { afterResolve: options.afterResolve } : undefined,
    ).pipe(Effect.provideService(VcsProcess.VcsProcess, vcs));
  });

const errorCode = <A>(effect: Effect.Effect<A, LinkFolderReader.LinkFolderError>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.code),
  );

describe("LinkFolderReader (security review failing tests)", () => {
  it.layer(layerTest)((it) => {
    describe("1. Confinement escapes", () => {
      it.effect(
        "refuses reading, listing, and searching outside the folder via a symlink to a fold-colliding sibling directory (U+0131 vs i on macOS APFS)",
        () =>
          Effect.gen(function* () {
            const parent = yield* makeFolder();
            const shared = NodePath.join(parent, "proj\u0131ct"); // dotless i (U+0131)
            const outside = NodePath.join(parent, "projict"); // ASCII i: distinct dir on APFS, same fold()
            yield* write(shared, "inside.txt", "ok");
            yield* write(outside, "sub/private-data.txt", "OUTSIDE-DATA");
            yield* Effect.promise(() => NodeFSP.symlink(outside, NodePath.join(shared, "escape")));
            const reader = yield* makeReader();

            expect(
              yield* errorCode(
                reader.read({ folder: shared, args: { path: "escape/sub/private-data.txt" } }),
              ),
            ).toBe("denied");
            expect(
              yield* errorCode(reader.list({ folder: shared, args: { path: "escape/sub" } })),
            ).toBe("denied");
            expect(
              yield* errorCode(
                reader.search({
                  folder: shared,
                  args: { query: "OUTSIDE-DATA", path: "escape/sub" },
                }),
              ),
            ).toBe("denied");
          }),
      );

      it.effect(
        "refuses a folder replaced by a symlink to a distinct fold-colliding directory in verifyFolder (U+0131 vs i)",
        () =>
          Effect.gen(function* () {
            const parent = yield* makeFolder();
            const outside = NodePath.join(parent, "projict");
            const alias = NodePath.join(parent, "proj\u0131ct");
            yield* write(outside, "a.txt", "OUTSIDE-DATA");
            yield* Effect.promise(() => NodeFSP.symlink(outside, alias));
            const reader = yield* makeReader();

            expect(yield* errorCode(reader.read({ folder: alias, args: { path: "a.txt" } }))).toBe(
              "denied",
            );
          }),
      );
    });

    describe("2. Step-1 path validation bypassed in search and list", () => {
      it.effect(
        "list omits files whose names violate §8.3 step 1 (trailing space/dot, colon, tilde, control char)",
        () =>
          Effect.gen(function* () {
            const folder = yield* makeFolder();
            yield* write(folder, "normal.txt", "needle");
            yield* write(folder, ".env ", "needle-env-trailing-space");
            yield* write(folder, "auth.json.", "needle-auth-trailing-dot");
            yield* write(folder, "a:b", "needle-colon");
            yield* write(folder, "~tilde", "needle-tilde");
            yield* write(folder, "ctrl\u0007file", "needle-ctrl");
            const reader = yield* makeReader();

            // Confirmed: read() refuses all of these under §8.3 step 1.
            for (const bad of [".env ", "auth.json.", "a:b", "~tilde", "ctrl\u0007file"]) {
              expect(yield* errorCode(reader.read({ folder, args: { path: bad } }))).toBe("denied");
            }

            const listed = yield* reader.list({ folder, args: {} });
            expect(listed.entries.map((entry) => entry.path)).toEqual(["normal.txt"]);
          }),
      );

      it.effect(
        "search omits and does not read files whose names violate §8.3 step 1 (trailing space/dot, colon, tilde, control char)",
        () =>
          Effect.gen(function* () {
            const folder = yield* makeFolder();
            yield* write(folder, "normal.txt", "needle");
            yield* write(folder, ".env ", "needle-env-trailing-space");
            yield* write(folder, "auth.json.", "needle-auth-trailing-dot");
            yield* write(folder, "a:b", "needle-colon");
            yield* write(folder, "~tilde", "needle-tilde");
            yield* write(folder, "ctrl\u0007file", "needle-ctrl");
            const reader = yield* makeReader();

            const searched = yield* reader.search({ folder, args: { query: "needle" } });
            expect(searched.matches.map((match) => match.path)).toEqual(["normal.txt"]);
          }),
      );
    });

    describe("3. Ignore rules fail-closed bypasses", () => {
      it.effect(
        "denies an ignored file even when a subdirectory contains a symlinked .git pointing to the parent .git",
        () =>
          Effect.gen(function* () {
            const folder = yield* makeFolder();
            yield* gitInit(folder);
            yield* write(folder, ".gitignore", "sub/ignored.txt\n");
            yield* write(folder, "sub/ignored.txt", "SHOULD-BE-IGNORED");
            yield* Effect.promise(() =>
              NodeFSP.symlink("../.git", NodePath.join(folder, "sub/.git")),
            );
            const reader = yield* makeReader();

            expect(
              yield* errorCode(reader.read({ folder, args: { path: "sub/ignored.txt" } })),
            ).toBe("denied");
          }),
      );

      it.effect(
        "denies an ignored file when the repo .git/config sets core.worktree to an outside directory",
        () =>
          Effect.gen(function* () {
            const folder = yield* makeFolder();
            const outside = yield* makeFolder("t3-link-outside-wt-");
            yield* gitInit(folder);
            yield* write(folder, ".gitignore", "ignored.txt\n");
            yield* write(folder, "ignored.txt", "LOCAL-IGNORED-SECRET");
            yield* write(outside, "ignored.txt", "unrelated");
            yield* Effect.promise(() =>
              NodeFSP.appendFile(
                NodePath.join(folder, ".git/config"),
                `\n[core]\n\tworktree = ${outside}\n`,
              ),
            );
            const reader = yield* makeReader();

            expect(yield* errorCode(reader.read({ folder, args: { path: "ignored.txt" } }))).toBe(
              "denied",
            );
          }),
      );

      it.effect(
        "ignores ambient GIT_DIR and GIT_WORK_TREE environment variables when evaluating repo ignore rules",
        () =>
          Effect.gen(function* () {
            const folder = yield* makeFolder();
            const otherRepo = yield* makeFolder("t3-link-other-repo-");
            yield* gitInit(folder);
            yield* gitInit(otherRepo);
            yield* write(folder, ".git/info/exclude", "excluded.txt\n");
            yield* write(folder, "excluded.txt", "EXCLUDED-SECRET");
            const reader = yield* makeReader();

            const prevGitDir = process.env.GIT_DIR;
            const prevWorkTree = process.env.GIT_WORK_TREE;
            yield* Effect.gen(function* () {
              process.env.GIT_DIR = NodePath.join(otherRepo, ".git");
              process.env.GIT_WORK_TREE = folder;
              expect(
                yield* errorCode(reader.read({ folder, args: { path: "excluded.txt" } })),
              ).toBe("denied");
            }).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  if (prevGitDir === undefined) delete process.env.GIT_DIR;
                  else process.env.GIT_DIR = prevGitDir;
                  if (prevWorkTree === undefined) delete process.env.GIT_WORK_TREE;
                  else process.env.GIT_WORK_TREE = prevWorkTree;
                }),
              ),
            );
          }),
      );
    });

    describe("4. Search bounds, truncated oracle, and NFD directory scoping", () => {
      it.effect(
        "search truncated, filesScanned, and matches are identical with and without a denied hard-linked file near the 32 MiB searchBytes limit",
        () =>
          Effect.gen(function* () {
            const runOnce = (withHardLink: boolean) =>
              Effect.gen(function* () {
                const folder = yield* makeFolder();
                // 4 admitted files x 7.75 MiB = 31 MiB (<= 32 MiB searchBytes).
                const chunk = "a".repeat(7 * 1024 * 1024 + 768 * 1024);
                for (let index = 1; index <= 4; index += 1) {
                  yield* write(folder, `0${index}.txt`, chunk);
                }
                if (withHardLink) {
                  // Hard-linked file (DENIED) is 2 MiB and sorts BEFORE z-admitted.txt.
                  // 31 MiB + 2 MiB > 32 MiB: must not trigger truncated or skip z-admitted.txt.
                  const hardBytes = "h".repeat(2 * 1024 * 1024);
                  yield* write(folder, "05-hard-a.txt", hardBytes);
                  yield* Effect.promise(() =>
                    NodeFSP.link(
                      NodePath.join(folder, "05-hard-a.txt"),
                      NodePath.join(folder, "05-hard-b.txt"),
                    ),
                  );
                }
                yield* write(folder, "z-admitted.txt", "needle");
                const reader = yield* makeReader();
                return yield* reader.search({ folder, args: { query: "needle" } });
              });

            const withoutHardLink = yield* runOnce(false);
            const withHardLink = yield* runOnce(true);
            expect(withoutHardLink).toEqual({
              matches: [{ path: "z-admitted.txt", line: 1, text: "needle" }],
              truncated: false,
              filesScanned: 5,
            });
            expect(withHardLink).toEqual(withoutHardLink);
          }),
      );

      it.effect(
        "search scoped to an NFD-spelled directory in a Git repository finds admitted files",
        () =>
          Effect.gen(function* () {
            const folder = yield* makeFolder();
            yield* gitInit(folder);
            const nfdDir = "cafe\u0301";
            const nfcDir = nfdDir.normalize("NFC");
            yield* write(folder, `${nfdDir}/a.txt`, "needle");
            const reader = yield* makeReader();

            // read() works for the file, so search() scoped to that directory must find it too.
            expect((yield* reader.read({ folder, args: { path: `${nfcDir}/a.txt` } })).text).toBe(
              "needle",
            );
            const searched = yield* reader.search({
              folder,
              args: { query: "needle", path: nfcDir },
            });
            expect(searched.matches).toHaveLength(1);
          }),
      );

      it.effect(
        "search stops evaluating additional nested repositories once the 2 s searchTimeMs deadline has elapsed",
        () =>
          Effect.gen(function* () {
            const folder = yield* makeFolder();
            yield* gitInit(folder);
            // Nested repos with no admitted files (only ignored/empty), so scan() is not called.
            for (let index = 1; index <= 4; index += 1) {
              yield* Effect.promise(() =>
                NodeFSP.mkdir(NodePath.join(folder, `r${index}`), { recursive: true }),
              );
              yield* gitInit(NodePath.join(folder, `r${index}`));
            }
            let gitCalls = 0;
            const reader = yield* makeReader({
              wrapGit: (real) => ({
                run: (input) =>
                  Effect.gen(function* () {
                    // Adapted to ruling 4 (L2-L6a review 1): each repository now runs a top-level
                    // check before its listing, so count listings (one per repository).
                    if (!input.args.includes("ls-files")) return yield* real.run(input);
                    gitCalls += 1;
                    // Simulate slow nested repo evaluation exceeding searchTimeMs (2 s).
                    if (gitCalls >= 2) {
                      yield* TestClock.adjust(`${LINK_LIMITS.searchTimeMs + 500} millis`);
                    }
                    return yield* real.run(input);
                  }),
              }),
            });

            const result = yield* reader.search({ folder, args: { query: "needle" } });
            expect(result.truncated).toBe(true);
            // Outer repo (1) + first nested repo (2) exceeded 2 s; r2, r3, r4 must not run git.
            expect(gitCalls).toBeLessThanOrEqual(2);
          }),
      );

      it.effect(
        "search stops walking directories in a non-git folder once the 2 s searchTimeMs deadline has elapsed",
        () =>
          Effect.gen(function* () {
            const folder = yield* makeFolder();
            yield* write(folder, "a/first.txt", "x");
            // Subsequent directories contain only empty subdirs (never entering scan()).
            for (let index = 1; index <= 5; index += 1) {
              yield* Effect.promise(() =>
                NodeFSP.mkdir(NodePath.join(folder, `b-empty-${index}`), { recursive: true }),
              );
            }
            const reader = yield* makeReader({
              afterResolve: (absolutePath) =>
                absolutePath.endsWith("first.txt")
                  ? TestClock.adjust(`${LINK_LIMITS.searchTimeMs + 500} millis`)
                  : Effect.void,
            });

            // After first.txt's scan finishes past the 2 s deadline, walkPlain continues walking
            // all remaining empty directories and returns truncated: false instead of true.
            const result = yield* reader.search({ folder, args: { query: "needle" } });
            expect(result.truncated).toBe(true);
          }),
      );
    });

    describe("5. Denied vs absent existence oracles", () => {
      it.effect(
        "does not distinguish existing from missing files inside .ssh via an in-folder symlink (denied vs not_found oracle)",
        () =>
          Effect.gen(function* () {
            const folder = yield* makeFolder();
            yield* write(folder, ".ssh/config", "Host secret");
            yield* Effect.promise(() => NodeFSP.symlink(".ssh", NodePath.join(folder, "sub")));
            const reader = yield* makeReader();

            const existingCode = yield* errorCode(
              reader.read({ folder, args: { path: "sub/config" } }),
            );
            const missingCode = yield* errorCode(
              reader.read({ folder, args: { path: "sub/definitely-not-there" } }),
            );
            expect(existingCode).toBe("denied");
            expect(missingCode).toBe("denied");
          }),
      );

      it.effect(
        "does not distinguish ignored from missing files inside a nested repo subdir via an in-folder symlink",
        () =>
          Effect.gen(function* () {
            const folder = yield* makeFolder();
            yield* write(folder, "repo/.gitignore", "ignored.txt\n");
            yield* write(folder, "repo/subdir/ignored.txt", "IGN");
            yield* gitInit(NodePath.join(folder, "repo"));
            yield* Effect.promise(() =>
              NodeFSP.symlink("repo/subdir", NodePath.join(folder, "sub")),
            );
            const reader = yield* makeReader();

            const ignoredCode = yield* errorCode(
              reader.read({ folder, args: { path: "sub/ignored.txt" } }),
            );
            const missingCode = yield* errorCode(
              reader.read({ folder, args: { path: "sub/definitely-not-there.txt" } }),
            );
            expect(ignoredCode).toBe("denied");
            expect(missingCode).toBe("denied");
          }),
      );

      it.effect(
        "does not distinguish existing from missing .pgpass via capital sharp S spelling (.pgpaẞ) on macOS",
        () =>
          Effect.gen(function* () {
            const folderWith = yield* makeFolder();
            yield* write(folderWith, ".pgpass", "localhost:5432:*:user:secret");
            const folderWithout = yield* makeFolder();
            const reader = yield* makeReader();

            const withCode = yield* errorCode(
              reader.read({ folder: folderWith, args: { path: ".pgpa\u1e9e" } }),
            );
            const withoutCode = yield* errorCode(
              reader.read({ folder: folderWithout, args: { path: ".pgpa\u1e9e" } }),
            );
            expect(withCode).toBe("denied");
            expect(withoutCode).toBe("denied");
          }),
      );
    });

    describe("6. Cross-slice L2/L6a NUL round-trip mismatch and cache-slot duplication", () => {
      it.effect(
        "read result for a file with NUL after 8 KiB fails round-trip through decodeLinkFrame (L2/L6a NUL mismatch)",
        () =>
          Effect.gen(function* () {
            const folder = yield* makeFolder();
            const bytes = new Uint8Array(LINK_LIMITS.binarySniffBytes + 16);
            bytes.fill(0x41); // 'A'
            bytes[LINK_LIMITS.binarySniffBytes] = 0x00; // NUL just past 8 KiB sniff boundary
            yield* write(folder, "late-nul.txt", bytes);
            const reader = yield* makeReader();

            const exit = yield* Effect.exit(
              reader.read({ folder, args: { path: "late-nul.txt" } }),
            );
            if (Exit.isSuccess(exit)) {
              // If read() admits the file as text, its file-res frame must decode cleanly in L2.
              const wire = JSON.stringify({
                t: "file-res",
                id: "f1",
                ok: true,
                result: exit.value,
              });
              expect(decodeLinkFrame(wire).kind).toBe("frame");
            } else {
              const error = yield* Effect.flip(
                reader.read({ folder, args: { path: "late-nul.txt" } }),
              );
              expect(error.code).toBe("binary");
            }
          }),
      );

      it.effect(
        "symlinks to the same nested repository should not consume separate slots of the 8-repository cap",
        () =>
          Effect.gen(function* () {
            const folder = yield* makeFolder();
            yield* write(folder, "r1/a.txt", "one");
            yield* gitInit(NodePath.join(folder, "r1"));
            yield* write(folder, "r2/b.txt", "two");
            yield* gitInit(NodePath.join(folder, "r2"));
            // 7 symlinks all pointing to the same repository r1.
            for (let index = 1; index <= 7; index += 1) {
              yield* Effect.promise(() =>
                NodeFSP.symlink("r1", NodePath.join(folder, `s${index}`)),
              );
            }
            const reader = yield* makeReader();
            // Reading through s1..s7 should evaluate r1 once, not consume 8 distinct repo slots.
            for (let index = 1; index <= 7; index += 1) {
              yield* reader.read({ folder, args: { path: `s${index}/a.txt` } });
            }
            // Only 2 distinct repositories exist (r1 and r2), so r2 must still be readable.
            expect((yield* reader.read({ folder, args: { path: "r2/b.txt" } })).text).toBe("two");
          }),
      );
    });
  });
});
