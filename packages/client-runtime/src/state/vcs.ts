import {
  type EnvironmentId,
  type VcsListRefsInput,
  type VcsListRefsResult,
  type VcsStatusResult,
  WS_METHODS,
} from "@t3tools/contracts";
import { applyGitStatusStreamEvent } from "@t3tools/shared/git";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";

import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  createEnvironmentSubscriptionAtomFamily,
  setAtomWhileHidden,
} from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import * as Persistence from "../platform/persistence.ts";
import { request, subscribe, type EnvironmentRpcInput } from "../rpc/client.ts";
import { followStreamInEnvironment } from "./runtime.ts";
import { vcsCommandConcurrency, vcsCommandScheduler } from "./vcsCommandScheduler.ts";
import {
  invalidateCachedVcsRefs,
  invalidateVcsRefsAndFiles,
  vcsGitChangesAtom,
  vcsRefsCacheStateAtom,
  withVcsRefsPersistenceLock,
} from "./vcsRefInvalidation.ts";

const OFFLINE_BRANCH_LIST_LIMIT = 100;
const VCS_REFS_IDLE_TTL_MS = 30_000;
// Rows keep the last status they rendered, so the live stream only needs a
// short grace period when virtualization or scrolling releases its consumer.
const VCS_STATUS_IDLE_TTL_MS = 10_000;
/**
 * How long the full feed stays after its last reader left. A chat that goes behind a page lets go
 * of it and takes it again in the same moment, and each new full feed makes the server look at the
 * remote again.
 */
const VCS_STATUS_FULL_LINGER = Duration.seconds(5);
const VCS_REFS_RETRY_SCHEDULE = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.seconds(30))),
  ),
);

function canUseVcsRefsCache(input: VcsListRefsInput): boolean {
  return (
    input.query === undefined &&
    input.cursor === undefined &&
    input.includeMatchingRemoteRefs === undefined &&
    input.refKind === undefined &&
    input.limit === OFFLINE_BRANCH_LIST_LIMIT
  );
}

export const commitVcsRefsRefresh = Effect.fn("CachedVcsRefsState.commitRefresh")(function* (
  registry: AtomRegistry.AtomRegistry,
  cache: Persistence.EnvironmentCacheStore["Service"],
  input: {
    readonly environmentId: EnvironmentId;
    readonly cwd: string;
    readonly refs: VcsListRefsResult;
    readonly expectedRevision: number;
    readonly persist: boolean;
  },
) {
  return yield* withVcsRefsPersistenceLock(
    input.environmentId,
    Effect.gen(function* () {
      const stateAtom = vcsRefsCacheStateAtom({ environmentId: input.environmentId });
      const state = registry.get(stateAtom);
      if (state.revision !== input.expectedRevision) {
        return false;
      }
      let persistedCacheReadable = state.persistedCacheReadable;
      if (input.persist) {
        if (!persistedCacheReadable) {
          persistedCacheReadable = yield* cache.clearVcsRefs(input.environmentId).pipe(
            Effect.as(true),
            Effect.catch((error) =>
              Effect.logWarning("Could not recover invalidated cached Git refs.").pipe(
                Effect.annotateLogs({
                  environmentId: input.environmentId,
                  cwd: input.cwd,
                  ...safeErrorLogAttributes(error),
                }),
                Effect.as(false),
              ),
            ),
          );
        }
        yield* cache.saveVcsRefs(input.environmentId, input.cwd, input.refs).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not persist cached Git refs.").pipe(
              Effect.annotateLogs({
                environmentId: input.environmentId,
                cwd: input.cwd,
                ...safeErrorLogAttributes(error),
              }),
            ),
          ),
        );
        if (persistedCacheReadable !== state.persistedCacheReadable) {
          registry.update(stateAtom, (current) =>
            current.revision === input.expectedRevision
              ? { ...current, persistedCacheReadable }
              : current,
          );
        }
      }
      return true;
    }),
  );
});

/**
 * Retains the last unfiltered branch-list response for the new-task picker.
 * Filtered or paginated lists intentionally stay live-only: treating a
 * partial result as a complete offline list would make branch selection
 * misleading.
 */
