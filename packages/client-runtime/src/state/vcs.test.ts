import { vi } from "vite-plus/test";
import {
  EnvironmentId,
  AuthSourceControlWriteScope,
  WS_METHODS,
  type VcsListRefsInput,
  type VcsListRefsResult,
  type VcsStatusResult,
  type VcsStatusStreamEvent,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";

import {
  commitVcsRefsRefresh,
  createVcsEnvironmentAtoms,
  makeCachedVcsRefsChanges,
} from "./vcs.ts";
import { atomWhileHidden } from "./runtime.ts";
import {
  invalidateCachedVcsRefs,
  invalidateVcsRefs,
  vcsGitChangesAtom,
  vcsRefsCacheStateAtom,
} from "./vcsRefInvalidation.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const CONNECTED_CONNECTION_STATE: SupervisorConnectionState = {
  ...AVAILABLE_CONNECTION_STATE,
  desired: true,
  network: "online",
  phase: "connected",
  attempt: 1,
  generation: 1,
};

const CACHED_REFS: VcsListRefsResult = {
  refs: [
    {
      name: "main",
      current: true,
      isDefault: true,
      worktreePath: "/repo",
    },
  ],
  isRepo: true,
  hasPrimaryRemote: true,
  nextCursor: null,
  totalCount: 1,
};

const LIVE_REFS: VcsListRefsResult = {
  ...CACHED_REFS,
  refs: [
    {
      name: "release",
      current: true,
      isDefault: true,
      worktreePath: "/repo",
    },
  ],
};

function session(client: WsRpcProtocolClient): RpcSession {
  return {
    client,
    initialConfig: Effect.never,
    subscribeServerConfig: (input) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    closed: Effect.never,
  };
}

function cacheWithRefs(
  refs: Option.Option<VcsListRefsResult>,
  overrides: Partial<Persistence.EnvironmentCacheStore["Service"]> = {},
) {
  return Persistence.EnvironmentCacheStore.of({
    loadShell: () => Effect.succeedNone,
    saveShell: () => Effect.void,
    loadThread: () => Effect.succeedNone,
    saveThread: () => Effect.void,
    removeThread: () => Effect.void,
    loadServerConfig: () => Effect.succeedNone,
    saveServerConfig: () => Effect.void,
    loadVcsRefs: () => Effect.succeed(refs),
    saveVcsRefs: () => Effect.void,
    removeVcsRefs: () => Effect.void,
    clearVcsRefs: () => Effect.void,
    clear: () => Effect.void,
    ...overrides,
  });
}

