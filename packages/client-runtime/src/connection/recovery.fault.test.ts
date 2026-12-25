import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2SubscribeShellInput,
  type ServerConfig,
} from "@t3tools/contracts";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { RpcClientError } from "effect/rpc";

import { EnvironmentCacheStore } from "../platform/persistence.ts";
import { requestGuarded, RpcPermissionGuard } from "../rpc/client.ts";
import { sendWithSocketRecovery } from "../rpc/pendingSend.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type * as RpcSession from "../rpc/session.ts";
import { makeEnvironmentShellState, ShellSnapshotLoader } from "../state/shell.ts";
import { v2Project, v2ShellSnapshot } from "../state/orchestrationV2TestFixtures.ts";
import type { ConnectionCatalogEntry } from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  ConnectionTransientError,
  PrimaryConnectionTarget,
  type NetworkStatus,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "./model.ts";
import { connectionRouteId } from "./routes.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import { ConnectionTimings, MOBILE_CONNECTION_TIMINGS } from "./timings.ts";
import * as ConnectionWakeups from "./wakeups.ts";

const REMOTE_TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("env-remote-1"),
  label: "Mac via T3 Connect",
  httpBaseUrl: "https://mac.example.test",
  wsBaseUrl: "wss://mac.example.test",
});

const LOOPBACK_TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("env-local-1"),
  label: "Local Mac",
  httpBaseUrl: "http://127.0.0.1:3773",
  wsBaseUrl: "ws://127.0.0.1:3773",
});

const SERVER_CONFIG = {
  settings: DEFAULT_SERVER_SETTINGS,
  shellResumeCompletionMarker: true,
} as unknown as ServerConfig;

const CACHED_SHELL: OrchestrationV2ShellSnapshot = {
  ...v2ShellSnapshot,
  snapshotSequence: 10,
  decorationCursor: { epoch: "epoch-1", revision: 2 },
};

const socketClosed = () =>
  new RpcClientError.RpcClientError({
    reason: new RpcClientError.RpcClientDefect({
      message: "socket closed",
      cause: new Error("socket closed"),
    }),
  });

const transientError = (detail: string) =>
  new ConnectionTransientError({
    reason: "transport",
    detail,
  });

type FaultMode = "healthy" | "silent-hang" | "probe-fail";

/**
 * Reusable fault-injection harness combining the real EnvironmentSupervisor,
 * EnvironmentShellState, and sendWithSocketRecovery over scriptable sessions.
 */