export const makeCachedVcsRefsChanges = Effect.fn("CachedVcsRefsState.makeChanges")(function* (
  input: VcsListRefsInput,
  expectedRevision?: number,
  registry?: AtomRegistry.AtomRegistry,
  persistedCacheReadable = true,
) {
  const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
  const cache = yield* Persistence.EnvironmentCacheStore;
  const environmentId = supervisor.target.environmentId;
  const useCache = canUseVcsRefsCache(input);
  const cached =
    useCache && persistedCacheReadable
      ? yield* cache.loadVcsRefs(environmentId, input.cwd).pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not load cached Git refs.").pipe(
              Effect.annotateLogs({
                environmentId,
                cwd: input.cwd,
                ...safeErrorLogAttributes(error),
              }),
              Effect.as(Option.none<VcsListRefsResult>()),
            ),
          ),
        )
      : Option.none<VcsListRefsResult>();
  const refresh = Effect.fn("CachedVcsRefsState.refresh")(function* () {
    const refs = yield* request(WS_METHODS.vcsListRefs, input).pipe(
      Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    );
    const persist = cache.saveVcsRefs(environmentId, input.cwd, refs).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not persist cached Git refs.").pipe(
          Effect.annotateLogs({
            environmentId,
            cwd: input.cwd,
            ...safeErrorLogAttributes(error),
          }),
        ),
      ),
    );
    if (expectedRevision === undefined || registry === undefined) {
      if (useCache) yield* persist;
      return Option.some(refs);
    }
    const committed = yield* commitVcsRefsRefresh(registry, cache, {
      environmentId,
      cwd: input.cwd,
      refs,
      expectedRevision,
      persist: useCache,
    });
    return committed ? Option.some(refs) : Option.none<VcsListRefsResult>();
  });

  const cachedRefs = Stream.fromEffect(Effect.succeed(cached)).pipe(
    Stream.filterMap((refs) =>
      Option.match(refs, {
        onNone: () => Result.failVoid,
        onSome: Result.succeed,
      }),
    ),
  );
  const refreshedRefs = Stream.concat(
    Stream.fromEffect(SubscriptionRef.get(supervisor.state)),
    SubscriptionRef.changes(supervisor.state),
  ).pipe(
    Stream.map((connection) => (connection.phase === "connected" ? connection.generation : null)),
    Stream.changes,
    Stream.switchMap((generation) =>
      generation === null
        ? Stream.empty
        : Stream.fromEffect(
            refresh().pipe(
              Effect.tapError((error) =>
                Effect.logWarning("Could not refresh Git refs.").pipe(
                  Effect.annotateLogs({
                    environmentId,
                    cwd: input.cwd,
                    ...safeErrorLogAttributes(error),
                  }),
                ),
              ),
            ),
          ).pipe(
            Stream.retry(VCS_REFS_RETRY_SCHEDULE),
            Stream.filterMap((refs) =>
              Option.match(refs, {
                onNone: () => Result.failVoid,
                onSome: Result.succeed,
              }),
            ),
          ),
    ),
  );

  return Stream.concat(cachedRefs, refreshedRefs);
});

function cachedVcsRefsChanges(
  environmentId: EnvironmentId,
  input: VcsListRefsInput,
  expectedRevision: number,
  persistedCacheReadable: boolean,
) {
  return followStreamInEnvironment(
    environmentId,
    Stream.unwrap(
      Effect.gen(function* () {
        const registry = yield* AtomRegistry.AtomRegistry;
        return yield* makeCachedVcsRefsChanges(
          input,
          expectedRevision,
          registry,
          persistedCacheReadable,
        );
      }),
    ),
  );
}

