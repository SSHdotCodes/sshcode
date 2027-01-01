import {
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
  type ServerConfig,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { environmentMismatchError } from "../connection/errors.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import type * as RpcSession from "../rpc/session.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import { makeEnvironmentShellState } from "./shell.ts";
import * as ShellSnapshotLoader from "./shellSnapshotHttp.ts";
import { v2ShellSnapshot } from "./orchestrationV2TestFixtures.ts";

const TLS_URL = "https://mac.tailnet.ts.net:3773";
const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Mac",
  httpBaseUrl: TLS_URL,
  wsBaseUrl: "wss://mac.tailnet.ts.net:3773",
});
const preparedAt = (
  httpBaseUrl: string,
  extra: Partial<PreparedConnection> = {},
): PreparedConnection => ({
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl,
  socketUrl: httpBaseUrl.replace(/^http/u, "ws"),
  httpAuthorization: { _tag: "Bearer", token: "secret" } as never,
  target: TARGET,
  ...extra,
});
const GOOD_CONFIG = {
  environment: { environmentId: TARGET.environmentId },
  shellResumeCompletionMarker: true,
} as unknown as ServerConfig;
const HTTP_SNAPSHOT: OrchestrationV2ShellSnapshot = { ...v2ShellSnapshot, snapshotSequence: 77 };

const makeCache = (saved: OrchestrationV2ShellSnapshot[], disk?: OrchestrationV2ShellSnapshot) =>
  Persistence.EnvironmentCacheStore.of({
    loadShell: () => Effect.succeed(Option.fromNullishOr(disk)),
    saveShell: (_id, snapshot) => Effect.sync(() => void saved.push(snapshot)),
    loadThread: () => Effect.succeedNone,
    saveThread: () => Effect.void,
    removeThread: () => Effect.void,
    loadServerConfig: () => Effect.succeedNone,
    saveServerConfig: () => Effect.void,
    loadVcsRefs: () => Effect.succeedNone,
    saveVcsRefs: () => Effect.void,
    removeVcsRefs: () => Effect.void,
    clearVcsRefs: () => Effect.void,
    clear: () => Effect.void,
  });

const settle = Effect.gen(function* () {
  for (let i = 0; i < 60; i++) yield* Effect.yieldNow;
});

const makeHarness = Effect.fn(function* (options: {
  readonly resumeCachedSnapshot: boolean;
  readonly prepared: PreparedConnection;
  readonly disk?: OrchestrationV2ShellSnapshot;
  readonly http?: Effect.Effect<Option.Option<OrchestrationV2ShellSnapshot>>;
}) {
  const httpLoads: string[] = [];
  const saved: OrchestrationV2ShellSnapshot[] = [];
  const subscribeInputs: unknown[] = [];
  const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
  const client = {
    [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: unknown) =>
      Stream.fromEffect(Effect.sync(() => subscribeInputs.push(input))).pipe(
        Stream.drain,
        Stream.concat(Stream.fromQueue(events)),
      ),
  } as unknown as WsRpcProtocolClient;
  const state = yield* SubscriptionRef.make<SupervisorConnectionState>({
    ...AVAILABLE_CONNECTION_STATE,
    phase: "connecting",
    stage: "opening",
    generation: 0,
  });
  const live = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(Option.none());
  const opening = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(Option.none());
  const prepared = yield* SubscriptionRef.make(Option.some(options.prepared));
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state,
    session: live,
    openingSession: opening,
    prepared,
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const loader = ShellSnapshotLoader.ShellSnapshotLoader.of({
    resumeCachedSnapshot: options.resumeCachedSnapshot,
    load: (p) =>
      Effect.gen(function* () {
        httpLoads.push(p.httpBaseUrl);
        if (options.http !== undefined) return yield* options.http;
        return Option.some(HTTP_SNAPSHOT);
      }),
  });
  const stateScope = yield* Scope.make();
  const shell = yield* makeEnvironmentShellState().pipe(
    Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    Effect.provideService(Persistence.EnvironmentCacheStore, makeCache(saved, options.disk)),
    Effect.provideService(Persistence.BootSyncCursorStore, {
      readSync: () => options.disk && { shellSequence: options.disk.snapshotSequence },
      save: () => Effect.void,
    }),
    Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, loader),
    Scope.provide(stateScope),
  );
  const session = (initialConfig: RpcSession.RpcSession["initialConfig"], httpBaseUrl?: string) =>
    ({
      client,
      ...(httpBaseUrl === undefined ? {} : { httpBaseUrl }),
      initialConfig,
      subscribeServerConfig: () => Stream.never,
      ready: Effect.void,
      probe: Effect.void,
      closed: Effect.never,
    }) satisfies RpcSession.RpcSession;
  return {
    httpLoads,
    saved,
    subscribeInputs,
    events,
    state,
    live,
    opening,
    prepared,
    stateScope,
    shell,
    session,
  };
});

