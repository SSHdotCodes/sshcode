import * as ICloudFolders from "../workspace/ICloudFolders.ts";
import { mayBeInGitWorkTree } from "../vcs/gitWorkTreeHint.ts";
import { SourceControlProviderKind, trimAsciiWhitespace } from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as ByteSize from "effect/ByteSize";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Result from "effect/Result";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import {
  GitActionProgressEvent,
  GitActionProgressPhase,
  GitCommandError,
  GitPreparePullRequestThreadInput,
  GitPreparePullRequestThreadResult,
  GitPullRequestRefInput,
  GitResolvePullRequestResult,
  GitRunStackedActionInput,
  GitRunStackedActionResult,
  GitStackedAction,
  VcsStatusInput,
  type VcsStatusLocalResult,
  type VcsStatusRemoteResult,
  VcsStatusResult,
  ModelSelection,
  type ProjectId,
  SourceControlProviderError,
  type SourceControlWritingStyleSettings,
  type ThreadId,
  type ThreadPullRequestKey,
  type VcsCreateWorktreeInput,
  type VcsCreateWorktreeResult,
} from "@t3tools/contracts";
import {
  hasProjectSettingsOverrides,
  resolveProjectSettings,
} from "@t3tools/shared/projectSettings";
import {
  detectSourceControlProviderFromGitRemoteUrl,
  mergeGitStatusParts,
  normalizeGitRemoteUrl,
  resolveAutoFeatureBranchName,
  sanitizeBranchFragment,
  sanitizeFeatureBranchName,
} from "@t3tools/shared/git";
import {
  canonicalRepositoryKey,
  getChangeRequestTerminologyForKind,
  isSshRemoteUrl,
  type ChangeRequestTerminology,
} from "@t3tools/shared/sourceControl";
import { parseChangeRequestUrl } from "@t3tools/shared/changeRequestUrl";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestKeyOf,
} from "@t3tools/shared/threadPullRequests";

import { GitManagerError, GitPullRequestMaterializationError } from "@t3tools/contracts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import {
  conventionalCommitsTextGenerationPolicy,
  customTextGenerationPolicy,
  repositoryConventionsTextGenerationPolicy,
} from "../textGeneration/TextGenerationPresets.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { OTHER_REPOSITORY_SETTING } from "../project/ownSetupCommand.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { extractBranchNameFromRemoteRef, parseConfiguredRemoteUrls } from "./remoteRefs.ts";
import { detachStackFrame } from "./detachStackFrame.ts";
import { switchLosesUnfinishedWork } from "./unfinishedGitWork.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { GitManagerServiceError } from "@t3tools/contracts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { trimCommitBody } from "../vcs/GitVcsDriverCore.ts";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import type { ChangeRequest } from "@t3tools/contracts";

export interface GitActionProgressReporter {
  readonly publish: (event: GitActionProgressEvent) => Effect.Effect<void, never>;
}

export interface GitRunStackedActionOptions {
  readonly actionId?: string;
  readonly progressReporter?: GitActionProgressReporter;
}

export interface GitRemoteStatusOptions extends GitVcsDriver.GitRemoteStatusOptions {
  /** Retry a cached missing PR without clearing known PRs or failed lookup backoff. */
  readonly refreshMissingPullRequest?: boolean;
}

/** The local branch Git counted, which can differ from the PR's head on a fork. */
export interface GitRemoteStatus {
  readonly branch: string | null;
  readonly status: VcsStatusRemoteResult;
}

export function matchesLocalBranch(local: VcsStatusLocalResult, remote: GitRemoteStatus | null) {
  return remote === null ? !local.isRepo : local.isRepo && local.refName === remote.branch;
}

export type GitBranchPullRequest = NonNullable<VcsStatusResult["pr"]> & {
  readonly repositoryKey: string | null;
  readonly updatedAt: string | null;
  readonly closedAt?: string | null;
  readonly mergedAt?: string | null;
  /** The pull request's head commit, when the host read reports it. */
  readonly headSha?: string | null;
};

interface SourceControlTextGenerationSettings {
  readonly modelSelection: ModelSelection;
  readonly style: SourceControlWritingStyleSettings;
}

export class GitManager extends Context.Service<
  GitManager,
  {
    readonly createWorktree: (
      input: VcsCreateWorktreeInput,
      options?: GitVcsDriver.CreateWorktreeOptions,
    ) => Effect.Effect<VcsCreateWorktreeResult, GitCommandError>;
    readonly status: (
      input: VcsStatusInput,
    ) => Effect.Effect<VcsStatusResult, GitManagerServiceError>;
    readonly localStatus: (
      input: VcsStatusInput,
    ) => Effect.Effect<VcsStatusLocalResult, GitManagerServiceError>;
    readonly remoteStatus: (
      input: VcsStatusInput,
      options?: GitRemoteStatusOptions,
    ) => Effect.Effect<GitRemoteStatus | null, GitManagerServiceError>;
    /**
     * Resolve the PR for a saved branch without changing the current checkout.
     * `refresh` asks the host again. `freshGitState` rereads the branch's git
     * state without forcing a host refresh; use it before persisting a result.
     */
    readonly branchPullRequest: (
      input: { readonly cwd: string; readonly branch: string },
      options?: { readonly refresh?: boolean; readonly freshGitState?: boolean },
    ) => Effect.Effect<GitBranchPullRequest | null, GitManagerServiceError>;
    readonly invalidateLocalStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly invalidateRemoteStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly invalidateStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly resolvePullRequest: (
      input: GitPullRequestRefInput,
    ) => Effect.Effect<GitResolvePullRequestResult, GitManagerServiceError>;
    readonly preparePullRequestThread: (
      input: GitPreparePullRequestThreadInput,
    ) => Effect.Effect<GitPreparePullRequestThreadResult, GitManagerServiceError>;
    readonly runStackedAction: (
      input: GitRunStackedActionInput,
      options?: GitRunStackedActionOptions,
    ) => Effect.Effect<GitRunStackedActionResult, GitManagerServiceError>;
    /**
     * Pull requests a branch PR lookup saw in a new state (merged, closed, reopened), so thread
     * links can catch up before the next sync sweep. Best effort.
     */
    readonly subscribePullRequestStateChanges: Effect.Effect<
      Stream.Stream<ThreadPullRequestKey>,
      never,
      Scope.Scope
    >;
  }
>()("t3/git/GitManager") {}

const COMMIT_TIMEOUT_MS = 10 * 60_000;
const MAX_PROGRESS_TEXT_LENGTH = 500;
const SHORT_SHA_LENGTH = 7;
const TOAST_DESCRIPTION_MAX = 72;
const STATUS_RESULT_CACHE_TTL = Duration.seconds(1);
const STATUS_RESULT_CACHE_CAPACITY = 2_048;
// Matches the automatic settlement sweep cadence so every background sweep
// reads fresh branch state: an external merge settles within about a minute
// instead of waiting out a longer cache. Unpublished branches never reach the
// host (a local probe answers first), and failed lookups still back off
// exponentially via prLookupFailureTtl, so throttling pressure still drops
// under 429s instead of amplifying it.
const PR_LOOKUP_CACHE_TTL = Duration.seconds(60);
// Answers without an open PR ("no PR yet", merged, closed) only change when
// someone opens a PR, and the paths that do that in-app (turn end, push,
// create PR, user refresh) bypass this cache. Re-asking every minute for each
// idle branch was the bulk of background GitHub quota use, so these wait out
// a longer TTL and a PR opened outside the app shows up within minutes.
const PR_LOOKUP_NO_OPEN_PR_CACHE_TTL = Duration.minutes(5);
const PR_LOOKUP_FAILURE_BASE_TTL = Duration.seconds(20);
const PR_LOOKUP_FAILURE_MAX_TTL = Duration.minutes(15);
const PR_LOOKUP_CACHE_CAPACITY = 2_048;
// How long branchPullRequest reuses the git state around a cached PR answer.
// Matches PR_LOOKUP_NO_OPEN_PR_CACHE_TTL, the delay already accepted for a
// change made outside the app.
const PR_LOOKUP_GIT_STATE_TTL = Duration.minutes(5);
const SETTLED_PR_LOOKUP_RECHECK_INTERVAL = Duration.minutes(15);
const isSourceControlProviderError = Schema.is(SourceControlProviderError);

/**
 * How long a failed PR lookup is cached, given the number of consecutive
 * failures for that branch.
 *
 * A hosting provider rejects a throttled request immediately, so caching every
 * failure for a flat 20s made a rate-limited poller re-ask *faster* than a
 * healthy one does (which waits PR_LOOKUP_CACHE_TTL), turning a transient 429
 * into sustained pressure. Backing off per branch keeps the retry rate below
 * the healthy rate once a branch has failed more than a couple of times.
 */
export function prLookupFailureTtl(consecutiveFailures: number): Duration.Duration {
  const exponent = Math.max(0, consecutiveFailures - 1);
  const backoffMs = Duration.toMillis(PR_LOOKUP_FAILURE_BASE_TTL) * Math.pow(2, exponent);
  return Duration.min(Duration.millis(backoffMs), PR_LOOKUP_FAILURE_MAX_TTL);
}
type StripProgressContext<T> = T extends any ? Omit<T, "actionId" | "cwd" | "action"> : never;
type GitActionProgressPayload = StripProgressContext<GitActionProgressEvent>;
type GitActionProgressEmitter = (event: GitActionProgressPayload) => Effect.Effect<void, never>;

function isNotGitRepositoryError(error: GitCommandError): boolean {
  return error.reason === "not_a_repository";
}

interface OpenPrInfo {
  number: number;
  title: string;
  url: string;
  baseRefName: string;
  headRefName: string;
}

interface PullRequestInfo extends OpenPrInfo, PullRequestHeadRemoteInfo {
  state: "open" | "closed" | "merged";
  isDraft?: boolean;
  closedAt?: string | null;
  mergedAt?: string | null;
  updatedAt: Option.Option<DateTime.Utc>;
  headSha?: string | undefined;
}

const pullRequestUpdatedAtDescOrder: Order.Order<PullRequestInfo> = Order.mapInput(
  Order.flip(Option.makeOrder(DateTime.Order)),
  (pullRequest) => pullRequest.updatedAt,
);

interface ResolvedPullRequest {
  number: number;
  title: string;
  url: string;
  baseBranch: string;
  headBranch: string;
  state: "open" | "closed" | "merged";
}

interface PullRequestHeadRemoteInfo {
  isCrossRepository?: boolean | undefined;
  headRepositoryNameWithOwner?: string | null | undefined;
  headRepositoryOwnerLogin?: string | null | undefined;
}

interface BranchHeadContext {
  localBranch: string;
  headBranch: string;
  headSelectors: ReadonlyArray<string>;
  preferredHeadSelector: string;
  remoteName: string | null;
  headRemoteUrlKey: string | null;
  targetRemoteUrlKey: string | null;
  headRepositoryNameWithOwner: string | null;
  headRepositoryOwnerLogin: string | null;
  isCrossRepository: boolean;
  /** Its upstream is another branch of this repository, which says nothing about where it is pushed. */
  followsLocalBranch: boolean;
  remoteReadFailed: boolean;
}

/** What Git calls the remote of a branch whose upstream is a local one. */
const LOCAL_REMOTE = ".";

export function pullRequestRepositoryKey(value: string): string | null {
  try {
    const url = new URL(value);
    const match =
      /^(.*)(?:\/pulls?\/|\/-\/merge_requests\/|\/pull-requests\/|\/pullrequest\/)\d+(?:\/.*)?$/iu.exec(
        url.pathname,
      );
    if (match?.[1] === undefined) return null;
    url.pathname = match[1];
    url.search = "";
    url.hash = "";
    return normalizeGitRemoteUrl(url.toString());
  } catch {
    return null;
  }
}

function parseRepositoryNameFromPullRequestUrl(url: string): string | null {
  const trimmed = url.trim();
  const match = /^https?:\/\/[^/]+\/[^/]+\/([^/]+)\/pull\/\d+(?:\/.*)?$/i.exec(trimmed);
  const repositoryName = match?.[1]?.trim() ?? "";
  return repositoryName.length > 0 ? repositoryName : null;
}

function resolveHeadRepositoryNameWithOwner(
  pullRequest: ResolvedPullRequest & PullRequestHeadRemoteInfo,
): string | null {
  const explicitRepository = pullRequest.headRepositoryNameWithOwner?.trim() ?? "";
  if (explicitRepository.length > 0) {
    return explicitRepository;
  }

  if (!pullRequest.isCrossRepository) {
    return null;
  }

  const ownerLogin = pullRequest.headRepositoryOwnerLogin?.trim() ?? "";
  const repositoryName = parseRepositoryNameFromPullRequestUrl(pullRequest.url);
  if (ownerLogin.length === 0 || !repositoryName) {
    return null;
  }

  return `${ownerLogin}/${repositoryName}`;
}

function resolvePullRequestWorktreeLocalBranchName(
  pullRequest: ResolvedPullRequest & PullRequestHeadRemoteInfo,
): string {
  if (!pullRequest.isCrossRepository) {
    return pullRequest.headBranch;
  }

  const sanitizedHeadBranch = sanitizeBranchFragment(pullRequest.headBranch).trim();
  const suffix = sanitizedHeadBranch.length > 0 ? sanitizedHeadBranch : "head";
  return `t3code/pr-${pullRequest.number}/${suffix}`;
}

/** The repository's `owner/name` from a remote URL, as `provider` reads its remote paths. */
export function parseRepositoryNameWithOwnerFromRemoteUrl(
  url: string | null,
  provider?: Pick<
    SourceControlProvider.SourceControlProvider["Service"],
    "repositoryNameFromRemoteUrl"
  >,
): string | null {
  const trimmed = url?.trim() ?? "";
  if (trimmed.length === 0) return null;
  return (
    provider?.repositoryNameFromRemoteUrl?.(trimmed) ??
    SourceControlProvider.repositoryPathFromRemoteUrl(trimmed)
  );
}

function parseRepositoryOwnerLogin(nameWithOwner: string | null): string | null {
  const trimmed = nameWithOwner?.trim() ?? "";
  if (trimmed.length === 0) {
    return null;
  }
  // GitLab reports the top-level group as owner. The full path distinguishes subgroups.
  const [ownerLogin] = trimmed.split("/");
  const normalizedOwnerLogin = ownerLogin?.trim() ?? "";
  return normalizedOwnerLogin.length > 0 ? normalizedOwnerLogin : null;
}

