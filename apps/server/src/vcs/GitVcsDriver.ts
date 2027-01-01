import type * as ParentEditsSnapshot from "../git/ParentEditsSnapshot.ts";
import * as NodeBuffer from "node:buffer";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- FileSystem.stat follows links, including ones to offline drives.
import * as NodeFSP from "node:fs/promises";

import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ChildProcessSpawner } from "effect/process";

import {
  GitCommandError,
  VcsProcessExitError,
  VcsUnsupportedOperationError,
  type VcsSwitchRefInput,
  type VcsSwitchRefResult,
  type VcsUndoCommitInput,
  type VcsUndoCommitResult,
  type VcsCreateRefInput,
  type VcsCreateRefResult,
  type VcsCreateWorktreeInput,
  type VcsCreateWorktreeResult,
  type ReviewDiffPreviewInput,
  type ReviewDiffPreviewResult,
  type ReviewDiffFileContentsInput,
  type ReviewDiffFileContentsResult,
  type VcsInitInput,
  type VcsListRefsInput,
  type VcsListRefsResult,
  type VcsPullResult,
  type VcsRemoveWorktreeInput,
  type VcsStatusInput,
  type VcsStatusResult,
  type WorktreeSubmodules,
} from "@t3tools/contracts";
import {
  makeGitVcsDriverCore,
  PATCH_RENDER_PREFIX_ARGS,
  splitNullSeparatedGitStdoutPaths,
} from "./GitVcsDriverCore.ts";
import * as VcsDriver from "./VcsDriver.ts";
import * as VcsProcess from "./VcsProcess.ts";
import { mayBeInGitWorkTree } from "./gitWorkTreeHint.ts";

export interface ExecuteGitInput {
  readonly operation: string;
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
  readonly priority?: "background";
  readonly forceKillAfterMs?: number;
  readonly stdin?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly allowNonZeroExit?: boolean;
  readonly timeoutMs?: number | null;
  readonly maxOutputBytes?: number;
  /** For diff --numstat -z --patch, bound the file list separately from the patch. */
  readonly numstatPrefixLimit?: number;
  readonly appendTruncationMarker?: boolean;
  /**
   * With `appendTruncationMarker`, keep invoking the line callbacks after the
   * buffered copy is full. For long-running commands whose output is only
   * consumed through `progress`.
   */
  readonly keepLineCallbacksAfterTruncation?: boolean;
  /** A read-only preview can stop Git at the stdout cap and accept the truncated result. */
  readonly stopAtOutputLimit?: boolean;
  readonly progress?: ExecuteGitProgress;
}

export interface ExecuteGitResult {
  readonly exitCode: ChildProcessSpawner.ExitCode;
  readonly stdout: string;
  readonly stderr: string;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
}

export interface GitStatusDetails {
  /** The tip reported alongside the branch, absent before the first commit. */
  headCommit?: string;
  isRepo: boolean;
  sourceControlProvider?: VcsStatusResult["sourceControlProvider"];
  primaryRemoteName: string | null;
  isDefaultBranch: boolean;
  branch: string | null;
  upstreamRef: string | null;
  hasWorkingTreeChanges: boolean;
  unfinishedWork?: NonNullable<VcsStatusResult["unfinishedWork"]>;
  workingTree: VcsStatusResult["workingTree"];
  branchChanges?: VcsStatusResult["branchChanges"];
  hasUpstream: boolean;
  aheadCount: number;
  behindCount: number;
  aheadOfDefaultCount: number;
}

export interface GitLocalStatusOptions {
  /** Skip revision walks and return zero divergence counts for local-only consumers. */
  readonly includeDivergence?: boolean;
  /** Also read the diff panel's Changes totals. Failures leave them out. */
  readonly includeBranchChanges?: boolean;
}

export interface GitRemoteStatusDetails {
  isRepo: boolean;
  defaultBranch: string | null;
  isDefaultBranch: boolean;
  branch: string | null;
  upstreamRef: string | null;
  hasUpstream: boolean;
  aheadCount: number;
  behindCount: number;
  aheadOfDefaultCount: number;
}

export interface GitPreparedCommitContext {
  /** Staged versions the commit would replace, before adding the working files. */
  readonly stagedBefore: string;
  readonly tree: string;
  /** The commits a merge, cherry-pick or revert under way would join or finish. Empty for none. */
  readonly joins: string;
  /** What Git itself would call the merge under way, for a commit nobody wrote a message for. */
  readonly mergeMessage?: string;
  stagedSummary: string;
  stagedPatch: string;
}

export interface ExecuteGitProgress {
  readonly onStdoutLine?: (line: string) => Effect.Effect<void, never>;
  readonly onStderrLine?: (line: string) => Effect.Effect<void, never>;
  readonly onHookStarted?: (hookName: string) => Effect.Effect<void, never>;
  readonly onHookFinished?: (input: {
    hookName: string;
    exitCode: number | null;
    durationMs: number | null;
  }) => Effect.Effect<void, never>;
}

/**
 * Progress callbacks for `createWorktree`. Git prints `Updating files: 78% (2104/2700)`
 * to stderr during checkout, and `Submodule path 'x': checked out` during
 * submodule init. The tracker uses these to drive the worktree setup card.
 */
export interface CreateWorktreeProgress {
  /** Called only if Git created the branch. Return "claimed" to take over cleanup on failure. */
  readonly onBranchCreated?: (startSha: string | null) => Effect.Effect<void | "claimed", never>;
  /**
   * Fires once `git worktree add` has created and registered the directory,
   * before the project's post-checkout hook and the (possibly long) submodule
   * step, so it can fire although the call is cancelled. Git refuses an existing path,
   * so a path reported here belongs to this call and is safe to remove on
   * cancel.
   */
  readonly onWorktreeClaimed?: (path: string) => Effect.Effect<void, never>;
  readonly onCheckoutProgress?: (input: {
    percent: number;
    completed: number;
    total: number;
  }) => Effect.Effect<void, never>;
  /** The project's post-checkout hook failed. The worktree is there all the same. */
  readonly onHookFailed?: () => Effect.Effect<void, never>;
  readonly onSubmodulesStarted?: () => Effect.Effect<void, never>;
  /** Fires when `.gitmodules` exists but the resolved submodule mode is `"none"`. */
  readonly onSubmodulesDisabled?: (input: {
    source: "settings" | "t3.json";
  }) => Effect.Effect<void, never>;
  readonly onSubmoduleLine?: (line: string) => Effect.Effect<void, never>;
  readonly onSubmodulesFinished?: (input: {
    ok: boolean;
    detail: string | null;
  }) => Effect.Effect<void, never>;
}

export interface CreateWorktreeOptions {
  readonly progress?: CreateWorktreeProgress;
  /**
   * The project-over-environment `worktreeSubmodules` setting. Null (or
   * omitted, for callers without settings access) defers to the checkout's
   * own t3.json.
   */
  readonly submodules?: WorktreeSubmodules | null;
  /** The `worktreesDirectory` setting, used when the input has no explicit path. */
  readonly worktreesDirectory?: string;
}

export interface GitCommitProgress {
  readonly onOutputLine?: (input: {
    stream: "stdout" | "stderr";
    text: string;
  }) => Effect.Effect<void, never>;
  readonly onHookStarted?: (hookName: string) => Effect.Effect<void, never>;
  readonly onHookFinished?: (input: {
    hookName: string;
    exitCode: number | null;
    durationMs: number | null;
  }) => Effect.Effect<void, never>;
}

export interface GitCommitOptions {
  readonly timeoutMs?: number;
  readonly progress?: GitCommitProgress;
  /** Stage the current working tree immediately before committing. */
  readonly stage?: { readonly filePaths?: readonly string[] };
  /** Fails, staging and committing nothing, when this is no longer checked out; null is detached. */
  readonly expectedBranch?: string | null;
  /**
   * The parent, the complete tree and the merge under way that the message was written for. Later
   * edits stay uncommitted.
   */
  readonly expectedCommit?: {
    readonly stagedBefore: string;
    readonly parent: string | null;
    readonly tree: string;
    readonly joins: string;
  };
}

export interface GitDeleteLocalBranchInput {
  /** During checkout rollback, compare this commit under Git's ref lock. */
  readonly expectedTip?: string;
  readonly cwd: string;
  readonly refName: string;
  readonly force?: boolean;
}

export interface GitPushResult {
  status: "pushed" | "skipped_up_to_date";
  branch: string;
  upstreamBranch?: string | undefined;
  setUpstream?: boolean | undefined;
}

export interface GitRangeContext {
  commitSummary: string;
  diffSummary: string;
  diffPatch: string;
}

export interface GitRenameBranchInput {
  /** Fail on a name collision instead of appending a numeric suffix. */
  exactName?: boolean;
  cwd: string;
  oldBranch: string;
  newBranch: string;
}

export interface GitRenameBranchResult {
  branch: string;
}

export interface GitFetchPullRequestBranchInput {
  /** The remote of the pull request's repository. The primary remote when it is not known. */
  readonly remoteName?: string | undefined;
  cwd: string;
  prNumber: number;
  branch: string;
}

export interface GitFetchPullRequestHeadCommitInput {
  /** The remote of the pull request's repository. The primary remote when it is not known. */
  readonly remoteName?: string | undefined;
  cwd: string;
  prNumber: number;
}

export interface GitResolveCommitInput {
  cwd: string;
  revision: string;
}

export interface GitResolveCommitResult {
  commitSha: string;
}

export interface GitRefreshCheckedOutBranchInput {
  cwd: string;
  targetCommit: string;
  /**
   * Commit the checkout is allowed to be hard-reset away from: the upstream commit read before
   * the fetch. HEAD sitting there means the checkout holds no work of its own.
   */
  resetWhenHeadCommit?: string | null | undefined;
}

export interface GitRefreshCheckedOutBranchResult {
  headCommit: string;
  moved: boolean;
  onTarget: boolean;
}

export interface GitEnsureRemoteInput {
  cwd: string;
  preferredName: string;
  url: string;
}

export interface GitFetchRemoteBranchInput {
  cwd: string;
  remoteName: string;
  remoteBranch: string;
  localBranch: string;
}

export interface GitFetchRemoteTrackingBranchInput {
  cwd: string;
  remoteName: string;
  remoteBranch: string;
}

export interface GitFetchRemoteInput {
  cwd: string;
  remoteName: string;
  refName?: string;
}

export interface GitRemoteExistsInput {
  cwd: string;
  remoteName: string;
}

export interface GitRemoteBranchExistsInput extends GitRemoteExistsInput {
  refName: string;
}

export interface GitResolveRemoteTrackingCommitInput {
  cwd: string;
  refName: string;
  fallbackRemoteName: string;
}