describe("cached VCS refs", () => {
  it("invalidates all ref streams in the mutated environment", () => {
    const registry = AtomRegistry.make();
    const environment = {
      environmentId: TARGET.environmentId,
    };
    const otherEnvironment = {
      environmentId: EnvironmentId.make("environment-2"),
    };

    expect(registry.get(vcsRefsCacheStateAtom(environment))).toEqual({
      revision: 0,
      persistedCacheReadable: true,
    });
    expect(registry.get(vcsRefsCacheStateAtom(otherEnvironment))).toEqual({
      revision: 0,
      persistedCacheReadable: true,
    });

    invalidateVcsRefs(registry, environment);

    expect(registry.get(vcsRefsCacheStateAtom(environment))).toEqual({
      revision: 1,
      persistedCacheReadable: true,
    });
    expect(registry.get(vcsRefsCacheStateAtom(otherEnvironment))).toEqual({
      revision: 0,
      persistedCacheReadable: true,
    });
    registry.dispose();
  });

  it.effect("preserves the caller's repository snapshot refresh policy", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const requests = yield* Ref.make<ReadonlyArray<VcsListRefsInput>>([]);
        const client = {
          [WS_METHODS.vcsListRefs]: (input: VcsListRefsInput) =>
            Ref.update(requests, (current) => [...current, input]).pipe(Effect.as(LIVE_REFS)),
        } as unknown as WsRpcProtocolClient;
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(CONNECTED_CONNECTION_STATE),
          session: yield* SubscriptionRef.make(Option.some(session(client))),
          prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);

        yield* Stream.unwrap(
          makeCachedVcsRefsChanges({
            cwd: "/repo",
            limit: 20,
            query: "release",
            refKind: "remote",
          }).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.provideService(Persistence.EnvironmentCacheStore, cacheWithRefs(Option.none())),
          ),
        ).pipe(Stream.runHead);

        expect(yield* Ref.get(requests)).toEqual([
          {
            cwd: "/repo",
            limit: 20,
            query: "release",
            refKind: "remote",
          },
        ]);

        yield* Stream.unwrap(
          makeCachedVcsRefsChanges({
            cwd: "/repo",
            limit: 20,
            query: "release",
            refKind: "remote",
            refresh: true,
          }).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.provideService(Persistence.EnvironmentCacheStore, cacheWithRefs(Option.none())),
          ),
        ).pipe(Stream.runHead);

        expect(yield* Ref.get(requests)).toEqual([
          {
            cwd: "/repo",
            limit: 20,
            query: "release",
            refKind: "remote",
          },
          {
            cwd: "/repo",
            limit: 20,
            query: "release",
            refKind: "remote",
            refresh: true,
          },
        ]);
      }),
    ),
  );

  it.effect("does not repersist a refresh superseded by ref invalidation", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
          Effect.sync(() => registry.dispose()),
        );
        const saved = yield* Ref.make<ReadonlyArray<VcsListRefsResult>>([]);
        const clears = yield* Ref.make(0);
        const revisionsObservedDuringClear = yield* Ref.make<ReadonlyArray<number>>([]);
        const cache = cacheWithRefs(Option.none(), {
          saveVcsRefs: (_environmentId, _cwd, refs) =>
            Ref.update(saved, (current) => [...current, refs]),
          clearVcsRefs: () =>
            Effect.all([
              Ref.update(clears, (count) => count + 1),
              Ref.update(revisionsObservedDuringClear, (current) => [
                ...current,
                registry.get(vcsRefsCacheStateAtom(TARGET)).revision,
              ]),
            ]).pipe(Effect.asVoid),
        });

        yield* invalidateCachedVcsRefs(registry, {
          environmentId: TARGET.environmentId,
          cwd: "/repo-worktree",
        }).pipe(Effect.provideService(Persistence.EnvironmentCacheStore, cache));

        expect(
          yield* commitVcsRefsRefresh(registry, cache, {
            environmentId: TARGET.environmentId,
            cwd: "/repo",
            refs: CACHED_REFS,
            expectedRevision: 0,
            persist: true,
          }),
        ).toBe(false);

        expect(yield* Ref.get(saved)).toEqual([]);
        expect(yield* Ref.get(clears)).toBe(1);
        expect(yield* Ref.get(revisionsObservedDuringClear)).toEqual([0]);
        expect(registry.get(vcsRefsCacheStateAtom(TARGET))).toEqual({
          revision: 1,
          persistedCacheReadable: true,
        });

        expect(
          yield* commitVcsRefsRefresh(registry, cache, {
            environmentId: TARGET.environmentId,
            cwd: "/repo",
            refs: LIVE_REFS,
            expectedRevision: 1,
            persist: true,
          }),
        ).toBe(true);
        expect(yield* Ref.get(saved)).toEqual([LIVE_REFS]);
      }),
    ),
  );

  it.effect("invalidates persisted refs when ref-affecting commands settle", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const expectedError = new EnvironmentRpcUnavailableError({
          environmentId: TARGET.environmentId,
          message: "pull failed after fetching refs",
        });
        const client = {
          [WS_METHODS.vcsPull]: () => Effect.fail(expectedError),
          [WS_METHODS.vcsRefreshStatus]: () => Effect.void,
        } as unknown as WsRpcProtocolClient;
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(CONNECTED_CONNECTION_STATE),
          session: yield* SubscriptionRef.make(Option.some(session(client))),
          prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
        const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
          _environmentId,
          effect,
        ) => Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
        const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
          run,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
        const clears = yield* Ref.make(0);
        const runtime = Atom.runtime(
          Layer.merge(
            Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
            Layer.succeed(
              Persistence.EnvironmentCacheStore,
              cacheWithRefs(Option.none(), {
                clearVcsRefs: () => Ref.update(clears, (count) => count + 1),
              }),
            ),
          ),
        );
        const atoms = createVcsEnvironmentAtoms(runtime);
        const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
          Effect.sync(() => registry.dispose()),
        );

        const result = yield* Effect.promise(() =>
          atoms.pull.run(registry, {
            environmentId: TARGET.environmentId,
            input: { cwd: "/repo" },
          }),
        );

        expect(AsyncResult.isFailure(result)).toBe(true);
        expect(yield* Ref.get(clears)).toBe(1);
        expect(registry.get(vcsRefsCacheStateAtom(TARGET)).revision).toBe(1);
        const gitChanges = (cwd: string) =>
          registry.get(vcsGitChangesAtom({ environmentId: TARGET.environmentId, cwd }));
        expect([gitChanges("/repo"), gitChanges("/other")]).toEqual([1, 0]);

        const refreshResult = yield* Effect.promise(() =>
          atoms.refreshStatus.run(registry, {
            environmentId: TARGET.environmentId,
            input: { cwd: "/repo" },
          }),
        );

        expect(AsyncResult.isSuccess(refreshResult)).toBe(true);
        expect(yield* Ref.get(clears)).toBe(2);
        expect(registry.get(vcsRefsCacheStateAtom(TARGET)).revision).toBe(2);
        // Only looking at the status changed no file.
        expect(gitChanges("/repo")).toBe(1);
      }),
    ),
  );

  it.effect("starts a Git action while a slow status refresh of the same folder still runs", () =>
    Effect.gen(function* () {
      const started = yield* Queue.unbounded<string>();
      const remoteAnswers = yield* Deferred.make<void>();
      const client = {
        [WS_METHODS.vcsRefreshStatus]: () =>
          Queue.offer(started, "refresh").pipe(Effect.andThen(Deferred.await(remoteAnswers))),
        [WS_METHODS.vcsPull]: () => Queue.offer(started, "pull"),
      } as unknown as WsRpcProtocolClient;
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target: TARGET,
        state: yield* SubscriptionRef.make(CONNECTED_CONNECTION_STATE),
        session: yield* SubscriptionRef.make(Option.some(session(client))),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const atoms = createVcsEnvironmentAtoms(
        Atom.runtime(
          Layer.merge(
            Layer.succeed(
              EnvironmentRegistry.EnvironmentRegistry,
              EnvironmentRegistry.EnvironmentRegistry.of({
                run: (_environmentId: EnvironmentId, effect: Effect.Effect<unknown>) =>
                  Effect.provideService(
                    effect,
                    EnvironmentSupervisor.EnvironmentSupervisor,
                    supervisor,
                  ),
              } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
            ),
            Layer.succeed(Persistence.EnvironmentCacheStore, cacheWithRefs(Option.none())),
          ),
        ),
      );
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
        Effect.sync(() => registry.dispose()),
      );
      const target = { environmentId: TARGET.environmentId, input: { cwd: "/repo" } };

      const refresh = atoms.refreshStatus.run(registry, target);
      expect(yield* Queue.take(started)).toBe("refresh");
      const pull = atoms.pull.run(registry, target);
      expect(yield* Queue.take(started)).toBe("pull");
      expect(AsyncResult.isSuccess(yield* Effect.promise(() => pull))).toBe(true);
      yield* Deferred.succeed(remoteAnswers, undefined);
      expect(AsyncResult.isSuccess(yield* Effect.promise(() => refresh))).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("suppresses persisted snapshots after an environment-wide clear fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
          Effect.sync(() => registry.dispose()),
        );
        const persisted = yield* Ref.make<Option.Option<VcsListRefsResult>>(
          Option.some(CACHED_REFS),
        );
        const loads = yield* Ref.make(0);
        const clearAttempts = yield* Ref.make(0);
        const cache = cacheWithRefs(Option.none(), {
          loadVcsRefs: () =>
            Ref.update(loads, (count) => count + 1).pipe(Effect.andThen(Ref.get(persisted))),
          saveVcsRefs: (_environmentId, _cwd, refs) => Ref.set(persisted, Option.some(refs)),
          clearVcsRefs: () =>
            Ref.updateAndGet(clearAttempts, (count) => count + 1).pipe(
              Effect.flatMap((attempt) =>
                attempt === 1
                  ? Effect.fail(
                      new Persistence.ConnectionPersistenceError({
                        operation: "clear-vcs-refs",
                        message: "storage unavailable",
                      }),
                    )
                  : Ref.set(persisted, Option.none()),
              ),
            ),
        });

        yield* invalidateCachedVcsRefs(registry, {
          environmentId: TARGET.environmentId,
          cwd: "/repo",
        }).pipe(Effect.provideService(Persistence.EnvironmentCacheStore, cache));

        const state = registry.get(vcsRefsCacheStateAtom(TARGET));
        expect(state).toEqual({
          revision: 1,
          persistedCacheReadable: false,
        });

        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: yield* SubscriptionRef.make(Option.none<RpcSession>()),
          prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
        const refs = yield* Stream.unwrap(
          makeCachedVcsRefsChanges(
            { cwd: "/repo", limit: 100 },
            state.revision,
            registry,
            state.persistedCacheReadable,
          ).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.provideService(Persistence.EnvironmentCacheStore, cache),
          ),
        ).pipe(Stream.runHead, Effect.forkChild({ startImmediately: true }));

        yield* Effect.yieldNow;
        expect(yield* Ref.get(loads)).toBe(0);
        yield* Fiber.interrupt(refs);
        expect(registry.get(vcsRefsCacheStateAtom(TARGET))).toEqual(state);

        expect(
          yield* commitVcsRefsRefresh(registry, cache, {
            environmentId: TARGET.environmentId,
            cwd: "/repo",
            refs: LIVE_REFS,
            expectedRevision: state.revision,
            persist: true,
          }),
        ).toBe(true);
        const recoveredState = registry.get(vcsRefsCacheStateAtom(TARGET));
        expect(recoveredState).toEqual({
          revision: 1,
          persistedCacheReadable: true,
        });
        expect(yield* Ref.get(clearAttempts)).toBe(2);

        const recoveredRefs = yield* Stream.unwrap(
          makeCachedVcsRefsChanges(
            { cwd: "/repo", limit: 100 },
            recoveredState.revision,
            registry,
            recoveredState.persistedCacheReadable,
          ).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.provideService(Persistence.EnvironmentCacheStore, cache),
          ),
        ).pipe(Stream.runHead);

        expect(Option.getOrThrow(recoveredRefs)).toEqual(LIVE_REFS);
        expect(yield* Ref.get(loads)).toBe(1);
      }),
    ),
  );

  it.effect("loads an unfiltered branch list without a connection", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: yield* SubscriptionRef.make(Option.none<RpcSession>()),
          prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
        const refs = yield* Stream.unwrap(
          makeCachedVcsRefsChanges({ cwd: "/repo", limit: 100 }).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.provideService(
              Persistence.EnvironmentCacheStore,
              cacheWithRefs(Option.some(CACHED_REFS)),
            ),
          ),
        ).pipe(Stream.runHead);

        expect(Option.getOrThrow(refs)).toEqual(CACHED_REFS);
      }),
    ),
  );

  it.effect("retries a transient live failure while connected", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const expectedError = new Error("Could not list Git refs.");
        const calls = yield* Ref.make(0);
        const connectionState = yield* SubscriptionRef.make(CONNECTED_CONNECTION_STATE);
        const client = {
          [WS_METHODS.vcsListRefs]: () =>
            Ref.updateAndGet(calls, (count) => count + 1).pipe(
              Effect.flatMap((count) =>
                count === 1 ? Effect.fail(expectedError) : Effect.succeed(LIVE_REFS),
              ),
            ),
        } as unknown as WsRpcProtocolClient;
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: connectionState,
          session: yield* SubscriptionRef.make(Option.some(session(client))),
          prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);

        const result = Stream.unwrap(
          makeCachedVcsRefsChanges({ cwd: "/repo", limit: 100 }).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.provideService(Persistence.EnvironmentCacheStore, cacheWithRefs(Option.none())),
          ),
        ).pipe(Stream.runHead);
        const fiber = yield* Effect.forkChild(result);

        for (let attempt = 0; attempt < 100 && (yield* Ref.get(calls)) < 1; attempt += 1) {
          yield* Effect.yieldNow;
        }
        expect(yield* Ref.get(calls)).toBe(1);

        yield* TestClock.adjust("1 second");
        expect(Option.getOrThrow(yield* Fiber.join(fiber))).toEqual(LIVE_REFS);
        expect(yield* Ref.get(calls)).toBe(2);
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  );

  it.effect("cancels an in-flight refresh when the connection generation changes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const calls = yield* Ref.make(0);
        const interruptions = yield* Ref.make(0);
        const connectionState = yield* SubscriptionRef.make(CONNECTED_CONNECTION_STATE);
        const client = {
          [WS_METHODS.vcsListRefs]: () =>
            Ref.updateAndGet(calls, (count) => count + 1).pipe(
              Effect.flatMap((count) =>
                count === 1
                  ? Effect.never.pipe(
                      Effect.onInterrupt(() =>
                        Ref.update(interruptions, (interruptions) => interruptions + 1),
                      ),
                    )
                  : Effect.succeed(LIVE_REFS),
              ),
            ),
        } as unknown as WsRpcProtocolClient;
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: connectionState,
          session: yield* SubscriptionRef.make(Option.some(session(client))),
          prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);

        const result = Stream.unwrap(
          makeCachedVcsRefsChanges({ cwd: "/repo", limit: 100 }).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.provideService(Persistence.EnvironmentCacheStore, cacheWithRefs(Option.none())),
          ),
        ).pipe(Stream.runHead);
        const fiber = yield* Effect.forkChild(result);

        for (let attempt = 0; attempt < 100 && (yield* Ref.get(calls)) < 1; attempt += 1) {
          yield* Effect.yieldNow;
        }
        yield* SubscriptionRef.set(connectionState, AVAILABLE_CONNECTION_STATE);
        for (let attempt = 0; attempt < 100 && (yield* Ref.get(interruptions)) < 1; attempt += 1) {
          yield* Effect.yieldNow;
        }
        expect(yield* Ref.get(interruptions)).toBe(1);

        yield* SubscriptionRef.set(connectionState, {
          ...CONNECTED_CONNECTION_STATE,
          generation: 2,
        });
        expect(Option.getOrThrow(yield* Fiber.join(fiber))).toEqual(LIVE_REFS);
        expect(yield* Ref.get(calls)).toBe(2);
      }),
    ),
  );

  it.effect("does not poll refs while the connection remains stable", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const calls = yield* Ref.make(0);
        const client = {
          [WS_METHODS.vcsListRefs]: () =>
            Ref.update(calls, (count) => count + 1).pipe(Effect.as(CACHED_REFS)),
        } as unknown as WsRpcProtocolClient;
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(CONNECTED_CONNECTION_STATE),
          session: yield* SubscriptionRef.make(Option.some(session(client))),
          prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
        const stream = Stream.unwrap(
          makeCachedVcsRefsChanges({ cwd: "/repo", limit: 100 }).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.provideService(Persistence.EnvironmentCacheStore, cacheWithRefs(Option.none())),
          ),
        ).pipe(Stream.runDrain);
        const fiber = yield* Effect.forkChild(stream);

        for (let attempt = 0; attempt < 100 && (yield* Ref.get(calls)) < 1; attempt += 1) {
          yield* Effect.yieldNow;
        }
        expect(yield* Ref.get(calls)).toBe(1);

        yield* TestClock.adjust("1 minute");
        yield* Effect.yieldNow;
        expect(yield* Ref.get(calls)).toBe(1);
        yield* Fiber.interrupt(fiber);
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  );

  it.effect("emits persisted refs before a live refresh", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const client = {
          [WS_METHODS.vcsListRefs]: () => Effect.succeed(LIVE_REFS),
        } as unknown as WsRpcProtocolClient;
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(CONNECTED_CONNECTION_STATE),
          session: yield* SubscriptionRef.make(Option.some(session(client))),
          prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);

        const refs = yield* Stream.unwrap(
          makeCachedVcsRefsChanges({ cwd: "/repo", limit: 100 }).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.provideService(
              Persistence.EnvironmentCacheStore,
              cacheWithRefs(Option.some(CACHED_REFS)),
            ),
          ),
        ).pipe(Stream.take(2), Stream.runCollect);

        expect(refs).toEqual([CACHED_REFS, LIVE_REFS]);
      }),
    ),
  );
});

