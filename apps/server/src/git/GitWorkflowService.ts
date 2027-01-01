import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import {
  GitManagerError,
  GitCommandError,
  type VcsSwitchRefInput,
  type VcsSwitchRefResult,
  type VcsCreateRefInput,
  type VcsCreateRefResult,
  type VcsCreateWorktreeInput,
  type VcsCreateWorktreeResult,
  type VcsListRefsInput,
  type VcsListRefsResult,
  type GitManagerServiceError,
  type GitPreparePullRequestThreadInput,
  type GitPreparePullRequestThreadResult,
  type GitPullRequestRefInput,
  type VcsPullResult,
  type VcsRemoveWorktreeInput,
  type GitResolvePullRequestResult,
  type GitRunStackedActionInput,
  type GitRunStackedActionResult,
  type VcsStatusInput,
  type VcsStatusLocalResult,
  type VcsStatusResult,
  type WorktreeRepositories,
} from "@t3tools/contracts";

import { quoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import * as Settings from "../serverSettings.ts";
import * as WorktreeChecks from "./worktreeChecks.ts";
import * as GitActionRuns from "./GitActionRuns.ts";
import * as GitManager from "./GitManager.ts";
import * as WarmWorktreePool from "../project/WarmWorktreePool.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";

export class GitWorkflowService extends Context.Service<
  GitWorkflowService,
  {
    readonly isRepository: (cwd: string) => Effect.Effect<boolean, GitManagerServiceError>;
    readonly hasCommit: (input: {
      readonly cwd: string;
      readonly refName: string;
    }) => Effect.Effect<boolean, GitCommandError>;
    /**
     * Whether a ref in any namespace ends in this name: a local branch, a
     * remote-tracking branch of any remote, a tag. Git falls back to these
     * when a branch name is not a revision by itself.
     */
    readonly hasRefNamed: (input: {
      readonly cwd: string;
      readonly refName: string;
    }) => Effect.Effect<boolean, GitCommandError>;
    readonly status: (
      input: VcsStatusInput,
    ) => Effect.Effect<VcsStatusResult, GitManagerServiceError>;
    readonly localStatus: (
      input: VcsStatusInput,
    ) => Effect.Effect<VcsStatusLocalResult, GitManagerServiceError>;
    readonly remoteStatus: (
      input: VcsStatusInput,
      options?: GitManager.GitRemoteStatusOptions,
    ) => Effect.Effect<GitManager.GitRemoteStatus | null, GitManagerServiceError>;
    readonly invalidateLocalStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly invalidateRemoteStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly invalidateStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly pullCurrentBranch: (
      cwd: string,
      expectedBranch?: string,
      options?: { readonly joinDiverged?: boolean | undefined },
    ) => Effect.Effect<VcsPullResult, GitCommandError>;
    readonly runStackedAction: (
      input: GitRunStackedActionInput,
      options?: GitManager.GitRunStackedActionOptions,
    ) => Effect.Effect<GitRunStackedActionResult, GitManagerServiceError>;
    /** Runs a window's git action so that it outlives the window (`GitActionRuns`). */
    readonly followStackedAction: GitActionRuns.GitActionRuns["follow"];
    readonly resolvePullRequest: (
      input: GitPullRequestRefInput,
    ) => Effect.Effect<GitResolvePullRequestResult, GitManagerServiceError>;
    readonly preparePullRequestThread: (
      input: GitPreparePullRequestThreadInput,
    ) => Effect.Effect<GitPreparePullRequestThreadResult, GitManagerServiceError>;
    readonly listRefs: (
      input: VcsListRefsInput,
    ) => Effect.Effect<VcsListRefsResult, GitCommandError>;
    readonly applyParentEdits: GitVcsDriver.GitVcsDriver["Service"]["applyParentEdits"];
    readonly createWorktree: (
      input: VcsCreateWorktreeInput,
      options?: GitVcsDriver.CreateWorktreeOptions,
    ) => Effect.Effect<VcsCreateWorktreeResult, GitCommandError>;
    readonly listLocalBranchNames: (cwd: string) => Effect.Effect<string[], GitCommandError>;
    readonly fetchRemote: (input: {
      readonly cwd: string;
      readonly remoteName: string;
      readonly refName?: string;
    }) => Effect.Effect<void, GitCommandError>;
    readonly remoteExists: (input: {
      readonly cwd: string;
      readonly remoteName: string;
    }) => Effect.Effect<boolean, GitCommandError>;
    readonly remoteBranchExists: (input: {
      readonly cwd: string;
      readonly remoteName: string;
      readonly refName: string;
    }) => Effect.Effect<boolean, GitCommandError>;
    readonly resolveRemoteTrackingCommit: (input: {
      readonly cwd: string;
      readonly refName: string;
      readonly fallbackRemoteName: string;
    }) => Effect.Effect<
      { readonly commitSha: string; readonly remoteRefName: string },
      GitCommandError
    >;
    readonly resolveCommit: GitVcsDriver.GitVcsDriver["Service"]["resolveCommit"];
    readonly removeWorktree: (
      input: VcsRemoveWorktreeInput,
      options?: { readonly abandon?: boolean },
    ) => Effect.Effect<void, GitCommandError>;
    readonly worktreeLosses: (input: { readonly cwd: string }) => Effect.Effect<
      {
        looseCommits: number;
        ignoredEntries?: string[];
        moreIgnored?: boolean;
        nestedRepositories?: WorktreeRepositories | null;
        keptPath?: string;
      },
      GitCommandError
    >;
    readonly pruneWorktrees: GitVcsDriver.GitVcsDriver["Service"]["pruneWorktrees"];
    readonly deleteLocalBranch: (
      input: GitVcsDriver.GitDeleteLocalBranchInput,
    ) => Effect.Effect<void, GitCommandError>;
    readonly createRef: (
      input: VcsCreateRefInput,
    ) => Effect.Effect<VcsCreateRefResult, GitCommandError>;
    readonly switchRef: (
      input: VcsSwitchRefInput,
    ) => Effect.Effect<VcsSwitchRefResult, GitCommandError>;
    readonly undoCommit: GitVcsDriver.GitVcsDriver["Service"]["undoCommit"];
    readonly renameBranch: (input: {
      readonly exactName?: boolean;
      readonly cwd: string;
      readonly oldBranch: string;
      readonly newBranch: string;
    }) => Effect.Effect<{ readonly branch: string }, GitManagerServiceError>;
  }
>()("t3/git/GitWorkflowService") {}

function nonRepositoryLocalStatus(): VcsStatusLocalResult {
  return {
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
  };
}

function nonRepositoryStatus(): VcsStatusResult {
  return {
    ...nonRepositoryLocalStatus(),
    hasUpstream: false,
    aheadCount: 0,
    behindCount: 0,
    aheadOfDefaultCount: 0,
    pr: null,
  };
}

function nonRepositoryListRefs(): VcsListRefsResult {
  return {
    refs: [],
    isRepo: false,
    hasPrimaryRemote: false,
    nextCursor: null,
    totalCount: 0,
  };
}

/** @public Service construction is part of the canonical Effect module API. */
/** Fixed words: what the lookup itself says can hold private details, and stays in the cause. */
const undetectedDetail = (cause: { readonly _tag: string }) =>
  cause._tag === "VcsUnsupportedOperationError"
    ? "This folder is not a Git repository."
    : "Git could not look at this folder. Check that it is there and that Git is installed.";

export const make = Effect.gen(function* () {
  const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const gitManager = yield* GitManager.GitManager;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const warm = yield* Effect.serviceOption(WarmWorktreePool.WarmWorktreePool);

  const settings = yield* Settings.ServerSettingsService;
  const checks = yield* WorktreeChecks.make;
  const checkWorktree = Effect.fn("GitWorkflowService.checkWorktree")(function* (cwd: string) {
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new GitCommandError({
            operation: "GitWorkflowService.keptPath",
            command: "git worktree remove",
            cwd,
            detail: "Could not check which files to keep.",
            cause,
          }),
      ),
    );
    const kept = yield* checks.keptPath(cwd, current);
    // If the checkout is already gone, let the driver clear its stale registration.
    const nestedRepositories = yield* fileSystem.exists(cwd).pipe(
      Effect.flatMap((exists) =>
        exists ? checks.nestedRepositories(cwd, current) : Effect.undefined,
      ),
      Effect.orElseSucceed(() => null),
    );
    return { kept, nestedRepositories };
  });

  const actionRuns = yield* GitActionRuns.make;

  // Nested projects and path aliases must share the checkout's branch-mutation lease.
  const withCheckoutLease = <A, E, R>(rootPath: string, effect: Effect.Effect<A, E, R>) =>
    fileSystem.realPath(rootPath).pipe(
      Effect.orElseSucceed(() => rootPath),
      Effect.flatMap((cwd) => withWorkspaceLease(cwd, effect)),
    );

  const ensureGit = Effect.fn("GitWorkflowService.ensureGit")(function* (
    operation: string,
    cwd: string,
  ) {
    const handle = yield* registry.resolve({ cwd }).pipe(
      Effect.mapError(
        (cause) =>
          new GitManagerError({
            operation,
            cwd,
            detail: undetectedDetail(cause),
            cause,
          }),
      ),
    );
    if (handle.kind !== "git") {
      return yield* new GitManagerError({
        operation,
        cwd,
        detail: `This works only with Git, and this folder uses ${handle.kind}.`,
      });
    }
    return handle;
  });

  const ensureGitCommand = Effect.fn("GitWorkflowService.ensureGitCommand")(function* (
    operation: string,
    cwd: string,
  ) {
    const handle = yield* registry.resolve({ cwd }).pipe(
      Effect.mapError(
        (cause) =>
          new GitCommandError({
            operation,
            command: "vcs-route",
            cwd,
            detail: undetectedDetail(cause),
            cause,
          }),
      ),
    );
    if (handle.kind !== "git") {
      return yield* new GitCommandError({
        operation,
        command: "vcs-route",
        cwd,
        detail: `This works only with Git, and this folder uses ${handle.kind}.`,
      });
    }
    return handle;
  });

  const detectGitRepositoryForStatus = Effect.fn("GitWorkflowService.detectGitRepositoryForStatus")(
    function* (operation: string, cwd: string) {
      const handle = yield* registry.detect({ cwd }).pipe(
        Effect.mapError(
          (cause) =>
            new GitManagerError({
              operation,
              cwd,
              detail: undetectedDetail(cause),
              cause,
            }),
        ),
      );
      if (!handle) {
        return false;
      }
      if (handle.kind !== "git") {
        return yield* new GitManagerError({
          operation,
          cwd,
          detail: `This works only with Git, and this folder uses ${handle.kind}.`,
        });
      }
      return true;
    },
  );

  const detectGitRepositoryForCommand = Effect.fn(
    "GitWorkflowService.detectGitRepositoryForCommand",
  )(function* (operation: string, cwd: string) {
    const handle = yield* registry.detect({ cwd }).pipe(
      Effect.mapError(
        (cause) =>
          new GitCommandError({
            operation,
            command: "vcs-route",
            cwd,
            detail: undetectedDetail(cause),
            cause,
          }),
      ),
    );
    if (!handle) {
      return false;
    }
    if (handle.kind !== "git") {
      return yield* new GitCommandError({
        operation,
        command: "vcs-route",
        cwd,
        detail: `This works only with Git, and this folder uses ${handle.kind}.`,
      });
    }
    return true;
  });

  const routeGitManager =
    <Input extends { readonly cwd: string }, Output>(
      operation: string,
      run: (input: Input) => Effect.Effect<Output, GitManagerServiceError>,
    ) =>
    (input: Input) =>
      ensureGit(operation, input.cwd).pipe(Effect.andThen(run(input)));

  return GitWorkflowService.of({
    applyParentEdits: git.applyParentEdits,
    isRepository: (cwd) =>
      registry.detect({ cwd }).pipe(
        Effect.map((handle) => handle?.kind === "git"),
        Effect.mapError(
          (cause) =>
            new GitManagerError({
              operation: "GitWorkflowService.isRepository",
              cwd,
              detail: undetectedDetail(cause),
              cause,
            }),
        ),
      ),
    hasCommit: (input) =>
      ensureGitCommand("GitWorkflowService.hasCommit", input.cwd).pipe(
        Effect.andThen(
          git.execute({
            operation: "GitWorkflowService.hasCommit",
            cwd: input.cwd,
            args: ["rev-parse", "--verify", `${input.refName}^{commit}`],
            allowNonZeroExit: true,
          }),
        ),
        Effect.map((result) => result.exitCode === 0),
      ),
    hasRefNamed: (input) =>
      // No ref name holds a pattern character, and one here would widen the match.
      /[*?[\\]/.test(input.refName)
        ? Effect.succeed(false)
        : ensureGitCommand("GitWorkflowService.hasRefNamed", input.cwd).pipe(
            Effect.andThen(
              git.execute({
                operation: "GitWorkflowService.hasRefNamed",
                cwd: input.cwd,
                args: [
                  "for-each-ref",
                  "--count=1",
                  "--format=%(refname)",
                  `refs/**/${input.refName}`,
                ],
              }),
            ),
            Effect.map((result) => result.stdout.trim().length > 0),
          ),
    status: (input) =>
      detectGitRepositoryForStatus("GitWorkflowService.status", input.cwd).pipe(
        Effect.flatMap((isGitRepository) =>
          isGitRepository ? gitManager.status(input) : Effect.succeed(nonRepositoryStatus()),
        ),
      ),
    localStatus: (input) =>
      detectGitRepositoryForStatus("GitWorkflowService.localStatus", input.cwd).pipe(
        Effect.flatMap((isGitRepository) =>
          isGitRepository
            ? gitManager.localStatus(input)
            : Effect.succeed(nonRepositoryLocalStatus()),
        ),
      ),
    remoteStatus: (input, options) =>
      detectGitRepositoryForStatus("GitWorkflowService.remoteStatus", input.cwd).pipe(
        Effect.flatMap((isGitRepository) =>
          isGitRepository ? gitManager.remoteStatus(input, options) : Effect.succeed(null),
        ),
      ),
    invalidateLocalStatus: gitManager.invalidateLocalStatus,
    invalidateRemoteStatus: gitManager.invalidateRemoteStatus,
    invalidateStatus: gitManager.invalidateStatus,
    pullCurrentBranch: (cwd, expectedBranch, options) =>
      ensureGitCommand("GitWorkflowService.pullCurrentBranch", cwd).pipe(
        Effect.andThen(git.pullCurrentBranch(cwd, expectedBranch, options)),
      ),
    runStackedAction: (input, options) =>
      ensureGit("GitWorkflowService.runStackedAction", input.cwd).pipe(
        Effect.flatMap((handle) =>
          input.featureBranch
            ? withCheckoutLease(
                handle.repository.rootPath,
                gitManager.runStackedAction(input, options),
              )
            : gitManager.runStackedAction(input, options),
        ),
      ),
    followStackedAction: actionRuns.follow,
    resolvePullRequest: routeGitManager(
      "GitWorkflowService.resolvePullRequest",
      gitManager.resolvePullRequest,
    ),
    preparePullRequestThread: (input) =>
      ensureGit("GitWorkflowService.preparePullRequestThread", input.cwd).pipe(
        Effect.flatMap((handle) =>
          input.mode === "local"
            ? withCheckoutLease(
                handle.repository.rootPath,
                gitManager.preparePullRequestThread(input),
              )
            : gitManager.preparePullRequestThread(input),
        ),
      ),
    listRefs: (input) =>
      detectGitRepositoryForCommand("GitWorkflowService.listRefs", input.cwd).pipe(
        Effect.flatMap((isGitRepository) =>
          isGitRepository ? git.listRefs(input) : Effect.succeed(nonRepositoryListRefs()),
        ),
      ),
    createWorktree: (input, options) =>
      ensureGitCommand("GitWorkflowService.createWorktree", input.cwd).pipe(
        Effect.andThen(gitManager.createWorktree(input, options)),
      ),
    listLocalBranchNames: (cwd) =>
      ensureGitCommand("GitWorkflowService.listLocalBranchNames", cwd).pipe(
        Effect.andThen(git.listLocalBranchNames(cwd)),
      ),
    fetchRemote: (input) =>
      ensureGitCommand("GitWorkflowService.fetchRemote", input.cwd).pipe(
        Effect.andThen(git.fetchRemote(input)),
      ),
    remoteExists: (input) =>
      ensureGitCommand("GitWorkflowService.remoteExists", input.cwd).pipe(
        Effect.andThen(git.remoteExists(input)),
      ),
    remoteBranchExists: (input) =>
      ensureGitCommand("GitWorkflowService.remoteBranchExists", input.cwd).pipe(
        Effect.andThen(git.remoteBranchExists(input)),
      ),
    resolveRemoteTrackingCommit: (input) =>
      ensureGitCommand("GitWorkflowService.resolveRemoteTrackingCommit", input.cwd).pipe(
        Effect.andThen(git.resolveRemoteTrackingCommit(input)),
      ),
    resolveCommit: (input) =>
      ensureGitCommand("GitWorkflowService.resolveCommit", input.cwd).pipe(
        Effect.andThen(git.resolveCommit(input)),
      ),
    removeWorktree: Effect.fn("GitWorkflowService.removeWorktree")(function* (input, options) {
      yield* ensureGitCommand("GitWorkflowService.removeWorktree", input.cwd);
      const folder = path.resolve(input.cwd, input.path);
      const target = { cwd: input.cwd, path: folder, force: input.force };
      return yield* withCheckoutLease(
        folder,
        Effect.gen(function* () {
          // A checkout given up while it was being made holds only copies.
          if (options?.abandon) return yield* git.removeWorktree(target);
          const { kept, nestedRepositories } = yield* checkWorktree(folder);
          if (kept)
            return yield* new GitCommandError({
              operation: "GitWorkflowService.removeWorktree",
              command: "git worktree remove",
              cwd: input.cwd,
              detail: "This worktree contains a kept file. Check Settings → Storage.",
            });
          // Older windows send force for ordinary edits. Only a window that showed
          // the repositories can agree to lose them, including on a clean checkout.
          if (
            nestedRepositories === null ||
            (nestedRepositories && !Equal.equals(nestedRepositories, input.confirmedRepositories))
          ) {
            const other =
              nestedRepositories?.paths.find(
                (entry) => !input.confirmedRepositories?.paths.includes(entry),
              ) ?? nestedRepositories?.paths[0];
            return yield* new GitCommandError({
              operation: "GitWorkflowService.nestedRepositories",
              command: "git worktree remove",
              cwd: input.cwd,
              detail: other
                ? `The worktree was kept because it contains another Git repository in ${quoteGitPatchPath(other)}.`
                : "SSHCode could not check the worktree for other Git repositories.",
            });
          }
          // Git checks for edits on an ordinary removal, but only the app
          // knows whether another chat has started using the checkout.
          if (Option.isSome(warm)) {
            const outcome = yield* warm.value.recycle(target);
            if (outcome === "recycled") return;
            if (outcome === "in-use")
              return yield* new GitCommandError({
                operation: "GitWorkflowService.removeWorktree",
                command: "git worktree remove",
                cwd: input.cwd,
                detail: "A chat or a running task still uses this worktree.",
              });
          }
          yield* git.removeWorktree(target);
        }),
      );
    }),
    worktreeLosses: Effect.fn("GitWorkflowService.worktreeLosses")(function* (input) {
      yield* ensureGitCommand("GitWorkflowService.worktreeLosses", input.cwd);
      const [looseCommits, ignored, { kept, nestedRepositories }] = yield* Effect.all(
        [
          git.countLooseCommits(input).pipe(Effect.orElseSucceed(() => 0)),
          git
            .execute({
              operation: "GitWorkflowService.ignoredFiles",
              cwd: input.cwd,
              args: [
                "ls-files",
                "--others",
                "--ignored",
                "--exclude-standard",
                "--directory",
                "-z",
              ],
              maxOutputBytes: 256 * 1024,
            })
            .pipe(Effect.orElseSucceed(() => null)),
          checkWorktree(input.cwd),
        ],
        { concurrency: "unbounded" },
      );
      // Installed packages come back by themselves. Files such as .env don't, so they go first.
      const entries = ignored?.stdout
        .split("\0")
        .slice(0, -1)
        .filter((entry) => !/(^|\/)node_modules\/$/.test(entry))
        .sort((a, b) => Number(a.endsWith("/")) - Number(b.endsWith("/")));
      return {
        looseCommits,
        ...(entries
          ? {
              ignoredEntries: entries.slice(0, 8),
              moreIgnored: ignored?.stdoutTruncated === true || entries.length > 8,
            }
          : {}),
        ...(kept ? { keptPath: kept } : {}),
        ...(nestedRepositories !== undefined ? { nestedRepositories } : {}),
      };
    }),
    pruneWorktrees: (input) =>
      ensureGitCommand("GitWorkflowService.pruneWorktrees", input.cwd).pipe(
        Effect.andThen(git.pruneWorktrees(input)),
      ),
    deleteLocalBranch: (input) =>
      ensureGitCommand("GitWorkflowService.deleteLocalBranch", input.cwd).pipe(
        Effect.andThen(git.deleteLocalBranch(input)),
      ),
    createRef: (input) =>
      ensureGitCommand("GitWorkflowService.createRef", input.cwd).pipe(
        Effect.flatMap((handle) =>
          input.switchRef
            ? withCheckoutLease(handle.repository.rootPath, git.createRef(input))
            : git.createRef(input),
        ),
      ),
    switchRef: (input) =>
      ensureGitCommand("GitWorkflowService.switchRef", input.cwd).pipe(
        Effect.flatMap((handle) =>
          withCheckoutLease(handle.repository.rootPath, Effect.scoped(git.switchRef(input))),
        ),
      ),
    undoCommit: (input) =>
      ensureGitCommand("GitWorkflowService.undoCommit", input.cwd).pipe(
        Effect.flatMap((handle) =>
          withCheckoutLease(handle.repository.rootPath, git.undoCommit(input)),
        ),
      ),
    renameBranch: (input) =>
      ensureGit("GitWorkflowService.renameBranch", input.cwd).pipe(
        Effect.andThen(git.renameBranch(input)),
      ),
  });
});

export const layer = Layer.effect(GitWorkflowService, make);
