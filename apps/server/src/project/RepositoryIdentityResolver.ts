import type { RepositoryIdentity, SourceControlProviderError } from "@t3tools/contracts";
import {
  detectSourceControlProviderFromGitRemoteUrl,
  normalizeGitRemoteUrl,
} from "@t3tools/shared/git";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import { flow } from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import {
  parseConfiguredRemoteUrls,
  parseRemoteFetchUrls,
  rawUserinfo,
  redactRemoteUrl,
} from "../git/remoteRefs.ts";
import * as ProcessRunner from "../processRunner.ts";
import { mayBeInGitWorkTree } from "../vcs/gitWorkTreeHint.ts";

const DEFAULT_REPOSITORY_IDENTITY_CACHE_CAPACITY = 512;
// Background sweeps resolve every project each minute. A long TTL keeps them
// from spawning git each time. Clone, publish, and PR discovery (after a turn
// and before it saves links) resolve with `refresh: true`.
const DEFAULT_POSITIVE_CACHE_TTL = Duration.minutes(15);
// Short, so a folder that gains a repository or a remote shows up quickly.
const DEFAULT_NEGATIVE_CACHE_TTL = Duration.minutes(1);

export interface RepositoryIdentityResolverOptions {
  readonly cacheCapacity?: number;
  readonly positiveCacheTtl?: Duration.Input;
  readonly negativeCacheTtl?: Duration.Input;
  /**
   * Skip spawning `git` when `cwd` does not exist on disk (e.g. pruned worktrees) or when no
   * `.git` sits in it or above it, so sweeps over plain folders stay off git.
   */
  readonly verifyDirectoryExists?: boolean;
  readonly refine?: (
    identity: RepositoryIdentity,
  ) => Effect.Effect<RepositoryIdentity, SourceControlProviderError>;
}

export class RepositoryIdentityResolver extends Context.Service<
  RepositoryIdentityResolver,
  {
    readonly cached?: Effect.Effect<ReadonlyArray<RepositoryIdentity>>;
    readonly resolve: (
      cwd: string,
      options?: { readonly refresh?: boolean },
    ) => Effect.Effect<RepositoryIdentity | null>;
  }
>()("t3/project/RepositoryIdentityResolver") {}

function pickPrimaryRemote(
  remotes: ReadonlyMap<string, string>,
): { readonly remoteName: string; readonly remoteUrl: string } | null {
  for (const preferredRemoteName of ["upstream", "origin"] as const) {
    const remoteUrl = remotes.get(preferredRemoteName);
    if (remoteUrl) {
      return { remoteName: preferredRemoteName, remoteUrl };
    }
  }

  const [remoteName, remoteUrl] =
    [...remotes.entries()].toSorted(([left], [right]) => left.localeCompare(right))[0] ?? [];
  return remoteName && remoteUrl ? { remoteName, remoteUrl } : null;
}

function repositoryPathOf(canonicalKey: string): string {
  return canonicalKey.split("/").slice(1).join("/");
}

function buildRepositoryOrigin(
  originUrl: string | undefined,
  canonicalKey: string,
): RepositoryIdentity["origin"] {
  if (!originUrl) return undefined;
  const originKey = normalizeGitRemoteUrl(originUrl);
  if (originKey === canonicalKey) return undefined;
  const displayName = repositoryPathOf(originKey);
  return { canonicalKey: originKey, ...(displayName ? { displayName } : {}) };
}