export interface GitResolveRemoteTrackingCommitResult {
  commitSha: string;
  remoteRefName: string;
}

export interface GitSetBranchUpstreamInput {
  cwd: string;
  branch: string;
  remoteName: string;
  remoteBranch: string;
}

export interface GitRemoteStatusOptions {
  readonly refreshUpstream?: boolean;
}

export class GitVcsDriver extends Context.Service<
  GitVcsDriver,
  {
    readonly execute: (input: ExecuteGitInput) => Effect.Effect<ExecuteGitResult, GitCommandError>;
    readonly status: (input: VcsStatusInput) => Effect.Effect<VcsStatusResult, GitCommandError>;
    readonly statusDetails: (cwd: string) => Effect.Effect<GitStatusDetails, GitCommandError>;
    /** Branch, tip, upstream and unfinished operations, without scanning the working tree. */
    readonly branchStatus: (
      cwd: string,
    ) => Effect.Effect<
      Omit<GitStatusDetails, "workingTree" | "hasWorkingTreeChanges" | "branchChanges">,
      GitCommandError
    >;
    readonly statusDetailsLocal: (
      cwd: string,
      options?: GitLocalStatusOptions,
    ) => Effect.Effect<GitStatusDetails, GitCommandError>;
    readonly statusDetailsRemote: (
      cwd: string,
      options?: GitRemoteStatusOptions,
    ) => Effect.Effect<GitRemoteStatusDetails, GitCommandError>;
    readonly prepareCommitContext: (
      cwd: string,
      filePaths?: readonly string[],
      reviewedPaths?: readonly string[],
    ) => Effect.Effect<GitPreparedCommitContext | null, GitCommandError>;
    readonly commit: (
      cwd: string,
      subject: string,
      body: string,
      options?: GitCommitOptions,
    ) => Effect.Effect<{ commitSha: string }, GitCommandError>;
    readonly pushCurrentBranch: (
      cwd: string,
      fallbackBranch: string | null,
      options?: {
        readonly remoteName?: string | null;
        /** Fails, pushing nothing, when another branch is checked out. */
        readonly expectedBranch?: string;
        /** Push this commit even if another chat adds one before the push starts. */
        readonly commitSha?: string | null;
      },
    ) => Effect.Effect<GitPushResult, GitCommandError>;
    readonly readRangeContext: (
      cwd: string,
      baseRef: string,
    ) => Effect.Effect<GitRangeContext, GitCommandError>;
    readonly getReviewDiffPreview: (
      input: ReviewDiffPreviewInput,
    ) => Effect.Effect<ReviewDiffPreviewResult, GitCommandError>;
    readonly getReviewDiffFileContents: (
      input: ReviewDiffFileContentsInput,
    ) => Effect.Effect<ReviewDiffFileContentsResult, GitCommandError>;
    readonly readConfigValue: (
      cwd: string,
      key: string,
    ) => Effect.Effect<string | null, GitCommandError>;
    /** Returns the branch name of a local or remote-tracking ref, excluding tags and commits. */
    readonly resolveBranchName: (
      cwd: string,
      refName: string,
    ) => Effect.Effect<string | null, GitCommandError>;
    readonly listRefs: (
      input: VcsListRefsInput,
    ) => Effect.Effect<VcsListRefsResult, GitCommandError>;
    readonly pullCurrentBranch: (
      cwd: string,
      expectedBranch?: string | null,
      options?: { readonly joinDiverged?: boolean | undefined },
    ) => Effect.Effect<VcsPullResult & { readonly headCommit: string }, GitCommandError>;
    readonly createWorktree: (
      input: VcsCreateWorktreeInput,
      options?: CreateWorktreeOptions,
    ) => Effect.Effect<VcsCreateWorktreeResult, GitCommandError>;
    readonly invalidateWorktreeCreationCaches: (cwd: string) => Effect.Effect<void>;
    readonly fetchPullRequestBranch: (
      input: GitFetchPullRequestBranchInput,
    ) => Effect.Effect<void, GitCommandError>;
    /** Fetches `refs/pull/<n>/head` without writing a branch, for heads that exist nowhere else. */
    readonly fetchPullRequestHeadCommit: (
      input: GitFetchPullRequestHeadCommitInput,
    ) => Effect.Effect<GitResolveCommitResult, GitCommandError>;
    readonly captureParentEdits: (
      cwd: string,
    ) => Effect.Effect<
      ParentEditsSnapshot.ParentEditsSnapshot,
      ParentEditsSnapshot.ParentEditsSnapshotError
    >;
    readonly discardParentEdits: (directory: string) => Effect.Effect<void>;
    readonly applyParentEdits: (
      directory: string,
      cwd: string,
    ) => Effect.Effect<string, ParentEditsSnapshot.ParentEditsSnapshotError>;
    readonly resolveCommit: (
      input: GitResolveCommitInput,
    ) => Effect.Effect<GitResolveCommitResult, GitCommandError>;
    /** Moves the branch checked out in `cwd` onto `targetCommit`, from inside that worktree. */
    readonly refreshCheckedOutBranch: (
      input: GitRefreshCheckedOutBranchInput,
    ) => Effect.Effect<GitRefreshCheckedOutBranchResult, GitCommandError>;
    readonly ensureRemote: (input: GitEnsureRemoteInput) => Effect.Effect<string, GitCommandError>;
    readonly resolvePrimaryRemoteName: (cwd: string) => Effect.Effect<string, GitCommandError>;
    readonly resolveDefaultBranchName: (
      cwd: string,
      remoteName: string,
    ) => Effect.Effect<string | null, GitCommandError>;
    readonly fetchRemote: (input: GitFetchRemoteInput) => Effect.Effect<void, GitCommandError>;
    readonly remoteExists: (input: GitRemoteExistsInput) => Effect.Effect<boolean, GitCommandError>;
    readonly remoteBranchExists: (
      input: GitRemoteBranchExistsInput,
    ) => Effect.Effect<boolean, GitCommandError>;
    readonly resolveRemoteTrackingCommit: (
      input: GitResolveRemoteTrackingCommitInput,
    ) => Effect.Effect<GitResolveRemoteTrackingCommitResult, GitCommandError>;
    readonly fetchRemoteBranch: (
      input: GitFetchRemoteBranchInput,
    ) => Effect.Effect<void, GitCommandError>;
    readonly fetchRemoteTrackingBranch: (
      input: GitFetchRemoteTrackingBranchInput,
    ) => Effect.Effect<void, GitCommandError>;
    readonly setBranchUpstream: (
      input: GitSetBranchUpstreamInput,
    ) => Effect.Effect<void, GitCommandError>;
    readonly removeWorktree: (
      input: VcsRemoveWorktreeInput,
    ) => Effect.Effect<void, GitCommandError>;
    /** How many commits at `cwd` are on no branch, tag or remote. */
    readonly countLooseCommits: (input: {
      readonly cwd: string;
    }) => Effect.Effect<number, GitCommandError>;
    /**
     * Drops worktree admin entries whose directory is already gone (`git worktree prune`). With
     * `only`, just the one at `path` (a real path) and any that holds `branch`: another may be
     * on a drive that is not plugged in, and a checkout Git forgot is no repository any more.
     */
    readonly pruneWorktrees: (input: {
      readonly cwd: string;
      readonly only?: { readonly path: string; readonly branch?: string };
    }) => Effect.Effect<void, GitCommandError>;
    /**
     * Absolute paths of every live worktree of the repository at `cwd`, the
     * main checkout included. Worktrees whose directory is gone are left out.
     */
    readonly listWorktreePaths: (cwd: string) => Effect.Effect<string[], GitCommandError>;
    readonly deleteLocalBranch: (
      input: GitDeleteLocalBranchInput,
    ) => Effect.Effect<void, GitCommandError>;
    readonly renameBranch: (
      input: GitRenameBranchInput,
    ) => Effect.Effect<GitRenameBranchResult, GitCommandError>;
    readonly createRef: (
      input: VcsCreateRefInput,
    ) => Effect.Effect<VcsCreateRefResult, GitCommandError>;
    readonly switchRef: (
      input: VcsSwitchRefInput,
    ) => Effect.Effect<VcsSwitchRefResult, GitCommandError>;
    /**
     * Fails with the reason where checking out something else would lose a merge or rebase under
     * way, or commits that are on no branch. `switchRef` asks it by itself.
     */
    readonly ensureMayLeaveCheckout: (cwd: string) => Effect.Effect<void, GitCommandError>;
    /** Takes the last commit back while nobody else has it. Its changes stay, still staged. */
    readonly undoCommit: (
      input: VcsUndoCommitInput,
    ) => Effect.Effect<VcsUndoCommitResult, GitCommandError>;
    readonly initRepo: (input: VcsInitInput) => Effect.Effect<void, GitCommandError>;
    readonly listLocalBranchNames: (cwd: string) => Effect.Effect<string[], GitCommandError>;
  }
>()("t3/vcs/GitVcsDriver") {}

/** The branch setting that keeps where a branch began when no branch was there to name. */
export const BRANCH_START_COMMIT_KEY = "sshcode-start-commit";

/**
 * The branch setting that keeps what was pushed last from a clone of one branch only. Git tracks no
 * other branch there, so nothing else remembers that they are on the remote.
 */
export const PUSHED_COMMIT_KEY = "sshcode-pushed-commit";

const WORKSPACE_FILES_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
/** Lists a restore protects files by: one cut short would lose some of them, so it fails instead. */
const RESTORE_LIST_OUTPUT = { maxOutputBytes: 64 * 1024 * 1024, outputMode: "error" } as const;
const CHECKPOINT_RECOVERY_MAX_CANDIDATES = 64;
const CHECKPOINT_RECOVERY_TIMEOUT = "5 seconds";
/** Snapshots this process took lately, one or two for every turn. */
const MAX_WRITTEN_REFS = 5_000;
const GIT_CHECK_IGNORE_MAX_STDIN_BYTES = 256 * 1024;
const CHECKPOINT_DIFF_MAX_OUTPUT_BYTES = 10_000_000;
/**
 * What Git notes in a ref's history when the ref only moves to a commit that exists. Anything else
 * counts as making the commit, so a note Git may add later never hides a turn's own work.
 */
const REF_MOVE_REFLOG_SUBJECT =
  /^(?:$|(?:checkout|reset|branch|clone|fetch)\b|[^:]*\((?:start|finish|abort|reset)\): |(?:merge|pull|rebase|cherry-pick)\b[^()]*: fast-forward$)/i;
/** For what we do in a repository on our own: its hooks are for the commands of its users. */
export const HOOKS_OFF = ["-c", "core.hooksPath=/dev/null"] as const;
const WORKSPACE_GIT_HARDENED_CONFIG_ARGS = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
] as const;

