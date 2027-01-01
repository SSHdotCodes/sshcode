// @effect-diagnostics-next-line nodeBuiltinImport:off -- FileSystem lacks synchronous link/open/rename for atomic index.lock swaps.
import * as NodeFS from "node:fs";
import * as ParentEditsSnapshot from "../git/ParentEditsSnapshot.ts";
import { switchLosesUnfinishedWork, unfinishedWorkMarks } from "../git/unfinishedGitWork.ts";
import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Struct from "effect/Struct";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  GitCommandError,
  type GitCommandFailureReason,
  T3_PROJECT_FILE_NAME,
  trimAsciiWhitespace,
  type ReviewDiffFileContentsInput,
  type ReviewDiffPreviewInput,
  type ReviewDiffFileStat,
  type ReviewDiffPreviewSource,
  type VcsRef,
} from "@t3tools/contracts";
import {
  dedupeRemoteBranchesWithLocalMatches,
  normalizeGitRemoteUrl,
  sanitizeBranchFragment,
} from "@t3tools/shared/git";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compactTraceAttributes } from "@t3tools/shared/observability";
import { decodeJsonResult } from "@t3tools/shared/schemaJson";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import { resolveProjectFileBackedSetting } from "@t3tools/shared/projectSettings";
import { gitCommandDuration, gitCommandsTotal, withMetrics } from "../observability/Metrics.ts";
import { collapseBinaryFormatPatches, OUTPUT_TRUNCATED_MARKER } from "./binaryFormatDiff.ts";
import { englishGitMessages } from "./gitLocale.ts";
import { branchNameFromHeadRef } from "./gitRefs.ts";
import { STOPPED_AT_REPACK } from "./gitRepack.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import * as MergeConflicts from "./mergeConflicts.ts";
import * as ReviewFileStats from "./reviewFileStats.ts";
import {
  isPrivateWorktree,
  macWorktreeCacheArgs,
  realWorktreesDirectory,
  resolveWorktreesDirectory,
} from "../worktreesDirectory.ts";
import {
  parseConfiguredRemoteUrls,
  parseRemoteFetchUrls,
  parseRemoteNames,
  parseRemoteNamesInGitOrder,
  parseRemoteRefWithRemoteNames,
} from "../git/remoteRefs.ts";
import * as ServerConfig from "../config.ts";
import { FolderStays, prepareCheckoutRemoval } from "../workspace/folderRemoval.ts";
import { writeProgramInput } from "../process/programInput.ts";
import { resolveDeepestRealPath } from "../workspace/WorkspaceScope.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
const gitProcesses = Semaphore.makeUnsafe(8);
// Bound both the number of writers and each checkout's worker pool on macOS.
const macWorktreeAdds = Semaphore.makeUnsafe(2);
// `git worktree add` checks out the full tree, so on large repositories it can
// take well beyond the default 30s (e.g. a 375k-file repo takes ~40s on an idle
// machine). Give it generous headroom while still bounding a genuinely hung git.
const WORKTREE_ADD_TIMEOUT_MS = 300_000;
// A checkout, merge or reset that is stopped halfway leaves some files of each commit behind, so
// these only end early when they hang.
const WRITE_FILES_TIMEOUT_MS = WORKTREE_ADD_TIMEOUT_MS;
const WORKTREE_REMOVE_TIMEOUT_MS = Duration.toMillis(Duration.minutes(5));
const FETCH_ANSWER_LIMIT_MS = 30_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1_000_000;
const PREPARED_COMMIT_PATCH_MAX_OUTPUT_BYTES = 49_000;
const RANGE_COMMIT_SUMMARY_MAX_OUTPUT_BYTES = 19_000;
const RANGE_DIFF_SUMMARY_MAX_OUTPUT_BYTES = 19_000;
const RANGE_DIFF_PATCH_MAX_OUTPUT_BYTES = 59_000;
const REVIEW_DIFF_PATCH_MAX_OUTPUT_BYTES = 120_000;
const REVIEW_METADATA_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
// Raw records add the ids of both versions to each file.
const reviewMetadataLimit = (options: ReadonlyArray<string>) =>
  REVIEW_METADATA_MAX_OUTPUT_BYTES * (options.includes("--raw") ? 4 : 1);
// Every status refresh adds the untracked files to a temporary index, and git add's cost grows
// much faster than the file count (50k files took about 30 seconds). Past this many, the
// totals are reported incomplete instead.
const REVIEW_UNTRACKED_MAX_FILES = 5_000;
const REVIEW_DIFF_FILE_MAX_OUTPUT_BYTES = 1024 * 1024;
// Patches the clients render are parsed against git's default a/ and b/ path
// prefixes. A repository or global diff.noprefix or diff.mnemonicPrefix would
// otherwise leak into the patch and leave every parsed file unnamed. With
// diff.submodule set, a moved submodule has no patch of its own at all. With
// diff.relative set, a project in a subfolder gets that folder's changes only.
export const PATCH_RENDER_PREFIX_ARGS = [
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "--submodule=short",
  "--no-relative",
] as const;
/** A patch that carries edits to another checkout, whatever diff settings either computer has. */
export const EDITS_DIFF_ARGS = [
  "diff",
  "--binary",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  // With `diff.submodule=log` a changed submodule is prose, and with `diff.context=0` hunks have
  // nothing to match: `git apply` refuses both. With `diff.ignoreSubmodules=all` it is missing.
  "--ignore-submodules=dirty",
  "--unified=3",
  ...PATCH_RENDER_PREFIX_ARGS,
] as const;
/** Git can be set to take spaces off the ends of lines it applies. Carried edits stay as they are. */
export const EDITS_APPLY_ARGS = ["apply", "--binary", "--whitespace=nowarn"] as const;
// Shared by review previews and status totals, so the Changes row matches the Changes view.
const REVIEW_DIFF_ARGS = [
  // Set to true, Git leaves out the space that marks a blank line as unchanged. The viewer skips
  // such a line, and every line number below it is wrong.
  "-c",
  "diff.suppressBlankEmpty=false",
  "diff",
  "--find-renames",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--minimal",
  ...PATCH_RENDER_PREFIX_ARGS,
];
const STATUS_UPSTREAM_REFRESH_INTERVAL = Duration.seconds(15);
/** How long a status waits for a background fetch, which goes on without it. */
const STATUS_UPSTREAM_REFRESH_WAIT = Duration.seconds(5);
// Git starts over after a stopped fetch, and leaves what it had received as a `tmp_pack_*` file.
const STATUS_UPSTREAM_REFRESH_TIMEOUT = Duration.minutes(5);

const STATUS_UPSTREAM_REFRESH_FAILURE_BASE_COOLDOWN = Duration.seconds(30);
const STATUS_UPSTREAM_REFRESH_FAILURE_MAX_COOLDOWN = Duration.minutes(15);
const STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY = 2_048;
const REPOSITORY_PATHS_CACHE_CAPACITY = 2_048;
const REPOSITORY_PATHS_CACHE_TTL = Duration.minutes(10);
const REPOSITORY_PATHS_REFRESH_COALESCE_TTL = Duration.seconds(5);
const NON_REPOSITORY_PATHS_CACHE_TTL = Duration.seconds(1);
const LIST_REFS_SNAPSHOT_CACHE_CAPACITY = 64;
const LIST_REFS_SNAPSHOT_CACHE_TTL = Duration.minutes(2);
const LIST_REFS_REFRESH_COALESCE_TTL = Duration.seconds(5);
const LIST_REFS_REFRESH_FAILURE_COOLDOWN = Duration.seconds(30);
const STATUS_DEFAULT_BRANCH_CACHE_TTL = Duration.minutes(5);
const STATUS_REMOTE_NAMES_CACHE_TTL = Duration.minutes(5);
const STATUS_UPSTREAM_REFRESH_ENV = Object.freeze({
  GCM_INTERACTIVE: "never",
  GIT_ASKPASS: "",
  GIT_TERMINAL_PROMPT: "0",
  SSH_ASKPASS: "",
  SSH_ASKPASS_REQUIRE: "never",
} satisfies NodeJS.ProcessEnv);
const DEFAULT_BASE_BRANCH_CANDIDATES = ["main", "master"] as const;
const GIT_LIST_BRANCHES_DEFAULT_LIMIT = 100;
const NON_REPOSITORY_STATUS_DETAILS = Object.freeze<GitVcsDriver.GitStatusDetails>({
  isRepo: false,
  primaryRemoteName: null,
  isDefaultBranch: false,
  branch: null,
  upstreamRef: null,
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
  hasUpstream: false,
  aheadCount: 0,
  behindCount: 0,
  aheadOfDefaultCount: 0,
});
const NON_REPOSITORY_REMOTE_STATUS_DETAILS = Object.freeze<GitVcsDriver.GitRemoteStatusDetails>({
  isRepo: false,
  defaultBranch: null,
  isDefaultBranch: false,
  branch: null,
  upstreamRef: null,
  hasUpstream: false,
  aheadCount: 0,
  behindCount: 0,
  aheadOfDefaultCount: 0,
});

type TraceTailState = {
  processedChars: number;
  remainder: string;
};

class StatusRemoteRefreshCacheKey extends Data.Class<{
  gitCommonDir: string;
  remoteName: string;
}> {}

function statusUpstreamRefreshFailureCooldown(consecutiveFailures: number): Duration.Duration {
  const exponent = Math.max(0, consecutiveFailures - 1);
  const cooldownMs =
    Duration.toMillis(STATUS_UPSTREAM_REFRESH_FAILURE_BASE_COOLDOWN) * Math.pow(2, exponent);
  return Duration.min(Duration.millis(cooldownMs), STATUS_UPSTREAM_REFRESH_FAILURE_MAX_COOLDOWN);
}

class GitRefsSnapshotCacheKey extends Data.Class<{
  gitCommonDir: string;
  epoch: number;
}> {}

class GitRefsRefreshCacheKey extends Data.Class<{
  gitCommonDir: string;
  generation: number;
}> {}

interface GitRepositoryPaths {
  readonly gitCommonDir: string;
  readonly worktreeRoot: string | null;
  readonly currentBranch: string | null;
}

interface GitRefsSnapshot {
  readonly localBranches: ReadonlyArray<VcsRef>;
  readonly remoteBranches: ReadonlyArray<VcsRef>;
  readonly hasPrimaryRemote: boolean;
}

// `git worktree add` creates this file of a new worktree and fills it a moment later. Another
// `git worktree add` that reads it in between stops before it makes a folder or runs a hook. With
// `-b` it has already made the branch by then.
const STOPPED_AT_UNFINISHED_WORKTREE =
  /^(?:Preparing worktree [^\n]*\n)?fatal: failed to read (?:[^\n]*\/)?worktrees\/[^/\n]+\/commondir: [^\n]*\n?$/;
// Every worktree of a repository writes to one config file, and Git gives up at once while
// another command has it open. `worktree add -b NAME PATH origin/x` has made the branch by then.
const CONFIG_FILE_LOCKED = /^error: could not lock config file [^\n]*: File exists$/m;
const STOPPED_AT_LOCKED_CONFIG =
  /^(?:Preparing worktree [^\n]*\n)?error: could not lock config file [^\n]*\nerror: unable to write upstream branch configuration\n(?:hint:[^\n]*\n)*$/;
const CONFIG_LOCK_RETRIES = 40;
const configWrites = Semaphore.makeUnsafe(1);

interface ExecuteGitOptions {
  stdin?: string | undefined;
  timeoutMs?: number | null | undefined;
  allowNonZeroExit?: boolean | undefined;
  fallbackErrorDetail?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  maxOutputBytes?: number | undefined;
  numstatPrefixLimit?: number | undefined;
  appendTruncationMarker?: boolean | undefined;
  stopAtOutputLimit?: boolean | undefined;
  progress?: GitVcsDriver.ExecuteGitProgress | undefined;
  // Runs once more, with these arguments, when it failed and printed only one of these.
  runsAgain?:
    | {
        readonly after: ReadonlyArray<RegExp>;
        readonly args: ReadonlyArray<string>;
        readonly onAgain?: (matched: RegExp) => void;
      }
    | undefined;
}