function normalizeOptionalString(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeOptionalRepositoryNameWithOwner(value: string | null | undefined): string | null {
  const normalized = normalizeOptionalString(value);
  return normalized ? normalized.toLowerCase() : null;
}

function normalizeOptionalOwnerLogin(value: string | null | undefined): string | null {
  const normalized = normalizeOptionalString(value);
  return normalized ? normalized.toLowerCase() : null;
}

function resolvePullRequestHeadRepositoryNameWithOwner(
  pr: PullRequestHeadRemoteInfo & { url: string },
) {
  const explicitRepository = normalizeOptionalString(pr.headRepositoryNameWithOwner);
  if (explicitRepository) {
    return explicitRepository;
  }

  if (!pr.isCrossRepository) {
    return null;
  }

  const ownerLogin = normalizeOptionalString(pr.headRepositoryOwnerLogin);
  const repositoryName = parseRepositoryNameFromPullRequestUrl(pr.url);
  if (!ownerLogin || !repositoryName) {
    return null;
  }

  return `${ownerLogin}/${repositoryName}`;
}

interface PullRequestHeadIdentity {
  readonly repositoryNameWithOwner: string | null;
  readonly ownerLogin: string | null;
}

function resolveExpectedHeadIdentity(
  headContext: Pick<BranchHeadContext, "headRepositoryNameWithOwner" | "headRepositoryOwnerLogin">,
): PullRequestHeadIdentity {
  const repositoryNameWithOwner = normalizeOptionalRepositoryNameWithOwner(
    headContext.headRepositoryNameWithOwner,
  );
  return {
    repositoryNameWithOwner,
    ownerLogin:
      normalizeOptionalOwnerLogin(headContext.headRepositoryOwnerLogin) ??
      parseRepositoryOwnerLogin(repositoryNameWithOwner),
  };
}

function resolvePullRequestHeadIdentity(pr: PullRequestInfo): PullRequestHeadIdentity {
  const repositoryNameWithOwner = normalizeOptionalRepositoryNameWithOwner(
    resolvePullRequestHeadRepositoryNameWithOwner(pr),
  );
  return {
    repositoryNameWithOwner,
    ownerLogin:
      normalizeOptionalOwnerLogin(pr.headRepositoryOwnerLogin) ??
      parseRepositoryOwnerLogin(repositoryNameWithOwner),
  };
}

export function matchesBranchHeadContext(
  pr: PullRequestInfo,
  headContext: Pick<
    BranchHeadContext,
    "headBranch" | "headRepositoryNameWithOwner" | "headRepositoryOwnerLogin" | "isCrossRepository"
  >,
): boolean {
  if (pr.headRefName !== headContext.headBranch) {
    return false;
  }

  const expectedHead = resolveExpectedHeadIdentity(headContext);
  const pullRequestHead = resolvePullRequestHeadIdentity(pr);

  // Both names settle it. "Another repository" is counted from origin here and from the pull
  // request's own project there, which are not the same in the clone of a fork.
  if (expectedHead.repositoryNameWithOwner && pullRequestHead.repositoryNameWithOwner) {
    return expectedHead.repositoryNameWithOwner === pullRequestHead.repositoryNameWithOwner;
  }

  if (expectedHead.ownerLogin && pullRequestHead.ownerLogin) {
    if (expectedHead.ownerLogin !== pullRequestHead.ownerLogin) {
      return false;
    }
  }

  if (headContext.isCrossRepository) {
    if (pr.isCrossRepository === false) {
      return false;
    }
    if (
      (expectedHead.repositoryNameWithOwner || expectedHead.ownerLogin) &&
      !pullRequestHead.repositoryNameWithOwner &&
      !pullRequestHead.ownerLogin
    ) {
      return false;
    }
    return true;
  }

  if (pr.isCrossRepository === true) {
    if (
      (!expectedHead.repositoryNameWithOwner && !expectedHead.ownerLogin) ||
      (!pullRequestHead.repositoryNameWithOwner && !pullRequestHead.ownerLogin)
    ) {
      return false;
    }
  }

  return true;
}

function toPullRequestInfo(summary: ChangeRequest): PullRequestInfo {
  return {
    number: summary.number,
    title: summary.title,
    url: summary.url,
    baseRefName: summary.baseRefName,
    headRefName: summary.headRefName,
    ...(summary.headSha !== undefined ? { headSha: summary.headSha } : {}),
    state: summary.state ?? "open",
    ...(summary.isDraft === true ? { isDraft: true } : {}),
    closedAt: summary.closedAt ?? null,
    mergedAt: summary.mergedAt ?? null,
    updatedAt: summary.updatedAt,
    ...(summary.isCrossRepository !== undefined
      ? { isCrossRepository: summary.isCrossRepository }
      : {}),
    ...(summary.headRepositoryNameWithOwner !== undefined
      ? { headRepositoryNameWithOwner: summary.headRepositoryNameWithOwner }
      : {}),
    ...(summary.headRepositoryOwnerLogin !== undefined
      ? { headRepositoryOwnerLogin: summary.headRepositoryOwnerLogin }
      : {}),
  };
}

/** What `gh pr create --fill` does, from one `<id> <subject>` line each: the first commit names the change. */
function prContentFromCommits(commitSummary: string) {
  const subjects = commitSummary
    .split("\n")
    .flatMap((line) => /^[0-9a-f]{4,64} (.*\S)/.exec(line)?.[1] ?? [])
    .toReversed();
  const title = subjects[0];
  if (title === undefined) return null;
  return {
    title: title.slice(0, 256),
    body: subjects.length === 1 ? "" : subjects.map((subject) => `- ${subject}`).join("\n"),
  };
}

function limitContext(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}\n\n[truncated]`;
}

function shortenSha(sha: string | undefined): string | null {
  if (!sha) return null;
  return sha.slice(0, SHORT_SHA_LENGTH);
}

function sliceTextPrefix(value: string, length: number): string {
  return value.slice(0, length).replace(/[\uD800-\uDBFF]$/u, "");
}

function truncateText(
  value: string | undefined,
  maxLength = TOAST_DESCRIPTION_MAX,
): string | undefined {
  if (!value) return undefined;
  if (value.length <= maxLength) return value;
  if (maxLength <= 3) return "...".slice(0, maxLength);
  return `${sliceTextPrefix(value, maxLength - 3).trimEnd()}...`;
}

function withDescription(title: string, description: string | undefined) {
  return description ? { title, description } : { title };
}

function summarizeGitActionResult(
  result: Pick<GitRunStackedActionResult, "commit" | "push" | "pr">,
  terms: ChangeRequestTerminology,
): {
  title: string;
  description?: string;
} {
  if (result.pr.status === "created" || result.pr.status === "opened_existing") {
    const prNumber = result.pr.number ? ` #${result.pr.number}` : "";
    const title = `${result.pr.status === "created" ? "Created" : "Opened"} ${terms.shortLabel}${prNumber}`;
    return withDescription(title, truncateText(result.pr.title));
  }

  if (result.push.status === "pushed") {
    const shortSha = shortenSha(result.commit.commitSha);
    const branch = result.push.upstreamBranch ?? result.push.branch;
    const pushedCommitPart = shortSha ? ` ${shortSha}` : "";
    const branchPart = branch ? ` to ${branch}` : "";
    return withDescription(
      `Pushed${pushedCommitPart}${branchPart}`,
      truncateText(result.commit.subject),
    );
  }

  if (result.commit.status === "created") {
    const shortSha = shortenSha(result.commit.commitSha);
    const title = shortSha ? `Committed ${shortSha}` : "Committed changes";
    return withDescription(title, truncateText(result.commit.subject));
  }

  if (result.push.status === "skipped_up_to_date") {
    return {
      title:
        result.commit.status === "skipped_no_changes"
          ? "Nothing to commit or push"
          : "Nothing to push",
    };
  }
  return { title: "Nothing to commit" };
}

function sanitizeCommitMessage(generated: {
  subject: string;
  body: string;
  branch?: string | undefined;
}): {
  subject: string;
  body: string;
  branch?: string | undefined;
} {
  const rawSubject = generated.subject.trim().split(/\r?\n/g)[0]?.trim() ?? "";
  const subject = rawSubject.replace(/[.]+$/g, "").trim();
  const safeSubject = sliceTextPrefix(subject, 72).trimEnd() || "Update project files";
  return {
    subject: safeSubject,
    body: generated.body.trim(),
    ...(generated.branch !== undefined ? { branch: generated.branch } : {}),
  };
}

function sanitizeProgressText(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed.length <= MAX_PROGRESS_TEXT_LENGTH) {
    return trimmed;
  }
  return sliceTextPrefix(trimmed, MAX_PROGRESS_TEXT_LENGTH).trimEnd();
}

type CommitFiles = Pick<GitRunStackedActionInput, "filePaths" | "reviewedPaths">;

interface CommitAndBranchSuggestion {
  stagedBefore: string;
  tree: string;
  joins: string;
  subject: string;
  body: string;
  branch?: string | undefined;
  commitMessage: string;
}

function isCommitAction(
  action: GitStackedAction,
): action is "commit" | "commit_push" | "commit_push_pr" {
  return action === "commit" || action === "commit_push" || action === "commit_push_pr";
}

function formatCommitMessage(subject: string, body: string): string {
  const trimmedBody = trimCommitBody(body);
  if (trimmedBody.length === 0) {
    return subject;
  }
  return `${subject}\n\n${trimmedBody}`;
}

/** A slash in a commit subject is prose, not a branch folder: "Fix A/B test" is `feature/fix-a-b-test`. */
function featureBranchForSubject(subject: string): string {
  return sanitizeFeatureBranchName(subject.replaceAll("/", "-"));
}

function parseCustomCommitMessage(raw: string): { subject: string; body: string } | null {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (normalized.length === 0) {
    return null;
  }

  const [firstLine, ...rest] = normalized.split("\n");
  const subject = firstLine?.trim() ?? "";
  if (subject.length === 0) {
    return null;
  }

  return {
    subject,
    body: trimCommitBody(rest.join("\n")),
  };
}

/** The selectors and page size `provider` asks about when looking up a branch's change requests. */
function headBranchProbe(
  provider: SourceControlProvider.SourceControlProvider["Service"],
  headSelectors: ReadonlyArray<string>,
  state: "open" | "all",
) {
  // More than one, also for an open one: a fork's branch of the same name may come first.
  return provider.headBranchProbe?.({ headSelectors, state }) ?? { headSelectors, limit: 20 };
}

function appendUnique(values: string[], next: string | null | undefined): void {
  const trimmed = trimAsciiWhitespace(next ?? "");
  if (trimmed.length === 0 || values.includes(trimmed)) {
    return;
  }
  values.push(trimmed);
}

function toStatusPr(pr: PullRequestInfo): {
  number: number;
  title: string;
  url: string;
  baseRef: string;
  headRef: string;
  state: "open" | "closed" | "merged";
  isDraft?: boolean;
  updatedAt: string | null;
} {
  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    baseRef: pr.baseRefName,
    headRef: pr.headRefName,
    state: pr.state,
    ...(pr.isDraft === true ? { isDraft: true } : {}),
    updatedAt: Option.match(pr.updatedAt, {
      onNone: () => null,
      onSome: (updatedAt) => DateTime.formatIso(updatedAt),
    }),
  };
}

function normalizePullRequestReference(reference: string): string {
  const url = reference.trim();
  if (/^https?:\/\//i.test(url)) return url;
  const trimmed = trimAsciiWhitespace(reference);
  const hashNumber = /^#(\d+)$/.exec(trimmed);
  return hashNumber?.[1] ?? trimmed;
}

function toResolvedPullRequest(pr: {
  number: number;
  title: string;
  url: string;
  baseRefName: string;
  headRefName: string;
  state?: "open" | "closed" | "merged";
}): ResolvedPullRequest {
  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    baseBranch: pr.baseRefName,
    headBranch: pr.headRefName,
    state: pr.state ?? "open",
  };
}

function shouldPreferSshRemote(url: string | null): boolean {
  if (!url) return false;
  return isSshRemoteUrl(url);
}

function toPullRequestHeadRemoteInfo(pr: {
  isCrossRepository?: boolean | undefined;
  headRepositoryNameWithOwner?: string | null | undefined;
  headRepositoryOwnerLogin?: string | null | undefined;
}): PullRequestHeadRemoteInfo {
  return {
    ...(pr.isCrossRepository !== undefined ? { isCrossRepository: pr.isCrossRepository } : {}),
    ...(pr.headRepositoryNameWithOwner !== undefined
      ? { headRepositoryNameWithOwner: pr.headRepositoryNameWithOwner }
      : {}),
    ...(pr.headRepositoryOwnerLogin !== undefined
      ? { headRepositoryOwnerLogin: pr.headRepositoryOwnerLogin }
      : {}),
  };
}

