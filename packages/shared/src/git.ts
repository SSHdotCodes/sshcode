import type {
  BranchNamingOptions,
  VcsRef,
  SourceControlProviderInfo,
  VcsStatusLocalResult,
  VcsStatusRemoteResult,
  VcsStatusResult,
  VcsStatusStreamEvent,
} from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as Result from "effect/Result";
import { detectSourceControlProviderFromRemoteUrl, webHostOfSshRemote } from "./sourceControl.ts";

export const WORKTREE_BRANCH_PREFIX = "t3";
// Canonical form is `t3/<8 hex>`. `t3-<8 hex>` is the fallback when a plain `sshcode`
// branch blocks the namespace. The matcher also accepts every legacy shape, so
// existing threads stay eligible for branch regeneration: `t3code/<8 hex>` and
// `t3code-<8 hex>` from before the prefix was shortened, and `t3code/<uuid>` from
// older mobile builds that used Crypto.randomUUID() (always RFC 4122 v4, so version
// nibble `4` and variant nibble `[89ab]`). Nothing looser than what was generated.
const TEMP_WORKTREE_HEX_TOKEN = "[0-9a-f]{8}";
const TEMP_WORKTREE_UUID_V4_TOKEN =
  "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const TEMP_WORKTREE_BRANCH_PATTERN = new RegExp(
  `^(?:${WORKTREE_BRANCH_PREFIX}[-/]${TEMP_WORKTREE_HEX_TOKEN}|t3code(?:[-/]${TEMP_WORKTREE_HEX_TOKEN}|\\/${TEMP_WORKTREE_UUID_V4_TOKEN}))$`,
);

/**
 * Sanitize an arbitrary string into a valid, lowercase git refName fragment.
 * Strips quotes, collapses separators, limits to 64 chars.
 */
