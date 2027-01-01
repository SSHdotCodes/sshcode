import * as ServerSettings from "../serverSettings.ts";
import { assert, expect, it, vi } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  OrchestrationV2WorktreeThreadIds,
  VcsRemoveWorktreeInput,
  VcsRepositoryDetectionError,
} from "@t3tools/contracts";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";

import * as ServerConfig from "../config.ts";
import * as WarmWorktreePool from "../project/WarmWorktreePool.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitManager from "./GitManager.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";

const decodeWorktreePreview = Schema.decodeUnknownEffect(OrchestrationV2WorktreeThreadIds);
const decodeRemoval = Schema.decodeUnknownEffect(VcsRemoveWorktreeInput);

function layer(input: {
  readonly detect: VcsDriverRegistry.VcsDriverRegistry["Service"]["detect"];
}) {
  return GitWorkflowService.layer.pipe(
    Layer.provide(
      Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
        detect: input.detect,
      }),
    ),
    Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
    Layer.provide(Layer.mock(GitManager.GitManager)({})),
  );
}

const base = Layer.merge(NodeServices.layer, ServerSettings.layerTest());
it.layer(base)("GitWorkflowService", (it) => {
  it.effect("reports a non-Git VCS repository as not a Git repository", () =>
    Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const isRepository = yield* workflow.isRepository("/jj-repo");

      assert.equal(isRepository, false);
    }).pipe(
      Effect.provide(
        layer({
          detect: () =>
            Effect.succeed({
              kind: "jj",
              repository: {
                kind: "jj",
                rootPath: "/jj-repo",
                metadataPath: "/jj-repo/.jj",
                freshness: {
                  source: "live-local",
                  observedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
                  expiresAt: Option.none(),
                },
              },
              driver: {} as VcsDriverRegistry.VcsDriverHandle["driver"],
            }),
        }),
      ),
    ),
  );

  it.effect("returns an empty local status when no VCS repository is detected", () =>
    Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const status = yield* workflow.localStatus({ cwd: "/not-a-repo" });

      assert.deepStrictEqual(status, {
        isRepo: false,
        hasPrimaryRemote: false,
        isDefaultRef: false,
        refName: null,
        hasWorkingTreeChanges: false,
        workingTree: {
          files: [],
          insertions: 0,
          deletions: 0,
        },
      });
    }).pipe(
      Effect.provide(
        layer({
          detect: () => Effect.succeed(null),
        }),
      ),
    ),
  );

  it.effect("returns an empty full status when no VCS repository is detected", () =>
    Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const status = yield* workflow.status({ cwd: "/not-a-repo" });

      assert.deepStrictEqual(status, {
        isRepo: false,
        hasPrimaryRemote: false,
        isDefaultRef: false,
        refName: null,
        hasWorkingTreeChanges: false,
        workingTree: {
          files: [],
          insertions: 0,
          deletions: 0,
        },
        hasUpstream: false,
        aheadCount: 0,
        behindCount: 0,
        aheadOfDefaultCount: 0,
        pr: null,
      });
    }).pipe(
      Effect.provide(
        layer({
          detect: () => Effect.succeed(null),
        }),
      ),
    ),
  );

  it.effect("does not call GitManager status methods when no VCS repository is detected", () => {
    const localStatus = vi.fn();
    const remoteStatus = vi.fn();
    const status = vi.fn();

    const layerTest = GitWorkflowService.layer.pipe(
      Layer.provide(
        Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
          detect: () => Effect.succeed(null),
        }),
      ),
      Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
      Layer.provide(
        Layer.mock(GitManager.GitManager)({
          localStatus,
          remoteStatus,
          status,
        }),
      ),
    );

    return Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      yield* workflow.localStatus({ cwd: "/not-a-repo" });
      yield* workflow.remoteStatus({ cwd: "/not-a-repo" });
      yield* workflow.status({ cwd: "/not-a-repo" });

      assert.equal(localStatus.mock.calls.length, 0);
      assert.equal(remoteStatus.mock.calls.length, 0);
      assert.equal(status.mock.calls.length, 0);
    }).pipe(Effect.provide(layerTest));
  });

  it.effect("returns an empty ref list when no VCS repository is detected", () =>
    Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const refs = yield* workflow.listRefs({ cwd: "/not-a-repo" });

      assert.deepStrictEqual(refs, {
        refs: [],
        isRepo: false,
        hasPrimaryRemote: false,
        nextCursor: null,
        totalCount: 0,
      });
    }).pipe(
      Effect.provide(
        layer({
          detect: () => Effect.succeed(null),
        }),
      ),
    ),
  );

  it.effect("structures workflow detection failures without exposing upstream details", () => {
    const cause = new VcsRepositoryDetectionError({
      operation: "VcsDriverRegistry.detect",
      cwd: "/repo",
      detail: "upstream detail must stay in the cause chain",
    });

    return Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const error = yield* workflow.status({ cwd: "/repo" }).pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "GitManagerError",
        operation: "GitWorkflowService.status",
        cwd: "/repo",
        detail:
          "Git could not look at this folder. Check that it is there and that Git is installed.",
      });
      expect(error.message).not.toContain(cause.detail);
    }).pipe(
      Effect.provide(
        layer({
          detect: () => Effect.fail(cause),
        }),
      ),
    );
  });

  it.effect("structures command detection failures without exposing upstream details", () => {
    const cause = new VcsRepositoryDetectionError({
      operation: "VcsDriverRegistry.detect",
      cwd: "/repo",
      detail: "upstream command detail must stay in the cause chain",
    });

    return Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const error = yield* workflow.listRefs({ cwd: "/repo" }).pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "GitCommandError",
        operation: "GitWorkflowService.listRefs",
        command: "vcs-route",
        cwd: "/repo",
        detail:
          "Git could not look at this folder. Check that it is there and that Git is installed.",
      });
      expect(error.message).not.toContain(cause.detail);
    }).pipe(
      Effect.provide(
        layer({
          detect: () => Effect.fail(cause),
        }),
      ),
    );
  });

  it.effect("keeps a clean worktree when another chat took it during confirmation", () =>
    Effect.gen(function* () {
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const result = yield* workflow
        .removeWorktree({ cwd: "/project", path: "/checkout", force: false })
        .pipe(Effect.flip);
      assert.include(result.detail, "still uses this worktree");
    }).pipe(
      Effect.provide(
        GitWorkflowService.layer.pipe(
          Layer.provide(
            Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
              resolve: () => Effect.succeed({ kind: "git" } as VcsDriverRegistry.VcsDriverHandle),
            }),
          ),
          Layer.provide(
            Layer.mock(WarmWorktreePool.WarmWorktreePool)({
              recycle: () => Effect.succeed("in-use" as const),
            }),
          ),
          Layer.provide(
            Layer.mock(GitVcsDriver.GitVcsDriver)({ removeWorktree: () => Effect.void }),
          ),
          Layer.provide(Layer.mock(GitManager.GitManager)({})),
        ),
      ),
    ),
  );

  const realWorkflow = GitWorkflowService.layer.pipe(
    Layer.provide(ServerSettings.layerTest({ storageCleanup: { keptPaths: ".env" } })),
    Layer.provide(VcsDriverRegistry.layer),
    Layer.provide(Layer.mock(GitManager.GitManager)({})),
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-ref-named-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );

  const checkout = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const cwd = yield* fs.makeTempDirectoryScoped();
    const workflow = yield* GitWorkflowService.GitWorkflowService;
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const target = `${cwd}/checkout`;
    const git = (folder: string, ...args: string[]) =>
      driver.execute({
        operation: "test.checkout",
        cwd: folder,
        args: ["-c", "user.email=t@t", "-c", "user.name=t", ...args],
      });
    yield* git(cwd, "init", "-b", "main");
    yield* fs.writeFileString(`${cwd}/.gitignore`, "ignored/\nnode_modules/\n");
    yield* git(cwd, "add", ".gitignore");
    yield* git(cwd, "commit", "-m", "init");
    yield* git(cwd, "worktree", "add", "--detach", target);
    return { fs, cwd, workflow, target, git };
  });

  it.effect.each([false, true])(
    "keeps a repository inside an ignored folder when an older window deletes the worktree (force %s)",
    (force) =>
      Effect.gen(function* () {
        const { fs, cwd, workflow, target, git } = yield* checkout;
        const repo = `${target}/ignored/my-repo`;
        yield* git(cwd, "clone", "--no-local", cwd, repo);
        yield* git(repo, "commit", "--allow-empty", "-m", "only here");
        const before = (yield* git(repo, "rev-parse", "HEAD")).stdout;
        expect((yield* git(target, "status", "--porcelain")).stdout).toBe("");
        const removed = yield* Effect.result(workflow.removeWorktree({ cwd, path: target, force }));
        expect(yield* fs.exists(repo)).toBe(true);
        expect(removed).toMatchObject({
          failure: { detail: expect.stringContaining("ignored/my-repo") },
        });
        expect((yield* git(repo, "rev-parse", "HEAD")).stdout).toBe(before);
      }).pipe(Effect.scoped, Effect.provide(realWorkflow)),
  );

  it.effect("only deletes the repositories and linked worktrees in the question", () =>
    Effect.gen(function* () {
      const { fs, cwd, workflow, target, git } = yield* checkout;
      const inner = `${target}/ignored/nested-wt`;
      yield* git(cwd, "worktree", "add", "--detach", inner);
      yield* git(inner, "commit", "--allow-empty", "-m", "no branch");
      const preview = Effect.gen(function* () {
        const losses = yield* workflow.worktreeLosses({ cwd: target });
        const reply = yield* decodeWorktreePreview({
          threadIds: [],
          ...losses,
        });
        return reply.nestedRepositories;
      });
      const first = yield* preview;
      expect(first).toEqual({ paths: ["ignored/nested-wt"], more: false });
      yield* git(target, "init", "ignored/later");
      const request = { cwd, path: target, force: false };
      const kept = yield* workflow
        .removeWorktree({ ...request, confirmedRepositories: first ?? undefined })
        .pipe(Effect.flip);
      expect(kept.detail).toContain("ignored/later");
      expect(yield* fs.exists(inner)).toBe(true);
      const both = yield* preview;
      expect(both?.paths.toSorted()).toEqual(["ignored/later", "ignored/nested-wt"]);
      const confirmed = yield* decodeRemoval({
        ...request,
        confirmedRepositories: both,
      });
      yield* workflow.removeWorktree(confirmed);
      expect(yield* fs.exists(target)).toBe(false);
      yield* workflow.removeWorktree(confirmed);
    }).pipe(Effect.scoped, Effect.provide(realWorkflow)),
  );

  it.effect("keeps a linked checkout with an edit, even when a lock prevents a second check", () =>
    Effect.gen(function* () {
      const { fs, cwd, workflow, target, git } = yield* checkout;
      const inner = `${target}/ignored/nested-wt`;
      yield* git(cwd, "worktree", "add", "--detach", inner);
      yield* fs.writeFileString(`${inner}/notes`, "only here");
      const { nestedRepositories } = yield* workflow.worktreeLosses({ cwd: target });
      expect(nestedRepositories?.paths).toEqual(["ignored/nested-wt"]);
      const request = { cwd, path: target, force: false };
      const refused = yield* workflow.removeWorktree(request).pipe(Effect.flip);
      expect(refused.detail).toContain("ignored/nested-wt");
      const dir = (yield* git(inner, "rev-parse", "--absolute-git-dir")).stdout.trim();
      yield* fs.writeFileString(`${dir}/index.lock`, "");
      expect((yield* workflow.worktreeLosses({ cwd: target })).nestedRepositories).toBeNull();
      const unknown = yield* workflow
        .removeWorktree({ ...request, confirmedRepositories: nestedRepositories ?? undefined })
        .pipe(Effect.flip);
      expect(unknown.detail).toContain("could not check");
      expect(yield* fs.readFileString(`${inner}/notes`)).toBe("only here");
    }).pipe(Effect.scoped, Effect.provide(realWorkflow)),
  );

  it.effect("allows fetched copies, installed packages and a clean linked checkout", () =>
    Effect.gen(function* () {
      const { fs, cwd, workflow, target, git } = yield* checkout;
      yield* git(cwd, "clone", "--no-local", cwd, `${target}/ignored/copy`);
      yield* git(target, "init", "node_modules/package");
      yield* git(cwd, "worktree", "add", "--detach", `${target}/ignored/clean`);
      expect((yield* workflow.worktreeLosses({ cwd: target })).nestedRepositories).toBeUndefined();
      yield* workflow.removeWorktree({ cwd, path: target, force: false });
      expect(yield* fs.exists(target)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(realWorkflow)),
  );

  it.effect("limits the list of separate repositories and still accepts confirmation", () =>
    Effect.gen(function* () {
      const { fs, cwd, workflow, target, git } = yield* checkout;
      for (let index = 0; index < 6; index++)
        yield* git(target, "init", "--bare", `ignored/repo-${index}`);
      const { nestedRepositories } = yield* workflow.worktreeLosses({ cwd: target });
      expect(nestedRepositories).toEqual({
        paths: ["ignored/repo-0", "ignored/repo-1", "ignored/repo-2", "ignored/repo-3"],
        more: true,
      });
      yield* workflow.removeWorktree({
        cwd,
        path: target,
        confirmedRepositories: nestedRepositories ?? undefined,
      });
      expect(yield* fs.exists(target)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(realWorkflow)),
  );

  it.effect("names ignored entries and refuses even a forced removal with a kept file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const target = `${cwd}/checkout`;
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
        ["worktree", "add", "--detach", target],
      ])
        yield* driver.execute({ operation: "test.setupRepo", cwd, args });
      yield* fs.writeFileString(`${cwd}/.git/info/exclude`, ".env\ndist/\nnode_modules/\n");
      yield* fs.writeFileString(`${target}/.env`, "private");
      yield* fs.makeDirectory(`${target}/dist`);
      yield* fs.writeFileString(`${target}/dist/build`, "output");
      // Installed packages of a big repository must not crowd out the file worth reading about.
      for (let index = 0; index < 12; index += 1) {
        yield* fs.makeDirectory(`${target}/a${index}/node_modules`, { recursive: true });
        yield* fs.writeFileString(`${target}/a${index}/node_modules/one.js`, "");
        yield* fs.makeDirectory(`${target}/a${index}/dist`);
        yield* fs.writeFileString(`${target}/a${index}/dist/build`, "");
        yield* fs.writeFileString(`${target}/a${index}/index.js`, "");
      }
      yield* fs.makeDirectory(`${target}/web`);
      yield* fs.writeFileString(`${target}/web/.env`, "private");
      yield* fs.writeFileString(`${target}/web/index.js`, "");
      const losses = yield* workflow.worktreeLosses({ cwd: target });
      expect(losses.ignoredEntries?.slice(0, 3)).toEqual([".env", "web/.env", "a0/dist/"]);
      expect(losses.ignoredEntries).toHaveLength(8);
      expect(losses.moreIgnored).toBe(true);
      expect(losses.keptPath).toBe(".env");
      const refusal = yield* workflow
        .removeWorktree({ cwd, path: target, force: true })
        .pipe(Effect.flip);
      expect(refusal.detail).toContain("kept file");
      expect(yield* fs.readFileString(`${target}/.env`)).toBe("private");
      // Given up while it was being made: nothing of a person's is in it yet.
      yield* workflow.removeWorktree({ cwd, path: target, force: true }, { abandon: true });
      expect(yield* fs.exists(target)).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(realWorkflow)),
  );

  it.effect("still reports kept and ignored files on an unborn worktree branch", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      const target = `${cwd}/orphan`;
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
        ["worktree", "add", "--orphan", "-b", "empty", target],
      ])
        yield* driver.execute({ operation: "test.setupRepo", cwd, args });
      yield* fs.writeFileString(`${cwd}/.git/info/exclude`, ".env\ndist/\n");
      yield* fs.writeFileString(`${target}/.env`, "private");
      yield* fs.makeDirectory(`${target}/dist`);
      yield* fs.writeFileString(`${target}/dist/build`, "output");
      const losses = yield* workflow.worktreeLosses({ cwd: target });
      expect(losses.looseCommits).toBe(0);
      expect(losses.keptPath).toBe(".env");
      expect(losses.ignoredEntries).toEqual([".env", "dist/"]);
    }).pipe(Effect.scoped, Effect.provide(realWorkflow)),
  );

  it.effect("finds a name among the refs of every namespace", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ref-named-" });
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
        ["update-ref", "refs/remotes/upstream/feature/topic", "HEAD"],
        ["symbolic-ref", "refs/remotes/origin/alias", "refs/heads/main"],
        ["update-ref", "refs/mirror/origin/mirrored", "HEAD"],
      ]) {
        yield* driver.execute({ operation: "test.setupRepo", cwd, args });
      }
      const found = yield* Effect.forEach(
        ["main", "feature/topic", "alias", "mirrored", "t3/renamed", "feature/*"],
        (refName) => workflow.hasRefNamed({ cwd, refName }),
      );
      assert.deepEqual(found, [true, true, true, true, false, false]);
    }).pipe(Effect.scoped, Effect.provide(realWorkflow)),
  );
});