export const make = Effect.fnUntraced(function* (prCacheSize = PR_LOOKUP_CACHE_CAPACITY) {
  const gitCore = yield* GitVcsDriver.GitVcsDriver;
  const iCloudFolders = yield* Effect.serviceOption(ICloudFolders.ICloudFolders);
  const sourceControlProviders = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const projectSetupScriptRunner = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
  const crypto = yield* Crypto.Crypto;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const sourceControlProvider = (cwd: string) => sourceControlProviders.resolve({ cwd });
  const serverSettingsService = yield* ServerSettings.ServerSettingsService;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  /** Environment settings with the acting project's overrides applied. */
  const projectSettingsFor = Effect.fnUntraced(function* (input: {
    readonly cwd: string;
    readonly threadId?: ThreadId | undefined;
  }) {
    const settings = yield* serverSettingsService.getSettings;
    if (!hasProjectSettingsOverrides(settings))
      return { settings, projectId: null as ProjectId | null };
    const projectId: ProjectId | null = yield* input.threadId !== undefined
      ? threads.getThreadShell(input.threadId).pipe(
          Effect.map((thread) => thread?.projectId ?? null),
          Effect.orElseSucceed(() => null),
        )
      : projects.findActiveByWorkspaceRoot(input.cwd).pipe(
          Effect.map((project) => Option.getOrNull(project)?.projectId ?? null),
          Effect.orElseSucceed(() => null),
        );
    return { settings: resolveProjectSettings(settings, projectId).settings, projectId };
  });
  // Best effort: a settings read failure falls back to the default location.
  const readWorktreesDirectory = serverSettingsService.getSettings.pipe(
    Effect.map((settings) => settings.worktreesDirectory),
    Effect.orElseSucceed(() => ""),
  );
  const createWorktree: GitManager["Service"]["createWorktree"] = Effect.fn(
    "GitManager.createWorktree",
  )(function* (input, options) {
    const submodules =
      options?.submodules !== undefined
        ? options.submodules
        : yield* projectSettingsFor(input).pipe(
            Effect.map(({ settings }) => settings.worktreeSubmodules),
            Effect.orElseSucceed(() => null),
          );
    const worktreesDirectory = yield* readWorktreesDirectory;
    return yield* gitCore.createWorktree(input, { worktreesDirectory, ...options, submodules });
  });

  const readRepositoryInstructions = (cwd: string, fileName: string) =>
    Effect.gen(function* () {
      const root = yield* fileSystem.realPath(cwd);
      const instructionPath = yield* fileSystem.realPath(path.join(root, fileName));
      // A drive root such as `D:\` already ends with a separator, so compare
      // with path.relative instead of a `${root}${sep}` prefix.
      const relative = path.relative(root, instructionPath);
      if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
        return "";
      }
      const info = yield* fileSystem.stat(instructionPath);
      if (info.type !== "File" || info.size > ByteSize.bytes(20_000)) {
        return "";
      }
      return (yield* fileSystem.readFileString(instructionPath)).trim();
    }).pipe(Effect.orElseSucceed(() => ""));

  const readRecentCommitSubjects = (cwd: string) =>
    gitCore
      .execute({
        operation: "GitManager.readRecentCommitSubjects",
        cwd,
        args: ["log", "--no-show-signature", "-n", "20", "--no-merges", "--pretty=format:%s"],
      })
      .pipe(
        Effect.map((result) =>
          result.stdout
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line.length > 0),
        ),
        Effect.orElseSucceed(() => []),
      );

  const resolveStylePolicy = (cwd: string, settings: SourceControlTextGenerationSettings) =>
    Effect.gen(function* () {
      switch (settings.style.mode) {
        case "conventional_commits":
          return conventionalCommitsTextGenerationPolicy;
        case "custom":
          return customTextGenerationPolicy(
            settings.style.customInstructions
              ? {
                  commitInstructions: settings.style.customInstructions,
                  changeRequestInstructions: settings.style.customInstructions,
                }
              : {},
          );
        case "repo_conventions": {
          const subjects = yield* readRecentCommitSubjects(cwd);
          const agentInstructions = yield* readRepositoryInstructions(cwd, "AGENTS.md");
          const isClaudeWriter =
            settings.modelSelection.instanceId === "claudeAgent" ||
            (yield* providerRegistry.getProviders).some(
              (provider) =>
                provider.instanceId === settings.modelSelection.instanceId &&
                provider.driver === "claudeAgent",
            );
          const claudeInstructions = isClaudeWriter
            ? yield* readRepositoryInstructions(cwd, "CLAUDE.md")
            : "";
          const examples = [
            ...(subjects.length > 0
              ? [["Recent commit subjects from this repository:", ...subjects].join("\n")]
              : []),
            ...(agentInstructions ? [`Local AGENTS.md:\n${agentInstructions}`] : []),
            ...(claudeInstructions ? [`Local CLAUDE.md:\n${claudeInstructions}`] : []),
          ].join("\n\n");
          if (!examples) {
            return repositoryConventionsTextGenerationPolicy;
          }
          return {
            ...repositoryConventionsTextGenerationPolicy,
            commitInstructions: `${repositoryConventionsTextGenerationPolicy.commitInstructions}\n\n${examples}`,
            changeRequestInstructions: `${repositoryConventionsTextGenerationPolicy.changeRequestInstructions}\n\n${examples}`,
          };
        }
      }
    });
  const randomUUIDv4 = (cwd: string) =>
    crypto.randomUUIDv4().pipe(
      Effect.mapError(
        (cause) =>
          new GitManagerError({
            operation: "randomUUIDv4",
            cwd,
            detail: "Git could not be started. Try again.",
            cause,
          }),
      ),
    );

  const createProgressEmitter = (
    input: { cwd: string; action: GitStackedAction },
    options?: GitRunStackedActionOptions,
  ) =>
    (options?.actionId === undefined
      ? randomUUIDv4(input.cwd)
      : Effect.succeed(options.actionId)
    ).pipe(
      Effect.map((actionId) => {
        const reporter = options?.progressReporter;
        const emit = (event: GitActionProgressPayload) =>
          reporter
            ? reporter.publish({
                actionId,
                cwd: input.cwd,
                action: input.action,
                ...event,
              } as GitActionProgressEvent)
            : Effect.void;

        return {
          actionId,
          emit,
        };
      }),
    );

  /**
   * The remote of the repository a pull request belongs to. In a clone of a fork that is often
   * not origin, whose own pull request of the same number is another one.
   */
  const findPullRequestRemote = Effect.fn("findPullRequestRemote")(function* (
    cwd: string,
    pullRequestUrl: string,
  ) {
    const repositoryKey = pullRequestRepositoryKey(pullRequestUrl);
    if (repositoryKey === null) return undefined;
    const configured = yield* gitCore
      .execute({
        operation: "GitManager.findPullRequestRemote",
        cwd,
        args: ["config", "--null", "--get-regexp", "^remote\\..*\\.url$"],
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.map((result) => parseConfiguredRemoteUrls(result.stdout)),
        Effect.orElseSucceed(() => new Map<string, string>()),
      );
    for (const [name, url] of configured) {
      if (
        canonicalRepositoryKey(normalizeGitRemoteUrl(url)) === canonicalRepositoryKey(repositoryKey)
      ) {
        return name;
      }
    }
    return undefined;
  });

  /**
   * A pull request from a repository the owner has no remote for, with the remotes there are.
   * Null for every other one: the owner's fork, which they push from, is a remote of their own.
   */
  const strangersPullRequest = Effect.fn("strangersPullRequest")(function* (
    cwd: string,
    pullRequest: ResolvedPullRequest & PullRequestHeadRemoteInfo,
  ) {
    if (pullRequest.isCrossRepository !== true) return null;
    const head = resolveHeadRepositoryNameWithOwner(pullRequest)?.toLowerCase() ?? null;
    const own = new Set<string>();
    for (const name of yield* remoteNames(cwd)) {
      if (
        (yield* readConfigValueNullable(cwd, `remote.${name}.${OTHER_REPOSITORY_SETTING}`)) !== null
      )
        continue;
      own.add(name);
      const { repositoryNameWithOwner } = yield* resolveRemoteRepositoryContext(cwd, name);
      if (head !== null && repositoryNameWithOwner?.toLowerCase() === head) return null;
    }
    return { head, own };
  });
  const remoteNames = (cwd: string) =>
    gitCore
      .execute({
        operation: "GitManager.strangersPullRequest.remotes",
        cwd,
        args: ["remote"],
        timeoutMs: 5_000,
      })
      .pipe(Effect.map((result) => result.stdout.split("\n").filter((name) => name !== "")));

  /**
   * Marks the branch a stranger's pull request was checked out on, and the remote added for the
   * fork. A setup command waits there to be entered, whatever its words (ownSetupCommand.ts).
   * Best effort: an unmarked checkout is treated as before.
   */
  const markStrangersPullRequest = (
    cwd: string,
    stranger: Effect.Success<ReturnType<typeof strangersPullRequest>>,
    branch: string | null,
  ) =>
    stranger === null || branch === null
      ? Effect.void
      : Effect.gen(function* () {
          const set = (key: string, value: string) =>
            gitCore.execute({
              operation: "GitManager.markStrangersPullRequest",
              cwd,
              args: ["config", key, value],
              timeoutMs: 5_000,
            });
          yield* set(`branch.${branch}.${OTHER_REPOSITORY_SETTING}`, stranger.head ?? "true");
          // The remote this checkout added for the fork: the one the branch follows, or by name.
          const followed = yield* readConfigValueNullable(cwd, `branch.${branch}.remote`);
          for (const name of yield* remoteNames(cwd)) {
            if (stranger.own.has(name)) continue;
            const { repositoryNameWithOwner } = yield* resolveRemoteRepositoryContext(cwd, name);
            if (
              name === followed ||
              (stranger.head !== null && repositoryNameWithOwner?.toLowerCase() === stranger.head)
            )
              yield* set(`remote.${name}.${OTHER_REPOSITORY_SETTING}`, "true");
          }
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("GitManager.markStrangersPullRequest failed", { cwd, branch, cause }),
          ),
        );

  const configurePullRequestHeadUpstreamBase = Effect.fn("configurePullRequestHeadUpstream")(
    function* (
      cwd: string,
      pullRequest: ResolvedPullRequest & PullRequestHeadRemoteInfo,
      localBranch = pullRequest.headBranch,
    ) {
      const repositoryNameWithOwner = resolveHeadRepositoryNameWithOwner(pullRequest) ?? "";
      if (repositoryNameWithOwner.length === 0 && pullRequest.isCrossRepository !== true) {
        const remoteName =
          (yield* findPullRequestRemote(cwd, pullRequest.url)) ??
          (yield* gitCore.resolvePrimaryRemoteName(cwd));
        yield* gitCore.fetchRemoteTrackingBranch({
          cwd,
          remoteName,
          remoteBranch: pullRequest.headBranch,
        });
        yield* gitCore.setBranchUpstream({
          cwd,
          branch: localBranch,
          remoteName,
          remoteBranch: pullRequest.headBranch,
        });
        return;
      }

      if (repositoryNameWithOwner.length === 0) {
        return;
      }

      const cloneUrls = yield* (yield* sourceControlProvider(cwd)).getRepositoryCloneUrls({
        cwd,
        repository: repositoryNameWithOwner,
      });
      const originRemoteUrl = yield* gitCore.readConfigValue(cwd, "remote.origin.url");
      const remoteUrl = shouldPreferSshRemote(originRemoteUrl) ? cloneUrls.sshUrl : cloneUrls.url;
      const preferredRemoteName =
        pullRequest.headRepositoryOwnerLogin?.trim() ||
        repositoryNameWithOwner.split("/")[0]?.trim() ||
        "fork";
      const remoteName = yield* gitCore.ensureRemote({
        cwd,
        preferredName: preferredRemoteName,
        url: remoteUrl,
      });

      yield* gitCore.fetchRemoteTrackingBranch({
        cwd,
        remoteName,
        remoteBranch: pullRequest.headBranch,
      });
      yield* gitCore.setBranchUpstream({
        cwd,
        branch: localBranch,
        remoteName,
        remoteBranch: pullRequest.headBranch,
      });
    },
  );

  const configurePullRequestHeadUpstream = (
    cwd: string,
    pullRequest: ResolvedPullRequest & PullRequestHeadRemoteInfo,
    localBranch = pullRequest.headBranch,
  ) =>
    configurePullRequestHeadUpstreamBase(cwd, pullRequest, localBranch).pipe(
      Effect.catch((error) =>
        Effect.logWarning("GitManager.configurePullRequestHeadUpstream failed", {
          cwd,
          localBranch,
          headBranch: pullRequest.headBranch,
          cause: error,
        }).pipe(Effect.asVoid),
      ),
    );

  const fetchRepositoryBranch = Effect.fn("fetchRepositoryBranch")(function* (
    cwd: string,
    pullRequest: ResolvedPullRequest & PullRequestHeadRemoteInfo,
    localBranch: string,
    repositoryNameWithOwner: string,
  ) {
    const cloneUrls = yield* (yield* sourceControlProvider(cwd)).getRepositoryCloneUrls({
      cwd,
      repository: repositoryNameWithOwner,
    });
    const originRemoteUrl = yield* gitCore.readConfigValue(cwd, "remote.origin.url");
    const remoteUrl = shouldPreferSshRemote(originRemoteUrl) ? cloneUrls.sshUrl : cloneUrls.url;
    const preferredRemoteName =
      pullRequest.headRepositoryOwnerLogin?.trim() ||
      repositoryNameWithOwner.split("/")[0]?.trim() ||
      "fork";
    const remoteName = yield* gitCore.ensureRemote({
      cwd,
      preferredName: preferredRemoteName,
      url: remoteUrl,
    });

    yield* gitCore.fetchRemoteBranch({
      cwd,
      remoteName,
      remoteBranch: pullRequest.headBranch,
      localBranch,
    });
    yield* gitCore.setBranchUpstream({
      cwd,
      branch: localBranch,
      remoteName,
      remoteBranch: pullRequest.headBranch,
    });
  });

  const materializePullRequestHeadBranch = Effect.fn("materializePullRequestHeadBranch")(function* (
    cwd: string,
    pullRequest: ResolvedPullRequest & PullRequestHeadRemoteInfo,
    localBranch = pullRequest.headBranch,
  ) {
    const headRepository = resolveHeadRepositoryNameWithOwner(pullRequest);
    const fetchPullRef = Effect.gen(function* () {
      return yield* gitCore.fetchPullRequestBranch({
        cwd,
        prNumber: pullRequest.number,
        branch: localBranch,
        remoteName: yield* findPullRequestRemote(cwd, pullRequest.url),
      });
    });
    // A closed pull request's branch may have moved on. Try the host's saved commit
    // first in that case. Neither path should repeat a fetch the other already tried.
    const byName =
      headRepository === null
        ? undefined
        : fetchRepositoryBranch(cwd, pullRequest, localBranch, headRepository);
    const preferBranch = byName !== undefined && pullRequest.state === "open";
    const first = yield* Effect.result(preferBranch ? byName : fetchPullRef);
    if (Result.isSuccess(first)) return;

    let fallback = preferBranch ? fetchPullRef : byName;
    // Azure, GitLab and Bitbucket may have no pull ref. Only use a bare branch name
    // for an open request from this very repository. Azure numbers span repositories.
    if (
      headRepository === null &&
      pullRequest.isCrossRepository !== true &&
      pullRequest.state === "open"
    ) {
      const remoteName = yield* findPullRequestRemote(cwd, pullRequest.url);
      if (remoteName !== undefined) {
        fallback = gitCore.fetchRemoteBranch({
          cwd,
          remoteName,
          remoteBranch: pullRequest.headBranch,
          localBranch,
        });
      }
    }
    const primaryCause = first.failure;
    let cause: unknown = primaryCause;
    if (fallback !== undefined) {
      const second = yield* Effect.result(fallback);
      if (Result.isSuccess(second)) return;
      cause = new AggregateError(
        [primaryCause, second.failure],
        `Repository-head and pull-request-ref fetches both failed for pull request #${pullRequest.number}.`,
        { cause: primaryCause },
      );
    }
    return yield* new GitPullRequestMaterializationError({
      cwd,
      pullRequestNumber: pullRequest.number,
      headRepository,
      headBranch: pullRequest.headBranch,
      localBranch,
      detail: primaryCause.detail,
      cause,
    });
  });
  const tempDir = process.env.TMPDIR ?? process.env.TEMP ?? process.env.TMP ?? "/tmp";
  const canonicalizeExistingPath = (value: string) =>
    fileSystem.realPath(value).pipe(Effect.orElseSucceed(() => value));
  const normalizeStatusCacheKey = canonicalizeExistingPath;
  const nonRepositoryStatusDetails: GitVcsDriver.GitStatusDetails = {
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
  };
  // Check the exact tip seen by status once across working tree edits. A shallow
  // checkout can gain history without moving the tip, so refresh when it does.
  class Tip extends Data.Class<{ cwd: string; commit: string }> {}
  const singleParent = yield* Cache.makeWith(
    ({ cwd, commit }: Tip) =>
      gitCore
        .execute({
          operation: "GitManager.singleParent",
          cwd,
          args: ["rev-list", "--parents", "-1", commit, "--"],
        })
        .pipe(Effect.map(({ stdout }) => stdout.trim().split(" ").length === 2)),
    {
      capacity: STATUS_RESULT_CACHE_CAPACITY,
      timeToLive: Exit.match({
        onSuccess: (single) => (single ? Duration.infinity : Duration.minutes(1)),
        onFailure: () => Duration.zero,
      }),
    },
  );
  const readLocalStatus = Effect.fn("readLocalStatus")(function* (cwd: string) {
    const details = yield* gitCore
      .statusDetailsLocal(cwd, { includeDivergence: false, includeBranchChanges: true })
      .pipe(
        Effect.catchIf(isNotGitRepositoryError, () => Effect.succeed(nonRepositoryStatusDetails)),
      );
    const [hostingProvider, headHasSingleParent] = yield* Effect.all(
      [
        details.isRepo
          ? resolveHostingProvider(cwd, details.branch, details.primaryRemoteName)
          : Effect.succeed(null),
        details.headCommit
          ? Cache.get(singleParent, new Tip({ cwd, commit: details.headCommit })).pipe(
              Effect.orElseSucceed(() => undefined),
            )
          : Effect.succeed(undefined),
      ],
      { concurrency: "unbounded" },
    );

    return {
      ...(Option.isSome(iCloudFolders) && (yield* iCloudFolders.value.contains(cwd))
        ? { workingFolderSyncsToICloud: true }
        : {}),
      isRepo: details.isRepo,
      ...(hostingProvider ? { sourceControlProvider: hostingProvider } : {}),
      hasPrimaryRemote: details.primaryRemoteName !== null,
      isDefaultRef: details.isDefaultBranch,
      refName: details.branch,
      ...(details.isRepo ? { headCommit: details.headCommit ?? null } : {}),
      ...(headHasSingleParent !== undefined ? { headHasSingleParent } : {}),
      hasWorkingTreeChanges: details.hasWorkingTreeChanges,
      ...(details.unfinishedWork ? { unfinishedWork: details.unfinishedWork } : {}),
      workingTree: details.workingTree,
      ...(details.branchChanges ? { branchChanges: details.branchChanges } : {}),
    } satisfies VcsStatusLocalResult;
  });
  const localStatusResultCache = yield* Cache.makeWith(readLocalStatus, {
    capacity: STATUS_RESULT_CACHE_CAPACITY,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? STATUS_RESULT_CACHE_TTL : Duration.zero),
  });
  const invalidateLocalStatusResultCache = (cwd: string) =>
    normalizeStatusCacheKey(cwd).pipe(
      Effect.flatMap((cacheKey) => Cache.invalidate(localStatusResultCache, cacheKey)),
    );
  // PR lookups hit the hosting provider's API (gh/glab/...), so they refresh
  // on their own, slower cadence: ahead/behind counts stay fresh on every
  // status poll while the PR association is re-fetched at most once per
  // PR_LOOKUP_CACHE_TTL per branch. Git actions and user-driven refreshes bump
  // the epoch (invalidateStatus) to bypass the cache immediately.
  const prLookupEpochByCwd = new Map<string, number>();
  const prLookupEpoch = (cwd: string) => prLookupEpochByCwd.get(cwd) ?? 0;
  // Cache keys are NUL-joined. Automatic settlement validates repository URLs
  // against the cached value before it uses a pull request decision.
  const prLookupCacheKey = (
    cwd: string,
    details: {
      branch: string;
      upstreamRef: string | null;
      defaultBranch: string | null;
      localBranchExists?: boolean;
      remoteName?: string | null;
    },
  ) =>
    [
      cwd,
      details.branch,
      details.upstreamRef ?? "",
      details.defaultBranch ?? "",
      details.localBranchExists === false ? "0" : "1",
      details.remoteName ?? "",
      String(prLookupEpoch(cwd)),
    ].join("\u0000");
  // Consecutive failures per cache key, so a branch that keeps failing waits
  // longer before the next attempt. Cleared as soon as a lookup succeeds.
  const prLookupFailureStreakByKey = new Map<string, number>();
  const nextPrLookupFailureTtl = (key: string) => {
    if (
      !prLookupFailureStreakByKey.has(key) &&
      prLookupFailureStreakByKey.size >= PR_LOOKUP_CACHE_CAPACITY
    ) {
      const oldestKey = prLookupFailureStreakByKey.keys().next().value;
      if (oldestKey !== undefined) {
        prLookupFailureStreakByKey.delete(oldestKey);
      }
    }
    const streak = (prLookupFailureStreakByKey.get(key) ?? 0) + 1;
    prLookupFailureStreakByKey.set(key, streak);
    return prLookupFailureTtl(streak);
  };
  // The last state a branch PR lookup read per pull request. The thread details panel shows
  // this lookup, so a merge it sees must reach the thread's link and settlement right away.
  const pullRequestStateChanges = yield* PubSub.sliding<ThreadPullRequestKey>(64);
  const lookupStates = new Map<string, PullRequestInfo["state"]>();
  const noteLookupState = (pr: PullRequestInfo) =>
    Effect.suspend(() => {
      const parsed = parseChangeRequestUrl(pr.url);
      if (parsed === null || parsed.number !== pr.number) return Effect.void;
      const key = normalizeThreadPullRequestKey(parsed);
      const id = threadPullRequestKeyOf(key);
      // An unseen pull request counts as open, so only a terminal first read announces.
      const previous = lookupStates.get(id) ?? "open";
      lookupStates.delete(id);
      if (lookupStates.size >= PR_LOOKUP_CACHE_CAPACITY) {
        const oldest = lookupStates.keys().next().value;
        if (oldest !== undefined) lookupStates.delete(oldest);
      }
      lookupStates.set(id, pr.state);
      return previous === pr.state ? Effect.void : PubSub.publish(pullRequestStateChanges, key);
    });
  const prLookupCache = yield* Cache.makeWith(
    (key: string) => {
      const [
        cwd = "",
        branch = "",
        upstreamRef = "",
        defaultBranch = "",
        branchExists = "1",
        remoteName = "",
      ] = key.split("\u0000");
      const details = {
        branch,
        upstreamRef: upstreamRef.length > 0 ? upstreamRef : null,
        defaultBranch: defaultBranch.length > 0 ? defaultBranch : null,
        localBranchExists: branchExists !== "0",
        ...(remoteName.length > 0 ? { remoteName } : {}),
      };
      return Effect.gen(function* () {
        const { headContext, lookup, onlyFromForks } = yield* resolveLookupHeadContext(
          cwd,
          details,
        );
        if (!lookup) {
          return { latest: null, headContext };
        }
        const latest = yield* findLatestPrForHeadContext(cwd, headContext, onlyFromForks);
        if (latest !== null) yield* noteLookupState(latest);
        return { latest, headContext };
      });
    },
    {
      capacity: prCacheSize,
      timeToLive: (exit, key) => {
        if (Exit.isSuccess(exit)) {
          prLookupFailureStreakByKey.delete(key);
          return exit.value.latest?.state === "open"
            ? PR_LOOKUP_CACHE_TTL
            : PR_LOOKUP_NO_OPEN_PR_CACHE_TTL;
        }
        return nextPrLookupFailureTtl(key);
      },
    },
  );
  const getPrLookup = (key: string) => detachStackFrame(Cache.get(prLookupCache, key));
  // A transient lookup failure (rate limit, network blip) must not clear an
  // already-known PR badge, so the last successful answer per branch sticks
  // around as the fallback. Keep the resolved head context with it so a
  // branch retargeted to another remote/fork cannot inherit the old badge.
  interface LastKnownPr {
    readonly pr: ReturnType<typeof toStatusPr> | null;
    readonly upstreamRef: string | null;
    readonly headBranch: string;
    readonly remoteName: string | null;
    readonly headRemoteUrlKey: string | null;
  }
  const lastKnownPrByBranchKey = new Map<string, LastKnownPr>();
  const rememberLastKnownPr = (branchKey: string, entry: LastKnownPr) => {
    if (
      !lastKnownPrByBranchKey.has(branchKey) &&
      lastKnownPrByBranchKey.size >= PR_LOOKUP_CACHE_CAPACITY
    ) {
      const oldestKey = lastKnownPrByBranchKey.keys().next().value;
      if (oldestKey !== undefined) {
        lastKnownPrByBranchKey.delete(oldestKey);
      }
    }
    lastKnownPrByBranchKey.set(branchKey, entry);
  };
  const resolveLastKnownPr = (
    branchKey: string,
    current: Pick<LastKnownPr, "upstreamRef" | "headBranch" | "remoteName" | "headRemoteUrlKey">,
  ): ReturnType<typeof toStatusPr> | null => {
    const lastKnown = lastKnownPrByBranchKey.get(branchKey);
    if (!lastKnown) return null;
    if (lastKnown.headBranch !== current.headBranch) {
      return null;
    }

    // The normalized URL catches both remote-alias changes and an existing
    // alias being repointed. Both sides must be resolved before treating a
    // mismatch as real: `readConfigValueNullable` swallows any git-config
    // read failure into `null`, so a transient failure to resolve the
    // *current* remote URL must read as "unknown", not as "no remote" — the
    // latter would otherwise drop an already-known PR badge on every hiccup.
    if (lastKnown.headRemoteUrlKey !== null && current.headRemoteUrlKey !== null) {
      return lastKnown.headRemoteUrlKey === current.headRemoteUrlKey ? lastKnown.pr : null;
    }

    // If the remote URL can't be compared, fall back to the remote identity
    // encoded by tracked branches — same "both sides known" requirement, for
    // the same reason. A null-to-non-null transition (upstream/remoteName)
    // is allowed because that is the expected first-push case.
    if (
      lastKnown.upstreamRef !== null &&
      current.upstreamRef !== null &&
      lastKnown.remoteName !== null &&
      current.remoteName !== null
    ) {
      return lastKnown.remoteName === current.remoteName ? lastKnown.pr : null;
    }
    return lastKnown.pr;
  };
  const lookupStatusPr = Effect.fn("lookupStatusPr")(function* (
    cwd: string,
    details: {
      branch: string;
      upstreamRef: string | null;
      defaultBranch: string | null;
      isDefaultBranch: boolean;
    },
    refreshMissingPullRequest = false,
  ) {
    // Keyed by (cwd, branch) only: the upstream ref changing (e.g. a first
    // `push -u`) must not orphan the fallback value for the same branch.
    const branchKey = `${cwd}\u0000${details.branch}`;
    const cacheKey = prLookupCacheKey(cwd, details);
    if (refreshMissingPullRequest) {
      const cached = yield* Cache.getOption(prLookupCache, cacheKey).pipe(
        Effect.orElseSucceed(() => Option.none()),
      );
      if (Option.isSome(cached) && cached.value.latest === null) {
        yield* Cache.invalidate(prLookupCache, cacheKey);
      }
    }
    return yield* getPrLookup(cacheKey).pipe(
      Effect.map(({ latest, headContext }) => {
        if (!latest) return { pr: null, headContext };
        // On the default branch, only surface open PRs.
        // Merged/closed matches are usually reverse-merge history, not the thread's PR context.
        if (details.isDefaultBranch && latest.state !== "open") {
          return { pr: null, headContext };
        }
        return { pr: toStatusPr(latest), headContext };
      }),
      Effect.tap(({ pr, headContext }) =>
        Effect.sync(() =>
          rememberLastKnownPr(branchKey, {
            pr,
            upstreamRef: details.upstreamRef,
            headBranch: headContext.headBranch,
            remoteName: headContext.remoteName,
            headRemoteUrlKey: headContext.headRemoteUrlKey,
          }),
        ),
      ),
      Effect.map(({ pr }) => pr),
      Effect.catch((error) => {
        // No prior PR means there is no badge to preserve or remote to verify.
        const fallback = lastKnownPrByBranchKey.get(branchKey)?.pr
          ? resolveLookupHeadContext(cwd, details).pipe(
              Effect.map(({ headContext }) =>
                resolveLastKnownPr(branchKey, {
                  upstreamRef: details.upstreamRef,
                  headBranch: headContext.headBranch,
                  remoteName: headContext.remoteName,
                  headRemoteUrlKey: headContext.headRemoteUrlKey,
                }),
              ),
            )
          : Effect.succeed(null);
        return Effect.logWarning("PR lookup failed.").pipe(
          Effect.annotateLogs({
            operation: "lookupStatusPr",
            branch: details.branch,
            errorTag:
              typeof error === "object" && error !== null && "_tag" in error
                ? String(error._tag)
                : typeof error,
            ...(isSourceControlProviderError(error)
              ? {
                  provider: error.provider,
                  providerOperation: error.operation,
                  ...(error.command === undefined ? {} : { providerCommand: error.command }),
                  errorDetail: error.detail,
                }
              : {}),
          }),
          Effect.andThen(fallback),
        );
      }),
    );
  });
  const readRemoteStatus = Effect.fn("readRemoteStatus")(function* (
    cwd: string,
    options?: GitRemoteStatusOptions,
  ) {
    const details = yield* gitCore
      .statusDetailsRemote(cwd, options)
      .pipe(Effect.catchIf(isNotGitRepositoryError, () => Effect.succeed(null)));
    if (details === null || !details.isRepo) {
      return null;
    }

    const pr =
      details.branch !== null
        ? yield* lookupStatusPr(
            cwd,
            {
              branch: details.branch,
              upstreamRef: details.upstreamRef,
              defaultBranch: details.defaultBranch,
              isDefaultBranch: details.isDefaultBranch,
            },
            options?.refreshMissingPullRequest,
          )
        : null;

    return {
      branch: details.branch,
      status: {
        hasUpstream: details.hasUpstream,
        aheadCount: details.aheadCount,
        behindCount: details.behindCount,
        aheadOfDefaultCount: details.aheadOfDefaultCount,
        pr,
      },
    } satisfies GitRemoteStatus;
  });
  const remoteStatusResultCache = yield* Cache.makeWith((cwd: string) => readRemoteStatus(cwd), {
    capacity: STATUS_RESULT_CACHE_CAPACITY,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? STATUS_RESULT_CACHE_TTL : Duration.zero),
  });
  const invalidateRemoteStatusResultCache = (cwd: string) =>
    normalizeStatusCacheKey(cwd).pipe(
      Effect.flatMap((cacheKey) => Cache.invalidate(remoteStatusResultCache, cacheKey)),
    );

  const readConfigValueNullable = (cwd: string, key: string) =>
    gitCore.readConfigValue(cwd, key).pipe(Effect.orElseSucceed(() => null));

  const resolveHostingProvider = Effect.fn("resolveHostingProvider")(function* (
    cwd: string,
    branch: string | null,
    primary: string | null,
  ) {
    const remote =
      branch === null ? null : yield* readConfigValueNullable(cwd, `branch.${branch}.remote`);
    let preferredRemoteName = remote ?? primary;
    if (!preferredRemoteName) return null;
    let remoteUrl = yield* readConfigValueNullable(cwd, `remote.${preferredRemoteName}.url`);
    if (!remoteUrl && primary && primary !== preferredRemoteName) {
      preferredRemoteName = primary;
      remoteUrl = yield* readConfigValueNullable(cwd, `remote.${primary}.url`);
    }

    const provider = remoteUrl ? detectSourceControlProviderFromGitRemoteUrl(remoteUrl) : null;
    if (!remoteUrl || provider?.kind !== "unknown") return provider;
    const handle = yield* sourceControlProviders
      .resolveHandle({
        cwd,
        context: { provider, remoteName: preferredRemoteName, remoteUrl },
      })
      .pipe(Effect.orElseSucceed(() => null));
    return handle?.context?.provider ?? provider;
  });

  const resolveRemoteRepositoryContext = Effect.fn("resolveRemoteRepositoryContext")(function* (
    cwd: string,
    remoteName: string | null,
  ) {
    if (!remoteName) {
      return {
        remoteUrlKey: null,
        repositoryNameWithOwner: null,
        ownerLogin: null,
      };
    }

    const remoteUrl = yield* readConfigValueNullable(cwd, `remote.${remoteName}.url`);
    let repositoryNameWithOwner = parseRepositoryNameWithOwnerFromRemoteUrl(remoteUrl);
    if (
      remoteUrl !== null &&
      /^https?:\/\//iu.test(remoteUrl) &&
      (repositoryNameWithOwner?.split("/").length ?? 0) > 2
    ) {
      const kind = detectSourceControlProviderFromGitRemoteUrl(remoteUrl)?.kind;
      const provider =
        kind === undefined
          ? undefined
          : yield* (
              kind === "unknown" ? sourceControlProvider(cwd) : sourceControlProviders.get(kind)
            ).pipe(Effect.orElseSucceed(() => undefined));
      repositoryNameWithOwner = parseRepositoryNameWithOwnerFromRemoteUrl(remoteUrl, provider);
    }
    return {
      remoteUrlKey: remoteUrl ? normalizeGitRemoteUrl(remoteUrl) : null,
      repositoryNameWithOwner,
      ownerLogin: parseRepositoryOwnerLogin(repositoryNameWithOwner),
    };
  });

  // Returns [head remote, origin]. Most branches track origin, so read it once.
  const resolveHeadAndOriginContexts = (cwd: string, remoteName: string | null) =>
    remoteName === "origin"
      ? resolveRemoteRepositoryContext(cwd, "origin").pipe(
          Effect.map((origin) => [origin, origin] as const),
        )
      : Effect.all(
          [
            resolveRemoteRepositoryContext(cwd, remoteName),
            resolveRemoteRepositoryContext(cwd, "origin"),
          ],
          { concurrency: "unbounded" },
        );

  const resolveBranchHeadContext = Effect.fn("resolveBranchHeadContext")(function* (
    cwd: string,
    details: { branch: string; upstreamRef: string | null; remoteName?: string },
  ) {
    const configuredRemoteName =
      details.remoteName ??
      (yield* gitCore
        .readConfigValue(cwd, `branch.${details.branch}.remote`)
        .pipe(Effect.orElseSucceed(() => undefined)));
    const followsLocalBranch = configuredRemoteName === LOCAL_REMOTE;
    const remoteName = followsLocalBranch ? null : (configuredRemoteName ?? null);
    const headBranchFromUpstream =
      details.upstreamRef && !followsLocalBranch
        ? extractBranchNameFromRemoteRef(details.upstreamRef, { remoteName })
        : "";
    const headBranch = headBranchFromUpstream.length > 0 ? headBranchFromUpstream : details.branch;
    const shouldProbeLocalBranchSelector =
      headBranchFromUpstream.length === 0 || headBranch === details.branch;

    const [remoteRepository, originRepository] = yield* resolveHeadAndOriginContexts(
      cwd,
      remoteName,
    );

    const isCrossRepository =
      remoteRepository.repositoryNameWithOwner !== null &&
      originRepository.repositoryNameWithOwner !== null
        ? remoteRepository.repositoryNameWithOwner.toLowerCase() !==
          originRepository.repositoryNameWithOwner.toLowerCase()
        : remoteName !== null &&
          remoteName !== "origin" &&
          remoteRepository.repositoryNameWithOwner !== null;

    const ownerHeadSelector =
      remoteRepository.ownerLogin && headBranch.length > 0
        ? `${remoteRepository.ownerLogin}:${headBranch}`
        : null;
    const remoteAliasHeadSelector =
      remoteName && headBranch.length > 0 ? `${remoteName}:${headBranch}` : null;
    const shouldProbeRemoteOwnedSelectors =
      isCrossRepository || (remoteName !== null && remoteName !== "origin");

    const headSelectors: string[] = [];
    if (isCrossRepository && shouldProbeRemoteOwnedSelectors) {
      appendUnique(headSelectors, ownerHeadSelector);
      appendUnique(
        headSelectors,
        remoteAliasHeadSelector !== ownerHeadSelector ? remoteAliasHeadSelector : null,
      );
    }
    if (shouldProbeLocalBranchSelector) {
      appendUnique(headSelectors, details.branch);
    }
    appendUnique(headSelectors, headBranch !== details.branch ? headBranch : null);
    if (!isCrossRepository && shouldProbeRemoteOwnedSelectors) {
      appendUnique(headSelectors, ownerHeadSelector);
      appendUnique(
        headSelectors,
        remoteAliasHeadSelector !== ownerHeadSelector ? remoteAliasHeadSelector : null,
      );
    }

    return {
      localBranch: details.branch,
      headBranch,
      headSelectors,
      preferredHeadSelector:
        ownerHeadSelector && isCrossRepository ? ownerHeadSelector : headBranch,
      remoteName,
      headRemoteUrlKey:
        remoteRepository.remoteUrlKey ??
        (remoteName === null ? originRepository.remoteUrlKey : null),
      targetRemoteUrlKey: originRepository.remoteUrlKey,
      headRepositoryNameWithOwner: remoteRepository.repositoryNameWithOwner,
      headRepositoryOwnerLogin: remoteRepository.ownerLogin,
      isCrossRepository,
      followsLocalBranch,
      remoteReadFailed: configuredRemoteName === undefined,
    } satisfies BranchHeadContext;
  });

  // The remote that holds a ref named after the local branch, or null when
  // none does. Remote names may contain slashes, so refs are matched literally
  // per remote instead of with a glob. When several remotes hold the name, the
  // preferred remote wins, then origin, then the first configured remote.
  const findRemoteTrackingRemote = Effect.fn("findRemoteTrackingRemote")(function* (
    cwd: string,
    branch: string,
    preferredRemoteName: string | null,
  ) {
    if (branch.length === 0) return null;
    return yield* Effect.gen(function* () {
      const remoteNames = (yield* gitCore.execute({
        operation: "GitManager.findRemoteTrackingRemote.remotes",
        cwd,
        args: ["remote"],
        timeoutMs: 5_000,
      })).stdout
        .split("\n")
        .map((name) => name.trim())
        .filter((name) => name.length > 0);
      if (remoteNames.length === 0) return null;
      const refs = new Set(
        (yield* gitCore.execute({
          operation: "GitManager.findRemoteTrackingRemote.refs",
          cwd,
          args: [
            "for-each-ref",
            "--format=%(refname)",
            ...remoteNames.map((name) => `refs/remotes/${name}/${branch}`),
          ],
          timeoutMs: 5_000,
        })).stdout
          .split("\n")
          .map((ref) => ref.trim())
          .filter((ref) => ref.length > 0),
      );
      const matching = remoteNames.filter((name) => refs.has(`refs/remotes/${name}/${branch}`));
      if (preferredRemoteName !== null && matching.includes(preferredRemoteName)) {
        return preferredRemoteName;
      }
      if (matching.includes("origin")) return "origin";
      return matching[0] ?? null;
    });
  });

  // A no-upstream branch may have local commits after its last push. Prefer a
  // unique exact ref, then a unique remote tip in its history; never break a
  // fork tie by remote order.
  const findPublishedBranchRemote = Effect.fn("findPublishedBranchRemote")(function* (
    cwd: string,
    branch: string,
  ) {
    const localRef = `refs/heads/${branch}`;
    const remoteNames = (yield* gitCore.execute({
      operation: "GitManager.findPublishedBranchRemote.remotes",
      cwd,
      args: ["remote"],
      timeoutMs: 5_000,
    })).stdout
      .split("\n")
      .map((name) => name.trim())
      .filter((name) => name.length > 0);
    if (remoteNames.length === 0) return null;

    const refs = yield* gitCore.execute({
      operation: "GitManager.findPublishedBranchRemote",
      cwd,
      args: [
        "for-each-ref",
        "--format=%(refname)%00%(objectname)",
        localRef,
        ...remoteNames.map((name) => `refs/remotes/${name}/${branch}`),
      ],
      timeoutMs: 5_000,
    });
    const oidByRef = new Map(
      refs.stdout
        .split("\n")
        .map((line) => line.trim().split("\u0000"))
        .filter((entry): entry is [string, string] => entry.length === 2),
    );
    const localOid = oidByRef.get(localRef);
    if (!localOid) return null;

    const remoteRefs = remoteNames.flatMap((name) => {
      const oid = oidByRef.get(`refs/remotes/${name}/${branch}`);
      return oid ? [{ name, oid }] : [];
    });
    // Only a successful read with no matching tracking ref can rule out a push.
    // An ambiguous fork or failed probe must still reach the host.
    if (remoteRefs.length === 0) return { kind: "untracked" } as const;
    const exactRemotes = remoteRefs.filter((remote) => remote.oid === localOid);
    if (exactRemotes.length > 1) return null;
    let remoteName = exactRemotes[0]?.name;
    if (remoteName === undefined) {
      const ancestorRemotes = yield* Effect.forEach(
        remoteRefs,
        (remote) =>
          gitCore
            .execute({
              operation: "GitManager.findPublishedBranchRemote.ancestor",
              cwd,
              args: ["merge-base", "--is-ancestor", remote.oid, localOid],
              allowNonZeroExit: true,
              timeoutMs: 5_000,
            })
            .pipe(
              Effect.flatMap((result) => {
                // `merge-base --is-ancestor` reports 0 for ancestor and 1
                // for not-ancestor; any other non-zero exit is a failed
                // probe, not a negative result. A failed probe rejects the
                // whole inference instead of letting a surviving probe win
                // by default and attach the wrong fork's PR.
                if (result.exitCode === 0) return Effect.succeed(remote.name);
                if (result.exitCode === 1) return Effect.succeed(null);
                return new GitCommandError({
                  operation: "GitManager.findPublishedBranchRemote.ancestor",
                  command: "git merge-base --is-ancestor",
                  cwd,
                  exitCode: result.exitCode,
                  detail: "Ancestry probe failed; rejecting ancestry inference.",
                });
              }),
            ),
        { concurrency: "unbounded" },
      );
      const matches = ancestorRemotes.filter((name) => name !== null);
      if (matches.length !== 1) return null;
      remoteName = matches[0];
    }
    if (remoteName === undefined) return null;
    const remoteUrl = yield* readConfigValueNullable(cwd, `remote.${remoteName}.url`);
    return remoteUrl === null ? null : ({ kind: "published", remoteName } as const);
  });

  /** Whether the branch and its upstream name the same commit, as after a push to it. */
  const isAtUpstream = (cwd: string, branch: string) =>
    gitCore
      .execute({
        operation: "GitManager.isAtUpstream",
        cwd,
        args: ["rev-parse", `refs/heads/${branch}`, `${branch}@{upstream}`],
        timeoutMs: 5_000,
      })
      .pipe(
        Effect.map(({ stdout }) => {
          const [local, upstream] = stdout.split("\n");
          return local === upstream;
        }),
        Effect.orElseSucceed(() => false),
      );

  // `git worktree add -b feature origin/main` makes the new local branch track
  // origin/main. That upstream is the branch's base, not its published PR
  // head. Looking up PRs for it can attach an old reverse merge from main and
  // auto-settle an unrelated feature thread.
  //
  // The branch may still have been pushed under its own name by a plain
  // `git push <remote> feature` that never moved the upstream. When a remote
  // holds a ref for the local name, look the PR up by that name on that
  // remote. Without such a ref there is nothing to ask the host about, so
  // `lookup` is false and no API call is spent. A branch cut from one that is
  // not known to be a base, such as origin/dev, is told by the pushed name
  // alone. Both the cached lookup and the
  // failure fallback resolve through here so the last-known PR compares
  // against the same head branch.
  const resolveLookupHeadContext = Effect.fn("resolveLookupHeadContext")(function* (
    cwd: string,
    details: {
      branch: string;
      upstreamRef: string | null;
      defaultBranch: string | null;
      remoteName?: string;
      localBranchExists?: boolean;
    },
  ) {
    const headContext = yield* resolveBranchHeadContext(cwd, details);
    if (details.upstreamRef === null || headContext.followsLocalBranch) {
      const published = yield* findPublishedBranchRemote(cwd, details.branch).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (
        published?.kind === "untracked" &&
        details.localBranchExists === true &&
        (yield* isUnpublishedBranch(cwd, headContext))
      ) {
        return { headContext, lookup: false };
      }
      if (published?.kind === "published" && published.remoteName !== headContext.remoteName) {
        return {
          headContext: yield* resolveBranchHeadContext(cwd, {
            branch: details.branch,
            upstreamRef: null,
            remoteName: published.remoteName,
          }),
          lookup: true,
        };
      }
    }
    const { headBranch, isCrossRepository } = headContext;
    if (headBranch === details.branch) return { headContext, lookup: true };
    const upstreamHeadIsBase =
      headBranch === details.defaultBranch ||
      (details.defaultBranch === null && (headBranch === "main" || headBranch === "master")) ||
      // A new worktree records the branch it was cut from, which need not be the default one.
      headBranch ===
        (yield* readConfigValueNullable(cwd, `branch.${details.branch}.gh-merge-base`));
    // "login" published as "maria/login", or a pull request's "login" opened as "t3code/pr-7/login".
    const isOtherNameOfHead =
      headBranch.endsWith(`/${details.branch}`) || details.branch.endsWith(`/${headBranch}`);
    if (!upstreamHeadIsBase && (isOtherNameOfHead || (yield* isAtUpstream(cwd, details.branch)))) {
      return { headContext, lookup: true };
    }
    // Any other upstream can be the base as well: "git push origin HEAD" does not move it.
    const remoteName = yield* (
      upstreamHeadIsBase && !isCrossRepository
        ? findRemoteTrackingRemote(cwd, details.branch, headContext.remoteName)
        : findPublishedBranchRemote(cwd, details.branch).pipe(
            Effect.map((found) => (found?.kind === "published" ? found.remoteName : null)),
          )
    ).pipe(Effect.orElseSucceed(() => null));
    if (remoteName === null) {
      return {
        headContext,
        lookup: !upstreamHeadIsBase || isCrossRepository,
        // A fork's pull request may come from its main. The project's own main is only the base.
        onlyFromForks: upstreamHeadIsBase,
      };
    }
    const ownNameContext = yield* resolveBranchHeadContext(cwd, {
      branch: details.branch,
      upstreamRef: null,
      remoteName,
    });
    return { headContext: ownNameContext, lookup: true };
  });

  // No tracking ref matches. Keep the lookup if a deleted branch left its upstream
  // config behind, if the checkout tracks no remotes at all, or if a probe failed.
  const isUnpublishedBranch = Effect.fn("isUnpublishedBranch")(function* (
    cwd: string,
    head: BranchHeadContext,
  ) {
    if (head.remoteReadFailed || !head.headBranch) return false;
    return yield* Effect.gen(function* () {
      if (
        head.remoteName !== null &&
        (yield* gitCore.readConfigValue(cwd, `branch.${head.localBranch}.merge`)) !== null
      )
        return false;
      const first = yield* gitCore.execute({
        operation: "GitManager.isUnpublishedBranch",
        cwd,
        args: ["for-each-ref", "--count=1", "--format=%(refname)", "refs/remotes"],
        timeoutMs: 5_000,
      });
      return first.stdout.trim().length > 0;
    }).pipe(Effect.orElseSucceed(() => false));
  });

  const findOpenPr = Effect.fn("findOpenPr")(function* (
    cwd: string,
    headContext: Pick<
      BranchHeadContext,
      | "headBranch"
      | "headSelectors"
      | "headRepositoryNameWithOwner"
      | "headRepositoryOwnerLogin"
      | "isCrossRepository"
    >,
  ) {
    const provider = yield* sourceControlProvider(cwd);
    const probe = headBranchProbe(provider, headContext.headSelectors, "open");
    for (const headSelector of probe.headSelectors) {
      const pullRequests = yield* provider.listChangeRequests({
        cwd,
        headSelector,
        state: "open",
        limit: probe.limit,
      });
      const normalizedPullRequests = pullRequests.map(toPullRequestInfo);

      const firstPullRequest = normalizedPullRequests.find((pullRequest) =>
        matchesBranchHeadContext(pullRequest, headContext),
      );
      if (firstPullRequest) {
        return {
          ...firstPullRequest,
          state: "open",
          updatedAt: Option.none(),
        } satisfies PullRequestInfo;
      }
    }

    return null;
  });

  const findLatestPrForHeadContext = Effect.fn("findLatestPrForHeadContext")(function* (
    cwd: string,
    headContext: BranchHeadContext,
    onlyFromForks = false,
  ) {
    const parsedByNumber = new Map<number, PullRequestInfo>();

    const provider = yield* sourceControlProvider(cwd);
    const probe = headBranchProbe(provider, headContext.headSelectors, "all");
    for (const headSelector of probe.headSelectors) {
      const pullRequests = yield* provider.listChangeRequests({
        cwd,
        headSelector,
        state: "all",
        limit: probe.limit,
      });

      for (const pr of pullRequests.map(toPullRequestInfo)) {
        if (
          !matchesBranchHeadContext(pr, headContext) ||
          (onlyFromForks && pr.isCrossRepository === false)
        ) {
          continue;
        }
        parsedByNumber.set(pr.number, pr);
      }
    }

    const parsed = Arr.sort(parsedByNumber.values(), pullRequestUpdatedAtDescOrder);

    const latestOpenPr = parsed.find((pr) => pr.state === "open");
    if (latestOpenPr) {
      return latestOpenPr;
    }
    return parsed[0] ?? null;
  });
  const buildCompletionToast = Effect.fn("buildCompletionToast")(function* (
    cwd: string,
    result: Pick<GitRunStackedActionResult, "action" | "branch" | "commit" | "push" | "pr">,
  ) {
    const terms = yield* sourceControlProvider(cwd).pipe(
      Effect.map((provider) => getChangeRequestTerminologyForKind(provider.kind)),
      Effect.orElseSucceed(() =>
        getChangeRequestTerminologyForKind(SourceControlProviderKind.make("unknown")),
      ),
    );
    const summary = summarizeGitActionResult(result, terms);
    let latestOpenPr: PullRequestInfo | null = null;
    let currentBranchIsDefault = false;
    let finalBranchContext: {
      branch: string;
      upstreamRef: string | null;
      hasUpstream: boolean;
    } | null = null;

    if (result.action !== "commit") {
      // Everything asked for is done by now, so a folder in use must not report it as failed.
      const finalStatus = yield* gitCore.branchStatus(cwd).pipe(Effect.orElseSucceed(() => null));
      if (finalStatus?.branch) {
        finalBranchContext = {
          branch: finalStatus.branch,
          upstreamRef: finalStatus.upstreamRef,
          hasUpstream: finalStatus.hasUpstream,
        };
        currentBranchIsDefault = finalStatus.isDefaultBranch;
      }
    }

    const explicitResultPr =
      (result.pr.status === "created" || result.pr.status === "opened_existing") && result.pr.url
        ? {
            url: result.pr.url,
            state: "open" as const,
          }
        : null;
    const shouldLookupExistingOpenPr =
      (result.action === "commit_push" || result.action === "push") &&
      result.push.status === "pushed" &&
      result.branch.status !== "created" &&
      !currentBranchIsDefault &&
      explicitResultPr === null &&
      finalBranchContext?.hasUpstream === true;

    if (shouldLookupExistingOpenPr && finalBranchContext) {
      latestOpenPr = yield* resolveBranchHeadContext(cwd, {
        branch: finalBranchContext.branch,
        upstreamRef: finalBranchContext.upstreamRef,
      }).pipe(
        Effect.flatMap((headContext) => findOpenPr(cwd, headContext)),
        Effect.orElseSucceed(() => null),
      );
    }

    const openPr = latestOpenPr ?? explicitResultPr;

    const cta =
      result.action === "commit" && result.commit.status === "created"
        ? {
            kind: "run_action" as const,
            label: "Push",
            action: { kind: "push" as const },
          }
        : (result.action === "push" ||
              result.action === "create_pr" ||
              result.action === "commit_push" ||
              result.action === "commit_push_pr") &&
            openPr?.url &&
            (!currentBranchIsDefault ||
              result.pr.status === "created" ||
              result.pr.status === "opened_existing")
          ? {
              kind: "open_pr" as const,
              label: `View ${terms.shortLabel}`,
              url: openPr.url,
            }
          : (result.action === "push" || result.action === "commit_push") &&
              result.push.status === "pushed" &&
              !currentBranchIsDefault
            ? {
                kind: "run_action" as const,
                label: `Create ${terms.shortLabel}`,
                action: { kind: "create_pr" as const },
              }
            : {
                kind: "none" as const,
              };

    return {
      ...summary,
      cta,
    };
  });

  const resolveBaseBranch = Effect.fn("resolveBaseBranch")(function* (
    cwd: string,
    branch: string,
    upstreamRef: string | null,
    headContext: Pick<BranchHeadContext, "isCrossRepository" | "remoteName">,
  ) {
    const configured = yield* gitCore.readConfigValue(cwd, `branch.${branch}.gh-merge-base`);
    if (configured) {
      // Older worktree handoffs recorded checkout revisions as PR target branches.
      const configuredBranch = yield* gitCore.resolveBranchName(cwd, configured);
      if (configuredBranch) return configuredBranch;
    }

    if (upstreamRef && !headContext.isCrossRepository) {
      const upstreamBranch = extractBranchNameFromRemoteRef(upstreamRef, {
        remoteName: headContext.remoteName,
      });
      if (upstreamBranch.length > 0 && upstreamBranch !== branch) {
        return upstreamBranch;
      }
    }

    const defaultFromProvider = yield* sourceControlProvider(cwd).pipe(
      Effect.flatMap((provider) => provider.getDefaultBranch({ cwd })),
      Effect.orElseSucceed(() => null),
    );
    if (defaultFromProvider) {
      return defaultFromProvider;
    }

    // The provider lookup can fail for reasons unrelated to the branch, so fall
    // back to what the remote itself records before assuming a name. A repository
    // whose default branch is master would otherwise get a base branch that does
    // not exist.
    const defaultFromRemote = yield* gitCore.resolvePrimaryRemoteName(cwd).pipe(
      Effect.flatMap((remoteName) => gitCore.resolveDefaultBranchName(cwd, remoteName)),
      Effect.orElseSucceed(() => null),
    );
    if (defaultFromRemote) {
      return defaultFromRemote;
    }

    return "main";
  });

  const resolveBaseRangeRef = Effect.fn("resolveBaseRangeRef")(function* (
    cwd: string,
    baseBranch: string,
  ) {
    const remoteName = yield* gitCore
      .resolvePrimaryRemoteName(cwd)
      .pipe(Effect.orElseSucceed(() => null));
    if (!remoteName) return baseBranch;

    const readRemoteBase = gitCore
      .resolveRemoteTrackingCommit({
        cwd,
        refName: baseBranch,
        fallbackRemoteName: remoteName,
      })
      .pipe(Effect.map((resolved) => resolved.commitSha));
    return yield* readRemoteBase.pipe(
      Effect.catch(() =>
        gitCore
          .resolveCommit({ cwd, revision: `refs/heads/${baseBranch}` })
          .pipe(Effect.map((local) => local.commitSha)),
      ),
      // A clone of a single branch has the base nowhere.
      Effect.catch(() =>
        gitCore
          .fetchRemoteTrackingBranch({ cwd, remoteName, remoteBranch: baseBranch })
          .pipe(Effect.andThen(readRemoteBase)),
      ),
      Effect.orElseSucceed(() => baseBranch),
    );
  });

  const resolveCommitAndBranchSuggestion = Effect.fn("resolveCommitAndBranchSuggestion")(
    function* (input: {
      cwd: string;
      branch: string | null;
      commitMessage?: string;
      /** When true, also produce a semantic feature branch name. */
      includeBranch?: boolean;
      files: CommitFiles;
      settings: SourceControlTextGenerationSettings;
    }) {
      const context = yield* gitCore.prepareCommitContext(
        input.cwd,
        input.files.filePaths,
        input.files.filePaths ?? input.files.reviewedPaths,
      );
      if (!context) {
        return null;
      }

      // A message written from the diff would claim everything the other branch did.
      const customCommit =
        parseCustomCommitMessage(input.commitMessage ?? "") ??
        parseCustomCommitMessage(context.mergeMessage ?? "");
      if (customCommit) {
        return {
          stagedBefore: context.stagedBefore,
          tree: context.tree,
          joins: context.joins,
          subject: customCommit.subject,
          body: customCommit.body,
          ...(input.includeBranch ? { branch: featureBranchForSubject(customCommit.subject) } : {}),
          commitMessage: formatCommitMessage(customCommit.subject, customCommit.body),
        };
      }

      const policy = yield* resolveStylePolicy(input.cwd, input.settings);

      const generated = yield* textGeneration
        .generateCommitMessage({
          cwd: input.cwd,
          branch: input.branch,
          stagedSummary: limitContext(context.stagedSummary, 8_000),
          stagedPatch: limitContext(context.stagedPatch, 50_000),
          ...(input.includeBranch ? { includeBranch: true } : {}),
          ...(policy ? { policy } : {}),
          modelSelection: input.settings.modelSelection,
        })
        .pipe(Effect.map((result) => sanitizeCommitMessage(result)));

      return {
        stagedBefore: context.stagedBefore,
        tree: context.tree,
        joins: context.joins,
        subject: generated.subject,
        body: generated.body,
        ...(generated.branch !== undefined ? { branch: generated.branch } : {}),
        commitMessage: formatCommitMessage(generated.subject, generated.body),
      };
    },
  );

  const runCommitStep = Effect.fn("runCommitStep")(function* (
    settings: SourceControlTextGenerationSettings,
    cwd: string,
    action: "commit" | "commit_push" | "commit_push_pr",
    branch: string | null,
    parent: string | null,
    commitMessage: string | undefined,
    preResolvedSuggestion: CommitAndBranchSuggestion | undefined,
    files: CommitFiles,
    progressReporter?: GitActionProgressReporter,
    actionId?: string,
  ) {
    const emit = (event: GitActionProgressPayload) =>
      progressReporter && actionId
        ? progressReporter.publish({
            actionId,
            cwd,
            action,
            ...event,
          } as GitActionProgressEvent)
        : Effect.void;

    let suggestion: CommitAndBranchSuggestion | null | undefined = preResolvedSuggestion;
    if (!suggestion) {
      const needsGeneration = !commitMessage?.trim();
      if (needsGeneration) {
        yield* emit({
          kind: "phase_started",
          phase: "commit",
          label: "Generating commit message...",
        });
      }
      suggestion = yield* resolveCommitAndBranchSuggestion({
        cwd,
        branch,
        ...(commitMessage ? { commitMessage } : {}),
        files,
        settings,
      });
    }
    if (!suggestion) {
      return { status: "skipped_no_changes" as const };
    }

    yield* emit({
      kind: "phase_started",
      phase: "commit",
      label: "Committing...",
    });

    let currentHookName: string | null = null;
    const commitProgress =
      progressReporter && actionId
        ? {
            onOutputLine: ({ stream, text }: { stream: "stdout" | "stderr"; text: string }) => {
              const sanitized = sanitizeProgressText(text);
              if (!sanitized) {
                return Effect.void;
              }
              return emit({
                kind: "hook_output",
                hookName: currentHookName,
                stream,
                text: sanitized,
              });
            },
            onHookStarted: (hookName: string) => {
              currentHookName = hookName;
              return emit({
                kind: "hook_started",
                hookName,
              });
            },
            onHookFinished: ({
              hookName,
              exitCode,
              durationMs,
            }: {
              hookName: string;
              exitCode: number | null;
              durationMs: number | null;
            }) => {
              if (currentHookName === hookName) {
                currentHookName = null;
              }
              return emit({
                kind: "hook_finished",
                hookName,
                exitCode,
                durationMs,
              });
            },
          }
        : null;
    const { commitSha } = yield* gitCore.commit(cwd, suggestion.subject, suggestion.body, {
      timeoutMs: COMMIT_TIMEOUT_MS,
      // Another chat or a terminal can switch the checkout while the message is written.
      expectedBranch: branch,
      expectedCommit: {
        parent,
        tree: suggestion.tree,
        joins: suggestion.joins,
        stagedBefore: suggestion.stagedBefore,
      },
      stage: files.filePaths ? { filePaths: files.filePaths } : {},
      ...(commitProgress ? { progress: commitProgress } : {}),
    });
    if (currentHookName !== null) {
      yield* emit({
        kind: "hook_finished",
        hookName: currentHookName,
        exitCode: 0,
        durationMs: null,
      });
      currentHookName = null;
    }
    return {
      status: "created" as const,
      commitSha,
      subject: suggestion.subject,
    };
  });

  // A restricted fetch refspec may leave a successful push without a tracking
  // ref. Verify that push on the named remote before using it as a PR head.
  const publishedPrHead = Effect.fn("GitManager.publishedPrHead")(function* (
    cwd: string,
    branch: string,
    push: GitRunStackedActionResult["push"],
  ) {
    if (push.status !== "pushed" || push.branch !== branch || !push.upstreamBranch) return null;
    const [remoteName, remoteRef] = yield* Effect.all(
      [
        readConfigValueNullable(cwd, `branch.${branch}.remote`),
        readConfigValueNullable(cwd, `branch.${branch}.merge`),
      ],
      { concurrency: "unbounded" },
    );
    if (
      !remoteName ||
      remoteName.startsWith("-") ||
      !remoteRef?.startsWith("refs/heads/") ||
      `${remoteName}/${remoteRef.slice("refs/heads/".length)}` !== push.upstreamBranch ||
      !(yield* gitCore.remoteExists({ cwd, remoteName }))
    )
      return null;
    const result = yield* gitCore.execute({
      operation: "GitManager.verifyPublishedPrHead",
      cwd,
      args: ["ls-remote", "--refs", "--exit-code", "--", remoteName, remoteRef],
      allowNonZeroExit: true,
      timeoutMs: 20_000,
    });
    if (result.stdoutTruncated || (result.exitCode !== 0 && result.exitCode !== 2)) {
      return yield* new GitManagerError({
        operation: "runPrStep",
        cwd,
        detail: "Could not verify the remote branch for the pull request.",
      });
    }
    // ls-remote also returns refs matching only the suffix.
    const published = result.stdout
      .split("\n")
      .map((line) => line.split("\t"))
      .find(([, ref]) => ref === remoteRef)?.[0];
    if (!published) return null;
    const { commitSha } = yield* gitCore.resolveCommit({ cwd, revision: `refs/heads/${branch}` });
    if (published !== commitSha) {
      return yield* new GitManagerError({
        operation: "runPrStep",
        cwd,
        detail: "The remote has a different commit. Push before opening the pull request.",
      });
    }
    return { remoteName, upstreamRef: push.upstreamBranch };
  });

  const runPrStep = Effect.fn("runPrStep")(function* (
    settings: SourceControlTextGenerationSettings,
    cwd: string,
    fallbackBranch: string | null,
    push: GitRunStackedActionResult["push"],
    emit: GitActionProgressEmitter,
  ) {
    const provider = yield* sourceControlProvider(cwd);
    const terms = getChangeRequestTerminologyForKind(provider.kind);
    const details = yield* gitCore.branchStatus(cwd);
    const branch = details.branch ?? fallbackBranch;
    if (!branch) {
      return yield* new GitManagerError({
        operation: "runPrStep",
        cwd,
        detail: "No branch is checked out here. Switch to a branch first.",
      });
    }
    const head = details.hasUpstream
      ? { upstreamRef: details.upstreamRef }
      : yield* publishedPrHead(cwd, branch, push);
    if (head === null) {
      return yield* new GitManagerError({
        operation: "runPrStep",
        cwd,
        detail: "This branch is not on the remote yet. Push it first.",
      });
    }

    const headContext = yield* resolveBranchHeadContext(cwd, { branch, ...head });

    const existing = yield* findOpenPr(cwd, headContext);
    if (existing) {
      return {
        status: "opened_existing" as const,
        url: existing.url,
        number: existing.number,
        baseBranch: existing.baseRefName,
        headBranch: existing.headRefName,
        title: existing.title,
      };
    }

    const baseBranch = yield* resolveBaseBranch(cwd, branch, details.upstreamRef, headContext);
    yield* emit({
      kind: "phase_started",
      phase: "pr",
      label: `Generating ${terms.shortLabel} content...`,
    });
    const baseRangeRef = yield* resolveBaseRangeRef(cwd, baseBranch);
    const rangeContext = yield* gitCore.readRangeContext(cwd, baseRangeRef);
    const policy = yield* resolveStylePolicy(cwd, settings);
    const changeRequestTemplate =
      settings.style.followChangeRequestTemplates && provider.readChangeRequestTemplate
        ? Option.getOrUndefined(
            yield* provider.readChangeRequestTemplate({ cwd, treeish: baseRangeRef }),
          )
        : undefined;

    const generated = yield* textGeneration
      .generatePrContent({
        cwd,
        baseBranch,
        headBranch: headContext.headBranch,
        commitSummary: limitContext(rangeContext.commitSummary, 20_000),
        diffSummary: limitContext(rangeContext.diffSummary, 20_000),
        diffPatch: limitContext(rangeContext.diffPatch, 60_000),
        ...(changeRequestTemplate ? { changeRequestTemplate } : {}),
        ...(policy ? { policy } : {}),
        modelSelection: settings.modelSelection,
      })
      .pipe(
        // The branch is pushed by now, and the text can be edited on the pull request's page.
        Effect.catchTags({
          TextGenerationError: (error) => {
            const content = prContentFromCommits(limitContext(rangeContext.commitSummary, 20_000));
            return content === null
              ? Effect.fail(error)
              : Effect.logWarning("pull request text taken from its commits", {
                  cwd,
                  cause: error,
                }).pipe(Effect.as(content));
          },
        }),
      );

    const bodyFile = path.join(
      tempDir,
      `t3code-pr-body-${process.pid}-${yield* randomUUIDv4(cwd)}.md`,
    );
    yield* fileSystem.writeFileString(bodyFile, generated.body).pipe(
      Effect.mapError(
        (cause) =>
          new GitManagerError({
            operation: "runPrStep",
            cwd,
            detail:
              "The text of the pull request could not be saved. Check that the disk is not full, then try again.",
            cause,
          }),
      ),
    );
    yield* emit({
      kind: "phase_started",
      phase: "pr",
      label: `Creating ${terms.singular}...`,
    });
    const answer = yield* provider
      .createChangeRequest({
        cwd,
        baseRefName: baseBranch,
        headSelector: headContext.preferredHeadSelector,
        // The whole repository the branch is in: a fork can have another name than its parent, and
        // in a fork's own clone the selector says nothing about it.
        source: {
          refName: headContext.headBranch,
          ...(headContext.headRepositoryOwnerLogin
            ? { owner: headContext.headRepositoryOwnerLogin }
            : {}),
          ...(headContext.headRepositoryNameWithOwner
            ? { repository: headContext.headRepositoryNameWithOwner }
            : {}),
        },
        title: generated.title,
        bodyFile,
      })
      .pipe(Effect.ensuring(fileSystem.remove(bodyFile).pipe(Effect.ignore)));

    // It exists from here on: a lookup that fails, or a host that does not list it yet, must not
    // turn it into a failed action, or leave the chat without its link.
    const created = yield* findOpenPr(cwd, headContext).pipe(Effect.orElseSucceed(() => null));
    if (!created) {
      return {
        status: "created" as const,
        ...(answer ? { url: answer.url, number: answer.number } : {}),
        baseBranch,
        headBranch: headContext.headBranch,
        title: generated.title,
      };
    }

    return {
      status: "created" as const,
      url: created.url,
      number: created.number,
      baseBranch: created.baseRefName,
      headBranch: created.headRefName,
      title: created.title,
    };
  });

  const localStatus: GitManager["Service"]["localStatus"] = Effect.fn("localStatus")(
    function* (input) {
      const cacheKey = yield* normalizeStatusCacheKey(input.cwd);
      return yield* Cache.get(localStatusResultCache, cacheKey);
    },
  );
  const remoteStatus: GitManager["Service"]["remoteStatus"] = Effect.fn("remoteStatus")(
    function* (input, options) {
      const cacheKey = yield* normalizeStatusCacheKey(input.cwd);
      if (options?.refreshUpstream === false || options?.refreshMissingPullRequest) {
        return yield* readRemoteStatus(cacheKey, options);
      }
      return yield* Cache.get(remoteStatusResultCache, cacheKey);
    },
  );
  const status: GitManager["Service"]["status"] = Effect.fn("status")(function* (input) {
    let [local, remote] = yield* Effect.all([localStatus(input), remoteStatus(input)], {
      concurrency: "unbounded",
    });
    if (!matchesLocalBranch(local, remote)) {
      yield* invalidateLocalStatusResultCache(input.cwd);
      local = yield* localStatus(input);
      if (local.isRepo && !matchesLocalBranch(local, remote)) {
        yield* invalidateRemoteStatusResultCache(input.cwd);
        remote = yield* remoteStatus(input, { refreshUpstream: false });
      }
    }
    return mergeGitStatusParts(
      local,
      matchesLocalBranch(local, remote) ? (remote?.status ?? null) : null,
    );
  });
  // Discovery and the settlement sweep call branchPullRequest for every thread
  // each minute, and most calls find the PR answer already cached. The git
  // state around that answer (remotes, the branch's upstream, the remote HEAD,
  // remote URLs) is remembered per checkout for PR_LOOKUP_GIT_STATE_TTL, so
  // those calls start no git process. T3's own git actions (invalidateStatus)
  // and `refresh` read it again, and a change made outside T3 shows within the
  // TTL. A merged or closed answer can settle a thread or remove its worktree,
  // so branchPullRequest confirms one against fresh reads, and discovery asks
  // for fresh reads (`freshGitState`) before it persists an answer.
  const prLookupGitStateByKey = new Map<
    string,
    {
      readonly readAtMs: number;
      readonly result: Result.Result<string | null, GitCommandError>;
      readonly missingCheckout: boolean;
    }
  >();
  const mayHaveCheckout = (cwd: string) =>
    mayBeInGitWorkTree(cwd, { recheckFailedRemote: true }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  const rememberPrLookupGitState = (
    cwd: string,
    key: string,
    fresh: boolean,
    read: Effect.Effect<string | null, GitCommandError>,
  ) =>
    Effect.gen(function* () {
      const entryKey = `${cwd}\u0000${key}`;
      const readAtMs = yield* Clock.currentTimeMillis;
      const remembered = prLookupGitStateByKey.get(entryKey);
      if (
        !fresh &&
        remembered !== undefined &&
        readAtMs - remembered.readAtMs < Duration.toMillis(PR_LOOKUP_GIT_STATE_TTL)
      ) {
        return yield* Effect.fromResult(remembered.result);
      }
      // invalidateStatus bumps the epoch. A read that started before a T3 git
      // action, or before a newer read finished, must not replace their state.
      const epoch = prLookupEpoch(cwd);
      const result = yield* Effect.result(read);
      // A removed gitdir fails every branch probe on this checkout. Preserve the
      // error (a PR may still exist) and recheck it on refresh or expiry.
      if (Result.isFailure(result) && result.failure.reason !== "not_a_repository") {
        return yield* Effect.fail(result.failure);
      }
      // An ambiguous marker, like HEAD in a broken bare repo, should
      // keep the normal TTL instead of forcing a retry for every branch.
      const missingCheckout =
        key === "remotes" && Result.isFailure(result) && !(yield* mayHaveCheckout(cwd));
      const latest = prLookupGitStateByKey.get(entryKey);
      if (prLookupEpoch(cwd) !== epoch || (latest !== undefined && latest.readAtMs > readAtMs)) {
        return yield* Effect.fromResult(result);
      }
      prLookupGitStateByKey.delete(entryKey);
      if (prLookupGitStateByKey.size >= PR_LOOKUP_CACHE_CAPACITY) {
        const oldestKey = prLookupGitStateByKey.keys().next().value;
        if (oldestKey !== undefined) prLookupGitStateByKey.delete(oldestKey);
      }
      prLookupGitStateByKey.set(entryKey, { readAtMs, result, missingCheckout });
      return yield* Effect.fromResult(result);
    });
  const listPrRemotes = (cwd: string, fresh: boolean) =>
    rememberPrLookupGitState(
      cwd,
      "remotes",
      fresh,
      gitCore
        .execute({ operation: "GitManager.branchPullRequest.remotes", cwd, args: ["remote"] })
        .pipe(Effect.map((result) => result.stdout)),
    );
  // A sweep starts many branches before the first listing can fill the checkout cache.
  // Share that read and its original timestamp only while it is running.
  const pendingRemoteListings = yield* Cache.make({
    capacity: PR_LOOKUP_CACHE_CAPACITY,
    timeToLive: Duration.zero,
    lookup: (cwd: string) => listPrRemotes(cwd, false),
  });
  const settledPrLookupByBranchKey = new Map<
    string,
    { readonly url: string; readonly fingerprint: string; readonly confirmedAtMs: number }
  >();
  const invalidatePrLookups = Effect.fnUntraced(function* (cwd: string) {
    const cacheCwd = yield* normalizeStatusCacheKey(cwd);
    const prefix = `${cacheCwd}\u0000`;
    // An old epoch can never be read again, but still takes a slot until eviction.
    // Snapshot its keys before yielding so a concurrent refresh keeps its new entries.
    const stale = Array.from(yield* Cache.keys(prLookupCache)).filter((key) =>
      key.startsWith(prefix),
    );
    prLookupEpochByCwd.set(cacheCwd, prLookupEpoch(cacheCwd) + 1);
    for (const key of prLookupGitStateByKey.keys()) {
      if (key.startsWith(prefix)) prLookupGitStateByKey.delete(key);
    }
    for (const key of prLookupFailureStreakByKey.keys()) {
      if (key.startsWith(prefix)) prLookupFailureStreakByKey.delete(key);
    }
    yield* Cache.invalidate(pendingRemoteListings, cacheCwd);
    for (const key of stale) yield* Cache.invalidate(prLookupCache, key);
  });
  const resolvePrLookupRepositoryIdentity = Effect.fn("resolvePrLookupRepositoryIdentity")(
    function* (
      cwd: string,
      branch: string,
      remoteNameOverride: string | undefined,
      fresh: boolean,
    ) {
      const readConfig = (key: string) =>
        rememberPrLookupGitState(
          cwd,
          `config\u0000${key}`,
          fresh,
          gitCore.readConfigValue(cwd, key),
        ).pipe(Effect.orElseSucceed(() => null));
      const readRemoteUrlKey = (remoteName: string | null) =>
        remoteName === null
          ? Effect.succeed(null)
          : readConfig(`remote.${remoteName}.url`).pipe(
              Effect.map((remoteUrl) => (remoteUrl ? normalizeGitRemoteUrl(remoteUrl) : null)),
            );
      const configuredRemoteName =
        remoteNameOverride ?? (yield* readConfig(`branch.${branch}.remote`));
      const remoteName = configuredRemoteName === LOCAL_REMOTE ? null : configuredRemoteName;
      const [headRemoteUrlKey, targetRemoteUrlKey] =
        remoteName === "origin"
          ? yield* readRemoteUrlKey("origin").pipe(Effect.map((key) => [key, key] as const))
          : yield* Effect.all([readRemoteUrlKey(remoteName), readRemoteUrlKey("origin")], {
              concurrency: "unbounded",
            });
      return {
        remoteName,
        headRemoteUrlKey: headRemoteUrlKey ?? (remoteName === null ? targetRemoteUrlKey : null),
        targetRemoteUrlKey,
      };
    },
  );
  // objectname lets a settled PR result notice new commits on its branch.
  const readPrLookupBranchRef = (cacheCwd: string, branch: string, fresh: boolean) =>
    rememberPrLookupGitState(
      cacheCwd,
      `branchRef\u0000${branch}`,
      fresh,
      gitCore
        .execute({
          operation: "GitManager.branchPullRequest.branchRef",
          cwd: cacheCwd,
          args: [
            "for-each-ref",
            "--format=%(refname)%00%(upstream:short)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(objectname)",
            `refs/heads/${branch}`,
          ],
        })
        .pipe(Effect.map((result) => result.stdout)),
    );
  const readSettledPrLookupFingerprint = (cacheCwd: string, branch: string) =>
    Effect.all(
      [
        readPrLookupBranchRef(cacheCwd, branch, true),
        gitCore
          .execute({
            operation: "GitManager.branchPullRequest.remoteUrls",
            cwd: cacheCwd,
            args: ["config", "--get-regexp", "^remote\\..*\\.url$"],
            allowNonZeroExit: true,
          })
          .pipe(Effect.map((result) => result.stdout)),
      ],
      { concurrency: "unbounded" },
    ).pipe(Effect.map((parts) => parts.join("\u0000")));
  const lookupBranchPullRequest = Effect.fn("lookupBranchPullRequest")(function* (
    cacheCwd: string,
    branch: string,
    options: { readonly refresh: boolean; readonly freshGitState: boolean },
  ) {
    const remember = (key: string, read: Effect.Effect<string | null, GitCommandError>) =>
      rememberPrLookupGitState(cacheCwd, key, options.freshGitState, read);
    const remotes = options.freshGitState
      ? yield* Cache.invalidate(pendingRemoteListings, cacheCwd).pipe(
          Effect.andThen(listPrRemotes(cacheCwd, true)),
        )
      : yield* Cache.get(pendingRemoteListings, cacheCwd);
    const remoteNames = (remotes ?? "")
      .split("\n")
      .map((remoteName) => remoteName.trim())
      .filter((remoteName) => remoteName.length > 0);
    const [firstRemoteName] = remoteNames;
    if (firstRemoteName === undefined) return null;
    const branchRef = yield* readPrLookupBranchRef(cacheCwd, branch, options.freshGitState);
    const expectedRefName = `refs/heads/${branch}`;
    const exactBranch = (branchRef ?? "")
      .split("\n")
      .find((line) => line.split("\u0000", 1)[0] === expectedRefName);
    const [refName = "", savedUpstream = "", savedRemoteName = "", savedRemoteRef = ""] =
      exactBranch?.split("\u0000") ?? [];
    const localBranchExists = refName.length > 0;
    let upstreamRef: string | null = null;
    let remoteName: string | null = null;
    if (savedUpstream.length > 0 && savedRemoteName !== LOCAL_REMOTE) {
      if (savedRemoteName.length === 0 || savedRemoteRef.length === 0) {
        return yield* new GitManagerError({
          operation: "branchPullRequest",
          cwd: cacheCwd,
          detail: `Saved upstream for ${branch} is incomplete.`,
        });
      }
      remoteName = savedRemoteName;
      const upstreamBranch = savedRemoteRef.replace(/^refs\/heads\//, "");
      upstreamRef = `${remoteName}/${upstreamBranch}`;
    } else if (!localBranchExists) {
      const trackingRemotes = yield* remember(
        `trackingRemotes\u0000${branch}`,
        gitCore
          .execute({
            operation: "GitManager.branchPullRequest.remoteTrackingRefs",
            cwd: cacheCwd,
            args: ["for-each-ref", "--format=%(refname)", "refs/remotes"],
          })
          .pipe(
            Effect.map((trackingRefs) => {
              const refNames = new Set(
                trackingRefs.stdout
                  .split("\n")
                  .map((remoteRef) => remoteRef.trim())
                  .filter((remoteRef) => remoteRef.length > 0),
              );
              return remoteNames
                .filter((candidate) => refNames.has(`refs/remotes/${candidate}/${branch}`))
                .join("\n");
            }),
          ),
      );
      const matchingRemoteNames = (trackingRemotes ?? "")
        .split("\n")
        .filter((candidate) => candidate.length > 0);
      if (matchingRemoteNames.length > 1) {
        return yield* new GitManagerError({
          operation: "branchPullRequest",
          cwd: cacheCwd,
          detail: `Multiple remotes track ${branch}. Its pull request is ambiguous.`,
        });
      }
      remoteName = matchingRemoteNames[0] ?? null;
      if (remoteName !== null) {
        upstreamRef = `${remoteName}/${branch}`;
      }
    }
    const defaultRemoteName = remoteNames.includes("origin") ? "origin" : firstRemoteName;
    const defaultBranch = yield* remember(
      `defaultBranch\u0000${defaultRemoteName}`,
      gitCore.resolveDefaultBranchName(cacheCwd, defaultRemoteName),
    ).pipe(Effect.orElseSucceed(() => null));
    const cacheKey = prLookupCacheKey(cacheCwd, {
      branch,
      upstreamRef,
      defaultBranch,
      localBranchExists,
      ...(localBranchExists ? {} : { remoteName }),
    });
    if (options.refresh) {
      // A completed turn can create a PR or reuse a merged PR's branch.
      // Refresh successful answers, but keep failed lookups' retry backoff.
      const cached = yield* Cache.getOption(prLookupCache, cacheKey).pipe(
        Effect.orElseSucceed(() => Option.none()),
      );
      if (Option.isSome(cached)) yield* Cache.invalidate(prLookupCache, cacheKey);
    }
    let cached = yield* getPrLookup(cacheKey);
    // The cached head context may have resolved on a different remote than
    // the saved upstream: a branch tracking origin/main but pushed to a fork
    // is looked up on the fork. Verify against the remote the lookup used.
    const identityRemoteName = (headContext: BranchHeadContext) =>
      headContext.remoteName ?? remoteName ?? undefined;
    const currentIdentity = yield* resolvePrLookupRepositoryIdentity(
      cacheCwd,
      branch,
      identityRemoteName(cached.headContext),
      options.freshGitState,
    );
    const canVerifyIdentity = (headContext: BranchHeadContext, identity: typeof currentIdentity) =>
      !(
        (headContext.headRemoteUrlKey !== null && identity.headRemoteUrlKey === null) ||
        (headContext.targetRemoteUrlKey !== null && identity.targetRemoteUrlKey === null)
      );
    const hasSameIdentity = (headContext: BranchHeadContext, identity: typeof currentIdentity) =>
      headContext.headRemoteUrlKey === identity.headRemoteUrlKey &&
      headContext.targetRemoteUrlKey === identity.targetRemoteUrlKey;
    if (!canVerifyIdentity(cached.headContext, currentIdentity)) {
      return yield* new GitManagerError({
        operation: "branchPullRequest",
        cwd: cacheCwd,
        detail: `Repository identity for ${branch} could not be verified.`,
      });
    }
    if (!hasSameIdentity(cached.headContext, currentIdentity)) {
      yield* Cache.invalidate(prLookupCache, cacheKey);
      cached = yield* getPrLookup(cacheKey);
      const refreshedIdentity = yield* resolvePrLookupRepositoryIdentity(
        cacheCwd,
        branch,
        identityRemoteName(cached.headContext),
        true,
      );
      if (
        !canVerifyIdentity(cached.headContext, refreshedIdentity) ||
        !hasSameIdentity(cached.headContext, refreshedIdentity)
      ) {
        return yield* new GitManagerError({
          operation: "branchPullRequest",
          cwd: cacheCwd,
          detail: `Repository identity for ${branch} changed during pull request lookup.`,
        });
      }
    }
    const { latest } = cached;
    if (latest === null) return null;
    if (
      (branch === defaultBranch ||
        (defaultBranch === null && (branch === "main" || branch === "master"))) &&
      latest.state !== "open"
    ) {
      return null;
    }
    return {
      ...toStatusPr(latest),
      closedAt: latest.closedAt ?? null,
      mergedAt: latest.mergedAt ?? null,
      headSha: latest.headSha ?? null,
      // Hosting CLIs can select an upstream repository instead of origin.
      // The returned PR URL names the repository that actually owns it.
      repositoryKey: pullRequestRepositoryKey(latest.url),
    };
  });
  const findBranchPullRequest = Effect.fn("branchPullRequest")(function* (
    cacheCwd: string,
    branch: string,
    options: Parameters<GitManager["Service"]["branchPullRequest"]>[1],
  ) {
    const refresh = options?.refresh === true;
    const freshGitState = refresh || options?.freshGitState === true;
    const pullRequest = yield* lookupBranchPullRequest(cacheCwd, branch, {
      refresh,
      freshGitState,
    });
    if (pullRequest === null || pullRequest.state === "open" || freshGitState) return pullRequest;
    // A confirmed closed or merged result stays final until the branch or remotes change,
    // with a periodic fresh lookup so a new PR from a reused branch still shows up.
    const settledKey = `${cacheCwd}\u0000${branch}`;
    const now = yield* Clock.currentTimeMillis;
    const settled = settledPrLookupByBranchKey.get(settledKey);
    // Read before any fresh lookup, so a change made during it forces another one.
    const fingerprint = yield* readSettledPrLookupFingerprint(cacheCwd, branch);
    if (
      settled !== undefined &&
      settled.url === pullRequest.url &&
      settled.fingerprint === fingerprint &&
      now - settled.confirmedAtMs < Duration.toMillis(SETTLED_PR_LOOKUP_RECHECK_INTERVAL)
    ) {
      return pullRequest;
    }
    const confirmed = yield* lookupBranchPullRequest(cacheCwd, branch, {
      refresh: false,
      freshGitState: true,
    });
    settledPrLookupByBranchKey.delete(settledKey);
    if (confirmed !== null && confirmed.state !== "open") {
      if (settledPrLookupByBranchKey.size >= PR_LOOKUP_CACHE_CAPACITY) {
        const oldestKey = settledPrLookupByBranchKey.keys().next().value;
        if (oldestKey !== undefined) settledPrLookupByBranchKey.delete(oldestKey);
      }
      settledPrLookupByBranchKey.set(settledKey, {
        url: confirmed.url,
        fingerprint,
        confirmedAtMs: now,
      });
    }
    return confirmed;
  });
  // Untraced: the sweep asks every minute for each chat whose folder is gone.
  const branchPullRequest: GitManager["Service"]["branchPullRequest"] = Effect.fnUntraced(
    function* ({ cwd, branch }, options) {
      const cacheCwd = yield* normalizeStatusCacheKey(cwd);
      // A failed checkout answers for all branches, even across sweep intervals
      // and turn-end refreshes. Keep the error: "no PR" could unlink a chat.
      const remotesKey = `${cacheCwd}\u0000remotes`;
      const previous = prLookupGitStateByKey.get(remotesKey);
      if (previous?.missingCheckout && Result.isFailure(previous.result)) {
        const mayHaveReturned = yield* mayHaveCheckout(cacheCwd);
        if (prLookupGitStateByKey.get(remotesKey) === previous) {
          if (!mayHaveReturned) return yield* Effect.fail(previous.result.failure);
          // A replacement repository must not inherit the old refs or PR answers.
          yield* invalidateStatus(cacheCwd);
        }
      }
      return yield* findBranchPullRequest(cacheCwd, branch, options);
    },
  );
  const invalidateLocalStatus: GitManager["Service"]["invalidateLocalStatus"] = Effect.fn(
    "invalidateLocalStatus",
  )(function* (cwd) {
    yield* invalidateLocalStatusResultCache(cwd);
  });
  const invalidateRemoteStatus: GitManager["Service"]["invalidateRemoteStatus"] = Effect.fn(
    "invalidateRemoteStatus",
  )(function* (cwd) {
    yield* invalidateRemoteStatusResultCache(cwd);
  });
  const invalidateStatus: GitManager["Service"]["invalidateStatus"] = Effect.fn("invalidateStatus")(
    function* (cwd) {
      yield* invalidateLocalStatusResultCache(cwd);
      yield* invalidateRemoteStatusResultCache(cwd);
      // Full invalidation is the explicit-freshness path (git actions, user
      // refresh); it also bypasses the slow PR-lookup cache. The periodic
      // status poll only invalidates local/remote and keeps the PR cache warm.
      yield* invalidatePrLookups(cwd);
    },
  );

  const resolvePullRequest: GitManager["Service"]["resolvePullRequest"] = Effect.fn(
    "resolvePullRequest",
  )(function* (input) {
    const pullRequest = yield* (yield* sourceControlProvider(input.cwd))
      .getChangeRequest({
        cwd: input.cwd,
        reference: normalizePullRequestReference(input.reference),
      })
      .pipe(Effect.map((resolved) => toResolvedPullRequest(resolved)));

    return { pullRequest };
  });

  const ensureNoTrackedChanges = Effect.fn("ensureNoTrackedChanges")(function* (
    cwd: string,
    pullRequestNumber: number,
  ) {
    const trackedChanges = yield* gitCore.execute({
      operation: "GitManager.preparePullRequestThread.trackedChanges",
      cwd,
      args: ["status", "--porcelain", "--untracked-files=no"],
    });
    if (trackedChanges.stdout.trim().length > 0) {
      return yield* new GitManagerError({
        operation: "preparePullRequestThread",
        cwd,
        detail: `This repository has uncommitted changes. Commit or stash them before checking out pull request #${pullRequestNumber} here, or check it out in its own folder.`,
      });
    }
  });

  // Some hosts only switch branches on checkout; use the existing lossless refresh to advance them.
  const moveToPullRequestHead = (cwd: string, headSha: string | undefined) =>
    headSha === undefined || !/^[0-9a-f]{7,64}$/i.test(headSha)
      ? Effect.succeed(false)
      : gitCore.resolveCommit({ cwd, revision: headSha }).pipe(
          Effect.flatMap(({ commitSha }) =>
            gitCore.refreshCheckedOutBranch({ cwd, targetCommit: commitSha }),
          ),
          Effect.map((refreshed) => refreshed.onTarget),
          Effect.orElseSucceed(() => false),
        );

  const preparePullRequestThread: GitManager["Service"]["preparePullRequestThread"] = Effect.fn(
    "preparePullRequestThread",
  )(function* (input) {
    const maybeRunSetupScript = (worktreePath: string) => {
      if (!input.threadId) {
        return Effect.void;
      }
      return projectSetupScriptRunner
        .runForThread({
          threadId: input.threadId,
          projectCwd: input.cwd,
          worktreePath,
        })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("GitManager.preparePullRequestThread setup script failed", {
              threadId: input.threadId,
              worktreePath,
              cause: error,
            }).pipe(Effect.asVoid),
          ),
        );
    };
    return yield* Effect.gen(function* () {
      const normalizedReference = normalizePullRequestReference(input.reference);
      const pullRequestSummary = yield* (yield* sourceControlProvider(input.cwd)).getChangeRequest({
        cwd: input.cwd,
        reference: normalizedReference,
      });
      const pullRequest = toResolvedPullRequest(pullRequestSummary);

      const stranger = yield* strangersPullRequest(input.cwd, {
        ...pullRequest,
        ...toPullRequestHeadRemoteInfo(pullRequestSummary),
      }).pipe(Effect.orElseSucceed(() => null));

      if (input.mode === "local") {
        yield* ensureNoTrackedChanges(input.cwd, pullRequest.number);
        // Some hosts' own programs check it out, which ask Git for nothing more than that.
        yield* gitCore.ensureMayLeaveCheckout(input.cwd);
        yield* (yield* sourceControlProvider(input.cwd)).checkoutChangeRequest({
          cwd: input.cwd,
          reference: normalizedReference,
        });
        const details = yield* gitCore.branchStatus(input.cwd);
        const branch = details.branch ?? pullRequest.headBranch;
        yield* configurePullRequestHeadUpstream(
          input.cwd,
          {
            ...pullRequest,
            ...toPullRequestHeadRemoteInfo(pullRequestSummary),
          },
          branch,
        );
        // Only the branch that is checked out: a name alone can be a branch of the owner's.
        yield* markStrangersPullRequest(input.cwd, stranger, details.branch);
        return {
          pullRequest,
          branch,
          worktreePath: null,
          isOnPullRequestHead: yield* moveToPullRequestHead(input.cwd, pullRequestSummary.headSha),
        };
      }

      // Branch worktree paths name the checkout root, which sits above a nested project's cwd.
      // Comparing against cwd would let the shared checkout pass as another worktree.
      const rootWorktreePath = yield* gitCore
        .execute({
          operation: "GitManager.preparePullRequestThread.worktreeRoot",
          cwd: input.cwd,
          args: ["rev-parse", "--show-toplevel"],
          timeoutMs: 5_000,
        })
        .pipe(
          Effect.flatMap((result) => canonicalizeExistingPath(result.stdout.replace(/\n$/, ""))),
        );

      const ensureExistingWorktreeUpstream = Effect.fn("ensureExistingWorktreeUpstream")(function* (
        worktreePath: string,
      ) {
        const details = yield* gitCore.branchStatus(worktreePath);
        yield* configurePullRequestHeadUpstream(
          worktreePath,
          {
            ...pullRequest,
            ...toPullRequestHeadRemoteInfo(pullRequestSummary),
          },
          details.branch ?? pullRequest.headBranch,
        );
      });

      const pullRequestWithRemoteInfo = {
        ...pullRequest,
        ...toPullRequestHeadRemoteInfo(pullRequestSummary),
      } as const;
      const localPullRequestBranch =
        resolvePullRequestWorktreeLocalBranchName(pullRequestWithRemoteInfo);
      const headRepository = resolveHeadRepositoryNameWithOwner(pullRequestWithRemoteInfo);

      // Git refuses to move a branch that is checked out in a worktree, so the
      // reuse paths cannot go through materializePullRequestHeadBranch and instead
      // advance the checkout from inside the worktree. A worktree that cannot be
      // moved (no reachable head, local commits, dirty tree) is still handed
      // back, because stranding the thread is worse than reporting the staleness.
      const reuseExistingWorktree = Effect.fn("reuseExistingWorktree")(function* (
        worktreePath: string,
        checkedOutBranch: string,
        justCreated = false,
      ) {
        if (checkedOutBranch !== localPullRequestBranch) {
          // findLocalHeadBranch also accepts a branch that has the head's bare name. That checkout
          // may hold somebody else's work, so it gets its tracking config and nothing else.
          yield* ensureExistingWorktreeUpstream(worktreePath);
          return {
            pullRequest,
            branch: checkedOutBranch,
            worktreePath,
            isOnPullRequestHead: false,
          };
        }

        // Read before ensureExistingWorktreeUpstream: it force-updates the remote-tracking ref,
        // and once that has jumped to a rewritten head there is no way left to tell a checkout
        // that holds nothing of its own from one carrying local commits.
        const upstreamCommitBeforeFetch = yield* gitCore
          .resolveCommit({ cwd: worktreePath, revision: "@{upstream}" })
          .pipe(
            Effect.map((resolved) => resolved.commitSha),
            Effect.orElseSucceed(() => null),
          );

        yield* ensureExistingWorktreeUpstream(worktreePath);
        yield* markStrangersPullRequest(input.cwd, stranger, localPullRequestBranch);

        const refreshed = yield* gitCore
          // The pull request's own ref, because it is the only thing that certainly names its
          // head. The branch's upstream does not: configuring it is best-effort, so a branch cut
          // from `origin/main` whose head branch has since been deleted still resolves — and
          // following it would move the checkout onto main and call that the pull request.
          .fetchPullRequestHeadCommit({
            cwd: worktreePath,
            prNumber: pullRequest.number,
            remoteName: yield* findPullRequestRemote(worktreePath, pullRequest.url),
          })
          .pipe(
            // A host that publishes no `refs/pull/<n>/head` leaves the remote-tracking branch,
            // taken only where it is the head branch's own rather than whatever the checkout
            // happened to be cut from.
            Effect.catch(() =>
              Effect.gen(function* () {
                const details = yield* gitCore.branchStatus(worktreePath);
                if (
                  details.upstreamRef === null ||
                  !details.upstreamRef.endsWith(`/${pullRequest.headBranch}`)
                ) {
                  return yield* new GitManagerError({
                    operation: "preparePullRequestThread",
                    cwd: worktreePath,
                    detail:
                      "The newest commit of this pull request was not found here. Fetch, then try again.",
                  });
                }
                return yield* gitCore.resolveCommit({
                  cwd: worktreePath,
                  revision: details.upstreamRef,
                });
              }),
            ),
            Effect.flatMap((target) =>
              gitCore.refreshCheckedOutBranch({
                cwd: worktreePath,
                targetCommit: target.commitSha,
                resetWhenHeadCommit: upstreamCommitBeforeFetch,
              }),
            ),
            Effect.catch((error) =>
              Effect.logWarning(
                "GitManager.preparePullRequestThread reused worktree refresh failed",
                {
                  worktreePath,
                  localBranch: localPullRequestBranch,
                  cause: error,
                },
              ).pipe(Effect.as({ moved: false, onTarget: false })),
            ),
          );

        // Only for a new checkout or one that actually moved: another thread may be running in this
        // worktree, and re-running the setup script under it buys nothing when the code did not
        // change.
        if (justCreated || refreshed.moved) {
          yield* maybeRunSetupScript(worktreePath);
        }

        return {
          pullRequest,
          branch: localPullRequestBranch,
          worktreePath,
          isOnPullRequestHead: refreshed.onTarget,
        };
      });

      const findLocalHeadBranch = Effect.fn("findLocalHeadBranch")(function* (cwd: string) {
        // Every branch, not the first page: one that is missed here is overwritten by the fetch.
        const result = yield* gitCore.listRefs({
          cwd,
          refresh: true,
          refKind: "local",
          limit: Number.MAX_SAFE_INTEGER,
        });
        const localBranch = result.refs.find(
          (branch) => !branch.isRemote && branch.name === localPullRequestBranch,
        );
        if (localBranch) {
          return localBranch;
        }
        if (localPullRequestBranch === pullRequest.headBranch) {
          return null;
        }

        for (const branch of result.refs) {
          if (branch.isRemote || branch.name !== pullRequest.headBranch || !branch.worktreePath) {
            continue;
          }

          const worktreePath = yield* canonicalizeExistingPath(branch.worktreePath);
          if (worktreePath === rootWorktreePath) continue;
          // One that follows another repository is one's own branch of that name, such as the
          // main a fork's pull request also comes from.
          const { repositoryNameWithOwner } = yield* resolveRemoteRepositoryContext(
            cwd,
            yield* readConfigValueNullable(cwd, `branch.${branch.name}.remote`),
          );
          if (
            repositoryNameWithOwner === null ||
            headRepository === null ||
            repositoryNameWithOwner.toLowerCase() === headRepository.toLowerCase()
          ) {
            return branch;
          }
        }

        return null;
      });

      const existingBranchBeforeFetch = yield* findLocalHeadBranch(input.cwd);
      const existingBranchBeforeFetchPath = existingBranchBeforeFetch?.worktreePath
        ? yield* canonicalizeExistingPath(existingBranchBeforeFetch.worktreePath)
        : null;
      if (
        existingBranchBeforeFetch?.worktreePath &&
        existingBranchBeforeFetchPath !== rootWorktreePath
      ) {
        return yield* reuseExistingWorktree(
          existingBranchBeforeFetch.worktreePath,
          existingBranchBeforeFetch.name,
        );
      }
      if (existingBranchBeforeFetchPath === rootWorktreePath) {
        return yield* new GitManagerError({
          operation: "preparePullRequestThread",
          cwd: input.cwd,
          checkoutConflict: { path: rootWorktreePath, branch: localPullRequestBranch },
          detail:
            "The branch of this pull request is already open in the project folder. Use Local, or switch the project folder to another branch first.",
        });
      }

      // A branch that exists already may hold commits nobody pushed. Its worktree starts on them,
      // and moves to the pull request's head only as any other reused checkout does.
      const keepsLocalBranch = existingBranchBeforeFetch !== null;
      if (!keepsLocalBranch)
        yield* materializePullRequestHeadBranch(
          input.cwd,
          pullRequestWithRemoteInfo,
          localPullRequestBranch,
        );

      const existingBranchAfterFetch = yield* findLocalHeadBranch(input.cwd);
      const existingBranchAfterFetchPath = existingBranchAfterFetch?.worktreePath
        ? yield* canonicalizeExistingPath(existingBranchAfterFetch.worktreePath)
        : null;
      if (
        existingBranchAfterFetch?.worktreePath &&
        existingBranchAfterFetchPath !== rootWorktreePath
      ) {
        return yield* reuseExistingWorktree(
          existingBranchAfterFetch.worktreePath,
          existingBranchAfterFetch.name,
        );
      }
      if (existingBranchAfterFetchPath === rootWorktreePath) {
        return yield* new GitManagerError({
          operation: "preparePullRequestThread",
          cwd: input.cwd,
          checkoutConflict: { path: rootWorktreePath, branch: localPullRequestBranch },
          detail:
            "The branch of this pull request is already open in the project folder. Use Local, or switch the project folder to another branch first.",
        });
      }

      const worktree = yield* gitCore.createWorktree(
        {
          cwd: input.cwd,
          refName: localPullRequestBranch,
          path: null,
        },
        {
          worktreesDirectory: yield* readWorktreesDirectory,
          // Best effort: a settings read failure falls back to the checkout's t3.json.
          submodules: yield* projectSettingsFor(input).pipe(
            Effect.map(({ settings }) => settings.worktreeSubmodules),
            Effect.orElseSucceed(() => null),
          ),
        },
      );
      if (keepsLocalBranch)
        return yield* reuseExistingWorktree(worktree.worktree.path, localPullRequestBranch, true);
      yield* ensureExistingWorktreeUpstream(worktree.worktree.path);
      yield* markStrangersPullRequest(input.cwd, stranger, localPullRequestBranch);
      yield* maybeRunSetupScript(worktree.worktree.path);

      return {
        pullRequest,
        branch: worktree.worktree.refName,
        worktreePath: worktree.worktree.path,
        isOnPullRequestHead: true,
      };
    }).pipe(Effect.ensuring(invalidateStatus(input.cwd)));
  });

  const runFeatureBranchStep = Effect.fn("runFeatureBranchStep")(function* (
    settings: SourceControlTextGenerationSettings,
    cwd: string,
    branch: string | null,
    commitMessage: string | undefined,
    files: CommitFiles,
  ) {
    const suggestion = yield* resolveCommitAndBranchSuggestion({
      cwd,
      branch,
      ...(commitMessage ? { commitMessage } : {}),
      files,
      includeBranch: true,
      settings,
    });
    if (!suggestion) {
      return yield* new GitManagerError({
        operation: "runFeatureBranchStep",
        cwd,
        detail: "Cannot create a feature branch because there are no changes to commit.",
      });
    }

    const preferredBranch = suggestion.branch ?? featureBranchForSubject(suggestion.subject);
    const existingBranchNames = yield* gitCore.listLocalBranchNames(cwd);
    const resolvedBranch = resolveAutoFeatureBranchName(existingBranchNames, preferredBranch);

    // The new branch starts at HEAD, so HEAD must not have moved while its name was written.
    if ((yield* gitCore.branchStatus(cwd)).branch !== branch) {
      return yield* new GitManagerError({
        operation: "runFeatureBranchStep",
        cwd,
        detail: `${branch ?? "Detached HEAD"} is no longer checked out. Nothing was committed. Switch back to it, or try again from here.`,
      });
    }
    yield* gitCore.createRef({ cwd, refName: resolvedBranch });
    yield* Effect.scoped(gitCore.switchRef({ cwd, refName: resolvedBranch }));

    return {
      branchStep: { status: "created" as const, name: resolvedBranch },
      resolvedCommitMessage: suggestion.commitMessage,
      resolvedCommitSuggestion: suggestion,
    };
  });

  /** False for a branch that tracks the one it was cut from, whose commits are not its own. */
  const tracksOwnBranch = (
    cwd: string,
    status: { readonly branch: string | null; readonly upstreamRef: string | null },
  ) =>
    status.branch === null || status.upstreamRef === null
      ? Effect.succeed(false)
      : readConfigValueNullable(cwd, `branch.${status.branch}.remote`).pipe(
          Effect.map((remote) => `${remote}/${status.branch}` === status.upstreamRef),
        );

  const runStackedAction: GitManager["Service"]["runStackedAction"] = Effect.fn("runStackedAction")(
    function* (input, options) {
      const progress = yield* createProgressEmitter(input, options);
      const currentPhase = yield* Ref.make<Option.Option<GitActionProgressPhase>>(Option.none());

      const runAction = Effect.fn("runStackedAction.runAction")(function* (): Effect.fn.Return<
        GitRunStackedActionResult,
        GitManagerServiceError
      > {
        const initialStatus = yield* gitCore.branchStatus(input.cwd);
        if (input.expectedBranch !== undefined && input.expectedBranch !== initialStatus.branch) {
          return yield* new GitManagerError({
            operation: "runStackedAction",
            cwd: input.cwd,
            detail:
              "The branch changed before Git started. Check the current branch and try again.",
          });
        }
        const wantsCommit = isCommitAction(input.action);
        const wantsPush =
          input.action === "push" ||
          input.action === "commit_push" ||
          input.action === "commit_push_pr" ||
          (input.action === "create_pr" &&
            (!initialStatus.hasUpstream || initialStatus.aheadCount > 0));
        const wantsPr = input.action === "create_pr" || input.action === "commit_push_pr";

        // Before a model writes the message and a branch is made that could not be switched to.
        const unfinished = initialStatus.unfinishedWork?.kind;
        if (input.featureBranch && unfinished !== undefined && unfinished !== "bisect") {
          return yield* new GitManagerError({
            operation: "runFeatureBranchStep",
            cwd: input.cwd,
            detail: switchLosesUnfinishedWork(unfinished),
          });
        }
        if (input.featureBranch && !wantsCommit) {
          return yield* new GitManagerError({
            operation: "runStackedAction",
            cwd: input.cwd,
            detail: "Feature-branch checkout is only supported for commit actions.",
          });
        }
        const phases: GitActionProgressPhase[] = [
          ...(input.featureBranch ? (["branch"] as const) : []),
          ...(wantsCommit ? (["commit"] as const) : []),
          ...(wantsPush ? (["push"] as const) : []),
          ...(wantsPr ? (["pr"] as const) : []),
        ];

        yield* progress.emit({
          kind: "action_started",
          phases,
        });

        if (!input.featureBranch && wantsPush && !initialStatus.branch) {
          return yield* new GitManagerError({
            operation: "runStackedAction",
            cwd: input.cwd,
            detail: "Cannot push from detached HEAD.",
          });
        }
        if (!input.featureBranch && wantsPr && !initialStatus.branch) {
          return yield* new GitManagerError({
            operation: "runStackedAction",
            cwd: input.cwd,
            detail: "No branch is checked out here. Switch to a branch first.",
          });
        }

        let parent = initialStatus.headCommit ?? null;
        // The host refuses a push from a branch that is behind, and once the commit is made only a
        // merge or rebase helps. So the new commits come first, as "Pull" takes them. Where they
        // touch files changed here, Git changes nothing and the push says what to do.
        if (
          wantsCommit &&
          wantsPush &&
          !input.featureBranch &&
          initialStatus.behindCount > 0 &&
          initialStatus.aheadCount === 0 &&
          (yield* tracksOwnBranch(input.cwd, initialStatus))
        ) {
          yield* progress.emit({
            kind: "phase_started",
            phase: "commit",
            label: "Pulling new commits...",
          });
          const pulled = yield* gitCore
            .pullCurrentBranch(input.cwd, initialStatus.branch)
            .pipe(
              Effect.catch((error) =>
                Effect.logInfo("new commits could not be pulled before committing", { error }),
              ),
            );
          if (pulled?.status === "pulled") {
            parent = pulled.headCommit;
          }
        }

        let branchStep: { status: "created" | "skipped_not_requested"; name?: string };
        let commitMessageForStep = input.commitMessage;
        let preResolvedCommitSuggestion: CommitAndBranchSuggestion | undefined = undefined;

        const textGenerationSettings = yield* projectSettingsFor(input).pipe(
          Effect.flatMap(({ settings, projectId }) =>
            settings.sourceControlWriterModelSelection === null
              ? Effect.succeed({
                  modelSelection: settings.textGenerationModelSelection,
                  style: settings.sourceControlWritingStyle,
                })
              : providerRegistry.getProviders.pipe(
                  Effect.map((providers) => ({
                    modelSelection: ServerSettings.resolveSourceControlWriterModelSelection(
                      settings,
                      providers,
                      projectId,
                    ),
                    style: settings.sourceControlWritingStyle,
                  })),
                ),
          ),
          Effect.mapError(
            (cause) =>
              new GitManagerError({
                operation: "runStackedAction",
                cwd: input.cwd,
                detail: "The settings on this computer could not be read. Try again.",
                cause,
              }),
          ),
        );

        if (input.featureBranch) {
          yield* Ref.set(currentPhase, Option.some("branch"));
          yield* progress.emit({
            kind: "phase_started",
            phase: "branch",
            label: "Preparing feature branch...",
          });
          const result = yield* runFeatureBranchStep(
            textGenerationSettings,
            input.cwd,
            initialStatus.branch,
            input.commitMessage,
            input,
          );
          branchStep = result.branchStep;
          commitMessageForStep = result.resolvedCommitMessage;
          preResolvedCommitSuggestion = result.resolvedCommitSuggestion;
        } else {
          branchStep = { status: "skipped_not_requested" as const };
        }

        const currentBranch = branchStep.name ?? initialStatus.branch;
        const commitAction = isCommitAction(input.action) ? input.action : null;
        const changeRequestTerms = wantsPr
          ? yield* sourceControlProvider(input.cwd).pipe(
              Effect.map((provider) => getChangeRequestTerminologyForKind(provider.kind)),
              Effect.orElseSucceed(() =>
                getChangeRequestTerminologyForKind(SourceControlProviderKind.make("unknown")),
              ),
            )
          : null;

        const commit = commitAction
          ? yield* Ref.set(currentPhase, Option.some("commit")).pipe(
              Effect.flatMap(() =>
                runCommitStep(
                  textGenerationSettings,
                  input.cwd,
                  commitAction,
                  currentBranch,
                  parent,
                  commitMessageForStep,
                  preResolvedCommitSuggestion,
                  input,
                  options?.progressReporter,
                  progress.actionId,
                ),
              ),
            )
          : { status: "skipped_not_requested" as const };

        const tip = commit.status === "created" ? commit.commitSha : parent;
        const push = wantsPush
          ? yield* progress
              .emit({
                kind: "phase_started",
                phase: "push",
                label: "Pushing...",
              })
              .pipe(
                Effect.tap(() => Ref.set(currentPhase, Option.some("push"))),
                Effect.flatMap(() =>
                  gitCore.pushCurrentBranch(
                    input.cwd,
                    currentBranch,
                    // Push the branch the action started on, not one checked out since.
                    {
                      ...(currentBranch === null ? {} : { expectedBranch: currentBranch }),
                      commitSha: tip ?? null,
                    },
                  ),
                ),
              )
          : { status: "skipped_not_requested" as const };

        const pr = wantsPr
          ? yield* progress
              .emit({
                kind: "phase_started",
                phase: "pr",
                label: `Preparing ${changeRequestTerms?.shortLabel ?? "PR"}...`,
              })
              .pipe(
                Effect.tap(() => Ref.set(currentPhase, Option.some("pr"))),
                Effect.flatMap(() =>
                  runPrStep(textGenerationSettings, input.cwd, currentBranch, push, progress.emit),
                ),
              )
          : { status: "skipped_not_requested" as const };

        const toast = yield* buildCompletionToast(input.cwd, {
          action: input.action,
          branch: branchStep,
          commit,
          push,
          pr,
        });

        const result = {
          action: input.action,
          branch: branchStep,
          commit,
          push,
          pr,
          toast,
        };
        yield* progress.emit({
          kind: "action_finished",
          result,
        });
        return result;
      });

      return yield* runAction().pipe(
        Effect.ensuring(invalidateStatus(input.cwd)),
        Effect.tapError((error) =>
          Effect.flatMap(Ref.get(currentPhase), (phase) =>
            progress.emit({
              kind: "action_failed",
              phase: Option.getOrNull(phase),
              message: error.message,
            }),
          ),
        ),
      );
    },
  );

  return GitManager.of({
    createWorktree,
    localStatus,
    remoteStatus,
    status,
    branchPullRequest,
    invalidateLocalStatus,
    invalidateRemoteStatus,
    invalidateStatus,
    resolvePullRequest,
    preparePullRequestThread,
    runStackedAction,
    subscribePullRequestStateChanges: PubSub.subscribe(pullRequestStateChanges).pipe(
      Effect.map((subscription) => Stream.fromSubscription(subscription)),
    ),
  });
});

export const layer = Layer.effect(GitManager, make());
