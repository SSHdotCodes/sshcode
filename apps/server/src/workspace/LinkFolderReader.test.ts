// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import {
  LINK_LIMITS,
  VcsProcessExitError,
  VcsProcessOutputLimitError,
  VcsProcessStdinWriteError,
  VcsProcessTimeoutError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { decodeLinkFrame } from "@t3tools/shared/linkFrames";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as LinkFolderReader from "./LinkFolderReader.ts";

const layerTest = Layer.empty.pipe(
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(NodeServices.layer),
);

/** A real temp folder, by its real path (macOS temp dirs sit behind `/var -> /private/var`). */
const makeFolder = Effect.fn(function* (prefix = "t3-link-folder-") {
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
    yield* vcs.run({ operation: "LinkFolderReader.test.git", command: "git", cwd, args });
  });

const gitInit = (cwd: string) => git(cwd, ["init", "-q"]);

/** The reader under test, with an optional Git runner wrapper and resolve hook. */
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

const exitBase = { operation: "x", command: "git", cwd: "/secret/host/path" };

describe("LinkFolderReader", () => {
  it.layer(layerTest)((it) => {
    describe("strict writes (§9.1–9.4)", () => {
      it.effect("leaves no parents when writing fails after preparation", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          const reader = yield* makeReader();
          let allowed = true;
          const failure = yield* errorCode(
            reader.write({
              folder,
              linkId: "peer",
              args: { path: "empty/child/fixture.txt", content: "test", baseVersion: null },
              authorize: Effect.sync(() => allowed),
              beforeCommit: () =>
                Effect.sync(() => {
                  allowed = false;
                }),
            }),
          );
          expect(failure).toBe("policy");
          expect(yield* Effect.promise(() => NodeFSP.readdir(folder))).toEqual([]);
        }),
      );

      it.effect("refuses BiDi format controls and rechecks extra exclusions on undo", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          const reader = yield* makeReader();
          expect(
            yield* errorCode(
              reader.write({
                folder,
                linkId: "peer",
                args: { path: "fixture\u202E.txt", content: "test", baseVersion: null },
              }),
            ),
          ).toBe("denied");
          const rules: string[] = [];
          const edits = [];
          for (const path of ["one.txt", "two.txt"]) {
            const edit = yield* reader.write({
              folder,
              linkId: "peer",
              args: { path, content: "fixture", baseVersion: null },
            });
            edits.push({ path, before: null, afterVersion: edit.version });
          }
          expect(
            yield* errorCode(
              reader.restore({
                folder,
                edits,
                extraSecretPatterns: rules,
                afterCommit: () =>
                  Effect.sync(() => {
                    rules.push("two.txt");
                  }),
              }),
            ),
          ).toBe("denied");
          expect(
            yield* Effect.promise(() => NodeFSP.readFile(NodePath.join(folder, "two.txt"), "utf8")),
          ).toBe("fixture");
        }),
      );

      it.effect(
        "a rewrite keeps the file's byte-order mark, and undo gives the old file back",
        () =>
          Effect.gen(function* () {
            const folder = yield* makeFolder();
            const reader = yield* makeReader();
            const bytes = () =>
              Effect.promise(() => NodeFSP.readFile(NodePath.join(folder, "setup.ps1"), "utf8"));
            yield* write(folder, "setup.ps1", "\uFEFFold é");
            const read = yield* reader.read({ folder, args: { path: "setup.ps1" } });
            const edit = yield* reader.write({
              folder,
              linkId: "peer",
              args: { path: "setup.ps1", content: "new é", baseVersion: read.version },
            });
            expect(yield* bytes()).toBe("\uFEFFnew é");
            const again = yield* reader.write({
              folder,
              linkId: "peer",
              args: { path: "setup.ps1", content: "newer é", baseVersion: edit.version },
            });
            expect(yield* bytes()).toBe("\uFEFFnewer é");

            const undone = yield* reader.restore({
              folder,
              edits: [{ path: "setup.ps1", before: "plain", afterVersion: again.version }],
              afterCommit: () => Effect.void,
            });
            expect(undone).toEqual([]);
            expect(yield* bytes()).toBe("plain");
          }),
      );

      it.effect("charges saved preimages for deletes and shrinking replacements", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          const reader = yield* makeReader();
          const old = "x".repeat(LINK_LIMITS.writeFileBytes);
          const version = NodeCrypto.createHash("sha256").update(old).digest("hex").slice(0, 32);
          const path = "fixture.txt";
          const cap = LINK_LIMITS.writtenBytesPerDay / LINK_LIMITS.writeFileBytes;
          for (let index = 0; index < cap; index++) {
            if (index === LINK_LIMITS.writesPerHour) yield* TestClock.adjust("1 hour");
            yield* write(folder, path, old);
            yield* reader.write({
              folder,
              linkId: "peer",
              args:
                index % 2 === 0
                  ? { path, baseVersion: version, content: "small" }
                  : { path, baseVersion: version, delete: true },
            });
          }
          yield* write(folder, path, old);
          expect(
            yield* errorCode(
              reader.write({
                folder,
                linkId: "peer",
                args: { path, baseVersion: version, delete: true },
              }),
            ),
          ).toBe("rate_limited");
        }),
      );

      it.effect("protects checked-in project commands, repository commands and mise config", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          const reader = yield* makeReader();
          const create = (path: string) =>
            reader.write({
              folder,
              linkId: "peer",
              args: { path, content: "fixture", baseVersion: null },
            });
          yield* gitInit(folder);
          yield* write(
            folder,
            "t3.json",
            JSON.stringify({
              scripts: [
                {
                  name: "Fixture",
                  command: "node 'scripts/setup file.ts'",
                  runOnSettle: true,
                },
                { name: "Alias fixture", command: "node scripts/alias.mjs" },
              ],
            }),
          );
          yield* write(folder, "tools/actual.mjs", "fixture");
          yield* Effect.promise(async () => {
            await NodeFSP.mkdir(NodePath.join(folder, "scripts"));
            await NodeFSP.symlink(
              "../tools/actual.mjs",
              NodePath.join(folder, "scripts/alias.mjs"),
            );
          });
          yield* git(folder, ["config", "--local", "core.hooksPath", "githooks"]);
          yield* git(folder, [
            "config",
            "--local",
            "filter.fixture.clean",
            "node ./commands/filter.mjs",
          ]);
          yield* git(folder, ["config", "--local", "filter.fixture.smudge", "commands/smudge.mjs"]);
          yield* git(folder, [
            "config",
            "--local",
            "filter.fixture.process",
            "node commands/process.mjs",
          ]);
          yield* git(folder, [
            "config",
            "--local",
            "diff.fixture.textconv",
            "node commands/text.mjs",
          ]);
          yield* git(folder, [
            "config",
            "--local",
            "merge.fixture.driver",
            "node commands/merge.mjs %O %A %B",
          ]);
          for (const path of [
            "scripts/setup file.ts",
            "githooks/pre-commit",
            "commands/filter.mjs",
            "commands/smudge.mjs",
            "commands/process.mjs",
            "commands/text.mjs",
            "commands/merge.mjs",
            "mise.toml",
            "MISE.LOCAL.TOML",
          ]) {
            expect(yield* errorCode(create(path)), path).toBe("denied");
          }
          const { version } = yield* reader.read({ folder, args: { path: "tools/actual.mjs" } });
          expect(
            yield* errorCode(
              reader.write({
                folder,
                linkId: "peer",
                args: {
                  path: "tools/actual.mjs",
                  baseVersion: version,
                  content: "replacement fixture",
                },
              }),
            ),
          ).toBe("denied");
          yield* create("src/application.ts");
          yield* write(
            folder,
            "t3.json",
            '{"scripts":[{"name":"New fixture","command":"node src/future.ts"}]}',
          );
          expect(yield* errorCode(create("src/future.ts"))).toBe("denied");
        }),
      );
      it.effect("creates parents, refuses stale or occupied versions, and keeps file modes", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          const reader = yield* makeReader();
          const path = "src/lib/entry.ts";
          const target = NodePath.join(folder, path);
          const edit = (args: Parameters<typeof reader.write>[0]["args"]) =>
            reader.write({ folder, linkId: "peer", args });
          const created = yield* edit({ path, baseVersion: null, content: "first" });
          expect(created.before).toBeNull();
          expect((yield* Effect.promise(() => NodeFSP.stat(target))).mode & 0o777).toBe(0o644);
          expect(yield* errorCode(edit({ path, baseVersion: null, content: "occupied" }))).toBe(
            "conflict",
          );
          yield* Effect.promise(() => NodeFSP.chmod(target, 0o1751));
          const replaced = yield* edit({ path, baseVersion: created.version!, content: "second" });
          expect(replaced.before).toBe("first");
          expect(replaced.beforeMode).toBe(0o751);
          expect((yield* Effect.promise(() => NodeFSP.stat(target))).mode & 0o7777).toBe(0o751);
          expect(
            yield* errorCode(edit({ path, baseVersion: created.version!, delete: true })),
          ).toBe("conflict");
          expect(
            yield* errorCode(
              edit({ path: "src/lib", baseVersion: created.version!, delete: true }),
            ),
          ).toBe("denied");
          expect(yield* edit({ path, baseVersion: replaced.version!, delete: true })).toMatchObject(
            {
              before: "second",
              after: null,
              version: null,
            },
          );
          expect(yield* Effect.promise(() => NodeFSP.readdir(NodePath.dirname(target)))).toEqual(
            [],
          );
        }),
      );

      it.effect(
        "rejects protected paths for all three mutations, in either spelling and through links",
        () =>
          Effect.gen(function* () {
            const folder = yield* makeFolder();
            const reader = yield* makeReader();
            const aliases = [
              ".git",
              ".gitignore",
              ".gitmodules",
              ".gitattributes",
              ".claude/settings.json",
              ".claude/settings.local.json",
              ".claude/skills/x",
              ".claude/commands/x",
              ".claude/agents/x",
              ".codex/x",
              ".cursor/mcp.json",
              ".cursor/sandbox.json",
              ".cursorrules",
              ".vscode/x",
              ".idea/x",
              ".github/x",
              ".mcp.json",
              ".envrc",
              ".t3/x",
              ".agents/x",
              ".gemini/x",
              ".opencode/x",
              ".pi/x",
              ".grok/x",
              ".husky/x",
              ".githooks/x",
              ".pre-commit-config.yaml",
              ".lefthook.yml",
              ".yarnrc.yml",
              ".pnpmfile.cjs",
              ".npmrc",
              ".cargo/x",
              "t3.json",
              "AGENTS.md",
              "CLAUDE.md",
              "GEMINI.md",
              "opencode.json",
              "opencode.jsonc",
              "mcp.json",
              "SYSTEM.md",
              "SKILL.md",
              "CLAUDE.local.md",
              "AGENTS.override.md",
              "APPEND_SYSTEM.md",
              "lefthook.yml",
              "lefthook.yaml",
              "lefthook-local.yml",
              "lefthook-local.yaml",
              "prod.env",
              "credentials.json",
            ];
            yield* Effect.promise(async () => {
              await NodeFSP.mkdir(NodePath.join(folder, "réal"));
              await NodeFSP.symlink("réal", NodePath.join(folder, "alias"), "dir");
            });
            const baseVersion = NodeCrypto.createHash("sha256")
              .update("fixture")
              .digest("hex")
              .slice(0, 32);
            for (const name of [...aliases, "token-café.json"]) {
              const relative = `re\u0301al/${name.normalize("NFD")}`;
              yield* write(folder, relative, "fixture");
              for (const path of [
                relative,
                relative.toUpperCase().normalize("NFC"),
                `alias/${name}`,
              ]) {
                for (const args of [
                  { path, baseVersion: null, content: "create" },
                  { path, baseVersion, content: "replace" },
                  { path, baseVersion, delete: true },
                ] as const) {
                  expect(
                    yield* errorCode(reader.write({ folder, linkId: "peer", args })),
                    path,
                  ).toBe("denied");
                }
              }
            }
            yield* write(folder, "réal/source.txt", "fixture");
            for (const args of [
              { path: "alias/new.txt", baseVersion: null, content: "create" },
              { path: "alias/source.txt", baseVersion, content: "replace" },
              { path: "alias/source.txt", baseVersion, delete: true },
            ] as const) {
              expect(yield* errorCode(reader.write({ folder, linkId: "peer", args }))).toBe(
                "denied",
              );
            }
          }),
      );

      it.effect("writes an approved file when git config exits without reading stdin", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          yield* gitInit(folder);
          const reader = yield* makeReader({
            wrapGit: (real) => ({
              run: (input) =>
                input.args.includes("config") && input.stdin !== undefined
                  ? Effect.fail(
                      new VcsProcessStdinWriteError({ ...exitBase, stdinBytes: 0, cause: "EPIPE" }),
                    )
                  : real.run(input),
            }),
          });
          yield* reader.write({
            folder,
            linkId: "peer",
            args: { path: "approved.txt", baseVersion: null, content: "approved" },
          });
          expect((yield* reader.read({ folder, args: { path: "approved.txt" } })).text).toBe(
            "approved",
          );
        }),
      );

      it.effect("denies ignored files and invalidates the listing after a successful write", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          yield* gitInit(folder);
          yield* write(folder, ".gitignore", "local.yaml\nignored-dir/\n");
          const reader = yield* makeReader();
          const edit = (args: Parameters<typeof reader.write>[0]["args"]) =>
            reader.write({ folder, linkId: "peer", args });
          expect(
            yield* errorCode(edit({ path: "local.yaml", baseVersion: null, content: "new" })),
          ).toBe("denied");
          expect(
            yield* errorCode(
              edit({ path: "ignored-dir/new.txt", baseVersion: null, content: "new" }),
            ),
          ).toBe("denied");
          yield* write(folder, "local.yaml", "fixture");
          const baseVersion = NodeCrypto.createHash("sha256")
            .update("fixture")
            .digest("hex")
            .slice(0, 32);
          expect(yield* errorCode(edit({ path: "local.yaml", baseVersion, content: "new" }))).toBe(
            "denied",
          );
          expect(yield* errorCode(edit({ path: "local.yaml", baseVersion, delete: true }))).toBe(
            "denied",
          );
          const created = yield* edit({ path: "src/new.ts", baseVersion: null, content: "new" });
          expect((yield* reader.read({ folder, args: { path: "src/new.ts" } })).version).toBe(
            created.version,
          );
        }),
      );

      it.effect("refuses a delete or replacement that cannot be journaled", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          const reader = yield* makeReader();
          const path = "large.ts";
          yield* write(folder, path, "a".repeat(LINK_LIMITS.journalEntryBytes + 1));
          const { version } = yield* reader.read({ folder, args: { path } });
          for (const args of [
            { path, baseVersion: version, delete: true },
            { path, baseVersion: version, content: "small" },
          ] as const) {
            expect(yield* errorCode(reader.write({ folder, linkId: "peer", args }))).toBe(
              "too_large",
            );
          }
          const badContent = {
            path: "big.ts",
            baseVersion: null,
            content: "é".repeat(LINK_LIMITS.writeFileBytes / 2 + 1),
          } as const;
          expect(yield* errorCode(reader.write({ folder, linkId: "peer", args: badContent }))).toBe(
            "too_large",
          );
        }),
      );

      it.effect(
        "checks the version again after preparation and serializes writes to a folder",
        () =>
          Effect.gen(function* () {
            const folder = yield* makeFolder();
            const reader = yield* makeReader();
            const path = "source.ts";
            const create = (content: string) =>
              reader.write({ folder, linkId: content, args: { path, baseVersion: null, content } });
            const results = yield* Effect.all(
              [Effect.result(create("one")), Effect.result(create("two"))],
              { concurrency: 2 },
            );
            expect(results.map((result) => result._tag).sort()).toEqual(["Failure", "Success"]);
            const { version } = yield* reader.read({ folder, args: { path } });
            expect(
              yield* errorCode(
                reader.write({
                  folder,
                  linkId: "peer",
                  args: { path, baseVersion: version, content: "replace" },
                  beforeCommit: () => write(folder, path, "changed by owner"),
                }),
              ),
            ).toBe("conflict");
            expect((yield* reader.read({ folder, args: { path } })).text).toBe("changed by owner");
          }),
      );

      it.effect("enforces the hour and day write limits independently for each link", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          const reader = yield* makeReader();
          const create = (index: number, linkId = "peer", content = "") =>
            reader.write({
              folder,
              linkId,
              args: { path: `${linkId}-${index}.ts`, baseVersion: null, content },
            });
          const maxText = "x".repeat(LINK_LIMITS.writeFileBytes);
          for (let index = 0; index < LINK_LIMITS.writesPerHour; index++)
            yield* create(index, "peer", maxText);
          expect(yield* errorCode(create(LINK_LIMITS.writesPerHour))).toBe("rate_limited");
          yield* create(0, "other");
          yield* TestClock.adjust("1 hour");
          const byteLimit = LINK_LIMITS.writtenBytesPerDay / LINK_LIMITS.writeFileBytes;
          for (let index = LINK_LIMITS.writesPerHour; index < byteLimit; index++)
            yield* create(index, "peer", maxText);
          expect(yield* errorCode(create(byteLimit, "peer", "x"))).toBe("rate_limited");
          for (let index = byteLimit; index < LINK_LIMITS.createsAndDeletesPerDay; index++)
            yield* create(index);
          expect(yield* errorCode(create(LINK_LIMITS.createsAndDeletesPerDay))).toBe(
            "rate_limited",
          );
        }),
      );
    });

    describe("confinement (§8.3)", () => {
      it.effect("reads an admitted file with its version and line count", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          yield* write(folder, "src/a.ts", "one\ntwo\nthree\n");
          const reader = yield* makeReader();
          const result = yield* reader.read({ folder, args: { path: "src/a.ts" } });
          const sha = NodeCrypto.createHash("sha256").update("one\ntwo\nthree\n").digest("hex");
          expect(result).toEqual({
            text: "one\ntwo\nthree\n",
            version: sha.slice(0, 32),
            totalLines: 3,
          });
          const range = yield* reader.read({
            folder,
            args: { path: "src/a.ts", startLine: 2, lineCount: 1 },
          });
          expect(range.text).toBe("two\n");
          expect(range.totalLines).toBe(3);
        }),
      );

      it.effect("answers denied, never not_found, for a missing path (no existence oracle)", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          const reader = yield* makeReader();
          expect(yield* errorCode(reader.read({ folder, args: { path: "missing.ts" } }))).toBe(
            "denied",
          );
          expect(yield* errorCode(reader.read({ folder, args: { path: "gone/x.ts" } }))).toBe(
            "denied",
          );
          expect(yield* errorCode(reader.list({ folder, args: { path: "gone" } }))).toBe("denied");
          expect(
            yield* errorCode(reader.search({ folder, args: { query: "x", path: "gone" } })),
          ).toBe("denied");
        }),
      );

      it.effect.each([
        ["absolute path", "/etc/passwd"],
        ["home path", "~/x"],
        ["home segment", "a/~b"],
        ["parent segment", "../x"],
        ["inner parent segment", "a/../../x"],
        ["dot segment", "./a.ts"],
        ["empty segment", "a//b"],
        ["trailing slash", "a/"],
        ["empty path", ""],
        ["NUL", "a\u0000b"],
        ["control character", "a\u0007b"],
        ["DEL", "a\u007fb"],
        ["colon (alternate data stream / drive)", "a:b"],
        ["trailing dot", "x."],
        ["trailing space", "x "],
        ["trailing dot in a directory", "dir./a.ts"],
        ["backslash separator", "a\\..\\..\\x"],
        ["17 segments", Array.from({ length: 17 }, () => "d").join("/")],
      ] as const)("refuses a %s", ([_label, path]) =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          yield* write(folder, "a.ts", "x");
          const reader = yield* makeReader();
          expect(yield* errorCode(reader.read({ folder, args: { path } }))).toBe("denied");
        }),
      );

      it.effect("allows 16 segments", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          const path = [...Array.from({ length: 15 }, () => "d"), "f.txt"].join("/");
          yield* write(folder, path, "deep");
          const reader = yield* makeReader();
          expect((yield* reader.read({ folder, args: { path } })).text).toBe("deep");
        }),
      );

      it.effect("refuses a final symlink even when it points inside the folder", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          yield* write(folder, "real.txt", "x");
          yield* Effect.promise(() =>
            NodeFSP.symlink("real.txt", NodePath.join(folder, "link.txt")),
          );
          const reader = yield* makeReader();
          expect(yield* errorCode(reader.read({ folder, args: { path: "link.txt" } }))).toBe(
            "denied",
          );
          const listed = yield* reader.list({ folder, args: {} });
          expect(listed.entries.map((entry) => entry.path)).toEqual(["real.txt"]);
        }),
      );

      it.effect("refuses docs/a -> ../.env (symlink to a secret)", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          yield* write(folder, ".env", "TOKEN=hunter2");
          yield* write(folder, "docs/readme.md", "x");
          yield* Effect.promise(() => NodeFSP.symlink("../.env", NodePath.join(folder, "docs/a")));
          const reader = yield* makeReader();
          expect(yield* errorCode(reader.read({ folder, args: { path: "docs/a" } }))).toBe(
            "denied",
          );
        }),
      );

      it.effect("refuses a directory link that leaves the folder, for read and list", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          const outside = yield* makeFolder("t3-link-outside-");
          yield* write(outside, "file.txt", "outside");
          yield* Effect.promise(() => NodeFSP.symlink(outside, NodePath.join(folder, "out")));
          const reader = yield* makeReader();
          expect(yield* errorCode(reader.read({ folder, args: { path: "out/file.txt" } }))).toBe(
            "denied",
          );
          expect(yield* errorCode(reader.list({ folder, args: { path: "out" } }))).toBe("denied");
          const search = yield* reader.search({ folder, args: { query: "outside" } });
          expect(search.matches).toEqual([]);
        }),
      );

      it.effect("refuses a hard-linked file under both names and omits both from list", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          yield* write(folder, "a.txt", "shared inode");
          yield* write(folder, "plain.txt", "x");
          yield* Effect.promise(() =>
            NodeFSP.link(NodePath.join(folder, "a.txt"), NodePath.join(folder, "hard.txt")),
          );
          const reader = yield* makeReader();
          expect(yield* errorCode(reader.read({ folder, args: { path: "a.txt" } }))).toBe("denied");
          expect(yield* errorCode(reader.read({ folder, args: { path: "hard.txt" } }))).toBe(
            "denied",
          );
          const listed = yield* reader.list({ folder, args: {} });
          expect(listed.entries.map((entry) => entry.path)).toEqual(["plain.txt"]);
          const search = yield* reader.search({ folder, args: { query: "shared" } });
          expect(search.matches).toEqual([]);
        }),
      );

      it.effect("detects a final component swapped for another file after the check", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          yield* write(folder, "a.txt", "checked");
          const outside = yield* makeFolder("t3-link-outside-");
          yield* write(outside, "other.txt", "swapped in");
          const reader = yield* makeReader({
            afterResolve: (absolutePath) =>
              Effect.promise(async () => {
                if (!absolutePath.endsWith("a.txt")) return;
                await NodeFSP.rename(NodePath.join(outside, "other.txt"), absolutePath);
              }),
          });
          expect(yield* errorCode(reader.read({ folder, args: { path: "a.txt" } }))).toBe("denied");
        }),
      );

      it.effect(
        "detects a final component swapped for a symlink after the check (O_NOFOLLOW)",
        () =>
          Effect.gen(function* () {
            const folder = yield* makeFolder();
            yield* write(folder, "a.txt", "checked");
            yield* write(folder, ".env", "SECRET");
            const reader = yield* makeReader({
              afterResolve: (absolutePath) =>
                Effect.promise(async () => {
                  if (!absolutePath.endsWith("a.txt")) return;
                  await NodeFSP.rm(absolutePath);
                  await NodeFSP.symlink(".env", absolutePath);
                }),
            });
            expect(yield* errorCode(reader.read({ folder, args: { path: "a.txt" } }))).toBe(
              "denied",
            );
          }),
      );

      it.effect("detects a listed directory swapped after the check", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          yield* write(folder, "dir/a.txt", "x");
          const outside = yield* makeFolder("t3-link-outside-");
          yield* write(outside, "b.txt", "x");
          const reader = yield* makeReader({
            afterResolve: (absolutePath) =>
              Effect.promise(async () => {
                if (!absolutePath.endsWith("dir")) return;
                // Moved aside, not removed: ext4 would hand a removed directory's inode to the new
                // one, and the swap would not be a swap at all.
                await NodeFSP.rename(absolutePath, `${absolutePath}-old`);
                await NodeFSP.mkdir(absolutePath);
                await NodeFSP.writeFile(NodePath.join(absolutePath, "c.txt"), "x");
              }),
          });
          expect(yield* errorCode(reader.list({ folder, args: { path: "dir" } }))).toBe("denied");
        }),
      );

      it.effect("compares file identity as bigints (64-bit inodes)", () =>
        Effect.sync(() => {
          const big = 2n ** 60n;
          // As Numbers these two inodes are the same value.
          expect(Number(big)).toBe(Number(big + 1n));
          expect(
            LinkFolderReader.sameFileIdentity({ dev: 1n, ino: big }, { dev: 1n, ino: big + 1n }),
          ).toBe(false);
          expect(
            LinkFolderReader.sameFileIdentity({ dev: 1n, ino: big }, { dev: 1n, ino: big }),
          ).toBe(true);
          expect(
            LinkFolderReader.sameFileIdentity({ dev: big, ino: 5n }, { dev: big + 1n, ino: 5n }),
          ).toBe(false);
        }),
      );

      it.effect("refuses a folder that is no longer its own real path", () =>
        Effect.gen(function* () {
          const parent = yield* makeFolder();
          yield* write(parent, "real/a.txt", "x");
          yield* Effect.promise(() =>
            NodeFSP.symlink(NodePath.join(parent, "real"), NodePath.join(parent, "alias")),
          );
          const reader = yield* makeReader();
          const folder = NodePath.join(parent, "alias");
          expect(yield* errorCode(reader.read({ folder, args: { path: "a.txt" } }))).toBe("denied");
        }),
      );

      it.effect(
        "accepts a folder only by its exact real path (NFD on disk, NFC asked: denied)",
        () =>
          Effect.gen(function* () {
            const parent = yield* makeFolder();
            const nfd = "Proje\u0301ct";
            yield* write(parent, `${nfd}/a.txt`, "x");
            const reader = yield* makeReader();
            const exact = yield* Effect.promise(() => NodeFSP.realpath(NodePath.join(parent, nfd)));
            expect((yield* reader.read({ folder: exact, args: { path: "a.txt" } })).text).toBe("x");
            const otherSpelling = NodePath.join(parent, nfd.normalize("NFC"));
            expect(
              yield* errorCode(reader.read({ folder: otherSpelling, args: { path: "a.txt" } })),
            ).toBe("denied");
            expect(
              yield* errorCode(
                reader.read({ folder: exact.toUpperCase(), args: { path: "a.txt" } }),
              ),
            ).toBe("denied");
          }),
      );
    });

    describe("unreadable (§8.4)", () => {
      it.effect.each([".GIT/config", ".Git/HEAD", ".git/config", "sub/.git/HEAD", ".git"])(
        "refuses version-control internals: %s",
        (path) =>
          Effect.gen(function* () {
            const folder = yield* makeFolder();
            yield* gitInit(folder);
            yield* write(folder, "sub/.git/HEAD", "ref: x");
            const reader = yield* makeReader();
            expect(yield* errorCode(reader.read({ folder, args: { path } }))).toBe("denied");
          }),
      );

      it.effect.each([".ENV", "prod.env", "ID_ED25519", ".T3/x", "config/credentials.json"])(
        "refuses built-in secret %s even when Git tracks it",
        (path) =>
          Effect.gen(function* () {
            const folder = yield* makeFolder();
            yield* gitInit(folder);
            yield* write(folder, path, "SECRET");
            yield* git(folder, ["add", "-f", "--", path]);
            const reader = yield* makeReader();
            expect(yield* errorCode(reader.read({ folder, args: { path } }))).toBe("denied");
            const lower = path.toLowerCase();
            expect(yield* errorCode(reader.read({ folder, args: { path: lower } }))).toBe("denied");
          }),
      );

      it.effect("refuses built-in secrets in a folder without Git", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          yield* write(folder, ".env", "SECRET");
          yield* write(folder, "keys/id_ed25519", "SECRET");
          const reader = yield* makeReader();
          expect(yield* errorCode(reader.read({ folder, args: { path: ".env" } }))).toBe("denied");
          expect(yield* errorCode(reader.read({ folder, args: { path: ".ENV" } }))).toBe("denied");
          expect(yield* errorCode(reader.read({ folder, args: { path: "keys/ID_ED25519" } }))).toBe(
            "denied",
          );
        }),
      );

      it.effect("applies per-link patterns on top of the built-in list", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          yield* write(folder, "local.yaml", "x");
          const reader = yield* makeReader();
          expect(
            yield* errorCode(
              reader.read({
                folder,
                args: { path: "local.yaml" },
                extraSecretPatterns: ["local.yaml"],
              }),
            ),
          ).toBe("denied");
        }),
      );

      it.effect("refuses an ignored file and does not tell it apart from a missing one", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          yield* gitInit(folder);
          yield* write(folder, ".gitignore", "local.yaml\nbuild/\n");
          yield* write(folder, "local.yaml", "password: x");
          yield* write(folder, "build/out.js", "x");
          yield* write(folder, "src/a.ts", "x");
          const reader = yield* makeReader();
          expect(yield* errorCode(reader.read({ folder, args: { path: "local.yaml" } }))).toBe(
            "denied",
          );
          expect(yield* errorCode(reader.read({ folder, args: { path: "LOCAL.YAML" } }))).toBe(
            "denied",
          );
          expect(yield* errorCode(reader.read({ folder, args: { path: "build/out.js" } }))).toBe(
            "denied",
          );
          expect(yield* errorCode(reader.read({ folder, args: { path: "missing.yaml" } }))).toBe(
            "denied",
          );
          expect(yield* errorCode(reader.list({ folder, args: { path: "build" } }))).toBe("denied");
          const listed = yield* reader.list({ folder, args: { depth: 2 } });
          expect(listed.entries.map((entry) => entry.path).toSorted()).toEqual([
            ".gitignore",
            "src",
            "src/a.ts",
          ]);
          expect((yield* reader.read({ folder, args: { path: "src/a.ts" } })).text).toBe("x");
        }),
      );

      it.effect(
        "refuses an ignored file whatever the NFC/NFD spelling of the request or the disk",
        () =>
          Effect.gen(function* () {
            const folder = yield* makeFolder();
            yield* gitInit(folder);
            const nfc = "café.txt";
            const nfd = "café.txt";
            yield* write(folder, ".gitignore", `${nfc}\nnfd-${nfc}\n`);
            yield* write(folder, nfc, "ignored");
            yield* write(folder, `nfd-${nfd}`, "ignored");
            yield* write(folder, `ok-${nfd}`, "tracked");
            const reader = yield* makeReader();
            for (const path of [nfc, nfd, `nfd-${nfc}`, `nfd-${nfd}`, nfd.toUpperCase()]) {
              expect(yield* errorCode(reader.read({ folder, args: { path } }))).toBe("denied");
            }
            // An admitted NFD-named file stays readable in both spellings (no false denial).
            expect((yield* reader.read({ folder, args: { path: `ok-${nfd}` } })).text).toBe(
              "tracked",
            );
            expect((yield* reader.read({ folder, args: { path: `ok-${nfc}` } })).text).toBe(
              "tracked",
            );
          }),
      );

      it.effect("asks Git with fsmonitor off, a 10 s timeout and a 16 MiB bound that errors", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          yield* gitInit(folder);
          yield* write(folder, "a.txt", "x");
          const seen: Array<VcsProcess.VcsProcessInput> = [];
          const reader = yield* makeReader({
            wrapGit: (real) => ({
              run: (input) => {
                seen.push(input);
                return real.run(input);
              },
            }),
          });
          yield* reader.read({ folder, args: { path: "a.txt" } });
          yield* reader.read({ folder, args: { path: "a.txt" } });
          // One evaluation, cached: the top-level check, then the listing.
          expect(seen).toHaveLength(2);
          const globals = [
            `--git-dir=${NodePath.join(folder, ".git")}`,
            `--work-tree=${folder}`,
            "-c",
            "core.fsmonitor=false",
          ];
          expect(seen[0]?.args).toEqual([...globals, "rev-parse", "--show-toplevel"]);
          expect(seen[1]).toMatchObject({
            command: "git",
            cwd: folder,
            args: [...globals, "ls-files", "-co", "--exclude-standard", "-z"],
            timeoutMs: LINK_LIMITS.gitTimeoutMs,
            maxOutputBytes: LINK_LIMITS.gitOutputBytes,
            outputMode: "error",
          });
          expect(seen[1]?.allowNonZeroExit).not.toBe(true);
        }),
      );

      it.effect.each([
        [
          "exits with an error",
          () =>
            new VcsProcessExitError({ ...exitBase, exitCode: 128, detail: "dubious ownership" }),
        ],
        ["times out", () => new VcsProcessTimeoutError({ ...exitBase, timeoutMs: 10_000 })],
        [
          "writes more than 16 MiB",
          () =>
            new VcsProcessOutputLimitError({
              ...exitBase,
              stream: "stdout",
              maxBytes: LINK_LIMITS.gitOutputBytes,
              observedBytes: LINK_LIMITS.gitOutputBytes + 1,
            }),
        ],
      ] as const)("denies every file of a repository whose ls-files %s", ([_label, makeError]) =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          yield* gitInit(folder);
          yield* write(folder, "a.txt", "x");
          const reader = yield* makeReader({
            wrapGit: () => ({ run: () => Effect.fail(makeError()) }),
          });
          expect(yield* errorCode(reader.read({ folder, args: { path: "a.txt" } }))).toBe("denied");
          // The folder is that repository's root, so list and search of it are denied whole.
          expect(yield* errorCode(reader.list({ folder, args: {} }))).toBe("denied");
          expect(yield* errorCode(reader.search({ folder, args: { query: "x" } }))).toBe("denied");
        }),
      );

      it.effect("denies the repository when the real Git output runs over its bound", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          yield* gitInit(folder);
          yield* write(folder, "a-file-with-a-long-name.txt", "x");
          const reader = yield* makeReader({
            // The real runner with a tiny bound stands in for 16 MiB of names.
            wrapGit: (real) => ({ run: (input) => real.run({ ...input, maxOutputBytes: 4 }) }),
          });
          expect(
            yield* errorCode(
              reader.read({ folder, args: { path: "a-file-with-a-long-name.txt" } }),
            ),
          ).toBe("denied");
        }),
      );

      it.effect("denies the repository when Git output is not valid UTF-8 text", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          yield* gitInit(folder);
          yield* write(folder, "a.txt", "x");
          const reader = yield* makeReader({
            wrapGit: (real) => ({
              run: (input) =>
                real
                  .run(input)
                  .pipe(Effect.map((output) => ({ ...output, stdoutInvalidUtf8: true }))),
            }),
          });
          expect(yield* errorCode(reader.read({ folder, args: { path: "a.txt" } }))).toBe("denied");
        }),
      );

      it.effect("honours a nested repository's own rules", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          yield* gitInit(folder);
          yield* write(folder, "top.txt", "top");
          yield* write(folder, "sub/ok.txt", "ok");
          yield* write(folder, "sub/hidden.txt", "hidden");
          yield* write(folder, "sub/.gitignore", "hidden.txt\n");
          yield* gitInit(NodePath.join(folder, "sub"));
          const reader = yield* makeReader();
          expect((yield* reader.read({ folder, args: { path: "sub/ok.txt" } })).text).toBe("ok");
          expect(yield* errorCode(reader.read({ folder, args: { path: "sub/hidden.txt" } }))).toBe(
            "denied",
          );
          const listed = yield* reader.list({ folder, args: { path: "sub" } });
          expect(listed.entries.map((entry) => entry.path).toSorted()).toEqual([
            "sub/.gitignore",
            "sub/ok.txt",
          ]);
          const search = yield* reader.search({ folder, args: { query: "hidden" } });
          expect(search.matches.map((match) => match.path)).toEqual(["sub/.gitignore"]);
        }),
      );

      it.effect(
        "denies a nested repository whose rules fail, and keeps the outer one readable",
        () =>
          Effect.gen(function* () {
            const folder = yield* makeFolder();
            yield* gitInit(folder);
            yield* write(folder, "top.txt", "needle");
            yield* write(folder, "sub/ok.txt", "needle");
            yield* gitInit(NodePath.join(folder, "sub"));
            const subRoot = NodePath.join(folder, "sub");
            const reader = yield* makeReader({
              wrapGit: (real) => ({
                run: (input) =>
                  input.cwd === subRoot
                    ? Effect.fail(
                        new VcsProcessExitError({ ...exitBase, exitCode: 1, detail: "x" }),
                      )
                    : real.run(input),
              }),
            });
            expect(yield* errorCode(reader.read({ folder, args: { path: "sub/ok.txt" } }))).toBe(
              "denied",
            );
            expect((yield* reader.read({ folder, args: { path: "top.txt" } })).text).toBe("needle");
            const search = yield* reader.search({ folder, args: { query: "needle" } });
            expect(search.matches.map((match) => match.path)).toEqual(["top.txt"]);
          }),
      );

      it.effect("a folder without Git holding 9 repositories denies files in the 9th", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          for (let index = 1; index <= 9; index += 1) {
            yield* write(folder, `r${index}/f.txt`, `needle ${index}`);
            yield* gitInit(NodePath.join(folder, `r${index}`));
          }
          yield* write(folder, "loose.txt", "needle loose");
          const reader = yield* makeReader();
          for (let index = 1; index <= 8; index += 1) {
            expect((yield* reader.read({ folder, args: { path: `r${index}/f.txt` } })).text).toBe(
              `needle ${index}`,
            );
          }
          expect(yield* errorCode(reader.read({ folder, args: { path: "r9/f.txt" } }))).toBe(
            "denied",
          );
          expect((yield* reader.read({ folder, args: { path: "loose.txt" } })).text).toBe(
            "needle loose",
          );
        }),
      );

      it.effect("a file under a .git not yet evaluated is denied in list and search too", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          for (let index = 1; index <= 9; index += 1) {
            yield* write(folder, `r${index}/f.txt`, "needle");
            yield* gitInit(NodePath.join(folder, `r${index}`));
          }
          const reader = yield* makeReader();
          const search = yield* reader.search({ folder, args: { query: "needle" } });
          expect(search.matches.map((match) => match.path)).toEqual(
            Array.from({ length: 8 }, (_, index) => `r${index + 1}/f.txt`),
          );
          expect(yield* errorCode(reader.list({ folder, args: { path: "r9" } }))).toBe("denied");
          expect(yield* errorCode(reader.read({ folder, args: { path: "r9/f.txt" } }))).toBe(
            "denied",
          );
        }),
      );

      it.effect("applies the rules of the repository that encloses the folder", () =>
        Effect.gen(function* () {
          const repo = yield* makeFolder();
          yield* gitInit(repo);
          yield* write(repo, ".gitignore", "*.log\n");
          yield* write(repo, "app/run.log", "ignored");
          yield* write(repo, "app/main.ts", "main");
          const folder = NodePath.join(repo, "app");
          const reader = yield* makeReader();
          expect((yield* reader.read({ folder, args: { path: "main.ts" } })).text).toBe("main");
          expect(yield* errorCode(reader.read({ folder, args: { path: "run.log" } }))).toBe(
            "denied",
          );
        }),
      );

      it.effect("denies the folder when the enclosing repository cannot be evaluated", () =>
        Effect.gen(function* () {
          const repo = yield* makeFolder();
          yield* gitInit(repo);
          yield* write(repo, "app/main.ts", "main");
          const reader = yield* makeReader({
            wrapGit: () => ({
              run: () =>
                Effect.fail(new VcsProcessTimeoutError({ ...exitBase, timeoutMs: 10_000 })),
            }),
          });
          const folder = NodePath.join(repo, "app");
          expect(yield* errorCode(reader.read({ folder, args: { path: "main.ts" } }))).toBe(
            "denied",
          );
        }),
      );

      it.effect("answers binary with no bytes for NUL and for invalid UTF-8", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          yield* write(folder, "nul.bin", new Uint8Array([0x41, 0x00, 0x42]));
          yield* write(folder, "latin1.txt", new Uint8Array([0x63, 0x61, 0x66, 0xe9]));
          const reader = yield* makeReader();
          const nul = yield* Effect.flip(reader.read({ folder, args: { path: "nul.bin" } }));
          expect(nul.code).toBe("binary");
          expect(JSON.stringify(nul)).not.toContain("A");
          expect(yield* errorCode(reader.read({ folder, args: { path: "latin1.txt" } }))).toBe(
            "binary",
          );
        }),
      );

      it.effect("refuses a file over 8 MiB", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          const target = NodePath.join(folder, "big.txt");
          yield* Effect.promise(async () => {
            await NodeFSP.writeFile(target, "");
            await NodeFSP.truncate(target, LINK_LIMITS.readFileBytes + 1);
          });
          const reader = yield* makeReader();
          expect(yield* errorCode(reader.read({ folder, args: { path: "big.txt" } }))).toBe(
            "too_large",
          );
        }),
      );

      it.effect("errors carry only a code: no host path and no file text", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          yield* gitInit(folder);
          yield* write(folder, ".gitignore", "ignored.txt\n");
          yield* write(folder, "ignored.txt", "PRIVATE-TEXT");
          yield* write(folder, ".env", "PRIVATE-TEXT");
          yield* write(folder, "bin.dat", new Uint8Array([0x50, 0x00]));
          const reader = yield* makeReader();
          const attempts: Array<Effect.Effect<object, LinkFolderReader.LinkFolderError>> = [
            reader.read({ folder, args: { path: "ignored.txt" } }),
            reader.read({ folder, args: { path: ".env" } }),
            reader.read({ folder, args: { path: "../x" } }),
            reader.read({ folder, args: { path: "bin.dat" } }),
            reader.read({ folder, args: { path: "nope/x.txt" } }),
            reader.read({ folder: NodePath.join(folder, "missing-folder"), args: { path: "a" } }),
            reader.list({ folder, args: { path: "nope" } }),
            reader.search({ folder, args: { query: "" } }),
          ];
          for (const attempt of attempts) {
            const error = yield* Effect.flip(attempt);
            const shown = `${JSON.stringify(error)} ${error.message} ${String(error)}`;
            expect(shown).not.toContain(folder);
            expect(shown).not.toContain("PRIVATE-TEXT");
            expect(Object.keys(error).filter((key) => key !== "_tag")).toEqual(["code"]);
          }
        }),
      );
    });

    describe("search (§8.5)", () => {
      it.effect("has no regex option: (a+)+$ is matched literally", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          yield* write(folder, "literal.txt", "pattern (a+)+$ here");
          yield* write(folder, "redos.txt", `${"a".repeat(40)}!`);
          const reader = yield* makeReader();
          // A newer peer's regex flag is dropped, never honoured.
          const args = { query: "(a+)+$", regex: true } as unknown as { query: string };
          const result = yield* reader.search({ folder, args });
          expect(result.matches).toEqual([
            { path: "literal.txt", line: 1, text: "pattern (a+)+$ here" },
          ]);
        }),
      );

      it.effect("is case-insensitive unless caseSensitive, and clips lines to 240 characters", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          yield* write(folder, "a.txt", `Needle ${"x".repeat(300)}\nnone\nneedle`);
          const reader = yield* makeReader();
          const loose = yield* reader.search({ folder, args: { query: "NEEDLE" } });
          expect(loose.matches.map((match) => match.line)).toEqual([1, 3]);
          expect(loose.matches[0]?.text).toHaveLength(LINK_LIMITS.searchLineChars);
          const strict = yield* reader.search({
            folder,
            args: { query: "needle", caseSensitive: true },
          });
          expect(strict.matches.map((match) => match.line)).toEqual([3]);
        }),
      );

      it.effect(
        "same truncated and counts with and without a matching secret or ignored file",
        () =>
          Effect.gen(function* () {
            const runOnce = (withDenied: boolean) =>
              Effect.gen(function* () {
                const folder = yield* makeFolder();
                yield* gitInit(folder);
                yield* write(folder, ".gitignore", "ignored.txt\n");
                // Exactly the match limit across admitted files: not truncated.
                yield* write(
                  folder,
                  "a.txt",
                  Array.from({ length: LINK_LIMITS.searchMatches }, () => "needle").join("\n"),
                );
                if (withDenied) {
                  yield* write(folder, ".env", "needle\nneedle");
                  yield* write(folder, "credentials.txt", "needle");
                  yield* write(folder, "ignored.txt", "needle");
                }
                const reader = yield* makeReader();
                const all = yield* reader.search({ folder, args: { query: "needle" } });
                return {
                  truncated: all.truncated,
                  filesScanned: all.filesScanned,
                  matches: all.matches,
                };
              });
            const without = yield* runOnce(false);
            const withDenied = yield* runOnce(true);
            expect(without.truncated).toBe(false);
            expect(without.matches).toHaveLength(LINK_LIMITS.searchMatches);
            expect(withDenied).toEqual(without);
          }),
      );

      it.effect(
        "same truncated and counts in a folder without Git (secrets, hard links, symlinks)",
        () =>
          Effect.gen(function* () {
            const runOnce = (withDenied: boolean) =>
              Effect.gen(function* () {
                const folder = yield* makeFolder();
                yield* write(folder, "a.txt", "needle");
                if (withDenied) {
                  yield* write(folder, ".env", "needle");
                  yield* write(folder, ".ssh/config", "needle");
                  // Hard links pass the name and ignore rules and are refused only at open.
                  yield* write(folder, "h1.txt", "needle");
                  yield* Effect.promise(() =>
                    NodeFSP.link(NodePath.join(folder, "h1.txt"), NodePath.join(folder, "h2.txt")),
                  );
                  yield* Effect.promise(() =>
                    NodeFSP.symlink("a.txt", NodePath.join(folder, "link.txt")),
                  );
                }
                const reader = yield* makeReader();
                return yield* reader.search({ folder, args: { query: "needle" } });
              });
            expect(yield* runOnce(true)).toEqual(yield* runOnce(false));
          }),
      );

      it.effect("stops at the match limit and says truncated", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          yield* write(
            folder,
            "a.txt",
            Array.from({ length: LINK_LIMITS.searchMatches + 1 }, () => "needle").join("\n"),
          );
          const reader = yield* makeReader();
          const result = yield* reader.search({ folder, args: { query: "needle" } });
          expect(result.truncated).toBe(true);
          expect(result.matches).toHaveLength(LINK_LIMITS.searchMatches);
        }),
      );

      it.effect("scopes to an admitted directory and refuses a denied one", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          yield* write(folder, "src/a.txt", "needle");
          yield* write(folder, "docs/b.txt", "needle");
          const reader = yield* makeReader();
          const scoped = yield* reader.search({ folder, args: { query: "needle", path: "src" } });
          expect(scoped.matches.map((match) => match.path)).toEqual(["src/a.txt"]);
          expect(
            yield* errorCode(reader.search({ folder, args: { query: "needle", path: ".ssh" } })),
          ).toBe("denied");
        }),
      );

      it.effect("refuses an empty or over-long query as invalid", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          const reader = yield* makeReader();
          expect(yield* errorCode(reader.search({ folder, args: { query: "" } }))).toBe("invalid");
          expect(
            yield* errorCode(
              reader.search({
                folder,
                args: { query: "q".repeat(LINK_LIMITS.searchQueryChars + 1) },
              }),
            ),
          ).toBe("invalid");
        }),
      );
    });

    describe("results (§8.6)", () => {
      it.effect("lists to depth 2 with sizes and omits denied entries unlabelled", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          yield* write(folder, "a.txt", "abc");
          yield* write(folder, "src/b.ts", "x");
          yield* write(folder, "src/deep/c.ts", "x");
          yield* write(folder, ".env", "x");
          yield* write(folder, ".ssh/id", "x");
          const reader = yield* makeReader();
          const one = yield* reader.list({ folder, args: {} });
          expect(one).toEqual({
            entries: [
              { path: "a.txt", kind: "file", size: 3 },
              { path: "src", kind: "directory", size: expect.any(Number) },
            ],
            truncated: false,
          });
          const two = yield* reader.list({ folder, args: { depth: 2 } });
          expect(two.entries.map((entry) => entry.path)).toEqual([
            "a.txt",
            "src",
            "src/b.ts",
            "src/deep",
          ]);
          expect(yield* errorCode(reader.list({ folder, args: { depth: 3 } }))).toBe("invalid");
        }),
      );

      it.effect("caps a read at 128 KiB and says truncated", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          const line = `${"y".repeat(1023)}\n`;
          yield* write(folder, "big.txt", line.repeat(200));
          const reader = yield* makeReader();
          const result = yield* reader.read({ folder, args: { path: "big.txt" } });
          expect(result.totalLines).toBe(200);
          expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(LINK_LIMITS.readBytes);
          expect(result.text).toBe(line.repeat(128));
          expect(result.truncated).toBe(true);
          expect(
            yield* errorCode(reader.read({ folder, args: { path: "big.txt", lineCount: 2001 } })),
          ).toBe("invalid");
        }),
      );
    });

    describe("security review 1 rulings", () => {
      const commit = (cwd: string) =>
        git(cwd, [
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@t",
          "commit",
          "-q",
          "--allow-empty",
          "-m",
          "x",
        ]);

      /** The file-res frame a result would travel in, with the longest id, through the L2 validator. */
      const wireVerdict = (result: unknown) =>
        decodeLinkFrame(JSON.stringify({ t: "file-res", id: "x".repeat(64), ok: true, result }));

      /** A real `git worktree add` checkout: returns the main repository and the worktree folder. */
      const makeWorktree = (name = "wt") =>
        Effect.gen(function* () {
          const main = yield* makeFolder("t3-link-main-");
          yield* gitInit(main);
          yield* commit(main);
          const parent = yield* makeFolder();
          const worktree = NodePath.join(parent, name);
          yield* git(main, ["worktree", "add", "-q", "-b", name, worktree]);
          return { main, worktree, gitDir: NodePath.join(main, ".git", "worktrees", name) };
        });

      it.effect(
        "reads a linked worktree folder and honours the main repository's ignore rules",
        () =>
          Effect.gen(function* () {
            const { main, worktree } = yield* makeWorktree();
            yield* write(worktree, ".gitignore", "ignored.txt\n");
            yield* write(worktree, "ignored.txt", "IGNORED");
            yield* write(main, ".git/info/exclude", "excluded.txt\n");
            yield* write(worktree, "excluded.txt", "EXCLUDED");
            yield* write(worktree, "a.txt", "x");
            const reader = yield* makeReader();
            expect((yield* reader.read({ folder: worktree, args: { path: "a.txt" } })).text).toBe(
              "x",
            );
            for (const path of ["ignored.txt", "excluded.txt", ".git"]) {
              expect(yield* errorCode(reader.read({ folder: worktree, args: { path } }))).toBe(
                "denied",
              );
            }
            const listed = yield* reader.list({ folder: worktree, args: {} });
            expect(listed.entries.map((entry) => entry.path)).toEqual([".gitignore", "a.txt"]);
          }),
      );

      it.effect(
        "denies a hand-written .git file pointing at an unrelated repository's worktree",
        () =>
          Effect.gen(function* () {
            const other = yield* makeWorktree("other");
            const folder = yield* makeFolder();
            yield* write(folder, ".git", `gitdir: ${other.gitDir}\n`);
            yield* write(folder, "a.txt", "x");
            const reader = yield* makeReader();
            expect(yield* errorCode(reader.read({ folder, args: { path: "a.txt" } }))).toBe(
              "denied",
            );
          }),
      );

      it.effect("denies a worktree whose gitdir back-pointer names a different path", () =>
        Effect.gen(function* () {
          const { worktree, gitDir } = yield* makeWorktree();
          const elsewhere = yield* makeFolder("t3-link-elsewhere-");
          yield* write(gitDir, "gitdir", `${NodePath.join(elsewhere, ".git")}\n`);
          yield* write(worktree, "a.txt", "x");
          const reader = yield* makeReader();
          expect(yield* errorCode(reader.read({ folder: worktree, args: { path: "a.txt" } }))).toBe(
            "denied",
          );
        }),
      );

      it.effect("denies a worktree whose worktrees/<name> directory is a symlink", () =>
        Effect.gen(function* () {
          const { main, worktree, gitDir } = yield* makeWorktree();
          const moved = NodePath.join(main, ".git", "wt-store");
          yield* Effect.promise(async () => {
            await NodeFSP.rename(gitDir, moved);
            await NodeFSP.symlink(moved, gitDir);
          });
          yield* write(worktree, "a.txt", "x");
          const reader = yield* makeReader();
          expect(yield* errorCode(reader.read({ folder: worktree, args: { path: "a.txt" } }))).toBe(
            "denied",
          );
        }),
      );

      it.effect(
        "uses a .git file whose Git directory is inside the folder, and never serves that directory",
        () =>
          Effect.gen(function* () {
            const folder = yield* makeFolder();
            yield* git(folder, [
              "init",
              "-q",
              `--separate-git-dir=${NodePath.join(folder, "store")}`,
              "sub",
            ]);
            yield* write(folder, "sub/a.txt", "inside");
            const reader = yield* makeReader();
            expect((yield* reader.read({ folder, args: { path: "sub/a.txt" } })).text).toBe(
              "inside",
            );
            expect(yield* errorCode(reader.read({ folder, args: { path: "store/config" } }))).toBe(
              "denied",
            );
            expect(yield* errorCode(reader.read({ folder, args: { path: "store/HEAD" } }))).toBe(
              "denied",
            );
          }),
      );

      it.effect("denies a folder that is a bare repository (its config can hold credentials)", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          yield* git(folder, ["init", "-q", "--bare"]);
          const reader = yield* makeReader();
          expect(yield* errorCode(reader.read({ folder, args: { path: "config" } }))).toBe(
            "denied",
          );
          expect(yield* errorCode(reader.list({ folder, args: {} }))).toBe("denied");
        }),
      );

      it.effect(
        "denies a nested repository its outer repository ignores (rules on every ancestor)",
        () =>
          Effect.gen(function* () {
            const folder = yield* makeFolder();
            yield* gitInit(folder);
            yield* write(folder, ".gitignore", "vendor/\n");
            yield* write(folder, "vendor/a.txt", "vendored");
            yield* gitInit(NodePath.join(folder, "vendor"));
            yield* write(folder, "kept/b.txt", "kept");
            yield* gitInit(NodePath.join(folder, "kept"));
            const reader = yield* makeReader();
            expect(yield* errorCode(reader.read({ folder, args: { path: "vendor/a.txt" } }))).toBe(
              "denied",
            );
            expect((yield* reader.read({ folder, args: { path: "kept/b.txt" } })).text).toBe(
              "kept",
            );
            const listed = yield* reader.list({ folder, args: {} });
            expect(listed.entries.map((entry) => entry.path)).toEqual([".gitignore", "kept"]);
          }),
      );

      it.effect(
        "stamps the listing cache when Git starts, so a slow run does not stretch the window",
        () =>
          Effect.gen(function* () {
            const folder = yield* makeFolder();
            yield* gitInit(folder);
            yield* write(folder, "a.txt", "x");
            let listings = 0;
            const reader = yield* makeReader({
              wrapGit: (real) => ({
                run: (input) =>
                  Effect.gen(function* () {
                    if (!input.args.includes("ls-files")) return yield* real.run(input);
                    listings += 1;
                    yield* TestClock.adjust("9 seconds");
                    return yield* real.run(input);
                  }),
              }),
            });
            yield* reader.read({ folder, args: { path: "a.txt" } });
            yield* TestClock.adjust("22 seconds");
            yield* reader.read({ folder, args: { path: "a.txt" } });
            expect(listings).toBe(2);
          }),
      );

      it.effect(
        "reads a file made here since the last listing, and takes as long for one that is not",
        () =>
          Effect.gen(function* () {
            const root = yield* makeFolder();
            yield* gitInit(root);
            yield* write(root, ".gitignore", "ignored.txt\n");
            yield* write(root, "old.txt", "old");
            let listings = 0;
            const reader = yield* makeReader({
              wrapGit: (real) => ({
                ...real,
                run: (input) =>
                  Effect.suspend(() => {
                    if (input.args.includes("ls-files")) listings += 1;
                    return real.run(input);
                  }),
              }),
            });
            const read = (path: string) => reader.read({ folder: root, args: { path } });
            yield* read("old.txt");
            expect(listings).toBe(1);

            yield* write(root, "docs/new.txt", "new");
            yield* TestClock.adjust("10 seconds");
            expect((yield* read("docs/new.txt")).text).toBe("new");
            expect(listings).toBe(2);

            // What stays refused is looked up again just as often, whether it exists or not.
            yield* write(root, "ignored.txt", "ignored");
            for (const path of ["ignored.txt", "absent.txt", "absent/absent.txt"]) {
              yield* TestClock.adjust("10 seconds");
              const before = listings;
              expect(yield* errorCode(read(path))).toBe("denied");
              expect(yield* errorCode(read(path))).toBe("denied");
              expect(listings - before).toBe(1);
            }
          }),
      );

      it.effect("a hit far into a long line shows the words around it", () =>
        Effect.gen(function* () {
          const root = yield* makeFolder();
          yield* write(root, "bundle.js", `${"a".repeat(5_000)} needle ${"b".repeat(5_000)}\n`);
          yield* write(root, "faces.txt", `${"😀".repeat(500)}needle`);
          yield* write(root, "short.txt", `${"c".repeat(LINK_LIMITS.searchLineChars - 6)}needle`);
          const reader = yield* makeReader();
          const { matches } = yield* reader.search({ folder: root, args: { query: "NEEDLE" } });
          expect(matches.map((match) => [match.path, match.line])).toEqual([
            ["bundle.js", 1],
            ["faces.txt", 1],
            ["short.txt", 1],
          ]);
          for (const { text } of matches) {
            expect(text).toContain("needle");
            expect(text.length).toBeLessThanOrEqual(LINK_LIMITS.searchLineChars);
            expect(text.isWellFormed()).toBe(true);
          }
          expect(matches[0]!.text).toMatch(/^…a+ needle b+$/u);
          expect(matches[2]!.text).toMatch(/^c+needle$/u);
        }),
      );

      it.effect("drops a folder's caches after 5 minutes without a request", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          yield* gitInit(folder);
          yield* write(folder, "a.txt", "x");
          const reader = yield* makeReader();
          yield* reader.read({ folder, args: { path: "a.txt" } });
          expect(reader.cachedFolderCount()).toBe(1);
          yield* TestClock.adjust(`${LINK_LIMITS.folderCacheIdleMs - 60_000} millis`);
          expect(reader.cachedFolderCount()).toBe(1);
          yield* TestClock.adjust("2 minutes");
          expect(reader.cachedFolderCount()).toBe(0);
        }),
      );

      it.effect.each([
        ["quotes", '"'],
        ["control characters", "\u0001"],
        ["backslashes", "\\"],
      ] as const)("caps a read of %s so its frame fits 200 KiB", ([_label, char]) =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          yield* write(folder, "a.txt", char.repeat(LINK_LIMITS.readBytes));
          const reader = yield* makeReader();
          const result = yield* reader.read({ folder, args: { path: "a.txt" } });
          expect(wireVerdict(result).kind).toBe("frame");
          expect(result.truncated).toBe(true);
        }),
      );

      it.effect("caps a list by encoded size so its frame fits 200 KiB", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          for (let index = 0; index < 1000; index += 1) {
            yield* write(
              folder,
              `${String(index).padStart(4, "0")}-${"\u0001n".repeat(1)}${"n".repeat(200)}.txt`,
              "",
            );
          }
          const reader = yield* makeReader();
          const listed = yield* reader.list({ folder, args: {} });
          expect(listed.entries.length).toBe(0);
          // Control characters are refused names; use plain long names to fill the frame.
          for (let index = 0; index < 1000; index += 1) {
            yield* write(
              folder,
              `${String(index).padStart(4, "0")}-${"\u00e9".repeat(120)}.txt`,
              "",
            );
          }
          const full = yield* reader.list({ folder, args: {} });
          expect(wireVerdict(full).kind).toBe("frame");
          expect(full.truncated).toBe(true);
          expect(full.entries.length).toBeLessThan(1000);
        }),
      );

      it.effect("caps search matches by encoded size so its frame fits 200 KiB", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          const line = `needle${"\u0001".repeat(LINK_LIMITS.searchLineChars)}`;
          yield* write(
            folder,
            "a.txt",
            Array.from({ length: LINK_LIMITS.searchMatches }, () => line).join("\n"),
          );
          const reader = yield* makeReader();
          const result = yield* reader.search({ folder, args: { query: "needle" } });
          expect(wireVerdict(result).kind).toBe("frame");
          expect(result.truncated).toBe(true);
          expect(result.matches.length).toBeLessThan(LINK_LIMITS.searchMatches);
        }),
      );

      it.effect("never lists the contents of a depth-2 directory swapped after its check", () =>
        Effect.gen(function* () {
          const folder = yield* makeFolder();
          yield* write(folder, "top/sub/old.txt", "x");
          const reader = yield* makeReader({
            afterResolve: (absolutePath) =>
              Effect.promise(async () => {
                if (!absolutePath.endsWith(`${NodePath.sep}sub`)) return;
                // Moved aside so the new directory cannot reuse its inode (ext4).
                await NodeFSP.rename(absolutePath, `${absolutePath}-old`);
                await NodeFSP.mkdir(absolutePath);
                await NodeFSP.writeFile(NodePath.join(absolutePath, "new.txt"), "x");
              }),
          });
          const listed = yield* reader.list({ folder, args: { path: "top", depth: 2 } });
          expect(listed.entries.map((entry) => entry.path)).toEqual(["top/sub"]);
        }),
      );
    });
  });
});