export function createVcsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  /**
   * One flat family on purpose: families hold entries via WeakRef, so a nested
   * per-environment family can be collected between lookups, dropping every
   * cached page atom and collapsing paginated ref lists mid-scroll.
   */
  const listRefsFamily = Atom.family((key: string) => {
    const [environmentId, input] = JSON.parse(key) as [EnvironmentId, VcsListRefsInput];
    return runtime
      .atom((get) => {
        const state = get(vcsRefsCacheStateAtom({ environmentId }));
        return cachedVcsRefsChanges(
          environmentId,
          input,
          state.revision,
          state.persistedCacheReadable,
        );
      })
      .pipe(
        Atom.setIdleTTL(VCS_REFS_IDLE_TTL_MS),
        Atom.withLabel(`environment-data:vcs:list-refs:${key}`),
      );
  });
  const listRefs = (target: {
    readonly environmentId: EnvironmentId;
    readonly input: VcsListRefsInput;
  }) => listRefsFamily(JSON.stringify([target.environmentId, target.input]));
  const invalidateRefs = (
    target: { readonly environmentId: EnvironmentId; readonly input: { readonly cwd: string } },
    registry: AtomRegistry.AtomRegistry,
  ) =>
    invalidateCachedVcsRefs(registry, {
      environmentId: target.environmentId,
      cwd: target.input.cwd,
    });
  const invalidateRefsAndFiles = (
    target: { readonly environmentId: EnvironmentId; readonly input: { readonly cwd: string } },
    registry: AtomRegistry.AtomRegistry,
  ) =>
    invalidateVcsRefsAndFiles(registry, {
      environmentId: target.environmentId,
      cwd: target.input.cwd,
    });

  const statusKey = (environmentId: EnvironmentId, cwd: string) =>
    JSON.stringify([environmentId, cwd]);
  type StatusModeState = {
    full: number;
    local: number;
    reconcileScheduled: boolean;
    readonly wantFull: SubscriptionRef.SubscriptionRef<boolean>;
  };
  const statusModes = new WeakMap<AtomRegistry.AtomRegistry, Map<string, StatusModeState>>();
  const statusModeFor = (registry: AtomRegistry.AtomRegistry, key: string): StatusModeState => {
    let byKey = statusModes.get(registry);
    if (byKey === undefined) {
      byKey = new Map();
      statusModes.set(registry, byKey);
    }
    let state = byKey.get(key);
    if (state === undefined) {
      state = {
        full: 0,
        local: 0,
        reconcileScheduled: false,
        wantFull: Effect.runSync(SubscriptionRef.make(false)),
      };
      byKey.set(key, state);
    }
    return state;
  };
  const reconcileStatusMode = (state: StatusModeState) => {
    // Keep the idle stream's current mode once all readers unmount so idle TTL never opens a new stream.
    if (state.full > 0) {
      Effect.runSync(SubscriptionRef.set(state.wantFull, true));
    } else if (state.local > 0) {
      Effect.runSync(SubscriptionRef.set(state.wantFull, false));
    }
  };
  const adjustStatusReader = (
    registry: AtomRegistry.AtomRegistry,
    key: string,
    kind: "full" | "local",
    delta: 1 | -1,
  ) => {
    const state = statusModeFor(registry, key);
    state[kind] = Math.max(0, state[kind] + delta);
    if (delta === 1 && state.full > 0) {
      Effect.runSync(SubscriptionRef.set(state.wantFull, true));
      return;
    }
    if (state.reconcileScheduled) return;
    state.reconcileScheduled = true;
    // Defer downgrade/cleanup reconciliation so simultaneous unmounts see both counts at zero.
    registry.schedulerAsync.makeDispatcher().scheduleTask(() => {
      state.reconcileScheduled = false;
      reconcileStatusMode(state);
    }, 0);
  };
  // One shared stream per checkout; switching full/local cancels the outgoing feed while keeping the last value.
  const statusStream = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "environment-data:vcs:status",
    idleTtlMs: VCS_STATUS_IDLE_TTL_MS,
    subscribe: ({ cwd }: { readonly cwd: string }) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const registry = yield* AtomRegistry.AtomRegistry;
          const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
          const key = statusKey(supervisor.target.environmentId, cwd);
          const state = statusModeFor(registry, key);
          let asked = false;
          return SubscriptionRef.changes(state.wantFull).pipe(
            Stream.changes,
            Stream.switchMap((wantFull) => {
              const wait = asked && !wantFull;
              asked = true;
              return wait
                ? Stream.fromEffect(Effect.as(Effect.sleep(VCS_STATUS_FULL_LINGER), wantFull))
                : Stream.succeed(wantFull);
            }),
            Stream.changes,
            Stream.switchMap((wantFull) =>
              subscribe(
                WS_METHODS.subscribeVcsStatus,
                wantFull ? { cwd, includeFileSaves: true } : { cwd, includeRemote: false },
              ),
            ),
            Stream.mapAccum(
              () => null as VcsStatusResult | null,
              (current, event) => {
                if (event._tag === "filesSaved") {
                  registry.update(
                    vcsGitChangesAtom({ environmentId: supervisor.target.environmentId, cwd }),
                    (count) => count + 1,
                  );
                  return [current, []] as const;
                }
                const next = applyGitStatusStreamEvent(current, event);
                return [next, [next]] as const;
              },
            ),
            Stream.ensuring(
              Effect.sync(() => {
                if (state.full === 0 && state.local === 0) {
                  statusModes.get(registry)?.delete(key);
                }
              }),
            ),
          );
        }),
      ),
  });
  const statusPresence = Atom.family((presenceKey: string) => {
    const [kind, key] = JSON.parse(presenceKey) as ["full" | "local", string];
    return Atom.make((get) => {
      adjustStatusReader(get.registry, key, kind, 1);
      get.addFinalizer(() => adjustStatusReader(get.registry, key, kind, -1));
      return true;
    }).pipe(Atom.withLabel(`environment-data:vcs:status-presence:${presenceKey}`));
  });
  const statusReader = Atom.family((presenceKey: string) => {
    const [, key] = JSON.parse(presenceKey) as ["full" | "local", string];
    const [environmentId, cwd] = JSON.parse(key) as [EnvironmentId, string];
    const stream = statusStream({ environmentId, input: { cwd } });
    return Atom.transform(
      stream,
      (get) => {
        get(statusPresence(presenceKey));
        const next = get(stream);
        // Every finished tool call reads the status again, mostly with nothing new in it, and
        // each new object redraws the open chat, its header and the rows of that folder.
        const kept = Option.getOrUndefined(get.self<typeof next>());
        return kept?._tag === "Success" &&
          next._tag === "Success" &&
          kept.waiting === next.waiting &&
          Equal.equals(kept.value, next.value)
          ? kept
          : next;
      },
      { initialValueTarget: stream },
    ).pipe(Atom.withLabel(`environment-data:vcs:status:${presenceKey}`));
  });

  return {
    listRefs,
    status: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: EnvironmentRpcInput<typeof WS_METHODS.subscribeVcsStatus>;
    }) => {
      const key = statusKey(target.environmentId, target.input.cwd);
      const local = statusReader(JSON.stringify(["local", key]));
      if (target.input.includeRemote === false) return local;
      // Each full follower makes the server fetch and look every 30 seconds.
      return setAtomWhileHidden(statusReader(JSON.stringify(["full", key])), local);
    },
    pull: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:pull",
      tag: WS_METHODS.vcsPull,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: invalidateRefsAndFiles,
    }),
    // Waits for the remote and starts by itself on every return to the window, so it has a queue
    // of its own: a commit or a branch switch never waits behind it.
    refreshStatus: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:refresh-status",
      tag: WS_METHODS.vcsRefreshStatus,
      concurrency: vcsCommandConcurrency,
      onSettled: invalidateRefs,
    }),
    createWorktree: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:create-worktree",
      tag: WS_METHODS.vcsCreateWorktree,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: invalidateRefs,
    }),
    // Live stages of a bootstrap worktree setup. Null until the server begins
    // tracking, then a snapshot per change, then null again after the setup
    // is dropped. Short TTL so a closed thread releases its subscription.
    worktreeSetup: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:vcs:worktree-setup",
      tag: WS_METHODS.subscribeWorktreeSetup,
      idleTtlMs: VCS_STATUS_IDLE_TTL_MS,
    }),
    cancelWorktreeSetup: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:cancel-worktree-setup",
      tag: WS_METHODS.worktreeSetupCancel,
    }),
    removeWorktree: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:remove-worktree",
      tag: WS_METHODS.vcsRemoveWorktree,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: invalidateRefs,
    }),
    createRef: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:create-ref",
      tag: WS_METHODS.vcsCreateRef,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: invalidateRefsAndFiles,
    }),
    switchRef: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:switch-ref",
      tag: WS_METHODS.vcsSwitchRef,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: invalidateRefsAndFiles,
    }),
    undoCommit: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:undo-commit",
      tag: WS_METHODS.vcsUndoCommit,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: invalidateRefsAndFiles,
    }),
    init: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:vcs:init",
      tag: WS_METHODS.vcsInit,
      scheduler: vcsCommandScheduler,
      concurrency: vcsCommandConcurrency,
      onSettled: invalidateRefs,
    }),
  };
}

export * from "./gitActions.ts";
export * from "./vcsAction.ts";
export * from "./vcsRef.ts";
export { vcsGitChangesAtom } from "./vcsRefInvalidation.ts";