/** Strips embedded credentials from remote URLs before deriving keys or sending them to clients. */
function redactRemoteUrlForIdentity(remoteUrl: string): string {
  if (/^https?:/i.test(remoteUrl)) return redactRemoteUrl(remoteUrl);
  // An SSH address keeps its `git@` login, which is not a secret, while stripping any `:password`
  // and any query/fragment token on scheme-bearing URLs.
  const withoutQueryOrHash = /^[a-z][a-z0-9+.-]*:\/\//i.test(remoteUrl)
    ? remoteUrl.split(/[?#]/)[0]!
    : remoteUrl;
  const userinfo = rawUserinfo(remoteUrl);
  if (userinfo === undefined) return withoutQueryOrHash;
  const colon = userinfo.indexOf(":");
  if (colon === -1) return withoutQueryOrHash;
  const user = userinfo.slice(0, colon);
  return remoteUrl.replace(`${userinfo}@`, user.length > 0 ? `${user}@` : "").split(/[?#]/)[0]!;
}

function buildRepositoryIdentity(input: {
  readonly remoteName: string;
  readonly remoteUrl: string;
  readonly originUrl: string | undefined;
  readonly rootPath: string;
}): RepositoryIdentity {
  const safeRemoteUrl = redactRemoteUrlForIdentity(input.remoteUrl);
  const safeOriginUrl =
    input.originUrl === undefined ? undefined : redactRemoteUrlForIdentity(input.originUrl);
  const canonicalKey = normalizeGitRemoteUrl(safeRemoteUrl);
  const sourceControlProvider = detectSourceControlProviderFromGitRemoteUrl(safeRemoteUrl);
  const repositoryPath = repositoryPathOf(canonicalKey);
  const repositoryPathSegments = repositoryPath.split("/").filter((segment) => segment.length > 0);
  const [owner] = repositoryPathSegments;
  const repositoryName = repositoryPathSegments.at(-1);
  const origin = buildRepositoryOrigin(safeOriginUrl, canonicalKey);

  return {
    canonicalKey,
    locator: {
      source: "git-remote",
      remoteName: input.remoteName,
      remoteUrl: safeRemoteUrl,
    },
    rootPath: input.rootPath,
    ...(repositoryPath ? { displayName: repositoryPath } : {}),
    ...(sourceControlProvider ? { provider: sourceControlProvider.kind } : {}),
    ...(owner ? { owner } : {}),
    ...(repositoryName ? { name: repositoryName } : {}),
    ...(origin ? { origin } : {}),
  };
}

const resolveRepositoryIdentityCacheKey = Effect.fn("RepositoryIdentityResolver.resolveCacheKey")(
  function* (cwd: string, disk?: { fileSystem: FileSystem.FileSystem; path: Path.Path }) {
    if (disk !== undefined) {
      const stat = yield* disk.fileSystem.stat(cwd).pipe(Effect.option);
      if (stat._tag === "None" || stat.value.type !== "Directory") {
        return null;
      }
      const maybeRepository = yield* mayBeInGitWorkTree(cwd).pipe(
        Effect.provideService(FileSystem.FileSystem, disk.fileSystem),
        Effect.provideService(Path.Path, disk.path),
      );
      if (!maybeRepository) return null;
    }
    const processRunner = yield* ProcessRunner.ProcessRunner;

    // git is a real executable on every platform — no cmd.exe shell mode, which
    // would split paths containing spaces during cmd's re-tokenization.
    const topLevelResult = yield* processRunner
      .run({
        command: "git",
        args: ["-C", cwd, "rev-parse", "--show-toplevel"],
        timeoutBehavior: "timedOutResult",
      })
      .pipe(Effect.option);
    if (topLevelResult._tag === "None" || topLevelResult.value.code !== 0) {
      return null;
    }

    const candidate = topLevelResult.value.stdout.trim();
    return candidate.length > 0 ? candidate : null;
  },
);

const resolveRepositoryIdentityFromCacheKey = Effect.fn(
  "RepositoryIdentityResolver.resolveFromCacheKey",
)(function* (
  cacheKey: string,
): Effect.fn.Return<RepositoryIdentity | null, never, ProcessRunner.ProcessRunner> {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const readGit = (args: ReadonlyArray<string>) =>
    processRunner
      .run({ command: "git", args: ["-C", cacheKey, ...args], timeoutBehavior: "timedOutResult" })
      .pipe(Effect.option);
  const config = yield* readGit(["config", "--null", "--get-regexp", "^remote\\..*\\.url$"]);
  const remotes = parseConfiguredRemoteUrls(config._tag === "Some" ? config.value.stdout : "");

  // Keep an explicit forge URL stable across transport mirrors. Let git expand
  // aliases when the configured URL has no recognizable forge of its own.
  const needsExpandedUrl = (url: string) => {
    const provider = detectSourceControlProviderFromGitRemoteUrl(url);
    return !provider || provider.kind === "unknown";
  };
  if (remotes.size === 0 || [...remotes.values()].some(needsExpandedUrl)) {
    const expanded = yield* readGit(["remote", "-v"]);
    if (expanded._tag === "Some" && expanded.value.code === 0) {
      for (const [name, url] of parseRemoteFetchUrls(expanded.value.stdout)) {
        const configured = remotes.get(name);
        if (!configured || needsExpandedUrl(configured)) remotes.set(name, url);
      }
    }
  }
  const remote = pickPrimaryRemote(remotes);
  return remote
    ? buildRepositoryIdentity({ ...remote, originUrl: remotes.get("origin"), rootPath: cacheKey })
    : null;
});

// Pull request reads resolve every project and tracked folder at once, and entries filled
// together expire together; uncapped, that started hundreds of Git processes in one burst.
const GIT_PROCESS_CONCURRENCY = 4;

export const make = Effect.fn("RepositoryIdentityResolver.make")(function* (
  options: RepositoryIdentityResolverOptions = {},
) {
  const unboundedRunner = yield* ProcessRunner.ProcessRunner;
  const gitProcesses = yield* Semaphore.make(GIT_PROCESS_CONCURRENCY);
  const processRunner = ProcessRunner.ProcessRunner.of({
    run: flow(unboundedRunner.run, gitProcesses.withPermits(1)),
  });
  const fileSystem = options.verifyDirectoryExists
    ? Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem))
    : undefined;
  const path = Option.getOrUndefined(yield* Effect.serviceOption(Path.Path));
  const disk = fileSystem && path ? { fileSystem, path } : undefined;
  const cacheCapacity = options.cacheCapacity ?? DEFAULT_REPOSITORY_IDENTITY_CACHE_CAPACITY;
  const refine = options.refine ?? Effect.succeed;
  // Git errors and timeouts resolve to null, so they use the negative TTL like
  // "no repository" or "no remote". Only interrupts and defects skip the cache.
  const timeToLive = (exit: Exit.Exit<unknown>) =>
    Exit.match(exit, {
      onSuccess: (value) =>
        value === null
          ? (options.negativeCacheTtl ?? DEFAULT_NEGATIVE_CACHE_TTL)
          : (options.positiveCacheTtl ?? DEFAULT_POSITIVE_CACHE_TTL),
      onFailure: () => Duration.zero,
    });

  const repositoryRootCache = yield* Cache.makeWith<string, string | null>(
    (cwd) =>
      resolveRepositoryIdentityCacheKey(cwd, disk).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
      ),
    { capacity: cacheCapacity, timeToLive },
  );

  const repositoryIdentityCache = yield* Cache.makeWith<string, RepositoryIdentity | null>(
    (cacheKey) =>
      resolveRepositoryIdentityFromCacheKey(cacheKey).pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, processRunner),
        Effect.filterOrElse(
          (identity): identity is null => identity === null,
          (identity) => refine(identity).pipe(Effect.orElseSucceed(() => identity)),
        ),
      ),
    { capacity: cacheCapacity, timeToLive },
  );

  // Untraced because almost every call is a cache hit. The lookups that spawn
  // git keep their own spans.
  const resolve: RepositoryIdentityResolver["Service"]["resolve"] = Effect.fnUntraced(
    function* (cwd, options) {
      if (options?.refresh) yield* Cache.invalidate(repositoryRootCache, cwd);
      const cacheKey = yield* Cache.get(repositoryRootCache, cwd);
      if (cacheKey === null) return null;
      if (options?.refresh) yield* Cache.invalidate(repositoryIdentityCache, cacheKey);
      return yield* Cache.get(repositoryIdentityCache, cacheKey);
    },
  );

  return RepositoryIdentityResolver.of({
    resolve,
    cached: Cache.values(repositoryIdentityCache).pipe(
      Effect.map((values) =>
        Array.from(values).filter((value): value is RepositoryIdentity => value !== null),
      ),
    ),
  });
});

export const layer = Layer.effect(
  RepositoryIdentityResolver,
  make({ verifyDirectoryExists: true }),
).pipe(Layer.provide(ProcessRunner.layer));