const makeConnectionFaultHarness = Effect.fn("ConnectionFaultHarness.make")(function* (options: {
  readonly target: PrimaryConnectionTarget;
  readonly cachedShell?: OrchestrationV2ShellSnapshot;
  readonly mobileTimings?: boolean;
  readonly failConnectAttempts?: ReadonlySet<number>;
}) {
  const networkStatus = yield* SubscriptionRef.make<NetworkStatus>("online");
  const wakeups = yield* SubscriptionRef.make<{
    readonly seq: number;
    readonly reason: ConnectionWakeups.ConnectionWakeup;
  }>({ seq: 0, reason: "application-active" });

  const prepared: PreparedConnection = {
    environmentId: options.target.environmentId,
    label: options.target.label,
    httpBaseUrl: options.target.httpBaseUrl,
    socketUrl: `${options.target.wsBaseUrl}/ws`,
    httpAuthorization: null,
    target: options.target,
  };

  const entry: ConnectionCatalogEntry = {
    target: options.target,
    profile: Option.none(),
    enabled: true,
  };

  const connectAttempts = yield* Ref.make(0);
  const probeAttempts = yield* Ref.make(0);
  const httpSnapshotLoads = yield* Ref.make(0);
  const subscribeInputs = yield* Queue.unbounded<{
    readonly sessionAttempt: number;
    readonly input: OrchestrationV2SubscribeShellInput;
  }>();
  const shellEventQueues = new Map<number, Queue.Queue<OrchestrationV2ShellStreamItem>>();
  const faultModes = new Map<number, FaultMode>();
  const deliveredCommands = yield* Ref.make<
    Array<{ readonly sessionAttempt: number; readonly id: string }>
  >([]);

  const connectRoute = Effect.fn("FaultDriver.connectRoute")(function* (
    reportProgress: (progress: ConnectionDriver.ConnectionDriverProgress) => Effect.Effect<void>,
  ) {
    yield* reportProgress({ stage: "preparing", target: options.target });
    const attempt = yield* Ref.updateAndGet(connectAttempts, (n) => n + 1);
    if (options.failConnectAttempts?.has(attempt)) {
      return yield* transientError(`injected dial failure on attempt ${attempt}`);
    }
    yield* reportProgress({ stage: "opening", prepared });

    const events = yield* Queue.unbounded<OrchestrationV2ShellStreamItem>();
    shellEventQueues.set(attempt, events);
    faultModes.set(attempt, "healthy");
    const closed = yield* Deferred.make<never, ConnectionTransientError>();
    // A connection that is let go ends its open calls, also those on a dead line.
    const released = yield* Deferred.make<never, RpcClientError.RpcClientError>();
    yield* Effect.addFinalizer(() => Deferred.fail(released, socketClosed()));

    const client = {
      [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: (input: OrchestrationV2SubscribeShellInput) =>
        Stream.fromEffect(Queue.offer(subscribeInputs, { sessionAttempt: attempt, input })).pipe(
          Stream.drain,
          Stream.concat(Stream.fromQueue(events)),
        ),
      [ORCHESTRATION_V2_WS_METHODS.dispatchCommand]: (command: { readonly commandId: string }) =>
        Effect.suspend(() => {
          const mode = faultModes.get(attempt) ?? "healthy";
          if (mode === "silent-hang") return Deferred.await(released);
          if (mode === "probe-fail") return Effect.fail(socketClosed());
          return Ref.update(deliveredCommands, (list) => [
            ...list,
            { sessionAttempt: attempt, id: command.commandId },
          ]).pipe(Effect.as({ sequence: 11 }));
        }),
    } as unknown as WsRpcProtocolClient;

    const session: RpcSession.RpcSession = {
      client,
      initialConfig: Effect.succeed(SERVER_CONFIG),
      subscribeServerConfig: () => Stream.never,
      ready: Effect.void,
      probe: Effect.suspend(() =>
        Ref.update(probeAttempts, (n) => n + 1).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              const mode = faultModes.get(attempt) ?? "healthy";
              if (mode === "silent-hang") return Effect.never;
              if (mode === "probe-fail") {
                return Effect.fail(transientError("injected dead socket probe failure"));
              }
              return Effect.void;
            }),
          ),
        ),
      ),
      closed: Deferred.await(closed),
    };

    yield* reportProgress({ stage: "synchronizing", prepared, session });
    return { prepared, session } satisfies ConnectionDriver.EnvironmentConnectionLease;
  });

  const layer = Layer.mergeAll(
    Layer.succeed(Random.Random, {
      nextDoubleUnsafe: () => 1 - Number.EPSILON,
      nextIntUnsafe: () => 0,
    }),
    Layer.succeed(
      Connectivity.Connectivity,
      Connectivity.Connectivity.of({
        status: SubscriptionRef.get(networkStatus),
        changes: SubscriptionRef.changes(networkStatus),
      }),
    ),
    Layer.succeed(
      ConnectionWakeups.ConnectionWakeups,
      ConnectionWakeups.ConnectionWakeups.of({
        changes: SubscriptionRef.changes(wakeups).pipe(
          Stream.drop(1),
          Stream.map((event) => event.reason),
        ),
      }),
    ),
    Layer.succeed(
      ConnectionDriver.ConnectionDriver,
      ConnectionDriver.ConnectionDriver.of({
        connect: (catalogEntry, reportProgress) =>
          Effect.gen(function* () {
            yield* reportProgress({ stage: "preparing" });
            const timings = yield* ConnectionTimings;
            return yield* ConnectionDriver.connectOverRoutes(
              catalogEntry,
              () => Effect.succeed("unchecked"),
              () => connectRoute(reportProgress),
              (route, error) =>
                reportProgress({ stage: "route-failed", target: route.target, error }),
              timings.routeFallbackDelayMs,
            );
          }),
        checkRoute: () => Effect.succeed("unchecked"),
        preflight: () => Effect.succeed(true),
        prepareAhead: (_entry, route) =>
          Effect.asVoid(Effect.succeed(connectionRouteId(route.target))),
        invalidatePrepared: () => Effect.void,
      }),
    ),
    ...(options.mobileTimings ? [Layer.succeed(ConnectionTimings, MOBILE_CONNECTION_TIMINGS)] : []),
  );

  const supervisor = yield* EnvironmentSupervisor.make(entry).pipe(Effect.provide(layer));

  const cache = EnvironmentCacheStore.of({
    loadShell: () =>
      Effect.succeed(
        options.cachedShell === undefined ? Option.none() : Option.some(options.cachedShell),
      ),
    saveShell: () => Effect.void,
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

  const snapshotLoader = ShellSnapshotLoader.ShellSnapshotLoader.of({
    resumeCachedSnapshot: true,
    load: () => Ref.update(httpSnapshotLoads, (n) => n + 1).pipe(Effect.as(Option.none())),
  });

  const shellState = yield* makeEnvironmentShellState().pipe(
    Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    Effect.provideService(EnvironmentCacheStore, cache),
    Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, snapshotLoader),
    Effect.provide(layer),
  );

  const emitWakeup = (reason: ConnectionWakeups.ConnectionWakeup) =>
    SubscriptionRef.update(wakeups, (current) => ({ seq: current.seq + 1, reason }));

  const awaitSupervisor = (predicate: (state: SupervisorConnectionState) => boolean) =>
    SubscriptionRef.changes(supervisor.state).pipe(
      Stream.filter(predicate),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );

  const pushShellEvent = (sessionAttempt: number, item: OrchestrationV2ShellStreamItem) => {
    const queue = shellEventQueues.get(sessionAttempt);
    if (!queue) return Effect.die(`No shell queue for session attempt ${sessionAttempt}`);
    return Queue.offer(queue, item).pipe(Effect.asVoid);
  };

  return {
    supervisor,
    shellState,
    emitWakeup,
    awaitSupervisor,
    subscribeInputs,
    pushShellEvent,
    setFaultMode: (sessionAttempt: number, mode: FaultMode) => {
      faultModes.set(sessionAttempt, mode);
    },
    connectAttempts,
    probeAttempts,
    httpSnapshotLoads,
    deliveredCommands,
  };
});