describe("cold HTTP shell prefetch safety and prewarm liveness", () => {
  it.effect.each(["nothing", "title", "repository digest"] as const)(
    "flushes only a changed list or cursor on close after resume changed %s",
    (change) =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          resumeCachedSnapshot: true,
          prepared: preparedAt(TLS_URL),
          disk: HTTP_SNAPSHOT,
        });
        const session = h.session(Effect.succeed(GOOD_CONFIG));
        yield* SubscriptionRef.set(h.live, Option.some(session));
        if (change === "title") {
          yield* Queue.offer(h.events, {
            kind: "thread.updated",
            location: "active",
            sequence: 78,
            thread: { ...HTTP_SNAPSHOT.threads[0]!, title: "Renamed" },
          });
        }
        yield* Queue.offer(h.events, {
          kind: "snapshot",
          snapshot: { ...HTTP_SNAPSHOT, threads: [] },
          resolvedRepositoryIdentityRoots: [],
          ...(change === "repository digest" ? { projectIdentities: "new" } : {}),
        });
        yield* Queue.offer(h.events, { kind: "synchronized" });
        yield* SubscriptionRef.changes(h.shell).pipe(
          Stream.filter((state) => state.status === "live"),
          Stream.runHead,
        );
        yield* Scope.close(h.stateScope, Exit.void);
        expect(h.saved.map((snapshot) => snapshot.threads[0]?.title)).toEqual(
          change === "nothing"
            ? []
            : [change === "title" ? "Renamed" : HTTP_SNAPSHOT.threads[0]!.title],
        );
      }),
  );

  it.effect.each(["success", "failed"])(
    "uses the %s prefetch when the socket is already live at subscription",
    (result) =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          resumeCachedSnapshot: true,
          prepared: preparedAt(TLS_URL),
          http: result === "success" ? Effect.succeedSome(HTTP_SNAPSHOT) : Effect.succeedNone,
        });
        yield* settle;
        const session = h.session(Effect.succeed(GOOD_CONFIG), TLS_URL);
        yield* SubscriptionRef.set(h.opening, Option.some(session));
        yield* SubscriptionRef.set(h.live, Option.some(session));
        yield* SubscriptionRef.set(h.opening, Option.none());
        yield* SubscriptionRef.update(h.state, (state) => ({
          ...state,
          phase: "connected" as const,
          stage: null,
        }));
        yield* settle;
        const after = yield* SubscriptionRef.get(h.shell);
        yield* Scope.close(h.stateScope, Exit.void);
        expect(h.httpLoads).toEqual([TLS_URL]);
        if (result === "success") {
          expect(Option.getOrThrow(after.snapshot).snapshotSequence).toBe(77);
          expect(h.subscribeInputs[0]).toMatchObject({ afterSequence: 77 });
        } else {
          expect(Option.isNone(after.snapshot)).toBe(true);
          expect(h.subscribeInputs).toHaveLength(1);
          expect(h.subscribeInputs[0]).not.toHaveProperty("afterSequence");
        }
      }),
  );

  it.effect("does not request the same list again while the socket verifies its identity", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ resumeCachedSnapshot: true, prepared: preparedAt(TLS_URL) });
      const config = yield* Deferred.make<ServerConfig>();
      const opening = h.session(Deferred.await(config), TLS_URL);
      yield* SubscriptionRef.set(h.opening, Option.some(opening));
      yield* settle;
      // The driver publishes the opening session before reporting this stage.
      yield* SubscriptionRef.update(h.state, (state) => ({
        ...state,
        stage: "synchronizing" as const,
      }));
      yield* settle;
      yield* Deferred.succeed(config, GOOD_CONFIG);
      yield* settle;
      const after = yield* SubscriptionRef.get(h.shell);
      yield* Scope.close(h.stateScope, Exit.void);
      expect(h.httpLoads).toEqual([TLS_URL]);
      expect(Option.getOrThrow(after.snapshot).snapshotSequence).toBe(77);
    }),
  );

  it.effect("withdrawal cancels a list download already claimed by the opening socket", () =>
    Effect.gen(function* () {
      let interrupted = 0;
      const h = yield* makeHarness({
        resumeCachedSnapshot: true,
        prepared: preparedAt(TLS_URL),
        http: Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => void interrupted++))),
      });
      yield* settle;
      yield* SubscriptionRef.set(h.opening, Option.some(h.session(Effect.never, TLS_URL)));
      yield* settle;
      yield* SubscriptionRef.set(h.opening, Option.none());
      yield* settle;
      const atWithdrawal = interrupted;
      yield* Scope.close(h.stateScope, Exit.void);
      expect({ loads: h.httpLoads.length, atWithdrawal, interrupted }).toEqual({
        loads: 1,
        atWithdrawal: 1,
        interrupted: 1,
      });
    }),
  );

  it.effect(
    "withdrawing an opening session whose initialConfig never settles leaves no waiter fiber",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ resumeCachedSnapshot: true, prepared: preparedAt(TLS_URL) });
        let started = 0;
        let interrupted = 0;
        const hanging = Effect.suspend(() => {
          started += 1;
          return Effect.never;
        }).pipe(Effect.onInterrupt(() => Effect.sync(() => void interrupted++)));
        const loser = h.session(hanging as never, TLS_URL);
        yield* SubscriptionRef.set(h.opening, Option.some(loser));
        yield* settle;
        yield* SubscriptionRef.set(h.opening, Option.none());
        yield* settle;
        const afterWithdraw = { started, interrupted };
        yield* Scope.close(h.stateScope, Exit.void);
        expect({ afterWithdraw, afterScopeClose: { started, interrupted } }).toEqual({
          afterWithdraw: { started: 1, interrupted: 1 },
          afterScopeClose: { started: 1, interrupted: 1 },
        });
      }),
  );

  it.effect(
    "never applies or saves a held HTTP snapshot when a withdrawn session's initialConfig arrives late",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ resumeCachedSnapshot: true, prepared: preparedAt(TLS_URL) });
        const config = yield* Deferred.make<ServerConfig>();
        const s1 = h.session(Deferred.await(config) as never, TLS_URL);
        yield* SubscriptionRef.set(h.opening, Option.some(s1));
        yield* settle;
        yield* SubscriptionRef.set(h.opening, Option.none());
        yield* settle;
        yield* Deferred.succeed(config, GOOD_CONFIG);
        yield* settle;
        const after = yield* SubscriptionRef.get(h.shell);
        yield* Scope.close(h.stateScope, Exit.void);
        expect({
          loads: h.httpLoads.length,
          applied: Option.isSome(after.snapshot),
          saved: h.saved.length,
        }).toEqual({ loads: 1, applied: false, saved: 0 });
      }),
  );

  it.effect("applies a held snapshot once a still-active session proves environment identity", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ resumeCachedSnapshot: true, prepared: preparedAt(TLS_URL) });
      const config = yield* Deferred.make<ServerConfig>();
      const s1 = h.session(Deferred.await(config) as never, TLS_URL);
      yield* SubscriptionRef.set(h.opening, Option.some(s1));
      yield* settle;
      const before = Option.isSome((yield* SubscriptionRef.get(h.shell)).snapshot);
      yield* Deferred.succeed(config, GOOD_CONFIG);
      yield* settle;
      const after = yield* SubscriptionRef.get(h.shell);
      yield* Scope.close(h.stateScope, Exit.void);
      expect({ before, after: Option.map(after.snapshot, (s) => s.snapshotSequence) }).toEqual({
        before: false,
        after: Option.some(77),
      });
    }),
  );

  it.effect.each([
    "http://127.0.0.1:3773",
    "https://127.0.0.1:3773",
    "https://localhost:3773",
    "https://192.168.1.5:3773",
    "https://[::1]:3773",
    "http://mac.local:3773",
  ])("makes zero credentialed HTTP loads to an unverified %s host", (url) =>
    Effect.gen(function* () {
      const h = yield* makeHarness({ resumeCachedSnapshot: true, prepared: preparedAt(url) });
      const s1 = h.session(
        Effect.fail(
          environmentMismatchError({
            expected: TARGET.environmentId,
            actual: EnvironmentId.make("environment-2"),
          }),
        ) as never,
        url,
      );
      yield* SubscriptionRef.set(h.opening, Option.some(s1));
      yield* settle;
      yield* Scope.close(h.stateScope, Exit.void);
      expect({ loads: h.httpLoads, saved: h.saved.length }).toEqual({ loads: [], saved: 0 });
    }),
  );

  it.effect("web fallback path makes no credentialed HTTP load when initialConfig fails", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        resumeCachedSnapshot: false,
        prepared: preparedAt("http://127.0.0.1:3773"),
      });
      const s1 = h.session(
        Effect.fail(
          environmentMismatchError({
            expected: TARGET.environmentId,
            actual: EnvironmentId.make("environment-2"),
          }),
        ) as never,
        "http://127.0.0.1:3773",
      );
      yield* SubscriptionRef.set(h.opening, Option.some(s1));
      yield* settle;
      const loadsWhileOpening = h.httpLoads.length;
      yield* SubscriptionRef.set(h.prepared, Option.some(preparedAt(TLS_URL)));
      const s2 = h.session(Effect.succeed(GOOD_CONFIG) as never, TLS_URL);
      yield* SubscriptionRef.set(h.live, Option.some(s2));
      yield* SubscriptionRef.set(h.opening, Option.none());
      yield* settle;
      const after = yield* SubscriptionRef.get(h.shell);
      yield* Scope.close(h.stateScope, Exit.void);
      expect({
        loadsWhileOpening,
        loadsAfter: h.httpLoads,
        recovered: Option.map(after.snapshot, (s) => s.snapshotSequence),
      }).toEqual({ loadsWhileOpening: 0, loadsAfter: [TLS_URL], recovered: Option.some(77) });
    }),
  );

  it.effect(
    "one speculative session whose initialConfig never settles does not disable prewarm for later ones",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          resumeCachedSnapshot: false,
          prepared: preparedAt(TLS_URL),
        });
        const perSession = new Map<string, number>();
        const tagged = (tag: string, initialConfig: RpcSession.RpcSession["initialConfig"]) =>
          ({
            ...h.session(initialConfig, TLS_URL),
            client: {
              [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: () =>
                Stream.fromEffect(
                  Effect.sync(() => void perSession.set(tag, (perSession.get(tag) ?? 0) + 1)),
                ).pipe(Stream.drain, Stream.concat(Stream.never)),
            } as unknown as WsRpcProtocolClient,
          }) satisfies RpcSession.RpcSession;
        const live = tagged("live", Effect.succeed(GOOD_CONFIG) as never);
        yield* SubscriptionRef.set(h.live, Option.some(live));
        yield* settle;
        yield* SubscriptionRef.set(h.opening, Option.some(tagged("spec1", Effect.never as never)));
        yield* settle;
        yield* SubscriptionRef.set(h.opening, Option.none());
        yield* settle;
        yield* SubscriptionRef.set(
          h.opening,
          Option.some(tagged("spec2", Effect.succeed(GOOD_CONFIG) as never)),
        );
        yield* settle;
        const counts = Object.fromEntries(perSession);
        yield* Scope.close(h.stateScope, Exit.void);
        expect(counts).toEqual({ live: 1, spec2: 1 });
      }),
  );
});