describe("shared VCS status streams", () => {
  it.effect(
    "hands off between local-only and full status streams with at most one live subscription",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const subscriptions: Array<{ readonly cwd: string; readonly includeRemote?: boolean }> =
            [];
          let liveStreams = 0;
          let maxLiveStreams = 0;
          const fullEvents = yield* Queue.unbounded<VcsStatusStreamEvent>();
          const localEvents = yield* Queue.unbounded<VcsStatusStreamEvent>();
          const client = {
            [WS_METHODS.subscribeVcsStatus]: (input: {
              readonly cwd: string;
              readonly includeRemote?: boolean;
            }) =>
              Stream.unwrap(
                Effect.sync(() => {
                  subscriptions.push(input);
                  liveStreams += 1;
                  maxLiveStreams = Math.max(maxLiveStreams, liveStreams);
                  return (
                    input.includeRemote === false
                      ? Stream.fromQueue(localEvents)
                      : Stream.fromQueue(fullEvents)
                  ).pipe(
                    Stream.ensuring(
                      Effect.sync(() => {
                        liveStreams -= 1;
                      }),
                    ),
                  );
                }),
              ),
          } as unknown as WsRpcProtocolClient;
          const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
            target: TARGET,
            state: yield* SubscriptionRef.make(CONNECTED_CONNECTION_STATE),
            session: yield* SubscriptionRef.make(Option.some(session(client))),
            prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
            connect: Effect.void,
            disconnect: Effect.void,
            retryNow: Effect.void,
          } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
          const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
            _environmentId,
            stream,
          ) =>
            Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
          const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
            followStream,
          } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
          const runtime = Atom.runtime(
            Layer.mergeAll(
              Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
              Layer.succeed(Persistence.EnvironmentCacheStore, cacheWithRefs(Option.none())),
              // The feeds run outside this test's fiber and would wait on the real clock.
              Layer.succeed(Clock.Clock, yield* Clock.Clock),
            ),
          );
          const atoms = createVcsEnvironmentAtoms(runtime);
          const registry = yield* Effect.acquireRelease(
            Effect.sync(() =>
              AtomRegistry.make({
                scheduleTask: (task) => {
                  let cancelled = false;
                  queueMicrotask(() => {
                    if (!cancelled) task();
                  });
                  return () => {
                    cancelled = true;
                  };
                },
              }),
            ),
            (registry) => Effect.sync(() => registry.dispose()),
          );
          const fullAtom = atoms.status({
            environmentId: TARGET.environmentId,
            input: { cwd: "/repo" },
          });
          const explicitFullAtom = atoms.status({
            environmentId: TARGET.environmentId,
            input: { cwd: "/repo", includeRemote: true },
          });
          const localAtom = atoms.status({
            environmentId: TARGET.environmentId,
            input: { cwd: "/repo", includeRemote: false },
          });
          expect(explicitFullAtom).toBe(fullAtom);
          // A chat kept behind the open one follows local changes only: nothing is fetched for it.
          expect(atomWhileHidden(fullAtom)).toBe(localAtom);
          expect(atomWhileHidden(localAtom)).toBe(localAtom);

          const waitForStatus = (
            atom: typeof localAtom,
            predicate: (value: VcsStatusResult) => boolean,
          ) =>
            Effect.callback<VcsStatusResult>((resume) => {
              const current = registry.get(atom);
              if (AsyncResult.isSuccess(current) && predicate(current.value)) {
                return resume(Effect.succeed(current.value));
              }
              const cancel = registry.subscribe(atom, (result) => {
                if (AsyncResult.isSuccess(result) && predicate(result.value)) {
                  cancel();
                  resume(Effect.succeed(result.value));
                }
              });
              return Effect.sync(cancel);
            });

          const localSnapshot = (refName: string) => ({
            isRepo: true,
            hasPrimaryRemote: true,
            isDefaultRef: false,
            refName,
            hasWorkingTreeChanges: false,
            workingTree: { files: [], insertions: 0, deletions: 0 },
            revision: 0,
          });

          const unmountLocal = registry.mount(localAtom);
          yield* Effect.addFinalizer(() => Effect.sync(unmountLocal));
          yield* Queue.offer(localEvents, {
            _tag: "snapshot",
            local: localSnapshot("feature/row"),
            remote: null,
          });
          expect(
            yield* waitForStatus(localAtom, (value) => value.refName === "feature/row"),
          ).toMatchObject({ refName: "feature/row", aheadCount: 0 });
          expect(subscriptions).toEqual([{ cwd: "/repo", includeRemote: false }]);
          expect(liveStreams).toBe(1);

          // The same status again, as after a tool call that changed nothing, reaches no reader.
          const settle = Effect.repeat(Effect.yieldNow, { times: 20 });
          yield* settle;
          const seen: Array<string | null> = [];
          const unsubscribe = registry.subscribe(localAtom, (result) => {
            if (AsyncResult.isSuccess(result)) seen.push(result.value.refName);
          });
          for (const refName of ["feature/row", "feature/row", "feature/next"]) {
            yield* Queue.offer(localEvents, {
              _tag: "snapshot",
              local: localSnapshot(refName),
              remote: null,
            });
            yield* settle;
          }
          expect(seen).toEqual(["feature/next"]);
          unsubscribe();

          const unmountFull = registry.mount(fullAtom);
          expect(AsyncResult.isSuccess(registry.get(fullAtom))).toBe(true);
          yield* Queue.offer(fullEvents, {
            _tag: "snapshot",
            local: localSnapshot("feature/full"),
            remote: { hasUpstream: true, aheadCount: 3, behindCount: 1, pr: null },
          });
          expect(
            yield* waitForStatus(fullAtom, (value) => value.refName === "feature/full"),
          ).toMatchObject({ refName: "feature/full", aheadCount: 3 });
          expect(
            yield* waitForStatus(localAtom, (value) => value.refName === "feature/full"),
          ).toMatchObject({ refName: "feature/full", aheadCount: 3 });
          const changes = vcsGitChangesAtom({ environmentId: TARGET.environmentId, cwd: "/repo" });
          const beforeSave = registry.get(fullAtom);
          yield* Queue.offer(fullEvents, { _tag: "filesSaved" });
          yield* settle;
          expect(registry.get(changes)).toBe(1);
          expect(registry.get(fullAtom)).toBe(beforeSave);
          expect(subscriptions).toEqual([
            { cwd: "/repo", includeRemote: false },
            { cwd: "/repo", includeFileSaves: true },
          ]);
          expect(liveStreams).toBe(1);
          expect(maxLiveStreams).toBe(1);

          // Left and taken again, as when a page covers the chat for a moment: nothing is asked anew.
          unmountFull();
          yield* settle;
          yield* TestClock.adjust("4 seconds");
          const unmountFullSoon = registry.mount(fullAtom);
          yield* settle;
          yield* TestClock.adjust("10 seconds");
          expect(subscriptions).toHaveLength(2);
          unmountFullSoon();
          yield* settle;
          expect(subscriptions).toHaveLength(2);
          yield* TestClock.adjust("5 seconds");
          yield* settle;
          expect(AsyncResult.isSuccess(registry.get(localAtom))).toBe(true);
          yield* Queue.offer(localEvents, {
            _tag: "snapshot",
            local: localSnapshot("feature/local-only"),
            remote: null,
          });
          expect(
            yield* waitForStatus(localAtom, (value) => value.refName === "feature/local-only"),
          ).toMatchObject({ refName: "feature/local-only", aheadCount: 0 });
          expect(subscriptions).toEqual([
            { cwd: "/repo", includeRemote: false },
            { cwd: "/repo", includeFileSaves: true },
            { cwd: "/repo", includeRemote: false },
          ]);
          expect(liveStreams).toBe(1);
          expect(maxLiveStreams).toBe(1);

          const unmountFullAgain = registry.mount(fullAtom);
          yield* Queue.offer(fullEvents, {
            _tag: "snapshot",
            local: localSnapshot("feature/full-again"),
            remote: { hasUpstream: true, aheadCount: 1, behindCount: 0, pr: null },
          });
          expect(
            yield* waitForStatus(fullAtom, (value) => value.refName === "feature/full-again"),
          ).toMatchObject({ refName: "feature/full-again", aheadCount: 1 });

          unmountFullAgain();
          unmountLocal();
          yield* Effect.promise(() =>
            Promise.resolve()
              .then(() => Promise.resolve())
              .then(() => Promise.resolve()),
          );
          expect(subscriptions).toEqual([
            { cwd: "/repo", includeRemote: false },
            { cwd: "/repo", includeFileSaves: true },
            { cwd: "/repo", includeRemote: false },
            { cwd: "/repo", includeFileSaves: true },
          ]);
          expect(liveStreams).toBe(1);
          expect(maxLiveStreams).toBe(1);
        }),
      ),
    // The full stream lingers for five real seconds after its last reader.
    20_000,
  );
});

// Transport fixtures have a source-control-only session; authorization edge cases
// are exercised by commandPermissions.test.ts.
vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: grantedSessions }),
}));
const grantedSessions = Atom.family((_id: EnvironmentId) =>
  Atom.make(
    AsyncResult.success({
      authenticated: true,
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "test",
      },
      scopes: [AuthSourceControlWriteScope],
    }),
  ),
);