describe("connection recovery fault-injection", () => {
  it.effect(
    "phone foreground keeps cached chats visible, replaces a hung socket speculatively, and catches up by cursor without a full refetch",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeConnectionFaultHarness({
          target: REMOTE_TARGET,
          cachedShell: CACHED_SHELL,
          mobileTimings: true,
        });

        // Cached chats are visible immediately before the network connects.
        const initialShell = yield* SubscriptionRef.get(harness.shellState);
        expect(Option.isSome(initialShell.snapshot)).toBe(true);
        expect(Option.getOrThrow(initialShell.snapshot).threads).toHaveLength(1);

        yield* harness.supervisor.connect;
        yield* harness.awaitSupervisor((s) => s.phase === "connected" && s.generation === 1);

        const firstSub = yield* Queue.take(harness.subscribeInputs);
        expect(firstSub.sessionAttempt).toBe(1);
        expect(firstSub.input).toMatchObject({
          afterSequence: 10,
          decorationCursor: { epoch: "epoch-1", revision: 2 },
        });
        yield* harness.pushShellEvent(1, {
          kind: "synchronized",
          decorationCursor: { epoch: "epoch-1", revision: 2 },
        });
        yield* SubscriptionRef.changes(harness.shellState).pipe(
          Stream.filter((s) => s.status === "live"),
          Stream.runHead,
        );

        // Track whether cached chats ever disappear during reconnect.
        const droppedCache = yield* Ref.make(false);
        yield* SubscriptionRef.changes(harness.shellState).pipe(
          Stream.runForEach((s) =>
            Option.isNone(s.snapshot) ? Ref.set(droppedCache, true) : Effect.void,
          ),
          Effect.forkScoped,
        );

        // Simulate iOS background suspension killing TCP silently without a close frame.
        harness.setFaultMode(1, "silent-hang");
        yield* harness.emitWakeup("application-active-reconnect");

        // Replacement session connects immediately via speculative dial without waiting out probe/backoff.
        yield* harness.awaitSupervisor((s) => s.phase === "connected" && s.generation === 2);

        const secondSub = yield* Queue.take(harness.subscribeInputs);
        expect(secondSub.sessionAttempt).toBe(2);
        expect(secondSub.input).toMatchObject({
          afterSequence: 10,
          decorationCursor: { epoch: "epoch-1", revision: 2 },
        });

        // Catch up incrementally with 1 missed event (no full snapshot).
        yield* harness.pushShellEvent(2, {
          kind: "project.updated",
          sequence: 11,
          project: v2Project,
        });
        yield* harness.pushShellEvent(2, {
          kind: "synchronized",
          decorationCursor: { epoch: "epoch-1", revision: 3 },
        });

        const caughtUp = yield* SubscriptionRef.changes(harness.shellState).pipe(
          Stream.filter(
            (s) =>
              s.status === "live" &&
              Option.isSome(s.snapshot) &&
              s.snapshot.value.snapshotSequence === 11,
          ),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
        expect(Option.getOrThrow(caughtUp.snapshot).decorationCursor).toEqual({
          epoch: "epoch-1",
          revision: 3,
        });
        expect(yield* Ref.get(droppedCache)).toBe(false);
        expect(yield* Ref.get(harness.httpSnapshotLoads)).toBe(0);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "queues a send across dead socket detection and a transient relay hiccup, delivering exactly once",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeConnectionFaultHarness({
          target: REMOTE_TARGET,
          cachedShell: CACHED_SHELL,
          mobileTimings: true,
          // Attempt 2 fails transiently (relay hiccup), attempt 3 succeeds.
          failConnectAttempts: new Set([2]),
        });

        yield* harness.supervisor.connect;
        yield* harness.awaitSupervisor((s) => s.phase === "connected" && s.generation === 1);

        // Session 1 dies silently; dispatch fails and probe confirms it is dead.
        harness.setFaultMode(1, "probe-fail");

        const sendFiber = yield* sendWithSocketRecovery(
          Effect.gen(function* () {
            const current = Option.getOrThrow(
              yield* SubscriptionRef.get(harness.supervisor.session),
            );
            return yield* (
              current.client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand] as unknown as (cmd: {
                readonly commandId: string;
              }) => Effect.Effect<{ readonly sequence: number }, RpcClientError.RpcClientError>
            )({ commandId: "cmd-queued-once" });
          }),
        ).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, harness.supervisor),
          Effect.forkChild,
        );

        // Wait for attempt 2 to fail into backoff, then wake immediately on network recovery.
        yield* harness.awaitSupervisor((s) => s.phase === "backoff");
        yield* harness.emitWakeup("network-changed");
        yield* harness.awaitSupervisor((s) => s.phase === "connected" && s.generation === 2);

        const result = yield* Fiber.join(sendFiber);
        expect(result).toEqual({ sequence: 11 });
        expect(yield* Ref.get(harness.deliveredCommands)).toEqual([
          { sessionAttempt: 3, id: "cmd-queued-once" },
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect("sends a phone's answer again when its connection had died without a word", () =>
    Effect.gen(function* () {
      const harness = yield* makeConnectionFaultHarness({
        target: REMOTE_TARGET,
        cachedShell: CACHED_SHELL,
        mobileTimings: true,
      });
      yield* harness.supervisor.connect;
      yield* harness.awaitSupervisor((s) => s.phase === "connected" && s.generation === 1);
      harness.setFaultMode(1, "silent-hang");

      const sendFiber = yield* sendWithSocketRecovery(
        requestGuarded(ORCHESTRATION_V2_WS_METHODS.dispatchCommand, {
          commandId: "cmd-answer",
        } as never),
      ).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, harness.supervisor),
        Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void } as never),
        Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        Effect.forkChild,
      );
      // The phone gives up on an answer after 30 seconds, sooner than it finds the line dead.
      for (let second = 0; second < 45; second += 1) yield* TestClock.adjust("1 second");

      expect(yield* Fiber.join(sendFiber)).toEqual({ sequence: 11 });
      expect(yield* Ref.get(harness.deliveredCommands)).toEqual([
        { sessionAttempt: 2, id: "cmd-answer" },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "ignores network-changed bursts on a loopback primary without probing or resubscribing",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeConnectionFaultHarness({
          target: LOOPBACK_TARGET,
          cachedShell: CACHED_SHELL,
        });

        yield* harness.supervisor.connect;
        yield* harness.awaitSupervisor((s) => s.phase === "connected" && s.generation === 1);
        const firstSub = yield* Queue.take(harness.subscribeInputs);
        expect(firstSub.sessionAttempt).toBe(1);
        yield* harness.pushShellEvent(1, {
          kind: "synchronized",
          decorationCursor: { epoch: "epoch-1", revision: 2 },
        });
        yield* SubscriptionRef.changes(harness.shellState).pipe(
          Stream.filter((s) => s.status === "live"),
          Stream.runHead,
        );

        for (let i = 0; i < 10; i += 1) {
          yield* harness.emitWakeup("network-changed");
          yield* TestClock.adjust("50 millis");
        }

        expect(yield* Ref.get(harness.connectAttempts)).toBe(1);
        expect(yield* Ref.get(harness.probeAttempts)).toBe(0);
        expect(yield* Queue.size(harness.subscribeInputs)).toBe(0);
      }).pipe(Effect.scoped),
  );

  it.effect("resumes immediately from backoff on wake instead of waiting out the timer", () =>
    Effect.gen(function* () {
      const harness = yield* makeConnectionFaultHarness({
        target: REMOTE_TARGET,
        cachedShell: CACHED_SHELL,
        failConnectAttempts: new Set([1, 2]),
      });

      yield* harness.supervisor.connect;
      yield* harness.awaitSupervisor((s) => s.phase === "backoff" && s.attempt === 1);
      // Advance past the first backoff (2s) so attempt 2 fails into a 4s backoff.
      yield* TestClock.adjust("2 seconds");
      yield* harness.awaitSupervisor((s) => s.phase === "backoff" && s.attempt === 2);

      // Emit wake ("application-active") immediately (0ms elapsed into the 4s backoff).
      yield* harness.emitWakeup("application-active");
      yield* harness.awaitSupervisor((s) => s.phase === "connected" && s.generation === 1);
      expect(yield* Ref.get(harness.connectAttempts)).toBe(3);
    }).pipe(Effect.scoped),
  );
});