const nowFreshness = Effect.fn("GitVcsDriver.nowFreshness")(function* () {
  const now = yield* DateTime.now;
  return {
    source: "live-local" as const,
    observedAt: now,
    expiresAt: Option.none(),
  };
});

function chunkPathsForGitCheckIgnore(relativePaths: ReadonlyArray<string>): string[][] {
  const chunks: string[][] = [];
  let chunk: string[] = [];
  let chunkBytes = 0;

  for (const relativePath of relativePaths) {
    const relativePathBytes = Buffer.byteLength(relativePath) + 1;
    if (chunk.length > 0 && chunkBytes + relativePathBytes > GIT_CHECK_IGNORE_MAX_STDIN_BYTES) {
      chunks.push(chunk);
      chunk = [];
      chunkBytes = 0;
    }

    chunk.push(relativePath);
    chunkBytes += relativePathBytes;

    if (chunkBytes >= GIT_CHECK_IGNORE_MAX_STDIN_BYTES) {
      chunks.push(chunk);
      chunk = [];
      chunkBytes = 0;
    }
  }

  if (chunk.length > 0) {
    chunks.push(chunk);
  }

  return chunks;
}

function parseGitRemoteVerboseOutput(
  output: string,
): Map<string, { url?: string; pushUrl?: string }> {
  const remotes = new Map<string, { url?: string; pushUrl?: string }>();
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }

    const match = /^(\S+)\s+(.+) \((fetch|push)\)(?: \[[^\]]*\])?$/.exec(trimmed);
    if (!match) {
      continue;
    }

    const name = match[1];
    const url = match[2];
    const direction = match[3];
    if (!name || !url || !direction) {
      continue;
    }
    const remote = remotes.get(name) ?? {};
    if (direction === "fetch") {
      remote.url = url;
    } else {
      remote.pushUrl = url;
    }
    remotes.set(name, remote);
  }
  return remotes;
}

const gitCommand = (
  process: VcsProcess.VcsProcess["Service"],
  operation: string,
  cwd: string,
  args: ReadonlyArray<string>,
  options?: {
    readonly stdin?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly allowNonZeroExit?: boolean;
    readonly timeoutMs?: number;
    readonly maxOutputBytes?: number;
    readonly outputMode?: VcsProcess.VcsProcessInput["outputMode"];
    readonly appendTruncationMarker?: boolean;
  },
) =>
  process.run({
    operation,
    command: "git",
    args: ["-C", cwd, ...args],
    cwd,
    spawnCwd: globalThis.process.cwd(),
    ...(options?.stdin !== undefined ? { stdin: options.stdin } : {}),
    ...(options?.env !== undefined ? { env: options.env } : {}),
    ...(options?.allowNonZeroExit !== undefined
      ? { allowNonZeroExit: options.allowNonZeroExit }
      : {}),
    ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options?.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
    ...(options?.outputMode !== undefined ? { outputMode: options.outputMode } : {}),
    ...(options?.appendTruncationMarker !== undefined
      ? { appendTruncationMarker: options.appendTruncationMarker }
      : {}),
  });

