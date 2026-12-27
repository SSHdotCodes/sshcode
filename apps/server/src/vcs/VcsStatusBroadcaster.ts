import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";
import type {
  BackgroundScope,
  GitManagerServiceError,
  VcsStatusInput,
  VcsStatusLocalResult,
  VcsStatusRemoteResult,
  VcsStatusResult,
  VcsStatusStreamEvent,
  VcsStatusSubscriptionInput,
} from "@t3tools/contracts";
import { DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL } from "@t3tools/contracts";
import { resolveServerBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import { mergeGitStatusParts } from "@t3tools/shared/git";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as GitManager from "../git/GitManager.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SharedRead from "./sharedRead.ts";

const VCS_STATUS_REFRESH_FAILURE_BASE_DELAY = Duration.seconds(30);
const VCS_STATUS_REFRESH_FAILURE_MAX_DELAY = Duration.minutes(15);
/**
 * Each agent's own workspace is a new folder.
 * A dropped status is read again when somebody asks for it.
 */
const MAX_REMEMBERED_FOLDERS = 256;
const MAX_FAILURE_DIAGNOSTIC_VALUES = 8;
const MAX_FAILURE_DIAGNOSTIC_VALUE_LENGTH = 128;

function boundedDiagnosticValue(value: string): string {
  return value.slice(0, MAX_FAILURE_DIAGNOSTIC_VALUE_LENGTH);
}

function diagnosticValueTag(value: unknown): string {
  try {
    if (
      typeof value === "object" &&
      value !== null &&
      "_tag" in value &&
      typeof value._tag === "string"
    ) {
      return boundedDiagnosticValue(value._tag);
    }
    if (value instanceof Error) {
      return boundedDiagnosticValue(value.name);
    }
    return typeof value;
  } catch {
    return "Uninspectable";
  }
}

function diagnosticFailureOperation(value: unknown): string | undefined {
  try {
    if (
      typeof value === "object" &&
      value !== null &&
      "operation" in value &&
      typeof value.operation === "string"
    ) {
      return boundedDiagnosticValue(value.operation);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function addUniqueDiagnosticValue(values: Array<string>, value: string | undefined): void {
  if (
    value !== undefined &&
    values.length < MAX_FAILURE_DIAGNOSTIC_VALUES &&
    !values.includes(value)
  ) {
    values.push(value);
  }
}

export function remoteRefreshFailureDiagnostics(cause: Cause.Cause<unknown>) {
  const failureTags: Array<string> = [];
  const failureOperations: Array<string> = [];
  const defectTags: Array<string> = [];
  let failureCount = 0;
  let defectCount = 0;
  let interruptionCount = 0;

  for (const reason of cause.reasons) {
    if (Cause.isFailReason(reason)) {
      failureCount += 1;
      addUniqueDiagnosticValue(failureTags, diagnosticValueTag(reason.error));
      addUniqueDiagnosticValue(failureOperations, diagnosticFailureOperation(reason.error));
      continue;
    }
    if (Cause.isDieReason(reason)) {
      defectCount += 1;
      addUniqueDiagnosticValue(defectTags, diagnosticValueTag(reason.defect));
      continue;
    }
    interruptionCount += 1;
  }

  return {
    reasonCount: cause.reasons.length,
    failureCount,
    failureTags,
    failureOperations,
    defectCount,
    defectTags,
    interruptionCount,
  };
}

interface CachedValue<T> {
  readonly fingerprint: string;
  readonly value: T;
  readonly loadedAtMs: number;
}

interface CachedLocalStatus extends CachedValue<VcsStatusLocalResult> {
  /** Which read it comes from, counted as the reads began. */
  readonly read: number;
}

interface CachedVcsStatus {
  readonly local: CachedLocalStatus;
  readonly remote: CachedValue<VcsStatusRemoteResult | null> | null;
}

interface ActiveRemotePoller {
  readonly fiber: Fiber.Fiber<void, never>;
  readonly subscriberCount: number;
  readonly demandCwds: Ref.Ref<ReadonlyMap<string, number>>;
}

export class VcsAutomaticFetchInterval extends Context.Reference<Effect.Effect<Duration.Duration>>(
  "t3/vcs/VcsAutomaticFetchInterval",
  { defaultValue: () => Effect.succeed(DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL) },
) {}

export const layerAutomaticFetchInterval = Layer.effect(
  VcsAutomaticFetchInterval,
  Effect.gen(function* () {
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    return serverSettings.getSettings.pipe(
      Effect.map(
        (settings) => resolveServerBackgroundActivitySettings(settings).automaticGitFetchInterval,
      ),
      Effect.orElseSucceed(() => DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL),
    );
  }),
);

export class VcsAutoPullPolicy extends Context.Reference<{
  readonly isEnabled: (cwd: string) => Effect.Effect<boolean, never>;
}>("t3/vcs/VcsAutoPullPolicy", {
  defaultValue: () => ({ isEnabled: () => Effect.succeed(false) }),
}) {}

export const layerAutoPullPolicy = Layer.effect(
  VcsAutoPullPolicy,
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    return {
      isEnabled: Effect.fn("VcsAutoPullPolicy.isEnabled")(
        function* (cwd: string) {
          const project = yield* projects.findActiveByWorkspaceRoot(cwd);
          if (project._tag === "None") return false;
          const settings = yield* serverSettings.getSettings;
          return resolveProjectSettings(settings, project.value.projectId).settings.defaultAutoPull;
        },
        Effect.orElseSucceed(() => false),
      ),
    };
  }),
);

export function remoteRefreshFailureDelay(
  consecutiveFailures: number,
  configuredInterval: Duration.Duration,
) {
  const exponent = Math.max(0, consecutiveFailures - 1);
  const backoffMs =
    Duration.toMillis(VCS_STATUS_REFRESH_FAILURE_BASE_DELAY) * Math.pow(2, exponent);
  const cappedBackoff = Duration.min(
    Duration.millis(backoffMs),
    VCS_STATUS_REFRESH_FAILURE_MAX_DELAY,
  );
  return Duration.max(configuredInterval, cappedBackoff);
}

export class VcsStatusBroadcaster extends Context.Service<
  VcsStatusBroadcaster,
  {
    readonly getStatus: (
      input: VcsStatusInput,
    ) => Effect.Effect<VcsStatusResult, GitManagerServiceError>;
    readonly checkVisible: (scopes: ReadonlyArray<BackgroundScope>) => Effect.Effect<void>;
    readonly refreshLocalStatus: (
      cwd: string,
      options?: { readonly filesSaved: boolean },
    ) => Effect.Effect<VcsStatusLocalResult, GitManagerServiceError>;
    /** Invalidate after background work. Only read Git for an active viewer or read. */
    readonly refreshLocalStatusIfLoaded: (
      cwd: string,
    ) => Effect.Effect<VcsStatusLocalResult | null, GitManagerServiceError>;
    readonly refreshStatus: (cwd: string) => Effect.Effect<VcsStatusResult, GitManagerServiceError>;
    /**
     * Publish the branch a switch landed on without waiting for the fetch and PR lookup of
     * `refreshStatus`. What was known about the previous branch's remote is dropped.
     */
    readonly publishSwitchedRef: (cwd: string) => Effect.Effect<void, GitManagerServiceError>;
    /**
     * Refresh a loaded cwd after a turn if background policy allows it.
     * GitManager retries missing PRs for the current branch and keeps known
     * PRs and failed lookup backoff cached. This does not fetch Git remotes.
     */
    readonly refreshPullRequestStatus: (
      cwd: string,
    ) => Effect.Effect<VcsStatusRemoteResult | null, GitManagerServiceError>;
    readonly streamStatus: (
      input: VcsStatusSubscriptionInput,
    ) => Stream.Stream<VcsStatusStreamEvent, GitManagerServiceError>;
  }
>()("t3/vcs/VcsStatusBroadcaster") {}

function fingerprintStatusPart(status: unknown): string {
  return JSON.stringify(status);
}

const normalizeCwd = (cwd: string) =>
  Effect.service(FileSystem.FileSystem).pipe(
    Effect.flatMap((fs) => fs.realPath(cwd)),
    Effect.orElseSucceed(() => cwd),
  );

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const automaticFetchInterval = yield* VcsAutomaticFetchInterval;
  const autoPullPolicy = yield* VcsAutoPullPolicy;
  const workflow = yield* GitWorkflowService.GitWorkflowService;
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const fs = yield* FileSystem.FileSystem;
  type CwdChannel = { readonly pubsub: PubSub.PubSub<VcsStatusStreamEvent>; subscribers: number };
  const channelLocks = yield* KeyedLock.make<string>();
  const subscribeForCwd = (cwd: string) =>
    Effect.acquireRelease(
      channelLocks.withLock(
        cwd,
        Effect.gen(function* () {
          let entry = changesPubSubs.get(cwd);
          if (entry === undefined) {
            entry = { pubsub: yield* PubSub.unbounded<VcsStatusStreamEvent>(), subscribers: 0 };
            changesPubSubs.set(cwd, entry);
          }
          entry.subscribers += 1;
          return entry;
        }),
      ),
      (entry) =>
        Effect.suspend(() => {
          entry.subscribers -= 1;
          if (entry.subscribers !== 0) return Effect.void;
          if (changesPubSubs.get(cwd) === entry) changesPubSubs.delete(cwd);
          return PubSub.shutdown(entry.pubsub);
        }),
    ).pipe(Effect.flatMap(({ pubsub }) => PubSub.subscribe(pubsub)));
  const changesPubSubs = new Map<string, CwdChannel>();
  const broadcasterScope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
    Scope.close(scope, Exit.void),
  );
  yield* Effect.addFinalizer(() =>
    Effect.forEach([...changesPubSubs.values()], ({ pubsub }) => PubSub.shutdown(pubsub), {
      discard: true,
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          changesPubSubs.clear();
        }),
      ),
    ),
  );
  const cache = new Map<string, CachedVcsStatus>();
  // One permit per cwd for remote reads that write the cache. Without it a
  // periodic poll that started before `gh pr create` can finish after the
  // turn-end refresh and overwrite the fresh PR with its stale `pr: null`.
  const remoteWriteLocks = yield* KeyedLock.make<string>();
  // A first read may still be in flight when a turn ends. It needs the same refresh as a
  // cached folder, or the older read can fill the cache after the invalidation.
  const inUse = new Map<string, number>();
  const retain = (cwd: string) =>
    Effect.sync(() => {
      inUse.set(cwd, (inUse.get(cwd) ?? 0) + 1);
    });
  const release = (cwd: string) =>
    Effect.sync(() => {
      const remaining = (inUse.get(cwd) ?? 1) - 1;
      if (remaining === 0) inUse.delete(cwd);
      else inUse.set(cwd, remaining);
    });
  const whileReading = <A, E, R>(cwd: string, effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      retain(cwd),
      () => effect,
      () => release(cwd),
    );

  const withRemoteWriteLock = <A, E, R>(cwd: string, effect: Effect.Effect<A, E, R>) =>
    whileReading(cwd, remoteWriteLocks.withLock(cwd, effect));
  const pollersRef = yield* SynchronizedRef.make(new Map<string, ActiveRemotePoller>());

  const withFileSystem = Effect.provideService(FileSystem.FileSystem, fs);

  // Git reads share a real path, but a window reports demand under the path it opened.
  const shouldRefreshRemote = Effect.fnUntraced(function* (cwd: string, fallback = cwd) {
    const poller = (yield* SynchronizedRef.get(pollersRef)).get(cwd);
    const paths = poller ? (yield* Ref.get(poller.demandCwds)).keys() : [fallback];
    for (const path of paths) {
      if (yield* backgroundPolicy.shouldRunScopeWork({ type: "vcs-status", cwd: path }))
        return true;
    }
    return false;
  });

  let localReads = 0;
  const readLocal = Effect.fnUntraced(function* (cwd: string, invalidate = true) {
    const read = ++localReads;
    if (invalidate) yield* workflow.invalidateLocalStatus(cwd);
    const value = yield* workflow.localStatus({ cwd });
    return {
      read,
      value,
      loadedAtMs: yield* Clock.currentTimeMillis,
      fingerprint: fingerprintStatusPart(value),
    };
  });

  // Local reads can overlap a fetch or one another. Order by when each read began.
  const newest = (cwd: string, read: CachedLocalStatus) => {
    const current = cache.get(cwd)?.local;
    return current && current.read > read.read ? current : read;
  };

  // Commit and publish without yielding. A local-only update can keep a remote answer only
  // on the same branch. A switch must replace both halves in one event, even without a PR.
  const save = Effect.fnUntraced(function* (
    cwd: string,
    read: CachedLocalStatus,
    result?: GitManager.GitRemoteStatus | null,
    mode: "snapshot" | "parts" = "parts",
  ) {
    const loadedAtMs = yield* Clock.currentTimeMillis;
    const previous = cache.get(cwd);
    const local = newest(cwd, read);
    const switched =
      previous !== undefined &&
      (previous.local.value.refName !== local.value.refName ||
        previous.local.value.isRepo !== local.value.isRepo);
    let remote = switched ? null : (previous?.remote ?? null);
    if (result !== undefined) {
      const value = result?.status ?? null;
      remote = GitManager.matchesLocalBranch(local.value, result)
        ? { value, fingerprint: fingerprintStatusPart(value), loadedAtMs }
        : null;
    }
    const next = { local, remote };
    cache.delete(cwd);
    cache.set(cwd, next);
    for (const key of cache.keys()) {
      if (cache.size <= MAX_REMEMBERED_FOLDERS || key === cwd) break;
      if (!inUse.has(key)) cache.delete(key);
    }

    const channel = changesPubSubs.get(cwd);
    if (channel) {
      const localChanged = previous?.local.fingerprint !== local.fingerprint;
      const remoteChanged = previous?.remote?.fingerprint !== remote?.fingerprint;
      if (mode === "snapshot" || switched) {
        if (localChanged || remoteChanged)
          PubSub.publishUnsafe(channel.pubsub, {
            _tag: "snapshot",
            local: local.value,
            remote: remote?.value ?? null,
          });
      } else {
        if (localChanged)
          PubSub.publishUnsafe(channel.pubsub, { _tag: "localUpdated", local: local.value });
        if (remoteChanged)
          PubSub.publishUnsafe(channel.pubsub, {
            _tag: "remoteUpdated",
            remote: remote?.value ?? null,
          });
      }
    }
    return next;
  });

  const combined = ({ local, remote }: CachedVcsStatus) =>
    mergeGitStatusParts(local.value, remote?.value ?? null);

  const pair = Effect.fn("VcsStatusBroadcaster.pair")(function* (
    cwd: string,
    result: GitManager.GitRemoteStatus | null,
    options: {
      readonly initial?: CachedLocalStatus;
      readonly refresh?: boolean;
      /** The paths whose auto-pull setting applies after an upstream fetch. */
      readonly fetchedFor?: ReadonlyArray<string>;
    } = {},
  ) {
    const previous = cache.get(cwd);
    const remote = result?.status;
    const old = previous?.remote?.value;
    // A fetch can move the base for the Changes totals without a local edit.
    const recount =
      options.fetchedFor &&
      remote &&
      (!old ||
        old.aheadCount !== remote.aheadCount ||
        old.behindCount !== remote.behindCount ||
        old.aheadOfDefaultCount !== remote.aheadOfDefaultCount);
    const pull =
      options.fetchedFor &&
      remote?.hasUpstream &&
      remote.behindCount > 0 &&
      remote.aheadCount === 0 &&
      (yield* Effect.forEach(options.fetchedFor, autoPullPolicy.isEnabled, {
        concurrency: "unbounded",
      })).some(Boolean);

    let local = options.initial ? newest(cwd, options.initial) : cache.get(cwd)?.local;
    if (
      options.refresh ||
      recount ||
      pull ||
      !local ||
      !GitManager.matchesLocalBranch(local.value, result)
    ) {
      local = newest(cwd, yield* readLocal(cwd));
    }
    if (
      pull &&
      result?.branch &&
      GitManager.matchesLocalBranch(local.value, result) &&
      local.value.isDefaultRef &&
      !local.value.hasWorkingTreeChanges
    ) {
      const pulled = yield* workflow
        .pullCurrentBranch(cwd, result.branch)
        .pipe(
          Effect.catch(() =>
            Effect.logWarning("Automatic project pull failed", { cwd }).pipe(Effect.as(null)),
          ),
        );
      if (pulled) {
        yield* workflow.invalidateStatus(cwd);
        result = yield* workflow.remoteStatus({ cwd }, { refreshUpstream: false });
      }
      // A branch change can also be what stopped the pull.
      local = yield* readLocal(cwd);
    }

    return yield* save(
      cwd,
      local,
      result,
      options.refresh || options.initial ? "snapshot" : "parts",
    );
  });

  // Under the remote lock. A later checkout may need its own lookup, but don't loop if
  // Git keeps disagreeing about a single checkout. Never fetch or pull on a retry.
  const fillMissing = Effect.fnUntraced(function* (
    cwd: string,
    current: CachedVcsStatus,
    fallback = cwd,
  ) {
    while (
      !current.remote &&
      current.local.value.isRepo &&
      (yield* shouldRefreshRemote(cwd, fallback))
    ) {
      const branch = current.local.value.refName;
      yield* workflow.invalidateRemoteStatus(cwd);
      const result = yield* workflow.remoteStatus({ cwd }, { refreshUpstream: false });
      current = yield* pair(cwd, result);
      if (branch === current.local.value.refName) break;
    }
    return current;
  });

  const requestRemote = (cwd: string) =>
    withRemoteWriteLock(
      cwd,
      Effect.gen(function* () {
        // A poll or another queued read may already have filled the missing half.
        const current = cache.get(cwd);
        if (current) yield* fillMissing(cwd, current);
      }),
    ).pipe(Effect.ignore({ log: true }), Effect.forkIn(broadcasterScope), Effect.asVoid);

  const getStatus: VcsStatusBroadcaster["Service"]["getStatus"] = Effect.fn(
    "VcsStatusBroadcaster.getStatus",
  )(function* (input) {
    const cwd = yield* withFileSystem(normalizeCwd(input.cwd));
    const cached = cache.get(cwd);
    if (cached?.remote) return combined(cached);
    return yield* withRemoteWriteLock(
      cwd,
      Effect.gen(function* () {
        const current = cache.get(cwd);
        if (current?.remote) return combined(current);
        const refreshUpstream = !Duration.isZero(yield* automaticFetchInterval);
        const [local, remote] = yield* Effect.all(
          [
            current ? Effect.succeed(current.local) : readLocal(cwd, false),
            workflow.remoteStatus({ cwd }, { refreshUpstream }),
          ],
          { concurrency: "unbounded" },
        );
        const saved = yield* pair(cwd, remote, { initial: local });
        return combined(yield* fillMissing(cwd, saved, input.cwd));
      }),
    );
  });

  const refreshLocal = Effect.fnUntraced(function* (cwd: string, invalidate = true) {
    const local = yield* readLocal(cwd, invalidate);
    const previous = cache.get(cwd);
    const saved = yield* save(cwd, local);
    if (
      !saved.remote &&
      changesPubSubs.has(cwd) &&
      (previous?.remote || (yield* SynchronizedRef.get(pollersRef)).has(cwd))
    ) {
      yield* requestRemote(cwd);
    }
    return saved.local.value;
  });
  // Turns ending in the same open folder can share a read, which takes about eight Git commands.
  const shareLocalRefresh = yield* SharedRead.make<VcsStatusLocalResult, GitManagerServiceError>();
  const refreshLocalStatusCore = (cwd: string) =>
    whileReading(cwd, shareLocalRefresh(cwd, refreshLocal(cwd)));

  const refreshLocalStatus: VcsStatusBroadcaster["Service"]["refreshLocalStatus"] = Effect.fn(
    "VcsStatusBroadcaster.refreshLocalStatus",
  )(function* (rawCwd, options) {
    const cwd = yield* withFileSystem(normalizeCwd(rawCwd));
    const before = cache.get(cwd)?.local.fingerprint;
    const local = yield* refreshLocalStatusCore(cwd);
    // Replacing a word can leave Git's counts identical. A window reading the diff
    // still needs to hear of that save, without sending the entire file list again.
    if (
      options?.filesSaved &&
      local.hasWorkingTreeChanges &&
      before === cache.get(cwd)?.local.fingerprint
    ) {
      const channel = changesPubSubs.get(cwd);
      if (channel) PubSub.publishUnsafe(channel.pubsub, { _tag: "filesSaved" });
    }
    return local;
  });

  const refreshLocalStatusIfLoaded: VcsStatusBroadcaster["Service"]["refreshLocalStatusIfLoaded"] =
    Effect.fn("VcsStatusBroadcaster.refreshLocalStatusIfLoaded")(function* (rawCwd) {
      const cwd = yield* withFileSystem(normalizeCwd(rawCwd));
      if (!inUse.has(cwd)) {
        yield* workflow.invalidateLocalStatus(cwd);
        if (cache.get(cwd)?.remote) yield* workflow.invalidateRemoteStatus(cwd);
        // A first reader during invalidation may have seen the old status.
        if (!inUse.has(cwd)) {
          cache.delete(cwd);
          return null;
        }
      }
      return yield* refreshLocalStatusCore(cwd);
    });

  const refreshRemoteStatus = Effect.fn("VcsStatusBroadcaster.refreshRemoteStatus")(function* (
    cwd: string,
    options: { readonly refreshUpstream: boolean; readonly policyCwds: ReadonlyArray<string> },
  ) {
    return yield* withRemoteWriteLock(
      cwd,
      Effect.gen(function* () {
        if (options.refreshUpstream) yield* workflow.invalidateRemoteStatus(cwd);
        const result = yield* workflow.remoteStatus({ cwd }, options);
        const saved = yield* pair(
          cwd,
          result,
          options.refreshUpstream ? { fetchedFor: options.policyCwds } : {},
        );
        yield* fillMissing(cwd, saved);
      }),
    );
  });

  const publishSwitchedRef: VcsStatusBroadcaster["Service"]["publishSwitchedRef"] = Effect.fn(
    "VcsStatusBroadcaster.publishSwitchedRef",
  )(function* (rawCwd) {
    const cwd = yield* withFileSystem(normalizeCwd(rawCwd));
    // The switch handler follows this immediately with a full refresh.
    yield* whileReading(
      cwd,
      readLocal(cwd).pipe(Effect.flatMap((local) => save(cwd, local, undefined, "snapshot"))),
    );
  });

  const shareRefresh = yield* SharedRead.make<VcsStatusResult, GitManagerServiceError>();
  const refreshStatus: VcsStatusBroadcaster["Service"]["refreshStatus"] = Effect.fn(
    "VcsStatusBroadcaster.refreshStatus",
  )(function* (rawCwd) {
    const cwd = yield* withFileSystem(normalizeCwd(rawCwd));
    const refresh = withRemoteWriteLock(
      cwd,
      Effect.gen(function* () {
        const refreshUpstream = !Duration.isZero(yield* automaticFetchInterval);
        // Explicit refreshes also bypass GitManager's slow PR cache.
        yield* workflow.invalidateStatus(cwd);
        const result = yield* workflow.remoteStatus({ cwd }, { refreshUpstream });
        const saved = yield* pair(cwd, result, {
          refresh: true,
          ...(refreshUpstream ? { fetchedFor: [rawCwd] } : {}),
        });
        return combined(yield* fillMissing(cwd, saved, rawCwd));
      }),
    );
    return yield* shareRefresh(`${cwd}\0${rawCwd}`, refresh);
  });

  const sharePullRequestRefresh = yield* SharedRead.make<
    VcsStatusRemoteResult | null,
    GitManagerServiceError
  >();
  const refreshPullRequestStatus: VcsStatusBroadcaster["Service"]["refreshPullRequestStatus"] =
    Effect.fn("VcsStatusBroadcaster.refreshPullRequestStatus")(function* (rawCwd) {
      const cwd = yield* withFileSystem(normalizeCwd(rawCwd));
      const refresh = withRemoteWriteLock(
        cwd,
        Effect.gen(function* () {
          if (!cache.get(cwd)?.local.value.isRepo || !(yield* shouldRefreshRemote(cwd, rawCwd)))
            return null;
          const result = yield* workflow.remoteStatus(
            { cwd },
            { refreshUpstream: false, refreshMissingPullRequest: true },
          );
          const saved = yield* pair(cwd, result);
          return (yield* fillMissing(cwd, saved, rawCwd)).remote?.value ?? null;
        }),
      );
      return yield* sharePullRequestRefresh(`${cwd}\0${rawCwd}`, refresh);
    });

  const currentPollInterval = automaticFetchInterval.pipe(
    Effect.map((configured) =>
      Duration.isZero(configured) ? DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL : configured,
    ),
  );

  const makeRemoteRefreshLoop = (
    cwd: string,
    demandCwdsRef: Ref.Ref<ReadonlyMap<string, number>>,
    loadedAtMs: number | null,
  ) => {
    return Effect.gen(function* () {
      const consecutiveFailuresRef = yield* Ref.make(0);
      // The polls go on as if someone had followed all along, so a chat that comes back on
      // screen is brought up to date at once.
      const pollInterval = yield* currentPollInterval;
      const untilNextPoll =
        loadedAtMs === null
          ? 0
          : loadedAtMs + Duration.toMillis(pollInterval) - (yield* Clock.currentTimeMillis);
      const needsInitialRefreshRef = yield* Ref.make(untilNextPoll <= 0);
      const refreshRemoteStatusIfEnabled = Effect.gen(function* () {
        const configuredInterval = yield* automaticFetchInterval;
        const activeInterval = Duration.isZero(configuredInterval)
          ? DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL
          : configuredInterval;
        const needsInitialRefresh = yield* Ref.get(needsInitialRefreshRef);
        if (Duration.isZero(configuredInterval) && !needsInitialRefresh) {
          return activeInterval;
        }

        const demandCwds = yield* Ref.get(demandCwdsRef);
        const shouldRun =
          needsInitialRefresh ||
          (yield* Effect.forEach(
            [...demandCwds.keys()],
            (demandCwd) =>
              backgroundPolicy.shouldRunScopeWork({
                type: "vcs-status",
                cwd: demandCwd,
              }),
            { concurrency: "unbounded" },
          )).some(Boolean);
        if (!shouldRun) {
          return activeInterval;
        }

        const exit = yield* refreshRemoteStatus(cwd, {
          refreshUpstream: !Duration.isZero(configuredInterval),
          policyCwds: [...demandCwds.keys()],
        }).pipe(Effect.exit);
        if (Exit.isSuccess(exit)) {
          yield* Ref.set(needsInitialRefreshRef, false);
          yield* Ref.set(consecutiveFailuresRef, 0);
          return activeInterval;
        }

        const interruptionReasons = exit.cause.reasons.filter(Cause.isInterruptReason);
        if (interruptionReasons.length > 0) {
          return yield* Effect.failCause(Cause.fromReasons<never>(interruptionReasons));
        }

        const consecutiveFailures = yield* Ref.updateAndGet(
          consecutiveFailuresRef,
          (count) => count + 1,
        );
        const nextDelay = remoteRefreshFailureDelay(consecutiveFailures, activeInterval);
        yield* Effect.logWarning("VCS remote status refresh failed", {
          cwdLength: cwd.length,
          ...remoteRefreshFailureDiagnostics(exit.cause),
          consecutiveFailures,
          nextDelayMs: Duration.toMillis(nextDelay),
        });
        return nextDelay;
      });

      if (untilNextPoll > 0) yield* Effect.sleep(Duration.millis(untilNextPoll));

      return yield* refreshRemoteStatusIfEnabled.pipe(
        Effect.repeat(
          Schedule.identity<Duration.Duration>().pipe(
            Schedule.addDelay(({ output: delay }) => Effect.succeed(delay)),
          ),
        ),
        Effect.asVoid,
      );
    });
  };

  const retainRemotePoller = Effect.fn("VcsStatusBroadcaster.retainRemotePoller")(function* (
    cwd: string,
    demandCwd: string,
    loadedAtMs: number | null,
  ) {
    yield* SynchronizedRef.modifyEffect(pollersRef, (activePollers) => {
      const existing = activePollers.get(cwd);
      if (existing) {
        return Ref.update(existing.demandCwds, (demandCwds) => {
          const next = new Map(demandCwds);
          next.set(demandCwd, (next.get(demandCwd) ?? 0) + 1);
          return next;
        }).pipe(
          Effect.map(() => {
            const nextPollers = new Map(activePollers);
            nextPollers.set(cwd, {
              ...existing,
              subscriberCount: existing.subscriberCount + 1,
            });
            return [undefined, nextPollers] as const;
          }),
        );
      }

      return Ref.make<ReadonlyMap<string, number>>(new Map([[demandCwd, 1]])).pipe(
        Effect.flatMap((demandCwds) =>
          makeRemoteRefreshLoop(cwd, demandCwds, loadedAtMs).pipe(
            Effect.forkIn(broadcasterScope),
            Effect.map((fiber) => {
              const nextPollers = new Map(activePollers);
              nextPollers.set(cwd, {
                fiber,
                subscriberCount: 1,
                demandCwds,
              });
              return [undefined, nextPollers] as const;
            }),
          ),
        ),
      );
    });
  });

  const releaseRemotePoller = Effect.fn("VcsStatusBroadcaster.releaseRemotePoller")(function* (
    cwd: string,
    demandCwd: string,
  ) {
    const pollerToInterrupt = yield* SynchronizedRef.modifyEffect(pollersRef, (activePollers) => {
      const existing = activePollers.get(cwd);
      if (!existing) {
        return Effect.succeed([null, activePollers] as const);
      }

      if (existing.subscriberCount > 1) {
        return Ref.update(existing.demandCwds, (demandCwds) => {
          const nextDemandCwds = new Map(demandCwds);
          const count = nextDemandCwds.get(demandCwd) ?? 0;
          if (count <= 1) {
            nextDemandCwds.delete(demandCwd);
          } else {
            nextDemandCwds.set(demandCwd, count - 1);
          }
          return nextDemandCwds;
        }).pipe(
          Effect.as([
            null,
            new Map(activePollers).set(cwd, {
              ...existing,
              subscriberCount: existing.subscriberCount - 1,
            }),
          ] as const),
        );
      }

      return Effect.succeed([
        existing.fiber,
        new Map([...activePollers].filter(([activeCwd]) => activeCwd !== cwd)),
      ] as const);
    });

    if (pollerToInterrupt) {
      yield* Fiber.interrupt(pollerToInterrupt).pipe(Effect.ignore);
    }
  });

  // No timers or new subscriptions. Only recheck a checkout the window actually follows,
  // and reuse a recent read (a turn ending, terminal command, save or explicit refresh).
  const checkVisible: VcsStatusBroadcaster["Service"]["checkVisible"] = Effect.fnUntraced(
    function* (scopes) {
      const visible = new Set(
        scopes.flatMap((scope) => (scope.type === "vcs-status" ? [scope.cwd] : [])),
      );
      if (visible.size === 0) return;
      const now = yield* Clock.currentTimeMillis;
      for (const [cwd, poller] of yield* SynchronizedRef.get(pollersRef)) {
        const demand = yield* Ref.get(poller.demandCwds);
        const shown = [...demand.keys()].find((path) => visible.has(path));
        if (!shown) continue;
        const cached = cache.get(cwd);
        const last = cached?.local.loadedAtMs;
        if (last !== undefined && now >= last && now - last < 20_000) {
          if (!cached?.remote) yield* requestRemote(cwd);
          continue;
        }
        if (!(yield* backgroundPolicy.shouldRunScopeWork({ type: "vcs-status", cwd: shown })))
          continue;
        yield* refreshLocalStatusCore(cwd).pipe(
          Effect.ignore({ log: true }),
          Effect.forkIn(broadcasterScope),
        );
      }
    },
  );

  const streamStatus: VcsStatusBroadcaster["Service"]["streamStatus"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const cwd = yield* withFileSystem(normalizeCwd(input.cwd));
        yield* Effect.acquireRelease(retain(cwd), () => release(cwd));
        // Finish a cold read before subscribing. Otherwise a second window can queue
        // remote-only events for a newer branch behind this window's older first snapshot.
        if (!cache.has(cwd)) yield* refreshLocal(cwd, false);
        const subscription = yield* subscribeForCwd(cwd);
        const cachedStatus = cache.get(cwd)!;
        if (input.includeRemote !== false) {
          // Nothing tells of an edit made outside the app while nobody had the chat open.
          const localAgeMs = (yield* Clock.currentTimeMillis) - cachedStatus.local.loadedAtMs;
          if (localAgeMs >= Duration.toMillis(yield* currentPollInterval)) {
            yield* refreshLocalStatusCore(cwd).pipe(
              Effect.ignore({ log: true }),
              Effect.forkIn(broadcasterScope),
            );
          }
          yield* retainRemotePoller(cwd, input.cwd, cachedStatus.remote?.loadedAtMs ?? null);
        }
        return Stream.concat(
          Stream.make({
            _tag: "snapshot" as const,
            local: cachedStatus.local.value,
            remote: cachedStatus.remote?.value ?? null,
          }),
          Stream.fromSubscription(subscription).pipe(
            Stream.filter(
              (event) => event._tag !== "filesSaved" || input.includeFileSaves === true,
            ),
          ),
        ).pipe(
          Stream.ensuring(
            input.includeRemote === false
              ? Effect.void
              : releaseRemotePoller(cwd, input.cwd).pipe(Effect.ignore, Effect.asVoid),
          ),
        );
      }),
    );

  return VcsStatusBroadcaster.of({
    getStatus,
    checkVisible,
    refreshLocalStatus,
    refreshLocalStatusIfLoaded,
    refreshStatus,
    publishSwitchedRef,
    refreshPullRequestStatus,
    streamStatus,
  });
});

export const layer = Layer.effect(VcsStatusBroadcaster, make);