/** Git shortens `refs/remotes/origin/x` to `remotes/origin/x` when a branch is named `origin/x`. */
function remoteRefFromShortName(value: string): string {
  return value.replace(/^remotes\//, "");
}

function parseBranchAb(value: string): { ahead: number; behind: number } {
  const match = value.match(/^\+(\d+)\s+-(\d+)$/);
  if (!match) return { ahead: 0, behind: 0 };
  return {
    ahead: Number(match[1] ?? "0"),
    behind: Number(match[2] ?? "0"),
  };
}

// Space-separated fields precede the path in each porcelain v2 record type. The path itself
// may contain spaces, so it is everything after them.
const PORCELAIN_V2_FIELDS_BEFORE_PATH: Record<string, number> = {
  "1": 8,
  "2": 9,
  u: 10,
  "?": 1,
  "!": 1,
};

function parsePorcelainPath(record: string): string | null {
  const fieldsBeforePath = PORCELAIN_V2_FIELDS_BEFORE_PATH[record[0] ?? ""];
  if (fieldsBeforePath === undefined) return null;
  const filePath = record.split(" ").slice(fieldsBeforePath).join(" ");
  return filePath.length > 0 ? filePath : null;
}

// Bound pathspec matching work and stay below Windows' command-line limit.
function reviewPathspecs(roots: readonly string[]) {
  return roots.length <= 128 && roots.reduce((length, root) => length + root.length + 16, 0) < 8_000
    ? roots.map((root) => `:(top,literal)${root}`)
    : [];
}

function filterBranchesForListQuery(
  refs: ReadonlyArray<VcsRef>,
  query?: string,
): ReadonlyArray<VcsRef> {
  if (!query) {
    return refs;
  }

  const normalizedQuery = query.toLowerCase();
  const found = refs.filter((refName) => refName.name.toLowerCase().includes(normalizedQuery));
  // The branch of exactly that name comes first, so many alike never push it off the first page.
  const exact = found.findIndex((refName) => refName.name === query);
  return exact > 0 ? [found[exact]!, ...found.toSpliced(exact, 1)] : found;
}

function paginateBranches(input: {
  refs: ReadonlyArray<VcsRef>;
  cursor?: number | undefined;
  limit?: number | undefined;
}): {
  refs: ReadonlyArray<VcsRef>;
  nextCursor: number | null;
  totalCount: number;
} {
  const cursor = input.cursor ?? 0;
  const limit = input.limit ?? GIT_LIST_BRANCHES_DEFAULT_LIMIT;
  const totalCount = input.refs.length;
  const refs = input.refs.slice(cursor, cursor + limit);
  const nextCursor = cursor + refs.length < totalCount ? cursor + refs.length : null;

  return {
    refs,
    nextCursor,
    totalCount,
  };
}

function parseWorktreeBranchPaths(stdout: string): ReadonlyMap<string, string> {
  const worktreePaths = new Map<string, string>();
  let currentPath: string | null = null;
  let currentBranch: string | null = null;
  let currentPrunable = false;

  const flush = () => {
    if (currentPath !== null && currentBranch !== null && !currentPrunable) {
      worktreePaths.set(currentBranch, currentPath);
    }
    currentPath = null;
    currentBranch = null;
    currentPrunable = false;
  };

  for (const field of stdout.split("\0")) {
    if (field === "") {
      flush();
    } else if (field.startsWith("worktree ")) {
      currentPath = field.slice("worktree ".length);
    } else if (field.startsWith("branch refs/heads/")) {
      currentBranch = field.slice("branch refs/heads/".length);
    } else if (field === "prunable" || field.startsWith("prunable ")) {
      currentPrunable = true;
    }
  }
  flush();

  return worktreePaths;
}

function splitNullSeparatedPaths(input: string, truncated: boolean): string[] {
  const parts = input.split("\0");
  if (parts.length === 0) return [];

  if (truncated && parts[parts.length - 1]?.length) {
    parts.pop();
  }

  return parts.filter((value) => value.length > 0);
}

/** Drops empty lines around a commit body. Its first line keeps its indentation. */
export const trimCommitBody = (body: string) => body.replace(/^(?:[ \t]*\n)+/, "").trimEnd();

export function splitNullSeparatedGitStdoutPaths(
  result: Pick<GitVcsDriver.ExecuteGitResult, "stdout" | "stdoutTruncated">,
): string[] {
  return splitNullSeparatedPaths(result.stdout, result.stdoutTruncated);
}

function sanitizeRemoteName(value: string): string {
  const sanitized = value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return sanitized.length > 0 ? sanitized : "fork";
}

function parseUpstreamRefWithRemoteNames(
  upstreamRef: string,
  remoteNames: ReadonlyArray<string>,
): { upstreamRef: string; remoteName: string; branchName: string } | null {
  const parsed = parseRemoteRefWithRemoteNames(upstreamRef, remoteNames);
  if (!parsed) {
    return null;
  }

  return {
    upstreamRef,
    remoteName: parsed.remoteName,
    branchName: parsed.branchName,
  };
}

function parseUpstreamRefByFirstSeparator(
  upstreamRef: string,
): { upstreamRef: string; remoteName: string; branchName: string } | null {
  const separatorIndex = upstreamRef.indexOf("/");
  if (separatorIndex <= 0 || separatorIndex === upstreamRef.length - 1) {
    return null;
  }

  const remoteName = upstreamRef.slice(0, separatorIndex).trim();
  const branchName = upstreamRef.slice(separatorIndex + 1).trim();
  if (remoteName.length === 0 || branchName.length === 0) {
    return null;
  }

  return {
    upstreamRef,
    remoteName,
    branchName,
  };
}

/**
 * Other branches cut from the remote one can track it too. Only a fork pull request
 * uses a different local name for the branch itself.
 */
function parseTrackingBranchByUpstreamRef(
  stdout: string,
  upstreamRef: string,
  sameName: string | null,
): string | null {
  if (!sameName) return null;
  const suffix = sanitizeBranchFragment(sameName).trim() || "head";
  let pullRequest: string | null = null;
  for (const line of stdout.split("\n")) {
    const [branch, upstream, head, worktree] = line.split("\t");
    if (!branch || upstream !== upstreamRef) continue;
    if (branch === sameName) return branch;
    if ((head === "*" || worktree === "") && PULL_REQUEST_BRANCH.exec(branch)?.[1] === suffix) {
      pullRequest ??= branch;
    }
  }
  return pullRequest;
}

function deriveLocalBranchNameFromRemoteRef(branchName: string): string | null {
  const separatorIndex = branchName.indexOf("/");
  if (separatorIndex <= 0 || separatorIndex === branchName.length - 1) {
    return null;
  }
  const localBranch = branchName.slice(separatorIndex + 1).trim();
  return localBranch.length > 0 ? localBranch : null;
}

function gitCommandContext(
  input: Pick<GitVcsDriver.ExecuteGitInput, "operation" | "cwd" | "args">,
) {
  return {
    operation: input.operation,
    command: "git",
    cwd: input.cwd,
    argumentCount: input.args.length,
  } as const;
}

// Git states the actual cause on stderr, but stderr never leaves this module:
// it echoes argv and remote URLs, which can carry credentials. Matching it
// against fixed patterns yields a tag the caller can act on and a message that
// quotes none of the matched text. Patterns run in order, specific first.
const GIT_FAILURE_REASON_PATTERNS: ReadonlyArray<readonly [RegExp, GitCommandFailureReason]> = [
  [/would clobber existing tag/i, "tag_would_be_clobbered"],
  [/is already (?:used by worktree at|checked out at)/i, "branch_checked_out_in_worktree"],
  [/a branch named .+ already exists/i, "branch_already_exists"],
  // ssh names the methods it tried, so the parenthesized list varies:
  // `(publickey)`, `(publickey,password)`, `(keyboard-interactive)`.
  [
    /(?:authentication failed|could not read Username|could not read Password|permission denied \([a-z-]+(?:,[a-z-]+)*\)|permission denied, please try again)/i,
    "authentication_failed",
  ],
  // Distinct from a credential failure: the remote answered and the key it
  // presented is untrusted, so pointing the user at credentials would misdirect.
  [/host key verification failed/i, "host_key_unverified"],
  [
    /(?:could not read from remote repository|does not appear to be a git repository|repository .+ not found)/i,
    "remote_unreachable",
  ],
  // Quoted-path forms only: an unquoted `fatal: <thing> already exists` also
  // covers tag and ref collisions, which are not path collisions.
  [/fatal: '[^']+' already exists|destination path .+ already exists/i, "path_already_exists"],
];

// Hooks write to the same stream git does, and nothing distinguishes their
// text from git's: a pre-push hook echoing "authentication failed" would
// otherwise be read as a credential failure. Git prefixes its own diagnostics
// and states a push rejection on a `! [rejected]` line, so only those are
// classified. `remote:` is deliberately excluded — git prefixes every byte the
// server sends that way, remote hook output included, so trusting it would
// reintroduce the same false positive from the other end of the connection.
const GIT_DIAGNOSTIC_LINE_PATTERN = /^(?:fatal|error):|^!\s|^\s+!\s/;
// ssh reports the refusal itself, unprefixed, and git only adds a generic
// "Could not read from remote repository" after it. Dropping ssh's line would
// leave that generic one to be read as an unreachable remote when the real
// cause is credentials, so these specific refusals are classified too.
const SSH_TRANSPORT_REFUSAL_PATTERN =
  /Permission denied \((?:publickey|password|keyboard-interactive)|Permission denied, please try again|Host key verification failed/i;

export function classifyGitFailure(stderr: string): GitCommandFailureReason | null {
  const diagnostics = stderr
    .split(/\r?\n/)
    .filter(
      (line) =>
        GIT_DIAGNOSTIC_LINE_PATTERN.test(line) ||
        // A remote hook can echo ssh's wording; only the local ssh's line counts.
        (!/^remote:/.test(line) && SSH_TRANSPORT_REFUSAL_PATTERN.test(line)),
    )
    .join("\n");
  if (diagnostics.length === 0) return null;
  if (isNonRepositoryGitStderr(diagnostics)) return "not_a_repository";
  for (const [pattern, reason] of GIT_FAILURE_REASON_PATTERNS) {
    if (pattern.test(diagnostics)) return reason;
  }
  return null;
}

const GIT_FAILURE_REASON_DETAILS: Record<GitCommandFailureReason, string> = {
  authentication_failed:
    "Git could not sign in to the remote. Check the Git sign-in or SSH key on this computer, then try again.",
  branch_already_exists: "A branch with this name already exists.",
  branch_checked_out_in_worktree: "This branch is already open in another worktree.",
  host_key_unverified:
    "Git does not know the remote's key yet. Connect to it once with ssh in a terminal, then try again.",
  not_a_repository: "This folder is not a Git repository.",
  path_already_exists: "A file or folder with this name already exists.",
  remote_unreachable:
    "Git could not access the remote repository. Check the remote URL and repository permissions on the server.",
  tag_would_be_clobbered: "A tag here differs from the remote's tag with the same name.",
};

const GIT_INDEX_LOCKED_DETAIL =
  "Another Git command is still running or left a lock. Retry in a moment. If it persists, run `git rev-parse --git-path index.lock` in this folder. Remove that file only after confirming all Git work here has stopped.";

// Local causes a person can do something about. Fixed words for the same reason as above:
// what git printed never leaves this module.
const GIT_LOCAL_FAILURE_DETAILS: ReadonlyArray<readonly [RegExp, string]> = [
  // First: Git reports a filter it cannot start as a remote that hung up.
  [
    /^(?!remote:).*\bgit-lfs(?:: (?:command )?|' was )not found/im,
    "This project keeps large files in Git LFS, which is not installed on this computer. Install it, then try again.",
  ],
  [
    /^fatal: .*: smudge filter lfs failed/im,
    "Git LFS could not download this project's large files. Check this computer's connection and its access to them, then try again.",
  ],
  [
    /^fatal: (?:unable to auto-detect email address|empty ident name|no (?:name|email) was given)/im,
    "Git does not know your name and email yet. Set user.name and user.email in Git, then try again.",
  ],
  [/^(?:fatal|error): unable to create '.*index\.lock': File exists/im, GIT_INDEX_LOCKED_DETAIL],
  [
    /^(?:fatal|error): .*(?:No space left on device|Disk quota exceeded)/im,
    "The disk is full, so Git could not save. Free some space, then try again.",
  ],
  [
    /^fatal: detected dubious ownership/im,
    "Git does not trust this folder because another user owns it. Add it to safe.directory in Git, then try again.",
  ],
  [
    /^(?:fatal|error): .*(?:Read-only file system|insufficient permission|Permission denied(?! \())/im,
    "Git may not write to this project's folder. Check the folder's permissions, then try again.",
  ],
  [
    /^error: .*(?:would be overwritten by|You have unstaged changes|Your index contains uncommitted changes)/im,
    "Changed files here would be overwritten. Commit or undo those changes, then try again.",
  ],
  [
    /^(?:fatal|error): .*(?:unmerged files|unresolved conflict|resolve your current index first|have not concluded your)/im,
    "A merge in this project is not finished. Finish or cancel it, then try again.",
  ],
  [
    /^fatal: (?:Not possible to fast-forward|Need to specify how to reconcile)/im,
    "This branch and its remote both have new commits. Merge or rebase them first.",
  ],
  [
    /^fatal: (?:invalid reference: HEAD|not a valid object name:? '?HEAD|ambiguous argument 'HEAD'|your current branch .+ does not have any commits)/im,
    "This project has no commits yet. Make the first one, then try again.",
  ],
  [
    /^(?:error: pathspec '.+' did not match any file|fatal: (?:invalid reference|not a valid object name|couldn't find remote ref|ambiguous argument))/im,
    "Git did not find that branch or commit. It may have been deleted or renamed.",
  ],
  [
    /^(?:fatal|error): .*(?:failed to sign the data|Load key|load public key)/im,
    "Git could not sign the commit. Check your signing key, then try again.",
  ],
  [
    /^(?:fatal|error): .*(?:index file (?:corrupt|smaller than expected)|bad (?:index file )?signature|object file .+ is empty|loose object .+ is corrupt|unable to read tree)/im,
    "The project's Git data is damaged. Run git fsck in its folder to see what is broken.",
  ],
];

/** How SSHCode names the branch it opens a fork's pull request on. */
const PULL_REQUEST_BRANCH = /^t3code\/pr-\d+\/(.+)$/;
/** Branch config with the remote branch of the pull request that was opened on it. */
const PULL_REQUEST_HEAD_KEY = "sshcode-pr-head";

const WORKTREE_HOOK_FAILED =
  "The repository's post-checkout hook failed in the new worktree. Run git worktree add in a terminal to see why.";

const GIT_GLOBAL_VALUE_FLAGS = new Set(["-c", "-C", "--git-dir", "--work-tree", "--namespace"]);

/** Commands that read the index, where Git asks its file watcher what changed. */
const WATCHED_SUBCOMMANDS = new Set([
  "add",
  "apply",
  "checkout",
  "cherry-pick",
  "clean",
  "commit",
  "diff",
  "ls-files",
  "merge",
  "mv",
  "pull",
  "read-tree",
  "rebase",
  "reset",
  "restore",
  "revert",
  "rm",
  "stash",
  "status",
  "switch",
  "update-index",
]);
const WATCHER_CHOICE_TTL_MS = 10 * 60_000;
const WATCHER_CHOICE_CAPACITY = 512;

/** The git subcommand in `args`, skipping leading global options such as `-c key=value`. */
function gitSubcommand(args: ReadonlyArray<string>): string {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (GIT_GLOBAL_VALUE_FLAGS.has(arg)) {
      index += 1;
      continue;
    }
    if (
      arg === "--literal-pathspecs" ||
      arg === "--no-optional-locks" ||
      arg.startsWith("--git-dir=") ||
      arg.startsWith("--work-tree=")
    ) {
      continue;
    }
    return arg;
  }
  return "";
}

/** Why git failed, in fixed words a person can act on; undefined when it is not a known cause. */
export function gitFailureDetail(input: {
  readonly args: ReadonlyArray<string>;
  readonly stdout: string;
  readonly stderr: string;
}): string | undefined {
  const subcommand = gitSubcommand(input.args);
  const known =
    FAILURE_DETAILS[subcommand]?.(input.stderr) ??
    GIT_LOCAL_FAILURE_DETAILS.find(([pattern]) => pattern.test(input.stderr))?.[1] ??
    fetchFailureDetail(input.stderr);
  if (known !== undefined) return known;
  const reason = classifyGitFailure(input.stderr);
  if (reason !== null) return GIT_FAILURE_REASON_DETAILS[reason];
  // The worktree's files are all there by the time Git prints this.
  if (input.args.includes("worktree") && /^HEAD is now at /m.test(input.stdout)) {
    return WORKTREE_HOOK_FAILED;
  }
  if (subcommand !== "commit") return undefined;
  if (
    /^(?:nothing to commit|no changes added to commit|nothing added to commit)/m.test(input.stdout)
  )
    return "There is nothing to commit.";
  // Git explains its own refusals; a silent one was a hook.
  return /^(?:fatal|error):/m.test(input.stderr)
    ? undefined
    : "A commit hook stopped the commit. Run git commit in a terminal to see why.";
}

// A clone can call its only remote anything. With several and no origin, the
// menu must not guess which of them the user wants to publish to.
const primaryStatusRemote = (names: readonly string[]) =>
  names.includes("origin") ? "origin" : names.length === 1 ? names[0]! : null;

function parseDefaultBranchFromRemoteHeadRef(value: string, remoteName: string): string | null {
  const trimmed = value.trim();
  const prefix = `refs/remotes/${remoteName}/`;
  if (!trimmed.startsWith(prefix)) {
    return null;
  }
  const refName = trimmed.slice(prefix.length).trim();
  return refName.length > 0 ? refName : null;
}

function isMissingGitCwdError(error: GitCommandError): boolean {
  if (!(error.cause instanceof PlatformError.PlatformError)) {
    return false;
  }

  const reason = error.cause.reason;
  if (reason._tag === "NotFound") {
    return reason.pathOrDescriptor === error.cwd;
  }

  return (
    reason._tag === "BadResource" &&
    reason.pathOrDescriptor === error.cwd &&
    typeof reason.cause === "object" &&
    reason.cause !== null &&
    "code" in reason.cause &&
    reason.cause.code === "ENOTDIR"
  );
}

export const GIT_NOT_INSTALLED =
  "Git is not installed on this computer. Settings › Source control says how to install it.";

/** The command never ran because there is no git program, rather than no folder to run it in. */
export const isGitNotInstalledError = (error: GitCommandError): boolean =>
  error.cause instanceof PlatformError.PlatformError &&
  error.cause.reason._tag === "NotFound" &&
  error.cause.reason.module === "ChildProcess";

// Newer git reports a `.git` file whose gitdir is gone as "gitfile does not point to a
// valid repository" (older git said "not a git repository: <path>").
function isNonRepositoryGitStderr(stderr: string): boolean {
  const normalized = stderr.toLowerCase();
  return (
    normalized.includes("not a git repository") ||
    normalized.includes("gitfile does not point to a valid repository")
  );
}
function isUnbornHeadStderr(stderr: string): boolean {
  const normalized = stderr.toLowerCase();
  return (
    normalized.includes("bad revision 'head'") ||
    (normalized.includes("unknown revision") && normalized.includes("path not in the working tree"))
  );
}

// Matches `git worktree remove` on a path git no longer tracks: "is not a
// working tree" when the registration is gone, "cannot remove working tree"
// when older gits fail validation on a registered-but-deleted directory.
function isMissingWorktreeStderr(stderr: string): boolean {
  const normalized = stderr.toLowerCase();
  return (
    normalized.includes("is not a working tree") ||
    normalized.includes("cannot remove working tree")
  );
}

function pushFailureDetail(stderr: string): string | undefined {
  if (/^ *! +\[rejected\].+\((?:fetch first|non-fast-forward)\)$/m.test(stderr)) {
    return "The branch has new commits on the remote. Take them in first, then push again.";
  }
  if (/^ *! +\[remote rejected\].+\(protected branch hook declined\)$/m.test(stderr)) {
    return "The remote rejected a direct push to a protected branch. Push a topic branch and open a pull request.";
  }
  if (/^ *! +\[remote rejected\].+without `workflow` scope\)$/m.test(stderr)) {
    return "The GitHub sign-in on this computer may not change workflow files. Run `gh auth refresh -s workflow` there, then push again.";
  }
  if (/^ *! +\[remote rejected\]/m.test(stderr)) {
    if (/^remote:.*Push cannot contain secrets/m.test(stderr)) {
      return "The remote refused the push because a commit contains a secret, such as an API key. Remove it from the commits, then push again.";
    }
    if (/^remote:.*exceeds .*file size limit/m.test(stderr)) {
      return "A file in these commits is larger than the remote allows. Remove it from the commits, then push again.";
    }
    if (/\(push declined due to repository rule violations\)$/m.test(stderr)) {
      return "The remote refused the push because of a repository rule. Push a topic branch, or check the repository's rules.";
    }
    if (/\(pre-receive hook declined\)$/m.test(stderr)) {
      return "A check on the remote refused the push.";
    }
  }
  if (/^(?:remote|ERROR): Permission to \S+ denied to /m.test(stderr)) {
    return "This account may not push to the repository. Push to a fork, or ask for write access.";
  }
  const known = fetchFailureDetail(stderr);
  if (known !== undefined) return known;
  if (/^ *! +\[remote rejected\]/m.test(stderr)) {
    return "The remote refused the push. Run git push in a terminal to see why.";
  }
  // Git names every ref the remote refused, so a failure without one stopped on this computer.
  return /^error: failed to push some refs to /m.test(stderr) && !/^ *! /m.test(stderr)
    ? "The repository's pre-push hook stopped the push."
    : undefined;
}

const PULL_DIVERGED_DETAIL =
  "This branch and its remote both have new commits. Merge or rebase them, or ask the agent to.";
const CHECKOUT_OVER_FILES_DETAIL =
  "New files here have the same names as files on that branch. Move or commit them first.";
const PULL_OVER_FILES_DETAIL =
  "New files here have the same names as files the pull would add. Move or commit them, then pull again.";
const PULL_MISSING_UPSTREAM_DETAIL =
  "Git could not find the upstream branch. It may have been deleted or renamed. Check the upstream and fetch settings, or switch branches.";

function pullFailureDetail(stderr: string): string | undefined {
  if (/^fatal: Not possible to fast-forward/m.test(stderr)) return PULL_DIVERGED_DETAIL;
  if (/^Your configuration specifies to merge with the ref /m.test(stderr))
    return PULL_MISSING_UPSTREAM_DETAIL;
  if (/^error: Your local changes to the following files would be overwritten/m.test(stderr)) {
    return "There are uncommitted changes to files the pull would update. Commit them first, then pull again.";
  }
  if (/^error: The following untracked working tree files would be overwritten/m.test(stderr)) {
    return PULL_OVER_FILES_DETAIL;
  }
  return fetchFailureDetail(stderr);
}

const MERGE_HOOK_REFUSAL = "A hook of this repository refused the merge.";

function mergeFailureDetail(stderr: string): string | undefined {
  if (/^Not committing merge; use 'git commit' to complete the merge/m.test(stderr)) {
    return MERGE_HOOK_REFUSAL;
  }
  return pullFailureDetail(stderr) ?? commitFailureDetail(stderr);
}

function lockFailureDetail(stderr: string): string | undefined {
  return /^fatal: Unable to create '.+index\.lock': File exists/m.test(stderr)
    ? GIT_INDEX_LOCKED_DETAIL
    : undefined;
}

/** `git checkout` and `git branch NAME`. */
function branchFailureDetail(stderr: string): string | undefined {
  // Git says so once it is done, then runs the hook and ends as the hook did.
  const switched = /^(?:Switched to (?:a new )?branch '|HEAD is now at )/m.exec(stderr);
  if (switched !== null && !/^(?:fatal|error): /m.test(stderr.slice(0, switched.index))) {
    return "The branch was switched, but the repository's post-checkout hook failed. Run git checkout in a terminal to see why.";
  }
  if (/^error: Your local changes to the following files would be overwritten/m.test(stderr)) {
    return "There are uncommitted changes to files that differ on that branch. Commit them first, or open the branch in a new worktree.";
  }
  if (
    /^error: (?:The following untracked working tree files would be overwritten|Updating the following directories would lose untracked files)/m.test(
      stderr,
    )
  ) {
    return CHECKOUT_OVER_FILES_DETAIL;
  }
  if (/^error: you need to resolve your current index first/m.test(stderr)) {
    return "This folder has merge conflicts. Resolve them first.";
  }
  if (/^fatal: '.+' is already (?:used by|checked out at)/m.test(stderr)) {
    return "This branch is already checked out in another worktree.";
  }
  if (/^fatal: a branch named '.+' already exists/im.test(stderr)) {
    return "A branch with this name already exists.";
  }
  if (/^fatal: (?:cannot lock ref '.+': )?'.+' exists; cannot create /m.test(stderr)) {
    return "A branch with this name cannot be created next to an existing one: Git allows either `name` or `name/part`, not both.";
  }
  return lockFailureDetail(stderr);
}

function commitFailureDetail(stderr: string): string | undefined {
  if (/^error: Committing is not possible because you have unmerged files/m.test(stderr)) {
    return "This folder has merge conflicts. Resolve them, then commit again.";
  }
  if (
    /^(?:fatal: unable to auto-detect email address|\*\*\* Please tell me who you are)/m.test(
      stderr,
    )
  ) {
    return "Git does not know who you are on this computer. Set user.name and user.email there, then commit again.";
  }
  if (/^error: gpg failed to sign the data/m.test(stderr)) {
    return "Git could not sign the commit. Check the signing key on this computer.";
  }
  return lockFailureDetail(stderr);
}

/** What stopped a command a person started, in fixed words that quote none of Git's output. */
const FAILURE_DETAILS: Partial<Record<string, (stderr: string) => string | undefined>> = {
  fetch: fetchFailureDetail,
  push: pushFailureDetail,
  pull: pullFailureDetail,
  merge: mergeFailureDetail,
  commit: commitFailureDetail,
  add: lockFailureDetail,
  reset: lockFailureDetail,
  checkout: branchFailureDetail,
  branch: branchFailureDetail,
};

// Fetch stderr can contain remote credentials. Only fixed diagnoses may enter
// persisted errors; unrecognized output keeps the generic failure message.
function fetchFailureDetail(stderr: string): string | undefined {
  const lines = stderr.split(/\r?\n/).map((line) => line.trim());
  if (
    lines.some((line) =>
      /^(?:fatal: (?:Authentication failed|could not read (?:Username|Password))\b|\S+: Permission denied \(publickey)/i.test(
        line,
      ),
    )
  ) {
    return "Git could not sign in to the remote. Check the Git sign-in or SSH key on this computer, then try again.";
  }
  if (lines.some((line) => /^Host key verification failed\b/i.test(line))) {
    return "Git does not know the SSH key of the remote yet. Connect to it once with ssh on this computer, then try again.";
  }
  if (
    lines.some((line) =>
      /^(?:(?:fatal: |ssh: )?Could not resolve host(?:name)?\b|fatal: unable to access .+: (?:Could not resolve host|Failed to connect)\b|ssh: connect to host \S+ port \d+: (?:(?:Connection|Operation) timed out|Connection refused|Network is unreachable|No route to host)\b)/i.test(
        line,
      ),
    )
  ) {
    return "Git could not reach the remote. Check the network connection of this computer, then try again.";
  }
  if (
    lines.some((line) =>
      /^(?:remote: Repository not found\.?$|fatal: repository .+ not found$|fatal: .+ does not appear to be a git repository$)/i.test(
        line,
      ),
    )
  ) {
    return "Git could not access the remote repository. Check the remote URL and repository permissions on the server.";
  }
  if (lines.some((line) => /^fatal: couldn't find remote ref\b/i.test(line))) {
    return "The branch no longer exists on the remote.";
  }
  if (isRefLockFailure(stderr)) {
    return "Git could not update a branch. Another Git command may still be running, or one left a lock behind. Check the repository, then try again.";
  }
  if (lines.some((line) => /^fatal: bad object refs\//i.test(line))) {
    return "Git found a damaged branch entry. Check the repository on this computer, then try again.";
  }
  return undefined;
}

// Matches a fetch that lost a ref update to another Git process. Git 2.53+
// reports it as "fetching ref <ref> failed: ..."; older Git says "cannot lock ref". Where all
// branches are in one database (`reftable`), it is "cannot lock references".
function isRefLockFailure(stderr: string): boolean {
  return stderr
    .split(/\r?\n/)
    .some((line) =>
      /^(?:(?:error|fatal): cannot lock ref(?:erences)?\b|fatal: Unable to create ['"].+\.lock['"]:|error: fetching ref \S+ failed: (?:incorrect old value provided|reference already exists)$)/i.test(
        line.trim(),
      ),
    );
}

// Only transport drops. A refused connection or rejected login will not improve on retry.
function isFetchConnectionDrop(stderr: string): boolean {
  return stderr.split(/\r?\n/).some((message) => {
    const line = message.trim();
    // curl reports partial transfers, empty replies and send, receive or stream
    // errors by number during a download, but only by text on the first request.
    if (/^error: RPC failed; curl (?:18|52|55|56|92)\b/i.test(line)) return true;
    if (
      /^fatal: unable to access '[^']+': (?:Recv failure|Send failure|Empty reply|Connection (?:reset|closed)|.*\b(?:unexpected EOF|SSL_ERROR_SYSCALL|non-properly terminated))\b/i.test(
        line,
      )
    )
      return true;
    return /^(?:(?:kex|ssh)_exchange_identification: .*\bConnection (?:closed|reset) by\b|Connection (?:closed|reset) by \S+ port \d+|Connection to \S+ closed by remote host\b|Read from remote host \S+: Connection reset by peer\b|client_loop: (?:send disconnect|ssh_packet_write_poll): )/i.test(
      line,
    );
  });
}

interface Trace2Monitor {
  readonly env: NodeJS.ProcessEnv;
  readonly flush: Effect.Effect<void, never>;
}

const nowUnixNano = DateTime.now.pipe(
  Effect.map((now) => BigInt(DateTime.toEpochMillis(now)) * 1_000_000n),
);

const addCurrentSpanEvent = (name: string, attributes: Record<string, unknown>) =>
  Effect.gen(function* () {
    const span = yield* Effect.currentSpan;
    const timestamp = yield* nowUnixNano;
    yield* Effect.sync(() => {
      span.event(name, timestamp, compactTraceAttributes(attributes));
    });
  }).pipe(
    Effect.catchTags({
      NoSuchElementError: () => Effect.void,
    }),
  );

function trace2ChildKey(record: Record<string, unknown>): string | null {
  const childId = record.child_id;
  if (typeof childId === "number" || typeof childId === "string") {
    // Each Git process counts its children from 0, and a hook may run Git commands of its own.
    return `${typeof record.sid === "string" ? record.sid : ""} ${childId}`;
  }
  const hookName = record.hook_name;
  return typeof hookName === "string" && hookName.trim().length > 0 ? hookName.trim() : null;
}

const Trace2Record = Schema.Record(Schema.String, Schema.Unknown);
const decodeTrace2Record = decodeJsonResult(Trace2Record);

// Untraced because it runs on every git spawn and returns at once without hook
// callbacks. Its errors fail the runGitCommand span.
const createTrace2Monitor = Effect.fnUntraced(function* (
  input: Pick<GitVcsDriver.ExecuteGitInput, "operation" | "cwd" | "args">,
  progress: GitVcsDriver.ExecuteGitProgress | undefined,
): Effect.fn.Return<
  Trace2Monitor,
  PlatformError.PlatformError,
  Scope.Scope | FileSystem.FileSystem | Path.Path
> {
  if (!progress?.onHookStarted && !progress?.onHookFinished) {
    return {
      env: {},
      flush: Effect.void,
    };
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const traceFilePath = yield* fs.makeTempFileScoped({
    prefix: `t3code-git-trace2-${process.pid}-`,
    suffix: ".json",
  });
  const hookStartByChildKey = new Map<string, { hookName: string; startedAtMs: number }>();
  const traceTailState = yield* Ref.make<TraceTailState>({
    processedChars: 0,
    remainder: "",
  });

  const handleTraceLine = Effect.fn("handleTraceLine")(function* (line: string) {
    const trimmedLine = line.trim();
    if (trimmedLine.length === 0) {
      return;
    }

    const traceRecord = decodeTrace2Record(trimmedLine);
    if (Result.isFailure(traceRecord)) {
      yield* Effect.logDebug(
        `GitVcsDriver.trace2: failed to parse trace line for ${input.operation} in ${input.cwd} (${input.args.length} arguments)`,
        traceRecord.failure,
      );
      return;
    }

    const event = traceRecord.success.event;
    const childKey = trace2ChildKey(traceRecord.success);
    if (childKey === null) {
      return;
    }
    const started = hookStartByChildKey.get(childKey);
    // Git names the hook only when it starts.
    if (traceRecord.success.child_class !== "hook" && started === undefined) {
      return;
    }
    const hookNameFromEvent =
      typeof traceRecord.success.hook_name === "string" ? traceRecord.success.hook_name.trim() : "";
    const hookName = hookNameFromEvent.length > 0 ? hookNameFromEvent : (started?.hookName ?? "");
    if (hookName.length === 0) {
      return;
    }

    if (event === "child_start") {
      const now = yield* DateTime.now;
      hookStartByChildKey.set(childKey, { hookName, startedAtMs: DateTime.toEpochMillis(now) });
      yield* addCurrentSpanEvent("git.hook.started", {
        hookName,
      });
      if (progress.onHookStarted) {
        yield* progress.onHookStarted(hookName);
      }
      return;
    }

    if (event === "child_exit") {
      hookStartByChildKey.delete(childKey);
      const code = traceRecord.success.code;
      const exitCode = typeof code === "number" && Number.isInteger(code) ? code : null;
      const now = yield* DateTime.now;
      const durationMs = started
        ? Math.max(0, DateTime.toEpochMillis(now) - started.startedAtMs)
        : null;
      yield* addCurrentSpanEvent("git.hook.finished", {
        hookName: started?.hookName ?? hookName,
        exitCode,
        durationMs,
      });
      if (progress.onHookFinished) {
        yield* progress.onHookFinished({
          hookName: started?.hookName ?? hookName,
          exitCode,
          durationMs,
        });
      }
    }
  });

  const deltaMutex = yield* Semaphore.make(1);
  const readTraceDelta = deltaMutex.withPermit(
    fs.readFileString(traceFilePath).pipe(
      Effect.flatMap((contents) =>
        Effect.uninterruptible(
          Ref.modify(traceTailState, ({ processedChars, remainder }) => {
            if (contents.length <= processedChars) {
              return [[], { processedChars, remainder }];
            }

            const appended = contents.slice(processedChars);
            const combined = remainder + appended;
            const lines = combined.split("\n");
            const nextRemainder = lines.pop() ?? "";

            return [
              lines.map((line) => line.replace(/\r$/, "")),
              {
                processedChars: contents.length,
                remainder: nextRemainder,
              },
            ];
          }).pipe(
            Effect.flatMap((lines) => Effect.forEach(lines, handleTraceLine, { discard: true })),
          ),
        ),
      ),
      Effect.ignore({ log: true }),
    ),
  );
  const traceFileName = path.basename(traceFilePath);
  yield* Stream.runForEach(fs.watch(traceFilePath), (event) => {
    const eventPath = event.path;
    const isTargetTraceEvent =
      eventPath === traceFilePath ||
      eventPath === traceFileName ||
      path.basename(eventPath) === traceFileName;
    if (!isTargetTraceEvent) return Effect.void;
    return readTraceDelta;
  }).pipe(Effect.ignoreCause({ log: true }), Effect.forkScoped);

  const finalizeTrace2Monitor = Effect.fn("finalizeTrace2Monitor")(function* () {
    yield* readTraceDelta;
    const finalLine = yield* Ref.modify(traceTailState, ({ processedChars, remainder }) => [
      remainder.trim(),
      {
        processedChars,
        remainder: "",
      },
    ]);
    if (finalLine.length > 0) {
      yield* handleTraceLine(finalLine);
    }
  });

  yield* Effect.addFinalizer(finalizeTrace2Monitor);

  return {
    env: {
      GIT_TRACE2_EVENT: traceFilePath,
    },
    flush: readTraceDelta,
  };
});

const GIT_CHECKOUT_PROGRESS_LINE = /Updating files:\s+(\d+)%\s+\((\d+)\/(\d+)\)/;

/** Parses `Updating files:  78% (2104/2700)` from git's stderr progress output. */
export function parseGitCheckoutProgressLine(
  line: string,
): { percent: number; completed: number; total: number } | null {
  const match = GIT_CHECKOUT_PROGRESS_LINE.exec(line);
  if (!match) return null;
  const percent = Number(match[1]);
  const completed = Number(match[2]);
  const total = Number(match[3]);
  if (!Number.isFinite(percent) || !Number.isFinite(completed) || !Number.isFinite(total)) {
    return null;
  }
  return { percent: Math.max(0, Math.min(100, percent)), completed, total };
}

const OUTPUT_LINE_SEPARATOR = /\r\n|\r|\n/;

const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const lenientUtf8Decoder = new TextDecoder("utf-8", { ignoreBOM: true });
const gb18030Decoder = new TextDecoder("gb18030", { ignoreBOM: true });
const CONSECUTIVE_CJK = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]{2}/u;
const CJK_BETWEEN_ASCII_LETTERS = /[A-Za-z][\u3000-\u303f\u4e00-\u9fff\uff00-\uffef][A-Za-z]/u;

// Leave an incomplete character at the output cap buffered while still rejecting invalid UTF-8.
const decodeStrictUtf8 = (bytes: Uint8Array, truncated: boolean): string => {
  if (!truncated) return strictUtf8Decoder.decode(bytes);
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, { stream: true });
};

const decodeUtf8OrGb18030 = (bytes: Uint8Array, truncated: boolean): string => {
  try {
    return decodeStrictUtf8(bytes, truncated);
  } catch {
    // Judge the bytes before flushing a character the output cap cut in half.
    const decoder = truncated ? new TextDecoder("gb18030", { ignoreBOM: true }) : gb18030Decoder;
    const fallback = decoder.decode(bytes, { stream: truncated });
    // A Western accented byte and the next ASCII letter can decode as one CJK character.
    return !fallback.includes("\uFFFD") &&
      CONSECUTIVE_CJK.test(fallback) &&
      !CJK_BETWEEN_ASCII_LETTERS.test(fallback)
      ? fallback + (truncated ? decoder.decode() : "")
      : lenientUtf8Decoder.decode(bytes);
  }
};

// Git emits file bytes unchanged. Split lines and NUL records so one GBK file
// or path does not send valid UTF-8 neighbours through the fallback encoding.
const decodeGitText = (bytes: Uint8Array, truncated = false): string => {
  try {
    return decodeStrictUtf8(bytes, truncated);
  } catch {
    let text = "";
    let start = 0;
    while (start < bytes.length) {
      let end = start;
      while (end < bytes.length && bytes[end] !== 0x0a && bytes[end] !== 0x00) end += 1;
      end = Math.min(end + 1, bytes.length);
      text += decodeUtf8OrGb18030(bytes.subarray(start, end), truncated && end === bytes.length);
      start = end;
    }
    return text;
  }
};

const collectOutput = Effect.fnUntraced(function* (
  input: Pick<GitVcsDriver.ExecuteGitInput, "operation" | "cwd" | "args">,
  stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>,
  maxOutputBytes: number,
  appendTruncationMarker: boolean,
  onLine: ((line: string) => Effect.Effect<void, never>) | undefined,
  keepLineCallbacksAfterTruncation = false,
  onTruncated?: Effect.Effect<void>,
  numstatPrefixLimit?: number,
): Effect.fn.Return<{ readonly text: string; readonly truncated: boolean }, GitCommandError> {
  // With callbacks continuing past the cap, lines are decoded by their own
  // decoder from the first byte so no character is ever split at the cap.
  const lineDecoder = keepLineCallbacksAfterTruncation && onLine ? new TextDecoder() : null;
  const lineStreamDecoder = new TextDecoder("utf-8", { ignoreBOM: true });
  const chunks: Array<Uint8Array> = [];
  let bytes = 0;
  let readingStats = numstatPrefixLimit !== undefined;
  let limit = numstatPrefixLimit ?? maxOutputBytes;
  let lineBuffer = "";
  let truncated = false;
  // A separator-free stream past the cap must not grow the line buffer
  // without bound; a line longer than this is not one the callbacks want.
  const maxPendingLineBytes = 64 * 1024;

  // Git redraws progress with a bare `\r` between updates and only ends the
  // line once the step is done, so `\r` has to count as a line break here.
  const emitCompleteLines = Effect.fnUntraced(function* (flush: boolean) {
    let separator = OUTPUT_LINE_SEPARATOR.exec(lineBuffer);
    while (separator) {
      const line = lineBuffer.slice(0, separator.index);
      lineBuffer = lineBuffer.slice(separator.index + separator[0].length);
      if (line.length > 0 && onLine) {
        yield* onLine(line);
      }
      separator = OUTPUT_LINE_SEPARATOR.exec(lineBuffer);
    }

    if (flush) {
      const trailing = lineBuffer;
      lineBuffer = "";
      if (trailing.length > 0 && onLine) {
        yield* onLine(trailing);
      }
    }
  });

  const processChunk = Effect.fnUntraced(function* (chunk: Uint8Array) {
    if (chunk.byteLength === 0) return;
    if (appendTruncationMarker && truncated) {
      if (lineDecoder) {
        lineBuffer += lineDecoder.decode(chunk, { stream: true });
        yield* emitCompleteLines(false);
        if (lineBuffer.length > maxPendingLineBytes) lineBuffer = "";
      }
      return;
    }
    const nextBytes = bytes + chunk.byteLength;
    if (readingStats) {
      // With -z only the boundary between the last path and the patch has two NULs.
      // It can straddle two pipe reads. Keep the full patch allowance in bytes,
      // before decoding filenames and hunks that may use different encodings.
      const split = chunks.at(-1)?.at(-1) === 0 && chunk[0] === 0;
      const separator = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).indexOf(
        "\0\0",
      );
      const end = split ? 1 : separator + 2;
      if ((split || separator >= 0) && bytes + end <= limit) {
        readingStats = false;
        limit = bytes + end + maxOutputBytes;
      }
    }
    if ((!appendTruncationMarker || readingStats) && nextBytes > limit) {
      return yield* new GitCommandError({
        ...gitCommandContext(input),
        detail: "Git printed more than SSHCode can read at once.",
        outputLength: nextBytes,
      });
    }

    const chunkToDecode =
      appendTruncationMarker && nextBytes > limit
        ? chunk.subarray(0, Math.max(0, limit - bytes))
        : chunk;
    bytes += chunkToDecode.byteLength;
    truncated = appendTruncationMarker && nextBytes > limit;

    if (truncated && onTruncated) yield* onTruncated;
    chunks.push(chunkToDecode);
    if (onLine) {
      lineBuffer += lineDecoder
        ? lineDecoder.decode(chunk, { stream: true })
        : lineStreamDecoder.decode(chunkToDecode, { stream: !truncated });
      yield* emitCompleteLines(false);
    }
  });

  yield* Stream.runForEach(stream, processChunk).pipe(
    Effect.catchTags({
      PlatformError: (cause) =>
        new GitCommandError({
          ...gitCommandContext(input),
          detail: "Git stopped answering. Try again.",
          cause,
        }),
    }),
  );

  if (onLine) {
    if (!truncated && !lineDecoder) lineBuffer += lineStreamDecoder.decode();
    if (lineDecoder) lineBuffer += lineDecoder.decode();
    yield* emitCompleteLines(true);
  }
  return {
    text: decodeGitText(Buffer.concat(chunks), truncated),
    truncated,
  };
});

/**
 * Ends Git's output streams once Git has ended. A hook can leave a program running that keeps them
 * open. What Git itself printed is in the pipe by then, so the first quiet moment is the end, or
 * five seconds of a program that never stops printing. That program goes on: what it still prints
 * is read and dropped.
 */
const outputUntilExit = Effect.fnUntraced(function* (
  child: Pick<ChildProcessSpawner.ChildProcessHandle, "exitCode">,
) {
  const settled = yield* Deferred.make<void>();
  let over = false;
  yield* child.exitCode.pipe(
    Effect.ignore,
    Effect.andThen(Effect.sleep("1 second")),
    Effect.andThen(Deferred.succeed(settled, undefined)),
    Effect.andThen(Effect.sleep("5 seconds")),
    Effect.andThen(Effect.sync(() => (over = true))),
    Effect.forkScoped,
  );
  // Two waits after another: a server that was busy for longer reads what is there in between.
  const quiet = Deferred.await(settled).pipe(Effect.andThen(Effect.sleep("100 millis")));
  return (output: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const pull = yield* Stream.toPull(output).pipe(Scope.provide(scope));
        let leftOpen = false;
        const end = Effect.suspend(() => {
          leftOpen = true;
          return Cause.done();
        });
        yield* Effect.addFinalizer((exit) =>
          leftOpen
            ? Effect.forever(pull).pipe(
                Effect.exit,
                Effect.andThen(Scope.close(scope, exit)),
                Effect.forkDetach,
              )
            : Scope.close(scope, exit),
        );
        return Stream.fromPull(
          Effect.succeed(
            Effect.suspend(() => (over ? end : Effect.raceFirst(pull, Effect.andThen(quiet, end)))),
          ),
        );
      }),
    );
});

/**
 * Git on Windows cannot create or delete a path longer than MAX_PATH (260)
 * unless `core.longpaths` is set. The OS-level LongPathsEnabled setting does not
 * cover it, and git leaves it off by default, so deep worktrees fail to check
 * out and fail midway through removal.
 *
 * Passed through `GIT_CONFIG_*` rather than `-c` so argv stays the same on every
 * platform and nothing is written to the user's config. The entry is appended
 * after any inherited ones. Windows env names are case-insensitive, so the
 * inherited count is found regardless of casing and updated under its own name.
 * A count git would reject is left alone so git still reports it.
 */
export const windowsLongPathConfigEnv = (
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv => {
  return platform === "win32" ? gitConfigEnv(platform, env, { "core.longpaths": "true" }) : {};
};

function gitConfigEnv(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  entries: Record<string, string>,
): NodeJS.ProcessEnv {
  const countKey =
    platform === "win32"
      ? (Object.keys(env).find((key) => key.toUpperCase() === "GIT_CONFIG_COUNT") ??
        "GIT_CONFIG_COUNT")
      : "GIT_CONFIG_COUNT";
  const inherited = env[countKey];
  if (
    inherited !== undefined &&
    inherited !== "" &&
    // Git parses the count with strtoul: leading whitespace, an optional sign
    // (only -0 is non-negative), digits, and nothing after them.
    /^[ \t\r\n\v\f]*(?:\+?\d+|-0+)/.exec(inherited)?.[0] !== inherited
  ) {
    return {};
  }
  let count = inherited === undefined || inherited === "" ? 0 : Number.parseInt(inherited, 10);
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(entries)) {
    result[`GIT_CONFIG_KEY_${count}`] = key;
    result[`GIT_CONFIG_VALUE_${count}`] = value;
    count++;
  }
  result[countKey] = String(count);
  return result;
}

/** Far longer than any status keeps its copy of the index. */
const INDEX_COPY_MAX_AGE_MS = 10 * 60_000;
// Git resolves ../ from the physical directory. Resolving it against a symlink
// ourselves can point at another project's index and lock.
const INDEX_PATH_ARGS = ["rev-parse", "--path-format=absolute", "--git-path", "index"] as const;

/** One path for each `--git-path` asked for. All lie in one folder, so a line break in it is in all. */
function splitGitPaths(stdout: string, count: number): ReadonlyArray<string> {
  const lines = stdout.replace(/\r?\n$/, "").split("\n");
  const size = lines.length / count;
  if (!Number.isInteger(size)) return [stdout.trim()];
  return Array.from({ length: count }, (_, index) =>
    lines
      .slice(index * size, (index + 1) * size)
      .join("\n")
      .trim(),
  );
}

export const makeGitVcsDriverCore = Effect.fn("makeGitVcsDriverCore")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const commandSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { worktreesDir } = yield* ServerConfig.ServerConfig;
  const managedWorktreesDir = realWorktreesDirectory(path, worktreesDir);
  const crypto = yield* Crypto.Crypto;
  const hostPlatform = yield* HostProcess.Platform;
  const parentEdits = yield* ParentEditsSnapshot.make;
  const readReviewFileStats = yield* ReviewFileStats.make;

  const watcherChoices = new Map<string, { readonly builtIn: boolean; readonly readAt: number }>();
  /**
   * `core.fsmonitor` is either true, for the watcher that is part of Git and makes status fast in
   * a large repository, or a command, which a repository from a stranger could bring along. Reading
   * the setting runs nothing, and the command never goes any further than here.
   */
  const usesBuiltInWatcher = Effect.fnUntraced(function* (cwd: string, args: readonly string[]) {
    if (
      !WATCHED_SUBCOMMANDS.has(gitSubcommand(args)) ||
      args.some((arg) => arg.startsWith("core.fsmonitor="))
    ) {
      return false;
    }
    const now = yield* Clock.currentTimeMillis;
    const known = watcherChoices.get(cwd);
    if (known !== undefined && now - known.readAt < WATCHER_CHOICE_TTL_MS) return known.builtIn;
    const builtIn = yield* executeRaw({
      operation: "GitVcsDriver.fileWatcher",
      cwd,
      args: ["config", "--type=bool", "--get", "core.fsmonitor"],
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    }).pipe(
      Effect.map((result) => result.exitCode === 0 && result.stdout.trim() === "true"),
      Effect.orElseSucceed(() => false),
    );
    watcherChoices.delete(cwd);
    if (watcherChoices.size >= WATCHER_CHOICE_CAPACITY)
      watcherChoices.delete(watcherChoices.keys().next().value!);
    watcherChoices.set(cwd, { builtIn, readAt: now });
    return builtIn;
  });

  const executeRaw: GitVcsDriver.GitVcsDriver["Service"]["execute"] = Effect.fnUntraced(
    function* (input) {
      const commandInput = {
        ...input,
        args: [...input.args],
      } as const;
      const timeoutMs = input.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : input.timeoutMs;
      const maxOutputBytes = input.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
      const appendTruncationMarker = input.appendTruncationMarker ?? false;

      const runGitCommand = Effect.fn("runGitCommand")(function* () {
        const trace2Monitor = yield* createTrace2Monitor(commandInput, input.progress).pipe(
          Effect.provideService(Path.Path, path),
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.mapError(
            (cause) =>
              new GitCommandError({
                ...gitCommandContext(commandInput),
                detail: "Git could not be started. Try again.",
                cause,
              }),
          ),
        );
        const builtInWatcher = yield* usesBuiltInWatcher(commandInput.cwd, commandInput.args);
        const env = {
          ...process.env,
          // Status polling runs beside the user's own git commands; without this,
          // `git status` takes index.lock to save its refreshed index.
          GIT_OPTIONAL_LOCKS: "0",
          ...englishGitMessages(process.env),
          ...input.env,
          ...trace2Monitor.env,
        };
        const spawnEnv = {
          ...env,
          ...gitConfigEnv(hostPlatform, env, {
            // Repository config must not start a watcher command or ext:: remote helpers.
            // `git config` starts neither, and has to answer what the repository says.
            ...(gitSubcommand(commandInput.args) === "config"
              ? {}
              : { "core.fsmonitor": String(builtInWatcher), "protocol.ext.allow": "never" }),
            ...(hostPlatform === "win32" ? { "core.longpaths": "true" } : {}),
          }),
        };
        const resolved = yield* resolveSpawnCommand("git", [], { env: spawnEnv });
        // A git.cmd wrapper would need cmd.exe, which cuts multi-line commit
        // messages at the first newline; leave that case to Node's lookup.
        const executable = resolved.shell ? "git" : resolved.command;
        const background = input.priority === "background" && hostPlatform !== "win32";
        const child = yield* commandSpawner
          .spawn(
            ChildProcess.make(
              background ? "nice" : executable,
              background ? ["-n", "15", executable, ...commandInput.args] : commandInput.args,
              {
                cwd: commandInput.cwd,
                env: spawnEnv,
                // An unwritten pipe leaves a program asking for input waiting forever.
                stdin: input.stdin === undefined ? "ignore" : "pipe",
                ...(background
                  ? { forceKillAfter: Duration.millis(input.forceKillAfterMs ?? 2_000) }
                  : {}),
              },
            ),
          )
          .pipe(
            Effect.mapError((cause) => {
              const failure = (detail: string) =>
                new GitCommandError({ ...gitCommandContext(commandInput), detail, cause });
              return isMissingGitCwdError(failure(""))
                ? failure("This project's folder is not there.")
                : failure("Could not start Git. Check that it is installed on this computer.");
            }),
          );

        const untilExit = yield* outputUntilExit(child);

        // A reader that stops early leaves Git blocked on a full pipe, and an uninterruptible
        // caller cannot interrupt the exit wait. Forked so the reader's own error is reported.
        const endGitOnError = <A>(effect: Effect.Effect<A, GitCommandError>) =>
          effect.pipe(
            Effect.onError(() =>
              Effect.forkScoped(Effect.ignore(child.kill({ forceKillAfter: "1 second" })), {
                startImmediately: true,
              }),
            ),
          );

        // Stop writing a bounded preview once its retained prefix is full.
        let stoppedAtLimit = false;
        const stopAtLimit =
          appendTruncationMarker &&
          input.stopAtOutputLimit &&
          !input.keepLineCallbacksAfterTruncation
            ? Effect.suspend(() => {
                stoppedAtLimit = true;
                return Effect.ignore(child.kill({ forceKillAfter: "1 second" }));
              })
            : undefined;

        const [stdout, stderr, exitCode, stdinWritten] = yield* Effect.all(
          [
            endGitOnError(
              collectOutput(
                commandInput,
                untilExit(child.stdout),
                maxOutputBytes,
                appendTruncationMarker,
                input.progress?.onStdoutLine,
                input.keepLineCallbacksAfterTruncation,
                stopAtLimit,
                input.numstatPrefixLimit,
              ),
            ),
            endGitOnError(
              collectOutput(
                commandInput,
                untilExit(child.stderr),
                maxOutputBytes,
                appendTruncationMarker,
                input.progress?.onStderrLine,
                input.keepLineCallbacksAfterTruncation,
              ),
            ),
            child.exitCode.pipe(
              // Stopping fails with a signal on POSIX and exits 1 through taskkill on Windows.
              Effect.matchEffect({
                onSuccess: (code) =>
                  Effect.succeed(stoppedAtLimit ? ChildProcessSpawner.ExitCode(0) : code),
                onFailure: (cause) =>
                  stoppedAtLimit
                    ? Effect.succeed(ChildProcessSpawner.ExitCode(0))
                    : Effect.fail(
                        new GitCommandError({
                          ...gitCommandContext(commandInput),
                          detail: "Git stopped answering. Try again.",
                          cause,
                        }),
                      ),
              }),
            ),
            Effect.result(
              input.stdin === undefined ? Effect.void : writeProgramInput(child, input.stdin),
            ),
          ],
          { concurrency: "unbounded" },
        );
        // A Git that gave up before reading all its input says why itself, by its code and stderr.
        if (exitCode === 0 && !stoppedAtLimit && Result.isFailure(stdinWritten)) {
          return yield* new GitCommandError({
            ...gitCommandContext(commandInput),
            detail: "Git stopped answering. Try again.",
            cause: stdinWritten.failure,
          });
        }
        // Otherwise the end of this scope ends every program that a hook left running, which Git
        // in a terminal never does.
        if (exitCode === 0 && !stoppedAtLimit) yield* Effect.ignore(child.unref);
        yield* trace2Monitor.flush;

        if (!input.allowNonZeroExit && exitCode !== 0) {
          const reason = classifyGitFailure(stderr.text);
          return yield* new GitCommandError({
            ...gitCommandContext(commandInput),
            ...(reason === null ? {} : { reason }),
            detail:
              gitFailureDetail({
                args: commandInput.args,
                stdout: stdout.text,
                stderr: stderr.text,
              }) ?? "Git could not finish this.",
            exitCode,
            stdoutLength: stdout.text.length,
            stderrLength: stderr.text.length,
          });
        }

        return {
          exitCode,
          stdout: stdout.text,
          stderr: stderr.text,
          stdoutTruncated: stdout.truncated,
          stderrTruncated: stderr.truncated,
        } satisfies GitVcsDriver.ExecuteGitResult;
      });

      const execution = runGitCommand().pipe(Effect.scoped);
      if (timeoutMs === null) {
        return yield* execution;
      }

      return yield* execution.pipe(
        Effect.timeoutOption(timeoutMs),
        Effect.flatMap((result) =>
          Effect.fromOption(
            result,
            () =>
              new GitCommandError({
                ...gitCommandContext(commandInput),
                detail: "Git took too long and was stopped.",
              }),
          ),
        ),
      );
    },
  );

  const execute: GitVcsDriver.GitVcsDriver["Service"]["execute"] = (input) =>
    executeRaw(input).pipe(
      withMetrics({
        counter: gitCommandsTotal,
        timer: gitCommandDuration,
        attributes: {
          operation: input.operation,
        },
      }),
      (execution) =>
        input.timeoutMs === null || (input.timeoutMs ?? DEFAULT_TIMEOUT_MS) > DEFAULT_TIMEOUT_MS
          ? execution
          : gitProcesses.withPermits(1)(execution),
      Effect.withSpan(input.operation, {
        kind: "client",
        attributes: {
          "git.operation": input.operation,
          "git.cwd": input.cwd,
          "git.args_count": input.args.length,
        },
      }),
    );

  const executeGit = (
    operation: string,
    cwd: string,
    args: readonly string[],
    options: ExecuteGitOptions = {},
  ): Effect.Effect<GitVcsDriver.ExecuteGitResult, GitCommandError> => {
    const subcommand = gitSubcommand(args);
    const run = (runArgs: ReadonlyArray<string>) =>
      execute({
        operation,
        cwd,
        args: runArgs,
        ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
        ...(subcommand === "push"
          ? { env: { ...options.env, LC_ALL: "C" } }
          : options.env !== undefined
            ? { env: options.env }
            : {}),
        allowNonZeroExit: true,
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        ...(options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
        ...(options.numstatPrefixLimit !== undefined
          ? { numstatPrefixLimit: options.numstatPrefixLimit }
          : {}),
        ...(options.appendTruncationMarker !== undefined
          ? { appendTruncationMarker: options.appendTruncationMarker }
          : {}),
        ...(options.stopAtOutputLimit ? { stopAtOutputLimit: true } : {}),
        ...(options.progress ? { progress: options.progress } : {}),
      });
    const again = options.runsAgain;
    const writesConfig =
      (subcommand === "config" && !args.some((arg) => arg.startsWith("--get"))) ||
      args.includes("--set-upstream-to");
    const runPastConfigLock = (
      retries: number,
    ): Effect.Effect<GitVcsDriver.ExecuteGitResult, GitCommandError> =>
      Effect.flatMap(writesConfig ? configWrites.withPermit(run(args)) : run(args), (result) =>
        retries > 0 && result.exitCode !== 0 && CONFIG_FILE_LOCKED.test(result.stderr)
          ? Effect.delay(runPastConfigLock(retries - 1), "50 millis")
          : Effect.succeed(result),
      );
    return runPastConfigLock(writesConfig ? CONFIG_LOCK_RETRIES : 0).pipe(
      Effect.flatMap((result) => {
        const matched =
          result.exitCode === 0
            ? undefined
            : again?.after.find((pattern) => pattern.test(result.stdout + result.stderr));
        if (again === undefined || matched === undefined) return Effect.succeed(result);
        again.onAgain?.(matched);
        return Effect.delay(run(again.args), "50 millis");
      }),
      Effect.flatMap((result) => {
        if (options.allowNonZeroExit || result.exitCode === 0) {
          return Effect.succeed(result);
        }
        const reason = classifyGitFailure(result.stderr);
        return Effect.fail(
          new GitCommandError({
            ...gitCommandContext({ operation, cwd, args }),
            ...(reason === null ? {} : { reason }),
            detail:
              gitFailureDetail({ args, stdout: result.stdout, stderr: result.stderr }) ??
              options.fallbackErrorDetail ??
              "Git could not finish this.",
            ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
            stdoutLength: result.stdout.length,
            stderrLength: result.stderr.length,
          }),
        );
      }),
    );
  };

  /**
   * A fetch that ends early when the remote does not answer, but not in the middle of a download.
   * Git cannot go on with a stopped one: the next fetch starts over, and what was received stays
   * behind as a `tmp_pack_*` file. Git is silent while it receives fewer than 100 objects, however
   * large they are, so the limit is longer from the remote's first words on.
   *
   * `args` need `--progress`, or Git says nothing at all.
   */
  const executeFetch = (
    operation: string,
    cwd: string,
    args: readonly string[],
    options: ExecuteGitOptions = {},
  ): Effect.Effect<GitVcsDriver.ExecuteGitResult, GitCommandError> =>
    Effect.gen(function* () {
      let heardAtMs = yield* Clock.currentTimeMillis;
      let silenceLimitMs = FETCH_ANSWER_LIMIT_MS;
      const silence = Effect.gen(function* () {
        for (;;) {
          const silentMs = (yield* Clock.currentTimeMillis) - heardAtMs;
          if (silentMs >= silenceLimitMs) break;
          yield* Effect.sleep(silenceLimitMs - silentMs);
        }
        return yield* new GitCommandError({
          ...gitCommandContext({ operation, cwd, args }),
          detail: "Git took too long and was stopped.",
        });
      });
      const fetching = executeGit(operation, cwd, args, {
        ...options,
        timeoutMs: null,
        appendTruncationMarker: true,
        progress: {
          onStderrLine: (line) =>
            Effect.map(Clock.currentTimeMillis, (nowMs) => {
              heardAtMs = nowMs;
              if (line.startsWith("remote: ")) silenceLimitMs = WRITE_FILES_TIMEOUT_MS;
            }),
        },
      });
      return yield* Effect.raceFirst(fetching, silence);
    });

  const executeGitWithStableDiagnostics = (
    operation: string,
    cwd: string,
    args: readonly string[],
    options: ExecuteGitOptions = {},
  ): Effect.Effect<GitVcsDriver.ExecuteGitResult, GitCommandError> =>
    executeGit(operation, cwd, args, {
      ...options,
      env: {
        ...options.env,
        LC_ALL: "C",
      },
    });

  const runGit = (
    operation: string,
    cwd: string,
    args: readonly string[],
    options: ExecuteGitOptions = {},
  ): Effect.Effect<void, GitCommandError> =>
    // Nobody reads this output, so a hook that prints a lot must not end the command.
    executeGit(operation, cwd, args, { ...options, appendTruncationMarker: true }).pipe(
      Effect.asVoid,
    );

  const runGitStdout = (
    operation: string,
    cwd: string,
    args: readonly string[],
    allowNonZeroExit = false,
  ): Effect.Effect<string, GitCommandError> =>
    executeGit(operation, cwd, args, { allowNonZeroExit }).pipe(
      Effect.map((result) => result.stdout),
    );

  /**
   * Runs `git worktree list --porcelain -z`. Git before 2.36 rejects `-z`, so a failed run
   * retries the line form and returns it NUL-delimited, the same shape as `-z` output.
   * The line form cannot carry paths that contain newlines.
   */
  const executeWorktreeList = Effect.fn("executeWorktreeList")(function* (
    operation: string,
    cwd: string,
    gitArgs: readonly string[],
    options: ExecuteGitOptions = {},
  ) {
    const args = [...gitArgs, "worktree", "list", "--porcelain"];
    const result = yield* executeGit(operation, cwd, [...args, "-z"], {
      ...options,
      allowNonZeroExit: true,
    });
    if (result.exitCode === 0) return result;
    const lineResult = yield* executeGit(operation, cwd, args, options);
    return { ...lineResult, stdout: lineResult.stdout.replaceAll("\n", "\0") };
  });

  const runGitStdoutWithOptions = (
    operation: string,
    cwd: string,
    args: readonly string[],
    options: ExecuteGitOptions = {},
  ): Effect.Effect<string, GitCommandError> =>
    executeGit(operation, cwd, args, options).pipe(
      Effect.map((result) =>
        result.stdoutTruncated ? `${result.stdout}${OUTPUT_TRUNCATED_MARKER}` : result.stdout,
      ),
    );

  const branchTip = (cwd: string, refName: string) =>
    executeGit(
      "GitVcsDriver.branchExists",
      cwd,
      ["show-ref", "--verify", "--hash", `refs/heads/${refName}`],
      {
        allowNonZeroExit: true,
        timeoutMs: 5_000,
      },
    ).pipe(Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : null)));

  const branchExists = (cwd: string, refName: string) =>
    branchTip(cwd, refName).pipe(Effect.map((tip) => tip !== null));

  const resolveAvailableBranchName = Effect.fn("resolveAvailableBranchName")(function* (
    cwd: string,
    requestedBranch: string,
  ) {
    // Exceeding the limit fails the command, so the set is never built from a partial list.
    const { stdout } = yield* executeGit(
      "GitVcsDriver.resolveAvailableBranchName",
      cwd,
      ["for-each-ref", "--format=%(refname:strip=2)", "refs/heads/"],
      { maxOutputBytes: 16 * 1024 * 1024 },
    );
    // Reserve case variants too: loose refs can live on case-insensitive filesystems.
    const branches = new Set(
      stdout
        .split("\n")
        .filter(Boolean)
        .map((name) => name.toLowerCase()),
    );
    // A branch nested under a name (`t3-fix/child`) blocks it as surely as one with the name.
    const blockedNames = new Set(branches);
    for (const branch of branches) {
      const segments = branch.split("/");
      for (let index = 1; index < segments.length; index += 1) {
        blockedNames.add(segments.slice(0, index).join("/"));
      }
    }
    // An ancestor ref blocks every suffix beneath it, so flatten to a sibling.
    const segments = requestedBranch.split("/");
    const blockedByParent = segments.some(
      (_, index) => index > 0 && branches.has(segments.slice(0, index).join("/").toLowerCase()),
    );
    const desiredBranch = blockedByParent ? segments.join("-") : requestedBranch;
    if (!blockedNames.has(desiredBranch.toLowerCase())) return desiredBranch;
    // Recurring tasks reuse one name on every run. A free suffix exists within
    // `blockedNames.size + 1` tries.
    for (let suffix = 1; ; suffix += 1) {
      const candidate = `${desiredBranch}-${suffix}`;
      if (!blockedNames.has(candidate.toLowerCase())) return candidate;
    }
  });

  /**
   * Whether the current branch tracks a branch of this repository, as every new one does with
   * `branch.autoSetupMerge=always`. That says where it was cut from, not that it was published.
   */
  const tracksLocalBranch = (cwd: string) =>
    runGitStdout(
      "GitVcsDriver.tracksLocalBranch",
      cwd,
      ["rev-parse", "--symbolic-full-name", "@{upstream}"],
      true,
    ).pipe(Effect.map((stdout) => stdout.startsWith("refs/heads/")));

  const resolveCurrentUpstream = Effect.fn("resolveCurrentUpstream")(function* (cwd: string) {
    const upstreamRef = yield* runGitStdout(
      "GitVcsDriver.resolveCurrentUpstream",
      cwd,
      ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
      true,
    ).pipe(Effect.map((stdout) => remoteRefFromShortName(stdout.trim())));

    if (upstreamRef.length === 0 || upstreamRef === "@{upstream}") {
      return null;
    }

    const remoteNames = yield* resolveGitCommonDir(cwd).pipe(
      Effect.flatMap(cachedRemoteNames),
      Effect.map((names) => parseRemoteNames(names.join("\n"))),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
    const upstream = parseUpstreamRefWithRemoteNames(upstreamRef, remoteNames);
    if (upstream !== null) return upstream;
    if (yield* tracksLocalBranch(cwd)) return null;
    return parseUpstreamRefByFirstSeparator(upstreamRef);
  });

  const fetchRemoteForStatus = (
    gitCommonDir: string,
    remoteName: string,
  ): Effect.Effect<void, GitCommandError> => {
    const fetchCwd =
      path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
    // `--no-auto-gc` (a synonym of `--no-auto-maintenance` that older Git also knows) keeps
    // this poll from starting `git gc --auto`. When that gc fails, for example on a repository
    // with missing objects, Git retries it on every fetch and leaves a full-size `tmp_pack_*`
    // behind each time, so a background poll could fill the disk.
    return executeGit(
      "GitVcsDriver.fetchRemoteForStatus",
      fetchCwd,
      // A concurrent pull owns FETCH_HEAD; background refreshes must leave it alone.
      [
        "--git-dir",
        gitCommonDir,
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-auto-gc",
        "--no-write-fetch-head",
        "--",
        remoteName,
      ],
      {
        env: STATUS_UPSTREAM_REFRESH_ENV,
        fallbackErrorDetail: "Background Git fetch exited with a non-zero status.",
        timeoutMs: Duration.toMillis(STATUS_UPSTREAM_REFRESH_TIMEOUT),
      },
    ).pipe(Effect.asVoid);
  };

  const readGitCommonDir = Effect.fn("readGitCommonDir")(function* (cwd: string) {
    // Git reports relative paths from the physical cwd, which can differ from a symlink.
    const commonDirResult = yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.resolveRepositoryPaths.commonDir",
      cwd,
      ["rev-parse", "--git-common-dir"],
      {
        timeoutMs: 5_000,
        allowNonZeroExit: true,
      },
    );
    if (commonDirResult.exitCode !== 0) {
      const stderr = commonDirResult.stderr.trim();
      if (isNonRepositoryGitStderr(stderr)) {
        return null;
      }
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.resolveRepositoryPaths.commonDir",
          cwd,
          args: ["rev-parse", "--git-common-dir"],
        }),
        detail: "Git could not find this project's repository. Check that its folder is there.",
        exitCode: commonDirResult.exitCode,
        stdoutLength: commonDirResult.stdout.length,
        stderrLength: commonDirResult.stderr.length,
      });
    }

    const commonDirOutput = commonDirResult.stdout.trim();
    const physicalCwd = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd));
    const resolvedGitCommonDir = path.isAbsolute(commonDirOutput)
      ? path.normalize(commonDirOutput)
      : path.resolve(physicalCwd, commonDirOutput);
    return yield* fileSystem
      .realPath(resolvedGitCommonDir)
      .pipe(Effect.orElseSucceed(() => resolvedGitCommonDir));
  });

  const readWorktreeRoot = Effect.fn("readWorktreeRoot")(function* (cwd: string) {
    const result = yield* executeGit(
      "GitVcsDriver.resolveRepositoryPaths.worktreeRoot",
      cwd,
      ["rev-parse", "--show-toplevel"],
      {
        timeoutMs: 5_000,
        allowNonZeroExit: true,
      },
    );
    // Git terminates --show-toplevel with exactly one "\n" on every platform (stdout is
    // binary mode on Windows). Whitespace before it belongs to the path and must survive,
    // because this root becomes the editor target for every repository-relative status path.
    const output = result.stdout.endsWith("\n") ? result.stdout.slice(0, -1) : result.stdout;
    return result.exitCode === 0 && output.length > 0
      ? path.normalize(path.isAbsolute(output) ? output : path.resolve(cwd, output))
      : null;
  });

  const resolveRepositoryPathsUncached = Effect.fn("resolveRepositoryPathsUncached")(function* (
    cwd: string,
  ) {
    const gitCommonDir = yield* readGitCommonDir(cwd);
    if (gitCommonDir === null) return null;
    const [worktreeRoot, currentBranchResult] = yield* Effect.all(
      [
        readWorktreeRoot(cwd),
        executeGit(
          "GitVcsDriver.resolveRepositoryPaths.currentBranch",
          cwd,
          ["symbolic-ref", "--quiet", "HEAD"],
          {
            timeoutMs: 5_000,
            allowNonZeroExit: true,
          },
        ),
      ],
      { concurrency: 2 },
    );

    return {
      gitCommonDir,
      worktreeRoot,
      currentBranch: branchNameFromHeadRef(currentBranchResult.stdout),
    } satisfies GitRepositoryPaths;
  });

  const resolveReviewWorktreeRoot = Effect.fn("resolveReviewWorktreeRoot")(function* (cwd: string) {
    const worktreeRoot = yield* readWorktreeRoot(cwd);
    if (worktreeRoot !== null) return { worktreeRoot, currentBranch: null };
    // Full discovery tells bare and non-repository directories apart from real Git failures.
    return yield* resolveRepositoryPathsUncached(cwd);
  });

  const repositoryPathsCache = yield* Cache.makeWith(
    (cwd: string) => resolveRepositoryPathsUncached(cwd),
    {
      capacity: REPOSITORY_PATHS_CACHE_CAPACITY,
      timeToLive: Exit.match({
        onSuccess: (repositoryPaths) =>
          repositoryPaths === null ? NON_REPOSITORY_PATHS_CACHE_TTL : REPOSITORY_PATHS_CACHE_TTL,
        onFailure: () => Duration.zero,
      }),
    },
  );
  const repositoryPathsRefreshCache = yield* Cache.makeWith(
    (cwd: string) =>
      Cache.invalidate(repositoryPathsCache, cwd).pipe(
        Effect.andThen(Cache.get(repositoryPathsCache, cwd)),
      ),
    {
      capacity: REPOSITORY_PATHS_CACHE_CAPACITY,
      timeToLive: Exit.match({
        onSuccess: (repositoryPaths) =>
          repositoryPaths === null
            ? NON_REPOSITORY_PATHS_CACHE_TTL
            : REPOSITORY_PATHS_REFRESH_COALESCE_TTL,
        onFailure: () => Duration.zero,
      }),
    },
  );
  const normalizeRepositoryPathsCacheKey = (cwd: string) => path.normalize(path.resolve(cwd));
  const resolveRepositoryPaths = (cwd: string, refresh = false) => {
    const cacheKey = normalizeRepositoryPathsCacheKey(cwd);
    return Cache.get(refresh ? repositoryPathsRefreshCache : repositoryPathsCache, cacheKey);
  };

  /** For a folder that now holds another repository, and everything remembered below it. */
  const forgetRepositoryPathsIn = Effect.fnUntraced(function* (folder: string) {
    const root = normalizeRepositoryPathsCacheKey(folder);
    for (const cache of [repositoryPathsRefreshCache, repositoryPathsCache]) {
      for (const key of yield* Cache.keys(cache)) {
        if (key === root || key.startsWith(`${root}${path.sep}`)) {
          yield* Cache.invalidate(cache, key);
        }
      }
    }
  });

  const remoteNamesCache = yield* Cache.makeWith(
    (gitCommonDir: string) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fetchCwd =
          path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
        return yield* runGitStdout("GitVcsDriver.listRemoteNames", fetchCwd, [
          "--git-dir",
          gitCommonDir,
          "remote",
        ]).pipe(Effect.map(parseRemoteNamesInGitOrder));
      }),
    {
      capacity: 2_048,
      timeToLive: Exit.match({
        onSuccess: () => STATUS_REMOTE_NAMES_CACHE_TTL,
        onFailure: () => Duration.zero,
      }),
    },
  );
  const defaultBranchCache = yield* Cache.makeWith(
    (gitCommonDir: string) =>
      Effect.gen(function* () {
        const primary = primaryStatusRemote(yield* Cache.get(remoteNamesCache, gitCommonDir));
        if (!primary) return null;
        const path = yield* Path.Path;
        const fetchCwd =
          path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
        return yield* executeGit(
          "GitVcsDriver.statusDetails.defaultBranch",
          fetchCwd,
          ["--git-dir", gitCommonDir, "symbolic-ref", `refs/remotes/${primary}/HEAD`],
          { allowNonZeroExit: true },
        ).pipe(
          Effect.map((result) => {
            if (result.exitCode !== 0) return null;
            return parseDefaultBranchFromRemoteHeadRef(result.stdout, primary);
          }),
        );
      }),
    {
      capacity: 2_048,
      timeToLive: Exit.match({
        onSuccess: () => STATUS_DEFAULT_BRANCH_CACHE_TTL,
        onFailure: () => Duration.zero,
      }),
    },
  );
  const invalidateStatusStaticCaches = (cwd: string, gitCommonDir?: string | null) =>
    Effect.gen(function* () {
      const commonDir =
        gitCommonDir === undefined
          ? (yield* resolveRepositoryPaths(cwd).pipe(
              Effect.catchTags({ GitCommandError: () => Effect.succeed(null) }),
            ))?.gitCommonDir
          : gitCommonDir;
      const cacheKey = commonDir ?? normalizeRepositoryPathsCacheKey(cwd);
      yield* Cache.invalidate(defaultBranchCache, cacheKey);
      yield* Cache.invalidate(remoteNamesCache, cacheKey);
    });

  // A new remote rewrites the config, and a new default branch its HEAD, so a changed file
  // drops the cached answers at once. Reading them then costs no Git process.
  const statusStaticStamps = new Map<string, string>();
  const dropChangedStatusStaticCaches = (gitCommonDir: string) =>
    Effect.gen(function* () {
      const names = yield* Cache.getOption(remoteNamesCache, gitCommonDir);
      const primary = (Option.isSome(names) && primaryStatusRemote(names.value)) || "origin";
      const stamp = ["config", `refs/remotes/${primary}/HEAD`, "reftable/tables.list"]
        .map((file) => {
          try {
            const { ino, size, mtimeNs } = NodeFS.statSync(path.join(gitCommonDir, file), {
              bigint: true,
            });
            return `${ino}:${size}:${mtimeNs}`;
          } catch {
            return "";
          }
        })
        .join("\0");
      if (statusStaticStamps.get(gitCommonDir) === stamp) return;
      statusStaticStamps.delete(gitCommonDir);
      statusStaticStamps.set(gitCommonDir, stamp);
      if (statusStaticStamps.size > REPOSITORY_PATHS_CACHE_CAPACITY) {
        statusStaticStamps.delete(statusStaticStamps.keys().next().value!);
      }
      yield* invalidateStatusStaticCaches(gitCommonDir, gitCommonDir);
    });
  const cachedRemoteNames = (gitCommonDir: string) =>
    dropChangedStatusStaticCaches(gitCommonDir).pipe(
      Effect.andThen(Cache.get(remoteNamesCache, gitCommonDir)),
    );
  const cachedDefaultBranch = (gitCommonDir: string) =>
    dropChangedStatusStaticCaches(gitCommonDir).pipe(
      Effect.andThen(Cache.get(defaultBranchCache, gitCommonDir)),
    );

  const resolveGitCommonDir = Effect.fn("resolveGitCommonDir")(function* (cwd: string) {
    const repositoryPaths = yield* resolveRepositoryPaths(cwd);
    if (repositoryPaths !== null) {
      return repositoryPaths.gitCommonDir;
    }
    return yield* new GitCommandError({
      ...gitCommandContext({
        operation: "GitVcsDriver.resolveGitCommonDir",
        cwd,
        args: ["rev-parse", "--git-common-dir"],
      }),
      detail: "This folder has no Git repository.",
    });
  });

  const statusRemoteRefreshFailureCounts = new Map<string, number>();
  const statusRemoteRefreshFailureKey = (cacheKey: StatusRemoteRefreshCacheKey) =>
    `${cacheKey.gitCommonDir}\0${cacheKey.remoteName}`;
  const recordStatusRemoteRefreshFailure = (cacheKey: StatusRemoteRefreshCacheKey) => {
    const key = statusRemoteRefreshFailureKey(cacheKey);
    const nextCount = (statusRemoteRefreshFailureCounts.get(key) ?? 0) + 1;
    statusRemoteRefreshFailureCounts.delete(key);
    statusRemoteRefreshFailureCounts.set(key, nextCount);
    if (statusRemoteRefreshFailureCounts.size > STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY) {
      const oldestKey = statusRemoteRefreshFailureCounts.keys().next().value;
      if (oldestKey !== undefined) {
        statusRemoteRefreshFailureCounts.delete(oldestKey);
      }
    }
  };
  const clearStatusRemoteRefreshFailures = (cacheKey: StatusRemoteRefreshCacheKey) => {
    statusRemoteRefreshFailureCounts.delete(statusRemoteRefreshFailureKey(cacheKey));
  };
  const refreshStatusRemoteCacheEntry = Effect.fn("refreshStatusRemoteCacheEntry")(function* (
    cacheKey: StatusRemoteRefreshCacheKey,
  ) {
    return yield* fetchRemoteForStatus(cacheKey.gitCommonDir, cacheKey.remoteName).pipe(
      Effect.tap(() => Effect.sync(() => clearStatusRemoteRefreshFailures(cacheKey))),
      Effect.tapError(() => Effect.sync(() => recordStatusRemoteRefreshFailure(cacheKey))),
      Effect.tapCause((cause) => Effect.logWarning("Background Git fetch failed", cause)),
      Effect.as(true as const),
    );
  });

  const statusRemoteRefreshCache = yield* Cache.makeWith(refreshStatusRemoteCacheEntry, {
    capacity: STATUS_UPSTREAM_REFRESH_CACHE_CAPACITY,
    // A failed background fetch is intentionally cached and exponentially
    // backed off. Status reads swallow this failure and use the last fetched
    // refs, so repeated thread mounts cannot turn a slow or unavailable remote
    // into a repository-wide Git subprocess storm.
    timeToLive: (exit, cacheKey) =>
      Exit.isSuccess(exit)
        ? STATUS_UPSTREAM_REFRESH_INTERVAL
        : statusUpstreamRefreshFailureCooldown(
            statusRemoteRefreshFailureCounts.get(statusRemoteRefreshFailureKey(cacheKey)) ?? 1,
          ),
  });

  // Fetches a status has waited long enough for. The next ones do not wait again.
  const slowStatusFetches = new Set<string>();
  const refreshStatusUpstreamIfStale = Effect.fn("refreshStatusUpstreamIfStale")(function* (
    cwd: string,
  ) {
    const upstream = yield* resolveCurrentUpstream(cwd);
    if (!upstream) return;
    const gitCommonDir = yield* resolveGitCommonDir(cwd);
    const cacheKey = new StatusRemoteRefreshCacheKey({
      gitCommonDir,
      remoteName: upstream.remoteName,
    });
    const slowKey = statusRemoteRefreshFailureKey(cacheKey);
    if (slowStatusFetches.has(slowKey)) return;
    // The cache loader logs failed attempts; cache hits keep using the last fetched refs.
    const refresh = yield* Cache.get(statusRemoteRefreshCache, cacheKey).pipe(
      Effect.ignore,
      Effect.ensuring(Effect.sync(() => slowStatusFetches.delete(slowKey))),
      Effect.forkDetach({ startImmediately: true }),
    );
    const finished = yield* Fiber.join(refresh).pipe(
      Effect.timeoutOption(STATUS_UPSTREAM_REFRESH_WAIT),
    );
    if (Option.isNone(finished) && refresh.pollUnsafe() === undefined) {
      slowStatusFetches.add(slowKey);
    }
  });

  const resolveDefaultBranchName = (
    cwd: string,
    remoteName: string,
  ): Effect.Effect<string | null, GitCommandError> =>
    executeGit(
      "GitVcsDriver.resolveDefaultBranchName",
      cwd,
      ["symbolic-ref", `refs/remotes/${remoteName}/HEAD`],
      { allowNonZeroExit: true },
    ).pipe(
      Effect.map((result) => {
        if (result.exitCode !== 0) {
          return null;
        }
        return parseDefaultBranchFromRemoteHeadRef(result.stdout, remoteName);
      }),
    );

  const remoteBranchExists: GitVcsDriver.GitVcsDriver["Service"]["remoteBranchExists"] = (input) =>
    executeGit(
      "GitVcsDriver.remoteBranchExists",
      input.cwd,
      ["show-ref", "--verify", "--quiet", `refs/remotes/${input.remoteName}/${input.refName}`],
      {
        allowNonZeroExit: true,
      },
    ).pipe(Effect.map((result) => result.exitCode === 0));

  const remoteExists: GitVcsDriver.GitVcsDriver["Service"]["remoteExists"] = (input) =>
    executeGit(
      "GitVcsDriver.remoteExists",
      input.cwd,
      ["remote", "get-url", "--", input.remoteName],
      {
        allowNonZeroExit: true,
      },
    ).pipe(Effect.map((result) => result.exitCode === 0));

  const listRemoteNames = (
    cwd: string,
    gitCommonDir?: string,
  ): Effect.Effect<ReadonlyArray<string>, GitCommandError> =>
    gitCommonDir
      ? cachedRemoteNames(gitCommonDir)
      : runGitStdout("GitVcsDriver.listRemoteNames", cwd, ["remote"]).pipe(
          Effect.map(parseRemoteNamesInGitOrder),
        );

  /**
   * Whether the branch is a fork's pull request as SSHCode opens one: "t3code/pr-7/fix" for its
   * "fix", or "maria/main" for the main of maria's fork. New commits belong on the fork's branch.
   */
  const isForkPullRequestBranch = Effect.fn("isForkPullRequestBranch")(function* (
    cwd: string,
    branch: string,
    upstream: { readonly remoteName: string; readonly branchName: string },
  ) {
    // Also in the clone of one's own fork, where the fork is the primary remote. A branch that was
    // only named like one follows another branch, such as the main it was cut from.
    const opened = PULL_REQUEST_BRANCH.exec(branch)?.[1];
    if (opened !== undefined && opened !== sanitizeBranchFragment(upstream.branchName))
      return false;
    const primaryRemote = yield* findPrimaryRemoteName(cwd).pipe(Effect.orElseSucceed(() => null));
    if (opened !== undefined) {
      if (upstream.remoteName !== primaryRemote) return true;
      // The main of one's own fork, or the project's, from which somebody cut a branch by this
      // name. Only a pull request that was opened here may write to it.
      const defaultBranch = yield* resolveDefaultBranchName(cwd, upstream.remoteName).pipe(
        Effect.orElseSucceed(() => null),
      );
      const isDefault =
        defaultBranch === null
          ? upstream.branchName === "main" || upstream.branchName === "master"
          : upstream.branchName === defaultBranch;
      if (!isDefault) return true;
      const head = yield* readConfigValue(cwd, `branch.${branch}.${PULL_REQUEST_HEAD_KEY}`).pipe(
        Effect.orElseSucceed(() => null),
      );
      return head === `${upstream.remoteName}/${upstream.branchName}`;
    }
    // Another fork's pull request tracks the fork's remote, never the project's own.
    if (primaryRemote !== null && upstream.remoteName === primaryRemote) return false;
    if (branch === `${upstream.remoteName}/${upstream.branchName}`) return true;
    const url = yield* readConfigValue(cwd, `remote.${upstream.remoteName}.url`).pipe(
      Effect.orElseSucceed(() => null),
    );
    const owner = url === null ? undefined : normalizeGitRemoteUrl(url).split("/").at(-2);
    return (
      owner !== undefined &&
      branch.toLowerCase() === `${owner}/${upstream.branchName}`.toLowerCase()
    );
  });

  const findPrimaryRemoteName = (cwd: string, gitCommonDir?: string) =>
    listRemoteNames(cwd, gitCommonDir).pipe(
      Effect.map((remotes) => (remotes.includes("origin") ? "origin" : (remotes[0] ?? null))),
    );

  const resolvePrimaryRemoteName = Effect.fn("resolvePrimaryRemoteName")(function* (cwd: string) {
    const remote = yield* findPrimaryRemoteName(cwd);
    if (remote !== null) return remote;
    return yield* new GitCommandError({
      ...gitCommandContext({
        operation: "GitVcsDriver.resolvePrimaryRemoteName",
        cwd,
        args: ["remote"],
      }),
      detail: "This repository has no remote. Add one first.",
    });
  });

  const resolveExplicitPushRemoteName = Effect.fn("resolveExplicitPushRemoteName")(function* (
    cwd: string,
    refName: string,
  ) {
    const branchPushRemote = yield* runGitStdout(
      "GitVcsDriver.resolvePushRemoteName.branchPushRemote",
      cwd,
      ["config", "--get", `branch.${refName}.pushRemote`],
      true,
    ).pipe(Effect.map((stdout) => stdout.trim()));
    if (branchPushRemote.length > 0) {
      return branchPushRemote;
    }

    const pushDefaultRemote = yield* runGitStdout(
      "GitVcsDriver.resolvePushRemoteName.remotePushDefault",
      cwd,
      ["config", "--get", "remote.pushDefault"],
      true,
    ).pipe(Effect.map((stdout) => stdout.trim()));
    if (pushDefaultRemote.length > 0) {
      return pushDefaultRemote;
    }

    return null;
  });

  const resolvePushRemote = Effect.fn("resolvePushRemote")(function* (
    cwd: string,
    refName: string,
  ) {
    const explicitPushRemote = yield* resolveExplicitPushRemoteName(cwd, refName);
    if (explicitPushRemote !== null) {
      return { name: explicitPushRemote, needsUpstream: false };
    }

    // A branch can name its remote before the first push. A differently named
    // merge ref points at the base and must not redirect publication there.
    const [remote, mergeRef] = yield* Effect.all(
      [
        readConfigValue(cwd, `branch.${refName}.remote`),
        readConfigValue(cwd, `branch.${refName}.merge`),
      ],
      { concurrency: 2 },
    );
    if (remote && remote !== "." && (mergeRef === null || mergeRef === `refs/heads/${refName}`)) {
      return { name: remote, needsUpstream: mergeRef === null };
    }

    return {
      name: yield* findPrimaryRemoteName(cwd).pipe(Effect.orElseSucceed(() => null)),
      needsUpstream: false,
    };
  });

  const ensureRemote: GitVcsDriver.GitVcsDriver["Service"]["ensureRemote"] = Effect.fn(
    "ensureRemote",
  )(function* (input) {
    const preferredName = sanitizeRemoteName(input.preferredName);
    const normalizedTargetUrl = normalizeGitRemoteUrl(input.url);
    const remoteFetchUrls = yield* runGitStdout(
      "GitVcsDriver.ensureRemote.listRemoteUrls",
      input.cwd,
      ["remote", "-v"],
    ).pipe(Effect.map((stdout) => parseRemoteFetchUrls(stdout)));

    for (const [remoteName, remoteUrl] of remoteFetchUrls.entries()) {
      if (normalizeGitRemoteUrl(remoteUrl) === normalizedTargetUrl) {
        return remoteName;
      }
    }

    // Git expands url.*.insteadOf in "remote -v". The configured fetch URL
    // still identifies the repository when the caller uses another transport.
    if (remoteFetchUrls.size > 0) {
      const configured = yield* runGitStdout(
        "GitVcsDriver.ensureRemote.configuredUrls",
        input.cwd,
        ["config", "--null", "--get-regexp", "^remote\\..*\\.url$"],
        true,
      );
      for (const [name, url] of parseConfiguredRemoteUrls(configured)) {
        if (normalizeGitRemoteUrl(url) === normalizedTargetUrl) return name;
      }
    }

    let remoteName = preferredName;
    let suffix = 1;
    while (remoteFetchUrls.has(remoteName)) {
      remoteName = `${preferredName}-${suffix}`;
      suffix += 1;
    }

    yield* runGit("GitVcsDriver.ensureRemote.add", input.cwd, [
      "remote",
      "add",
      "--",
      remoteName,
      input.url,
    ]);
    return remoteName;
  });

  // Read the two settings for this comparison from one copy of the branch config.
  const readBranchComparison = Effect.fn("readBranchComparison")(function* (
    cwd: string,
    refName: string,
    commitKey: typeof GitVcsDriver.BRANCH_START_COMMIT_KEY | typeof GitVcsDriver.PUSHED_COMMIT_KEY,
  ) {
    const branch = refName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const output = yield* runGitStdout(
      "GitVcsDriver.readBranchComparison.config",
      cwd,
      ["config", "--null", "--get-regexp", `^branch\\.${branch}\\.(gh-merge-base|${commitKey})$`],
      true,
    );
    const settings = new Map(
      output.split("\0").map((entry) => {
        const [key = "", ...value] = entry.split("\n");
        return [key, value.join("\n").trim()] as const;
      }),
    );
    return {
      base: settings.get(`branch.${refName}.gh-merge-base`) ?? "",
      commit: settings.get(`branch.${refName}.${commitKey}`) ?? "",
    };
  });

  // Where a branch began when that was a commit without a branch, so Changes shows its own work.
  const readBranchStartCommit = Effect.fn("readBranchStartCommit")(function* (
    cwd: string,
    recorded: string,
  ) {
    if (!/^[0-9a-f]{40,64}$/u.test(recorded)) return null;
    // A rebase can leave the old start behind for Git to delete later.
    const commit = yield* runGitStdout(
      "GitVcsDriver.readBranchStartCommit.verify",
      cwd,
      ["rev-parse", "--verify", "--quiet", "--short=12", `${recorded}^{commit}`],
      true,
    ).pipe(Effect.map((stdout) => stdout.trim()));
    return commit.length > 0 ? commit : null;
  });

  // `allowRemoteOfCurrent` lets the review diff compare the default branch with its remote copy.
  const resolveBaseBranchForNoUpstream = Effect.fn("resolveBaseBranchForNoUpstream")(function* (
    cwd: string,
    refName: string,
    options?: {
      readonly allowRemoteOfCurrent?: boolean;
      readonly gitCommonDir?: string;
      /** The branch's gh-merge-base, or "" for none, where the caller has read it. */
      readonly configuredBase?: string;
    },
  ) {
    const review = options?.allowRemoteOfCurrent
      ? yield* readBranchComparison(cwd, refName, GitVcsDriver.BRANCH_START_COMMIT_KEY)
      : null;
    const configuredBaseBranch =
      options?.configuredBase ??
      review?.base ??
      (yield* readConfigValue(cwd, `branch.${refName}.gh-merge-base`)) ??
      "";
    if (review && !configuredBaseBranch) {
      const startCommit = yield* readBranchStartCommit(cwd, review.commit);
      if (startCommit !== null) return startCommit;
    }

    const primaryRemoteName = yield* findPrimaryRemoteName(cwd, options?.gitCommonDir).pipe(
      Effect.orElseSucceed(() => null),
    );
    const defaultBranch =
      primaryRemoteName === null
        ? null
        : primaryRemoteName === "origin" && options?.gitCommonDir
          ? yield* cachedDefaultBranch(options.gitCommonDir)
          : yield* resolveDefaultBranchName(cwd, primaryRemoteName);
    const candidates = [
      configuredBaseBranch.length > 0 ? configuredBaseBranch : null,
      defaultBranch,
      ...DEFAULT_BASE_BRANCH_CANDIDATES,
    ];

    for (const candidate of candidates) {
      if (!candidate) {
        continue;
      }

      const remotePrefix =
        primaryRemoteName && primaryRemoteName !== "origin" ? `${primaryRemoteName}/` : null;
      const normalizedCandidate = candidate.startsWith("origin/")
        ? candidate.slice("origin/".length)
        : remotePrefix && candidate.startsWith(remotePrefix)
          ? candidate.slice(remotePrefix.length)
          : candidate;
      if (normalizedCandidate.length === 0) {
        continue;
      }
      if (normalizedCandidate === refName) {
        if (
          options?.allowRemoteOfCurrent &&
          primaryRemoteName &&
          (yield* remoteBranchExists({
            cwd,
            remoteName: primaryRemoteName,
            refName: normalizedCandidate,
          }))
        ) {
          return `refs/remotes/${primaryRemoteName}/${normalizedCandidate}`;
        }
        continue;
      }

      if (
        primaryRemoteName &&
        (yield* remoteBranchExists({
          cwd,
          remoteName: primaryRemoteName,
          refName: normalizedCandidate,
        }))
      ) {
        return `refs/remotes/${primaryRemoteName}/${normalizedCandidate}`;
      }

      if (yield* branchExists(cwd, normalizedCandidate)) {
        return `refs/heads/${normalizedCandidate}`;
      }
    }

    return null;
  });

  const readPushedCommit = (cwd: string, branch: string) =>
    readConfigValue(cwd, `branch.${branch}.${GitVcsDriver.PUSHED_COMMIT_KEY}`).pipe(
      Effect.map((commit) => (commit && /^[0-9a-f]{40,64}$/.test(commit) ? commit : null)),
    );

  /** A branch's commits over its base, and how many of those a branch without upstream must push. */
  const countCommitsOverBase = Effect.fn("countCommitsOverBase")(
    function* (cwd: string, refName: string, gitCommonDir?: string) {
      const { base, commit: pushed } = yield* readBranchComparison(
        cwd,
        refName,
        GitVcsDriver.PUSHED_COMMIT_KEY,
      );
      const baseRef = yield* resolveBaseBranchForNoUpstream(cwd, refName, {
        configuredBase: base,
        ...(gitCommonDir ? { gitCommonDir } : {}),
      });
      // With no base to compare with, such as before the first push, the commits no remote has count.
      if (!baseRef && (yield* findPrimaryRemoteName(cwd)) === null) {
        return { overBase: 0, unpushed: 0 };
      }

      const branchRef = `refs/heads/${refName}`;
      const count = (range: ReadonlyArray<string>) =>
        executeGit(
          "GitVcsDriver.countCommitsOverBase",
          cwd,
          ["rev-list", "--count", ...range, "--"],
          { allowNonZeroExit: true },
        ).pipe(
          Effect.map((result) =>
            result.exitCode === 0 ? Number.parseInt(result.stdout.trim(), 10) || 0 : null,
          ),
        );
      const overBase =
        (yield* count(
          baseRef ? [`${baseRef}..${branchRef}`] : [branchRef, "--not", "--remotes"],
        )) ?? 0;
      const sincePush =
        overBase > 0 && /^[0-9a-f]{40,64}$/.test(pushed)
          ? yield* count([`${pushed}..${branchRef}`])
          : null;
      return { overBase, unpushed: Math.min(overBase, sincePush ?? overBase) };
    },
    Effect.orElseSucceed(() => ({ overBase: 0, unpushed: 0 })),
  );

  const readStatusDetailsRemote = Effect.fn("readStatusDetailsRemote")(function* (cwd: string) {
    // Recheck both names together after fetching: the checkout can change during a fetch.
    // Git writes HEAD first, even when it then exits nonzero for a missing upstream.
    const args = ["rev-parse", "--symbolic-full-name", "HEAD", "@{upstream}", "--"];
    const branchResult = yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.statusDetailsRemote.branch",
      cwd,
      args,
      { allowNonZeroExit: true },
    ).pipe(
      Effect.catchTags({
        GitCommandError: (error) =>
          isMissingGitCwdError(error) ? Effect.succeed(null) : Effect.fail(error),
      }),
    );

    if (branchResult === null) {
      return NON_REPOSITORY_REMOTE_STATUS_DETAILS;
    }
    const [head = "", upstream = ""] = branchResult.stdout.split(/\r?\n/);
    let branch = branchNameFromHeadRef(head);
    if (branchResult.exitCode !== 0 && !branch && head !== "HEAD") {
      if (isNonRepositoryGitStderr(branchResult.stderr)) {
        return NON_REPOSITORY_REMOTE_STATUS_DETAILS;
      }
      if (!isUnbornHeadStderr(branchResult.stderr)) {
        return yield* new GitCommandError({
          ...gitCommandContext({
            operation: "GitVcsDriver.statusDetailsRemote.branch",
            cwd,
            args,
          }),
          detail: "Git could not list the branches. Try again.",
          exitCode: branchResult.exitCode,
          stdoutLength: branchResult.stdout.length,
          stderrLength: branchResult.stderr.length,
        });
      }

      const branchValue = yield* runGitStdout(
        "GitVcsDriver.statusDetailsRemote.unbornBranch",
        cwd,
        ["symbolic-ref", "--quiet", "HEAD"],
      );
      branch = branchNameFromHeadRef(branchValue);
    }
    const gitCommonDir = (yield* resolveRepositoryPaths(cwd).pipe(
      Effect.catchTags({ GitCommandError: () => Effect.succeed(null) }),
    ))?.gitCommonDir;
    // A local branch can track another local branch. It has no remote upstream.
    const upstreamRef = upstream.startsWith("refs/remotes/")
      ? upstream.slice("refs/remotes/".length)
      : null;
    let aheadCount = 0;
    let behindCount = 0;
    let overBase: number | null = null;

    if (branch && upstreamRef) {
      // HEAD and @{upstream} may already refer to a different checkout.
      const divergence = yield* executeGit(
        "GitVcsDriver.statusDetailsRemote.divergence",
        cwd,
        ["rev-list", "--left-right", "--count", `${head}...${upstream}`, "--"],
        { allowNonZeroExit: true },
      );
      if (divergence.exitCode === 0) {
        const [aheadRaw, behindRaw] = divergence.stdout.trim().split(/\s+/);
        const parsedAhead = Number.parseInt(aheadRaw ?? "0", 10);
        const parsedBehind = Number.parseInt(behindRaw ?? "0", 10);
        aheadCount = Number.isFinite(parsedAhead) ? Math.max(0, parsedAhead) : 0;
        behindCount = Number.isFinite(parsedBehind) ? Math.max(0, parsedBehind) : 0;
      }
    } else if (branch) {
      const counts = yield* countCommitsOverBase(cwd, branch, gitCommonDir);
      overBase = counts.overBase;
      aheadCount = counts.unpushed;
    }

    const defaultBranch = yield* gitCommonDir
      ? cachedDefaultBranch(gitCommonDir)
      : resolveDefaultBranchName(cwd, "origin");
    const isDefaultBranch =
      branch !== null &&
      (branch === defaultBranch ||
        (defaultBranch === null && (branch === "main" || branch === "master")));
    const aheadOfDefaultCount =
      branch && !isDefaultBranch
        ? (overBase ?? (yield* countCommitsOverBase(cwd, branch, gitCommonDir)).overBase)
        : 0;

    return {
      isRepo: true,
      defaultBranch,
      isDefaultBranch,
      branch,
      upstreamRef,
      hasUpstream: upstreamRef !== null,
      aheadCount,
      behindCount,
      aheadOfDefaultCount,
    };
  });

  // Refresh a private copy so status reads can save stale stat data without holding index.lock
  // while Git re-hashes files. Hard links and byte-identical swaps can both wake the index watcher.
  let indexRefreshCopies = 0;
  const readStatusWithIndexRefresh = (
    cwd: string,
    args: readonly string[],
    indexPath: string | null,
  ) => {
    // The real index keeps its shared index until the swap, which may not happen.
    const keepIndex = [
      "-c",
      "core.untrackedCache=keep",
      "-c",
      "splitIndex.sharedIndexExpire=never",
    ];
    const read = (copy?: string) =>
      executeGitWithStableDiagnostics(
        "GitVcsDriver.statusDetails.status",
        cwd,
        copy ? [...keepIndex, ...args] : args,
        {
          allowNonZeroExit: true,
          maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES,
          ...(copy ? { env: { GIT_INDEX_FILE: copy, GIT_OPTIONAL_LOCKS: "1" } } : {}),
        },
      ).pipe(Effect.map((result) => ({ ...result, noGitlinks: copy !== undefined })));
    if (!indexPath) return read();
    const stamp = (file: string) => {
      const { dev, ino, size, mtimeNs, ctimeNs } = NodeFS.statSync(file, { bigint: true });
      return { size, mtimeNs, key: `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}` };
    };
    const saveFailed = (cause: unknown) =>
      new GitCommandError({
        operation: "GitVcsDriver.statusDetails.saveIndexRefresh",
        command: "swap refreshed index",
        cwd,
        detail: "Git could not read this project's changes. Try again.",
        cause,
      });
    const copyPrefix = `${indexPath}.t3-refresh-`;
    // A server that was killed or lost power meanwhile left its copy, which can be many MB.
    const removeOldCopies = Effect.flatMap(Clock.currentTimeMillis, (now) =>
      Effect.tryPromise({
        try: async () => {
          for (const name of await NodeFS.promises.readdir(path.dirname(indexPath))) {
            if (!name.startsWith(path.basename(copyPrefix))) continue;
            const file = path.join(path.dirname(indexPath), name);
            // A copy takes over the index's own time, so only `ctime` tells its age.
            const { ctimeMs } = await NodeFS.promises.stat(file);
            if (now - ctimeMs > INDEX_COPY_MAX_AGE_MS) await NodeFS.promises.rm(file);
          }
        },
        catch: saveFailed,
      }),
    ).pipe(Effect.ignore({ log: "Debug" }));
    const save = Effect.fnUntraced(function* (
      copyPath: string,
      original: ReturnType<typeof stamp>,
      copied: ReturnType<typeof stamp>,
    ) {
      const refreshed = yield* Effect.try({ try: () => stamp(copyPath), catch: saveFailed });
      // A size change can mean Git dropped an extension.
      if (refreshed.key === copied.key || refreshed.size !== original.size) return;
      const [refreshedBytes, currentBytes] = yield* Effect.all(
        [fileSystem.readFile(copyPath), fileSystem.readFile(indexPath)],
        { concurrency: 2 },
      );
      if (Buffer.from(refreshedBytes).equals(currentBytes)) return;
      yield* Effect.try({
        try: () => {
          const lockPath = `${indexPath}.lock`;
          const lock = NodeFS.openSync(lockPath, "wx");
          try {
            NodeFS.closeSync(lock);
            // Rename the file Git wrote to keep its timestamp and avoid a shared inode.
            if (stamp(indexPath).key === original.key) NodeFS.renameSync(copyPath, indexPath);
          } finally {
            NodeFS.rmSync(lockPath, { force: true });
          }
        },
        catch: saveFailed,
      });
    });
    return Effect.acquireUseRelease(
      Effect.tryPromise({
        try: async () => {
          const original = stamp(indexPath);
          const copyPath = `${copyPrefix}${process.pid}-${++indexRefreshCopies}`;
          await NodeFS.promises.copyFile(indexPath, copyPath, NodeFS.constants.COPYFILE_EXCL);
          return { copyPath, original };
        },
        catch: saveFailed,
      }).pipe(Effect.orElseSucceed(() => null)),
      (copy) =>
        Effect.gen(function* () {
          if (copy === null) return yield* read();
          const { copyPath, original } = copy;
          const copied = yield* Effect.try({
            try: () => {
              // A newer timestamp can make Git trust racily clean entries. Round down again
              // to whole seconds if the filesystem rounds the subsecond timestamp up.
              const mtime = Number(original.mtimeNs / 1000n) / 1e6;
              NodeFS.utimesSync(copyPath, mtime, mtime);
              const copied = stamp(copyPath);
              if (copied.mtimeNs <= original.mtimeNs) return copied;
              const seconds = Math.floor(mtime);
              NodeFS.utimesSync(copyPath, seconds, seconds);
              return stamp(copyPath);
            },
            catch: saveFailed,
          }).pipe(Effect.orElseSucceed(() => null));
          if (!copied || copied.mtimeNs > original.mtimeNs) return yield* read();
          // Status can refresh the copy in the same pass, except that its optional locks
          // also apply inside submodules, where the real index would be written. Check
          // the index itself: a gitlink does not require a .gitmodules file.
          const env = { GIT_INDEX_FILE: copyPath };
          const canRefresh = yield* executeGit(
            "GitVcsDriver.statusDetails.indexModes",
            cwd,
            ["ls-files", "--format=%(objectmode)", "--", ":/"],
            { env },
          ).pipe(
            Effect.map(
              (modes) =>
                modes.stdout !== "" && !modes.stdoutTruncated && !modes.stdout.includes("160000"),
            ),
            Effect.orElseSucceed(() => false),
          );
          const status = yield* read(canRefresh ? copyPath : undefined);
          if (status.exitCode !== 0) return status;
          const refresh = canRefresh
            ? Effect.void
            : executeGit(
                "GitVcsDriver.statusDetails.refreshIndex",
                cwd,
                [
                  ...keepIndex,
                  "-c",
                  "core.fsmonitor=false",
                  "update-index",
                  "-q",
                  "--ignore-submodules",
                  "--refresh",
                ],
                { allowNonZeroExit: true, env },
              );
          yield* refresh.pipe(
            Effect.andThen(save(copyPath, original, copied)),
            Effect.ignore({ log: "Debug" }),
          );
          return status;
        }),
      (copy) =>
        copy === null
          ? Effect.void
          : Effect.forEach(
              [copy.copyPath, `${copy.copyPath}.lock`],
              (file) => fileSystem.remove(file, { force: true }).pipe(Effect.ignore),
              { concurrency: 2, discard: true },
            ),
    ).pipe(Effect.ensuring(removeOldCopies));
  };

  const committingIndexes = new Map<string, Deferred.Deferred<void>>();
  /**
   * The conflicts nobody has settled yet. The index lists a file until `git add`, so one that was
   * edited by hand since is not among them. Reads the files, but only while there are conflicts.
   */
  const findOpenConflicts = Effect.fnUntraced(function* (
    root: string,
    conflicts: ReadonlyArray<MergeConflicts.UnmergedFile>,
  ) {
    // Repositories can choose a different marker width for each file, and files not to be merged.
    const attributes = yield* executeGit(
      "GitVcsDriver.conflicts.attributes",
      root,
      ["check-attr", "-z", "--stdin", "conflict-marker-size", "merge"],
      {
        stdin: conflicts.map((file) => `${file.path}\0`).join(""),
        maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES,
      },
    );
    const fields = attributes.stdout.split("\0");
    const sizes = new Map<string, number>();
    const neverMerged = new Set<string>();
    for (let i = 0; i + 2 < fields.length; i += 3) {
      const width = Number.parseInt(fields[i + 2]!, 10);
      if (fields[i + 1] === "merge") {
        if (fields[i + 2] === "unset" || fields[i + 2] === "binary") neverMerged.add(fields[i]!);
      } else if (width > 0) sizes.set(fields[i]!, width);
    }
    // The local file can be plain text even when Git left it untouched because the
    // other side or the common ancestor was binary. Ask for all such paths at once.
    if (conflicts.some(MergeConflicts.hasTwoPlainVersions)) {
      for (const stage of ["--base", "--theirs"]) {
        const diff = yield* executeGit(
          "GitVcsDriver.conflicts.binary",
          root,
          [
            "diff",
            stage,
            "--numstat",
            "-z",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--",
          ],
          { maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
        );
        for (const record of splitNullSeparatedGitStdoutPaths(diff)) {
          if (record.startsWith("-\t-\t")) neverMerged.add(record.slice(4));
        }
      }
    }
    const open: Array<MergeConflicts.OpenConflict> = [];
    for (const file of conflicts) {
      const absolute = path.join(root, file.path);
      if (MergeConflicts.hasTwoPlainVersions(file)) {
        const text = yield* fileSystem
          .readFileString(absolute)
          .pipe(Effect.orElseSucceed(() => null));
        if (text === null) continue;
        if (MergeConflicts.hasConflictMarkers(text, sizes.get(file.path) ?? 7)) {
          open.push({ path: file.path, kind: "markers" });
          continue;
        }
        // Without markers a text was settled by hand, also when it is what this side had.
        if (!neverMerged.has(file.path) && !text.slice(0, 8_000).includes("\0")) continue;
      }
      // Git left one version here and only the index knows the other. A file that was changed or
      // removed since is a decision; one that is still as Git left it may just not have been seen.
      const left = MergeConflicts.versionLeftBehind(file);
      const present = yield* fileSystem.exists(absolute).pipe(
        Effect.flatMap((exists) =>
          exists ? Effect.succeed(true) : Effect.as(fileSystem.readLink(absolute), true),
        ),
        Effect.orElseSucceed(() => false),
      );
      if (left === null || !present) continue;
      const kind = file.ours === null || file.theirs === null ? "one-sided" : "whole";
      if (left.mode.startsWith("100")) {
        const { exitCode, stdout } = yield* executeGit(
          "GitVcsDriver.conflicts.hash",
          root,
          ["hash-object", "--", file.path],
          { allowNonZeroExit: true, timeoutMs: WRITE_FILES_TIMEOUT_MS },
        );
        if (exitCode !== 0 || stdout.trim() !== left.oid) continue;
      }
      open.push({ path: file.path, kind });
    }
    return open;
  });

  const readUnfinishedWork = (cwd: string, markPaths: ReadonlyArray<string>) =>
    unfinishedWorkMarks
      .read(markPaths, (name) =>
        executeGit(
          "GitVcsDriver.unfinishedWork.ref",
          cwd,
          ["rev-parse", "--verify", "--quiet", name],
          { allowNonZeroExit: true },
        ).pipe(
          Effect.map(({ exitCode }) => exitCode === 0),
          Effect.orElseSucceed(() => false),
        ),
      )
      .pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));

  const findUnfinishedWork = Effect.fnUntraced(function* (operation: string, cwd: string) {
    const args = ["rev-parse", "--path-format=absolute", ...unfinishedWorkMarks.pathArgs];
    const { stdout } = yield* executeGit(operation, cwd, args, { allowNonZeroExit: true });
    return yield* readUnfinishedWork(
      cwd,
      splitGitPaths(stdout, unfinishedWorkMarks.pathArgs.length / 2),
    );
  });

  // `git checkout` drops a merge under way without a word: the next commit no longer joins the two
  // branches. A rebase goes on later from wherever it is then, without the commits made so far.
  const refuseToLoseUnfinishedWork = Effect.fnUntraced(function* (operation: string, cwd: string) {
    const work = yield* findUnfinishedWork(operation, cwd);
    // A bisect knows by itself where it began, and only looks at commits.
    if (work === undefined || work.kind === "bisect") return;
    return yield* new GitCommandError({
      ...gitCommandContext({ operation, cwd, args: ["checkout"] }),
      detail: switchLosesUnfinishedWork(work.kind),
    });
  });

  // Git only warns that commits made without a branch are left behind, and nothing lists them then.
  const refuseToLeaveLooseCommits = Effect.fnUntraced(function* (cwd: string) {
    const operation = "GitVcsDriver.ensureMayLeaveCheckout.looseCommits";
    const head = yield* executeGit(operation, cwd, ["symbolic-ref", "--quiet", "HEAD"], {
      allowNonZeroExit: true,
    });
    if (head.exitCode === 0) return;
    const loose = yield* countLooseCommits({ cwd }).pipe(Effect.orElseSucceed(() => 0));
    if (loose === 0) return;
    const commits = loose === 1 ? "1 commit that is" : `${loose} commits that are`;
    return yield* new GitCommandError({
      ...gitCommandContext({ operation, cwd, args: ["checkout"] }),
      detail: `This folder has ${commits} on no branch, and picking another one would leave ${loose === 1 ? "it" : "them"} behind. Make a new branch here first.`,
    });
  });

  const ensureMayLeaveCheckout = (cwd: string) =>
    refuseToLoseUnfinishedWork("GitVcsDriver.ensureMayLeaveCheckout", cwd).pipe(
      Effect.andThen(refuseToLeaveLooseCommits(cwd)),
    );

  // Git accepts "all", "normal", or any config boolean for status.showUntrackedFiles;
  // an unset value defaults to "normal".
  const readUntrackedFilesMode = Effect.fnUntraced(function* (cwd: string) {
    const raw = yield* runGitStdout(
      "GitVcsDriver.showUntrackedFiles",
      cwd,
      ["config", "--get", "--default", "normal", "status.showUntrackedFiles"],
      true,
    );
    const trimmed = raw.trim();
    if (trimmed === "all") return "all" as const;
    if (trimmed === "normal") return "normal" as const;
    if (trimmed === "") {
      const boolValue = yield* runGitStdout(
        "GitVcsDriver.showUntrackedFiles",
        cwd,
        ["config", "--type=bool", "--get", "status.showUntrackedFiles"],
        true,
      );
      return boolValue.trim() === "false" ? ("no" as const) : ("normal" as const);
    }
    const lowered = trimmed.toLowerCase();
    if (lowered === "no" || lowered === "false" || lowered === "off" || lowered === "0") {
      return "no" as const;
    }
    return "normal" as const;
  });

  // Status already listed dirty submodules. Asking diff-index for just their commit
  // changes avoids running status inside each one again. The flag overrides ignore
  // rules, so leave Git in charge when the two commands may see different changes.
  const canSkipSubmoduleDirt = Effect.fnUntraced(function* (root: string) {
    const modules = path.join(root, ".gitmodules");
    const regular = yield* Effect.tryPromise(() => NodeFS.promises.lstat(modules)).pipe(
      Effect.map((stat) => stat.isFile()),
      Effect.orElseSucceed(() => false),
    );
    if (!regular) return false;
    for (const source of [[], ["--file", modules]]) {
      const result = yield* executeGit(
        "GitVcsDriver.statusDetails.submoduleIgnore",
        root,
        [
          "config",
          ...source,
          "--name-only",
          "--get-regexp",
          "^(diff\\.ignoresubmodules|submodule\\..*\\.ignore)$",
        ],
        { allowNonZeroExit: true },
      ).pipe(Effect.orElseSucceed(() => null));
      if (result?.exitCode !== 1 || result.stderr) return false;
    }
    return true;
  });

  const readStatusDetailsLocal = Effect.fn("readStatusDetailsLocal")(function* (
    cwd: string,
    mode: "local" | "full" | "branch",
    options?: GitVcsDriver.GitLocalStatusOptions,
  ) {
    const branchOnly = mode === "branch";
    const includeDivergence = options?.includeDivergence !== false;
    const statusArgs = [
      "status",
      "--porcelain=2",
      "--branch",
      "-z",
      ...(includeDivergence ? [] : ["--no-ahead-behind"]),
      // Keep the tip, branch and counts from one Git read even if another chat switches
      // the checkout. Excluding every path also skips clean filters and submodule scans.
      ...(branchOnly ? ["--untracked-files=no", "--", ":(top,exclude)**"] : []),
    ];
    const indexResult = yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.statusDetails.indexPath",
      cwd,
      [...INDEX_PATH_ARGS, ...unfinishedWorkMarks.pathArgs],
      { allowNonZeroExit: true },
    ).pipe(
      Effect.catchTags({
        GitCommandError: (error) =>
          isMissingGitCwdError(error) ? Effect.succeed(null) : Effect.fail(error),
      }),
    );
    if (indexResult === null) return NON_REPOSITORY_STATUS_DETAILS;
    const [indexPath = "", ...markPaths] =
      indexResult.exitCode === 0
        ? splitGitPaths(indexResult.stdout, 1 + unfinishedWorkMarks.pathArgs.length / 2)
        : [];
    if (indexPath) {
      const lockPath = `${path.resolve(cwd, indexPath)}.lock`;
      const lockError = new GitCommandError({
        operation: "GitVcsDriver.statusDetails.indexPath",
        command: "git",
        cwd,
        detail: GIT_INDEX_LOCKED_DETAIL,
      });
      // Status can succeed while locked, repeatedly running LFS clean filters without caching.
      const locked = fileSystem.exists(lockPath).pipe(
        Effect.mapError(
          (cause) =>
            new GitCommandError({
              ...lockError,
              detail: "Git could not check whether another Git command is running here. Try again.",
              cause,
            }),
        ),
      );
      // Leave the last broadcast in place until our commit installs or drops its
      // index. Other Git actions and locks owned outside the app still fail fast.
      for (;;) {
        const pending = committingIndexes.get(lockPath);
        if (!(yield* locked)) break;
        const done = pending ?? committingIndexes.get(lockPath);
        if (mode !== "local" || !done) return yield* lockError;
        yield* Deferred.await(done);
      }
    }
    const statusResult = yield* readStatusWithIndexRefresh(
      cwd,
      statusArgs,
      indexPath && !branchOnly ? path.resolve(cwd, indexPath) : null,
    ).pipe(
      Effect.catchTags({
        GitCommandError: (error) =>
          isMissingGitCwdError(error) ? Effect.succeed(null) : Effect.fail(error),
      }),
    );

    if (statusResult === null) {
      return NON_REPOSITORY_STATUS_DETAILS;
    }

    if (statusResult.exitCode !== 0) {
      if (isNonRepositoryGitStderr(statusResult.stderr)) {
        return NON_REPOSITORY_STATUS_DETAILS;
      }
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.statusDetails.status",
          cwd,
          args: statusArgs,
        }),
        detail:
          gitFailureDetail({
            args: statusArgs,
            stdout: statusResult.stdout,
            stderr: statusResult.stderr,
          }) ?? "Git could not read this project's changes.",
        exitCode: statusResult.exitCode,
        stdoutLength: statusResult.stdout.length,
        stderrLength: statusResult.stderr.length,
      });
    }

    const repositoryPaths = yield* resolveRepositoryPaths(cwd).pipe(
      Effect.catchTags({ GitCommandError: () => Effect.succeed(null) }),
    );
    const statusCacheKey = repositoryPaths?.gitCommonDir;
    // Plumbing, because porcelain `git diff` rewrites the index even with
    // GIT_OPTIONAL_LOCKS=0. -M keeps porcelain's rename detection.
    const skipDirt =
      !branchOnly &&
      !statusResult.noGitlinks &&
      !statusResult.stdoutTruncated &&
      repositoryPaths?.worktreeRoot &&
      (yield* canSkipSubmoduleDirt(repositoryPaths.worktreeRoot));
    const numstatArgs = (ref: string) => [
      "diff-index",
      "-M",
      "--numstat",
      "-z",
      ...(skipDirt ? ["--ignore-submodules=dirty"] : []),
      ref,
      "--",
    ];
    const readNumstat = executeGitWithStableDiagnostics(
      "GitVcsDriver.statusDetails.numstat",
      cwd,
      numstatArgs("HEAD"),
      { allowNonZeroExit: true, maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
    ).pipe(
      Effect.flatMap((result) => {
        if (result.exitCode === 0)
          return Effect.succeed(ReviewFileStats.parseReviewNumstat(result.stdout));
        if (isUnbornHeadStderr(result.stderr)) {
          // Count the final file against an empty tree. Adding the two sides of a
          // partially staged edit counts intermediate lines that will never be committed.
          return readEmptyTreeHash(cwd).pipe(
            Effect.flatMap((empty) =>
              runGitStdoutWithOptions(
                "GitVcsDriver.statusDetails.numstat.unborn",
                cwd,
                numstatArgs(empty),
                { maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
              ),
            ),
            Effect.map(ReviewFileStats.parseReviewNumstat),
          );
        }
        return Effect.fail(
          new GitCommandError({
            ...gitCommandContext({
              operation: "GitVcsDriver.statusDetails.numstat",
              cwd,
              args: numstatArgs("HEAD"),
            }),
            detail: "Git could not read this project's changes.",
            exitCode: result.exitCode,
            stdoutLength: result.stdout.length,
            stderrLength: result.stderr.length,
          }),
        );
      }),
    );
    const statusRecords = statusResult.stdout.split("\0");
    // With no tracked edits, counting lines would scan the checkout again and could
    // mix a later save into a clean status. Git can hide a moved submodule from
    // status while diff-index still lists it, so only skip after checking the index.
    const noTrackedEdits =
      statusResult.noGitlinks &&
      !statusResult.stdoutTruncated &&
      statusRecords.every((line) => !line || line.startsWith("# ") || line.startsWith("? "));
    const [numstatEntries, defaultBranch, remoteNames] = yield* Effect.all(
      [
        branchOnly || noTrackedEdits ? Effect.succeed([]) : readNumstat,
        statusCacheKey
          ? Cache.get(defaultBranchCache, statusCacheKey).pipe(Effect.orElseSucceed(() => null))
          : resolveDefaultBranchName(cwd, "origin").pipe(Effect.orElseSucceed(() => null)),
        (statusCacheKey ? Cache.get(remoteNamesCache, statusCacheKey) : listRemoteNames(cwd)).pipe(
          Effect.orElseSucceed((): ReadonlyArray<string> => []),
        ),
      ],
      { concurrency: "unbounded" },
    );

    let refName: string | null = null;
    let headCommit: string | undefined;
    let upstreamRef: string | null = null;
    let upstreamExists = false;
    let aheadCount = 0;
    let behindCount = 0;
    let aheadOfDefaultCount = 0;
    let hasWorkingTreeChanges = false;
    const unmerged: Array<MergeConflicts.UnmergedFile> = [];
    const changedFilesWithoutNumstat = new Set<string>();
    const untrackedRoots: string[] = [];
    const removedOnDisk = new Set<string>();

    for (let index = 0; index < statusRecords.length; index++) {
      const line = statusRecords[index]!;
      if (line.startsWith("# branch.oid ")) {
        const oid = line.slice("# branch.oid ".length);
        if (!oid.startsWith("(")) headCommit = oid;
        continue;
      }
      if (line.startsWith("# branch.head ")) {
        const value = line.slice("# branch.head ".length);
        refName = value === "(detached)" ? null : value;
        continue;
      }
      if (line.startsWith("# branch.upstream ")) {
        const value = line.slice("# branch.upstream ".length).trim();
        upstreamRef = value.length > 0 ? remoteRefFromShortName(value) : null;
        continue;
      }
      if (line.startsWith("# branch.ab ")) {
        upstreamExists = true;
        if (!includeDivergence) continue;
        const value = line.slice("# branch.ab ".length).trim();
        const parsed = parseBranchAb(value);
        aheadCount = parsed.ahead;
        behindCount = parsed.behind;
        continue;
      }
      if (line.length > 0 && !line.startsWith("#")) {
        hasWorkingTreeChanges = true;
        const pathValue = parsePorcelainPath(line);
        if (pathValue) {
          changedFilesWithoutNumstat.add(pathValue);
          if (line.startsWith("? ")) untrackedRoots.push(pathValue);
          if ((line.startsWith("1 ") || line.startsWith("2 ")) && line[3] === "D") {
            removedOnDisk.add(pathValue);
          }
          if (line.startsWith("u ")) unmerged.push(MergeConflicts.parseUnmergedStatus(line));
        }
        // A rename record is followed by its original path as a separate record. Listing it
        // keeps the deletion selectable when committing only some files.
        if (line.startsWith("2 ")) {
          const originalPath = statusRecords[++index];
          if (originalPath) changedFilesWithoutNumstat.add(originalPath);
        }
      }
    }

    // Normal status can omit an entire untracked folder that replaced a tracked file.
    // Check disk first so ordinary file deletions never spawn an extra Git process.
    if (removedOnDisk.size > 0) {
      const root = repositoryPaths?.worktreeRoot ?? cwd;
      const candidateDirs = [...removedOnDisk].filter(
        (file) => !changedFilesWithoutNumstat.has(`${file}/`),
      );
      const removedDirs = new Set(
        yield* Effect.filter(
          candidateDirs,
          (file) =>
            Effect.tryPromise(() => NodeFS.promises.lstat(path.join(root, file))).pipe(
              Effect.map((stat) => stat.isDirectory()),
              Effect.orElseSucceed(() => false),
            ),
          { concurrency: 16 },
        ),
      );
      if (removedDirs.size > 0 && (yield* readUntrackedFilesMode(root)) === "normal") {
        const replacements = yield* executeGit(
          "GitVcsDriver.statusDetails.replacements",
          root,
          [
            "ls-files",
            "--others",
            "--exclude-standard",
            "--full-name",
            "-z",
            "--",
            ...reviewPathspecs([...removedDirs]),
          ],
          { maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
        );
        for (const file of splitNullSeparatedGitStdoutPaths(replacements)) {
          for (let i = file.indexOf("/"); i >= 0; i = file.indexOf("/", i + 1)) {
            const dir = file.slice(0, i);
            if (!removedDirs.has(dir)) continue;
            const folder = `${dir}/`;
            if (!changedFilesWithoutNumstat.has(folder)) {
              changedFilesWithoutNumstat.add(folder);
              untrackedRoots.push(folder);
            }
            break;
          }
        }
      }
    }

    // Git still names an upstream that was deleted, or that a clone of an empty repository has
    // yet to push. Counting it as one would report its unpushed commits as up to date.
    if (!upstreamExists) upstreamRef = null;
    if (upstreamRef !== null) {
      if (
        parseUpstreamRefWithRemoteNames(upstreamRef, remoteNames) === null &&
        (yield* tracksLocalBranch(cwd))
      )
        upstreamRef = null;
    }

    const withoutUpstream =
      includeDivergence && !upstreamRef && refName
        ? yield* countCommitsOverBase(cwd, refName)
        : null;

    if (withoutUpstream !== null) {
      aheadCount = withoutUpstream.unpushed;
      behindCount = 0;
    }

    const isDefaultBranch =
      refName !== null &&
      (refName === defaultBranch ||
        (defaultBranch === null && (refName === "main" || refName === "master")));
    if (includeDivergence && refName && !isDefaultBranch) {
      aheadOfDefaultCount = (withoutUpstream ?? (yield* countCommitsOverBase(cwd, refName)))
        .overBase;
    }

    const fileStatMap = new Map<string, { insertions: number; deletions: number }>();
    for (const entry of numstatEntries) {
      const stat = fileStatMap.get(entry.path) ?? { insertions: 0, deletions: 0 };
      stat.insertions += entry.additions;
      stat.deletions += entry.deletions;
      fileStatMap.set(entry.path, stat);
    }
    // Only count a rename's old path as a duplicate when nothing else occupies that path.
    const untrackedSet = new Set(untrackedRoots);
    const renamedFrom = new Map<string, string>();
    for (const entry of numstatEntries) {
      if (
        entry.previousPath &&
        changedFilesWithoutNumstat.has(entry.previousPath) &&
        !fileStatMap.has(entry.previousPath) &&
        !untrackedSet.has(entry.previousPath)
      ) {
        renamedFrom.set(entry.path, entry.previousPath);
      }
    }
    const renames = renamedFrom.size;

    let insertions = 0;
    let deletions = 0;
    const conflicted = new Set(
      unmerged.length === 0
        ? []
        : (yield* findOpenConflicts(repositoryPaths?.worktreeRoot ?? cwd, unmerged).pipe(
            Effect.orElseSucceed(() => unmerged),
          )).map((file) => file.path),
    );
    const conflict = (file: string) => (conflicted.has(file) ? { conflicted: true } : {});
    const files = Array.from(fileStatMap.entries()).map(([filePath, stat]) => {
      insertions += stat.insertions;
      deletions += stat.deletions;
      const previous = renamedFrom.get(filePath);
      return {
        path: filePath,
        ...(previous ? { renamedFrom: previous } : {}),
        insertions: stat.insertions,
        deletions: stat.deletions,
        ...conflict(filePath),
      };
    });

    for (const filePath of changedFilesWithoutNumstat) {
      if (fileStatMap.has(filePath)) continue;
      files.push({ path: filePath, insertions: 0, deletions: 0, ...conflict(filePath) });
    }
    files.sort((a, b) => a.path.localeCompare(b.path));

    const branchChanges = options?.includeBranchChanges
      ? yield* readBranchChangeTotals(repositoryPaths?.worktreeRoot ?? cwd, refName, {
          untrackedRoots,
          hasWorkingTreeChanges,
          // Unlike line totals, the branch file count includes dirty submodules.
          // Keep the full diff if porcelain v2 reported one (its third field starts with S).
          skipSubmoduleDirt: !!skipDirt && !statusRecords.some((line) => /^[12u] .. S/.test(line)),
          ...(noTrackedEdits && headCommit ? { cleanHead: headCommit } : {}),
          ...(repositoryPaths?.gitCommonDir ? { gitCommonDir: repositoryPaths.gitCommonDir } : {}),
        }).pipe(Effect.orElseSucceed(() => undefined))
      : undefined;

    const unfinishedWork = yield* readUnfinishedWork(cwd, markPaths);

    return {
      isRepo: true,
      primaryRemoteName: primaryStatusRemote(remoteNames),
      isDefaultBranch,
      branch: refName,
      ...(headCommit ? { headCommit } : {}),
      upstreamRef,
      hasWorkingTreeChanges,
      ...(unfinishedWork ? { unfinishedWork } : {}),
      workingTree: {
        ...(repositoryPaths?.worktreeRoot ? { rootPath: repositoryPaths.worktreeRoot } : {}),
        ...(renames ? { renames } : {}),
        files,
        insertions,
        deletions,
      },
      ...(branchChanges ? { branchChanges } : {}),
      hasUpstream: upstreamRef !== null,
      aheadCount,
      behindCount,
      aheadOfDefaultCount,
    };
  });

  const statusDetailsLocal: GitVcsDriver.GitVcsDriver["Service"]["statusDetailsLocal"] = Effect.fn(
    "statusDetailsLocal",
  )(function* (cwd, options) {
    return yield* readStatusDetailsLocal(cwd, "local", options);
  });

  const statusDetails = Effect.fn("statusDetails")(function* (
    cwd: string,
    mode: "full" | "branch" = "full",
  ) {
    yield* refreshStatusUpstreamIfStale(cwd).pipe(
      Effect.catchTags({
        GitCommandError: (error) =>
          isMissingGitCwdError(error) ? Effect.void : Effect.fail(error),
      }),
      Effect.ignoreCause({ log: true }),
    );
    return yield* readStatusDetailsLocal(cwd, mode);
  });

  const branchStatus: GitVcsDriver.GitVcsDriver["Service"]["branchStatus"] = (cwd) =>
    statusDetails(cwd, "branch").pipe(
      Effect.map(Struct.omit(["workingTree", "hasWorkingTreeChanges", "branchChanges"])),
    );

  const statusDetailsRemote: GitVcsDriver.GitVcsDriver["Service"]["statusDetailsRemote"] =
    Effect.fn("statusDetailsRemote")(function* (cwd, options) {
      if (options?.refreshUpstream !== false) {
        yield* refreshStatusUpstreamIfStale(cwd).pipe(
          Effect.catchTags({
            GitCommandError: (error) =>
              isMissingGitCwdError(error) ? Effect.void : Effect.fail(error),
          }),
          Effect.ignoreCause({ log: true }),
        );
      }
      return yield* readStatusDetailsRemote(cwd);
    });

  const status: GitVcsDriver.GitVcsDriver["Service"]["status"] = (input) =>
    statusDetails(input.cwd).pipe(
      Effect.map((details) => ({
        isRepo: details.isRepo,
        hasPrimaryRemote: details.primaryRemoteName !== null,
        isDefaultRef: details.isDefaultBranch,
        refName: details.branch,
        hasWorkingTreeChanges: details.hasWorkingTreeChanges,
        workingTree: details.workingTree,
        hasUpstream: details.hasUpstream,
        aheadCount: details.aheadCount,
        behindCount: details.behindCount,
        aheadOfDefaultCount: details.aheadOfDefaultCount,
        pr: null,
      })),
    );

  // `git add` marks a conflict as resolved whatever the file holds, so the markers would be
  // committed, and a picture changed on both sides would silently stay ours. A selection uses a
  // fresh index, so Git cannot see any unmerged entries.
  const refuseUnfinishedMerge = Effect.fnUntraced(function* (
    cwd: string,
    filePaths: readonly string[] = [],
  ) {
    const refusal = (detail: string) =>
      new GitCommandError({
        ...gitCommandContext({ operation: "GitVcsDriver.commit", cwd, args: ["commit"] }),
        detail,
      });
    const unmerged = yield* executeGit(
      "GitVcsDriver.commit.unmerged",
      cwd,
      ["ls-files", "--unmerged", "--full-name", "-z", "--", ":/"],
      { maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
    );
    const conflicts = MergeConflicts.parseUnmergedFiles(splitNullSeparatedGitStdoutPaths(unmerged));
    if (conflicts.length > 0) {
      if (filePaths.length > 0) {
        return yield* refusal(
          "Resolve and stage the merge conflicts before committing selected files.",
        );
      }
      const open = yield* findOpenConflicts((yield* readWorktreeRoot(cwd)) ?? cwd, conflicts);
      if (open.length > 0) return yield* refusal(MergeConflicts.openConflictsDetail(open));
    }
    if (filePaths.length === 0) return;
    for (const [head, operation] of [
      ["MERGE_HEAD", "merge"],
      ["CHERRY_PICK_HEAD", "merge"],
      ["REVERT_HEAD", "revert"],
    ] as const) {
      const { exitCode } = yield* executeGit(
        "GitVcsDriver.commit.unfinishedMerge",
        cwd,
        ["rev-parse", "--verify", "--quiet", head],
        { allowNonZeroExit: true },
      );
      if (exitCode === 0) {
        return yield* refusal(
          `A ${operation} is being finished in this folder, and Git can only commit it whole. Include every changed file, then commit again.`,
        );
      }
    }
  });

  /** The files of `filePaths` (all from the repository's root) that Git ignores and does not track. */
  const ignoredUntracked = Effect.fnUntraced(function* (
    root: string,
    filePaths: readonly string[],
  ) {
    // check-ignore normally searches the entire index once per name on stdin. Check
    // the rules first, then take out tracked matches in one pass, including forced adds.
    const ignored = yield* executeGit(
      "GitVcsDriver.commit.ignoredUntracked",
      root,
      ["check-ignore", "--no-index", "-z", "--stdin"],
      {
        // `./` keeps a name such as `:x` from being read as a pattern.
        stdin: filePaths.map((file) => `./${file}\0`).join(""),
        allowNonZeroExit: true,
        maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES,
      },
    );
    if (ignored.exitCode === 1) return [];
    if (ignored.exitCode !== 0) {
      return yield* new GitCommandError({
        operation: "GitVcsDriver.commit.ignoredUntracked",
        command: "git",
        cwd: root,
        detail: "Git could not check which files are ignored. Review the selection and try again.",
      });
    }
    const tracked = yield* executeGit(
      "GitVcsDriver.commit.trackedIgnored",
      root,
      ["ls-files", "--cached", "--ignored", "--exclude-standard", "-z"],
      { maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
    );
    const keep = new Set(splitNullSeparatedGitStdoutPaths(tracked));
    return splitNullSeparatedGitStdoutPaths(ignored)
      .map((file) => file.slice("./".length))
      .filter((file) => !keep.has(file));
  });

  /**
   * Checkout and fast-forward can ask Git to protect ignored files. A three-way merge
   * cannot. Compare the actual result tree with Git's list of ignored files,
   * including dangling links and files above or below an incoming path.
   */
  const ignoredFilesReplacedBy = Effect.fnUntraced(function* (
    cwd: string,
    tree: string,
    from = "HEAD",
  ) {
    const operation = "GitVcsDriver.ignoredFilesReplacedBy";
    const root = (yield* readWorktreeRoot(cwd)) ?? cwd;
    const paths = (args: string[]) =>
      executeGit(operation, root, args, { maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES }).pipe(
        Effect.map(splitNullSeparatedGitStdoutPaths),
      );
    const added = yield* paths([
      "diff",
      "--raw",
      "--no-abbrev",
      "--no-renames",
      "--diff-filter=A",
      "-z",
      from,
      tree,
      "--",
    ]);
    const unsafe = new Set<string>();
    if (added.length === 0) return { unsafe, identical: false };
    const ignored = yield* paths(["ls-files", "--others", "--ignored", "--exclude-standard", "-z"]);
    if (ignored.length === 0) return { unsafe, identical: false };

    const foldCase = (yield* readConfigValue(root, "core.ignorecase")) === "true";
    const key = (file: string) => (foldCase ? file.toLowerCase() : file);
    const files = new Map<string, string>();
    const folders = new Set<string>();
    for (const file of ignored) {
      const name = key(file);
      files.set(name, file);
      for (let end = name.indexOf("/"); end >= 0; end = name.indexOf("/", end + 1)) {
        folders.add(name.slice(0, end));
      }
    }
    // --raw -z reports ":oldMode newMode oldOid newOid A" and the path as separate fields.
    const compare = [];
    for (let i = 0; i < added.length; i += 2) {
      const file = added[i + 1]!;
      const name = key(file);
      if (folders.has(name)) unsafe.add(file);
      for (let end = name.indexOf("/"); end >= 0; end = name.indexOf("/", end + 1)) {
        const parent = files.get(name.slice(0, end));
        if (parent !== undefined) unsafe.add(parent);
      }
      const own = files.get(name);
      if (own === undefined) continue;
      const [, mode, , oid] = added[i]!.split(" ");
      // hash-object follows links and would compare their targets. Never read through one.
      // A checkout can move between filesystems. Test the incoming spelling even if Git
      // was configured on a case-insensitive disk.
      const stat = yield* Effect.tryPromise(() =>
        NodeFS.promises.lstat(path.join(root, file)),
      ).pipe(
        Effect.catch(({ cause }) =>
          Effect.succeed(
            own !== file && Predicate.isObject(cause) && "code" in cause && cause.code === "ENOENT"
              ? ("missing" as const)
              : null,
          ),
        ),
      );
      if (stat === "missing") continue;
      if (stat?.isFile() && mode === (stat.mode & 0o100 ? "100755" : "100644")) {
        compare.push({ own, oid });
      } else unsafe.add(own);
    }
    // Pass literal file names, even ones with quotes or line breaks. Bound the argument list.
    for (let i = 0; i < compare.length; i += 100) {
      const batch = compare.slice(i, i + 100);
      const result = yield* executeGit(operation, root, [
        "hash-object",
        "--no-filters",
        "--",
        ...batch.map(({ own }) => own),
      ]);
      const blobs = result.stdout.split("\n");
      batch.forEach(({ own, oid }, index) => {
        if (blobs[index] !== oid) unsafe.add(own);
      });
    }
    return { unsafe, identical: compare.length > 0 && unsafe.size === 0 };
  });

  const refuseToReplaceIgnoredFiles = Effect.fnUntraced(function* (
    cwd: string,
    revision: string,
    step: "switch" | "pull",
  ) {
    const { unsafe, identical } = yield* ignoredFilesReplacedBy(cwd, revision);
    const [first, ...others] = unsafe;
    if (first === undefined) return identical;
    const files = others.length > 0 ? `${first} and ${others.length} more` : first;
    const [source, wayOut] =
      step === "switch"
        ? ["that branch has", "Move yours away first, or open the branch in a new worktree."]
        : ["the pull brings", "Move yours away first, then pull again."];
    return yield* new GitCommandError({
      ...gitCommandContext({ operation: "GitVcsDriver.ignoredFiles", cwd, args: [step] }),
      detail: `Git ignores ${files} here, but ${source} ${others.length > 0 ? "files" : "a file"} of the same name and would replace yours without keeping a copy. ${wayOut}`,
    });
  });

  // A newer timestamp can make Git trust a file edited in the same second.
  const copyIndex = Effect.fnUntraced(function* (source: string, destination: string) {
    const { mtime } = yield* fileSystem.stat(source);
    yield* fileSystem.copyFile(source, destination);
    const time = Option.isSome(mtime) ? Math.max(0, Math.floor(mtime.value.getTime() / 1000)) : 0;
    yield* fileSystem.utimes(destination, time, time);
  });

  // Git takes the same lock before changing the index. Hold it from the first read
  // through the commit, so another checkout, add or commit cannot slip in between.
  const lockCommitIndex = Effect.fnUntraced(function* (cwd: string) {
    const file = yield* runGitStdout("GitVcsDriver.commit.index", cwd, INDEX_PATH_ARGS);
    const index = path.resolve(cwd, file.trimEnd());
    const lock = `${index}.lock`;
    const done = yield* Deferred.make<void>();
    yield* Effect.addFinalizer(() => {
      if (committingIndexes.get(lock) === done) committingIndexes.delete(lock);
      return Deferred.succeed(done, undefined);
    });
    if (committingIndexes.has(lock)) {
      return yield* new GitCommandError({
        operation: "GitVcsDriver.commit.index",
        command: "git",
        cwd,
        detail: GIT_INDEX_LOCKED_DETAIL,
      });
    }
    committingIndexes.set(lock, done);
    let installed = false;
    yield* Effect.acquireRelease(
      Effect.scoped(fileSystem.open(lock, { flag: "wx" })).pipe(
        Effect.mapError(
          (cause) =>
            new GitCommandError({
              operation: "GitVcsDriver.commit.index",
              command: "git",
              cwd,
              detail:
                cause.reason._tag === "AlreadyExists"
                  ? GIT_INDEX_LOCKED_DETAIL
                  : "Git could not lock this folder's index. Check the disk space and permissions.",
              cause,
            }),
        ),
      ),
      () =>
        installed ? Effect.void : fileSystem.remove(lock, { force: true }).pipe(Effect.ignore),
    );
    return {
      index,
      lock,
      install: fileSystem.rename(lock, index).pipe(
        // A Windows reader can briefly prevent replacement after HEAD has moved.
        Effect.retry({
          times: 3,
          schedule: Schedule.spaced("50 millis"),
          while: ({ reason: { cause } }) =>
            hostPlatform === "win32" &&
            Predicate.hasProperty(cause, "code") &&
            (cause.code === "EPERM" || cause.code === "EACCES" || cause.code === "EBUSY"),
        }),
        Effect.tap(() =>
          Effect.sync(() => {
            installed = true;
          }),
        ),
        Effect.uninterruptible,
      ),
    };
  });

  // Until the lock is installed, the real index still needs its shared file.
  // Carry the setting with GIT_INDEX_FILE so Git commands in hooks inherit it too.
  const commitIndexEnv = (file: string, temporary: boolean) => ({
    GIT_INDEX_FILE: file,
    ...gitConfigEnv(hostPlatform, process.env, {
      "splitIndex.sharedIndexExpire": "never",
      ...(temporary ? { "core.splitIndex": "false" } : {}),
    }),
  });
  const commitTree = (cwd: string, env: NodeJS.ProcessEnv) =>
    runGitStdoutWithOptions("GitVcsDriver.commit.tree", cwd, ["write-tree"], { env }).pipe(
      Effect.map((stdout) => stdout.trim()),
    );

  const commitParent = (cwd: string) =>
    executeGit("GitVcsDriver.commit.parent", cwd, ["rev-parse", "--verify", "--quiet", "HEAD"], {
      allowNonZeroExit: true,
    }).pipe(Effect.map((head) => head.stdout.trim() || null));

  /** Git reads these when it commits, so a merge begun or aborted meanwhile changes what a commit is. */
  const commitJoins = (cwd: string) =>
    Effect.forEach(
      ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"],
      (head) =>
        executeGit("GitVcsDriver.commit.joins", cwd, ["rev-parse", "--verify", "--quiet", head], {
          allowNonZeroExit: true,
        }).pipe(Effect.map(({ stdout }) => stdout.trim())),
      { concurrency: "unbounded" },
    ).pipe(Effect.map((heads) => (heads.some(Boolean) ? heads.join(" ") : "")));

  const readMergeMessage = Effect.fnUntraced(
    function* (cwd: string) {
      const operation = "GitVcsDriver.prepareCommitContext.mergeMessage";
      const file = yield* runGitStdout(operation, cwd, ["rev-parse", "--git-path", "MERGE_MSG"]);
      const stdin = yield* fileSystem.readFileString(path.resolve(cwd, file.trim()));
      // Below its own words Git lists the conflicts there were, as comments.
      const words = yield* executeGit(operation, cwd, ["stripspace", "--strip-comments"], {
        stdin,
      });
      return words.stdout.trim();
    },
    Effect.orElseSucceed(() => ""),
  );

  // On a case-insensitive disk, committing only one side of a case-only rename either
  // stages the unchecked new file under the old name or puts both spellings in HEAD.
  // Returns the deleted paths that must be force-removed when both halves are selected.
  const caseOnlyRenameRemovals = Effect.fnUntraced(function* (
    cwd: string,
    filePaths: readonly string[],
    before: string,
  ) {
    const groups = new Map<string, { deleted: string[]; added: string[] }>();
    for (const entry of ReviewFileStats.parseRawDiff(before).entries) {
      const key = entry.path.normalize("NFD").toLowerCase();
      const group = groups.get(key) ?? { deleted: [], added: [] };
      if (entry.status === "D") group.deleted.push(entry.path);
      else group.added.push(entry.path);
      groups.set(key, group);
    }
    const pairs = [...groups.values()].filter(
      (group) => group.deleted.length > 0 && group.added.length > 0,
    );
    const forceRemove = new Set<string>();
    if (pairs.length === 0) return forceRemove;
    if ((yield* readConfigValue(cwd, "core.ignorecase")) !== "true") return forceRemove;
    const includes = commitSelection(filePaths);
    for (const group of pairs) {
      const all = [...group.deleted, ...group.added];
      const hasSelected = all.some((file) => includes(file));
      if (!hasSelected) continue;
      if (all.some((file) => !includes(file))) {
        return yield* new GitCommandError({
          ...gitCommandContext({ operation: "GitVcsDriver.commit", cwd, args: ["commit"] }),
          detail:
            "This rename only changes letter case, so both paths must be committed together. Select both the old and new paths, then commit again.",
        });
      }
      for (const deleted of group.deleted) forceRemove.add(deleted);
    }
    return forceRemove;
  });

  const stageCommitChanges = Effect.fnUntraced(function* (
    cwd: string,
    filePaths: readonly string[] | undefined,
    env: NodeJS.ProcessEnv,
    before?: string,
  ) {
    yield* refuseUnfinishedMerge(cwd, filePaths);
    // Git reads and stores every changed file here, which takes long for many or large ones.
    const options = { timeoutMs: WRITE_FILES_TIMEOUT_MS, env };
    if (filePaths && filePaths.length > 0) {
      const root = (yield* readWorktreeRoot(cwd)) ?? cwd;
      const caseRemovals = before
        ? yield* caseOnlyRenameRemovals(root, filePaths, before)
        : new Set<string>();
      // A file removed from the index and now ignored must stay out. Check the
      // original index before building the selection from HEAD in a private one.
      const untracked = new Set(yield* ignoredUntracked(root, filePaths));
      const forceRemove = (file: string) => untracked.has(file) || caseRemovals.has(file);
      const head = yield* commitParent(cwd);
      // Even with GIT_INDEX_FILE, a whole-index reset clears the repository's merge state.
      yield* runGit(
        "GitVcsDriver.prepareCommitContext.readTree",
        cwd,
        ["read-tree", head ?? "--empty"],
        options,
      );
      // Only a folder listed as "name/" includes its children. "name" can be the deletion of
      // a file now replaced by a folder. git add --force would take even its ignored contents.
      // update-index takes exactly the files named, including deliberately staged ignored ones.
      const files = filePaths.filter((file) => !file.endsWith("/"));
      for (const [paths, flags] of [
        [files.filter(forceRemove), ["--force-remove"]],
        // Remove a file before adding anything that took its place inside the new folder.
        [files.filter((file) => !forceRemove(file)).sort(), ["--add", "--remove", "--replace"]],
      ] as const) {
        if (paths.length === 0) continue;
        yield* runGit(
          "GitVcsDriver.commit.stageSelected",
          root,
          ["update-index", ...flags, "-z", "--stdin"],
          { stdin: paths.map((file) => `${file}\0`).join(""), ...options },
        );
      }
      // git add refuses the whole list over a folder an agent deleted meanwhile.
      const folders = yield* Effect.filter(
        filePaths.filter((file) => file.endsWith("/")),
        (file) => fileSystem.exists(path.join(root, file)).pipe(Effect.orElseSucceed(() => false)),
        { concurrency: 16 },
      );
      if (folders.length > 0) {
        yield* runGit(
          "GitVcsDriver.commit.addSelected",
          root,
          ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"],
          {
            stdin: folders.map((file) => `:(top,literal)${file}\0`).join(""),
            ...options,
          },
        );
      }
    } else {
      // With untracked files hidden from the status, nobody saw the ones `-A` would take along.
      // Plain `--update` covers the whole worktree without failing when no tracked files remain.
      const hideUntracked = (yield* readUntrackedFilesMode(cwd)) === "no";
      yield* runGit(
        "GitVcsDriver.commit.addAll",
        cwd,
        ["add", ...(hideUntracked ? ["--update"] : ["-A"])],
        options,
      );
    }
  });

  // Status names an untracked folder or nested repository with a trailing "/", while the
  // index stores files under that folder and gitlinks (160000) without the slash.
  const commitSelection = (chosen: readonly string[]) => {
    const selected = new Set(chosen);
    return (file: string, mode?: string) => {
      if (selected.has(file)) return true;
      if (mode === "160000" && selected.has(`${file}/`)) return true;
      for (let i = file.indexOf("/"); i >= 0; i = file.indexOf("/", i + 1)) {
        if (selected.has(file.slice(0, i + 1))) return true;
      }
      return false;
    };
  };

  // A second chat can stage a version that exists nowhere on disk while the first writes
  // its message. Compare blob ids and modes, so an ordinary index refresh is harmless.
  const stagedVersions = (cwd: string, env?: NodeJS.ProcessEnv) =>
    runGitStdoutWithOptions(
      "GitVcsDriver.commit.stagedVersions",
      cwd,
      [
        "diff",
        "--cached",
        "--raw",
        "--no-relative",
        "--no-renames",
        "--no-abbrev",
        "--ita-visible-in-index",
        "--ignore-submodules=none",
        "-z",
        "--",
      ],
      { env, maxOutputBytes: reviewMetadataLimit(["--raw"]) },
    );

  // --replace can silently drop a file to make room for a directory or vice versa.
  // Check both HEAD and files only in the real index before writing a message or committing.
  const checkCommitSelection = Effect.fnUntraced(function* (
    cwd: string,
    filePaths: readonly string[],
    env: NodeJS.ProcessEnv,
    before: string,
  ) {
    const includes = commitSelection(filePaths);
    const outside = new GitCommandError({
      ...gitCommandContext({ operation: "GitVcsDriver.commit", cwd, args: ["commit"] }),
      detail:
        "This would replace a file outside your selection. Select both the old and new paths, then commit again.",
    });
    const files = new Set<string>();
    const selected = [];
    const unchecked = [];
    for (const entry of ReviewFileStats.parseRawDiff(before).entries) {
      if (includes(entry.path, entry.newMode)) {
        selected.push(`${entry.newMode} ${entry.newId}\t${entry.path}\0`);
        // The commit also restores a selected path that matches HEAD but differs in the index.
        if (entry.status !== "A") files.add(entry.path);
      } else if (entry.status !== "D") {
        unchecked.push(entry.path);
      }
    }
    for (const entry of ReviewFileStats.parseRawDiff(yield* stagedVersions(cwd, env)).entries) {
      if (!includes(entry.path, entry.newMode)) return yield* outside;
      if (entry.status === "D") files.delete(entry.path);
      else files.add(entry.path);
    }
    if (unchecked.length > 0) {
      const folders = new Set<string>();
      for (const file of files) {
        for (let i = file.indexOf("/"); i >= 0; i = file.indexOf("/", i + 1)) {
          folders.add(file.slice(0, i));
        }
      }
      for (const file of unchecked) {
        if (folders.has(file)) return yield* outside;
        for (let i = file.indexOf("/"); i >= 0; i = file.indexOf("/", i + 1)) {
          if (files.has(file.slice(0, i))) return yield* outside;
        }
      }
    }
    return selected.join("");
  });

  // The untracked copy left by git rm --cached stays local. Match REVIEW_DIFF_ARGS's
  // --find-renames regardless of diff.renames, so a moved file with a new file at its old
  // name is reviewed and committed as a replacement while a plain staged deletion stays out.
  const stagedDeletionsForReview = (cwd: string, env?: NodeJS.ProcessEnv) =>
    runGitStdoutWithOptions(
      "GitVcsDriver.readUnifiedWorkingTreeReviewDiff.stagedDeletions",
      cwd,
      [
        "diff",
        "--find-renames",
        "--no-ext-diff",
        "--no-textconv",
        "--no-relative",
        "--cached",
        "--name-only",
        "--diff-filter=D",
        "-z",
        "--",
      ],
      { env, maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
    );

  const prepareCommitContext: GitVcsDriver.GitVcsDriver["Service"]["prepareCommitContext"] =
    Effect.fn("prepareCommitContext")(function* (cwd, filePaths, reviewedPaths) {
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const directory = yield* fileSystem.makeTempDirectoryScoped({
            prefix: "t3code-commit-index-",
          });
          const tempIndexPath = path.join(directory, "index");
          const env = commitIndexEnv(tempIndexPath, true);
          const joins = yield* commitJoins(cwd);
          if (!filePaths?.length) {
            const indexValue = yield* runGitStdout(
              "GitVcsDriver.prepareCommitContext.indexPath",
              cwd,
              INDEX_PATH_ARGS,
            );
            const indexPath = path.resolve(cwd, indexValue.trim());
            if (yield* fileSystem.exists(indexPath)) {
              yield* copyIndex(indexPath, tempIndexPath);
              yield* runGit(
                "GitVcsDriver.prepareCommitContext.expandSplitIndex",
                cwd,
                ["update-index", "--no-split-index"],
                { env },
              );
            } else {
              yield* runGit(
                "GitVcsDriver.prepareCommitContext.emptyIndex",
                cwd,
                ["read-tree", "--empty"],
                { env },
              );
            }
          }
          const original = filePaths?.length ? undefined : env;
          const before = yield* stagedVersions(cwd, original);
          const includes = reviewedPaths && commitSelection(reviewedPaths);
          const removals =
            includes &&
            ReviewFileStats.parseRawDiff(before).entries.some((entry) => entry.status === "D")
              ? (yield* stagedDeletionsForReview(cwd, original))
                  .split("\0")
                  .filter((file) => file.length > 0 && includes(file))
              : [];
          yield* stageCommitChanges(cwd, filePaths, env, before);
          if (removals.length) {
            const root = (yield* readWorktreeRoot(cwd)) ?? cwd;
            yield* runGit(
              "GitVcsDriver.commit.keepDeletions",
              root,
              ["update-index", "--force-remove", "-z", "--stdin"],
              { env, stdin: removals.map((file) => `${file}\0`).join("") },
            );
          }
          if (includes && !filePaths?.length) {
            // Check the private tree that will actually be committed, including both sides of
            // a rename. A status read before git add would leave another race.
            const proposed = yield* stagedVersions(cwd, env);
            if (
              ReviewFileStats.parseRawDiff(proposed).entries.some(
                (file) => !includes(file.path, file.newMode),
              )
            ) {
              return yield* new GitCommandError({
                ...gitCommandContext({ operation: "GitVcsDriver.commit", cwd, args: ["commit"] }),
                detail:
                  "More files changed before Git started. Nothing was committed. Review the changes and try again.",
              });
            }
          }
          const stagedBefore = filePaths?.length
            ? yield* checkCommitSelection(cwd, filePaths, env, before)
            : before;

          const stagedSummary = yield* runGitStdoutWithOptions(
            "GitVcsDriver.prepareCommitContext.stagedSummary",
            cwd,
            ["diff", "--no-relative", "--cached", "--name-status"],
            { env, appendTruncationMarker: true },
          ).pipe(Effect.map((stdout) => stdout.replace(/\n$/, "")));
          // MERGE_HEAD comes first in it, and is empty for a cherry-pick or a revert.
          const isMerge = /^\S/.test(joins);
          if (stagedSummary.length === 0 && !isMerge) {
            return null;
          }

          const stagedPatch = yield* runGitStdoutWithOptions(
            "GitVcsDriver.prepareCommitContext.stagedPatch",
            cwd,
            [
              "diff",
              "--no-color",
              "--no-relative",
              "--no-ext-diff",
              "--cached",
              "--patch",
              "--minimal",
            ],
            {
              env,
              maxOutputBytes: PREPARED_COMMIT_PATCH_MAX_OUTPUT_BYTES,
              appendTruncationMarker: true,
            },
          ).pipe(Effect.map(collapseBinaryFormatPatches));
          const mergeMessage = isMerge ? yield* readMergeMessage(cwd) : "";

          return {
            stagedBefore,
            tree: yield* commitTree(cwd, env),
            joins,
            ...(mergeMessage ? { mergeMessage } : {}),
            stagedSummary,
            stagedPatch,
          };
        }),
      ).pipe(
        Effect.catchTags({
          PlatformError: (cause) =>
            new GitCommandError({
              operation: "GitVcsDriver.prepareCommitContext",
              command: "git",
              cwd,
              detail:
                "The commit could not be prepared. Check that the disk is not full, then try again.",
              cause,
            }),
        }),
      );
    });

  const commitChanges = (
    cwd: string,
    tree: string,
    args: readonly string[],
    env?: NodeJS.ProcessEnv,
  ) =>
    executeGit(
      "GitVcsDriver.commit.changes",
      cwd,
      [
        ...args,
        "--raw",
        "--no-abbrev",
        "--no-renames",
        "--ignore-submodules=none",
        "-z",
        tree,
        "--",
      ],
      { env, maxOutputBytes: reviewMetadataLimit(["--raw"]) },
    ).pipe(Effect.map(({ stdout }) => ReviewFileStats.parseRawDiff(stdout).entries));

  const updateCommitIndex = Effect.fnUntraced(function* (
    cwd: string,
    env: NodeJS.ProcessEnv,
    updates: Iterable<Effect.Success<ReturnType<typeof commitChanges>>[number]>,
  ) {
    const deletions: string[] = [];
    const additions: string[] = [];
    for (const entry of updates) {
      const records = entry.status === "D" ? deletions : additions;
      records.push(`${entry.newMode} ${entry.newId}\t${entry.path}\0`);
    }
    if (deletions.length || additions.length) {
      yield* runGit(
        "GitVcsDriver.commit.updateIndex",
        cwd,
        ["update-index", "-z", "--index-info"],
        {
          env,
          stdin: deletions.toReversed().join("") + additions.join(""),
          timeoutMs: WRITE_FILES_TIMEOUT_MS,
        },
      );
    }
  });

  const prepareCommit = Effect.fnUntraced(function* (
    cwd: string,
    options: GitVcsDriver.GitCommitOptions,
    locked: Effect.Success<ReturnType<typeof lockCommitIndex>>,
  ) {
    const chosen = options.stage?.filePaths;
    const { index, lock, install } = locked;
    const next = commitIndexEnv(lock, false);
    if (yield* fileSystem.exists(index)) {
      yield* copyIndex(index, lock);
    } else {
      yield* runGit("GitVcsDriver.commit.emptyIndex", cwd, ["read-tree", "--empty"], {
        env: next,
      });
    }
    if (!chosen?.length) {
      // A whole commit can use the locked copy directly. A rejected commit leaves
      // the original index (including partially staged files) untouched.
      return { env: next, finish: () => install };
    }

    // Copy only the committed versions back to the original index. Using the worktree
    // here would pick up edits made during a hook. A pathspec reset also takes children
    // of a deleted file replaced by a directory and scales quadratically with the list.
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-commit-index-" });
    const env = commitIndexEnv(path.join(directory, "index"), true);
    // read-tree --reset installs the prepared tree but reuses stat data for matching
    // entries. Starting empty makes commit read and filter every untouched file.
    if (options.expectedCommit) yield* copyIndex(lock, env.GIT_INDEX_FILE);
    const root = (yield* readWorktreeRoot(cwd)) ?? cwd;
    const includes = commitSelection(chosen);
    const finish = Effect.fnUntraced(function* (commitSha: string) {
      // Start with exactly what landed, including files a hook changed outside the selection.
      const committed = yield* commitChanges(root, commitSha, [
        "diff-tree",
        "--root",
        "--no-commit-id",
        "-r",
      ]);
      const updates = new Map(committed.map((entry) => [entry.path, entry]));
      // A hook can add a path outside the selection that collides (file vs. folder) with an
      // unchecked staged entry in the real index. Keep the unchecked staged entry intact.
      if (committed.some((entry) => entry.status !== "D" && !includes(entry.path, entry.newMode))) {
        const unchecked = ReviewFileStats.parseRawDiff(yield* stagedVersions(root))
          .entries.filter((entry) => entry.status !== "D" && !includes(entry.path, entry.newMode))
          .map((entry) => entry.path);
        if (unchecked.length > 0) {
          const uncheckedFiles = new Set(unchecked);
          const uncheckedFolders = new Set<string>();
          for (const file of unchecked) {
            for (let i = file.indexOf("/"); i >= 0; i = file.indexOf("/", i + 1)) {
              uncheckedFolders.add(file.slice(0, i));
            }
          }
          for (const [file, entry] of updates) {
            if (entry.status === "D" || includes(file, entry.newMode)) continue;
            let collides = uncheckedFolders.has(file);
            for (let i = file.indexOf("/"); !collides && i >= 0; i = file.indexOf("/", i + 1)) {
              if (uncheckedFiles.has(file.slice(0, i))) collides = true;
            }
            if (collides) updates.delete(file);
          }
        }
      }
      // A selected file can match HEAD despite a different staged version. -R puts
      // the commit on the new side. Git normally hides intent-to-add entries, so
      // show them as empty files too if a selected deletion is still missing.
      for (const flags of [[], ["--ita-visible-in-index"]]) {
        if (chosen.every((file) => updates.has(file))) break;
        const staged = yield* commitChanges(root, commitSha, ["diff", "--cached", "-R", ...flags]);
        for (const entry of staged) {
          if (includes(entry.path)) updates.set(entry.path, entry);
        }
      }
      yield* updateCommitIndex(root, next, updates.values());
      yield* install;
    });
    return { env, finish };
  });

  // Git can strip a supplied subject or body line as a comment. Leave cleanup alone
  // when only a hook adds comments, or when Git picks a prefix the message doesn't use.
  const stripsMessageLine = Effect.fnUntraced(function* (cwd: string, message: string) {
    const operation = "GitVcsDriver.commit.cleanup";
    // GIT_CONFIG redirects git config, but not git commit.
    const env: NodeJS.ProcessEnv = { GIT_CONFIG: undefined };
    if (hostPlatform === "win32") {
      for (const key of Object.keys(process.env)) {
        if (key.toUpperCase() === "GIT_CONFIG") env[key] = undefined;
      }
    }
    const settings = yield* executeGit(
      operation,
      cwd,
      ["config", "--null", "--get-regexp", "^(commit\\.cleanup|core\\.comment(char|string))$"],
      { env, allowNonZeroExit: true },
    );
    let strip = false;
    let prefix = "#";
    let commentString: string | undefined;
    for (const entry of settings.stdout.split("\0")) {
      const [key, value] = entry.split("\n");
      if (value === undefined) continue;
      if (key === "commit.cleanup") strip = value === "strip";
      if (key === "core.commentchar") {
        prefix = value;
        commentString = undefined;
      }
      if (key === "core.commentstring") commentString = value;
    }
    if (!strip) return false;
    if (commentString !== undefined) {
      // Git 2.45 made commentString an alias of commentChar. Older Git ignores it.
      const version = yield* runGitStdout(operation, cwd, ["--version"]);
      const [, major, minor] = /git version (\d+)\.(\d+)/.exec(version) ?? [];
      if (Number(major) > 2 || (major === "2" && Number(minor) >= 45)) prefix = commentString;
    }
    return (
      prefix.toLowerCase() !== "auto" && message.split("\n").some((line) => line.startsWith(prefix))
    );
  });

  const commit: GitVcsDriver.GitVcsDriver["Service"]["commit"] = Effect.fn("commit")(function* (
    cwd,
    subject,
    body,
    options?: GitVcsDriver.GitCommitOptions,
  ) {
    const locked = options?.stage ? yield* lockCommitIndex(cwd) : null;
    if (options?.expectedBranch !== undefined) {
      const head = yield* executeGit(
        "GitVcsDriver.commit.head",
        cwd,
        ["symbolic-ref", "--quiet", "HEAD"],
        { allowNonZeroExit: true },
      );
      const checkedOut = branchNameFromHeadRef(head.stdout);
      if (checkedOut !== options.expectedBranch) {
        return yield* new GitCommandError({
          ...gitCommandContext({ operation: "GitVcsDriver.commit", cwd, args: ["commit"] }),
          detail: `${options.expectedBranch ?? "Detached HEAD"} is no longer checked out at ${cwd}. Nothing was committed. Switch back to it, or try again to commit here.`,
        });
      }
    }
    const prepared =
      locked && options
        ? yield* prepareCommit(cwd, options, locked).pipe(
            Effect.catchTags({
              PlatformError: (cause) =>
                new GitCommandError({
                  operation: "GitVcsDriver.commit.prepare",
                  command: "git",
                  cwd,
                  detail: "The commit could not be prepared. Check the disk space and permissions.",
                  cause,
                }),
            }),
          )
        : null;
    const expected = options?.expectedCommit;
    const chosen = options?.stage?.filePaths;
    let beforeForCheck: string | undefined;
    if (prepared && expected) {
      // Re-staging can fail on unrelated files created since the preview. Use the
      // tree we already wrote, while still checking the live index for conflicts.
      yield* refuseUnfinishedMerge(cwd, chosen);
      yield* runGit("GitVcsDriver.commit.snapshot", cwd, ["read-tree", "--reset", expected.tree], {
        env: prepared.env,
        timeoutMs: WRITE_FILES_TIMEOUT_MS,
      });
      // read-tree keeps index flags on matching blobs. An empty file from git add -N
      // still looks unstaged to commit. Install its prepared blob, even if edited since.
      const missing = yield* commitChanges(
        cwd,
        expected.tree,
        ["diff", "--cached", "--no-relative", "-R", "--diff-filter=A"],
        prepared.env,
      );
      yield* updateCommitIndex(cwd, prepared.env, missing);
      const parent = yield* commitParent(cwd);
      if (parent !== expected.parent || (yield* commitJoins(cwd)) !== expected.joins) {
        return yield* new GitCommandError({
          ...gitCommandContext({ operation: "GitVcsDriver.commit", cwd, args: ["commit"] }),
          detail:
            "The branch changed while the commit was being prepared. Nothing was committed. Review the changes and try again.",
        });
      }
    } else if (prepared) {
      beforeForCheck = chosen?.length ? yield* stagedVersions(cwd) : undefined;
      yield* stageCommitChanges(cwd, chosen, prepared.env, beforeForCheck);
    }
    if (prepared && (expected || chosen?.length)) {
      const before = beforeForCheck ?? (yield* stagedVersions(cwd));
      const current = chosen?.length
        ? yield* checkCommitSelection(cwd, chosen, prepared.env, before)
        : before;
      if (expected && current !== expected.stagedBefore) {
        return yield* new GitCommandError({
          ...gitCommandContext({ operation: "GitVcsDriver.commit", cwd, args: ["commit"] }),
          detail:
            "The staged files changed while the commit was being prepared. Nothing was committed. Review the staged files and try again.",
        });
      }
    }
    const args = ["commit", "-m", subject];
    const trimmedBody = trimCommitBody(body);
    if (yield* stripsMessageLine(cwd, `${subject}\n${trimmedBody}`))
      args.push("--cleanup=whitespace");
    if (trimmedBody.length > 0) {
      args.push("-m", trimmedBody);
    }
    let refusedBy: string | null = null;
    const hookProgress: GitVcsDriver.ExecuteGitProgress = {
      ...options?.progress,
      onHookFinished: (hook) => {
        refusedBy = hook.exitCode !== null && hook.exitCode !== 0 ? hook.hookName : null;
        return options?.progress?.onHookFinished?.(hook) ?? Effect.void;
      },
    };
    const progress =
      options?.progress?.onOutputLine === undefined
        ? hookProgress
        : {
            ...hookProgress,
            onStdoutLine: (line: string) =>
              options.progress?.onOutputLine?.({ stream: "stdout", text: line }) ?? Effect.void,
            onStderrLine: (line: string) =>
              options.progress?.onOutputLine?.({ stream: "stderr", text: line }) ?? Effect.void,
          };
    yield* executeGit("GitVcsDriver.commit.commit", cwd, args, {
      ...(prepared ? { env: prepared.env } : {}),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      progress,
      // Git lists every new file after it made the commit, which must not fail it then.
      appendTruncationMarker: true,
    }).pipe(
      // A post-commit hook runs after the commit is made, so Git ignores how it ends.
      Effect.mapError((error) =>
        refusedBy === null
          ? error
          : new GitCommandError({ ...error, detail: `The ${refusedBy} hook stopped the commit.` }),
      ),
    );
    const commitSha = yield* runGitStdout("GitVcsDriver.commit.revParseHead", cwd, [
      "rev-parse",
      "HEAD",
    ]).pipe(Effect.map((stdout) => stdout.trim()));

    if (prepared)
      yield* prepared.finish(commitSha).pipe(
        Effect.uninterruptible,
        Effect.mapError(
          (cause) =>
            new GitCommandError({
              operation: "GitVcsDriver.commit.install",
              command: "git",
              cwd,
              detail:
                "Committed, but Git could not update the index. Check the staged files before committing again.",
              cause,
            }),
        ),
      );
    return { commitSha };
  }, Effect.scoped);

  // Status can reuse a recent fetch. Only an explicit Push should check for a branch
  // deleted or moved back on another computer since that fetch.
  const remoteNeedsPush = Effect.fnUntraced(
    function* (cwd: string, remoteName: string, branch: string, tip: string) {
      const operation = "GitVcsDriver.pushCurrentBranch.checkRemote";
      const ref = `refs/heads/${branch}`;
      const result = yield* executeGit(
        operation,
        cwd,
        ["ls-remote", "--exit-code", "--refs", "--", remoteName, ref],
        { env: STATUS_UPSTREAM_REFRESH_ENV, timeoutMs: 20_000, allowNonZeroExit: true },
      );
      if (result.exitCode === 2) return true;
      if (result.exitCode !== 0 || result.stdoutTruncated) return false;
      const remote = result.stdout
        .split("\n")
        .find((line) => line.endsWith(`\t${ref}`))
        ?.split("\t")[0];
      if (!remote || remote === tip || !/^[a-f0-9]+$/.test(remote)) return false;
      // Unknown history, including a shallow clone, is not evidence the remote is behind.
      const ancestor = yield* executeGit(
        operation,
        cwd,
        ["merge-base", "--is-ancestor", remote, tip],
        {
          allowNonZeroExit: true,
        },
      );
      return ancestor.exitCode === 0;
    },
    Effect.orElseSucceed(() => false),
  );

  const pushCurrentBranch: GitVcsDriver.GitVcsDriver["Service"]["pushCurrentBranch"] = Effect.fn(
    "pushCurrentBranch",
  )(function* (cwd, fallbackBranch, options) {
    const details = yield* branchStatus(cwd);
    const expected = options?.expectedBranch;
    if (expected !== undefined && details.branch !== expected) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pushCurrentBranch",
          cwd,
          args: ["push"],
        }),
        detail: `${expected} is no longer checked out at ${cwd}. Nothing was pushed. Switch back to it and push again.`,
      });
    }
    const branch = details.branch ?? fallbackBranch;
    if (!branch) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pushCurrentBranch",
          cwd,
          args: ["push"],
        }),
        detail:
          "No branch is checked out here, so there is nothing to push. Switch to a branch first.",
      });
    }

    const tip = options?.commitSha === undefined ? details.headCommit : options.commitSha;
    if (!tip) {
      return yield* new GitCommandError({
        ...gitCommandContext({ operation: "GitVcsDriver.pushCurrentBranch", cwd, args: ["push"] }),
        detail: "There are no commits to push yet.",
      });
    }

    // HEAD can move between status and Git reading the refspec, even within the same branch.
    // A commit ID pins the push, but Git's -u only works for a branch source.
    const push = Effect.fnUntraced(function* (
      operation: string,
      remoteName: string,
      remoteBranch: string,
      setUpstream: boolean,
    ) {
      yield* runGit(
        operation,
        cwd,
        ["push", "--", remoteName, `${tip}:refs/heads/${remoteBranch}`],
        { timeoutMs: null },
      );
      if (setUpstream) {
        const upstream = `refs/remotes/${remoteName}/${remoteBranch}`;
        // Let Git apply branch.autoSetupRebase. A single-branch clone may have no
        // tracking ref to point at, in which case push -u still records remote and merge.
        const save = (yield* remoteBranchExists({ cwd, remoteName, refName: remoteBranch }))
          ? runGit(operation, cwd, ["branch", "--set-upstream-to", upstream, "--", branch])
          : Effect.gen(function* () {
              yield* runGit(operation, cwd, ["config", `branch.${branch}.remote`, remoteName]);
              yield* runGit(operation, cwd, [
                "config",
                "--replace-all",
                `branch.${branch}.merge`,
                `refs/heads/${remoteBranch}`,
              ]);
              yield* runGit(operation, cwd, [
                "config",
                `branch.${branch}.${GitVcsDriver.PUSHED_COMMIT_KEY}`,
                tip,
              ]);
              const rebase = (yield* readConfigValue(cwd, "branch.autoSetupRebase"))?.toLowerCase();
              if (rebase === "always" || rebase === "remote") {
                yield* runGit(operation, cwd, ["config", `branch.${branch}.rebase`, "true"]);
              }
            });
        yield* save.pipe(
          Effect.uninterruptible,
          Effect.mapError(
            (cause) =>
              new GitCommandError({
                ...gitCommandContext({ operation, cwd, args: ["config"] }),
                detail: "Pushed, but Git could not save the upstream for this branch.",
                cause,
              }),
          ),
        );
      }
      return {
        status: "pushed" as const,
        branch,
        upstreamBranch: `${remoteName}/${remoteBranch}`,
        setUpstream,
      };
    });

    // This is a local branch name, even when it starts with "origin/". Only an actual
    // upstream (including a fork's pull request below) can give it a different name.
    const requestedRemoteName = options?.remoteName?.trim() || null;
    if (requestedRemoteName) {
      return yield* push(
        "GitVcsDriver.pushCurrentBranch.pushWithRequestedRemote",
        requestedRemoteName,
        branch,
        true,
      );
    }

    const hasNoLocalDelta = details.aheadCount === 0 && details.behindCount === 0;
    const upToDate = {
      status: "skipped_up_to_date" as const,
      branch,
      ...(details.upstreamRef ? { upstreamBranch: details.upstreamRef } : {}),
    };

    if (!details.hasUpstream) {
      const { name: publishRemoteName, needsUpstream } = yield* resolvePushRemote(cwd, branch);
      if (!publishRemoteName) {
        return yield* new GitCommandError({
          ...gitCommandContext({
            operation: "GitVcsDriver.pushCurrentBranch",
            cwd,
            args: ["push"],
          }),
          detail: "This repository has no remote to push to. Add one first.",
        });
      }
      // A remote-tracking ref alone does not set up Pull. Let the pinned push
      // verify the branch on the server before recording the missing merge ref.
      if (hasNoLocalDelta && !needsUpstream) {
        const comparableBaseBranch = yield* resolveBaseBranchForNoUpstream(cwd, branch).pipe(
          Effect.orElseSucceed(() => null),
        );
        if (
          comparableBaseBranch &&
          (yield* remoteBranchExists({
            cwd,
            remoteName: publishRemoteName,
            refName: branch,
          }).pipe(Effect.orElseSucceed(() => false)))
        ) {
          return { status: "skipped_up_to_date" as const, branch };
        }
      }
      return yield* push(
        "GitVcsDriver.pushCurrentBranch.pushWithUpstream",
        publishRemoteName,
        branch,
        true,
      );
    }

    const currentUpstream = yield* resolveCurrentUpstream(cwd).pipe(
      Effect.orElseSucceed(() => null),
    );
    if (currentUpstream && currentUpstream.upstreamRef === details.upstreamRef) {
      // A branch tracking a differently named ref was cut from it, the way
      // `git checkout -b feature origin/dev` and our own worktree flow leave
      // it. That upstream is the branch's base, not its publish target, and
      // pushing HEAD onto it would write feature commits to a shared branch
      // (bare `git push` refuses this under push.default=simple). The one
      // same-repo tracking setup that legitimately differs is a git-mangled
      // alias such as local `upstream/effect-atom` for my-org/upstream's
      // `effect-atom`: the branch name ends in the upstream head while the
      // upstream ref ends in the branch name. A branch can also be published
      // under a longer name, `patch-1` as `me/patch-1`.
      const isAliasOfUpstreamHead =
        branch === currentUpstream.branchName ||
        (currentUpstream.branchName.endsWith(`/${branch}`) &&
          (yield* readConfigValue(cwd, `branch.${branch}.gh-merge-base`)) !==
            currentUpstream.branchName) ||
        (branch.endsWith(`/${currentUpstream.branchName}`) &&
          currentUpstream.upstreamRef.endsWith(`/${branch}`)) ||
        (yield* isForkPullRequestBranch(cwd, branch, currentUpstream));
      if (!isAliasOfUpstreamHead) {
        if (hasNoLocalDelta) return upToDate;
        const publishRemote = yield* resolvePushRemote(cwd, branch).pipe(
          Effect.orElseSucceed(() => null),
        );
        const remoteName = publishRemote?.name ?? currentUpstream.remoteName;
        // Publishing retargets the upstream to the new branch, so keep the
        // base recorded first; base resolution reads gh-merge-base before the
        // upstream ref.
        const configuredMergeBase = yield* runGitStdout(
          "GitVcsDriver.pushCurrentBranch.readMergeBase",
          cwd,
          ["config", "--get", `branch.${branch}.gh-merge-base`],
          true,
        ).pipe(Effect.map((stdout) => stdout.trim()));
        if (configuredMergeBase.length === 0) {
          yield* runGit("GitVcsDriver.pushCurrentBranch.recordMergeBase", cwd, [
            "config",
            `branch.${branch}.gh-merge-base`,
            currentUpstream.branchName,
          ]);
        }
        return yield* push(
          "GitVcsDriver.pushCurrentBranch.pushOwnBranch",
          remoteName,
          branch,
          true,
        );
      }

      const explicitPushRemote = yield* resolveExplicitPushRemoteName(cwd, branch).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (explicitPushRemote !== null && explicitPushRemote !== currentUpstream.remoteName) {
        if (hasNoLocalDelta) return upToDate;
        return yield* push(
          "GitVcsDriver.pushCurrentBranch.pushConfiguredRemote",
          explicitPushRemote,
          branch,
          false,
        );
      }

      // Commits the remote alone has are for a pull. They are no reason to refuse here.
      if (
        details.aheadCount === 0 &&
        !(yield* remoteNeedsPush(cwd, currentUpstream.remoteName, currentUpstream.branchName, tip))
      )
        return upToDate;
      return yield* push(
        "GitVcsDriver.pushCurrentBranch.pushUpstream",
        currentUpstream.remoteName,
        currentUpstream.branchName,
        false,
      );
    }

    return yield* new GitCommandError({
      ...gitCommandContext({ operation: "GitVcsDriver.pushCurrentBranch", cwd, args: ["push"] }),
      detail: "The upstream changed. Check the branch and push again.",
    });
  });

  // --no-commit and --squash in branch.mergeOptions can leave only staged files
  // after a successful command. A squash can do this even on a fast-forward.
  const ensurePullMerged = (cwd: string, upstream: string) =>
    executeGit(
      "GitVcsDriver.pullCurrentBranch.verify",
      cwd,
      ["merge-base", "--is-ancestor", upstream, "HEAD"],
      {
        fallbackErrorDetail:
          "Git did not finish the merge. Check the staged files and the branch's merge settings.",
      },
    );

  /**
   * Merges the upstream, fetched just now, where both sides have commits of their own. Git tries it
   * beside the folder first: with a conflict nothing here changes, since settling one takes somebody
   * who knows what the files are for. Fails with `refusal` where it cannot be tried.
   */
  const joinDivergedUpstream = Effect.fnUntraced(function* (
    cwd: string,
    refName: string,
    beforeSha: string,
    refusal: GitCommandError,
  ) {
    const operation = "GitVcsDriver.pullCurrentBranch.join";
    // A merge begun by somebody else must never be the one taken back below.
    if ((yield* findUnfinishedWork(operation, cwd)) !== undefined) return yield* refusal;
    const upstream = yield* runGitStdout(operation, cwd, [
      "rev-parse",
      "--verify",
      "--quiet",
      "@{upstream}^{commit}",
    ]).pipe(
      Effect.map((stdout) => stdout.trim()),
      Effect.mapError(() => refusal),
    );
    // Its first field is the tree. Before Git 2.38 there is no such command.
    const tried = yield* executeGit(
      operation,
      cwd,
      ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", "HEAD", upstream],
      { allowNonZeroExit: true, maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
    );
    if (tried.exitCode === 1) {
      const [first, ...others] = splitNullSeparatedGitStdoutPaths(tried).slice(1);
      const files = others.length > 0 ? `${first} and ${others.length} more` : first;
      return yield* new GitCommandError({
        ...gitCommandContext({ operation, cwd, args: ["merge"] }),
        detail: `${files ?? "A file"} changed here and on the remote, and Git cannot join the two by itself. Nothing was changed. Ask the agent to bring them together.`,
      });
    }
    if (tried.exitCode !== 0) return yield* refusal;
    const [tree] = splitNullSeparatedGitStdoutPaths(tried);
    if (!tree) return yield* refusal;
    yield* refuseToReplaceIgnoredFiles(cwd, tree, "pull");
    const upstreamName = (yield* resolveCurrentUpstream(cwd))?.upstreamRef ?? "the remote";
    const matchesCheckout = (merge: boolean) =>
      runGitStdout(operation, cwd, [
        "rev-parse",
        "HEAD",
        ...(merge ? ["MERGE_HEAD"] : []),
        "--symbolic-full-name",
        "HEAD",
      ]).pipe(
        Effect.map(
          (refs) =>
            refs.trim() ===
            [beforeSha, ...(merge ? [upstream] : []), `refs/heads/${refName}`].join("\n"),
        ),
      );
    if (!(yield* matchesCheckout(false))) return yield* refusal;
    yield* executeGit(
      operation,
      cwd,
      [
        "merge",
        "--quiet",
        "--no-edit",
        // The commit that was tried, whatever a fetch brings in meanwhile.
        "-m",
        `Merge remote-tracking branch '${upstreamName}' into ${refName}`,
        upstream,
      ],
      { timeoutMs: WRITE_FILES_TIMEOUT_MS, fallbackErrorDetail: "Git could not merge." },
    ).pipe(
      // A hook or another writer may have staged work since the merge. Aborting then
      // silently deletes it. Only take back the exact tree we tried on the same branch.
      Effect.catch((error) =>
        Effect.gen(function* () {
          if (error.detail !== MERGE_HOOK_REFUSAL) return yield* error;
          const rolledBack = yield* Effect.gen(function* () {
            // A hook can recreate a deleted path as an ignored file. The index still
            // matches our tree, but aborting would overwrite that new file.
            const restoring = yield* ignoredFilesReplacedBy(cwd, beforeSha, tree);
            if (restoring.unsafe.size > 0) return false;
            if (!(yield* matchesCheckout(true))) return false;
            const staged = yield* runGitStdout(operation, cwd, ["write-tree"]);
            if (staged.trim() !== tree) return false;
            yield* executeGit(`${operation}.abort`, cwd, ["merge", "--abort"], {
              timeoutMs: WRITE_FILES_TIMEOUT_MS,
            });
            return true;
          }).pipe(Effect.orElseSucceed(() => false));
          return yield* new GitCommandError({
            ...error,
            detail: rolledBack
              ? `${MERGE_HOOK_REFUSAL} Nothing was changed.`
              : `${MERGE_HOOK_REFUSAL} Check the changes in this folder before continuing.`,
          });
        }),
      ),
    );
    yield* ensurePullMerged(cwd, upstream);
  });

  const pullCurrentBranch: GitVcsDriver.GitVcsDriver["Service"]["pullCurrentBranch"] = Effect.fn(
    "pullCurrentBranch",
  )(function* (cwd, expectedBranch, options) {
    const [branchOutput, headOutput, upstreamOutput] = yield* Effect.all(
      [
        runGitStdout(
          "GitVcsDriver.pullCurrentBranch.branch",
          cwd,
          ["symbolic-ref", "--quiet", "HEAD"],
          true,
        ),
        runGitStdout(
          "GitVcsDriver.pullCurrentBranch.beforeSha",
          cwd,
          ["rev-parse", "--verify", "--quiet", "HEAD"],
          true,
        ),
        runGitStdout(
          "GitVcsDriver.pullCurrentBranch.upstream",
          cwd,
          ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
          true,
        ),
      ],
      { concurrency: 3 },
    );
    const refName = branchNameFromHeadRef(branchOutput);
    const beforeSha = headOutput.trim();
    let upstreamRef = remoteRefFromShortName(upstreamOutput.trim());
    if (upstreamRef === "@{upstream}") upstreamRef = "";
    if (!refName) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pullCurrentBranch",
          cwd,
          args: ["pull", "--ff-only"],
        }),
        detail:
          "No branch is checked out here, so there is nothing to pull. Switch to a branch first.",
      });
    }
    if (expectedBranch !== undefined && refName !== expectedBranch) {
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.pullCurrentBranch",
          cwd,
          args: ["pull", "--ff-only"],
        }),
        detail: "The branch changed before the pull. Nothing was pulled.",
      });
    }
    // An unborn branch can still make its first pull. On an existing branch, a
    // configured upstream without a tracking ref may have been pruned.
    if (!upstreamRef) {
      const [remote, mergeRef] = yield* Effect.all(
        [
          readConfigValue(cwd, `branch.${refName}.remote`),
          readConfigValue(cwd, `branch.${refName}.merge`),
        ],
        { concurrency: 2 },
      );
      const branch = mergeRef?.replace(/^refs\/heads\//, "");
      if (remote && branch) upstreamRef = remote === "." ? branch : `${remote}/${branch}`;
      if (beforeSha || !upstreamRef) {
        return yield* new GitCommandError({
          ...gitCommandContext({
            operation: "GitVcsDriver.pullCurrentBranch",
            cwd,
            args: ["pull", "--ff-only"],
          }),
          detail: upstreamRef
            ? PULL_MISSING_UPSTREAM_DETAIL
            : "This branch is not on the remote yet. Push it first.",
        });
      }
    }
    // Git replaces files it ignores without a word, and only the pull finds out what it brings. A
    // fast-forward can be told not to, by this setting alone where `git pull` makes it.
    const mergeOptions = `branch.${refName}.mergeOptions`;
    const ownMergeOptions = yield* readConfigValue(cwd, mergeOptions);
    // After a successful pull, HEAD before and after decides the result, so its output is not
    // needed. A large fast-forward's diffstat can exceed the output cap, which must not fail a
    // pull Git applied.
    yield* executeGit("GitVcsDriver.pullCurrentBranch.pull", cwd, ["pull", "--ff-only"], {
      env: gitConfigEnv(hostPlatform, process.env, {
        [mergeOptions]: `${ownMergeOptions ?? ""} --no-overwrite-ignore`.trim(),
      }),
      timeoutMs: WRITE_FILES_TIMEOUT_MS,
      fallbackErrorDetail: "Git could not pull.",
      appendTruncationMarker: true,
    }).pipe(
      Effect.catch((error) => {
        if (options?.joinDiverged === true && error.detail === PULL_DIVERGED_DETAIL) {
          return joinDivergedUpstream(cwd, refName, beforeSha, error);
        }
        if (error.detail !== PULL_OVER_FILES_DETAIL || !beforeSha) return Effect.fail(error);
        return Effect.gen(function* () {
          // Git refuses identical ignored files too. Never fetch again or fast-forward to
          // anything but the commit whose files were compared.
          const operation = "GitVcsDriver.pullCurrentBranch.identical";
          const { commitSha } = yield* resolveCommit({ cwd, revision: "@{upstream}" }).pipe(
            Effect.mapError(() => error),
          );
          if (!(yield* refuseToReplaceIgnoredFiles(cwd, commitSha, "pull"))) return yield* error;
          const refs = yield* runGitStdout(operation, cwd, [
            "rev-parse",
            "HEAD",
            "FETCH_HEAD",
            "--symbolic-full-name",
            "HEAD",
          ]);
          if (refs.trim() !== `${beforeSha}\n${commitSha}\nrefs/heads/${refName}`)
            return yield* error;
          yield* executeGit(operation, cwd, ["merge", "--ff-only", commitSha], {
            timeoutMs: WRITE_FILES_TIMEOUT_MS,
            appendTruncationMarker: true,
          });
        });
      }),
    );
    const afterSha = yield* runGitStdout("GitVcsDriver.pullCurrentBranch.afterSha", cwd, [
      "rev-parse",
      "--verify",
      "HEAD",
    ]).pipe(Effect.map((stdout) => stdout.trim()));

    if (beforeSha === afterSha && ownMergeOptions) {
      yield* ensurePullMerged(cwd, "@{upstream}");
    }

    return {
      status: beforeSha.length > 0 && beforeSha === afterSha ? "skipped_up_to_date" : "pulled",
      headCommit: afterSha,
      refName,
      upstreamRef,
    };
  });

  const readRangeContext: GitVcsDriver.GitVcsDriver["Service"]["readRangeContext"] = Effect.fn(
    "readRangeContext",
  )(function* (cwd, baseRef) {
    const commitRange = `${baseRef}..HEAD`;
    // PR diffs start at the common ancestor when the base branch has advanced.
    const diffRange = `${baseRef}...HEAD`;
    const [commitSummary, diffSummary, diffPatch] = yield* Effect.all(
      [
        runGitStdoutWithOptions(
          "GitVcsDriver.readRangeContext.log",
          cwd,
          ["log", "--no-show-signature", "--format=%h %s", "--end-of-options", commitRange, "--"],
          {
            maxOutputBytes: RANGE_COMMIT_SUMMARY_MAX_OUTPUT_BYTES,
            appendTruncationMarker: true,
          },
        ),
        runGitStdoutWithOptions(
          "GitVcsDriver.readRangeContext.diffStat",
          cwd,
          [
            "diff",
            "--no-color",
            "--no-relative",
            "--no-ext-diff",
            "--no-textconv",
            "--stat",
            "--end-of-options",
            diffRange,
            "--",
          ],
          {
            maxOutputBytes: RANGE_DIFF_SUMMARY_MAX_OUTPUT_BYTES,
            appendTruncationMarker: true,
          },
        ),
        runGitStdoutWithOptions(
          "GitVcsDriver.readRangeContext.diffPatch",
          cwd,
          [
            "diff",
            "--no-color",
            "--no-relative",
            "--no-ext-diff",
            "--no-textconv",
            "--patch",
            "--minimal",
            "--end-of-options",
            diffRange,
            "--",
          ],
          {
            maxOutputBytes: RANGE_DIFF_PATCH_MAX_OUTPUT_BYTES,
            appendTruncationMarker: true,
          },
        ).pipe(Effect.map(collapseBinaryFormatPatches)),
      ],
      { concurrency: "unbounded" },
    );

    return {
      commitSummary,
      diffSummary,
      diffPatch,
    };
  });

  // Use the same temporary index for patch and statistics so unstaged renames agree.
  const prepareReviewIndex = Effect.fn("prepareReviewIndex")(function* (
    cwd: string,
    untrackedPaths: ReadonlyArray<string>,
  ): Effect.fn.Return<
    { readonly env: NodeJS.ProcessEnv | undefined } | { readonly unavailable: string },
    GitCommandError | PlatformError.PlatformError,
    Scope.Scope
  > {
    const [stagedDeletionsStdout, indexValue] = yield* Effect.all(
      [
        stagedDeletionsForReview(cwd),
        runGitStdout(
          "GitVcsDriver.readUnifiedWorkingTreeReviewDiff.indexPath",
          cwd,
          INDEX_PATH_ARGS,
        ),
      ],
      { concurrency: 2 },
    );
    const stagedDeletions = new Set(stagedDeletionsStdout.split("\0").filter(Boolean));
    const candidates = untrackedPaths.filter((relativePath) => !stagedDeletions.has(relativePath));
    const existing = yield* Effect.forEach(
      candidates,
      (relativePath) => {
        const fullPath = path.resolve(cwd, relativePath);
        return fileSystem.access(fullPath, { readable: true }).pipe(
          Effect.as<string | null>(relativePath),
          Effect.catch(({ reason }) =>
            // Git compares where a link leads, so one to a missing or locked place still counts.
            fileSystem.readLink(fullPath).pipe(
              Effect.as<string | null>(relativePath),
              // A path deleted since ls-files listed it would fail the whole intent-to-add, and one
              // that may not be read the whole diff. Git leaves out folders it may not read as well.
              Effect.orElseSucceed(() =>
                reason._tag === "NotFound" || reason._tag === "PermissionDenied"
                  ? null
                  : relativePath,
              ),
            ),
          ),
        );
      },
      { concurrency: 16 },
    );
    const pathsToAdd = existing.filter((candidate): candidate is string => candidate !== null);
    if (pathsToAdd.length === 0) return { env: undefined };

    const indexPath = path.isAbsolute(indexValue.trim())
      ? indexValue.trim()
      : path.resolve(cwd, indexValue.trim());
    const tempIndexPath = yield* fileSystem.makeTempFileScoped({
      prefix: `t3code-review-index-${process.pid}-`,
    });
    const indexExists = yield* fileSystem.exists(indexPath);
    if (indexExists) {
      const { mtime } = yield* fileSystem.stat(indexPath);
      yield* fileSystem.copyFile(indexPath, tempIndexPath);
      // Node FileSystem.stat truncates bigint timestamps to milliseconds before creating its Date.
      // Flooring preserves the source second without making preceding-second files racy.
      const indexTime = Option.isSome(mtime)
        ? Math.max(0, Math.floor(mtime.value.getTime() / 1000))
        : 0;
      yield* fileSystem.utimes(tempIndexPath, indexTime, indexTime);
    }
    const env = { GIT_INDEX_FILE: tempIndexPath } satisfies NodeJS.ProcessEnv;
    const tempIndexConfig = [
      "-c",
      "core.splitIndex=false",
      "-c",
      "splitIndex.sharedIndexExpire=never",
    ];
    if (!indexExists) {
      yield* executeGit("GitVcsDriver.review.emptyIndex", cwd, ["read-tree", "--empty"], { env });
    }
    // With core.splitIndex=false this add also writes a standalone index, even from a split copy.
    const added = yield* executeGit(
      "GitVcsDriver.readUnifiedWorkingTreeReviewDiff.addUntracked",
      cwd,
      [
        ...tempIndexConfig,
        "--literal-pathspecs",
        "add",
        "--intent-to-add",
        "--pathspec-from-file=-",
        "--pathspec-file-nul",
      ],
      { env, stdin: `${pathsToAdd.join("\0")}\0`, allowNonZeroExit: true },
    );
    // One listed path that vanished or became ignored since ls-files fails the whole add.
    if (added.exitCode !== 0) {
      return { unavailable: "Untracked files changed while they were being counted." };
    }
    return { env };
  });

  // Before the first commit, review diffs compare with the empty tree instead of HEAD.
  const readEmptyTreeHash = Effect.fn("readEmptyTreeHash")(function* (cwd: string) {
    // Git for Windows can resolve NUL as a file in the current subfolder.
    const stdout = yield* runGitStdoutWithOptions(
      "GitVcsDriver.review.emptyTree",
      cwd,
      ["hash-object", "-t", "tree", "--stdin"],
      { stdin: "" },
    );
    return stdout.trim();
  });

  // Lists untracked files and adds them to a temporary index, so a diff against any commit
  // shows them as new. Returns null when the list is too big to read or to index. Needs a Scope.
  const prepareUntrackedReviewIndex = Effect.fn("prepareUntrackedReviewIndex")(function* (
    cwd: string,
    pathArgs: ReadonlyArray<string>,
    onlyPath?: string,
  ) {
    const untracked = yield* executeGit(
      "GitVcsDriver.review.listUntracked",
      cwd,
      ["ls-files", "--others", "--exclude-standard", "-z", "--", ...pathArgs],
      { maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES },
    ).pipe(
      Effect.catchIf(
        (error) => error.outputLength === undefined,
        () => Effect.succeed(null),
      ),
    );
    if (untracked === null) return null;
    const paths = splitNullSeparatedGitStdoutPaths(untracked).filter(
      (candidate) => onlyPath === undefined || candidate === onlyPath,
    );
    if (paths.length === 0) return { env: undefined };
    if (paths.length > REVIEW_UNTRACKED_MAX_FILES) {
      return { unavailable: "Too many untracked files to count." };
    }
    return yield* prepareReviewIndex(cwd, paths).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          Effect.fail(
            new GitCommandError({
              operation: "GitVcsDriver.prepareReviewIndex",
              cwd,
              command: "git diff",
              detail: "Git could not read this project's changes. Try again.",
              cause,
            }),
          ),
      }),
    );
  });

  // The diff panel's Changes view compares the working tree with merge-base(base, HEAD).
  // With no usable base it compares with HEAD, so Changes equals Uncommitted.
  const resolveReviewMergeBase = Effect.fn("resolveReviewMergeBase")(function* (
    cwd: string,
    branch: string | null,
    explicitBaseRef?: string,
    gitCommonDir?: string,
  ) {
    const resolved =
      explicitBaseRef ??
      (branch
        ? yield* resolveBaseBranchForNoUpstream(cwd, branch, {
            allowRemoteOfCurrent: true,
            ...(gitCommonDir ? { gitCommonDir } : {}),
          }).pipe(Effect.orElseSucceed(() => null))
        : null);
    if (resolved === null) return { baseRef: null, mergeBase: "HEAD" };
    // Keep the display name short, but compare the exact branch we found even
    // when a tag or another local branch has the same short name.
    const baseRef = explicitBaseRef ?? resolved.replace(/^refs\/(?:heads|remotes)\//, "");
    const base =
      explicitBaseRef !== undefined && (yield* branchExists(cwd, explicitBaseRef))
        ? `refs/heads/${explicitBaseRef}`
        : resolved;
    const args = ["merge-base", "--end-of-options", base, "HEAD"];
    const result = yield* executeGit("GitVcsDriver.resolveReviewMergeBase", cwd, args, {
      allowNonZeroExit: true,
    });
    const mergeBase = result.stdout.trim();
    if (result.exitCode !== 0 || mergeBase.length === 0) {
      // Before the first commit there is nothing to compare with, so Changes equals Uncommitted.
      const head = yield* executeGit(
        "GitVcsDriver.resolveReviewMergeBase.head",
        cwd,
        ["rev-parse", "--verify", "--quiet", "HEAD"],
        { allowNonZeroExit: true },
      );
      if (explicitBaseRef === undefined && head.exitCode !== 0) {
        return { baseRef: null, mergeBase: "HEAD" };
      }
      return yield* new GitCommandError({
        ...gitCommandContext({ operation: "GitVcsDriver.resolveReviewMergeBase", cwd, args }),
        // Git ends with 1 for two histories without a commit in common, and higher for no branch.
        detail:
          result.exitCode === 1
            ? `'${baseRef}' and this branch have no commit in common. Compare with another branch.`
            : `There is no branch '${baseRef}' any more. Compare with another one.`,
        exitCode: result.exitCode,
      });
    }
    return { baseRef, mergeBase };
  });

  // Show changes to the recorded commit even when the global diff setting
  // hides them. A config override still honors each module's own ignore rule.
  const reviewConfig = Effect.fnUntraced(function* (cwd: string) {
    if (
      !(yield* fileSystem
        .exists(path.join(cwd, ".gitmodules"))
        .pipe(Effect.orElseSucceed(() => false)))
    )
      return [];
    const ignore = yield* readConfigValue(cwd, "diff.ignoreSubmodules").pipe(
      Effect.orElseSucceed(() => null),
    );
    return ignore === "all" ? ["-c", "diff.ignoreSubmodules=dirty"] : [];
  });

  // Totals for the thread panel's Changes row. Same base and untracked files as the Changes view.
  const readBranchChangeTotals = Effect.fn("readBranchChangeTotals")(function* (
    cwd: string,
    branch: string | null,
    options?: {
      readonly untrackedRoots: ReadonlyArray<string>;
      readonly hasWorkingTreeChanges?: boolean;
      readonly skipSubmoduleDirt?: boolean;
      readonly cleanHead?: string;
      readonly gitCommonDir?: string;
    },
  ) {
    const { baseRef, mergeBase } = yield* resolveReviewMergeBase(
      cwd,
      branch,
      undefined,
      options?.gitCommonDir,
    );
    const roots = options?.untrackedRoots ?? [];
    const pathspecs = reviewPathspecs(roots);
    // Empty status can mean untracked files are hidden; retain the full scan.
    const untracked = yield* prepareUntrackedReviewIndex(cwd, pathspecs);
    if (untracked === null || "unavailable" in untracked) {
      return yield* new GitCommandError({
        operation: "GitVcsDriver.readBranchChangeTotals",
        command: "git ls-files",
        cwd,
        detail: untracked === null ? "Too many untracked files to count." : untracked.unavailable,
      });
    }
    const config = yield* reviewConfig(cwd);
    if (
      config.length === 0 &&
      options?.hasWorkingTreeChanges === false &&
      (mergeBase === "HEAD" || mergeBase === options.cleanHead) &&
      untracked.env === undefined
    ) {
      return { baseRef, files: 0, insertions: 0, deletions: 0 };
    }
    const repository = options?.gitCommonDir ?? cwd;
    const readNumstat = (ref: string) =>
      readReviewFileStats({
        repository,
        ref,
        root: cwd,
        runDiff: (diffOptions, pathspecs) =>
          executeGit(
            "GitVcsDriver.readBranchChangeTotals",
            cwd,
            [
              ...config,
              ...REVIEW_DIFF_ARGS,
              ...(options?.skipSubmoduleDirt ? ["--ignore-submodules=dirty"] : []),
              ...diffOptions,
              "-z",
              ref,
              "--",
              ...pathspecs,
            ],
            {
              allowNonZeroExit: true,
              maxOutputBytes: reviewMetadataLimit(diffOptions),
              env: untracked.env,
            },
          ),
      });
    let result = yield* readNumstat(mergeBase);
    if (result.exitCode !== 0 && mergeBase === "HEAD" && isUnbornHeadStderr(result.stderr)) {
      result = yield* readNumstat(yield* readEmptyTreeHash(cwd));
    }
    if (result.exitCode !== 0) {
      return yield* new GitCommandError({
        operation: "GitVcsDriver.readBranchChangeTotals",
        command: "git diff --numstat",
        cwd,
        detail: "Git could not read this project's changes. Try again.",
        exitCode: result.exitCode,
      });
    }
    let insertions = 0;
    let deletions = 0;
    for (const file of result.files) {
      insertions += file.additions;
      deletions += file.deletions;
    }
    return { baseRef, files: result.files.length, insertions, deletions };
  }, Effect.scoped);

  const getReviewDiffPreview = Effect.fn("getReviewDiffPreview")(function* (
    input: ReviewDiffPreviewInput,
  ) {
    const pathArgs = input.file
      ? [input.file.path, ...(input.file.previousPath ? [input.file.previousPath] : [])].map(
          (path) => `:(top,literal)${path}`,
        )
      : [];
    const patchLimit = input.file
      ? REVIEW_DIFF_FILE_MAX_OUTPUT_BYTES
      : REVIEW_DIFF_PATCH_MAX_OUTPUT_BYTES;
    const needsCurrentBranch = input.file?.sourceKind !== "working-tree";
    const repository = yield* (
      needsCurrentBranch
        ? resolveRepositoryPathsUncached(input.cwd)
        : resolveReviewWorktreeRoot(input.cwd)
    ).pipe(
      Effect.catchTags({
        GitCommandError: (error) =>
          isMissingGitCwdError(error) ? Effect.succeed(null) : Effect.fail(error),
      }),
    );
    if (!repository?.worktreeRoot) {
      return {
        cwd: input.cwd,
        generatedAt: yield* DateTime.now,
        sources: [],
      };
    }

    const cwd = repository.worktreeRoot;
    // The temporary index only depends on the working tree. Prepare it while Git
    // finds the commit to compare against, then read both views from the same index.
    const [review, untracked] = yield* Effect.all(
      [
        input.file?.sourceKind === "working-tree"
          ? Effect.succeed({ baseRef: input.baseRef ?? null, mergeBase: null })
          : resolveReviewMergeBase(cwd, repository.currentBranch, input.baseRef),
        prepareUntrackedReviewIndex(cwd, pathArgs, input.file?.path),
      ],
      { concurrency: 2 },
    );
    const readHead = executeGit(
      "GitVcsDriver.getReviewDiffPreview.head",
      cwd,
      ["rev-parse", "--verify", "--quiet", "HEAD"],
      { allowNonZeroExit: true },
    ).pipe(Effect.map((result) => result.stdout.trim()));
    // Pin both comparisons to the same commit when the branch has no commits of its own.
    // A save or commit between two patch reads could otherwise give the views different edits.
    let dirtyRef = input.file?.sourceKind === "branch-range" ? null : "HEAD";
    if (!input.file && review.mergeBase !== "HEAD" && review.mergeBase === (yield* readHead))
      dirtyRef = review.mergeBase;

    const diffArgs = [
      ...(yield* reviewConfig(cwd)),
      ...REVIEW_DIFF_ARGS,
      ...(input.ignoreWhitespace ? ["--ignore-all-space"] : []),
    ];
    const readStats = Effect.fn("GitVcsDriver.getReviewDiffPreview.stat")(function* (
      ref: string,
      env?: NodeJS.ProcessEnv,
    ) {
      const args = [...diffArgs, "--numstat", "-z"];
      // Each full count already walks the index and reads every changed file. Get
      // the patch in that same walk. A cache hit may need only a few paths counted,
      // in which case the full patch is read separately below.
      let patch: { stdout: string; stdoutTruncated: boolean } | undefined;
      const runDiff = Effect.fnUntraced(function* (
        options: ReadonlyArray<string>,
        pathspecs: ReadonlyArray<string>,
      ) {
        const combined =
          options.includes("--numstat") && (input.file !== undefined || pathspecs.length === 0);
        const result = yield* executeGit(
          combined
            ? "GitVcsDriver.getReviewDiffPreview.patch"
            : "GitVcsDriver.getReviewDiffPreview.stat",
          cwd,
          [
            ...diffArgs,
            ...options,
            "-z",
            ...(combined ? ["--patch"] : []),
            ref,
            "--",
            ...pathspecs,
          ],
          {
            allowNonZeroExit: true,
            env,
            ...(combined
              ? {
                  maxOutputBytes: patchLimit,
                  numstatPrefixLimit: reviewMetadataLimit(options),
                  appendTruncationMarker: true,
                  stopAtOutputLimit: true,
                }
              : { maxOutputBytes: reviewMetadataLimit(options) }),
          },
        );
        if (!combined || result.exitCode !== 0) return result;
        const end = result.stdout.indexOf("\0\0");
        if (end < 0) return result;
        patch = {
          stdout: collapseBinaryFormatPatches(result.stdout.slice(end + 2)),
          stdoutTruncated: result.stdoutTruncated,
        };
        return { ...result, stdout: result.stdout.slice(0, end + 1) };
      });
      const result = input.file
        ? yield* runDiff(["--numstat"], pathArgs).pipe(
            Effect.map((read) => ({
              ...read,
              files: ReviewFileStats.parseReviewNumstat(read.stdout),
            })),
          )
        : // The working-tree patch already needs a full read. Keep the counts in that
          // same read even when the branch comparison can share it on a warm preview.
          input.ignoreWhitespace || ref === dirtyRef
          ? yield* runDiff(["--raw", "--no-abbrev", "--numstat"], pathArgs).pipe(
              Effect.map((read) => ({
                ...read,
                files: ReviewFileStats.parseReviewStats(read.stdout),
              })),
            )
          : yield* readReviewFileStats({
              repository: "gitCommonDir" in repository ? repository.gitCommonDir : cwd,
              ref,
              root: cwd,
              runDiff,
            });
      if (result.exitCode === 0) return { ref, files: result.files, patch };
      if (ref === "HEAD" && isUnbornHeadStderr(result.stderr)) {
        const emptyTree = yield* readEmptyTreeHash(cwd);
        const stdout = yield* runGitStdoutWithOptions(
          "GitVcsDriver.getReviewDiffPreview.unbornStat",
          cwd,
          [...args, emptyTree, "--", ...pathArgs],
          { maxOutputBytes: REVIEW_METADATA_MAX_OUTPUT_BYTES, env },
        );
        return {
          ref: emptyTree,
          files: ReviewFileStats.parseReviewNumstat(stdout).map((file) => ({
            ...file,
            status: "added" as const,
          })),
        };
      }
      return yield* new GitCommandError({
        operation: "GitVcsDriver.getReviewDiffPreview.patch",
        cwd,
        command: "git diff --patch",
        detail: "Git could not read this project's changes. Try again.",
        exitCode: result.exitCode,
      });
    });
    const readPatch = (
      ref: string,
      env: NodeJS.ProcessEnv | undefined,
      allowNonZeroExit = false,
      only: ReadonlyArray<ReviewDiffFileStat> | null = null,
    ) =>
      executeGit(
        "GitVcsDriver.getReviewDiffPreview.patch",
        cwd,
        [
          ...diffArgs,
          ...(only?.every((file) => file.previousPath === null) ? ["--no-renames"] : []),
          "--patch",
          ref,
          "--",
          ...(only === null
            ? pathArgs
            : only
                .flatMap((file) =>
                  file.previousPath ? [file.path, file.previousPath] : [file.path],
                )
                .map(ReviewFileStats.literalPathspec)),
        ],
        {
          allowNonZeroExit,
          maxOutputBytes: patchLimit,
          appendTruncationMarker: true,
          stopAtOutputLimit: true,
          env,
        },
      ).pipe(
        Effect.map((result) => ({ ...result, stdout: collapseBinaryFormatPatches(result.stdout) })),
      );
    // One commit argument diffs that commit against the working tree.
    const readTrackedDiff = Effect.fn("GitVcsDriver.getReviewDiffPreview.tracked")(function* (
      ref: string | null,
      env: NodeJS.ProcessEnv | undefined,
      partial: boolean,
    ) {
      if (ref === null) return { stdout: "", stdoutTruncated: false, files: [] };
      // A partial preview sends the bounded patch without file statistics, so it reads no
      // numstat: in a large working tree that read costs seconds on every refresh.
      if (partial) {
        let patch = yield* readPatch(ref, env, true);
        if (patch.exitCode !== 0 && ref === "HEAD" && isUnbornHeadStderr(patch.stderr)) {
          patch = yield* readPatch(yield* readEmptyTreeHash(cwd), env, true);
        }
        if (patch.exitCode !== 0) {
          return yield* new GitCommandError({
            operation: "GitVcsDriver.getReviewDiffPreview.patch",
            cwd,
            command: "git diff --patch",
            detail: "Could not read the diff.",
            exitCode: patch.exitCode,
          });
        }
        return { ...patch, files: undefined, stdoutTruncated: true };
      }
      const stat = yield* readStats(ref, env);
      if (stat.files.length === 0) return { stdout: "", stdoutTruncated: false, files: [] };
      if (stat.patch !== undefined) return { ...stat.patch, files: stat.files };
      const patch = yield* readPatch(
        stat.ref,
        env,
        false,
        ReviewFileStats.filesFillingPatch(stat.files, patchLimit),
      );
      return { ...patch, files: stat.files };
    });
    const untrackedUnavailable = untracked === null || "unavailable" in untracked;
    const untrackedEnv = untrackedUnavailable ? undefined : untracked.env;
    const [dirtyTrackedResult, baseResult] =
      review.mergeBase === dirtyRef
        ? yield* readTrackedDiff(dirtyRef, untrackedEnv, untrackedUnavailable).pipe(
            Effect.map((result) => [result, result] as const),
          )
        : yield* Effect.all(
            [
              readTrackedDiff(dirtyRef, untrackedEnv, untrackedUnavailable),
              readTrackedDiff(review.mergeBase, untrackedEnv, untrackedUnavailable),
            ],
            { concurrency: 2 },
          );
    const dirtyFiles = dirtyTrackedResult.files;
    const baseFiles = baseResult.files;
    const dirtyDiff = dirtyTrackedResult.stdout;
    const baseDiff = baseResult.stdout;
    const hashDiff = (diff: string, files: ReadonlyArray<ReviewDiffFileStat>) =>
      crypto.digest("SHA-256", new TextEncoder().encode(JSON.stringify([diff, files]))).pipe(
        Effect.map(Hex.encode),
        Effect.mapError(
          (cause) =>
            new GitCommandError({
              operation: "GitVcsDriver.getReviewDiffPreview.hash",
              command: "crypto.digest SHA-256",
              cwd,
              detail: "Git could not read this project's changes. Try again.",
              cause,
            }),
        ),
      );
    const dirtyDiffHash = yield* hashDiff(dirtyDiff, dirtyFiles ?? []);
    const baseDiffHash =
      dirtyTrackedResult === baseResult
        ? dirtyDiffHash
        : yield* hashDiff(baseDiff, baseFiles ?? []);

    // Only a cut-off patch is read again file by file.
    const withVersions = Effect.fnUntraced(function* (
      ref: string | null,
      result: { readonly stdoutTruncated: boolean },
      files: ReadonlyArray<ReviewDiffFileStat> | undefined,
    ) {
      if (input.file || !result.stdoutTruncated || files === undefined || ref === null)
        return files;
      const commit = ref === "HEAD" ? yield* readHead : ref;
      return yield* ReviewFileStats.withVersions(cwd, commit, files);
    });
    const dirtyFilesSent = yield* withVersions(dirtyRef, dirtyTrackedResult, dirtyFiles);
    const baseFilesSent =
      dirtyTrackedResult === baseResult
        ? dirtyFilesSent
        : yield* withVersions(review.mergeBase, baseResult, baseFiles);

    const sources: ReviewDiffPreviewSource[] = [
      {
        id: "working-tree",
        kind: "working-tree",
        title: "Uncommitted",
        baseRef: "HEAD",
        headRef: null,
        diff: dirtyDiff,
        ...(dirtyFilesSent === undefined ? {} : { files: dirtyFilesSent }),
        diffHash: dirtyDiffHash,
        truncated: dirtyTrackedResult.stdoutTruncated,
      },
      {
        id: "branch-range",
        kind: "branch-range",
        title: review.baseRef ? `Changes vs ${review.baseRef}` : "Changes",
        baseRef: review.baseRef,
        // For display only. The new side is the working tree.
        headRef: repository.currentBranch ?? "HEAD",
        diff: baseDiff,
        ...(baseFilesSent === undefined ? {} : { files: baseFilesSent }),
        diffHash: baseDiffHash,
        truncated: baseResult.stdoutTruncated,
      },
    ];

    return {
      cwd: input.cwd,
      generatedAt: yield* DateTime.now,
      sources,
    };
  }, Effect.scoped);

  const reviewDiffFileError = (
    input: ReviewDiffFileContentsInput,
    detail: string,
    cause?: unknown,
  ) =>
    new GitCommandError({
      operation: "GitVcsDriver.getReviewDiffFileContents",
      command: "git",
      cwd: input.cwd,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const isPathWithinRoot = (root: string, candidate: string) => {
    const relative = path.relative(root, candidate);
    return (
      relative === "" ||
      (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
  };

  const readReviewFileAtRevision = Effect.fn("readReviewFileAtRevision")(function* (
    input: ReviewDiffFileContentsInput,
    revision: string,
    relativePath: string,
  ) {
    const result = yield* executeGit(
      "GitVcsDriver.getReviewDiffFileContents.revision",
      input.cwd,
      // The client names the revision; without this, git reads "--output=…" as an option and writes.
      ["show", "--end-of-options", `${revision}:${relativePath}`],
      { maxOutputBytes: REVIEW_DIFF_FILE_MAX_OUTPUT_BYTES },
    );
    if (result.stdout.includes("\0")) {
      return yield* reviewDiffFileError(input, `Cannot expand binary file '${relativePath}'.`);
    }
    return result.stdout;
  });

  const readWorkingTreeReviewFile = Effect.fn("readWorkingTreeReviewFile")(function* (
    input: ReviewDiffFileContentsInput,
    repositoryRoot: string,
  ) {
    const fileError = (stage: string, detail: string, cause?: unknown) =>
      new GitCommandError({
        operation: `GitVcsDriver.getReviewDiffFileContents.workingTree.${stage}`,
        command: stage,
        cwd: input.cwd,
        detail,
        ...(cause === undefined ? {} : { cause }),
      });
    const requestedPath = path.resolve(repositoryRoot, input.newPath);
    if (!isPathWithinRoot(repositoryRoot, requestedPath)) {
      return yield* fileError(
        "path.resolve",
        `Diff file '${input.newPath}' resolves outside the review workspace.`,
      );
    }

    const [realRepositoryRoot, realTarget] = yield* Effect.all([
      fileSystem.realPath(repositoryRoot),
      fileSystem.realPath(requestedPath),
    ]).pipe(
      Effect.mapError((cause) =>
        fileError("fs.realPath", `Could not resolve diff file '${input.newPath}'.`, cause),
      ),
    );
    if (!isPathWithinRoot(realRepositoryRoot, realTarget)) {
      return yield* fileError(
        "fs.realPath",
        `Diff file '${input.newPath}' resolves outside the review workspace.`,
      );
    }

    const info = yield* fileSystem
      .stat(realTarget)
      .pipe(
        Effect.mapError((cause) =>
          fileError("fs.stat", `Could not inspect diff file '${input.newPath}'.`, cause),
        ),
      );
    if (info.type !== "File") {
      return yield* fileError("fs.stat", `Diff path '${input.newPath}' is not a file.`);
    }
    if (info.size > BigInt(REVIEW_DIFF_FILE_MAX_OUTPUT_BYTES)) {
      return yield* fileError(
        "fs.stat",
        `Diff file '${input.newPath}' exceeds the 1 MB expansion limit.`,
      );
    }

    const bytes = yield* fileSystem
      .readFile(realTarget)
      .pipe(
        Effect.mapError((cause) =>
          fileError("fs.readFile", `Could not read diff file '${input.newPath}'.`, cause),
        ),
      );
    if (bytes.includes(0)) {
      return yield* fileError("fs.readFile", `Cannot expand binary file '${input.newPath}'.`);
    }
    return decodeGitText(bytes);
  });

  // Both views compare a commit with the working tree: HEAD for Uncommitted,
  // merge-base(base, HEAD) for Changes. The new side always comes from disk.
  const getReviewDiffFileContents = Effect.fn("getReviewDiffFileContents")(function* (
    input: ReviewDiffFileContentsInput,
  ) {
    const readPrevious = Effect.gen(function* () {
      if (input.changeType === "new") return "";
      const revision =
        input.sourceKind === "working-tree"
          ? (input.baseRef ?? "HEAD")
          : (yield* resolveReviewMergeBase(input.cwd, null, input.baseRef ?? undefined)).mergeBase;
      return yield* readReviewFileAtRevision(input, revision, input.oldPath);
    });
    const readCurrent = Effect.gen(function* () {
      if (input.changeType === "deleted") return "";
      const root = yield* runGitStdout(
        "GitVcsDriver.getReviewDiffFileContents.repositoryRoot",
        input.cwd,
        ["rev-parse", "--show-toplevel"],
      ).pipe(Effect.map((value) => value.replace(/\n$/, "")));
      if (root.length === 0) {
        return yield* reviewDiffFileError(input, "Could not resolve the Git repository root.");
      }
      return yield* readWorkingTreeReviewFile(input, root);
    });
    const [oldContents, newContents] = yield* Effect.all([readPrevious, readCurrent], {
      concurrency: 2,
    });
    return { oldContents, newContents };
  });

  const readConfigValue: GitVcsDriver.GitVcsDriver["Service"]["readConfigValue"] = (cwd, key) =>
    runGitStdout("GitVcsDriver.readConfigValue", cwd, ["config", "--get", key], true).pipe(
      Effect.map((stdout) => stdout.trim()),
      Effect.map((trimmed) => (trimmed.length > 0 ? trimmed : null)),
    );

  const resolveBranchName = Effect.fn("GitVcsDriver.resolveBranchName")(function* (
    cwd: string,
    refName: string,
  ) {
    const result = yield* executeGit(
      "GitVcsDriver.resolveBranchName.resolveRef",
      cwd,
      ["rev-parse", "--symbolic-full-name", "--verify", "--end-of-options", refName],
      { allowNonZeroExit: true },
    );
    if (result.exitCode !== 0) {
      // Remote-only bases are often recorded by their unqualified branch name.
      const remoteName = yield* findPrimaryRemoteName(cwd).pipe(Effect.orElseSucceed(() => null));
      return remoteName && (yield* remoteBranchExists({ cwd, remoteName, refName }))
        ? refName
        : null;
    }
    const ref = result.stdout.trim();
    // Git names neither when a branch and a tag share the name.
    if (ref === "" && (yield* branchExists(cwd, refName))) return refName;
    if (ref.startsWith("refs/heads/")) return ref.slice("refs/heads/".length);
    if (!ref.startsWith("refs/remotes/")) return null;
    const remoteNames = yield* listRemoteNames(cwd);
    return (
      parseRemoteRefWithRemoteNames(
        ref.slice("refs/remotes/".length),
        remoteNames.toSorted((left, right) => right.length - left.length),
      )?.branchName ?? null
    );
  });

  const readGitRefsSnapshot = Effect.fn("readGitRefsSnapshot")(function* (gitCommonDir: string) {
    const fetchCwd =
      path.basename(gitCommonDir) === ".git" ? path.dirname(gitCommonDir) : gitCommonDir;
    const gitDirArgs = ["--git-dir", gitCommonDir] as const;
    const [refsResult, worktreeListResult, remoteNamesResult] = yield* Effect.all(
      [
        executeGitWithStableDiagnostics(
          "GitVcsDriver.listRefs.snapshotRefs",
          fetchCwd,
          [
            ...gitDirArgs,
            "for-each-ref",
            "--format=%(refname)%09%(committerdate:unix)%09%(symref)",
            "refs/heads",
            "refs/remotes",
          ],
          {
            timeoutMs: 30_000,
            maxOutputBytes: 16 * 1024 * 1024,
            fallbackErrorDetail: "Git could not list the branches.",
          },
        ),
        executeWorktreeList("GitVcsDriver.listRefs.worktreeList", fetchCwd, gitDirArgs, {
          timeoutMs: 30_000,
          allowNonZeroExit: true,
          maxOutputBytes: 16 * 1024 * 1024,
        }),
        executeGit("GitVcsDriver.listRefs.remoteNames", fetchCwd, [...gitDirArgs, "remote"], {
          timeoutMs: 5_000,
          allowNonZeroExit: true,
        }),
      ],
      { concurrency: 2 },
    );

    const remoteNames =
      remoteNamesResult.exitCode === 0 ? parseRemoteNames(remoteNamesResult.stdout) : [];
    if (remoteNamesResult.exitCode !== 0 && remoteNamesResult.stderr.trim().length > 0) {
      yield* Effect.logWarning(
        `GitVcsDriver.listRefs: remote name lookup returned code ${remoteNamesResult.exitCode} for ${gitCommonDir}: ${remoteNamesResult.stderr.trim()}. Falling back to an empty remote name list.`,
      );
    }
    // for-each-ref already returned the target of every symbolic ref.
    const primary = primaryStatusRemote(remoteNames);
    const lines = refsResult.stdout.split("\n");
    const target =
      primary &&
      lines.find((line) => line.startsWith(`refs/remotes/${primary}/HEAD\t`))?.split("\t")[2];
    const defaultBranch =
      primary && target ? parseDefaultBranchFromRemoteHeadRef(target, primary) : null;
    const parsedWorktreeEntries =
      worktreeListResult.exitCode === 0
        ? [...parseWorktreeBranchPaths(worktreeListResult.stdout)].map(
            ([branchName, worktreePath]) =>
              [branchName, path.normalize(path.resolve(worktreePath))] as const,
          )
        : [];
    const worktreesRoot = yield* managedWorktreesDir;
    const existingWorktreeEntries = yield* Effect.filter(
      parsedWorktreeEntries,
      ([, worktreePath]) =>
        isPrivateWorktree(worktreePath, path, fileSystem, worktreesRoot).pipe(
          Effect.flatMap((hidden) =>
            hidden ? Effect.succeed(false) : fileSystem.exists(worktreePath),
          ),
          Effect.orElseSucceed(() => false),
        ),
      { concurrency: 16 },
    );
    const worktreeMap = new Map(existingWorktreeEntries);
    const localBranches: Array<{ readonly ref: VcsRef; readonly lastCommit: number }> = [];
    const remoteBranches: Array<{ readonly ref: VcsRef; readonly lastCommit: number }> = [];

    for (const line of lines) {
      if (line.length === 0) continue;
      const [fullRefName, lastCommitRaw, symbolicTarget] = line.split("\t");
      if (!fullRefName || symbolicTarget) continue;
      const parsedLastCommit = Number.parseInt(lastCommitRaw ?? "0", 10);
      const lastCommit = Number.isFinite(parsedLastCommit) ? parsedLastCommit : 0;

      if (fullRefName.startsWith("refs/heads/")) {
        const name = fullRefName.slice("refs/heads/".length);
        localBranches.push({
          ref: {
            name,
            current: false,
            isRemote: false,
            isDefault: name === defaultBranch,
            worktreePath: worktreeMap.get(name) ?? null,
          },
          lastCommit,
        });
        continue;
      }
      if (!fullRefName.startsWith("refs/remotes/")) continue;

      const name = fullRefName.slice("refs/remotes/".length);
      const parsedRemoteRef = parseRemoteRefWithRemoteNames(name, remoteNames);
      const remoteBranch: VcsRef = {
        name,
        current: false,
        isRemote: true,
        isDefault:
          defaultBranch !== null &&
          parsedRemoteRef?.remoteName === primary &&
          parsedRemoteRef.branchName === defaultBranch,
        worktreePath: null,
        ...(parsedRemoteRef ? { remoteName: parsedRemoteRef.remoteName } : {}),
      };
      remoteBranches.push({ ref: remoteBranch, lastCommit });
    }

    const byRecencyThenName = (
      left: { readonly ref: VcsRef; readonly lastCommit: number },
      right: { readonly ref: VcsRef; readonly lastCommit: number },
    ) =>
      left.lastCommit !== right.lastCommit
        ? right.lastCommit - left.lastCommit
        : left.ref.name.localeCompare(right.ref.name);

    return {
      localBranches: localBranches.toSorted(byRecencyThenName).map(({ ref }) => ref),
      remoteBranches: remoteBranches.toSorted(byRecencyThenName).map(({ ref }) => ref),
      hasPrimaryRemote: primary !== null,
    } satisfies GitRefsSnapshot;
  });

  const listRefsEpochByCommonDir = new Map<string, number>();
  let listRefsEpochSequence = 0;
  const bumpListRefsEpoch = (gitCommonDir: string): number => {
    const nextEpoch = ++listRefsEpochSequence;
    listRefsEpochByCommonDir.delete(gitCommonDir);
    listRefsEpochByCommonDir.set(gitCommonDir, nextEpoch);
    if (listRefsEpochByCommonDir.size > LIST_REFS_SNAPSHOT_CACHE_CAPACITY) {
      const oldestKey = listRefsEpochByCommonDir.keys().next().value;
      if (oldestKey !== undefined) {
        listRefsEpochByCommonDir.delete(oldestKey);
      }
    }
    return nextEpoch;
  };
  const listRefsGenerationByCommonDir = new Map<string, number>();
  let listRefsGenerationSequence = 0;
  const setListRefsGeneration = (gitCommonDir: string, generation: number): number => {
    listRefsGenerationByCommonDir.delete(gitCommonDir);
    listRefsGenerationByCommonDir.set(gitCommonDir, generation);
    if (listRefsGenerationByCommonDir.size > LIST_REFS_SNAPSHOT_CACHE_CAPACITY) {
      const oldestKey = listRefsGenerationByCommonDir.keys().next().value;
      if (oldestKey !== undefined) {
        listRefsGenerationByCommonDir.delete(oldestKey);
      }
    }
    return generation;
  };
  const currentListRefsGeneration = (gitCommonDir: string): number => {
    const current = listRefsGenerationByCommonDir.get(gitCommonDir);
    return current === undefined
      ? setListRefsGeneration(gitCommonDir, ++listRefsGenerationSequence)
      : setListRefsGeneration(gitCommonDir, current);
  };
  const bumpListRefsGeneration = (gitCommonDir: string): number =>
    setListRefsGeneration(gitCommonDir, ++listRefsGenerationSequence);
  const listRefsSnapshotCache = yield* Cache.makeWith(
    (cacheKey: GitRefsSnapshotCacheKey) => readGitRefsSnapshot(cacheKey.gitCommonDir),
    {
      capacity: LIST_REFS_SNAPSHOT_CACHE_CAPACITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? LIST_REFS_SNAPSHOT_CACHE_TTL : Duration.zero),
    },
  );
  const listRefsRefreshSnapshotCache = yield* Cache.makeWith(
    (cacheKey: GitRefsRefreshCacheKey) =>
      Effect.suspend(() => {
        const epoch = bumpListRefsEpoch(cacheKey.gitCommonDir);
        return Cache.get(
          listRefsSnapshotCache,
          new GitRefsSnapshotCacheKey({ gitCommonDir: cacheKey.gitCommonDir, epoch }),
        );
      }),
    {
      capacity: LIST_REFS_SNAPSHOT_CACHE_CAPACITY,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) ? LIST_REFS_REFRESH_COALESCE_TTL : LIST_REFS_REFRESH_FAILURE_COOLDOWN,
    },
  );
  const resolveListRefsSnapshot = Effect.fn("resolveListRefsSnapshot")(function* (
    gitCommonDir: string,
    refresh: boolean,
  ) {
    while (true) {
      const generation = currentListRefsGeneration(gitCommonDir);
      const currentEpoch = listRefsEpochByCommonDir.get(gitCommonDir);
      const snapshot =
        refresh || currentEpoch === undefined
          ? // The refresh cache owns the complete snapshot read, rather than only the
            // epoch bump. Slow repositories therefore remain singleflight for the
            // entire Git scan even when more refresh requests arrive after the
            // coalescing TTL would otherwise have elapsed.
            yield* Cache.get(
              listRefsRefreshSnapshotCache,
              new GitRefsRefreshCacheKey({ gitCommonDir, generation }),
            )
          : yield* Cache.get(
              listRefsSnapshotCache,
              new GitRefsSnapshotCacheKey({ gitCommonDir, epoch: currentEpoch }),
            );
      if (currentListRefsGeneration(gitCommonDir) === generation) {
        return snapshot;
      }
    }
  });
  const invalidateListRefsSnapshot = Effect.fn("invalidateListRefsSnapshot")(function* (
    cwd: string,
    gitCommonDir?: string | null,
  ) {
    const repositoryPathsCacheKey = normalizeRepositoryPathsCacheKey(cwd);
    const commonDir =
      gitCommonDir === undefined
        ? (yield* Cache.get(repositoryPathsCache, repositoryPathsCacheKey))?.gitCommonDir
        : gitCommonDir;
    if (commonDir == null) return;
    const previousGeneration = currentListRefsGeneration(commonDir);
    bumpListRefsGeneration(commonDir);
    bumpListRefsEpoch(commonDir);
    yield* Cache.invalidate(
      listRefsRefreshSnapshotCache,
      new GitRefsRefreshCacheKey({
        gitCommonDir: commonDir,
        generation: previousGeneration,
      }),
    );
    yield* Cache.invalidate(repositoryPathsRefreshCache, repositoryPathsCacheKey);
    yield* Cache.invalidate(repositoryPathsCache, repositoryPathsCacheKey);
  });

  const listRefs: GitVcsDriver.GitVcsDriver["Service"]["listRefs"] = Effect.fn("listRefs")(
    function* (input) {
      const repositoryPaths = yield* resolveRepositoryPaths(input.cwd, input.refresh === true).pipe(
        Effect.catchTags({
          GitCommandError: (error) =>
            isMissingGitCwdError(error) ? Effect.succeed(null) : Effect.fail(error),
        }),
      );
      if (repositoryPaths === null) {
        return {
          refs: [],
          isRepo: false,
          hasPrimaryRemote: false,
          nextCursor: null,
          totalCount: 0,
        };
      }

      const snapshot = yield* resolveListRefsSnapshot(
        repositoryPaths.gitCommonDir,
        input.refresh === true,
      );
      const hasCurrentWorktreeBranch =
        repositoryPaths.worktreeRoot !== null &&
        snapshot.localBranches.some((ref) => ref.worktreePath === repositoryPaths.worktreeRoot);
      const localBranches = snapshot.localBranches.map((ref) => ({
        ...ref,
        current: hasCurrentWorktreeBranch
          ? ref.worktreePath === repositoryPaths.worktreeRoot
          : ref.name === repositoryPaths.currentBranch,
      }));
      const combinedBranches = input.includeMatchingRemoteRefs
        ? [...localBranches, ...snapshot.remoteBranches]
        : dedupeRemoteBranchesWithLocalMatches([...localBranches, ...snapshot.remoteBranches]);
      // Keep current/default refs on the first page even when the default
      // only exists as origin/<default> (remote refs sort after all locals).
      const allBranches = combinedBranches.toSorted((left, right) => {
        const leftPriority = left.current ? 0 : left.isDefault ? 1 : 2;
        const rightPriority = right.current ? 0 : right.isDefault ? 1 : 2;
        return leftPriority - rightPriority;
      });
      const branchesForKind =
        input.refKind === "local"
          ? allBranches.filter((ref) => !ref.isRemote)
          : input.refKind === "remote"
            ? allBranches.filter((ref) => ref.isRemote)
            : allBranches;
      const refs = paginateBranches({
        refs: filterBranchesForListQuery(branchesForKind, input.query),
        cursor: input.cursor,
        limit: input.limit,
      });

      return {
        refs: [...refs.refs],
        isRepo: true,
        hasPrimaryRemote: snapshot.hasPrimaryRemote,
        nextCursor: refs.nextCursor,
        totalCount: refs.totalCount,
      };
    },
  );

  /** Every registered worktree of the repo at `cwd` whose folder still exists. */
  const registeredWorktreePaths = (operation: string, cwd: string) =>
    executeWorktreeList(operation, cwd, []).pipe(
      // One record per worktree, each ended by an empty field. A `prunable`
      // record's directory is gone, and another checkout may now sit there.
      Effect.map(({ stdout }) =>
        stdout.split("\0\0").flatMap((record) => {
          const fields = record.split("\0");
          const worktree = fields.find((field) => field.startsWith("worktree "));
          return worktree === undefined || fields.some((field) => field.startsWith("prunable"))
            ? []
            : [path.resolve(cwd, worktree.slice("worktree ".length))];
        }),
      ),
    );

  // Git keeps a branch and a path reserved for a worktree whose folder somebody deleted by hand.
  const worktreeReservation = Effect.fn("worktreeReservation")(function* (
    cwd: string,
    branch: string,
    worktreePath?: string,
  ) {
    const { stdout } = yield* executeWorktreeList("GitVcsDriver.worktreeReservation", cwd, [], {
      maxOutputBytes: 16 * 1024 * 1024,
    });
    // Git prints the real path of the folder.
    const folder =
      worktreePath === undefined
        ? null
        : yield* fileSystem.realPath(path.dirname(worktreePath)).pipe(
            Effect.map((parent) => path.join(parent, path.basename(worktreePath))),
            Effect.orElseSucceed(() => worktreePath),
          );
    let reserved = false;
    for (const record of stdout.split("\0\0")) {
      const fields = record.split("\0");
      const deleted = fields.some((field) => field.startsWith("prunable"));
      if (fields.includes(`branch refs/heads/${branch}`)) {
        if (!deleted) {
          const entry = fields.find((field) => field.startsWith("worktree "));
          return { deleted: false, path: entry?.slice("worktree ".length), detached: false };
        }
        reserved = true;
      }
      if (deleted && fields.includes(`worktree ${folder}`)) reserved = true;
    }
    return { deleted: reserved, path: undefined, detached: stdout.includes("\0detached\0") };
  });

  // worktree add understands the previous checkout and unique remote branches.
  // Resolve those shorthands before asking git branch to create the name separately.
  const checkoutBase = Effect.fnUntraced(function* (cwd: string, refName: string) {
    const ref = refName === "-" ? "@{-1}" : refName;
    // A commit search takes everything after :/ as part of its pattern.
    const revision = ref.startsWith(":/") ? ref : `${ref}^{commit}`;
    const result = yield* executeGit(
      "GitVcsDriver.createWorktree.base",
      cwd,
      ["rev-parse", "--verify", "--quiet", "--end-of-options", revision],
      { allowNonZeroExit: true },
    );
    if (result.exitCode === 0) return { ref, sha: result.stdout.trim() };
    if (result.exitCode === 1 && !ref.startsWith(":")) {
      const matches = yield* Effect.filter(yield* listRemoteNames(cwd), (remoteName) =>
        remoteBranchExists({ cwd, remoteName, refName: ref }),
      );
      const remote =
        matches.length > 1 ? yield* readConfigValue(cwd, "checkout.defaultRemote") : matches[0];
      if (remote && matches.includes(remote)) {
        const revision = `refs/remotes/${remote}/${ref}`;
        const { commitSha } = yield* resolveCommit({ cwd, revision });
        return { ref: revision, sha: commitSha };
      }
    }
    // Let Git report the original error for an invalid or ambiguous base.
    return { ref, sha: null };
  });

  const createWorktree: GitVcsDriver.GitVcsDriver["Service"]["createWorktree"] = Effect.fn(
    "createWorktree",
  )(function* (input, options) {
    const targetBranch = input.newRefName ?? input.refName;
    const rawSanitizedBranch = targetBranch
      .replace(/[/\\]/g, "-")
      // oxlint-disable-next-line no-control-regex -- strip control/bidi characters from folder names
      .replace(/[\u0000-\u001f\u007f\p{Cf}\p{Zl}\p{Zp}]/gu, "")
      .trim();
    const sanitizedBranch =
      rawSanitizedBranch === "" || rawSanitizedBranch === "." || rawSanitizedBranch === ".."
        ? "worktree"
        : rawSanitizedBranch;
    const repoName = path.basename(input.cwd);
    let worktreePath = input.path;
    if (worktreePath == null) {
      const parentDir = resolveWorktreesDirectory(
        options?.worktreesDirectory ?? "",
        worktreesDir,
        path,
        yield* HostProcess.HomeDirectory,
      );
      if (parentDir === null) {
        return yield* new GitCommandError({
          operation: "GitVcsDriver.createWorktree",
          command: "git worktree add",
          cwd: input.cwd,
          detail: `The worktree location "${options?.worktreesDirectory}" must be an absolute folder on this machine, not a drive root. Change it in Settings › Storage.`,
        });
      }
      const shortPath = path.join(parentDir, repoName, sanitizedBranch);
      // Keep SSHCode's short paths when free. Two spellings (foo/bar and foo-bar)
      // or two projects with the same basename can otherwise pick the same folder.
      if (
        Buffer.byteLength(sanitizedBranch) <= 40 &&
        !(yield* fileSystem.exists(shortPath).pipe(Effect.orElseSucceed(() => true)))
      ) {
        worktreePath = shortPath;
      } else {
        const identity = `${(yield* readGitCommonDir(input.cwd)) ?? path.resolve(input.cwd)}\0${targetBranch}`;
        let prefix = "";
        for (const character of sanitizedBranch) {
          if (Buffer.byteLength(prefix + character) > 23) break;
          prefix += character;
        }
        // An agent can switch the branch in a folder made for this one, which then stays taken.
        for (let taken = 0; worktreePath == null; taken++) {
          const hash = yield* crypto
            .digest(
              "SHA-256",
              new TextEncoder().encode(taken === 0 ? identity : `${identity}\0${taken}`),
            )
            .pipe(
              Effect.mapError(
                (cause) =>
                  new GitCommandError({
                    operation: "GitVcsDriver.createWorktree",
                    command: "crypto.digest SHA-256",
                    cwd: input.cwd,
                    detail: "Could not generate a checkout folder name.",
                    cause,
                  }),
              ),
            );
          const hashed = path.join(
            parentDir,
            repoName,
            `${prefix}-${Hex.encode(hash).slice(0, 16)}`,
          );
          if (!(yield* fileSystem.exists(hashed).pipe(Effect.orElseSucceed(() => false))))
            worktreePath = hashed;
        }
      }
    }
    // Git refuses to start a branch from a name that a branch and a tag share.
    const localTip = input.newRefName
      ? yield* branchTip(input.cwd, input.refName).pipe(Effect.orElseSucceed(() => null))
      : null;
    let startPoint = localTip !== null ? `refs/heads/${input.refName}` : input.refName;
    const progress = options?.progress;
    let lacksUpstream = false;
    let createdNewBranch: { readonly name: string; readonly startSha: string } | null = null;
    // A cancelled worktree add -b can leave the branch behind before reporting the
    // folder. A caller cleaning up a chosen name needs proof it won the creation race.
    if (input.newRefName && progress?.onBranchCreated) {
      const base =
        localTip === null
          ? yield* checkoutBase(input.cwd, input.refName)
          : { ref: startPoint, sha: localTip };
      startPoint = base.ref;
      const startSha = base.sha;
      yield* executeGit(
        "GitVcsDriver.createWorktree.branch",
        input.cwd,
        ["branch", "--", input.newRefName, startPoint],
        {
          env: { LC_ALL: "C" },
          runsAgain: {
            after: [STOPPED_AT_LOCKED_CONFIG],
            args: ["rev-parse", "--verify", "--quiet", `refs/heads/${input.newRefName}`],
            onAgain: () => {
              lacksUpstream = true;
            },
          },
        },
      ).pipe(
        Effect.andThen(() => progress.onBranchCreated!(startSha)),
        Effect.tap((owner) =>
          Effect.sync(() => {
            if (owner !== "claimed" && startSha !== null)
              createdNewBranch = { name: input.newRefName!, startSha };
          }),
        ),
        Effect.uninterruptible,
      );
    }
    const args =
      input.newRefName && !progress?.onBranchCreated
        ? ["worktree", "add", "-b", input.newRefName, "--", worktreePath, startPoint]
        : ["worktree", "add", "--", worktreePath, targetBranch];
    const onCheckoutProgress = progress?.onCheckoutProgress;
    let claimed = false;
    const claim = Effect.suspend(() => {
      if (claimed) return Effect.void;
      claimed = true;
      return progress?.onWorktreeClaimed?.(worktreePath) ?? Effect.void;
    });

    const checkoutWorkers =
      (yield* readConfigValue(input.cwd, "checkout.workers")) ??
      (hostPlatform === "darwin" ? "2" : "0");
    const addOptions: ExecuteGitOptions = {
      fallbackErrorDetail: "Git could not make the worktree.",
      timeoutMs: WORKTREE_ADD_TIMEOUT_MS,
      // The project's post-checkout hook may install packages and print a lot.
      appendTruncationMarker: true,
      ...(progress
        ? {
            env: {
              LC_ALL: "C",
              // Git only prints checkout progress when stderr is a tty or the
              // delay elapsed. GIT_PROGRESS_DELAY=0 forces it through the pipe.
              ...(onCheckoutProgress ? { GIT_PROGRESS_DELAY: "0" } : {}),
            },
            progress: {
              // The files are there, and the project's post-checkout hook runs next. It can fail,
              // hang or be cut by a cancel, and only the caller can tell that nobody will use the
              // folder then.
              onStdoutLine: (line) => (line.startsWith("HEAD is now at ") ? claim : Effect.void),
              ...(onCheckoutProgress
                ? {
                    onStderrLine: (line: string) => {
                      const parsed = parseGitCheckoutProgressLine(line);
                      return parsed ? onCheckoutProgress(parsed) : Effect.void;
                    },
                  }
                : {}),
            },
          }
        : {}),
    };
    const config = ["-c", `checkout.workers=${checkoutWorkers}`];
    if (hostPlatform === "darwin" && input.path == null) {
      const cacheArgs = yield* macWorktreeCacheArgs(
        path,
        worktreePath,
        executeGit(
          "GitVcsDriver.createWorktree.untrackedCache",
          input.cwd,
          ["config", "--get", "core.untrackedCache"],
          { allowNonZeroExit: true },
        ),
      );
      config.push(...cacheArgs);
    }
    const add = executeGit("GitVcsDriver.createWorktree", input.cwd, [...config, ...args], {
      ...addOptions,
      runsAgain: {
        after: [STOPPED_AT_UNFINISHED_WORKTREE, STOPPED_AT_LOCKED_CONFIG, STOPPED_AT_REPACK],
        args: [...config, "worktree", "add", "--", worktreePath, targetBranch],
        onAgain: (matched) => {
          if (matched === STOPPED_AT_LOCKED_CONFIG) lacksUpstream = true;
        },
      },
    }).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          const reservation = yield* worktreeReservation(
            input.cwd,
            targetBranch,
            worktreePath,
          ).pipe(Effect.orElseSucceed(() => null));
          if (reservation?.path && error.reason === "branch_checked_out_in_worktree") {
            return yield* new GitCommandError({
              ...error,
              checkoutConflict: { path: reservation.path, branch: targetBranch },
            });
          }
          // With `-b` Git has made the branch before it looks at the path.
          if (
            !reservation?.deleted ||
            (input.newRefName && !(yield* branchExists(input.cwd, targetBranch)))
          ) {
            return yield* error;
          }
          return yield* executeGit(
            "GitVcsDriver.createWorktree",
            input.cwd,
            [...config, "worktree", "add", "--force", "--", worktreePath, targetBranch],
            addOptions,
          );
        }),
      ),
      // The checkout is complete by then, and Git documents that this hook cannot affect it.
      Effect.catchIf(
        (error) => error.detail === WORKTREE_HOOK_FAILED,
        (error) =>
          Effect.logWarning("the post-checkout hook failed in a new worktree", {
            worktreePath,
            exitCode: error.exitCode,
          }).pipe(Effect.andThen(progress?.onHookFailed?.() ?? Effect.void)),
      ),
    );
    yield* (
      hostPlatform === "darwin"
        ? add.pipe(macWorktreeAdds.withPermit, Effect.withSpan("GitVcsDriver.worktreeAddWindow"))
        : add
    ).pipe(
      Effect.onError(() =>
        Effect.gen(function* () {
          if (claimed || createdNewBranch === null) return;
          yield* deleteLocalBranch({
            cwd: input.cwd,
            refName: createdNewBranch.name,
            expectedTip: createdNewBranch.startSha,
            force: true,
          });
        }).pipe(Effect.ignoreCause),
      ),
    );
    // The folder may have been a worktree of another repository a moment ago.
    yield* forgetRepositoryPathsIn(worktreePath);
    if (lacksUpstream) {
      yield* runGit("GitVcsDriver.createWorktree.setUpstream", input.cwd, [
        "branch",
        "--set-upstream-to",
        startPoint,
        "--",
        targetBranch,
      ]).pipe(Effect.ignore({ log: true }));
    }

    yield* claim;

    // `git worktree add` leaves submodules empty, so a repo that keeps agent
    // skills, tooling or source in one gets a worktree that is quietly missing
    // them. Best-effort: the objects are usually already in the parent's
    // `.git/modules`, but a first-ever clone needs the network, and failing to
    // populate a submodule must not roll back the caller's thread. Repos with
    // hundreds of nested submodules opt out or stop at the top level; the
    // caller resolves that from settings, or the checkout's t3.json decides.
    const hasSubmodules = yield* fileSystem
      .exists(path.join(worktreePath, ".gitmodules"))
      .pipe(Effect.orElseSucceed(() => false));
    const submoduleMode = !hasSubmodules
      ? { value: "none" as const, source: "environment" as const }
      : resolveProjectFileBackedSetting(
          "worktreeSubmodules",
          options?.submodules ?? null,
          options?.submodules != null
            ? null
            : yield* fileSystem.readFileString(path.join(worktreePath, T3_PROJECT_FILE_NAME)).pipe(
                Effect.flatMap((contents) => {
                  const file = parseT3ProjectFile(contents);
                  return file === null
                    ? Effect.logWarning("t3.json is invalid; initializing submodules recursively", {
                        worktreePath,
                      }).pipe(Effect.as(null))
                    : Effect.succeed(file);
                }),
                Effect.orElseSucceed(() => null),
              ),
        );
    if (hasSubmodules && submoduleMode.value === "none" && progress?.onSubmodulesDisabled) {
      yield* progress.onSubmodulesDisabled({
        source: submoduleMode.source === "t3.json" ? "t3.json" : "settings",
      });
    }
    if (submoduleMode.value !== "none") {
      if (progress?.onSubmodulesStarted) {
        yield* progress.onSubmodulesStarted();
      }
      const onSubmoduleLine = progress?.onSubmoduleLine;
      yield* runGit(
        "GitVcsDriver.createWorktree.updateSubmodules",
        worktreePath,
        submoduleMode.value === "recursive"
          ? ["submodule", "update", "--init", "--recursive"]
          : ["submodule", "update", "--init"],
        {
          timeoutMs: WRITE_FILES_TIMEOUT_MS,
          // Nobody sees a login prompt here, and the new chat would wait for it.
          env: { ...STATUS_UPSTREAM_REFRESH_ENV, ...(onSubmoduleLine ? { LC_ALL: "C" } : {}) },
          ...(onSubmoduleLine
            ? { progress: { onStdoutLine: onSubmoduleLine, onStderrLine: onSubmoduleLine } }
            : {}),
        },
      ).pipe(
        Effect.matchEffect({
          onFailure: (cause) =>
            Effect.logWarning("worktree submodule checkout failed; submodule paths are empty", {
              worktreePath,
              cause,
            }).pipe(
              Effect.andThen(
                progress?.onSubmodulesFinished
                  ? progress.onSubmodulesFinished({ ok: false, detail: cause.message })
                  : Effect.void,
              ),
            ),
          onSuccess: () =>
            progress?.onSubmodulesFinished
              ? progress.onSubmodulesFinished({ ok: true, detail: null })
              : Effect.void,
        }),
      );
    }

    if (input.newRefName && input.baseRefName) {
      // A checkout can start at a commit or tag, but a PR must target a branch.
      yield* Effect.gen(function* () {
        const baseBranch = yield* resolveBranchName(input.cwd, input.baseRefName!);
        const base =
          baseBranch ||
          (yield* runGitStdout("GitVcsDriver.createWorktree.readStartCommit", worktreePath, [
            "rev-parse",
            "--verify",
            "HEAD^{commit}",
          ])).trim();
        const key = baseBranch ? "gh-merge-base" : GitVcsDriver.BRANCH_START_COMMIT_KEY;
        yield* runGit("GitVcsDriver.createWorktree.configureBaseRef", input.cwd, [
          "config",
          `branch.${input.newRefName}.${key}`,
          base,
        ]);
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Worktree created but its PR base could not be recorded", {
            worktreePath,
            cause,
          }),
        ),
      );
    }

    return {
      worktree: {
        path: worktreePath,
        refName: targetBranch,
      },
    };
  });

  const fetchPullRequestBranch: GitVcsDriver.GitVcsDriver["Service"]["fetchPullRequestBranch"] =
    Effect.fn("fetchPullRequestBranch")(function* (input) {
      const remoteName = input.remoteName ?? (yield* resolvePrimaryRemoteName(input.cwd));
      yield* executeFetch(
        "GitVcsDriver.fetchPullRequestBranch",
        input.cwd,
        [
          "fetch",
          "--progress",
          "--no-tags",
          "--",
          remoteName,
          `+refs/pull/${input.prNumber}/head:refs/heads/${input.branch}`,
        ],
        {
          fallbackErrorDetail: "Git could not fetch the pull request's branch.",
        },
      );
    });

  const resolveCommit: GitVcsDriver.GitVcsDriver["Service"]["resolveCommit"] = Effect.fn(
    "resolveCommit",
  )(function* (input) {
    const commitSha = yield* runGitStdout("GitVcsDriver.resolveCommit", input.cwd, [
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${input.revision}^{commit}`,
    ]).pipe(Effect.map((stdout) => stdout.trim()));

    return { commitSha };
  });

  const fetchPullRequestHeadCommit: GitVcsDriver.GitVcsDriver["Service"]["fetchPullRequestHeadCommit"] =
    Effect.fn("fetchPullRequestHeadCommit")(function* (input) {
      const remoteName = input.remoteName ?? (yield* resolvePrimaryRemoteName(input.cwd));
      // A ref of its own: a branch may be checked out somewhere, and FETCH_HEAD belongs to
      // whichever fetch in this folder ended last.
      const ref = `refs/t3/pull-head/${yield* crypto.randomUUIDv4().pipe(Effect.orDie)}`;
      return yield* executeFetch(
        "GitVcsDriver.fetchPullRequestHeadCommit",
        input.cwd,
        [
          "fetch",
          "--progress",
          "--no-tags",
          "--no-write-fetch-head",
          "--",
          remoteName,
          `+refs/pull/${input.prNumber}/head:${ref}`,
        ],
        {
          fallbackErrorDetail: "Git could not fetch the pull request.",
        },
      ).pipe(
        Effect.andThen(resolveCommit({ cwd: input.cwd, revision: ref })),
        Effect.ensuring(
          runGit("GitVcsDriver.fetchPullRequestHeadCommit", input.cwd, [
            "update-ref",
            "-d",
            ref,
          ]).pipe(Effect.ignore({ log: true })),
        ),
      );
    });

  const refreshCheckedOutBranch: GitVcsDriver.GitVcsDriver["Service"]["refreshCheckedOutBranch"] =
    Effect.fn("refreshCheckedOutBranch")(function* (input) {
      const readHead = Effect.gen(function* () {
        const operation = "GitVcsDriver.refreshCheckedOutBranch.head";
        const args = ["rev-parse", "HEAD", "--symbolic-full-name", "HEAD"];
        const refs = yield* runGitStdout(operation, input.cwd, args);
        const [headCommit, headRef] = refs.split("\n");
        if (!headCommit || !headRef) {
          return yield* new GitCommandError({
            ...gitCommandContext({ operation, cwd: input.cwd, args }),
            detail: "Could not identify the checked out branch.",
          });
        }
        return { headCommit, branch: branchNameFromHeadRef(headRef) };
      });
      const { headCommit, branch } = yield* readHead;
      if (headCommit === input.targetCommit) {
        return { headCommit, moved: false, onTarget: true };
      }

      const worktreeChanges = yield* runGitStdout(
        "GitVcsDriver.refreshCheckedOutBranch.status",
        input.cwd,
        ["status", "--porcelain"],
      );
      // An ours merge and an interactive rebase stop can both look clean. A rewritten
      // PR would reset away the work in progress even in a reused worktree.
      if (
        worktreeChanges.trim().length > 0 ||
        (yield* findUnfinishedWork("GitVcsDriver.refreshCheckedOutBranch.unfinished", input.cwd))
      ) {
        return { headCommit, moved: false, onTarget: false };
      }

      const isAncestor = yield* executeGit(
        "GitVcsDriver.refreshCheckedOutBranch.isAncestor",
        input.cwd,
        ["merge-base", "--is-ancestor", headCommit, input.targetCommit],
        { allowNonZeroExit: true },
      ).pipe(Effect.map((result) => result.exitCode === 0));
      // A rewritten head (rebase, squash, amend) does not descend from the checkout, so it can
      // only be taken by resetting. That is lossless exactly when the tree is clean and HEAD
      // never left the commit the upstream held before the fetch.
      if (!isAncestor && headCommit !== input.resetWhenHeadCommit) {
        return { headCommit, moved: false, onTarget: false };
      }

      const ignored = yield* ignoredFilesReplacedBy(input.cwd, input.targetCommit);
      if (ignored.unsafe.size > 0) {
        return { headCommit, moved: false, onTarget: false };
      }

      if (!isAncestor) {
        // The commit being reset away is about to be reachable from nothing. It is only ever a
        // commit the remote already held, but "the remote held it" stops being a way back once
        // the head it belonged to has been rewritten, so a ref keeps it findable.
        yield* executeGit(
          "GitVcsDriver.refreshCheckedOutBranch.keepPrevious",
          input.cwd,
          ["update-ref", "refs/t3code/pre-refresh", headCommit],
          { fallbackErrorDetail: "Git could not save where this folder was before." },
        );
      }

      // A hook or another writer can move the branch while we save it. A reset
      // also drops newly staged edits. Switch checks the index as well as the files.
      const current = yield* readHead;
      if (current.headCommit !== headCommit || current.branch !== branch) {
        return { headCommit: current.headCommit, moved: false, onTarget: false };
      }
      const protect = ignored.identical ? [] : ["--no-overwrite-ignore"];
      yield* executeGit(
        "GitVcsDriver.refreshCheckedOutBranch.move",
        input.cwd,
        isAncestor
          ? ["merge", "--ff-only", "--no-squash", ...protect, input.targetCommit]
          : [
              "switch",
              ...protect,
              ...(branch ? ["--no-track", "-C", branch] : ["--detach"]),
              input.targetCommit,
            ],
        {
          timeoutMs: WRITE_FILES_TIMEOUT_MS,
          fallbackErrorDetail: "Git could not move this folder to the pull request.",
          appendTruncationMarker: true,
        },
      );

      return { headCommit: input.targetCommit, moved: true, onTarget: true };
    });

  const fetchRemote: GitVcsDriver.GitVcsDriver["Service"]["fetchRemote"] = Effect.fn("fetchRemote")(
    function* (input) {
      const args = ["fetch", "--progress", "--", input.remoteName];
      const options = {
        env: { ...STATUS_UPSTREAM_REFRESH_ENV, LC_ALL: "C" },
        fallbackErrorDetail: `Git could not fetch from ${input.remoteName}.`,
      };
      // Retry once if a background fetch won the ref update or the connection dropped.
      const runFetch = (fetchArgs: readonly string[]) => {
        const run = executeFetch("GitVcsDriver.fetchRemote", input.cwd, fetchArgs, {
          ...options,
          allowNonZeroExit: true,
        });
        return run.pipe(
          Effect.flatMap((result) =>
            result.exitCode !== 0 &&
            (isRefLockFailure(result.stderr) || isFetchConnectionDrop(result.stderr))
              ? run
              : Effect.succeed(result),
          ),
        );
      };
      const fetchAll = runFetch(args).pipe(
        Effect.flatMap((result) =>
          result.exitCode === 0
            ? Effect.void
            : Effect.fail(
                new GitCommandError({
                  ...gitCommandContext({
                    operation: "GitVcsDriver.fetchRemote",
                    cwd: input.cwd,
                    args,
                  }),
                  detail: fetchFailureDetail(result.stderr) ?? options.fallbackErrorDetail,
                  ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
                  stdoutLength: result.stdout.length,
                  stderrLength: result.stderr.length,
                }),
              ),
        ),
      );
      if (input.refName === undefined) {
        return yield* fetchAll.pipe(Effect.asVoid);
      }
      const branch =
        parseRemoteRefWithRemoteNames(input.refName, [input.remoteName])?.branchName ??
        input.refName;
      const scopedArgs = [
        ...args,
        `+refs/heads/${branch}:refs/remotes/${input.remoteName}/${branch}`,
      ];
      const result = yield* runFetch(scopedArgs);
      if (result.exitCode === 0) return;
      if (
        result.stderr
          .split(/\r?\n/)
          .includes(`fatal: couldn't find remote ref refs/heads/${branch}`)
      ) {
        return yield* fetchAll.pipe(Effect.asVoid);
      }
      return yield* new GitCommandError({
        ...gitCommandContext({
          operation: "GitVcsDriver.fetchRemote",
          cwd: input.cwd,
          args: scopedArgs,
        }),
        detail: fetchFailureDetail(result.stderr) ?? options.fallbackErrorDetail,
        ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
        stdoutLength: result.stdout.length,
        stderrLength: result.stderr.length,
      });
    },
  );

  const resolveRemoteTrackingCommit: GitVcsDriver.GitVcsDriver["Service"]["resolveRemoteTrackingCommit"] =
    Effect.fn("resolveRemoteTrackingCommit")(function* (input) {
      const localBranch = input.refName.startsWith("refs/heads/")
        ? input.refName.slice("refs/heads/".length)
        : null;
      const parsedRemoteRef =
        localBranch === null
          ? parseRemoteRefWithRemoteNames(
              input.refName.replace(/^refs\/remotes\//, ""),
              (yield* listRemoteNames(input.cwd)).toSorted(
                (left, right) => right.length - left.length,
              ),
            )
          : null;
      const remoteRefName =
        parsedRemoteRef?.remoteRef ?? `${input.fallbackRemoteName}/${localBranch ?? input.refName}`;
      const commitSha = yield* runGitStdout("GitVcsDriver.resolveRemoteTrackingCommit", input.cwd, [
        "rev-parse",
        "--verify",
        `refs/remotes/${remoteRefName}^{commit}`,
      ]).pipe(Effect.map((stdout) => stdout.trim()));

      return { commitSha, remoteRefName };
    });

  const fetchRemoteBranch: GitVcsDriver.GitVcsDriver["Service"]["fetchRemoteBranch"] = Effect.fn(
    "fetchRemoteBranch",
  )(function* (input) {
    yield* executeFetch("GitVcsDriver.fetchRemoteBranch.fetch", input.cwd, [
      "fetch",
      "--progress",
      "--no-tags",
      "--",
      input.remoteName,
      `+refs/heads/${input.remoteBranch}:refs/remotes/${input.remoteName}/${input.remoteBranch}`,
    ]);

    const localBranchAlreadyExists = yield* branchExists(input.cwd, input.localBranch);
    const targetRef = `${input.remoteName}/${input.remoteBranch}`;
    yield* runGit(
      "GitVcsDriver.fetchRemoteBranch.materialize",
      input.cwd,
      localBranchAlreadyExists
        ? ["branch", "--force", "--", input.localBranch, targetRef]
        : ["branch", "--", input.localBranch, targetRef],
    );
  });

  const fetchRemoteTrackingBranch: GitVcsDriver.GitVcsDriver["Service"]["fetchRemoteTrackingBranch"] =
    Effect.fn("fetchRemoteTrackingBranch")(function* (input) {
      yield* executeFetch("GitVcsDriver.fetchRemoteTrackingBranch", input.cwd, [
        "fetch",
        "--progress",
        "--no-tags",
        "--",
        input.remoteName,
        `+refs/heads/${input.remoteBranch}:refs/remotes/${input.remoteName}/${input.remoteBranch}`,
      ]);
    });

  const setBranchUpstream: GitVcsDriver.GitVcsDriver["Service"]["setBranchUpstream"] = (input) =>
    runGit("GitVcsDriver.setBranchUpstream", input.cwd, [
      "branch",
      "--set-upstream-to",
      // In full: a fork's main is opened as "someone/main", which is the short name of both.
      `refs/remotes/${input.remoteName}/${input.remoteBranch}`,
      "--",
      input.branch,
    ]).pipe(
      Effect.andThen(
        PULL_REQUEST_BRANCH.test(input.branch)
          ? runGit("GitVcsDriver.setBranchUpstream.pullRequestHead", input.cwd, [
              "config",
              `branch.${input.branch}.${PULL_REQUEST_HEAD_KEY}`,
              `${input.remoteName}/${input.remoteBranch}`,
            ])
          : Effect.void,
      ),
    );

  const removeWorktree: GitVcsDriver.GitVcsDriver["Service"]["removeWorktree"] = Effect.fn(
    "removeWorktree",
  )(function* (input) {
    // Git refuses to remove a worktree with untracked files unless forced, but
    // its check honors `status.showUntrackedFiles=no` and would delete them.
    const args = ["-c", "status.showUntrackedFiles=normal", "worktree", "remove"];
    if (input.force) {
      args.push("--force");
    }
    const folder = path.resolve(input.cwd, input.path);
    args.push(folder);
    const finish = yield* Effect.tryPromise({
      try: () => prepareCheckoutRemoval(folder),
      catch: (cause) =>
        new GitCommandError({
          ...gitCommandContext({ operation: "GitVcsDriver.removeWorktree", cwd: input.cwd, args }),
          detail: `Git kept the worktree because ${cause instanceof FolderStays ? cause.message : "its folder could not be checked"}.`,
          cause,
        }),
    });
    const result = yield* executeGitWithStableDiagnostics(
      "GitVcsDriver.removeWorktree",
      input.cwd,
      args,
      {
        // Removing dependency-heavy worktrees is filesystem-bound and can take
        // minutes, especially on Windows. Keep it bounded without interrupting
        // git midway through cleanup.
        timeoutMs: WORKTREE_REMOVE_TIMEOUT_MS,
        allowNonZeroExit: true,
      },
    );
    if (result.exitCode === 0) {
      return;
    }
    // Threads can share a worktree path, and worktrees get removed or pruned
    // outside the app, so a worktree that is already gone is a no-op rather
    // than an error. Prune so no stale registration lingers to block a later
    // `worktree add` at the same path. Only that one: the drive of another may
    // not be plugged in.
    const alreadyGone =
      isMissingWorktreeStderr(result.stderr) &&
      !(yield* fileSystem.exists(folder).pipe(Effect.orElseSucceed(() => false)));
    if (alreadyGone) {
      const gone = path.resolve(input.cwd, input.path);
      const real = (yield* resolveDeepestRealPath(gone, path)) ?? gone;
      yield* pruneWorktrees({ cwd: input.cwd, only: { path: real } });
      return;
    }
    if (yield* Effect.tryPromise(() => finish(result)).pipe(Effect.orElseSucceed(() => false)))
      return;
    // Git never removes a worktree with submodules unforced, clean or not. Their repositories go
    // with it, so also look for commits and stashes there that are nowhere else.
    let kept = result.stderr.includes("contains modified or untracked files")
      ? "Git kept the worktree because it has uncommitted changes."
      : undefined;
    if (!input.force && result.stderr.includes("containing submodules")) {
      const status = "status --porcelain --untracked-files=normal --ignore-submodules=none";
      const unsaved = yield* Effect.all(
        [
          status.split(" "),
          [
            "submodule",
            "foreach",
            "--quiet",
            "--recursive",
            `git ${status} && git for-each-ref refs/stash && git rev-list --max-count=1 HEAD --branches --not --remotes`,
          ],
        ].map((check) =>
          runGitStdout(
            "GitVcsDriver.removeWorktree.unsaved",
            path.resolve(input.cwd, input.path),
            check,
          ),
        ),
        { concurrency: "unbounded" },
      );
      if (unsaved.every((found) => found.trim() === ""))
        return yield* removeWorktree({ ...input, force: true });
      kept = `Git kept the worktree because ${unsaved[0]!.trim() === "" ? "a submodule in it has changes, commits or stashes that are nowhere else" : "it has uncommitted changes"}.`;
    }
    // Raw stderr stays out of both the wire error and the log (it can carry
    // secrets); log bounded diagnostics so a genuine failure is visible
    // server-side.
    yield* Effect.logWarning(
      `GitVcsDriver.removeWorktree: git worktree remove exited with code ${result.exitCode} for ${input.path} (stderr length ${result.stderr.length}).`,
    );
    return yield* new GitCommandError({
      ...gitCommandContext({ operation: "GitVcsDriver.removeWorktree", cwd: input.cwd, args }),
      detail: kept ?? "Git could not remove the worktree.",
      ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
      stdoutLength: result.stdout.length,
      stderrLength: result.stderr.length,
    });
  });

  const countLooseCommits: GitVcsDriver.GitVcsDriver["Service"]["countLooseCommits"] = (input) =>
    executeGit(
      "GitVcsDriver.countLooseCommits",
      input.cwd,
      ["rev-list", "--count", "HEAD", "--not", "--branches", "--tags", "--remotes"],
      { timeoutMs: 15_000, fallbackErrorDetail: "git rev-list failed" },
    ).pipe(Effect.map((result) => Number.parseInt(result.stdout.trim(), 10) || 0));

  const pruneWorktrees: GitVcsDriver.GitVcsDriver["Service"]["pruneWorktrees"] = Effect.fn(
    "pruneWorktrees",
  )(function* (input) {
    const { cwd, only } = input;
    if (only !== undefined) {
      const { stdout } = yield* executeWorktreeList("GitVcsDriver.pruneWorktrees", cwd, []);
      const gone = stdout.split("\0\0").flatMap((record) => {
        const fields = record.split("\0");
        const worktree = fields.find((field) => field.startsWith("worktree "))?.slice(9);
        return worktree !== undefined &&
          fields.some((field) => field.startsWith("prunable")) &&
          (path.resolve(cwd, worktree) === only.path ||
            (only.branch !== undefined && fields.includes(`branch refs/heads/${only.branch}`)))
          ? [worktree]
          : [];
      });
      for (const worktree of gone) {
        // Git refuses a folder that was emptied. createWorktree can reclaim that path with
        // worktree add --force. A repository-wide prune would forget unplugged drives too.
        if (yield* fileSystem.exists(worktree).pipe(Effect.orElseSucceed(() => true))) continue;
        yield* executeGit(
          "GitVcsDriver.pruneWorktrees",
          cwd,
          ["worktree", "remove", "--", worktree],
          {
            timeoutMs: 15_000,
            allowNonZeroExit: true,
          },
        );
      }
      return;
    }
    yield* executeGit("GitVcsDriver.pruneWorktrees", cwd, ["worktree", "prune"], {
      timeoutMs: 15_000,
      fallbackErrorDetail: "Git could not tidy up its worktrees.",
    });
  });

  // During a rebase or bisect, worktree list shows only a detached HEAD.
  // Check the same reservations as branch -D without visiting the checkout folders.
  const reservedByOperation = Effect.fnUntraced(function* (cwd: string, branch: string) {
    const common = yield* readGitCommonDir(cwd);
    if (common === null) return true;
    const worktrees = path.join(common, "worktrees");
    const linked = yield* fileSystem.readDirectory(worktrees).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed([]),
      ),
    );
    const ref = `refs/heads/${branch}`;
    for (const dir of [common, ...linked.map((id) => path.join(worktrees, id))]) {
      const names = yield* fileSystem.readDirectory(dir);
      if (names.includes("BISECT_START")) {
        const start = trimAsciiWhitespace(
          yield* fileSystem.readFileString(path.join(dir, "BISECT_START")),
        );
        if (start === branch || start === ref) return true;
      }
      for (const name of ["rebase-merge", "rebase-apply"]) {
        if (!names.includes(name)) continue;
        const rebase = path.join(dir, name);
        const head = yield* fileSystem.readFileString(path.join(rebase, "head-name"));
        if (trimAsciiWhitespace(head) === ref) return true;
        const updates = path.join(rebase, "update-refs");
        if (
          (yield* fileSystem.exists(updates)) &&
          (yield* fileSystem.readFileString(updates)).split("\n").includes(ref)
        )
          return true;
      }
    }
    return false;
  });

  const deleteLocalBranch: GitVcsDriver.GitVcsDriver["Service"]["deleteLocalBranch"] = Effect.fn(
    "deleteLocalBranch",
  )(function* (input) {
    if (input.force && input.expectedTip !== undefined) {
      // branch -D checks worktrees but has no way to require the original tip.
      const reservation = yield* worktreeReservation(input.cwd, input.refName);
      if (reservation.path !== undefined || reservation.deleted) return;
      if (
        reservation.detached &&
        (yield* reservedByOperation(input.cwd, input.refName).pipe(
          Effect.orElseSucceed(() => true),
        ))
      )
        return;
      yield* executeGit(
        "GitVcsDriver.deleteLocalBranch",
        input.cwd,
        ["update-ref", "--no-deref", "-d", `refs/heads/${input.refName}`, input.expectedTip],
        { timeoutMs: 10_000 },
      );
      // Like branch -D, clear tracking and PR settings along with the branch.
      if (!(yield* branchExists(input.cwd, input.refName))) {
        yield* executeGit(
          "GitVcsDriver.deleteLocalBranch.config",
          input.cwd,
          ["config", "--local", "--remove-section", `branch.${input.refName}`],
          { allowNonZeroExit: true, timeoutMs: 10_000 },
        );
      }
      return;
    }
    yield* executeGit(
      "GitVcsDriver.deleteLocalBranch",
      input.cwd,
      ["branch", input.force === true ? "-D" : "-d", "--", input.refName],
      {
        timeoutMs: 10_000,
        fallbackErrorDetail: "Git could not delete the branch.",
      },
    );
  });

  const renameBranch: GitVcsDriver.GitVcsDriver["Service"]["renameBranch"] = Effect.fn(
    "renameBranch",
  )(function* (input) {
    if (input.oldBranch === input.newBranch) {
      return { branch: input.newBranch };
    }
    const targetBranch = input.exactName
      ? input.newBranch
      : yield* resolveAvailableBranchName(input.cwd, input.newBranch);

    yield* executeGit(
      "GitVcsDriver.renameBranch",
      input.cwd,
      ["branch", "-m", "--", input.oldBranch, targetBranch],
      {
        timeoutMs: 10_000,
        fallbackErrorDetail: "Git could not rename the branch.",
      },
    );

    return { branch: targetBranch };
  });

  const switchRef: GitVcsDriver.GitVcsDriver["Service"]["switchRef"] = Effect.fn("switchRef")(
    function* (input) {
      yield* ensureMayLeaveCheckout(input.cwd);
      const [localInputExists, remoteExists] = yield* Effect.all(
        [
          executeGit(
            "GitVcsDriver.switchRef.localInputExists",
            input.cwd,
            ["show-ref", "--verify", "--quiet", `refs/heads/${input.refName}`],
            {
              timeoutMs: 5_000,
              allowNonZeroExit: true,
            },
          ).pipe(Effect.map((result) => result.exitCode === 0)),
          executeGit(
            "GitVcsDriver.switchRef.remoteExists",
            input.cwd,
            ["show-ref", "--verify", "--quiet", `refs/remotes/${input.refName}`],
            {
              timeoutMs: 5_000,
              allowNonZeroExit: true,
            },
          ).pipe(Effect.map((result) => result.exitCode === 0)),
        ],
        { concurrency: "unbounded" },
      );

      const localTrackedBranchCandidate = deriveLocalBranchNameFromRemoteRef(input.refName);
      const localTrackingBranch = remoteExists
        ? yield* executeGit(
            "GitVcsDriver.switchRef.localTrackingBranch",
            input.cwd,
            [
              "for-each-ref",
              "--format=%(refname:strip=2)\t%(upstream:strip=2)\t%(HEAD)\t%(worktreepath)",
              "refs/heads",
            ],
            {
              timeoutMs: 5_000,
              allowNonZeroExit: true,
            },
          ).pipe(
            Effect.map((result) =>
              result.exitCode === 0
                ? parseTrackingBranchByUpstreamRef(
                    result.stdout,
                    input.refName,
                    localTrackedBranchCandidate,
                  )
                : null,
            ),
          )
        : null;

      const localTrackedBranchTargetExists =
        remoteExists && localTrackedBranchCandidate
          ? yield* executeGit(
              "GitVcsDriver.switchRef.localTrackedBranchTargetExists",
              input.cwd,
              ["show-ref", "--verify", "--quiet", `refs/heads/${localTrackedBranchCandidate}`],
              {
                timeoutMs: 5_000,
                allowNonZeroExit: true,
              },
            ).pipe(Effect.map((result) => result.exitCode === 0))
          : false;

      const checkoutArgs = localInputExists
        ? ["checkout", input.refName]
        : remoteExists && !localTrackingBranch && localTrackedBranchTargetExists
          ? ["checkout", input.refName]
          : remoteExists && !localTrackingBranch
            ? ["checkout", "--track", input.refName]
            : remoteExists && localTrackingBranch
              ? ["checkout", localTrackingBranch]
              : ["checkout", input.refName];

      // A remote can hold a branch named "-f", which Git would take for an option. Before 2.43 its
      // checkout refuses --end-of-options in front of a branch.
      if (checkoutArgs.at(-1)?.startsWith("-")) {
        return yield* new GitCommandError({
          operation: "GitVcsDriver.switchRef.checkout",
          command: "git",
          cwd: input.cwd,
          detail: "Git cannot switch to a branch whose name starts with a dash.",
        });
      }

      // A stale ref must not turn into a path checkout that discards local edits.
      const tryCheckout = (...options: ReadonlyArray<string>) =>
        executeGit(
          "GitVcsDriver.switchRef.checkout",
          input.cwd,
          ["checkout", ...options, ...checkoutArgs.slice(1), "--"],
          {
            timeoutMs: WRITE_FILES_TIMEOUT_MS,
            fallbackErrorDetail: "Git could not switch the branch.",
            appendTruncationMarker: true,
          },
        );
      const checkout = (...options: ReadonlyArray<string>) =>
        tryCheckout("--no-overwrite-ignore", ...options).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              if (error.detail !== CHECKOUT_OVER_FILES_DETAIL) return yield* error;
              // Checkout prefers the local branch over a same-named tag. rev-parse does not.
              const branch = checkoutArgs.at(-1)!;
              const target =
                localInputExists || localTrackingBranch
                  ? `refs/heads/${branch}`
                  : remoteExists
                    ? `refs/remotes/${branch}`
                    : branch;
              const { commitSha } = yield* resolveCommit({ cwd: input.cwd, revision: target });
              const identical = yield* refuseToReplaceIgnoredFiles(input.cwd, commitSha, "switch");
              if (!identical) return yield* error;
              return yield* tryCheckout(...options);
            }),
          ),
        );
      yield* checkout().pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            if (error.reason !== "branch_checked_out_in_worktree") return yield* error;
            const branch = checkoutArgs.at(-1) ?? input.refName;
            const reservation = yield* worktreeReservation(input.cwd, branch).pipe(
              Effect.orElseSucceed(() => null),
            );
            if (reservation?.deleted) return yield* checkout("--ignore-other-worktrees");
            if (!reservation?.path) return yield* error;
            return yield* new GitCommandError({
              ...error,
              checkoutConflict: { path: reservation.path, branch },
            });
          }),
        ),
      );

      const refName = yield* runGitStdout("GitVcsDriver.switchRef.currentBranch", input.cwd, [
        "branch",
        "--show-current",
      ]).pipe(Effect.map((stdout) => stdout.trim() || null));

      return { refName };
    },
  );

  const undoCommit: GitVcsDriver.GitVcsDriver["Service"]["undoCommit"] = Effect.fn("undoCommit")(
    function* ({ cwd, expectedBranch, expectedCommit }) {
      const operation = "GitVcsDriver.undoCommit";
      const refuse = (detail: string) =>
        new GitCommandError({
          ...gitCommandContext({ operation, cwd, args: ["update-ref"] }),
          detail,
        });
      const work = yield* findUnfinishedWork(operation, cwd);
      if (work) return yield* refuse(`Finish or abort the ${work.kind} in this folder first.`);
      const last = yield* executeGit(
        operation,
        cwd,
        ["log", "--max-count=1", "--no-show-signature", "--format=%H%n%P%n%B"],
        { allowNonZeroExit: true },
      );
      const [commit = "", parentLine = "", ...message] = last.stdout.split("\n");
      if (last.exitCode !== 0 || !commit) return yield* refuse("There is no commit to undo.");
      const parents = parentLine.split(" ").filter(Boolean);
      if (parents.length !== 1) {
        return yield* refuse(
          parents.length === 0
            ? "This is the first commit, so there is nothing to go back to."
            : "The last commit joins two branches. Ask the agent to undo it.",
        );
      }
      const branch = (yield* runGitStdout(operation, cwd, ["branch", "--show-current"])).trim();
      if (
        (expectedCommit !== undefined && expectedCommit !== commit) ||
        (expectedBranch !== undefined && expectedBranch !== (branch || null))
      ) {
        return yield* refuse("The branch or last commit changed. Review it before undoing.");
      }
      const pushed = branch ? yield* readPushedCommit(cwd, branch) : null;
      const own = yield* runGitStdout(operation, cwd, [
        "rev-list",
        "--max-count=1",
        "HEAD",
        "--not",
        "--remotes",
        ...(pushed ? [pushed] : []),
      ]);
      const published =
        "The last commit is already on the remote. Ask the agent to revert it instead.";
      if (own.trim() !== commit) return yield* refuse(published);

      // A single-branch clone need not have any tracking ref for this branch. A push
      // from outside SSHCode also leaves no local record here. Ask only on Undo.
      const remoteName = branch ? (yield* resolvePushRemote(cwd, branch)).name : null;
      if (remoteName && (yield* remoteExists({ cwd, remoteName }))) {
        const remoteRef = `refs/heads/${branch}`;
        const unverified = "Could not verify the last commit on the remote. Fetch and try again.";
        const remote = yield* executeGit(
          operation,
          cwd,
          ["ls-remote", "--refs", "--", remoteName, remoteRef],
          { env: STATUS_UPSTREAM_REFRESH_ENV, timeoutMs: 20_000 },
        ).pipe(Effect.mapError(() => refuse(unverified)));
        const tip = remote.stdout
          .split("\n")
          .map((line) => line.split("\t"))
          .find(([, ref]) => ref === remoteRef)?.[0];
        if (tip) {
          const contains = yield* executeGit(
            operation,
            cwd,
            ["merge-base", "--is-ancestor", commit, tip],
            { allowNonZeroExit: true },
          );
          if (contains.exitCode === 0) return yield* refuse(published);
          if (contains.exitCode !== 1) return yield* refuse(unverified);
        }
        if (
          (yield* findUnfinishedWork(operation, cwd)) ||
          (yield* runGitStdout(operation, cwd, ["branch", "--show-current"])).trim() !== branch
        ) {
          return yield* refuse(
            "The checkout changed while checking the remote. Review it before undoing.",
          );
        }
      }
      // What `reset --soft` does, but never to a commit made since it was looked at.
      yield* executeGit(
        operation,
        cwd,
        [
          "update-ref",
          "-m",
          "undo commit",
          branch ? `refs/heads/${branch}` : "HEAD",
          parents[0]!,
          commit,
        ],
        { fallbackErrorDetail: "Git could not undo the commit. Try again." },
      );
      return { message: message.join("\n").trim() };
    },
  );

  const createRef: GitVcsDriver.GitVcsDriver["Service"]["createRef"] = Effect.fn("createRef")(
    function* (input) {
      const options = { timeoutMs: 10_000, fallbackErrorDetail: "Git could not make the branch." };
      // Before the first commit a branch is only the name that commit will get.
      const hasCommit = yield* executeGit(
        "GitVcsDriver.createRef.head",
        input.cwd,
        ["rev-parse", "--verify", "--quiet", "HEAD"],
        { allowNonZeroExit: true },
      ).pipe(Effect.map((head) => head.exitCode === 0));
      if (input.expectedBranch !== undefined) {
        const head = yield* runGitStdout(
          "GitVcsDriver.createRef.branch",
          input.cwd,
          ["symbolic-ref", "--quiet", "HEAD"],
          true,
        );
        if (branchNameFromHeadRef(head) !== input.expectedBranch) {
          return yield* new GitCommandError({
            ...gitCommandContext({
              operation: "GitVcsDriver.createRef",
              cwd: input.cwd,
              args: ["branch"],
            }),
            detail: "The branch changed. Check the current branch before creating a new one.",
          });
        }
      }
      // Before the branch is made: one that cannot be switched to must not stay behind.
      if (input.switchRef) {
        yield* refuseToLoseUnfinishedWork("GitVcsDriver.createRef.unfinishedWork", input.cwd);
      }
      if (!hasCommit && input.switchRef) {
        yield* executeGit(
          "GitVcsDriver.createRef",
          input.cwd,
          ["checkout", "-b", input.refName],
          options,
        );
        return { refName: input.refName };
      }
      // Without a start point Git looks up the branch's name, which a tag can share.
      yield* executeGit(
        "GitVcsDriver.createRef",
        input.cwd,
        [
          "branch",
          "--",
          input.refName,
          input.expectedBranch ? `refs/heads/${input.expectedBranch}` : "HEAD",
        ],
        options,
      );
      if (input.switchRef) {
        yield* switchRef({ cwd: input.cwd, refName: input.refName });
      }

      return { refName: input.refName };
    },
  );

  const initRepo: GitVcsDriver.GitVcsDriver["Service"]["initRepo"] = (input) =>
    executeGit("GitVcsDriver.initRepo", input.cwd, ["init"], {
      timeoutMs: 10_000,
      fallbackErrorDetail: "Git could not start a repository here.",
    }).pipe(Effect.asVoid);

  const listLocalBranchNames: GitVcsDriver.GitVcsDriver["Service"]["listLocalBranchNames"] = (
    cwd,
  ) =>
    runGitStdout("GitVcsDriver.listLocalBranchNames", cwd, [
      "branch",
      "--list",
      "--no-column",
      "--format=%(refname:strip=2)",
    ]).pipe(
      Effect.map((stdout) => {
        const branchNames: Array<string> = [];
        for (const line of stdout.split("\n")) {
          const branchName = line.trim();
          if (branchName.length > 0) {
            branchNames.push(branchName);
          }
        }
        return branchNames;
      }),
    );

  const listWorktreePaths: GitVcsDriver.GitVcsDriver["Service"]["listWorktreePaths"] = (cwd) =>
    registeredWorktreePaths("GitVcsDriver.listWorktreePaths", cwd).pipe(
      Effect.flatMap((paths) =>
        managedWorktreesDir.pipe(
          Effect.flatMap((worktreesRoot) =>
            Effect.filter(paths, (candidate) =>
              isPrivateWorktree(candidate, path, fileSystem, worktreesRoot).pipe(
                Effect.map((hidden) => !hidden),
              ),
            ),
          ),
        ),
      ),
    );

  // A lost connection interrupts the request, which must not stop Git while it writes files.
  const finishWithoutCaller = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
    Effect.flatMap(Effect.forkDetach(effect, { startImmediately: true }), Fiber.join);

  const withListRefsInvalidation = <A, E>(
    cwd: string,
    effect: Effect.Effect<A, E>,
  ): Effect.Effect<A, E> =>
    effect.pipe(
      Effect.ensuring(
        Effect.all([
          invalidateListRefsSnapshot(cwd).pipe(Effect.ignore),
          invalidateStatusStaticCaches(cwd).pipe(Effect.ignore),
        ]),
      ),
    );
  const invalidateWorktreeCreationCaches = Effect.fn(
    "GitVcsDriverCore.invalidateWorktreeCreationCaches",
  )(function* (cwd: string) {
    let gitCommonDir = yield* readGitCommonDir(cwd).pipe(
      Effect.catchTags({ GitCommandError: () => Effect.succeed(null) }),
    );
    if (gitCommonDir === null) {
      gitCommonDir = yield* Cache.getOption(
        repositoryPathsCache,
        normalizeRepositoryPathsCacheKey(cwd),
      ).pipe(
        Effect.map((cached) => Option.getOrNull(cached)?.gitCommonDir ?? null),
        Effect.orElseSucceed(() => null),
      );
    }
    yield* Effect.all([
      invalidateListRefsSnapshot(cwd, gitCommonDir).pipe(Effect.ignore),
      invalidateStatusStaticCaches(cwd, gitCommonDir).pipe(Effect.ignore),
    ]);
  });
  const initRepoWithListRefsInvalidation: GitVcsDriver.GitVcsDriver["Service"]["initRepo"] = (
    input,
  ) =>
    initRepo(input).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          const cacheKey = normalizeRepositoryPathsCacheKey(input.cwd);
          yield* Cache.invalidate(repositoryPathsRefreshCache, cacheKey);
          yield* Cache.invalidate(repositoryPathsCache, cacheKey);
          yield* invalidateListRefsSnapshot(input.cwd).pipe(Effect.ignore);
        }),
      ),
    );

  return GitVcsDriver.GitVcsDriver.of({
    captureParentEdits: parentEdits.capture,
    discardParentEdits: (directory) =>
      ParentEditsSnapshot.removeSnapshotDirectory(fileSystem, directory),
    applyParentEdits: parentEdits.apply,
    execute,
    status,
    statusDetails,
    branchStatus,
    statusDetailsLocal,
    statusDetailsRemote,
    prepareCommitContext,
    commit: (cwd, subject, body, options) =>
      withListRefsInvalidation(cwd, commit(cwd, subject, body, options)),
    pushCurrentBranch: (cwd, fallbackBranch, options) =>
      withListRefsInvalidation(cwd, pushCurrentBranch(cwd, fallbackBranch, options)),
    pullCurrentBranch: (cwd, expectedBranch, options) =>
      finishWithoutCaller(
        withListRefsInvalidation(cwd, pullCurrentBranch(cwd, expectedBranch, options)),
      ),
    readRangeContext,
    getReviewDiffPreview,
    getReviewDiffFileContents,
    readConfigValue,
    resolveBranchName,
    listRefs,
    createWorktree: (input, options) =>
      createWorktree(input, options).pipe(
        Effect.ensuring(invalidateWorktreeCreationCaches(input.cwd)),
      ),
    invalidateWorktreeCreationCaches,
    fetchPullRequestBranch: (input) =>
      withListRefsInvalidation(input.cwd, fetchPullRequestBranch(input)),
    fetchPullRequestHeadCommit,
    resolveCommit,
    refreshCheckedOutBranch: (input) =>
      finishWithoutCaller(withListRefsInvalidation(input.cwd, refreshCheckedOutBranch(input))),
    ensureRemote: (input) => withListRefsInvalidation(input.cwd, ensureRemote(input)),
    resolvePrimaryRemoteName,
    resolveDefaultBranchName,
    fetchRemote: (input) => withListRefsInvalidation(input.cwd, fetchRemote(input)),
    remoteExists,
    remoteBranchExists,
    resolveRemoteTrackingCommit,
    fetchRemoteBranch: (input) => withListRefsInvalidation(input.cwd, fetchRemoteBranch(input)),
    fetchRemoteTrackingBranch: (input) =>
      withListRefsInvalidation(input.cwd, fetchRemoteTrackingBranch(input)),
    setBranchUpstream: (input) => withListRefsInvalidation(input.cwd, setBranchUpstream(input)),
    // Half a removal leaves a folder that Git then refuses to remove, for its missing files.
    removeWorktree: (input) =>
      finishWithoutCaller(withListRefsInvalidation(input.cwd, removeWorktree(input))),
    countLooseCommits,
    pruneWorktrees: (input) => withListRefsInvalidation(input.cwd, pruneWorktrees(input)),
    deleteLocalBranch: (input) => withListRefsInvalidation(input.cwd, deleteLocalBranch(input)),
    renameBranch: (input) => withListRefsInvalidation(input.cwd, renameBranch(input)),
    createRef: (input) =>
      finishWithoutCaller(withListRefsInvalidation(input.cwd, createRef(input))),
    switchRef: (input) =>
      finishWithoutCaller(withListRefsInvalidation(input.cwd, switchRef(input))),
    ensureMayLeaveCheckout,
    undoCommit: (input) =>
      finishWithoutCaller(withListRefsInvalidation(input.cwd, undoCommit(input))),
    initRepo: initRepoWithListRefsInvalidation,
    listLocalBranchNames,
    listWorktreePaths,
  });
});