export const makeVcsDriverShape = Effect.fn("makeGitVcsDriverShape")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vcsProcess = yield* VcsProcess.VcsProcess;
  const crypto = yield* Crypto.Crypto;
  const capabilities = {
    kind: "git" as const,
    supportsWorktrees: true,
    supportsBookmarks: false,
    supportsAtomicSnapshot: false,
    supportsPushDefaultRemote: true,
    ignoreClassifier: "native" as const,
  };

  const isInsideWorkTree: VcsDriver.VcsDriver["Service"]["isInsideWorkTree"] = (cwd) =>
    gitCommand(
      vcsProcess,
      "GitVcsDriver.isInsideWorkTree",
      cwd,
      ["rev-parse", "--is-inside-work-tree"],
      {
        allowNonZeroExit: true,
        timeoutMs: 5_000,
        maxOutputBytes: 4_096,
      },
    ).pipe(Effect.map((result) => result.exitCode === 0 && result.stdout.trim() === "true"));

  const execute: VcsDriver.VcsDriver["Service"]["execute"] = (input) =>
    gitCommand(vcsProcess, input.operation, input.cwd, input.args, {
      ...(input.stdin !== undefined ? { stdin: input.stdin } : {}),
      ...(input.env !== undefined ? { env: input.env } : {}),
      ...(input.allowNonZeroExit !== undefined ? { allowNonZeroExit: input.allowNonZeroExit } : {}),
      ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      ...(input.maxOutputBytes !== undefined ? { maxOutputBytes: input.maxOutputBytes } : {}),
      ...(input.outputMode !== undefined ? { outputMode: input.outputMode } : {}),
      ...(input.appendTruncationMarker !== undefined
        ? { appendTruncationMarker: input.appendTruncationMarker }
        : {}),
    });

  const detectRepository: VcsDriver.VcsDriver["Service"]["detectRepository"] = Effect.fn(
    "detectRepository",
  )(function* (cwd) {
    const maybeRepository = yield* mayBeInGitWorkTree(cwd).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    if (!maybeRepository) return null;
    // All at once: a new worktree is asked this before its first snapshot, and each Git program
    // waits for a few rounds of the event loop.
    const { exitCode, stdout } = yield* gitCommand(
      vcsProcess,
      "GitVcsDriver.detectRepository",
      cwd,
      ["rev-parse", "--is-inside-work-tree", "--show-toplevel", "--git-common-dir"],
      { allowNonZeroExit: true, timeoutMs: 5_000, maxOutputBytes: 64 * 1024 },
    );
    const [inside, rootPath = "", metadataPath = "", ...rest] = stdout.split("\n");
    if (inside?.trim() !== "true") return null;
    if (exitCode === 0 && rest.length === 1) {
      return {
        kind: "git" as const,
        rootPath: rootPath.trim(),
        metadataPath: metadataPath.trim() || null,
        freshness: yield* nowFreshness(),
      };
    }

    // A path with a line break in it, or only one of them failed: asked one by one.
    const root = yield* gitCommand(vcsProcess, "GitVcsDriver.detectRepository.root", cwd, [
      "rev-parse",
      "--show-toplevel",
    ]);
    const gitCommonDir = yield* gitCommand(
      vcsProcess,
      "GitVcsDriver.detectRepository.commonDir",
      cwd,
      ["rev-parse", "--git-common-dir"],
    ).pipe(Effect.orElseSucceed(() => null));

    return {
      kind: "git" as const,
      rootPath: root.stdout.trim(),
      metadataPath: gitCommonDir?.stdout.trim() || null,
      freshness: yield* nowFreshness(),
    };
  });

  const listWorkspaceFiles: VcsDriver.VcsDriver["Service"]["listWorkspaceFiles"] = (cwd) =>
    gitCommand(
      vcsProcess,
      "GitVcsDriver.listWorkspaceFiles",
      cwd,
      [
        ...WORKSPACE_GIT_HARDENED_CONFIG_ARGS,
        "ls-files",
        "--cached",
        "--others",
        "--exclude-standard",
        "-z",
      ],
      {
        allowNonZeroExit: true,
        timeoutMs: 20_000,
        maxOutputBytes: WORKSPACE_FILES_MAX_OUTPUT_BYTES,
        appendTruncationMarker: true,
      },
    ).pipe(
      Effect.flatMap((result) =>
        result.exitCode === 0
          ? Effect.gen(function* () {
              const freshness = yield* nowFreshness();
              return {
                paths: splitNullSeparatedGitStdoutPaths(result),
                truncated: result.stdoutTruncated,
                freshness,
              };
            })
          : Effect.fail(
              new VcsProcessExitError({
                operation: "GitVcsDriver.listWorkspaceFiles",
                command: "git ls-files",
                cwd,
                exitCode: result.exitCode,
                detail: result.stderr.trim() || "git ls-files failed",
              }),
            ),
      ),
    );

  const listRemotes: VcsDriver.VcsDriver["Service"]["listRemotes"] = Effect.fn("listRemotes")(
    function* (cwd) {
      const result = yield* gitCommand(
        vcsProcess,
        "GitVcsDriver.listRemotes",
        cwd,
        ["remote", "-v"],
        {
          allowNonZeroExit: true,
          timeoutMs: 5_000,
          maxOutputBytes: 64 * 1024,
        },
      );

      if (result.exitCode !== 0) {
        return yield* new VcsProcessExitError({
          operation: "GitVcsDriver.listRemotes",
          command: "git remote -v",
          cwd,
          exitCode: result.exitCode,
          detail: result.stderr.trim() || "git remote -v failed",
        });
      }

      const parsed = parseGitRemoteVerboseOutput(result.stdout);
      const remotes = Array.from(parsed.entries()).flatMap(([name, remote]) => {
        if (!remote.url) {
          return [];
        }
        return [
          {
            name,
            url: remote.url,
            pushUrl: remote.pushUrl ? Option.some(remote.pushUrl) : Option.none(),
            isPrimary: name === "origin",
          },
        ];
      });

      return {
        remotes,
        freshness: yield* nowFreshness(),
      };
    },
  );

  const filterIgnoredPaths: VcsDriver.VcsDriver["Service"]["filterIgnoredPaths"] = Effect.fn(
    "filterIgnoredPaths",
  )(function* (cwd, relativePaths) {
    if (relativePaths.length === 0) {
      return relativePaths;
    }

    const ignoredPaths = new Set<string>();
    const chunks = chunkPathsForGitCheckIgnore(relativePaths);

    for (const chunk of chunks) {
      const result = yield* gitCommand(
        vcsProcess,
        "GitVcsDriver.filterIgnoredPaths",
        cwd,
        [...WORKSPACE_GIT_HARDENED_CONFIG_ARGS, "check-ignore", "--no-index", "-z", "--stdin"],
        {
          stdin: `${chunk.join("\0")}\0`,
          allowNonZeroExit: true,
          timeoutMs: 20_000,
          maxOutputBytes: WORKSPACE_FILES_MAX_OUTPUT_BYTES,
          appendTruncationMarker: true,
        },
      );

      if (result.exitCode !== 0 && result.exitCode !== 1) {
        return yield* new VcsProcessExitError({
          operation: "GitVcsDriver.filterIgnoredPaths",
          command: "git check-ignore",
          cwd,
          exitCode: result.exitCode,
          detail: result.stderr.trim() || "git check-ignore failed",
        });
      }

      for (const ignoredPath of splitNullSeparatedGitStdoutPaths(result)) {
        ignoredPaths.add(ignoredPath);
      }
    }

    if (ignoredPaths.size === 0) {
      return relativePaths;
    }

    return relativePaths.filter((relativePath) => !ignoredPaths.has(relativePath));
  });

  const initRepository: VcsDriver.VcsDriver["Service"]["initRepository"] = (input) =>
    gitCommand(vcsProcess, "GitVcsDriver.initRepository", input.cwd, ["init"], {
      timeoutMs: 10_000,
      maxOutputBytes: 64 * 1024,
    }).pipe(Effect.asVoid);

  const resolveHeadCommit = (cwd: string) =>
    execute({
      operation: "GitVcsDriver.checkpoints.resolveHeadCommit",
      cwd,
      args: ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
      allowNonZeroExit: true,
    }).pipe(
      Effect.map((result) => {
        if (result.exitCode !== 0) {
          return null;
        }
        const commit = result.stdout.trim();
        return commit.length > 0 ? commit : null;
      }),
    );

  const hasHeadCommit = (cwd: string, env?: NodeJS.ProcessEnv) =>
    execute({
      operation: "GitVcsDriver.checkpoints.hasHeadCommit",
      cwd,
      args: ["rev-parse", "--verify", "HEAD"],
      allowNonZeroExit: true,
      ...(env !== undefined ? { env } : {}),
    }).pipe(Effect.map((result) => result.exitCode === 0));

  const resolveCheckpointCommit = (cwd: string, checkpointRef: string) =>
    execute({
      operation: "GitVcsDriver.checkpoints.resolveCheckpointCommit",
      cwd,
      args: ["rev-parse", "--verify", "--quiet", `${checkpointRef}^{commit}`],
      allowNonZeroExit: true,
    }).pipe(
      Effect.map((result) => {
        if (result.exitCode !== 0) {
          return null;
        }
        const commit = result.stdout.trim();
        return commit.length > 0 ? commit : null;
      }),
    );

  const resolveGitCommonDir = (cwd: string) =>
    Effect.gen(function* () {
      const result = yield* execute({
        operation: "GitVcsDriver.checkpoints.resolveGitCommonDir",
        cwd,
        args: ["rev-parse", "--git-common-dir"],
      });
      const gitCommonDir = result.stdout.trim();
      return path.isAbsolute(gitCommonDir) ? gitCommonDir : path.resolve(cwd, gitCommonDir);
    });

  // --verify prints HEAD after the paths; --quiet leaves only paths for an unborn HEAD.
  const resolveCaptureRepository = Effect.fn("GitVcsDriver.resolveCaptureRepository")(function* (
    cwd: string,
  ) {
    const result = yield* execute({
      operation: VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
      cwd,
      args: [
        "rev-parse",
        "--path-format=absolute",
        "--git-common-dir",
        "--git-path",
        "index",
        "--verify",
        "--quiet",
        "HEAD",
      ],
      allowNonZeroExit: true,
    });
    const headExists = result.exitCode === 0;
    const headChecked = headExists || result.exitCode === 1;
    const lines = result.stdout.split("\n");
    const [gitCommonDir = "", indexPath = ""] = lines;
    if (headChecked && lines.length === (headExists ? 4 : 3) && lines.at(-1) === "") {
      return {
        gitCommonDir: gitCommonDir.trim(),
        indexPath: indexPath.trim(),
        headExists,
      };
    }
    // Git before 2.31 echoes --path-format, and a path containing a newline spans lines.
    // Separate commands read the paths as before and report a failure the same way.
    return {
      gitCommonDir: yield* resolveGitCommonDir(cwd),
      indexPath: undefined,
      headExists: headChecked ? headExists : yield* hasHeadCommit(cwd),
    };
  });

  // Where a checkpoint is taken. Either part can change on its own: a folder is renamed, and a
  // removed worktree is made again. Encoded, because a path can hold anything.
  const checkpointFolder = (cwd: string) =>
    fileSystem.realPath(cwd).pipe(
      Effect.orElseSucceed(() => path.resolve(cwd)),
      Effect.map(encodeURIComponent),
    );
  const checkpointWorktree = (repository: {
    gitCommonDir: string;
    indexPath: string | undefined;
  }) =>
    repository.indexPath === undefined
      ? undefined
      : encodeURIComponent(
          path.relative(repository.gitCommonDir, path.dirname(repository.indexPath)),
        );

  // Git renames loose objects and refs into place without fsync by default, so
  // an unclean restart can leave 0-byte files under refs/t3/** that break every
  // later fetch and push. Checkpoint writes flush before they are published;
  // macOS defaults to writeout-only, which does not reach the disk either.
  const durableWrite = [
    "-c",
    "core.fsync=objects,reference",
    "-c",
    "core.fsyncMethod=fsync",
  ] as const;

  // A snapshot is not a Git command of the user, so writing its ref never runs their hooks.
  // A name reused as a symbolic ref must not redirect a write or deletion to another snapshot.
  const updateRef = [...HOOKS_OFF, "update-ref", "--no-deref"] as const;

  /**
   * What tells a file from what it was before, and a folder from another one in its place: a
   * folder's own times change with everything done in it. Undefined when nothing is there.
   */
  const identityOf = (file: string) =>
    fileSystem.stat(file).pipe(
      Effect.map(({ type, dev, ino, birthtime, mtime, size }) => ({
        type,
        size: Number(size),
        id: [
          dev,
          Option.getOrUndefined(ino),
          Option.getOrUndefined(birthtime)?.getTime(),
          ...(type === "File" ? [Option.getOrUndefined(mtime)?.getTime(), size] : []),
        ].join(" "),
      })),
      Effect.catch((error) =>
        error.reason._tag === "NotFound" ? Effect.undefined : Effect.fail(error),
      ),
    );
  type Seen = ReadonlyArray<{ readonly file: string; readonly id: string | undefined }>;

  /**
   * What leads Git from a folder to its repository: the folder, every place for a `.git` up to
   * the first that is there, and what that one names. Undefined when Git went another way.
   */
  const wayToRepository = Effect.fnUntraced(
    function* (cwd: string, gitDir: string, gitCommonDir: string) {
      const realCwd = yield* fileSystem.realPath(cwd);
      const way = [{ file: cwd, id: (yield* identityOf(cwd))?.id }];
      for (let folder = realCwd; ; folder = path.dirname(folder)) {
        const file = path.join(folder, ".git");
        const found = yield* identityOf(file);
        way.push({ file, id: found?.id });
        if (found?.type === "File") {
          const commondir = path.join(gitDir, "commondir");
          return {
            realCwd,
            seen: [
              ...way,
              { file: gitDir, id: (yield* identityOf(gitDir))?.id },
              { file: commondir, id: (yield* identityOf(commondir))?.id },
              { file: gitCommonDir, id: (yield* identityOf(gitCommonDir))?.id },
            ],
          };
        }
        if (found !== undefined) {
          return file === path.resolve(gitDir) ? { realCwd, seen: way } : undefined;
        }
        if (path.dirname(folder) === folder) return undefined;
      }
    },
    Effect.orElseSucceed(() => undefined),
  );

  /**
   * The snapshot refs this process wrote itself, with their files and the way to their
   * repository. While all of it is as Git left it, so is the snapshot, and no Git program has to
   * start to say so before every message to an agent.
   */
  const writtenRefs = new Map<
    string,
    { readonly cwd: string; readonly realCwd: string; readonly seen: Seen }
  >();
  const rememberWrittenRef = Effect.fnUntraced(
    function* (input: {
      readonly cwd: string;
      readonly checkpointRef: string;
      readonly commitOid: string;
      readonly gitCommonDir: string;
      readonly way: { readonly realCwd: string; readonly seen: Seen };
    }) {
      const file = path.join(input.gitCommonDir, input.checkpointRef);
      const written = yield* identityOf(file);
      // The id and the end of its line. Git may keep its refs in another form.
      if (written?.size !== input.commitOid.length + 1) return;
      writtenRefs.delete(input.checkpointRef);
      if (writtenRefs.size >= MAX_WRITTEN_REFS) {
        writtenRefs.delete(writtenRefs.keys().next().value!);
      }
      writtenRefs.set(input.checkpointRef, {
        cwd: input.cwd,
        realCwd: input.way.realCwd,
        seen: [...input.way.seen, { file, id: written.id }],
      });
    },
    (remembering) => Effect.ignore(remembering),
  );

  // A removed rule can expose a local file to git add. The live index then calls it tracked,
  // and restore would delete it before bringing the rule back. Ask Git with the old rules and
  // index, including parent rules outside a nested workspace that restore itself won't touch.
  const ignoredAtCheckpoint = Effect.fnUntraced(function* (
    operation: string,
    cwd: string,
    commit: string,
  ) {
    const base = { operation, cwd, ...RESTORE_LIST_OUTPUT };
    const prefix = (yield* execute({
      ...base,
      args: ["rev-parse", "--show-prefix"],
    })).stdout.replace(/\n$/, "");
    const rules = [":(glob,icase)**/.gitignore"];
    let parent = "";
    for (const folder of prefix.split("/")) {
      if (!folder) break;
      rules.push(`:(top,literal,icase)${parent}.gitignore`);
      parent += folder + "/";
    }
    const changes = yield* execute({
      ...base,
      args: ["diff-index", "--name-only", "--no-renames", commit, "--", ...rules],
    });
    if (!changes.stdout) {
      // Even an ignored .gitignore can override a parent rule. Include it without
      // walking unrelated ignored trees such as node_modules.
      const added = yield* execute({
        ...base,
        args: [
          "ls-files",
          "--others",
          "--exclude-standard",
          "--exclude=!.gitignore",
          "--",
          ...rules,
        ],
      });
      if (!added.stdout) return [];
    }
    const directory = yield* fileSystem
      .makeTempDirectoryScoped({
        directory: yield* resolveGitCommonDir(cwd),
        prefix: "t3-checkpoint-ignore-",
      })
      .pipe(
        Effect.mapError(
          () =>
            new VcsProcessExitError({
              operation,
              cwd,
              command: "git restore",
              exitCode: 1,
              detail: "Could not make a temporary folder to check ignored files.",
            }),
        ),
      );
    const workTree = path.join(directory, "rules");
    const scratch = {
      ...base,
      env: { ...process.env, GIT_INDEX_FILE: path.join(directory, "index") },
    };
    yield* execute({
      ...scratch,
      args: ["-c", "core.splitIndex=false", "-c", "core.sparseCheckout=false", "read-tree", commit],
    });
    const files = yield* execute({
      ...scratch,
      args: ["ls-files", "--others", "--exclude-standard", "-z", "--", "."],
    });
    if (!files.stdout) return [];
    const saved = yield* execute({
      ...scratch,
      args: ["ls-files", "-z", "--", ...rules],
    });
    if (!saved.stdout) return [];
    yield* execute({
      ...scratch,
      args: ["checkout-index", "--stdin", "-z", `--prefix=${workTree}/`],
      stdin: saved.stdout,
    });
    const start = `./${prefix}`;
    const ignored = yield* execute({
      ...scratch,
      args: [`--work-tree=${workTree}`, "check-ignore", "--no-index", "-z", "--stdin"],
      stdin: files.stdout
        .split("\0")
        .filter(Boolean)
        .map((file) => `${start}${file}\0`)
        .join(""),
      allowNonZeroExit: true,
    });
    if (ignored.exitCode !== 0 && ignored.exitCode !== 1) {
      return yield* new VcsProcessExitError({
        operation,
        cwd,
        command: "git check-ignore",
        exitCode: ignored.exitCode,
        detail: "Could not check which files the checkpoint ignored.",
      });
    }
    return ignored.stdout
      .split("\0")
      .filter(Boolean)
      .map((file) => file.slice(start.length));
  }, Effect.scoped);

  const checkpoints: VcsDriver.VcsCheckpointOps = {
    captureCheckpoint: Effect.fn("GitVcsDriver.checkpoints.captureCheckpoint")(function* (input) {
      const operation = VcsProcess.CHECKPOINT_CAPTURE_OPERATION;
      // Git rounds commit dates to seconds. A merge can start and be captured in the same second.
      const capturedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
      // core.splitIndex governs every index Git writes, so an unguarded write to the
      // scratch index can expire the sharedindex.* the real .git/index still uses.
      const indexConfig = [
        "-c",
        "core.fsmonitor=false",
        "-c",
        "sparse.expectFilesOutsideOfPatterns=false",
        // Set to true, Git refuses every file whose line ends it would change.
        "-c",
        "core.safecrlf=false",
        "-c",
        "core.splitIndex=false",
        "-c",
        "splitIndex.sharedIndexExpire=never",
      ];
      const [repository, sparseConfig] = yield* Effect.all(
        [
          resolveCaptureRepository(input.cwd),
          execute({
            operation,
            cwd: input.cwd,
            args: ["config", "--bool", "core.sparseCheckout"],
            allowNonZeroExit: true,
          }),
        ],
        { concurrency: 2 },
      );
      const { gitCommonDir, indexPath, headExists } = repository;
      const indexId = yield* crypto.randomUUIDv4().pipe(Effect.orDie);
      const tempIndexPath = path.join(gitCommonDir, `t3-checkpoint-index-${indexId}`);
      const commitEnv: NodeJS.ProcessEnv = {
        ...process.env,
        GIT_INDEX_FILE: tempIndexPath,
        GIT_AUTHOR_NAME: "SSHCode",
        GIT_AUTHOR_EMAIL: "t3code@users.noreply.github.com",
        GIT_COMMITTER_NAME: "SSHCode",
        GIT_COMMITTER_EMAIL: "t3code@users.noreply.github.com",
      };

      // Forced process termination can leave Git's private index lock behind.
      const cleanupTempIndex = Effect.forEach(
        [tempIndexPath, `${tempIndexPath}.lock`],
        (indexFile) => fileSystem.remove(indexFile, { force: true }).pipe(Effect.ignore),
        { concurrency: 2, discard: true },
      );

      yield* Effect.gen(function* () {
        let sparseCheckout = sparseConfig.stdout.trim() === "true";
        if (sparseCheckout) {
          const help = yield* execute({
            operation,
            cwd: input.cwd,
            args: ["add", "-h"],
            allowNonZeroExit: true,
          });
          sparseCheckout = /--(?:\[no-\])?sparse\b/.test(`${help.stdout}${help.stderr}`);
        }
        if (headExists) {
          const reusedIndex = yield* Effect.gen(function* () {
            const userIndexPath =
              indexPath ??
              (yield* execute({
                operation,
                cwd: input.cwd,
                args: ["rev-parse", "--path-format=absolute", "--git-path", "index"],
              })).stdout.trim();
            const { mtime } = yield* fileSystem.stat(userIndexPath);
            if (Option.isNone(mtime)) return false;
            // Stay below the source timestamp even if Date rounded up, preserving Git's racy check.
            const indexTime = Math.floor((mtime.value.getTime() - 1) / 1000);
            if (indexTime <= 0) return false;
            yield* fileSystem.copyFile(userIndexPath, tempIndexPath);
            const hasSpecialFlags = Effect.gen(function* () {
              let specialFlags = false;
              let recordStart = true;
              let skipped = false;
              let skippedRecord: number[] = [];
              const skippedPaths: string[] = [];
              yield* vcsProcess.run({
                operation,
                command: "git",
                cwd: input.cwd,
                args: [...indexConfig, "ls-files", "--full-name", "--sparse", "-v", "-z"],
                env: commitEnv,
                maxOutputBytes: 4_096,
                outputMode: "truncate",
                // Inspect every tag; retain only skipped file paths for checking sparse rules.
                onStdoutChunk: (chunk) => {
                  for (const byte of chunk) {
                    if (recordStart) skipped = byte === 83;
                    if (skipped && sparseCheckout) {
                      if (byte !== 0) skippedRecord.push(byte);
                      else {
                        if (skippedRecord.at(-1) !== 47) {
                          const name = Buffer.from(skippedRecord).subarray(2);
                          if (!NodeBuffer.isUtf8(name)) specialFlags = true;
                          else skippedPaths.push(name.toString("utf8"));
                        }
                        skippedRecord = [];
                      }
                    }
                    if (
                      recordStart &&
                      ((byte >= 97 && byte <= 122) || (!sparseCheckout && byte === 83))
                    ) {
                      specialFlags = true;
                    }
                    recordStart = byte === 0;
                  }
                },
              });
              if (skippedPaths.length > 0 && !specialFlags) {
                const selected = yield* execute({
                  operation,
                  cwd: input.cwd,
                  args: [...indexConfig, "sparse-checkout", "check-rules", "-z"],
                  stdin: skippedPaths.join("\0") + "\0",
                  env: commitEnv,
                  maxOutputBytes: 1,
                  outputMode: "truncate",
                });
                // Any selected skipped file has a manual flag, not a sparse exclusion.
                specialFlags = selected.stdout.length > 0 || selected.stdoutTruncated;
              }
              return specialFlags;
            });
            // Most turns end with nothing staged, and finding that out takes a fraction of a reset.
            const [staged, flagged] = yield* Effect.all(
              [
                execute({
                  operation,
                  cwd: input.cwd,
                  args: [
                    ...indexConfig,
                    "diff-index",
                    "--cached",
                    "--quiet",
                    "--ita-visible-in-index",
                    "--ignore-submodules=none",
                    "HEAD",
                  ],
                  env: commitEnv,
                  allowNonZeroExit: true,
                }),
                hasSpecialFlags,
              ],
              { concurrency: 2 },
            );
            let specialFlags = flagged;
            if (staged.exitCode !== 0) {
              // Retain stat data only where the copied index already matches HEAD.
              yield* execute({
                operation,
                cwd: input.cwd,
                args: [...indexConfig, "read-tree", "--reset", "HEAD"],
                env: commitEnv,
              });
              // A reset can only take such flags away.
              if (specialFlags) specialFlags = yield* hasSpecialFlags;
            }
            // The copy and read-tree both stamp the index anew: restore its racy timestamp.
            yield* fileSystem.utimes(tempIndexPath, indexTime, indexTime);
            // Sparse Git clears skip-worktree for present files. Manual flags still need a reset.
            return !specialFlags;
          }).pipe(Effect.orElseSucceed(() => false));
          if (!reusedIndex) {
            if (sparseCheckout) {
              const cone = yield* execute({
                operation,
                cwd: input.cwd,
                args: ["config", "--bool", "core.sparseCheckoutCone"],
                allowNonZeroExit: true,
              });
              // Rebuilding a non-cone index loses exclusions; do not publish false deletions.
              if (cone.stdout.trim() !== "true") {
                return yield* new VcsProcessExitError({
                  operation,
                  command: "git read-tree",
                  cwd: input.cwd,
                  exitCode: 1,
                  detail: "Cannot rebuild a checkpoint index for non-cone sparse checkout.",
                });
              }
            }
            yield* cleanupTempIndex;
            yield* execute({
              operation,
              cwd: input.cwd,
              // A fresh sparse index represents excluded directories without marking them deleted.
              args: sparseCheckout
                ? [...indexConfig, "-c", "index.sparse=true", "read-tree", "--reset", "HEAD"]
                : [...indexConfig, "read-tree", "HEAD"],
              env: commitEnv,
            });
          }
        }

        const stageFiles = (exclusions: ReadonlyArray<string>) =>
          execute({
            operation,
            cwd: input.cwd,
            // Preserve absent skipped entries, but capture present nonignored files outside the cone.
            args: [
              ...indexConfig,
              ...durableWrite,
              "add",
              ...(sparseCheckout ? ["--sparse"] : []),
              ...(input.skipUnreadable ? ["--ignore-errors"] : []),
              "-A",
              "--",
              ".",
              ...exclusions,
            ],
            env: commitEnv,
          });
        yield* stageFiles([]).pipe(
          Effect.catchTags({
            VcsProcessExitError: (error) =>
              Effect.gen(function* () {
                // 1 says that some files were left out and the others are staged.
                if (input.skipUnreadable && error.exitCode === 1) return;
                // It also stands for a folder that its repository ignores. The committed files in it
                // are staged then, and no other could be.
                if (error.exitCode === 1) {
                  const ignored = yield* execute({
                    operation,
                    cwd: input.cwd,
                    args: ["check-ignore", "--no-index", "--quiet", "--", "."],
                    allowNonZeroExit: true,
                  });
                  if (ignored.exitCode === 0) {
                    const committed = yield* execute({
                      operation,
                      cwd: input.cwd,
                      args: ["ls-files", "--cached", "--", "."],
                      maxOutputBytes: 1,
                      outputMode: "truncate",
                    });
                    if (committed.stdout.length > 0 || committed.stdoutTruncated) return;
                    return yield* new VcsUnsupportedOperationError({
                      operation,
                      kind: "git",
                      detail: "Git ignores this folder, so its files cannot be restored.",
                    });
                  }
                }
                // Git cannot stage an embedded repository until it has a commit. Discover these
                // only after staging fails so ordinary checkpoints do not need another file scan.
                const untracked = yield* execute({
                  operation,
                  cwd: input.cwd,
                  args: ["ls-files", "--others", "--exclude-standard", "-z", "--", "."],
                  env: commitEnv,
                  maxOutputBytes: WORKSPACE_FILES_MAX_OUTPUT_BYTES,
                });
                if (untracked.stdoutTruncated) return yield* error;
                const candidates = splitNullSeparatedGitStdoutPaths(untracked).filter((entry) =>
                  entry.endsWith("/"),
                );
                // Refuse excessive recovery work before probing any nested repositories.
                if (candidates.length > CHECKPOINT_RECOVERY_MAX_CANDIDATES) return yield* error;
                // Discover each child's repository instead of inheriting the server's Git bindings.
                const nestedRepoEnv: NodeJS.ProcessEnv = {
                  ...process.env,
                  GIT_DIR: undefined,
                  GIT_WORK_TREE: undefined,
                  GIT_COMMON_DIR: undefined,
                  GIT_INDEX_FILE: undefined,
                  GIT_OBJECT_DIRECTORY: undefined,
                  GIT_ALTERNATE_OBJECT_DIRECTORIES: undefined,
                };
                const exclusions: Array<string> = [];
                for (const entry of candidates) {
                  const nestedCwd = path.join(input.cwd, entry);
                  if (
                    (yield* fileSystem
                      .exists(path.join(nestedCwd, ".git"))
                      .pipe(Effect.mapError(() => error))) &&
                    !(yield* hasHeadCommit(nestedCwd, nestedRepoEnv))
                  ) {
                    exclusions.push(`:(exclude,literal)${entry}`);
                  }
                }
                if (exclusions.length === 0) return yield* error;
                return yield* stageFiles(exclusions);
              }).pipe(
                // One budget covers discovery, queued Git admission, probes, and the staging retry.
                Effect.timeoutOrElse({
                  duration: CHECKPOINT_RECOVERY_TIMEOUT,
                  orElse: () => Effect.fail(error),
                }),
              ),
          }),
        );

        const writeTreeResult = yield* execute({
          operation,
          cwd: input.cwd,
          args: [...indexConfig, ...durableWrite, "write-tree"],
          env: commitEnv,
        });
        const treeOid = writeTreeResult.stdout.trim();
        if (treeOid.length === 0) {
          return yield* new VcsProcessExitError({
            operation,
            command: "git write-tree",
            cwd: input.cwd,
            exitCode: 0,
            detail: "git write-tree returned an empty tree oid.",
          });
        }

        const message = `sshcode checkpoint ref=${input.checkpointRef}`;
        // HEAD is the parent so listAuthoredPaths can see how HEAD moved between checkpoints.
        const commitTreeResult = yield* execute({
          operation,
          cwd: input.cwd,
          args: [
            ...durableWrite,
            "commit-tree",
            treeOid,
            ...(headExists ? ["-p", "HEAD"] : []),
            "-m",
            message,
            "-m",
            `folder=${yield* checkpointFolder(input.cwd)}\nworktree=${checkpointWorktree(repository) ?? "?"}\ncapturedAtMs=${capturedAtMs}`,
          ],
          env: commitEnv,
        });
        const commitOid = commitTreeResult.stdout.trim();
        if (commitOid.length === 0) {
          return yield* new VcsProcessExitError({
            operation,
            command: "git commit-tree",
            cwd: input.cwd,
            exitCode: 0,
            detail: "git commit-tree returned an empty commit oid.",
          });
        }

        const additionalRefs = input.additionalRefs ?? [];
        const updateRefs = execute(
          additionalRefs.length === 0
            ? {
                operation,
                cwd: input.cwd,
                args: [...durableWrite, ...updateRef, input.checkpointRef, commitOid],
              }
            : {
                operation,
                cwd: input.cwd,
                // One transaction: Git locks every ref before it changes the first.
                args: [...durableWrite, ...updateRef, "--stdin"],
                stdin: [input.checkpointRef, ...additionalRefs]
                  .map((checkpointRef) => `update ${checkpointRef} ${commitOid}\n`)
                  .join(""),
              },
        );
        const [, way] = yield* Effect.all(
          [
            updateRefs,
            indexPath === undefined
              ? Effect.undefined
              : wayToRepository(input.cwd, path.dirname(indexPath), gitCommonDir),
          ],
          { concurrency: 2 },
        );
        if (way === undefined) return;
        yield* Effect.forEach(
          [input.checkpointRef, ...additionalRefs],
          (checkpointRef) =>
            rememberWrittenRef({ cwd: input.cwd, checkpointRef, commitOid, gitCommonDir, way }),
          { concurrency: "unbounded", discard: true },
        );
      }).pipe(Effect.ensuring(cleanupTempIndex));
    }),

    hasCheckpointRef: Effect.fnUntraced(function* (input) {
      const written = writtenRefs.get(input.checkpointRef);
      if (written?.cwd === input.cwd) {
        const isUnchanged = yield* Effect.all(
          [
            fileSystem.realPath(input.cwd).pipe(Effect.map((now) => now === written.realCwd)),
            Effect.forEach(
              written.seen,
              ({ file, id }) => Effect.map(identityOf(file), (now) => now?.id === id),
              { concurrency: "unbounded" },
            ).pipe(Effect.map((unchanged) => unchanged.every(Boolean))),
          ],
          { concurrency: 2 },
        ).pipe(
          Effect.map(([sameReal, sameSeen]) => sameReal && sameSeen),
          Effect.orElseSucceed(() => false),
        );
        if (isUnchanged) return true;
        // Git also keeps refs elsewhere, so it is asked, from now on every time.
        if (writtenRefs.get(input.checkpointRef) === written) {
          writtenRefs.delete(input.checkpointRef);
        }
      }
      return (yield* resolveCheckpointCommit(input.cwd, input.checkpointRef)) !== null;
    }),

    fromAnotherFolder: Effect.fn("GitVcsDriver.checkpoints.fromAnotherFolder")(function* (input) {
      const { exitCode, stdout } = yield* execute({
        operation: "GitVcsDriver.checkpoints.fromAnotherFolder",
        cwd: input.cwd,
        args: ["log", "--no-walk", "--format=%b", `${input.checkpointRef}^{commit}`],
        allowNonZeroExit: true,
      });
      const taken = /^folder=(.+)\nworktree=(.*)$/m.exec(stdout);
      if (exitCode !== 0 || taken === null) return false;
      if (taken[1] === (yield* checkpointFolder(input.cwd)) || taken[2] === "?") return false;
      const worktree = checkpointWorktree(yield* resolveCaptureRepository(input.cwd));
      return worktree !== undefined && worktree !== taken[2];
    }),

    checkpointFolders: Effect.fn("GitVcsDriver.checkpoints.checkpointFolders")(function* ({
      cwd,
      checkpointRefs,
    }) {
      const { stdout } = yield* execute({
        operation: "GitVcsDriver.checkpoints.checkpointFolders",
        cwd,
        args: ["cat-file", "--batch=%(objectsize)", "--buffer"],
        stdin: checkpointRefs.map((ref) => `${ref}^{commit}\n`).join(""),
        ...RESTORE_LIST_OUTPUT,
      });
      // Each answer is either "<ref> missing" or the byte count followed by that commit.
      const folders = new Map<string, { folder: string; worktree: string } | null>();
      const bytes = Buffer.from(stdout);
      let offset = 0;
      for (const ref of checkpointRefs) {
        const end = bytes.indexOf(10, offset);
        if (end < 0) break;
        const size = Number(bytes.toString("utf8", offset, end));
        offset = end + 1;
        if (!Number.isFinite(size)) continue;
        const taken = /^folder=(.+)\nworktree=(.*)$/m.exec(
          bytes.toString("utf8", offset, offset + size),
        );
        folders.set(ref, taken ? { folder: taken[1]!, worktree: taken[2]! } : null);
        offset += size + 1;
      }
      return folders;
    }),

    missingCheckpointRefs: (input) =>
      execute({
        operation: "GitVcsDriver.checkpoints.missingCheckpointRefs",
        cwd: input.cwd,
        args: ["cat-file", "--batch-check"],
        stdin: input.checkpointRefs.map((checkpointRef) => `${checkpointRef}^{commit}\n`).join(""),
      }).pipe(
        Effect.map(({ stdout }) => {
          // One line per ref, in order: "<oid> commit <size>", or "<ref> missing".
          const answers = stdout.split("\n");
          return input.checkpointRefs.filter(
            (_, index) => !/^[0-9a-f]+ commit /.test(answers[index] ?? ""),
          );
        }),
      ),

    restoreCheckpoint: Effect.fn("GitVcsDriver.checkpoints.restoreCheckpoint")(function* (input) {
      const operation = "GitVcsDriver.checkpoints.restoreCheckpoint";

      let commitOid = yield* resolveCheckpointCommit(input.cwd, input.checkpointRef);

      if (!commitOid && input.fallbackToHead === true) {
        commitOid = yield* resolveHeadCommit(input.cwd);
      }

      if (!commitOid) {
        return false;
      }

      const previouslyIgnored = yield* ignoredAtCheckpoint(operation, input.cwd, commitOid);
      const headExists = yield* hasHeadCommit(input.cwd);
      // A person can have Git overlook a file, such as one with settings of their own. Git leaves
      // some of these as they are, and takes the mark off the others, so that the next commit
      // would hold them. In a sparse checkout Git itself marks the files that are not there.
      const marked = yield* execute({
        operation,
        cwd: input.cwd,
        args: ["ls-files", "--cached", "-v", "-z", "--", "."],
        ...RESTORE_LIST_OUTPUT,
      });
      const entries = marked.stdout.split("\0").filter((entry) => /^[Sa-z] /.test(entry));
      const assumed = entries
        .filter((entry) => /^[a-z]/.test(entry))
        .map((entry) => entry.slice(2));
      let skipped = entries.filter((entry) => /^s/i.test(entry)).map((entry) => entry.slice(2));
      let outsideSparse: ReadonlyArray<string> = [];
      if (skipped.length > 0) {
        const sparse = yield* execute({
          operation,
          cwd: input.cwd,
          args: ["config", "--bool", "core.sparseCheckout"],
          allowNonZeroExit: true,
        });
        if (sparse.stdout.trim() === "true") {
          outsideSparse = skipped;
          skipped = [];
        }
      }
      const mark = (option: string, files: ReadonlyArray<string>) =>
        files.length === 0
          ? Effect.void
          : execute({
              operation,
              cwd: input.cwd,
              args: ["update-index", option, "-z", "--stdin"],
              stdin: files.map((file) => `${file}\0`).join(""),
            });
      if (assumed.length > 0 || skipped.length > 0) {
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            const listed = yield* execute({
              operation,
              cwd: input.cwd,
              args: ["ls-files", "--cached", "-z", "--", "."],
              ...RESTORE_LIST_OUTPUT,
            });
            const tracked = new Set(listed.stdout.split("\0"));
            const stillTracked = (file: string) => tracked.has(file);
            yield* mark("--assume-unchanged", assumed.filter(stillTracked));
            yield* mark("--skip-worktree", skipped.filter(stillTracked));
          }).pipe(Effect.ignore),
        );
        yield* mark("--no-skip-worktree", skipped);
      }
      // A file staged past .gitignore is in no checkpoint either, not even in the one taken before
      // a rewind, and Git would delete it as tracked. Unstaged, it is ignored like any other. One
      // that is committed as well is in the checkpoints.
      const stagedPastIgnore = yield* execute({
        operation,
        cwd: input.cwd,
        args: ["ls-files", "--cached", "--ignored", "--exclude-standard", "-z", "--", "."],
        ...RESTORE_LIST_OUTPUT,
      });
      let pastIgnore = stagedPastIgnore.stdout.split("\0").filter(Boolean);
      if (pastIgnore.length > 0 && headExists) {
        const added = yield* execute({
          operation,
          cwd: input.cwd,
          args: [
            "diff-index",
            "--cached",
            "--ita-visible-in-index",
            "--no-renames",
            "--diff-filter=A",
            "--name-only",
            "--relative",
            "-z",
            "HEAD",
            "--",
            ".",
          ],
          ...RESTORE_LIST_OUTPUT,
        });
        const uncommitted = new Set(added.stdout.split("\0"));
        pastIgnore = pastIgnore.filter((file) => uncommitted.has(file));
      }
      // Git restores nothing while a file with a merge conflict is not in the checkpoint.
      const conflicts = yield* execute({
        operation,
        cwd: input.cwd,
        args: ["ls-files", "--unmerged", "-z", "--", "."],
        ...RESTORE_LIST_OUTPUT,
      });
      const conflicted = conflicts.stdout
        .split("\0")
        .filter(Boolean)
        .map((entry) => entry.slice(entry.indexOf("\t") + 1));
      const unstaged = [...new Set([...pastIgnore, ...conflicted])];
      if (unstaged.length > 0) {
        yield* execute({
          operation,
          cwd: input.cwd,
          args: ["reset", "--quiet", "--pathspec-from-file=-", "--pathspec-file-nul"],
          stdin: unstaged.map((file) => `:(literal)${file}`).join("\0"),
        });
      }

      const tracked = yield* execute({
        operation,
        cwd: input.cwd,
        args: ["ls-files", "--cached", `--with-tree=${commitOid}`, "-z", "--", "."],
        ...RESTORE_LIST_OUTPUT,
      });
      const trackedPaths = tracked.stdout.split("\0").filter(Boolean);

      // No checkpoint holds an ignored file, so a restore neither overwrites nor deletes one. The
      // checkpoint's own rules may not ignore it: a turn can have added it to .gitignore since.
      const ignored = yield* execute({
        operation,
        cwd: input.cwd,
        args: [
          "ls-files",
          "--others",
          "--ignored",
          "--exclude-standard",
          "--directory",
          "-z",
          "--",
          ".",
        ],
        ...RESTORE_LIST_OUTPUT,
      });
      // A folder ignored as a whole is listed as "folder/".
      const ignoredPaths = [...ignored.stdout.split("\0").filter(Boolean), ...previouslyIgnored];
      const ignoredEntries = new Set(ignoredPaths);
      // Every folder with an ignored file in it. The checkpoint may have a file of that name.
      const foldersOfIgnored = new Set<string>();
      for (const entry of ignoredPaths) {
        let slash = entry.lastIndexOf("/");
        while (slash > 0 && !foldersOfIgnored.has(entry.slice(0, slash))) {
          foldersOfIgnored.add(entry.slice(0, slash));
          slash = entry.lastIndexOf("/", slash - 1);
        }
      }
      const keptPaths: Array<string> = [];
      if (ignoredPaths.length > 0) {
        // A link to an offline file or folder still occupies its name. Follow no links
        // inside an ignored folder, and restore only what is definitely missing.
        const occupied = (folder: string, rest: string) =>
          Effect.promise(async () => {
            let current = path.join(input.cwd, folder);
            try {
              for (const name of rest.split("/")) {
                current = path.join(current, name);
                if (!(await NodeFSP.lstat(current)).isDirectory()) return true;
              }
              return true;
            } catch (error) {
              return !(error instanceof Error && "code" in error && error.code === "ENOENT");
            }
          });
        for (const file of trackedPaths) {
          let keep = ignoredEntries.has(file) || foldersOfIgnored.has(file);
          for (
            let slash = file.indexOf("/");
            !keep && slash !== -1;
            slash = file.indexOf("/", slash + 1)
          ) {
            // Git would replace an ignored file with a directory to restore any of its children.
            if (ignoredEntries.has(file.slice(0, slash))) keep = true;
            else if (ignoredEntries.has(file.slice(0, slash + 1))) {
              keep = yield* occupied(file.slice(0, slash), file.slice(slash + 1));
              break;
            }
          }
          if (keep) keptPaths.push(file);
        }
      }
      // With no first commit, a path reset uses the empty tree and leaves the files untracked.
      const unstage = execute({
        operation,
        cwd: input.cwd,
        args: ["reset", "--quiet", "--", "."],
      }).pipe(Effect.asVoid);
      // Git stages what it restores. A restore that ends early must not leave it staged either.
      yield* Effect.addFinalizer((exit) =>
        Exit.isFailure(exit) ? Effect.ignore(unstage) : Effect.void,
      );
      // git restore's pathspec must match something. An empty index and checkpoint have nothing for
      // it, and neither has a sparse checkout that leaves out every file.
      const unmatched = new Set([...keptPaths, ...outsideSparse]);
      const restoredPaths = trackedPaths.filter((file) => !unmatched.has(file));
      const caseKeys = new Map<string, string>();
      let hasCaseCollision = false;
      for (const file of restoredPaths) {
        const key = file.normalize("NFD").toLowerCase();
        const previous = caseKeys.get(key);
        if (previous !== undefined && previous !== file) {
          hasCaseCollision = true;
          break;
        }
        caseKeys.set(key, file);
      }
      if (restoredPaths.length > 0) {
        yield* execute({
          operation,
          cwd: input.cwd,
          args: [
            "restore",
            // No checkpoint holds work inside a submodule, so nothing could bring it back.
            "--no-recurse-submodules",
            "--source",
            commitOid,
            "--worktree",
            "--staged",
            "--pathspec-from-file=-",
            "--pathspec-file-nul",
          ],
          stdin: [".", ...keptPaths.map((file) => `:(exclude,literal)${file}`)].join("\0"),
        });
      }
      // Restoring away the last tracked file can remove a nested workspace directory.
      const recreateWorkspace = fileSystem.makeDirectory(input.cwd, { recursive: true }).pipe(
        Effect.mapError(
          (cause) =>
            new VcsProcessExitError({
              operation,
              command: "git restore",
              cwd: input.cwd,
              exitCode: 0,
              detail: `Could not recreate the checkpoint workspace: ${cause.message}`,
            }),
        ),
      );
      yield* recreateWorkspace;
      // On a case-insensitive disk, git restore processes paths in ASCII order: writing "Foo"
      // and then unlinking the old "foo" deletes the file it just wrote. Re-checkout any
      // restored paths now missing on disk once the old spellings are gone from the index.
      if (hasCaseCollision) {
        const deleted = yield* execute({
          operation,
          cwd: input.cwd,
          args: ["ls-files", "--deleted", "-z", "--", "."],
          ...RESTORE_LIST_OUTPUT,
        });
        const missing = deleted.stdout
          .split("\0")
          .filter((file) => file.length > 0 && !unmatched.has(file));
        if (missing.length > 0) {
          yield* execute({
            operation,
            cwd: input.cwd,
            args: [
              "restore",
              "--no-recurse-submodules",
              "--source",
              commitOid,
              "--worktree",
              "--pathspec-from-file=-",
              "--pathspec-file-nul",
            ],
            stdin: missing.map((file) => `:(literal)${file}`).join("\0"),
          });
        }
      }
      // Where the workspace is in its repository: "" at the top, else "folder/".
      const workspacePrefix = execute({
        operation,
        cwd: input.cwd,
        args: ["rev-parse", "--show-prefix"],
      }).pipe(Effect.map((shown) => shown.stdout.replace(/\n$/, "")));
      let unprotected: ReadonlyArray<string> = [];
      let prefix = "";
      if (ignoredPaths.length > 0) {
        const stillIgnored = yield* execute({
          operation,
          cwd: input.cwd,
          args: ["check-ignore", "--no-index", "-z", "--stdin"],
          // Git takes a leading ":" for one of its own signs.
          stdin: ignoredPaths.map((entry) => `./${entry}\0`).join(""),
          allowNonZeroExit: true,
          ...RESTORE_LIST_OUTPUT,
        });
        // 1 says that none of them is ignored any more.
        if (stillIgnored.exitCode !== 0 && stillIgnored.exitCode !== 1) {
          return yield* new VcsProcessExitError({
            operation,
            command: "git check-ignore",
            cwd: input.cwd,
            exitCode: stillIgnored.exitCode,
            detail: stillIgnored.stderr.trim() || "Could not check the ignored files.",
          });
        }
        const still = new Set(stillIgnored.stdout.split("\0"));
        unprotected = ignoredPaths.filter((entry) => !still.has(`./${entry}`));
        if (unprotected.length > 0) prefix = yield* workspacePrefix;
      }
      const cleaned = yield* execute({
        operation,
        cwd: input.cwd,
        args: [
          "-c",
          "core.quotePath=false",
          "clean",
          "-fd",
          // Ignore patterns, read from the top of the repository.
          ...unprotected.flatMap((entry) => [
            "-e",
            `/${prefix}${entry}`.replace(/[\\*?[\]]| (?=\/?$)/g, "\\$&"),
          ]),
          "--",
          ".",
        ],
        allowNonZeroExit: true,
      });
      if (cleaned.exitCode !== 0) {
        // Git can remove every child, then fail trying to remove './' itself.
        const emptiedWorkspace =
          cleaned.exitCode === 1 &&
          /^warning: failed to remove \.\/: [^\n]+$/.test(cleaned.stderr.trim()) &&
          (yield* fileSystem.readDirectory(input.cwd).pipe(
            Effect.map((entries) => entries.length === 0),
            Effect.orElseSucceed(() => false),
          ));
        // A folder that only another user may open, such as a database's, is in no checkpoint. Git
        // names it from the top of the repository first, then from the workspace.
        const closed = new Set(
          Array.from(
            cleaned.stderr.matchAll(/^warning: could not open directory '(.+)\/': /gm),
            (match) => match[1],
          ),
        );
        const left = Array.from(
          cleaned.stderr.matchAll(/^warning: failed to remove (.+?)\/?: [^:\n]+$/gm),
          (match) => match[1],
        );
        const top = closed.size > 0 ? yield* workspacePrefix : "";
        const onlyClosedLeft =
          cleaned.exitCode === 1 &&
          !cleaned.stderrTruncated &&
          left.length > 0 &&
          left.every((folder) => closed.has(`${top}${folder}`));
        if (!emptiedWorkspace && !onlyClosedLeft)
          return yield* new VcsProcessExitError({
            operation,
            command: "git clean",
            cwd: input.cwd,
            exitCode: cleaned.exitCode,
            detail: cleaned.stderr.trim() || "Could not clean the checkpoint workspace.",
          });
      }
      // On Windows the same clean can remove './' and exit 0.
      yield* recreateWorkspace;

      yield* unstage;

      // A merge begun since the checkpoint goes with its changes. Left open, the next commit would
      // stand for that merge without them, and Git would never offer them again.
      const mergeHead = yield* execute({
        operation,
        cwd: input.cwd,
        args: ["rev-parse", "--git-path", "MERGE_HEAD"],
      });
      const mergeStarted = yield* fileSystem
        .stat(path.resolve(input.cwd, mergeHead.stdout.replace(/\n$/, "")))
        .pipe(
          Effect.map(({ mtime }) => Option.getOrNull(mtime)),
          Effect.orElseSucceed(() => null),
        );
      if (mergeStarted !== null) {
        const taken = yield* execute({
          operation,
          cwd: input.cwd,
          args: ["show", "--no-patch", "--format=%ct%n%b", commitOid],
        });
        const precise = /^capturedAtMs=(\d+)$/m.exec(taken.stdout);
        const newer = precise
          ? mergeStarted.getTime() > Number(precise[1])
          : Math.floor(mergeStarted.getTime() / 1000) >= Number(taken.stdout.split("\n", 1)[0]);
        if (newer) {
          yield* execute({ operation, cwd: input.cwd, args: ["merge", "--quit"] });
        }
      }

      return true;
    }, Effect.scoped),

    diffCheckpoints: Effect.fn("GitVcsDriver.checkpoints.diffCheckpoints")(function* (input) {
      const operation = "GitVcsDriver.checkpoints.diffCheckpoints";
      if (input.filePaths?.length === 0) return "";
      yield* Effect.annotateCurrentSpan({
        "checkpoint.cwd": input.cwd,
        "checkpoint.from_ref": input.fromCheckpointRef,
        "checkpoint.to_ref": input.toCheckpointRef,
        "checkpoint.ignore_whitespace": input.ignoreWhitespace,
        "checkpoint.format": input.format ?? "patch",
        "checkpoint.fallback_from_to_head": input.fallbackFromToHead,
      });

      let fromRevision: string = input.fromCheckpointRef;
      if (input.fallbackFromToHead === true) {
        const resolvedFromCommit = yield* resolveCheckpointCommit(
          input.cwd,
          input.fromCheckpointRef,
        );
        if (resolvedFromCommit) {
          fromRevision = resolvedFromCommit;
        } else {
          const headCommit = yield* resolveHeadCommit(input.cwd);
          if (!headCommit) {
            return yield* new VcsProcessExitError({
              operation,
              command: "git diff",
              cwd: input.cwd,
              exitCode: 1,
              detail: "The saved state of these files is gone, so their changes cannot be shown.",
            });
          }
          fromRevision = headCommit;
        }
      }

      const result = yield* execute({
        operation,
        cwd: input.cwd,
        args: [
          // A person can have Git leave out the space that says a blank line is unchanged. The
          // viewer then skips the line, and every line number below it is wrong.
          "-c",
          "diff.suppressBlankEmpty=false",
          "diff",
          ...(input.format === "numstat" ? ["--numstat", "-z"] : ["--patch"]),
          // A patch within the output budget cannot contain more lines than bytes.
          ...(input.fullContext ? [`--unified=${CHECKPOINT_DIFF_MAX_OUTPUT_BYTES}`] : []),
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          ...PATCH_RENDER_PREFIX_ARGS,
          ...(input.ignoreWhitespace ? ["--ignore-all-space"] : []),
          `${fromRevision}^{commit}`,
          `${input.toCheckpointRef}^{commit}`,
          // Paths are repository-relative, while cwd can be a subdirectory.
          ...(input.filePaths
            ? ["--", ...input.filePaths.map((file) => `:(top,literal)${file}`)]
            : []),
        ],
        allowNonZeroExit: true,
        maxOutputBytes: CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
        outputMode: input.format === "numstat" ? "error" : "truncate",
      });

      if (result.exitCode !== 0) {
        return yield* new VcsProcessExitError({
          operation,
          command: "git diff",
          cwd: input.cwd,
          exitCode: result.exitCode,
          detail:
            result.stderr.trim() ||
            "The saved state of these files is gone, so their changes cannot be shown.",
        });
      }

      return result.stdout;
    }),

    listAuthoredPaths: Effect.fn("GitVcsDriver.checkpoints.listAuthoredPaths")(function* (input) {
      const operation = "GitVcsDriver.checkpoints.listAuthoredPaths";
      const heads = yield* execute({
        operation,
        cwd: input.cwd,
        args: [
          "log",
          "--no-walk=unsorted",
          "--format=%P %ct",
          `${input.fromCheckpointRef}^{commit}`,
          `${input.toCheckpointRef}^{commit}`,
        ],
      });
      // Each line is "<parent> <committer time>". The parent is the HEAD at capture.
      const [fromLine = "", toLine = ""] = heads.stdout.trimEnd().split("\n");
      const [startHead = "", capturedAt = ""] = fromLine.split(" ");
      const [endHead = ""] = toLine.split(" ");
      if (startHead === "" || endHead === "" || startHead === endHead) {
        return null;
      }

      // Set to show signatures, Git writes one before the first path of each signed commit.
      const listPaths = (args: ReadonlyArray<string>, stdin?: string) =>
        execute({
          operation,
          cwd: input.cwd,
          args: [...args, "--name-only", "-z", "--no-relative", "--no-renames", "--no-ext-diff"],
          ...(stdin === undefined ? {} : { stdin }),
          maxOutputBytes: CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
          outputMode: "error",
        }).pipe(Effect.map((result) => result.stdout.split("\0")));
      const listLines = (args: ReadonlyArray<string>, stdin?: string) =>
        execute({
          operation,
          cwd: input.cwd,
          args,
          ...(stdin === undefined ? {} : { stdin }),
          maxOutputBytes: CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
          outputMode: "error",
        }).pipe(Effect.map((result) => result.stdout.split("\n").filter((line) => line !== "")));

      // Commits that a fetch brought in since the checkpoint and that no worktree of this
      // repository made. `--all` reads the HEAD history of every worktree too, and with
      // `--walk-reflogs` `--since` goes by the time of the entry, not of the commit.
      const listImportedCommits = Effect.gen(function* () {
        const entries = (yield* listLines([
          "log",
          "--no-show-signature",
          "--walk-reflogs",
          "--all",
          `--since=@${capturedAt}`,
          "--format=%H %gD %gs",
        ])).map((line) => {
          const [commit = "", ref = "", ...subject] = line.split(" ");
          return {
            commit,
            remote: ref.startsWith("refs/remotes/"),
            subject: subject.join(" "),
          };
        });
        // A push only records commits that were here already.
        const fetchedTips = new Set(
          entries
            .filter((entry) => entry.remote && entry.subject !== "update by push")
            .map((entry) => entry.commit),
        );
        if (fetchedTips.size === 0) return fetchedTips;
        // A fetch can also bring back a commit that was made here and pushed.
        const madeHere = new Set(
          entries
            .filter((entry) => !entry.remote && !REF_MOVE_REFLOG_SUBJECT.test(entry.subject))
            .map((entry) => entry.commit),
        );
        const fetched = yield* listLines(
          ["rev-list", `--since=@${capturedAt}`, "--stdin"],
          `${[...fetchedTips, `^${startHead}`].join("\n")}\n`,
        );
        return new Set(fetched.filter((commit) => !madeHere.has(commit)));
      });
      const listOwnCommitPaths = Effect.gen(function* () {
        const recent = yield* listLines([
          "rev-list",
          `--since=@${capturedAt}`,
          `${startHead}..${endHead}`,
        ]);
        if (recent.length === 0) return [];
        // Where the histories cannot be read, every recent commit counts as the turn's own.
        const imported = yield* listImportedCommits.pipe(
          Effect.orElseSucceed(() => new Set<string>()),
        );
        const own = recent.filter((commit) => !imported.has(commit));
        if (own.length === 0) return [];
        return yield* listPaths(
          [
            "log",
            "--no-show-signature",
            "--no-walk=unsorted",
            "--stdin",
            "--format=",
            "--diff-merges=remerge",
          ],
          `${own.join("\n")}\n`,
        );
      });
      // Remerge diff lists a merge's paths only where the result differs from Git's
      // automatic merge, so a merge keeps its conflict fixes and drops clean upstream changes.
      const pathLists = yield* Effect.all(
        [
          listPaths(["diff", startHead, `${input.fromCheckpointRef}^{commit}`]),
          listPaths(["diff", endHead, `${input.toCheckpointRef}^{commit}`]),
          listPaths([
            "log",
            "--no-show-signature",
            "--format=",
            "--diff-merges=remerge",
            `${endHead}..${startHead}`,
          ]),
          listOwnCommitPaths,
        ],
        { concurrency: "unbounded" },
      );
      return new Set(pathLists.flat().filter((path) => path.length > 0));
    }),

    // A ref that does not exist counts as deleted. One that is locked fails: the next turn would
    // take it for the state it starts from.
    deleteCheckpointRefs: Effect.fn("GitVcsDriver.checkpoints.deleteCheckpointRefs")(
      function* (input) {
        if (input.checkpointRefs.length === 0) return;
        for (const checkpointRef of input.checkpointRefs) writtenRefs.delete(checkpointRef);
        yield* execute({
          operation: "GitVcsDriver.checkpoints.deleteCheckpointRefs",
          cwd: input.cwd,
          args: [...updateRef, "--stdin"],
          stdin: input.checkpointRefs.map((checkpointRef) => `delete ${checkpointRef}\n`).join(""),
        });
      },
    ),
  };

  return {
    capabilities,
    execute,
    checkpoints,
    detectRepository,
    isInsideWorkTree,
    listWorkspaceFiles,
    listRemotes,
    filterIgnoredPaths,
    initRepository,
  };
});

export const makeVcsDriver = Effect.gen(function* () {
  const driver = yield* makeVcsDriverShape();
  return VcsDriver.VcsDriver.of(driver);
});

export const make = Effect.gen(function* () {
  const git = yield* makeGitVcsDriverCore();
  return GitVcsDriver.of(git);
});

export const layerVcs = Layer.effect(VcsDriver.VcsDriver, makeVcsDriver);
export const layer = Layer.effect(GitVcsDriver, make);