export function sanitizeBranchFragment(raw: string): string {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/['"`]/g, "")
    .replace(/^[./\s_-]+|[./\s_-]+$/g, "");

  const branchFragment = normalized
    .replace(/[^a-z0-9/_-]+/g, "-")
    .replace(/\/+/g, "/")
    .replace(/-+/g, "-")
    .replace(/^[./_-]+|[./_-]+$/g, "")
    .slice(0, 64)
    .replace(/[./_-]+$/g, "");

  return branchFragment.length > 0 ? branchFragment : "update";
}

/** Custom naming preserves the model's complete ref; Git validates it on rename. */
export function formatGeneratedBranchName(raw: string, naming?: BranchNamingOptions): string {
  if (naming?.mode === "custom") return raw.trim();
  const branch = sanitizeBranchFragment(raw);
  if (naming?.mode !== "static") return branch;
  const prefix = naming.prefix
    .split("/")
    .map((part) =>
      part
        .replace(/[^a-zA-Z0-9_-]+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-+|-+$/g, ""),
    )
    .filter(Boolean)
    .join("/");
  return prefix ? `${prefix}/${branch}` : branch;
}

/**
 * Sanitize a generated branch name, preserving any slash-separated namespace.
 * Unprefixed fragments use the `feature/` namespace.
 */
export function sanitizeFeatureBranchName(raw: string): string {
  const sanitized = sanitizeBranchFragment(raw);
  return sanitized.includes("/") ? sanitized : `feature/${sanitized}`;
}

const AUTO_FEATURE_BRANCH_FALLBACK = "feature/update";

/**
 * Resolve a unique generated refName, suffixing only the path component
 * blocked by an existing ref or, for the final component, its descendants.
 */
export function resolveAutoFeatureBranchName(
  existingBranchNames: readonly string[],
  preferredBranch?: string,
): string {
  const preferred = preferredBranch?.trim();
  const resolvedBase = sanitizeFeatureBranchName(
    preferred && preferred.length > 0 ? preferred : AUTO_FEATURE_BRANCH_FALLBACK,
  );
  const existingNames = existingBranchNames.map((refName) => refName.toLowerCase());
  const existingRefs = new Set(existingNames);
  const parts = resolvedBase.split("/");
  let resolved = "";

  for (const [index, part] of parts.entries()) {
    const base = resolved ? `${resolved}/${part}` : part;
    let candidate = base;
    let suffix = 2;
    while (
      existingRefs.has(candidate) ||
      (index === parts.length - 1 &&
        existingNames.some((refName) => refName.startsWith(`${candidate}/`)))
    ) {
      candidate = `${base}-${suffix}`;
      suffix += 1;
    }
    resolved = candidate;
  }

  return resolved;
}

/**
 * Strip the remote prefix from a remote ref such as `origin/feature/demo`.
 */
export function deriveLocalBranchNameFromRemoteRef(
  branchName: string,
  remoteName?: string,
): string {
  if (remoteName && branchName.startsWith(`${remoteName}/`)) {
    return branchName.slice(remoteName.length + 1);
  }
  const firstSeparatorIndex = branchName.indexOf("/");
  if (firstSeparatorIndex <= 0 || firstSeparatorIndex === branchName.length - 1) {
    return branchName;
  }
  return branchName.slice(firstSeparatorIndex + 1);
}

export function buildTemporaryWorktreeBranchName(
  randomHex: (byteLength: number) => string,
): string {
  // Normalize to exactly 8 lowercase hex chars so a UUID-shaped callback
  // still produces the canonical temporary branch form.
  const token = randomHex(4)
    .toLowerCase()
    .replace(/[^0-9a-f]/g, "")
    .slice(0, 8);
  return `${WORKTREE_BRANCH_PREFIX}/${token}`;
}

/**
 * Git stores refs as paths, so a plain `sshcode` branch makes every `t3/<hex>`
 * ref impossible. This moves a temporary name to the flat `t3-<hex>` sibling.
 */
export function flattenTemporaryWorktreeBranchName(refName: string): string {
  // Keep only the canonical 8-hex token so legacy `t3code/` and UUID names map cleanly.
  const normalized = refName.trim().toLowerCase();
  const tokenStart = normalized.search(/[-/]/) + 1;
  const token = normalized.slice(tokenStart, tokenStart + 8);
  return `${WORKTREE_BRANCH_PREFIX}-${token}`;
}

export function isTemporaryWorktreeBranch(refName: string): boolean {
  return TEMP_WORKTREE_BRANCH_PATTERN.test(refName.trim().toLowerCase());
}

/**
 * The web spelling of an Azure DevOps repository reached over SSH, or null for anything else.
 *
 * Azure alone addresses one repository under two names that share no part: `ssh.dev.azure.com` and
 * `v3/{org}/{project}/{repo}` over SSH, against `dev.azure.com` and `{org}/{project}/_git/{repo}`
 * everywhere a person sees it. A project cloned over SSH would otherwise be a different repository
 * to every comparison made against a pull request URL, which arrives in the web spelling. So the
 * web spelling is the one both are keyed by.
 */
function azureDevOpsRepositoryKey(host: string, segments: ReadonlyArray<string>): string | null {
  if (host !== "ssh.dev.azure.com" && host !== "vs-ssh.visualstudio.com") return null;
  const [marker, organization, project, repository] = segments;
  if (segments.length !== 4 || marker !== "v3") return null;
  if (!organization || !project || !repository) return null;
  return host === "ssh.dev.azure.com"
    ? `dev.azure.com/${organization}/${project}/_git/${repository}`
    : `${organization}.visualstudio.com/${project}/_git/${repository}`;
}

function repositoryKeyForSshRemote(host: string, segments: ReadonlyArray<string>): string {
  return (
    azureDevOpsRepositoryKey(host, segments) ?? `${webHostOfSshRemote(host)}/${segments.join("/")}`
  );
}

/**
 * Normalize a git remote URL into a stable comparison key.
 */
export function normalizeGitRemoteUrl(value: string): string {
  const normalized = value
    .trim()
    .replace(/\/+$/g, "")
    .replace(/\.git$/i, "")
    .toLowerCase();

  if (/^(?:ssh|https?|git):\/\//i.test(normalized)) {
    try {
      const url = new URL(normalized);
      const repositorySegments = url.pathname.split("/").filter((segment) => segment.length > 0);
      if (url.hostname && repositorySegments.length > 1) {
        return url.protocol === "ssh:"
          ? repositoryKeyForSshRemote(url.hostname, repositorySegments)
          : `${url.hostname}/${repositorySegments.join("/")}`;
      }
    } catch {
      // Keep handling URL-shaped fallbacks below.
    }
  }

  // Without a user, as with `User git` in the SSH config, a dot tells a host from a drive.
  const scpStyleHostAndPath =
    /^(?:[a-zA-Z0-9._-]+@|(?=[^:/\s@]+\.))([^:/\s@]+):([^/\s]+(?:\/[^/\s]+)+)$/i.exec(normalized);
  const scpHost = scpStyleHostAndPath?.[1];
  const scpPath = scpStyleHostAndPath?.[2];
  if (scpHost && scpPath) {
    return repositoryKeyForSshRemote(scpHost, scpPath.split("/"));
  }

  // Fallback keys reach clients too. Keep the SSH login, hostname and repository path.
  const url = /^([a-z][a-z0-9+.-]*):\/\/(?:([^/?#]*)@)?([^?#]*)/.exec(normalized);
  if (url !== null) {
    const [, scheme = "", userInfo = "", rest = ""] = url;
    const [user] = userInfo.split(":", 1);
    const login = scheme === "ssh" && user ? `${user}@` : "";
    return `${scheme}://${login}${rest.replace(/\/+$/g, "").replace(/\.git$/i, "")}`;
  }
  return normalized;
}

function* gitConfigLines(configText: string) {
  let pending = "";
  let quoted = false;
  for (const line of configText.split(/\r?\n/)) {
    let continued = false;
    if (line.endsWith("\\") || pending.length > 0) {
      for (const [token] of line.matchAll(/\\[\s\S]?|["#;]/g)) {
        if (token === '"') quoted = !quoted;
        else if (!quoted && (token === "#" || token === ";")) break;
        else if (token === "\\") continued = true;
      }
    }
    if (continued) {
      pending += line.slice(0, -1);
      continue;
    }
    if (!quoted) yield pending + line;
    pending = "";
    quoted = false;
  }
  if (pending.length > 0 && !quoted) yield pending;
}

/**
 * Unquote a git config value: strip an inline `#` or `;` comment outside
 * quotes, then drop surrounding quotes and backslash escapes.
 */
function parseGitConfigValue(raw: string): string {
  let out = "";
  let quoted = false;
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index]!;
    if (char === "\\" && index + 1 < raw.length) {
      out += raw[index + 1];
      index += 1;
      continue;
    }
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (!quoted && (char === "#" || char === ";")) break;
    out += char;
  }
  return trimGitWhitespace(out);
}

// Git trims only ASCII whitespace; String#trim would also drop U+2028/U+2029 from a value.
function trimGitWhitespace(value: string, side: "both" | "start" = "both"): string {
  let start = 0;
  let end = value.length;
  while (start < end && GIT_WHITESPACE.has(value[start]!)) start += 1;
  if (side === "start") return value.slice(start);
  while (end > start && GIT_WHITESPACE.has(value[end - 1]!)) end -= 1;
  return value.slice(start, end);
}

const GIT_WHITESPACE = new Set([" ", "\t", "\n", "\r", "\f", "\v"]);

/**
 * Read the primary remote URL from raw `.git/config` text without spawning
 * git. Prefers `remote.origin.url` and falls back to the first remote so
 * clones made with `git clone --origin <name>` still resolve.
 */
export function parseOriginUrlFromGitConfig(configText: string): string | null {
  let section: string | null = null;
  const fetchUrls = new Map<string, string>();
  for (const rawLine of gitConfigLines(configText)) {
    let line = trimGitWhitespace(rawLine, "start");
    if (line.length === 0 || line.startsWith("#") || line.startsWith(";")) continue;
    // Git preserves case in quoted remote subsections but lowercases legacy dotted ones,
    // and accepts the first setting on the section header's own line.
    const header = /^\[\s*remote(?:\s+"((?:\\.|[^"\\])+)"|\.([^\]\s]+))\s*\](.*)$/is.exec(line);
    if (header) {
      section = header[1]?.replace(/\\(.)/g, "$1") ?? header[2]?.toLowerCase() ?? null;
      line = trimGitWhitespace(header[3]!, "start");
    } else if (line.startsWith("[")) {
      section = null;
      continue;
    }
    if (section === null) continue;
    const match = /^url\s*=(.*)$/is.exec(line);
    if (!match) continue;
    const raw = match[1]!;
    // Only a genuinely empty value resets the list. Normalizing first loses quoted spaces.
    if (/^(?:[ \t\r]|"")*(?:[#;]|$)/.test(raw)) {
      fetchUrls.delete(section);
    } else if (!fetchUrls.has(section)) {
      const url = parseGitConfigValue(raw);
      if (url.length > 0) fetchUrls.set(section, url);
    }
  }
  return fetchUrls.get("origin") ?? fetchUrls.values().next().value ?? null;
}

/**
 * Best-effort parse of a GitHub `owner/repo` identifier from common remote URL shapes.
 */
export function parseGitHubRepositoryNameWithOwnerFromRemoteUrl(url: string | null): string | null {
  const trimmed = url?.trim() ?? "";
  if (trimmed.length === 0) {
    return null;
  }

  const match =
    /^(?:(?:git@)?github\.com:|ssh:\/\/(?:git@)?github\.com\/|https:\/\/github\.com\/|git:\/\/github\.com\/)([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i.exec(
      trimmed,
    );
  const repositoryNameWithOwner = match?.[1]?.trim() ?? "";
  return repositoryNameWithOwner.length > 0 ? repositoryNameWithOwner : null;
}

function deriveLocalBranchNameCandidatesFromRemoteRef(
  branchName: string,
  remoteName?: string,
): ReadonlyArray<string> {
  const candidates = new Set<string>();
  const firstSlashCandidate = deriveLocalBranchNameFromRemoteRef(branchName);
  if (firstSlashCandidate.length > 0) {
    candidates.add(firstSlashCandidate);
  }

  if (remoteName) {
    const remotePrefix = `${remoteName}/`;
    if (branchName.startsWith(remotePrefix) && branchName.length > remotePrefix.length) {
      candidates.add(branchName.slice(remotePrefix.length));
    }
  }

  return [...candidates];
}

// Git rejects ASCII space and the ASCII control characters (tab, newline and
// friends) in ref names, so the picker's "Create new ref" entry can only fail
// for a typed name like "new branch". Replacing runs of those with a dash makes
// the name usable without reimplementing check-ref-format: names invalid for
// other reasons still surface the git error. Only the whitespace git actually
// rejects is replaced — git accepts U+00A0 and friends, and rewriting those
// would silently create a ref the user never asked for. Case and existing
// dashes are left alone, since ref names are case sensitive and consecutive
// dashes are valid.
export function sanitizeNewRefName(rawName: string): string {
  return rawName.trim().replace(/[ \t\n\r\f\v]+/g, "-");
}

/**
 * Hide `origin/*` remote refs when a matching local refName already exists.
 */
export function dedupeRemoteBranchesWithLocalMatches(
  refs: ReadonlyArray<VcsRef>,
): ReadonlyArray<VcsRef> {
  const localBranchNames = new Set(
    Arr.filterMap(refs, (refName) =>
      refName.isRemote ? Result.failVoid : Result.succeed(refName.name),
    ),
  );

  return refs.filter((refName) => {
    if (!refName.isRemote) {
      return true;
    }

    if (refName.remoteName !== "origin") {
      return true;
    }

    const localBranchCandidates = deriveLocalBranchNameCandidatesFromRemoteRef(
      refName.name,
      refName.remoteName,
    );
    return !localBranchCandidates.some((candidate) => localBranchNames.has(candidate));
  });
}

export function detectSourceControlProviderFromGitRemoteUrl(
  remoteUrl: string,
): SourceControlProviderInfo | null {
  return detectSourceControlProviderFromRemoteUrl(remoteUrl);
}

const EMPTY_GIT_STATUS_REMOTE: VcsStatusRemoteResult = {
  hasUpstream: false,
  aheadCount: 0,
  behindCount: 0,
  aheadOfDefaultCount: 0,
  pr: null,
};

export function mergeGitStatusParts(
  local: VcsStatusLocalResult,
  remote: VcsStatusRemoteResult | null,
): VcsStatusResult {
  return {
    ...local,
    ...(remote ?? EMPTY_GIT_STATUS_REMOTE),
  };
}

function toRemoteStatusPart(status: VcsStatusResult): VcsStatusRemoteResult {
  return {
    hasUpstream: status.hasUpstream,
    aheadCount: status.aheadCount,
    behindCount: status.behindCount,
    ...(status.aheadOfDefaultCount === undefined
      ? {}
      : { aheadOfDefaultCount: status.aheadOfDefaultCount }),
    pr: status.pr,
  };
}

function toLocalStatusPart(status: VcsStatusResult): VcsStatusLocalResult {
  return {
    ...(status.workingFolderSyncsToICloud === undefined
      ? {}
      : { workingFolderSyncsToICloud: status.workingFolderSyncsToICloud }),
    isRepo: status.isRepo,
    ...(status.sourceControlProvider
      ? { sourceControlProvider: status.sourceControlProvider }
      : {}),
    hasPrimaryRemote: status.hasPrimaryRemote,
    isDefaultRef: status.isDefaultRef,
    refName: status.refName,
    hasWorkingTreeChanges: status.hasWorkingTreeChanges,
    workingTree: status.workingTree,
    ...(status.branchChanges ? { branchChanges: status.branchChanges } : {}),
  };
}

export function applyGitStatusStreamEvent(
  current: VcsStatusResult | null,
  event: VcsStatusStreamEvent,
): VcsStatusResult {
  switch (event._tag) {
    case "snapshot":
      return mergeGitStatusParts(event.local, event.remote);
    case "localUpdated":
      return mergeGitStatusParts(event.local, current ? toRemoteStatusPart(current) : null);
    case "filesSaved":
    case "remoteUpdated":
      if (current === null) {
        return mergeGitStatusParts(
          {
            isRepo: true,
            hasPrimaryRemote: false,
            isDefaultRef: false,
            refName: null,
            hasWorkingTreeChanges: false,
            workingTree: { files: [], insertions: 0, deletions: 0 },
          },
          event._tag === "remoteUpdated" ? event.remote : null,
        );
      }
      return event._tag === "filesSaved"
        ? current
        : mergeGitStatusParts(toLocalStatusPart(current), event.remote);
  }
}
