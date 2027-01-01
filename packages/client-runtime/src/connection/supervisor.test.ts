import {
  AuthStandardClientScopes,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EventId,
  MessageId,
  type OrchestrationV2ThreadProjection,
  ORCHESTRATION_V2_WS_METHODS,
  type ServerConfig,
} from "@t3tools/contracts";
import { ServerConfigStreamWireEvent } from "@t3tools/contracts/serverConfigWire";
import { sendWithSocketRecovery } from "../rpc/pendingSend.ts";
import { RelayClientTracer } from "@t3tools/shared/relayTracing";
import { it } from "@effect/vitest";
import { describe, expect } from "vite-plus/test";
import * as Schema from "effect/Schema";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as References from "effect/References";
import * as Scope from "effect/Scope";
import { EnvironmentCacheStore } from "../platform/persistence.ts";
import { makeEnvironmentThreadState } from "../state/threads.ts";
import * as ThreadSnapshotLoader from "../state/threadSnapshotHttp.ts";
import { makeEnvironmentShellState, ShellSnapshotLoader } from "../state/shell.ts";
import { v2Projection, v2ShellSnapshot, v2ThreadId } from "../state/orchestrationV2TestFixtures.ts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { setLoadMarkSink, type LoadMarkDetail } from "../loadMarks.ts";
import * as Tracer from "effect/Tracer";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as TokenStore from "../authorization/tokenStore.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import * as RpcHttp from "../rpc/http.ts";
import { subscribe } from "../rpc/client.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import { fetchEnvironmentSessionState } from "../state/session.ts";
import type { ConnectionCatalogEntry, ConnectionRoute } from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionDriver from "./driver.ts";
import { BearerConnectionProfile } from "./catalog.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  type ConnectionAttemptError,
  type ConnectionTarget,
  type NetworkStatus,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "./model.ts";
import * as RpcSession from "../rpc/session.ts";
import { presentConnectionState } from "./presentation.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import {
  ConnectionTimings,
  DEFAULT_CONNECTION_TIMINGS,
  MOBILE_CONNECTION_TIMINGS,
  WEB_CONNECTION_TIMINGS,
} from "./timings.ts";
import * as ConnectionWakeups from "./wakeups.ts";
import { connectionRouteId, entryWithRoutes, isLearned, mergeLearnedRoutes } from "./routes.ts";
import { NETWORK_BLOCKING_HINT } from "../errors/network.ts";
import { NetworkTiming, makeNetworkTiming, RequestProgress } from "./networkTiming.ts";

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const RELAY_TARGET = new RelayConnectionTarget({
  environmentId: TARGET.environmentId,
  label: TARGET.label,
});

const TARGET_ENTRY: ConnectionCatalogEntry = {
  target: TARGET,
  profile: Option.none(),
  enabled: true,
};

const RELAY_ENTRY: ConnectionCatalogEntry = {
  target: RELAY_TARGET,
  profile: Option.none(),
  enabled: true,
};

const PREPARED_CONNECTION: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: "wss://environment.example.test/ws",
  httpAuthorization: null,
  target: TARGET,
};

const TEST_RPC_CLIENT = {} as WsRpcProtocolClient;

// The phone app's own timings.
const REDIALING_TIMINGS = { ...MOBILE_CONNECTION_TIMINGS, redialAfterMs: 3_000 };

const LAN_TARGET = new BearerConnectionTarget({
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  connectionId: "bearer:lan",
});
const LAN_ROUTE: ConnectionRoute = {
  target: LAN_TARGET,
  profile: Option.some(
    new BearerConnectionProfile({
      connectionId: LAN_TARGET.connectionId,
      environmentId: TARGET.environmentId,
      label: TARGET.label,
      httpBaseUrl: "http://192.168.1.10:3773/",
      wsBaseUrl: "ws://192.168.1.10:3773/",
    }),
  ),
};
// A computer reached through a tunnel the own server holds.
const TUNNEL_TARGET = new BearerConnectionTarget({
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  connectionId: "bearer:tunnel",
});
const TUNNEL_ENTRY: ConnectionCatalogEntry = {
  target: TUNNEL_TARGET,
  profile: Option.some(
    new BearerConnectionProfile({
      connectionId: TUNNEL_TARGET.connectionId,
      environmentId: TARGET.environmentId,
      label: TARGET.label,
      httpBaseUrl: "http://sshcode-tower.localhost:3774/",
      wsBaseUrl: "ws://sshcode-tower.localhost:3774/",
    }),
  ),
  alternateRoutes: [LAN_ROUTE],
  enabled: true,
};
const TUNNEL_THEN_RELAY_ENTRY: ConnectionCatalogEntry = {
  ...TUNNEL_ENTRY,
  alternateRoutes: [{ target: RELAY_TARGET, profile: Option.none() }],
};
// LAN first, T3 Connect as the fallback.
const LAN_THEN_RELAY_ENTRY: ConnectionCatalogEntry = {
  target: LAN_ROUTE.target,
  profile: LAN_ROUTE.profile,
  alternateRoutes: [{ target: RELAY_TARGET, profile: Option.none() }],
  enabled: true,
};

function preparedFor(target: ConnectionTarget): PreparedConnection {
  return { ...PREPARED_CONNECTION, target };
}

function transient(message = "Connection failed.") {
  return new ConnectionTransientError({
    reason: "transport",
    detail: message,
  });
}

function timedOut() {
  return new ConnectionTransientError({ reason: "timeout", detail: "No answer." });
}

function blocked(message = "Authentication required.") {
  return new ConnectionBlockedError({
    reason: "authentication",
    detail: message,
  });
}

function identityRefusal() {
  return new ConnectionBlockedError({
    reason: "configuration",
    identityChanged: true,
    detail:
      "Test environment answered with a different identity. If it was reset on purpose, remove this computer from this device, then add it again.",
  });
}

function awaitState(
  state: SubscriptionRef.SubscriptionRef<SupervisorConnectionState>,
  predicate: (value: SupervisorConnectionState) => boolean,
) {
  return SubscriptionRef.changes(state).pipe(
    Stream.filter(predicate),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );
}

const eventuallyState = Effect.fn("TestConnectionHarness.eventuallyState")(function* (
  state: SubscriptionRef.SubscriptionRef<SupervisorConnectionState>,
  predicate: (value: SupervisorConnectionState) => boolean,
) {
  let lastState = yield* SubscriptionRef.get(state);
  for (let iteration = 0; iteration < 100; iteration += 1) {
    lastState = yield* SubscriptionRef.get(state);
    if (predicate(lastState)) {
      return lastState;
    }
    yield* Effect.yieldNow;
  }
  return yield* Effect.die(
    new Error(
      `Expected supervisor state was not observed. Last state: phase=${lastState.phase}, stage=${lastState.stage ?? "none"}, attempt=${lastState.attempt}, generation=${lastState.generation}`,
    ),
  );
});

const makeHarness = Effect.fn("TestConnectionHarness.make")(function* (options?: {
  readonly client?: WsRpcProtocolClient;
  readonly networkStatus?: NetworkStatus;
  readonly prepare?: (
    attempt: number,
    target: ConnectionTarget,
  ) => Effect.Effect<PreparedConnection, ConnectionAttemptError>;
  readonly ready?: (attempt: number) => Effect.Effect<void, ConnectionAttemptError>;
  readonly release?: (attempt: number) => Effect.Effect<void>;
  readonly openDurationMs?: number | ((attempt: number) => number);
  readonly pingRoundTripMs?: number;
  /** When the heartbeat above came back; at any time, unless this says so. */
  readonly pingMeasuredAt?: (attempt: number) => bigint | undefined;
  readonly responseTimeoutMs?: (minimumMs: number) => number;
  readonly probe?: (attempt: number) => Effect.Effect<void, ConnectionAttemptError>;
  readonly receivedAt?: Effect.Effect<bigint> | ((attempt: number) => Effect.Effect<bigint>);
  readonly silenceSince?: Effect.Effect<bigint> | ((attempt: number) => Effect.Effect<bigint>);
  readonly rpcReceivedAt?: Effect.Effect<bigint>;
  readonly inboundFrames?: Effect.Effect<number>;
  readonly awaitingReply?: Effect.Effect<boolean>;
  readonly onCloseWatchInterrupted?: (attempt: number) => Effect.Effect<void>;
  readonly configSnapshots?: Stream.Stream<ServerConfig>;
  readonly initialConfig?: (attempt: number) => Effect.Effect<ServerConfig, ConnectionAttemptError>;
  readonly checkRoute?: (route: ConnectionRoute) => Effect.Effect<ConnectionDriver.RouteCheck>;
  readonly lastGoodRouteId?: string;
}) {
  const networkStatus = yield* SubscriptionRef.make<NetworkStatus>(
    options?.networkStatus ?? "online",
  );
  const prepareCount = yield* Ref.make(0);
  const preparedAhead = yield* Ref.make<ReadonlyArray<string>>([]);
  const invalidatedPrepared = yield* Ref.make(0);
  const sessionCount = yield* Ref.make(0);
  const releaseCount = yield* Ref.make(0);
  const wakeups = yield* SubscriptionRef.make<{
    readonly sequence: number;
    readonly reason: ConnectionWakeups.ConnectionWakeup;
  }>({
    sequence: 0,
    reason: "application-active",
  });
  const closedSessions = yield* Ref.make<
    ReadonlyArray<Deferred.Deferred<never, ConnectionTransientError>>
  >([]);

  const connectivity = Connectivity.Connectivity.of({
    status: SubscriptionRef.get(networkStatus),
    changes: SubscriptionRef.changes(networkStatus),
  });

  const prepare = Effect.fn("TestConnectionDriver.prepare")(function* (target: ConnectionTarget) {
    const attempt = yield* Ref.updateAndGet(prepareCount, (count) => count + 1);
    if (options?.prepare) {
      return yield* options.prepare(attempt, target);
    }
    return PREPARED_CONNECTION;
  });

  const checkRoute = (route: ConnectionRoute) =>
    options?.checkRoute?.(route) ?? Effect.succeed<ConnectionDriver.RouteCheck>("unchecked");

  const connectRoute = Effect.fn("TestConnectionDriver.connectRoute")(function* (
    target: ConnectionTarget,
    reportProgress: (progress: ConnectionDriver.ConnectionDriverProgress) => Effect.Effect<void>,
  ) {
    yield* reportProgress({ stage: "preparing", target });
    const prepared = yield* prepare(target);
    yield* reportProgress({ stage: "opening", prepared });

    const attempt = yield* Ref.updateAndGet(sessionCount, (count) => count + 1);
    const closed = yield* Deferred.make<never, ConnectionTransientError>();
    yield* Ref.update(closedSessions, (sessions) => [...sessions, closed]);

    const session = yield* Effect.acquireRelease(
      Effect.succeed({
        client: options?.client ?? TEST_RPC_CLIENT,
        ...(options?.configSnapshots === undefined
          ? {}
          : { configSnapshots: options.configSnapshots }),
        initialConfig:
          options?.initialConfig?.(attempt) ??
          Effect.die(new Error("Initial config is not used by supervisor tests.")),
        subscribeServerConfig: (input) => TEST_RPC_CLIENT.subscribeServerConfig(input),
        ready: options?.ready?.(attempt) ?? Effect.void,
        ...(options?.openDurationMs === undefined
          ? {}
          : {
              openDurationMs: Effect.succeed(
                typeof options.openDurationMs === "function"
                  ? options.openDurationMs(attempt)
                  : options.openDurationMs,
              ),
            }),
        ...(options?.pingRoundTripMs === undefined
          ? {}
          : {
              pingRoundTrip: Clock.monotonicTimeNanos.pipe(
                Effect.map((now) => {
                  const measuredAt = options.pingMeasuredAt ? options.pingMeasuredAt(attempt) : now;
                  return measuredAt === undefined
                    ? undefined
                    : { milliseconds: options.pingRoundTripMs!, measuredAt };
                }),
              ),
            }),
        ...(options?.responseTimeoutMs === undefined
          ? {}
          : {
              responseTimeoutMs: (minimumMs: number) =>
                Effect.succeed(options.responseTimeoutMs!(minimumMs)),
            }),
        probe: options?.probe?.(attempt) ?? Effect.void,
        ...(options?.receivedAt === undefined
          ? {}
          : {
              receivedAt:
                typeof options.receivedAt === "function"
                  ? options.receivedAt(attempt)
                  : options.receivedAt,
            }),
        ...(options?.silenceSince === undefined
          ? {}
          : {
              silenceSince:
                typeof options.silenceSince === "function"
                  ? options.silenceSince(attempt)
                  : options.silenceSince,
            }),
        ...(options?.rpcReceivedAt === undefined ? {} : { rpcReceivedAt: options.rpcReceivedAt }),
        ...(options?.inboundFrames === undefined ? {} : { inboundFrames: options.inboundFrames }),
        ...(options?.awaitingReply === undefined ? {} : { awaitingReply: options.awaitingReply }),
        closed: Deferred.await(closed).pipe(
          Effect.onInterrupt(() => options?.onCloseWatchInterrupted?.(attempt) ?? Effect.void),
        ),
      } satisfies RpcSession.RpcSession),
      () =>
        Ref.update(releaseCount, (count) => count + 1).pipe(
          Effect.andThen(options?.release?.(attempt) ?? Effect.void),
        ),
    );

    yield* reportProgress({ stage: "synchronizing", prepared, session });
    yield* session.ready;
    return { prepared, session } satisfies ConnectionDriver.EnvironmentConnectionLease;
  });

  const connect = Effect.fn("TestConnectionDriver.connect")(function* (
    entry: ConnectionCatalogEntry,
    reportProgress: (progress: ConnectionDriver.ConnectionDriverProgress) => Effect.Effect<void>,
  ) {
    yield* reportProgress({ stage: "preparing" });
    const timings = yield* ConnectionTimings;
    return yield* ConnectionDriver.connectOverRoutes(
      entry,
      checkRoute,
      (route) => connectRoute(route.target, reportProgress),
      (route, error) => reportProgress({ stage: "route-failed", target: route.target, error }),
      timings.routeFallbackDelayMs,
      options?.lastGoodRouteId,
    );
  });

  const layerDependencies = Layer.mergeAll(
    // Jitter at its maximum, so each retry waits exactly its ceiling: 2s, 4s, 8s...
    Layer.succeed(Random.Random, {
      nextDoubleUnsafe: () => 1 - Number.EPSILON,
      nextIntUnsafe: () => 0,
    }),
    Layer.succeed(Connectivity.Connectivity, connectivity),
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
        connect,
        checkRoute: (_entry, route) => checkRoute(route),
        preflight: (_entry, route) =>
          checkRoute(route).pipe(Effect.map((check) => check === "answered")),
        prepareAhead: (_entry, route) =>
          Ref.update(preparedAhead, (routes) => [...routes, connectionRouteId(route.target)]),
        invalidatePrepared: () => Ref.update(invalidatedPrepared, (count) => count + 1),
      }),
    ),
  );

  return {
    dependencies: layerDependencies,
    prepareCount,
    preparedAhead,
    invalidatedPrepared,
    sessionCount,
    releaseCount,
    setNetworkStatus: (status: NetworkStatus) => SubscriptionRef.set(networkStatus, status),
    wake: (reason: ConnectionWakeups.ConnectionWakeup) =>
      SubscriptionRef.update(wakeups, (event) => ({
        sequence: event.sequence + 1,
        reason,
      })),
    closeFirstSession: Effect.gen(function* () {
      const [first] = yield* Ref.get(closedSessions);
      yield* Deferred.fail(first!, transient("Relay disconnected."));
    }),
    closeLatestSession: Effect.fn("TestConnectionHarness.closeLatestSession")(function* (
      exit: Exit.Exit<never, ConnectionTransientError> = Exit.fail(transient("Session closed.")),
    ) {
      const sessions = yield* Ref.get(closedSessions);
      const latest = sessions.at(-1);
      if (latest) {
        yield* Deferred.done(latest, exit);
      }
    }),
  };
});

const encodeConfigEvent = Schema.encodeSync(ServerConfigStreamWireEvent);

function recordLogs(logs: Array<unknown>, annotations?: Array<unknown>) {
  return Logger.layer(
    [
      Logger.make(({ message, fiber }) => {
        logs.push(message);
        annotations?.push(fiber.getRef(References.CurrentLogAnnotations));
      }),
    ],
    { mergeWithExisting: false },
  );
}

const mobileConfig: ServerConfig = {
  environment: {
    environmentId: TARGET.environmentId,
    label: TARGET.label,
    platform: { os: "darwin", arch: "arm64" },
    serverVersion: "test",
    capabilities: { repositoryIdentity: true, connectionProbe: true },
  },
  cwd: "/workspace",
  keybindingsConfigPath: "/workspace/keybindings.json",
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie", "bearer-access-token"],
    sessionCookieName: "test",
  },
  keybindings: [],
  issues: [],
  providers: [],
  availableEditors: [],
  observability: {
    logsDirectoryPath: "/workspace/logs",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
    otlpLogsEnabled: false,
  },
  settings: DEFAULT_SERVER_SETTINGS,
  threadResumeCompletionMarker: true,
  shellResumeCompletionMarker: true,
};
const savedChat: OrchestrationV2ThreadProjection = {
  ...v2Projection,
  messages: (["user", "assistant"] as const).map((role) => ({
    id: MessageId.make(role),
    role,
    threadId: v2ThreadId,
    runId: null,
    nodeId: null,
    text: role === "user" ? "How is the build?" : "The build passed.",
    streaming: false,
    createdAt: v2Projection.updatedAt,
    updatedAt: v2Projection.updatedAt,
    attachments: [],
    createdBy: "user",
    creationSource: "mobile",
  })),
};
const updatedThread = { ...savedChat.thread, title: "Build results" };
const freshSnapshot = { snapshotSequence: 8, projection: { ...savedChat, thread: updatedThread } };
const updatedShell = { ...v2ShellSnapshot.threads[0]!, title: updatedThread.title };
const freshShell = { ...v2ShellSnapshot, snapshotSequence: 8, threads: [updatedShell] };

// Virtual time at the same load marks the mobile client records. The local cache
// takes 8 ms; each fake transport response takes one RTT. The second ticket
// request loses its path and will only answer with the mobile HTTP timeout.
describe("mobile connection latency", () => {
  it.effect.each([40, 150, 600].flatMap((rtt) => [true, false].map((cached) => ({ rtt, cached }))))(
    "recovers the open chat at $rtt ms RTT with cached=$cached",
    ({ rtt, cached }) =>
      Effect.gen(function* () {
        const clock = yield* Clock.Clock;
        const marks = new Map<string, number[]>();
        setLoadMarkSink((name) => {
          const times = marks.get(name) ?? [];
          times.push(clock.currentTimeMillisUnsafe());
          marks.set(name, times);
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => setLoadMarkSink(null)));
        const requests: string[] = [];
        const roundTrip = (name: string) =>
          Effect.sync(() => requests.push(name)).pipe(Effect.andThen(Effect.sleep(rtt)));
        const marker = { kind: "synchronized" as const };
        const resume = <A>(name: string, after: number | undefined, update: A) =>
          Stream.fromEffect(roundTrip(name)).pipe(
            Stream.flatMap(() => Stream.fromIterable(after === 7 ? [update, marker] : [marker])),
            Stream.concat(Stream.never),
          );
        const stalled = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          client: {
            [ORCHESTRATION_V2_WS_METHODS.subscribeThread]: ({
              afterSequence,
            }: {
              afterSequence?: number;
            }) =>
              resume("thread", afterSequence, {
                kind: "event",
                sequence: 8,
                event: {
                  id: EventId.make("rename"),
                  type: "thread.metadata-updated",
                  threadId: v2ThreadId,
                  occurredAt: savedChat.updatedAt,
                  payload: updatedThread,
                },
              }),
            [ORCHESTRATION_V2_WS_METHODS.subscribeShell]: ({
              afterSequence,
            }: {
              afterSequence?: number;
            }) =>
              resume("shell", afterSequence, {
                kind: "thread.updated",
                sequence: 8,
                location: "active",
                thread: updatedShell,
              }),
          } as unknown as WsRpcProtocolClient,
          prepare: (attempt) =>
            attempt === 2
              ? Deferred.succeed(stalled, undefined).pipe(
                  Effect.andThen(Effect.sleep(MOBILE_CONNECTION_TIMINGS.connectRequestTimeoutMs)),
                  Effect.andThen(Effect.fail(transient("Ticket request timed out"))),
                )
              : roundTrip("descriptor").pipe(
                  Effect.andThen(roundTrip("ticket")),
                  Effect.as(preparedFor(LAN_TARGET)),
                ),
          ready: () => roundTrip("open").pipe(Effect.andThen(roundTrip("config"))),
          initialConfig: () => Effect.succeed(mobileConfig),
          probe: () => roundTrip("probe"),
        });
        const supervisor = yield* EnvironmentSupervisor.make(
          { ...LAN_ROUTE, enabled: true },
          {
            initiallyDesired: true,
          },
        ).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        );
        const advance = (ms: number) =>
          Effect.gen(function* () {
            yield* TestClock.adjust(ms);
            for (let turn = 0; turn < 12; turn++) yield* Effect.yieldNow;
          });
        const snapshot = { snapshotSequence: 7, projection: savedChat };
        const snapshotSizes: number[] = [];
        const snapshotResponse = <T>(name: string, value: T) =>
          roundTrip(name).pipe(
            Effect.tap(() =>
              Effect.sync(() =>
                snapshotSizes.push(new TextEncoder().encode(JSON.stringify(value)).length),
              ),
            ),
            Effect.as(value),
          );
        const cache = Layer.mock(EnvironmentCacheStore)({
          loadShell: () =>
            Effect.sleep(8).pipe(
              Effect.as(
                cached ? Option.some({ ...v2ShellSnapshot, snapshotSequence: 7 }) : Option.none(),
              ),
            ),
          loadThread: () =>
            Effect.sleep(8).pipe(Effect.as(cached ? Option.some(snapshot) : Option.none())),
          saveShell: () => Effect.void,
          saveThread: () => Effect.void,
          retainThread: () => Effect.void,
        });
        const states = yield* Effect.all(
          [makeEnvironmentShellState(), makeEnvironmentThreadState(v2ThreadId)],
          {
            concurrency: "unbounded",
          },
        ).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(ShellSnapshotLoader.ShellSnapshotLoader, {
            resumeCachedSnapshot: true,
            load: () => snapshotResponse("shell.http", freshShell).pipe(Effect.asSome),
          }),
          Effect.provideService(ThreadSnapshotLoader.ThreadSnapshotLoader, {
            load: () =>
              snapshotResponse("thread.http", freshSnapshot).pipe(
                Effect.map((value) => ({ _tag: "present" as const, snapshot: value })),
              ),
          }),
          Effect.provide(Layer.merge(cache, harness.dependencies)),
          Effect.forkScoped,
        );
        yield* advance(0);
        yield* advance(8);
        const [shell, thread] = yield* Fiber.join(states);
        if (cached) {
          expect(Option.getOrThrow((yield* SubscriptionRef.get(thread)).data).messages).toEqual(
            savedChat.messages,
          );
          expect(
            Option.getOrThrow((yield* SubscriptionRef.get(shell)).snapshot).threads[0]?.title,
          ).toBe(savedChat.thread.title);
        }
        yield* advance(rtt - 8);
        for (let turn = 0; turn < 5; turn++) yield* advance(rtt);
        expect(Option.getOrThrow((yield* SubscriptionRef.get(shell)).snapshot).threads).toEqual([
          updatedShell,
        ]);
        expect((yield* SubscriptionRef.get(shell)).status).toBe("live");
        expect((yield* SubscriptionRef.get(thread)).status).toBe("live");
        expect(requests.slice().sort()).toEqual([
          "config",
          "descriptor",
          "open",
          "shell",
          ...(cached ? [] : ["shell.http"]),
          "thread",
          ...(cached ? [] : ["thread.http"]),
          "ticket",
        ]);
        yield* advance(4_000);
        const wokeAt = yield* Clock.currentTimeMillis;
        yield* harness.wake("application-active-reconnect");
        yield* advance(0);
        yield* advance(rtt);
        yield* advance(rtt);
        // Probe verifies the live lease in 1 RTT (`leaseVerified`), then shell/thread resync in 1 RTT.
        expect(marks.get("thread.live")?.[1]).toBe(wokeAt + 2 * rtt);
        // Regaining focus without ever entering background needs only a liveness probe.
        yield* advance(4_000);
        const beforeFocus = requests.length;
        yield* harness.wake("application-focus");
        yield* advance(0);
        const focusStatus = (yield* SubscriptionRef.get(thread)).status;
        yield* advance(rtt);
        expect({ requests: requests.slice(beforeFocus).sort(), focusStatus }).toEqual({
          requests: ["probe"],
          focusStatus: "live",
        });
        const droppedAt = yield* Clock.currentTimeMillis;
        yield* harness.closeLatestSession();
        yield* advance(0);
        yield* advance(2_000);
        yield* Deferred.await(stalled);
        expect(Option.getOrNull((yield* SubscriptionRef.get(thread)).data)).toEqual(
          freshSnapshot.projection,
        );
        yield* harness.wake("network-changed");
        yield* advance(0);
        for (let turn = 0; turn < 5; turn++) yield* advance(rtt);
        yield* advance(20_000 - 5 * rtt);
        yield* advance(4_000);
        for (let turn = 0; turn < 5; turn++) yield* advance(rtt);
        const live = marks.get("thread.live")!;
        const recoverMs = live[2]! - droppedAt;
        const sample = {
          rtt,
          cachedMs: cached ? marks.get("thread.cached")?.[0] : null,
          freshMs: cached ? live[0] : marks.get("thread.http.applied")?.[0],
          liveMs: live[0],
          recoverMs,
          firstConfigBytes: new TextEncoder().encode(
            JSON.stringify(
              encodeConfigEvent({
                version: 1,
                type: "snapshot",
                config: mobileConfig,
              }),
            ),
          ).length,
          snapshotSizes,
          snapshotBytes: snapshotSizes.reduce((sum, size) => sum + size, 0),
        };
        yield* Console.log(JSON.stringify(sample)).pipe(
          Effect.provideService(Console.Console, Console.Console.defaultValue()),
        );
        expect(sample.cachedMs).toBe(cached ? 8 : null);
        // Pipelined subscribeShell/subscribeThread on `openingSession` overlaps with initialConfig,
        // saving 1 RTT on cached resume (4*rtt vs 5*rtt) and overlapping HTTP bootstrap when uncached.
        expect(sample.freshMs).toBe((cached ? 4 : 3) * rtt);
        expect(sample.snapshotBytes > 0).toBe(!cached);
        expect(live).toHaveLength(3);
        expect(live[0]).toBe(4 * rtt);
        expect(recoverMs, JSON.stringify(sample)).toBe(2_000 + 4 * rtt);
      }).pipe(Effect.scoped),
  );
});

describe("retryDelayMs", () => {
  it("doubles from 2 seconds to a 5 minute cap, jittered within the upper half of each step", () => {
    const ceilings = [2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000];
    for (const [failureCount, ceiling] of [...ceilings, 300_000].entries()) {
      expect(EnvironmentSupervisor.retryDelayMs(failureCount, 0)).toBe(ceiling / 2);
      expect(EnvironmentSupervisor.retryDelayMs(failureCount, 0.5)).toBe((ceiling * 3) / 4);
      expect(EnvironmentSupervisor.retryDelayMs(failureCount, 1 - Number.EPSILON)).toBe(ceiling);
    }
  });

  it("sizes a resume probe to the round trip, within 1 second and the quick budget", () => {
    expect(EnvironmentSupervisor.resumeProbeBudgetMs(undefined, 8_000)).toBe(8_000);
    expect(EnvironmentSupervisor.resumeProbeBudgetMs(12, 8_000)).toBe(1_000);
    expect(EnvironmentSupervisor.resumeProbeBudgetMs(400, 8_000)).toBe(3_150);
    expect(EnvironmentSupervisor.resumeProbeBudgetMs(2_000, 8_000)).toBe(12_750);
  });

  it("stops doubling at a phone's 30 second cap", () => {
    const cap = MOBILE_CONNECTION_TIMINGS.retryMaxDelayMs;
    expect(EnvironmentSupervisor.retryDelayMs(3, 0, cap)).toBe(8_000);
    expect(EnvironmentSupervisor.retryDelayMs(4, 1 - Number.EPSILON, cap)).toBe(30_000);
    expect(EnvironmentSupervisor.retryDelayMs(12, 0, cap)).toBe(15_000);
  });
});

describe("EnvironmentSupervisor", () => {
  it.effect("exports each relay setup as a standalone linked trace that ends at readiness", () =>
    Effect.gen(function* () {
      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            spans.push(span);
          };
          return span;
        },
      });
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 1 ? Effect.fail(transient()) : Effect.succeed(PREPARED_CONNECTION),
      });
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(RelayClientTracer, Option.some(tracer)),
      );

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );
      const firstAttempt = spans.find((span) => span.name === "relay.connection.attempt");
      expect(firstAttempt).toBeDefined();

      yield* TestClock.adjust("3 seconds");
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      const attempts = spans.filter((span) => span.name === "relay.connection.attempt");
      expect(attempts).toHaveLength(2);
      expect(attempts[0]?.traceId).not.toBe(attempts[1]?.traceId);
      expect(attempts[1]?.links.map((link) => link.span.spanId)).toContain(attempts[0]?.spanId);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("does not attempt a connection until it is desired", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY).pipe(
        Effect.provide(harness.dependencies),
      );

      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("available");
      expect(yield* Ref.get(harness.prepareCount)).toBe(0);
    }),
  );

  it.effect("does not let the initial connect signal cancel the first attempt", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY).pipe(
        Effect.provide(harness.dependencies),
      );

      yield* supervisor.connect;
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
    }),
  );

  it.effect("says whether the live connection is encrypted end to end", () =>
    Effect.gen(function* () {
      // Bug covered: a T3 Connect connection gave no sign of being encrypted or not, so one
      // that had been moved to plaintext looked the same as one that had not.
      const relay = preparedFor(RELAY_TARGET);
      const cases: ReadonlyArray<
        readonly [PreparedConnection, SupervisorConnectionState["encryption"]]
      > = [
        [{ ...relay, e2e: true }, "end-to-end"],
        [relay, "none"],
        [{ ...relay, plaintextChosen: true }, "none-chosen"],
        // A route nobody else carries: the question does not come up.
        [PREPARED_CONNECTION, undefined],
      ];
      for (const [prepared, encryption] of cases) {
        const harness = yield* makeHarness({ prepare: () => Effect.succeed(prepared) });
        const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));
        const ready = yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        expect(ready.encryption).toBe(encryption);
        yield* supervisor.disconnect;
        const idle = yield* awaitState(supervisor.state, (state) => state.phase === "available");
        expect(idle.encryption).toBeUndefined();
      }
    }),
  );

  it.effect("waits while offline and connects immediately when the network returns", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ networkStatus: "offline" });
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "offline");
      expect(yield* Ref.get(harness.prepareCount)).toBe(0);

      yield* harness.setNetworkStatus("online");
      const ready = yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      expect(ready).toMatchObject({
        desired: true,
        network: "online",
        phase: "connected",
        attempt: 1,
        generation: 1,
        lastFailure: null,
      });
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
    }),
  );

  it.effect("resets retries when activation arrives before the network returns", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.closeLatestSession();
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );
      yield* harness.setNetworkStatus("offline");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "offline" && state.attempt === 2,
      );

      yield* harness.wake("application-active-reconnect");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "offline" && state.attempt === 1,
      );
      yield* harness.setNetworkStatus("online");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2 && state.attempt === 1,
      );
    }),
  );

  it.effect("retries forever with exponential backoff capped at five minutes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: () => Effect.fail(transient()),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);

      const delays = [
        2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000, 300_000, 300_000,
      ];
      for (const [index, delay] of delays.entries()) {
        yield* TestClock.adjust(delay - 1);
        expect(yield* Ref.get(harness.prepareCount)).toBe(index + 1);
        yield* TestClock.adjust(1);
        yield* eventuallyState(
          supervisor.state,
          (state) => state.phase === "backoff" && state.attempt === index + 2,
        );
      }

      expect(yield* Ref.get(harness.prepareCount)).toBe(delays.length + 1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("explicit retry connects while the network still reports offline", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        networkStatus: "offline",
        prepare: () => Effect.sleep("1 second").pipe(Effect.as(PREPARED_CONNECTION)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "offline");
      // The loop wakes on the earlier signal and takes the retry's flag while
      // RetryRequested is still queued, so that signal must not cancel the attempt.
      yield* supervisor.connect;
      yield* supervisor.retryNow;
      yield* TestClock.adjust("1 second");
      const settled = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" || state.phase === "offline",
      );

      expect(settled.phase).toBe("connected");
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
    }),
  );

  it.effect.each([
    { label: "cancels connection setup", retry: false, phase: "offline", sessions: 0 },
    { label: "does not cancel an explicit retry", retry: true, phase: "connected", sessions: 1 },
  ])("an offline report during setup $label", ({ retry, phase, sessions }) =>
    Effect.gen(function* () {
      const firstAttemptStarted = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        prepare: () =>
          Deferred.succeed(firstAttemptStarted, undefined).pipe(
            Effect.andThen(Effect.sleep("1 second")),
            Effect.as(PREPARED_CONNECTION),
          ),
      });
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* Deferred.await(firstAttemptStarted);
      if (retry) {
        yield* supervisor.retryNow;
      }
      yield* harness.setNetworkStatus("offline");
      yield* TestClock.adjust("1 second");
      const settled = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" || state.phase === "offline",
      );

      expect(settled.phase).toBe(phase);
      expect(yield* Ref.get(harness.sessionCount)).toBe(sessions);
    }),
  );

  it.effect("one explicit try offline waits quietly and restarts when the network returns", () =>
    Effect.gen(function* () {
      let online = false;
      const harness = yield* makeHarness({
        networkStatus: "offline",
        prepare: () => (online ? Effect.succeed(preparedFor(LAN_TARGET)) : Effect.never),
      });
      const supervisor = yield* EnvironmentSupervisor.make(
        { ...LAN_ROUTE, enabled: true },
        {
          initiallyDesired: true,
        },
      ).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, REDIALING_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "offline");
      yield* supervisor.retryNow;
      yield* awaitState(supervisor.state, (state) => state.phase === "connecting");
      yield* TestClock.adjust("20 seconds");
      const offlineAttempts = yield* Ref.get(harness.prepareCount);
      online = true;
      yield* harness.setNetworkStatus("online");
      yield* TestClock.adjust("200 millis");
      expect({
        offlineAttempts,
        afterReturn: (yield* SubscriptionRef.get(supervisor.state)).phase,
      }).toEqual({ offlineAttempts: 1, afterReturn: "connected" });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("connects to the primary environment while the device reports offline", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ networkStatus: "offline" });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      const settled = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" || state.phase === "offline",
      );

      expect(settled).toMatchObject({
        phase: "connected",
        network: "unknown",
        attempt: 1,
        lastFailure: null,
      });
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
    }),
  );

  it.effect(
    "keeps a primary attempt through an offline report and restarts it when the network returns",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          prepare: (attempt) =>
            attempt === 1
              ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.succeed(PREPARED_CONNECTION),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        yield* Deferred.await(started);
        yield* harness.setNetworkStatus("offline");
        yield* TestClock.adjust("1 second");
        expect(yield* Ref.get(harness.prepareCount)).toBe(1);

        yield* harness.setNetworkStatus("online");
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        expect(yield* Ref.get(harness.prepareCount)).toBe(2);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps the latest failure visible throughout the next connection attempt", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 1 ? Effect.fail(transient("Relay connection timed out.")) : Effect.never,
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );
      yield* TestClock.adjust("3 seconds");

      const retrying = yield* awaitState(
        supervisor.state,
        (state) =>
          state.phase === "connecting" && state.stage === "preparing" && state.attempt === 2,
      );
      expect(retrying).toMatchObject({
        phase: "connecting",
        stage: "preparing",
        attempt: 2,
        lastFailure: {
          _tag: "ConnectionTransientError",
          reason: "transport",
          message: "Relay connection timed out.",
        },
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps a working socket open while a slow server config snapshot arrives", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        ready: () => Effect.sleep("40 seconds"),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connecting" && state.stage === "synchronizing",
      );
      yield* TestClock.adjust("39 seconds");
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connecting");

      yield* TestClock.adjust("1 second");
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("retains a config transfer that keeps delivering beyond the setup budget", () =>
    Effect.gen(function* () {
      const receivedAt = yield* Ref.make(0n);
      const ready = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        ready: () => Deferred.await(ready),
        receivedAt: Ref.get(receivedAt),
        rpcReceivedAt: Ref.get(receivedAt),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.stage === "synchronizing");
      for (let part = 0; part < 3; part++) {
        yield* TestClock.adjust("40 seconds");
        yield* Ref.set(receivedAt, yield* Clock.monotonicTimeNanos);
      }
      yield* Deferred.succeed(ready, undefined);
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
    }),
  );

  it.effect.each(["pongs", "responses"] as const)(
    "bounds establishment with continuous %s during sync",
    (traffic) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          ready: () => Effect.never,
          receivedAt: Clock.monotonicTimeNanos,
          rpcReceivedAt: traffic === "responses" ? Clock.monotonicTimeNanos : Effect.succeed(0n),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));
        yield* awaitState(supervisor.state, (state) => state.stage === "synchronizing");
        yield* TestClock.adjust(traffic === "pongs" ? "90 seconds" : "5 minutes");
        expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
          phase: "backoff",
          lastFailure: { reason: "timeout" },
        });
        expect(yield* Ref.get(harness.releaseCount)).toBe(1);
      }),
  );

  it.effect.each(["status", "wakeup"] as const)(
    "forgets old network latency on a network %s change",
    (signal) =>
      Effect.gen(function* () {
        const timing = makeNetworkTiming();
        const probed = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          probe: () => Deferred.succeed(probed, undefined).pipe(Effect.asVoid),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies), Effect.provideService(NetworkTiming, timing));
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        timing.observe(TARGET.httpBaseUrl, 100_000);
        expect(timing.budget(TARGET.httpBaseUrl, 3_000)).toBe(120_000);
        if (signal === "status") {
          yield* harness.setNetworkStatus("unknown");
          yield* harness.setNetworkStatus("online");
        } else {
          yield* harness.wake("network-changed");
        }
        yield* Deferred.await(probed);
        expect(timing.budget(TARGET.httpBaseUrl, 3_000)).toBe(3_000);
      }),
  );

  it.effect("retains credential setup while HTTP bytes keep arriving", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: () =>
          Effect.gen(function* () {
            const progress = yield* RequestProgress;
            for (let part = 0; part < 6; part++) {
              yield* Effect.sleep("10 seconds");
              progress?.received();
            }
            return PREPARED_CONNECTION;
          }),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.stage === "preparing");
      yield* TestClock.adjust("60 seconds");
      yield* eventuallyState(supervisor.state, (state) => state.phase === "connected");
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
    }),
  );

  it.effect("retries when a session never becomes ready", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        ready: () => Effect.never,
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connecting" && state.stage === "synchronizing",
      );
      // 15 seconds of setup plus 75 for the snapshot; setup finished instantly.
      yield* TestClock.adjust("89 seconds");
      expect((yield* SubscriptionRef.get(supervisor.state)).stage).toBe("synchronizing");

      yield* TestClock.adjust("1 second");
      const retrying = yield* awaitState(supervisor.state, (state) => state.phase === "backoff");

      expect(retrying).toMatchObject({
        phase: "backoff",
        lastFailure: {
          _tag: "ConnectionTransientError",
          reason: "timeout",
          message: "Test environment did not respond during connection setup.",
        },
      });
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
      expect(Option.isNone(yield* SubscriptionRef.get(supervisor.prepared))).toBe(true);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("interrupts and releases a connection attempt when setup times out", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: () => Effect.never,
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connecting" && state.stage === "preparing",
      );
      yield* TestClock.adjust("15 seconds");
      const retrying = yield* eventuallyState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );

      expect(retrying).toMatchObject({
        lastFailure: {
          _tag: "ConnectionTransientError",
          reason: "timeout",
          message: "Test environment did not respond during connection setup.",
        },
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "shows a network hint for a stalled relay connection and clears it after recovery",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          prepare: (attempt) =>
            attempt === 1 ? Effect.never : Effect.succeed(PREPARED_CONNECTION),
        });
        const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        yield* awaitState(supervisor.state, (state) => state.phase === "connecting");
        yield* TestClock.adjust("15 seconds");
        const failed = yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
        expect(failed.lastFailure?.message).toBe(
          `Test environment did not respond during connection setup. ${NETWORK_BLOCKING_HINT}`,
        );

        yield* TestClock.adjust("3 seconds");
        const recovered = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected",
        );
        expect(recovered.lastFailure).toBeNull();
        expect(yield* Ref.get(harness.prepareCount)).toBe(2);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("converts unexpected driver defects into retryable failures", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 1
            ? Effect.die(new Error("Native transport defect."))
            : Effect.succeed(PREPARED_CONNECTION),
      });
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      const failed = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );
      expect(failed).toMatchObject({
        lastFailure: {
          _tag: "ConnectionTransientError",
          reason: "transport",
          message: "Test environment connection failed unexpectedly.",
        },
      });

      yield* TestClock.adjust("3 seconds");
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each([
    {
      label: "the attempt's network-status read dies",
      statusDefect: true,
      log: "Connection attempt failed with an unexpected defect.",
    },
    {
      label: "an attempt interrupts itself",
      statusDefect: false,
      log: "Connection attempt failed with an unexpected interruption.",
    },
  ])("retries after $label", ({ statusDefect, log }) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 1 && !statusDefect ? Effect.interrupt : Effect.succeed(PREPARED_CONNECTION),
      });
      const statusReads = yield* Ref.make(0);
      const logs: unknown[] = [];
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provideService(
          Connectivity.Connectivity,
          Connectivity.Connectivity.of({
            // The supervisor reads once at startup; the second read belongs to the first attempt.
            status: Ref.updateAndGet(statusReads, (count) => count + 1).pipe(
              Effect.flatMap((count) =>
                statusDefect && count === 2
                  ? Effect.die(new Error("Platform connectivity defect."))
                  : Effect.succeed("online" as const),
              ),
            ),
            changes: Stream.never,
          }),
        ),
        Effect.provide(Layer.merge(harness.dependencies, recordLogs(logs))),
      );

      const failed = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );
      expect(failed).toMatchObject({
        generation: 0,
        lastFailure: { _tag: "ConnectionTransientError", reason: "transport" },
      });
      expect(logs).toEqual([[log]]);

      const prepared = yield* Ref.get(harness.prepareCount);
      yield* TestClock.adjust("1999 millis");
      expect(yield* Ref.get(harness.prepareCount)).toBe(prepared);
      yield* TestClock.adjust("1 second");
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(yield* Ref.get(harness.prepareCount)).toBe(prepared + 1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each([
    {
      label: "is interrupted",
      closed: Exit.interrupt(),
      releaseDefect: false,
      log: "Connection attempt failed with an unexpected interruption.",
    },
    {
      label: "fails while interrupted",
      closed: Exit.failCause(
        Cause.combine(Cause.fail(transient("Session closed.")), Cause.interrupt()),
      ),
      releaseDefect: false,
      log: null,
    },
    {
      label: "closes while its release defects",
      closed: Exit.fail(transient("Session closed.")),
      releaseDefect: true,
      log: "Connection release failed with an unexpected defect.",
    },
  ])(
    "reconnects immediately when a stable direct session $label",
    ({ closed, releaseDefect, log }) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          release: (session) =>
            releaseDefect && session === 1
              ? Effect.die(new Error("Session release defect."))
              : Effect.void,
        });
        const logs: unknown[] = [];
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(Layer.merge(harness.dependencies, recordLogs(logs))));

        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 1,
        );
        yield* TestClock.adjust("1 minute");
        yield* harness.closeLatestSession(closed);
        const replaced = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        expect(logs).toEqual(log === null ? [] : [[log]]);
        expect(replaced.attempt).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "reconnects after each of three restarts in a minute while the direct link answers heartbeats",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ pingRoundTripMs: 40 });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        for (let generation = 2; generation <= 4; generation++) {
          yield* TestClock.adjust("15 seconds");
          yield* harness.closeLatestSession();
          yield* TestClock.adjust("900 millis");
          yield* eventuallyState(
            supervisor.state,
            (state) => state.phase === "connected" && state.generation === generation,
          );
        }
        expect(yield* Ref.get(harness.releaseCount)).toBe(3);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["no heartbeat", "closed immediately", "relay"])(
    "keeps backing off after short sessions (%s)",
    (reason) =>
      Effect.gen(function* () {
        const entry = reason === "relay" ? RELAY_ENTRY : TARGET_ENTRY;
        const harness = yield* makeHarness({
          ...(reason === "no heartbeat" ? {} : { pingRoundTripMs: 40 }),
          prepare: () => Effect.succeed(preparedFor(entry.target)),
        });
        const supervisor = yield* EnvironmentSupervisor.make(entry, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        if (reason !== "closed immediately") yield* TestClock.adjust("15 seconds");
        yield* harness.closeLatestSession();
        yield* eventuallyState(supervisor.state, (state) => state.phase === "backoff");
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps the first backoff delay when a stable relay session closes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: () => Effect.succeed(preparedFor(RELAY_TARGET)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* TestClock.adjust("1 minute");
      yield* harness.closeLatestSession();
      const waiting = yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
      expect(waiting.retryAt! - (yield* Clock.currentTimeMillis)).toBe(2_000);
      yield* TestClock.adjust("2 seconds");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("picks a restarted server up within a quarter of its downtime", () =>
    Effect.gen(function* () {
      let serverUp = true;
      const harness = yield* makeHarness({
        prepare: () =>
          serverUp
            ? Effect.succeed(PREPARED_CONNECTION)
            : Effect.fail(transient("The server is restarting.")),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* TestClock.adjust("1 minute");

      serverUp = false;
      yield* harness.closeLatestSession();
      yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
      for (let step = 0; step < 100; step++) yield* TestClock.adjust("100 millis");
      serverUp = true;
      // The plain ladder (2 s, 4 s, 8 s) would next try at 14 s.
      for (let step = 0; step < 25; step++) yield* TestClock.adjust("100 millis");
      const state = yield* SubscriptionRef.get(supervisor.state);
      expect({ phase: state.phase, generation: state.generation }).toEqual({
        phase: "connected",
        generation: 2,
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  /** T3 Connect only: how long after `downMs` the computer is connected again, and in how many tries. */
  const returnOverRelay = (failure: ConnectionTransientError, downMs: number) =>
    Effect.gen(function* () {
      let up = true;
      const harness = yield* makeHarness({
        prepare: () =>
          Effect.suspend(() =>
            up ? Effect.succeed(preparedFor(RELAY_TARGET)) : Effect.fail(failure),
          ),
      });
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* TestClock.adjust("1 minute");
      up = false;
      const before = yield* Ref.get(harness.prepareCount);
      yield* harness.closeLatestSession();
      yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
      for (let ms = 0; ms < downMs; ms += 100) yield* TestClock.adjust("100 millis");
      const tries = (yield* Ref.get(harness.prepareCount)) - before;
      up = true;
      for (let waitedMs = 100; waitedMs <= 60_000; waitedMs += 100) {
        yield* TestClock.adjust("100 millis");
        if ((yield* SubscriptionRef.get(supervisor.state)).phase === "connected")
          return { waitedMs, tries };
      }
      return { waitedMs: Number.POSITIVE_INFINITY, tries };
    });

  it.effect("finds a restarted computer soon while T3 Connect says it is away", () =>
    Effect.gen(function* () {
      const away = new ConnectionTransientError({
        reason: "remote-unavailable",
        detail: "The environment returned HTTP 530.",
        httpStatus: 530,
      });
      const restart = yield* returnOverRelay(away, 10_000);
      expect(restart.waitedMs).toBeLessThanOrEqual(2_600);
      // A long absence still backs off.
      const long = yield* returnOverRelay(away, 2 * 60_000);
      expect(long.waitedMs).toBeLessThanOrEqual(30_100);
      expect(long.tries).toBeLessThan(25);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("measures a new absence from its own start, not from an earlier one", () =>
    Effect.gen(function* () {
      const away = new ConnectionTransientError({
        reason: "remote-unavailable",
        detail: "The environment returned HTTP 530.",
        httpStatus: 530,
      });
      let up = false;
      const harness = yield* makeHarness({
        prepare: () =>
          Effect.suspend(() =>
            up ? Effect.succeed(preparedFor(RELAY_TARGET)) : Effect.fail(away),
          ),
        probe: () => Effect.suspend(() => (up ? Effect.void : Effect.never)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      // Away for a moment in the morning, then connected all day.
      yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
      up = true;
      yield* Effect.repeat(TestClock.adjust("1 second"), { times: 5 });
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* TestClock.adjust("8 hours");
      // The computer restarts, and coming back to the app finds its socket dead.
      up = false;
      yield* harness.wake("application-active-probe");
      for (let step = 0; step < 400; step++) yield* TestClock.adjust("100 millis");
      up = true;
      let waitedMs = 0;
      while ((yield* SubscriptionRef.get(supervisor.state)).phase !== "connected") {
        yield* TestClock.adjust("100 millis");
        waitedMs += 100;
      }
      // A quarter of the 40 seconds it was away.
      expect(waitedMs).toBeLessThanOrEqual(10_000);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("spreads clients out as before while T3 Connect itself fails", () =>
    Effect.gen(function* () {
      const down = new ConnectionTransientError({
        reason: "relay-unavailable",
        detail: "T3 Connect is unavailable.",
        source: "relay",
        relayCode: "http_503",
      });
      // 2 s, 4 s and 8 s after the loss: the third try comes at 14 s.
      expect((yield* returnOverRelay(down, 10_000)).waitedMs).toBeGreaterThan(3_000);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps the plain ladder after losing a session that just connected", () =>
    Effect.gen(function* () {
      let serverUp = true;
      const harness = yield* makeHarness({
        prepare: () =>
          serverUp ? Effect.succeed(PREPARED_CONNECTION) : Effect.fail(transient("Down.")),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      serverUp = false;
      yield* harness.closeLatestSession();
      yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
      yield* TestClock.adjust("2 seconds");
      const second = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 2,
      );
      // A session that dropped right after connecting may be flapping: 4 s, not 1 s.
      expect(second.retryAt! - (yield* Clock.currentTimeMillis)).toBe(4_000);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("restarts the loop after a defect outside an attempt", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const logs: unknown[] = [];
      let randomReads = 0;
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provideService(Random.Random, {
          // The first backoff delay dies here, outside any attempt.
          nextDoubleUnsafe: () => {
            randomReads += 1;
            if (randomReads === 1) throw new Error("Random defect.");
            return 1 - Number.EPSILON;
          },
          nextIntUnsafe: () => 0,
        }),
        Effect.provide(Layer.merge(harness.dependencies, recordLogs(logs))),
      );

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      yield* harness.closeLatestSession();
      const restarted = yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
      expect(logs).toEqual([["Connection loop failed with an unexpected defect."]]);
      expect(restarted).toMatchObject({
        attempt: 1,
        generation: 1,
        lastFailure: { _tag: "ConnectionTransientError", reason: "transport" },
        retryAt: (yield* Clock.currentTimeMillis) + 300_000,
      });

      yield* TestClock.adjust("299999 millis");
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      yield* TestClock.adjust("1 millis");
      const reconnected = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected",
      );
      expect(reconnected.generation).toBe(2);

      // A signal cuts the restarted loop's wait short.
      yield* harness.closeLatestSession();
      yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
      yield* supervisor.retryNow;
      const retried = yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(retried.generation).toBe(3);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["connecting", "connected"] as const)(
    "stops attempting when its scope closes while %s",
    (phase) =>
      Effect.gen(function* () {
        const preparing = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          prepare: () =>
            Deferred.succeed(preparing, undefined).pipe(
              Effect.andThen(
                phase === "connected" ? Effect.succeed(PREPARED_CONNECTION) : Effect.never,
              ),
            ),
        });
        const logs: unknown[] = [];
        const scope = yield* Scope.make();
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(Layer.merge(harness.dependencies, recordLogs(logs))),
          Scope.provide(scope),
        );

        yield* Deferred.await(preparing);
        yield* awaitState(supervisor.state, (state) => state.phase === phase);
        yield* Scope.close(scope, Exit.void);
        yield* TestClock.adjust("10 minutes");
        expect(logs).toEqual([]);
        expect(yield* Ref.get(harness.prepareCount)).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("explicit retry interrupts the current backoff", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 1 ? Effect.fail(transient()) : Effect.succeed(PREPARED_CONNECTION),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
      yield* supervisor.retryNow;
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
    }),
  );

  it.effect("explicit retry starts a fresh backoff sequence", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: () => Effect.fail(transient()),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );
      yield* TestClock.adjust("3 seconds");
      yield* eventuallyState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 2,
      );

      yield* supervisor.retryNow;
      yield* eventuallyState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );
      expect(yield* Ref.get(harness.prepareCount)).toBe(3);

      yield* TestClock.adjust("1999 millis");
      expect(yield* Ref.get(harness.prepareCount)).toBe(3);
      yield* TestClock.adjust("1 milli");
      yield* eventuallyState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 2,
      );
      expect(yield* Ref.get(harness.prepareCount)).toBe(4);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps blocked failures idle until an external signal requests another attempt", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 1 ? Effect.fail(blocked()) : Effect.succeed(PREPARED_CONNECTION),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "blocked");
      yield* TestClock.adjust("1 hour");
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);

      yield* supervisor.retryNow;
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("resets retries when activation wakes a blocked connection", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 1
            ? Effect.fail(transient())
            : attempt === 2
              ? Effect.fail(blocked())
              : Effect.succeed(PREPARED_CONNECTION),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );
      yield* TestClock.adjust("3 seconds");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "blocked" && state.attempt === 2,
      );

      yield* harness.wake("application-active-reconnect");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.attempt === 1,
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps a session that still answers when the network reports offline", () =>
    Effect.gen(function* () {
      const probeCount = yield* Ref.make(0);
      const harness = yield* makeHarness({
        probe: () => Ref.update(probeCount, (count) => count + 1),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      // A loopback server, or a flap shorter than the probe, keeps working.
      yield* harness.setNetworkStatus("offline");
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if ((yield* Ref.get(probeCount)) > 0) break;
        yield* Effect.yieldNow;
      }
      yield* harness.setNetworkStatus("online");
      yield* Effect.yieldNow;

      expect(yield* Ref.get(probeCount)).toBe(1);
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connected",
        generation: 1,
      });
    }),
  );

  it.effect(
    "replaces a session that misses a long resume probe while the network reports offline",
    () =>
      Effect.gen(function* () {
        const probeCount = yield* Ref.make(0);
        const harness = yield* makeHarness({
          // The first probe answers; the resume probe finds a dead socket.
          probe: (attempt) =>
            attempt === 1
              ? Ref.updateAndGet(probeCount, (count) => count + 1).pipe(
                  Effect.flatMap((count) => (count === 1 ? Effect.void : Effect.never)),
                )
              : Effect.void,
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 1,
        );
        // A wrong offline report: the probe answers, so the session stays.
        yield* harness.setNetworkStatus("offline");
        for (let attempt = 0; attempt < 100; attempt += 1) {
          if ((yield* Ref.get(probeCount)) > 0) break;
          yield* Effect.yieldNow;
        }
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);

        // The replacement connects although the network still reports offline.
        yield* harness.wake("application-active-reconnect");
        yield* TestClock.adjust("1 second");
        const replaced = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );

        expect(replaced.attempt).toBe(1);
        expect(yield* Ref.get(probeCount)).toBe(2);
        expect(yield* Ref.get(harness.sessionCount)).toBe(2);
        expect(yield* Ref.get(harness.releaseCount)).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("a long wake already trying a spare offline does not start the same dial twice", () =>
    Effect.gen(function* () {
      let online = true;
      const dial = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        prepare: () =>
          online
            ? Effect.succeed(preparedFor(LAN_TARGET))
            : Deferred.succeed(dial, undefined).pipe(Effect.andThen(Effect.never)),
        probe: () => Effect.never,
      });
      const supervisor = yield* EnvironmentSupervisor.make(
        { ...LAN_ROUTE, enabled: true },
        { initiallyDesired: true },
      ).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      online = false;
      yield* harness.setNetworkStatus("offline");
      yield* harness.wake("application-active-reconnect");
      yield* Deferred.await(dial);
      yield* TestClock.adjust("5 seconds");
      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("offline");
      online = true;
      yield* harness.setNetworkStatus("online");
      yield* TestClock.adjust("200 millis");
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connected");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "releases a session that stops answering while offline and reconnects when online",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
        });
        const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 1,
        );
        yield* harness.setNetworkStatus("offline");
        yield* TestClock.adjust("3 seconds");
        yield* awaitState(supervisor.state, (state) => state.phase === "offline");

        expect(yield* Ref.get(harness.releaseCount)).toBe(1);
        expect(Option.isNone(yield* SubscriptionRef.get(supervisor.session))).toBe(true);

        yield* harness.setNetworkStatus("online");
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("reconnects a silent primary session even while the device reports offline", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.setNetworkStatus("offline");
      yield* TestClock.adjust("3 seconds");
      const replaced = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(replaced.network).toBe("unknown");
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("probes instead of replacing a healthy session on an explicit retry", () =>
    Effect.gen(function* () {
      const probeCount = yield* Ref.make(0);
      const harness = yield* makeHarness({
        probe: () => Ref.update(probeCount, (count) => count + 1),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* supervisor.retryNow;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if ((yield* Ref.get(probeCount)) > 0) break;
        yield* Effect.yieldNow;
      }

      expect(yield* Ref.get(probeCount)).toBe(1);
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
    }),
  );

  it.effect("keeps the backoff ladder after an explicit retry finds a healthy session", () =>
    Effect.gen(function* () {
      const probeCount = yield* Ref.make(0);
      const harness = yield* makeHarness({
        probe: () => Ref.update(probeCount, (count) => count + 1),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.closeLatestSession();
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );
      yield* TestClock.adjust("2 seconds");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );

      yield* supervisor.retryNow;
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if ((yield* Ref.get(probeCount)) > 0) break;
        yield* Effect.yieldNow;
      }
      expect(yield* Ref.get(probeCount)).toBe(1);

      // The flapping session keeps climbing the ladder: the answered retry does
      // not reset it after this unrelated close.
      yield* harness.closeLatestSession();
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 2,
      );
      yield* TestClock.adjust("4 seconds");
      const reconnected = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 3,
      );
      expect(reconnected.attempt).toBe(3);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("retries a blocked connection when platform credentials change", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 1 ? Effect.fail(blocked()) : Effect.succeed(PREPARED_CONNECTION),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "blocked");
      yield* harness.wake("credentials-changed");
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
    }),
  );

  it.effect("does not let platform wakeups reset an in-flight attempt", () =>
    Effect.gen(function* () {
      const firstAttemptStarted = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        prepare: () =>
          Deferred.succeed(firstAttemptStarted, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* Deferred.await(firstAttemptStarted);
      yield* Effect.all(
        [
          harness.wake("credentials-changed"),
          harness.wake("application-active"),
          harness.wake("credentials-changed"),
        ],
        { concurrency: "unbounded" },
      );
      yield* Effect.yieldNow;

      expect(yield* Ref.get(harness.prepareCount)).toBe(1);

      yield* TestClock.adjust("15 seconds");
      const retrying = yield* eventuallyState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );

      expect(retrying).toMatchObject({
        lastFailure: {
          _tag: "ConnectionTransientError",
          reason: "timeout",
          message: "Test environment did not respond during connection setup.",
        },
      });
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
      expect(yield* Ref.get(harness.sessionCount)).toBe(0);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("treats an involuntary session close as transient and reconnects", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.closeLatestSession();
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );
      expect(Option.isNone(yield* SubscriptionRef.get(supervisor.prepared))).toBe(true);

      yield* TestClock.adjust("3 seconds");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );

      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      expect(Option.isSome(yield* SubscriptionRef.get(supervisor.prepared))).toBe(true);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("does not report a session lost while suspended as a failed connection", () =>
    Effect.gen(function* () {
      const allowReconnect = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 2
            ? Deferred.await(allowReconnect).pipe(Effect.as(PREPARED_CONNECTION))
            : Effect.succeed(PREPARED_CONNECTION),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      // The OS killed the socket while the app was suspended; its close arrives
      // before the app reports it is active again.
      yield* harness.closeLatestSession();
      const waiting = yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
      expect(presentConnectionState(waiting)).toEqual({
        phase: "reconnecting",
        error: null,
        traceId: null,
      });

      yield* harness.wake("application-active");
      const replacing = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connecting" && state.stage === "preparing",
      );
      expect(presentConnectionState(replacing).error).toBeNull();

      yield* Deferred.succeed(allowReconnect, undefined);
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("does not show an earlier setup failure while replacing a short session", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        probe: () => Effect.fail(transient("The suspended socket closed.")),
        prepare: (attempt) =>
          attempt === 1
            ? Effect.fail(transient("Relay connection timed out."))
            : attempt === 3
              ? Effect.never
              : Effect.succeed(PREPARED_CONNECTION),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
      yield* TestClock.adjust("3 seconds");
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      // A long resume replaces the session before it counts as stable.
      yield* harness.wake("application-active-reconnect");
      const replacing = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connecting" && state.generation === 2,
      );

      expect(presentConnectionState(replacing).error).toBeNull();
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps escalating backoff when a newly opened session flaps", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.closeLatestSession();
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );

      yield* TestClock.adjust("3 seconds");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      yield* harness.closeLatestSession();
      const secondFailure = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 2,
      );

      expect(secondFailure.retryAt).not.toBeNull();

      yield* TestClock.adjust("3 seconds");
      expect(yield* Ref.get(harness.sessionCount)).toBe(2);

      yield* TestClock.adjust("1 second");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 3,
      );
      expect(yield* Ref.get(harness.sessionCount)).toBe(3);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("restarts the retry ladder when mobile returns to the foreground", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.closeLatestSession();
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );
      yield* TestClock.adjust("3 seconds");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      yield* harness.closeLatestSession();
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 2,
      );

      yield* harness.wake("application-active-reconnect");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 3 && state.attempt === 1,
      );
      yield* harness.closeLatestSession();
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );

      expect(yield* Ref.get(harness.sessionCount)).toBe(3);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("restarts the retry ladder when a long resume replaces a connected session", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        probe: (attempt) =>
          attempt === 2 ? Effect.fail(transient("The live session is stale.")) : Effect.void,
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.closeLatestSession();
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );
      yield* TestClock.adjust("2 seconds");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2 && state.attempt === 2,
      );

      yield* harness.wake("application-active-reconnect");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 3 && state.attempt === 1,
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("restarts the retry ladder when a long resume interrupts connection setup", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt) => (attempt === 2 ? Effect.never : Effect.succeed(PREPARED_CONNECTION)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.closeLatestSession();
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );
      yield* TestClock.adjust("3 seconds");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connecting" && state.attempt === 2,
      );

      yield* harness.wake("application-active-reconnect");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2 && state.attempt === 1,
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("probes the active session without reconnecting on application activation", () =>
    Effect.gen(function* () {
      const probeCount = yield* Ref.make(0);
      const probeCalled = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        probe: () =>
          Ref.update(probeCount, (count) => count + 1).pipe(
            Effect.andThen(Deferred.succeed(probeCalled, undefined)),
          ),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active");
      yield* Deferred.await(probeCalled);

      expect(yield* Ref.get(probeCount)).toBe(1);
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connected");
    }),
  );

  it.effect("keeps a mobile session that answers after a long background resume", () =>
    Effect.gen(function* () {
      const probeCount = yield* Ref.make(0);
      const harness = yield* makeHarness({
        probe: () => Ref.update(probeCount, (count) => count + 1),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      // iOS usually keeps a suspended socket; reconnecting would re-download
      // every snapshot for nothing.
      yield* harness.wake("application-active-reconnect");
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if ((yield* Ref.get(probeCount)) > 0) break;
        yield* Effect.yieldNow;
      }

      expect(yield* Ref.get(probeCount)).toBe(1);
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
    }),
  );

  it.effect.each([
    {
      changedTiming: true,
      scenario: "reseeds resume timing from a replacement session on a slower route",
    },
    {
      changedTiming: false,
      scenario:
        "widens resume timing after a failed probe even when replacement handshakes stay fast",
    },
  ])("$scenario", ({ changedTiming }) =>
    Effect.gen(function* () {
      const secondProbe = yield* Deferred.make<void>();
      const answered = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        openDurationMs: (attempt) => (changedTiming && attempt > 1 ? 600 : 10),
        // Simulate a congested link where speculative dials do not outrace the probe timeout:
        // when changedTiming is false, attempt 2's speculative dial takes longer than the 1s
        // probe timeout so the probe genuinely times out and widens the budget.
        prepare: (attempt) =>
          (!changedTiming && (attempt === 2 || attempt >= 4)) || (changedTiming && attempt >= 3)
            ? Effect.sleep("5 seconds").pipe(Effect.as(PREPARED_CONNECTION))
            : Effect.succeed(PREPARED_CONNECTION),
        probe: (attempt) =>
          attempt === 1
            ? Effect.never
            : Deferred.succeed(secondProbe, undefined).pipe(
                Effect.andThen(Effect.sleep("2 seconds")),
                Effect.andThen(Deferred.succeed(answered, undefined)),
                Effect.asVoid,
              ),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      if (changedTiming) {
        yield* harness.closeLatestSession();
        yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
        yield* supervisor.retryNow;
      } else {
        yield* harness.wake("application-active-probe");
        yield* TestClock.adjust("1 second");
      }
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      yield* harness.wake("application-active-probe");
      yield* Deferred.await(secondProbe);
      yield* TestClock.adjust("2 seconds");
      expect(yield* Deferred.isDone(answered)).toBe(true);
      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "keeps fast handshake-seeded resume probes across repeated long-background socket kills",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          openDurationMs: () => 20,
          probe: () => Effect.never,
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");

        // First long-background resume: OS killed the socket, probe times out at ~1s.
        yield* harness.wake("application-active-reconnect");
        yield* TestClock.adjust("1 second");
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );

        // Second long-background resume: must still time out at ~1s (seeded from the
        // replacement socket's 20ms handshake) instead of widening to 8s quickProbeTimeout.
        yield* harness.wake("application-active-reconnect");
        yield* TestClock.adjust("1 second");
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 3,
        );
        expect(yield* Ref.get(harness.sessionCount)).toBe(3);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("sizes a long-resume probe to the socket's heartbeat, not its handshake", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        // A 150 ms link: the wss handshake took three round trips, and the
        // shared estimate also counts whole HTTP requests.
        openDurationMs: 450,
        pingRoundTripMs: 150,
        responseTimeoutMs: (minimumMs) => Math.max(minimumMs, 4_000),
        probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      // The OS killed the socket in the background: 6 round trips + 750 ms, not 4 s.
      yield* harness.wake("application-active-reconnect");
      yield* TestClock.adjust("1649 millis");
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      yield* TestClock.adjust("1 milli");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("replaces a socket a network change killed within 3 s, not the 8 s budget", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        openDurationMs: 450,
        pingRoundTripMs: 150,
        // Simulate a congested link where the speculative dial does not outrace the 3 s probe floor.
        prepare: (attempt) =>
          attempt === 2
            ? Effect.sleep("5 seconds").pipe(Effect.as(PREPARED_CONNECTION))
            : Effect.succeed(PREPARED_CONNECTION),
        probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      // Wi-Fi to cellular: twice the old 150 ms round trip is under the 3 s floor.
      yield* harness.wake("network-changed");
      yield* TestClock.adjust("2999 millis");
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      yield* TestClock.adjust("1 milli");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it("sizes network-change probes to the old round trip within their bounds", () => {
    expect(EnvironmentSupervisor.networkChangeProbeBudgetMs(undefined, 8_000)).toBe(8_000);
    expect(EnvironmentSupervisor.networkChangeProbeBudgetMs(50, 8_000)).toBe(3_000);
    expect(EnvironmentSupervisor.networkChangeProbeBudgetMs(400, 8_000)).toBe(5_550);
    expect(EnvironmentSupervisor.networkChangeProbeBudgetMs(2_000, 8_000)).toBe(8_000);
    // The desktop's 3 s budget is unchanged.
    expect(EnvironmentSupervisor.networkChangeProbeBudgetMs(50, 3_000)).toBe(3_000);
  });

  it.effect(
    "authorizes the relay fallback ahead while probing a direct route after network change",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          pingRoundTripMs: 50,
          checkRoute: () => Effect.succeed("answered"),
          prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
        });
        const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        yield* harness.wake("application-active-probe");
        yield* TestClock.adjust("100 millis");
        expect(yield* Ref.get(harness.preparedAhead)).toEqual([]);
        yield* harness.wake("network-changed");
        yield* TestClock.adjust("100 millis");
        expect(yield* Ref.get(harness.preparedAhead)).toEqual([connectionRouteId(RELAY_TARGET)]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps a receiving session when a resume probe waits behind a large transfer", () =>
    Effect.gen(function* () {
      const received = yield* Ref.make(0n);
      const probeStarted = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        openDurationMs: 10,
        receivedAt: Ref.get(received),
        // The speculative dial takes longer than the active transfer's next chunk, so arriving
        // bytes prove the socket is alive and cancel the speculative dial.
        prepare: (attempt) =>
          attempt >= 2
            ? Effect.sleep("600 millis").pipe(Effect.as(PREPARED_CONNECTION))
            : Effect.succeed(PREPARED_CONNECTION),
        probe: () => Deferred.succeed(probeStarted, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active-reconnect");
      yield* Deferred.await(probeStarted);
      yield* TestClock.adjust("500 millis");
      yield* Ref.set(received, yield* Clock.monotonicTimeNanos);
      yield* TestClock.adjust("1 second");
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connected");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("replaces a mobile session that misses a resume probe sized to its round trip", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
      );

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      // The session connected at once, so the probe gets the 1 second minimum,
      // not the phone's 8 second quick-probe budget.
      yield* harness.wake("application-active-reconnect");
      yield* TestClock.adjust("999 millis");
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      yield* TestClock.adjust("1 milli");
      const replaced = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );

      expect(replaced.attempt).toBe(1);
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("replaces a mobile session when a long resume arrives during an unanswered probe", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      yield* harness.wake("application-active-probe");
      yield* Effect.yieldNow;
      yield* harness.wake("application-active-reconnect");
      yield* TestClock.adjust("1 second");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );

      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("excludes slow config loading from the first resume's dead-socket deadline", () =>
    Effect.gen(function* () {
      const configLoading = yield* Deferred.make<void>();
      const resumeProbe = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        openDurationMs: 25,
        ready: (attempt) =>
          attempt === 1
            ? Deferred.succeed(configLoading, undefined).pipe(
                Effect.andThen(Effect.sleep("4 seconds")),
              )
            : Effect.void,
        probe: (attempt) =>
          attempt === 1
            ? Deferred.succeed(resumeProbe, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.void,
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
      );
      yield* Deferred.await(configLoading);
      yield* TestClock.adjust("4 seconds");
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active-reconnect");
      yield* Deferred.await(resumeProbe);
      yield* TestClock.adjust("1 second");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("reconnects immediately when the session closes during a resume probe", () =>
    Effect.gen(function* () {
      const probeStarted = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        probe: (attempt) =>
          attempt === 1
            ? Deferred.succeed(probeStarted, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.void,
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active-probe");
      yield* Deferred.await(probeStarted);
      // The OS reports the suspended socket's close before the probe answers.
      yield* harness.closeLatestSession();

      // No TestClock advance: the unanswered probe skips the first backoff rung.
      const reconnected = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(reconnected.attempt).toBe(1);
      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("reconnects immediately when the foreground liveness probe fails", () =>
    Effect.gen(function* () {
      const allowReconnect = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 2
            ? Deferred.await(allowReconnect).pipe(Effect.as(PREPARED_CONNECTION))
            : Effect.succeed(PREPARED_CONNECTION),
        probe: (attempt) =>
          attempt === 1 ? Effect.fail(transient("The live session is stale.")) : Effect.void,
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active");
      const reconnecting = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connecting",
      );
      expect(reconnecting.attempt).toBe(1);
      expect(Option.isNone(yield* SubscriptionRef.get(supervisor.session))).toBe(true);

      // No TestClock advance: a failed wake probe skips the first backoff rung.
      yield* Deferred.succeed(allowReconnect, undefined);
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2 && state.attempt === 1,
      );

      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps normal backoff when a reconnect after a failed wake probe also fails", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 2 ? Effect.fail(transient()) : Effect.succeed(PREPARED_CONNECTION),
        probe: (attempt) =>
          attempt === 1 ? Effect.fail(transient("The live session is stale.")) : Effect.void,
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active");
      // The immediate follow-up attempt fails: only the first attempt after
      // the wake probe skips the ladder, so this failure backs off normally.
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );
      yield* TestClock.adjust("1999 millis");
      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
      yield* TestClock.adjust("1 milli");
      yield* eventuallyState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );

      expect(yield* Ref.get(harness.prepareCount)).toBe(3);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["quiet", "receiving"] as const)(
    "the window still checks for silence during a patient foreground probe (%s)",
    (kind) =>
      Effect.gen(function* () {
        const received = yield* Ref.make(0n);
        const harness = yield* makeHarness({
          receivedAt: Ref.get(received),
          probe: () => Effect.never,
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        yield* TestClock.adjust("1 second");
        yield* harness.wake("application-active");
        yield* TestClock.adjust("6 seconds");
        if (kind === "receiving") yield* Ref.set(received, yield* Clock.monotonicTimeNanos);
        yield* TestClock.adjust("2 seconds");
        expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(
          kind === "quiet" ? 2 : 1,
        );
        // One more interval without a heartbeat, even on the once-busy connection.
        if (kind === "receiving") {
          yield* TestClock.adjust("7 seconds");
          expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(2);
        }
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("uses both tolerance windows for stalled desktop foreground probes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active");
      yield* TestClock.adjust("14999 millis");
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      yield* TestClock.adjust("1 milli");
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      yield* TestClock.adjust("15 seconds");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2 && state.attempt === 1,
      );

      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "gives a phone's network-change probe its longer limit and retries within its cap",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          // Attempt 2 is the speculative dial during the probe; keep it failing like the
          // subsequent retries so the probe runs its full 8 s budget and then backs off.
          prepare: (attempt) =>
            attempt >= 2 && attempt <= 10
              ? Effect.fail(transient())
              : Effect.succeed(PREPARED_CONNECTION),
          probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        );

        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        // A slow link answers late; 3 seconds would drop the socket.
        yield* harness.wake("network-changed");
        yield* TestClock.adjust("7999 millis");
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);
        yield* TestClock.adjust("1 milli");

        // The reconnect keeps failing, and the waits stop growing at 30 seconds
        // instead of 5 minutes.
        const delays = [2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000, 30_000];
        for (const [index, delay] of delays.entries()) {
          yield* eventuallyState(
            supervisor.state,
            (state) => state.phase === "backoff" && state.attempt === index + 1,
          );
          yield* TestClock.adjust(delay - 1);
          expect(yield* Ref.get(harness.prepareCount)).toBe(index + 3);
          yield* TestClock.adjust(1);
        }
        yield* eventuallyState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        expect(yield* Ref.get(harness.prepareCount)).toBe(11);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("an explicit retry shortens a stalled desktop foreground probe", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active");
      yield* TestClock.adjust("5 seconds");
      yield* supervisor.retryNow;
      // The retry's 3 second limit applies, not the 10 seconds left of the 15.
      yield* TestClock.adjust("2999 millis");
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      yield* TestClock.adjust("1 milli");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2 && state.attempt === 1,
      );

      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("quickly times out a stalled mobile foreground liveness probe", () =>
    Effect.gen(function* () {
      const marks: Array<{ name: string; detail: LoadMarkDetail | undefined }> = [];
      yield* Effect.acquireRelease(
        Effect.sync(() => setLoadMarkSink((name, _at, detail) => marks.push({ name, detail }))),
        () => Effect.sync(() => setLoadMarkSink(null)),
      );
      const harness = yield* makeHarness({
        probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active-probe");
      yield* TestClock.adjust("3 seconds");
      // The timed-out wake probe reconnects immediately without a backoff
      // sleep: no further clock advance is needed.
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2 && state.attempt === 1,
      );

      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      expect(marks).toContainEqual({
        name: "connect.probe.started",
        detail: {
          environment: TARGET.environmentId.slice(0, 8),
          budgetMs: 1_000,
          reason: "application-active-probe",
          routeKind: "public",
        },
      });
      expect(marks).toContainEqual({
        name: "connect.probe.finished",
        detail: {
          environment: TARGET.environmentId.slice(0, 8),
          ms: 120,
          outcome: "interrupted",
          routeKind: "public",
        },
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("honors an explicit disconnect while a foreground probe is stalled", () =>
    Effect.gen(function* () {
      const probeStarted = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        probe: () => Deferred.succeed(probeStarted, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active");
      yield* Deferred.await(probeStarted);
      yield* supervisor.disconnect;
      yield* awaitState(supervisor.state, (state) => state.phase === "available");

      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }),
  );

  it.effect(
    "keeps a live session when the automatic follow-up to a slow foreground probe answers",
    () =>
      Effect.gen(function* () {
        const probeCount = yield* Ref.make(0);
        const probeStarted = yield* Queue.unbounded<number>();
        const harness = yield* makeHarness({
          probe: () =>
            Ref.updateAndGet(probeCount, (count) => count + 1).pipe(
              Effect.tap((call) => Queue.offer(probeStarted, call)),
              Effect.flatMap((call) => (call === 1 ? Effect.never : Effect.void)),
            ),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 1,
        );
        yield* harness.wake("application-active");
        expect(yield* Queue.take(probeStarted)).toBe(1);
        // A busy server misses the foreground probe deadline once while the
        // socket stays open; the supervisor asks again on its own.
        yield* TestClock.adjust("15 seconds");
        expect(yield* Ref.get(probeCount)).toBe(2);
        yield* TestClock.adjust("30 seconds");

        expect(yield* Ref.get(harness.releaseCount)).toBe(0);
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);
        expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
          phase: "connected",
          generation: 1,
        });
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("replaces a session when the automatic follow-up probe also goes unanswered", () =>
    Effect.gen(function* () {
      const probeCount = yield* Ref.make(0);
      const harness = yield* makeHarness({
        probe: () =>
          Ref.update(probeCount, (count) => count + 1).pipe(Effect.andThen(Effect.never)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      // One foreground event and no other signal: the follow-up's miss alone
      // replaces the session.
      yield* harness.wake("application-active");
      yield* TestClock.adjust("15 seconds");
      yield* TestClock.adjust("15 seconds");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );

      expect(yield* Ref.get(probeCount)).toBe(2);
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("replaces a session when a retry lands late in a slow foreground probe", () =>
    Effect.gen(function* () {
      const probeStarted = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        probe: () => Deferred.succeed(probeStarted, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      yield* harness.wake("application-active");
      yield* Deferred.await(probeStarted);
      yield* TestClock.adjust("13 seconds");
      // The retry's own deadline falls after the foreground one, but it still
      // asks for a definite answer, so the first miss is not forgiven.
      yield* supervisor.retryNow;
      yield* TestClock.adjust("5 seconds");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("does not churn a healthy session when credentials change", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("credentials-changed");
      yield* Effect.yieldNow;

      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connected");
    }),
  );

  it.effect("releases and reconnects a relay session when credentials change", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: () => Effect.succeed(preparedFor(RELAY_TARGET)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("credentials-changed");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );

      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }),
  );

  it.effect("keeps a healthy relay session when its HTTP access token expires", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          Effect.succeed({
            ...PREPARED_CONNECTION,
            target: RELAY_TARGET,
            httpAuthorization: {
              _tag: "Dpop",
              accessToken: `access-token-${attempt}`,
              expiresAtEpochMs: 3_600_000 * attempt,
            },
          }),
      });
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      const session = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));

      yield* TestClock.adjust("2 hours");

      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session))).toBe(session);
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connected",
        generation: 1,
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("refreshes HTTP authorization without replacing the active relay session", () =>
    Effect.gen(function* () {
      const endpoint = {
        httpBaseUrl: TARGET.httpBaseUrl,
        wsBaseUrl: TARGET.wsBaseUrl,
        providerKind: "cloudflare_tunnel" as const,
      };
      const token = yield* Ref.make(
        Option.some(
          new TokenStore.RemoteDpopAccessToken({
            environmentId: TARGET.environmentId,
            accountId: "test-account",
            label: TARGET.label,
            endpoint,
            accessToken: "access-token-1",
            expiresAtEpochMs: 3_600_000,
            dpopThumbprint: "test-thumbprint",
          }),
        ),
      );
      const bootstrapFails = yield* Ref.make(false);
      const bootstrapCalls = yield* Ref.make(0);
      const httpPaths: Array<string> = [];
      const sessionAuthorizations: Array<string | null> = [];
      const fetchFn = ((input, init) => {
        const request = new Request(input, init);
        const pathname = new URL(request.url).pathname;
        httpPaths.push(pathname);
        switch (pathname) {
          case "/.well-known/t3/environment":
            return Promise.resolve(
              Response.json({
                environmentId: TARGET.environmentId,
                label: TARGET.label,
                platform: { os: "linux", arch: "x64" },
                serverVersion: "0.0.0-test",
                capabilities: { repositoryIdentity: true },
              }),
            );
          case "/oauth/token":
            return Promise.resolve(
              Response.json({
                access_token: "access-token-2",
                issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
                token_type: "DPoP",
                expires_in: 3_600,
                scope: AuthStandardClientScopes.join(" "),
              }),
            );
          case "/api/auth/websocket-ticket/rpc":
            return Promise.resolve(
              Response.json({
                ticket: "ws-ticket",
                expiresAt: "2026-09-04T01:00:00.000Z",
              }),
            );
          case "/api/auth/session": {
            const authorization = request.headers.get("authorization");
            sessionAuthorizations.push(authorization);
            return Promise.resolve(
              Response.json({
                authenticated: authorization === "DPoP access-token-2",
                auth: {
                  policy: "loopback-browser",
                  bootstrapMethods: ["one-time-token"],
                  sessionMethods: ["dpop-access-token"],
                  sessionCookieName: "t3_session_test",
                },
                scopes: AuthStandardClientScopes,
              }),
            );
          }
          default:
            return Promise.reject(new Error(`Unexpected HTTP request to ${request.url}`));
        }
      }) satisfies typeof fetch;
      const signer = ManagedRelay.ManagedRelayDpopSigner.of({
        thumbprint: Effect.succeed("test-thumbprint"),
        createProof: () => Effect.succeed("test-proof"),
      });
      const unused = () => Effect.die("Unexpected relay operation.");
      const relay = ManagedRelay.ManagedRelayClient.of({
        relayUrl: "https://relay.example.test",
        listEnvironments: unused,
        listDevices: unused,
        createEnvironmentLinkChallenge: unused,
        linkEnvironment: unused,
        unlinkEnvironment: unused,
        getEnvironmentStatus: unused,
        connectEnvironment: Effect.fn("TestConnectionHttp.connectEnvironment")(function* () {
          yield* Ref.update(bootstrapCalls, (count) => count + 1);
          if (yield* Ref.get(bootstrapFails)) {
            return yield* new ManagedRelay.ManagedRelayRequestTimeoutError({
              activity: "Relay environment connection",
              timeoutMs: 6_000,
              traceId: null,
            });
          }
          return {
            environmentId: TARGET.environmentId,
            endpoint,
            credential: "relay-bootstrap",
            expiresAt: "2026-09-04T01:00:00.000Z",
          };
        }),
        registerDevice: unused,
        unregisterDevice: unused,
        registerLiveActivity: unused,
        getAgentActivitySnapshot: unused,
        resetTokenCache: Effect.void,
      });
      const layerHttp = RpcHttp.layerRemoteHttpClient(fetchFn);
      const remoteAuthorization = yield* RemoteEnvironmentAuthorization.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            layerHttp,
            Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, signer),
            Layer.succeed(ManagedRelay.ManagedRelayClient, relay),
            Layer.succeed(ClientCapabilities.CloudSession, {
              identity: Effect.succeedSome({ accountId: "test-account" }),
              clerkToken: Effect.succeed("clerk-token"),
            }),
            Layer.succeed(ClientCapabilities.RelayDeviceIdentity, {
              deviceId: Effect.succeedNone,
            }),
            TokenStore.layer({
              get: () => Ref.get(token),
              put: (value) => Ref.set(token, Option.some(value)),
              remove: () => Ref.set(token, Option.none()),
            }),
            Layer.succeed(ClientCapabilities.ClientPresentation, {
              metadata: { label: "Test client", deviceType: "desktop" },
            }),
          ),
        ),
      );
      const harness = yield* makeHarness({
        prepare: () =>
          remoteAuthorization.authorizeDpop({ expectedEnvironmentId: TARGET.environmentId }).pipe(
            Effect.map((prepared) => ({
              ...prepared,
              label: prepared.label ?? RELAY_TARGET.label,
              target: RELAY_TARGET,
            })),
          ),
      });
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      const session = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
      const prepared = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared));
      const readSession = fetchEnvironmentSessionState({
        prepared,
        signer: Option.some(signer),
        remoteAuthorization: Option.some(remoteAuthorization),
      }).pipe(Effect.provide(layerHttp));

      yield* TestClock.adjust("2 hours");
      expect((yield* readSession).authenticated).toBe(true);
      expect(sessionAuthorizations).toEqual(["DPoP access-token-2"]);
      expect(yield* Ref.get(bootstrapCalls)).toBe(1);
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session))).toBe(session);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connected",
        generation: 1,
      });

      yield* TestClock.adjust("2 hours");
      yield* Ref.set(bootstrapFails, true);
      const failure = yield* readSession.pipe(Effect.flip);
      expect(failure._tag).toBe("RemoteEnvironmentAuthFetchError");
      expect(yield* Ref.get(bootstrapCalls)).toBe(2);
      expect(sessionAuthorizations).toEqual(["DPoP access-token-2"]);
      expect(httpPaths.filter((path) => path === "/api/auth/websocket-ticket/rpc")).toHaveLength(1);
      expect(httpPaths.filter((path) => path === "/oauth/token")).toHaveLength(1);
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session))).toBe(session);
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connected",
        generation: 1,
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("interrupts relay setup when credentials change", () =>
    Effect.gen(function* () {
      const firstAttemptStarted = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 1
            ? Deferred.succeed(firstAttemptStarted, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.succeed(PREPARED_CONNECTION),
      });
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* Deferred.await(firstAttemptStarted);
      yield* harness.wake("credentials-changed");
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
    }),
  );

  it.effect("explicit disconnect releases the session and returns to available", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* supervisor.disconnect;
      yield* awaitState(supervisor.state, (state) => state.phase === "available");

      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
      expect(Option.isNone(yield* SubscriptionRef.get(supervisor.session))).toBe(true);
      expect(Option.isNone(yield* SubscriptionRef.get(supervisor.prepared))).toBe(true);
    }),
  );

  it.effect("does not lose an explicit disconnect among concurrent wakeup signals", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* Effect.all(
        [
          supervisor.disconnect,
          harness.wake("credentials-changed"),
          harness.wake("application-active"),
          harness.wake("credentials-changed"),
        ],
        { concurrency: "unbounded" },
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "available");

      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
      expect(Option.isNone(yield* SubscriptionRef.get(supervisor.session))).toBe(true);
    }),
  );
});

describe("EnvironmentSupervisor routes", () => {
  it.effect(
    "shows the winning route when the preferred route finishes after its hedge starts",
    () =>
      Effect.gen(function* () {
        const firstReady = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          checkRoute: () => Effect.succeed("answered"),
          prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
          ready: (attempt) => (attempt === 1 ? Deferred.await(firstReady) : Effect.never),
        });
        const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));
        yield* awaitState(supervisor.state, (state) => state.stage === "synchronizing");
        yield* TestClock.adjust("3 seconds");
        yield* awaitState(
          supervisor.state,
          (state) => state.stage === "synchronizing" && state.activeRouteId === "relay",
        );
        yield* Deferred.succeed(firstReady, undefined);
        const connected = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected",
        );
        expect(connected.activeRouteId).toBe(connectionRouteId(LAN_TARGET));
        expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target).toBe(
          LAN_TARGET,
        );
        expect(yield* Ref.get(harness.sessionCount)).toBe(2);
        expect(yield* Ref.get(harness.releaseCount)).toBe(1);
      }).pipe(
        Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        Effect.provide(TestClock.layer()),
      ),
  );

  it.effect("keeps per-route failures through retries and clears them on recovery", () =>
    Effect.gen(function* () {
      const lanError = transient("LAN timed out.");
      const relayError = blocked("Sign in to T3 Connect.");
      let recovering = false;
      const harness = yield* makeHarness({
        checkRoute: () => Effect.succeed("answered"),
        prepare: (_attempt, target) => {
          if (recovering) return Effect.succeed(preparedFor(target));
          return Effect.fail(target._tag === "BearerConnectionTarget" ? lanError : relayError);
        },
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      const failed = yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
      expect(failed.lastFailure).toBe(lanError);
      expect([...failed.routeFailures]).toEqual([
        ["bearer:lan", lanError],
        ["relay", relayError],
      ]);
      yield* TestClock.adjust("2 seconds");
      const retried = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 2,
      );
      expect([...retried.routeFailures]).toEqual([...failed.routeFailures]);
      recovering = true;
      yield* supervisor.retryNow;
      const connected = yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(connected.routeFailures.size).toBe(0);
      expect(connected.activeRouteId).toBe(connectionRouteId(LAN_TARGET));
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "shows an identity refusal over an unreachable LAN and holds that route until something changes",
    () =>
      Effect.gen(function* () {
        const refusal = identityRefusal();
        const attempted: string[] = [];
        const harness = yield* makeHarness({
          checkRoute: () => Effect.succeed("answered"),
          prepare: (_attempt, target) =>
            Effect.sync(() => attempted.push(connectionRouteId(target))).pipe(
              Effect.andThen(
                Effect.fail(
                  target._tag === "BearerConnectionTarget"
                    ? transient("LAN unreachable.")
                    : refusal,
                ),
              ),
            ),
        });
        const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));
        const failed = yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
        expect(failed.lastFailure).toBe(refusal);
        expect(failed.routeFailures.get("relay")).toBe(refusal);
        expect(presentConnectionState(failed)).toMatchObject({
          phase: "error",
          error: refusal.message,
        });
        expect(attempted).toEqual(["bearer:lan", "relay"]);

        // The LAN keeps being tried; the route that refused is not dialed again.
        yield* TestClock.adjust("2 seconds");
        const second = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "backoff" && state.attempt === 2,
        );
        expect(second.lastFailure).toBe(refusal);
        expect(presentConnectionState(second).phase).toBe("error");
        yield* TestClock.adjust("4 seconds");
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "backoff" && state.attempt === 3,
        );
        expect(attempted).toEqual(["bearer:lan", "relay", "bearer:lan", "bearer:lan"]);

        // The person acting tries it again, once.
        yield* supervisor.retryNow;
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "backoff" && state.attempt === 1,
        );
        expect(attempted.slice(4)).toEqual(["bearer:lan", "relay"]);

        // So does a network change.
        yield* harness.wake("network-changed");
        yield* Effect.yieldNow;
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "backoff" && attempted.length === 8,
        );
        expect(attempted.slice(6)).toEqual(["bearer:lan", "relay"]);
        expect(yield* Ref.get(harness.sessionCount)).toBe(0);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "connects over a healthy route and keeps the identity refusal of another in the details",
    () =>
      Effect.gen(function* () {
        const refusal = identityRefusal();
        const attempted: string[] = [];
        let lanUp = false;
        const harness = yield* makeHarness({
          checkRoute: () => Effect.succeed("answered"),
          prepare: (_attempt, target) =>
            Effect.sync(() => attempted.push(connectionRouteId(target))).pipe(
              Effect.andThen((): Effect.Effect<PreparedConnection, ConnectionAttemptError> =>
                target._tag !== "BearerConnectionTarget"
                  ? Effect.fail(refusal)
                  : lanUp
                    ? Effect.succeed(preparedFor(target))
                    : Effect.fail(transient("LAN unreachable.")),
              ),
            ),
        });
        const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));
        yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
        lanUp = true;
        yield* TestClock.adjust("2 seconds");
        const connected = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected",
        );
        expect(connected.activeRouteId).toBe(connectionRouteId(LAN_TARGET));
        expect([...connected.routeFailures]).toEqual([["relay", refusal]]);
        expect(presentConnectionState(connected)).toMatchObject({
          phase: "connected",
          error: null,
          identityWarning: refusal.message,
        });

        // The LAN drops and stays down: still no dial to the route that refused.
        lanUp = false;
        yield* harness.closeLatestSession();
        for (let second = 0; second < 30 && attempted.length < 4; second++) {
          yield* TestClock.adjust("1 second");
        }
        const dropped = yield* awaitState(
          supervisor.state,
          (state) => state.phase === "backoff" && attempted.length === 4,
        );
        expect(attempted).toEqual(["bearer:lan", "relay", "bearer:lan", "bearer:lan"]);
        expect(presentConnectionState(dropped).phase).toBe("error");
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("a single route that refused its identity is blocked and tried again on a wakeup", () =>
    Effect.gen(function* () {
      const refusal = identityRefusal();
      const attempted: string[] = [];
      const harness = yield* makeHarness({
        prepare: (_attempt, target) =>
          Effect.sync(() => attempted.push(connectionRouteId(target))).pipe(
            Effect.andThen(Effect.fail(refusal)),
          ),
      });
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      const blockedState = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "blocked",
      );
      expect(blockedState.lastFailure).toBe(refusal);
      yield* TestClock.adjust("60 seconds");
      expect(attempted).toEqual(["relay"]);
      yield* harness.wake("application-active");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "blocked" && attempted.length === 2,
      );
      expect(attempted).toEqual(["relay", "relay"]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("demotes a timed-out direct route on retry and during relay promotion checks", () =>
    Effect.gen(function* () {
      const attempted: string[] = [];
      const harness = yield* makeHarness({
        checkRoute: () => Effect.succeed("answered"),
        prepare: (_attempt, target) =>
          Effect.sync(() => attempted.push(connectionRouteId(target))).pipe(
            Effect.andThen(
              target._tag === "BearerConnectionTarget"
                ? Effect.fail(
                    new ConnectionTransientError({
                      reason: "timeout",
                      detail: "No initial config",
                    }),
                  )
                : Effect.succeed(preparedFor(target)),
            ),
          ),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(attempted).toEqual(["bearer:lan", "relay"]);
      yield* TestClock.adjust("60 seconds");
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      yield* harness.closeLatestSession();
      yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
      yield* supervisor.retryNow;
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(attempted).toEqual(["bearer:lan", "relay", "relay"]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("publishes a route failure while the next route is still preparing", () =>
    Effect.gen(function* () {
      const error = transient("LAN timed out.");
      const harness = yield* makeHarness({
        checkRoute: () => Effect.succeed("answered"),
        prepare: (_attempt, target) =>
          target._tag === "BearerConnectionTarget" ? Effect.fail(error) : Effect.never,
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      const preparing = yield* awaitState(
        supervisor.state,
        (state) => state.activeRouteId === "relay",
      );
      expect(preparing.phase).toBe("connecting");
      expect(preparing.routeFailures.get("bearer:lan")).toBe(error);
    }),
  );

  it.effect("skips a silent LAN route and connects over T3 Connect", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          Effect.succeed(route.target._tag === "BearerConnectionTarget" ? "silent" : "unchecked"),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      const prepared = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared));
      expect(prepared.target._tag).toBe("RelayConnectionTarget");
      // The silent route never reached the resolver.
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
    }),
  );

  it.effect("moves to a blocked route's fallback instead of stopping", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        checkRoute: () => Effect.succeed("answered"),
        prepare: (_attempt, target) =>
          target._tag === "BearerConnectionTarget"
            ? Effect.fail(blocked("The sign-in to this computer is no longer valid."))
            : Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      const prepared = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared));
      expect(prepared.target._tag).toBe("RelayConnectionTarget");
    }),
  );

  it.effect("tries every route when none answers the reachability check", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        checkRoute: () => Effect.succeed("silent"),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      const prepared = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared));
      expect(prepared.target._tag).toBe("BearerConnectionTarget");
    }),
  );

  it.effect(
    "gives the next route its own snapshot budget after a route fails while synchronizing",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          checkRoute: () => Effect.succeed("answered"),
          prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
          // The LAN session fails 50 seconds into its snapshot; T3 Connect needs 40.
          ready: (attempt) =>
            attempt === 1
              ? Effect.sleep("50 seconds").pipe(Effect.andThen(Effect.fail(transient())))
              : Effect.sleep("40 seconds"),
        });
        const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connecting" && state.stage === "synchronizing",
        );
        yield* TestClock.adjust("50 seconds");
        yield* TestClock.adjust("40 seconds");
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
          "RelayConnectionTarget",
        );
        expect(yield* Ref.get(harness.prepareCount)).toBe(2);
        expect(yield* Ref.get(harness.releaseCount)).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("still tries a silent LAN route after the T3 Connect route fails", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          Effect.succeed(route.target._tag === "BearerConnectionTarget" ? "silent" : "unchecked"),
        // Signed out of T3 Connect; the LAN is up but its check timed out.
        prepare: (_attempt, target) =>
          target._tag === "RelayConnectionTarget"
            ? Effect.fail(blocked("Sign in to T3 Connect."))
            : Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
        "BearerConnectionTarget",
      );
    }),
  );

  it.effect("keeps retrying when one route is blocked and another failed transiently", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        checkRoute: () => Effect.succeed("answered"),
        prepare: (_attempt, target) =>
          target._tag === "RelayConnectionTarget"
            ? Effect.fail(blocked("Sign in to T3 Connect."))
            : Effect.fail(transient("LAN socket refused.")),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      // A blocked state would stop retrying; the LAN may come back.
      const state = yield* awaitState(supervisor.state, (value) => value.phase === "backoff");
      expect(state.lastFailure?._tag).toBe("ConnectionTransientError");
    }),
  );

  it.effect("moves back to the LAN route when the network changes and it answers again", () =>
    Effect.gen(function* () {
      const lanReachable = yield* Ref.make(false);
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          route.target._tag === "BearerConnectionTarget"
            ? Ref.get(lanReachable).pipe(
                Effect.map((reachable) => (reachable ? "answered" : "silent")),
              )
            : Effect.succeed("unchecked"),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
        "RelayConnectionTarget",
      );

      // Back home: the LAN answers, and a network change asks for a better route.
      yield* Ref.set(lanReachable, true);
      yield* harness.setNetworkStatus("unknown");
      yield* harness.setNetworkStatus("online");

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
        "BearerConnectionTarget",
      );
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }),
  );

  it.effect.each([
    { lanMs: 2500, selected: "bearer:tailnet", byMs: 250 },
    { lanMs: 75, selected: "bearer:lan", byMs: 175 },
  ])(
    "moves a live relay onto $selected within $byMs ms of direct service returning",
    ({ lanMs, selected, byMs }) =>
      Effect.gen(function* () {
        const tailnet = new BearerConnectionTarget({
          environmentId: TARGET.environmentId,
          label: TARGET.label,
          connectionId: "bearer:tailnet",
        });
        const entry = {
          ...LAN_THEN_RELAY_ENTRY,
          alternateRoutes: [
            {
              target: tailnet,
              profile: Option.some(
                new BearerConnectionProfile({
                  connectionId: tailnet.connectionId,
                  environmentId: tailnet.environmentId,
                  label: tailnet.label,
                  httpBaseUrl: "http://100.100.100.12:3774/",
                  wsBaseUrl: "ws://100.100.100.12:3774/",
                }),
              ),
            },
            { target: RELAY_TARGET, profile: Option.none() },
          ],
        };
        let restored = false;
        let lanVerified = false;
        const harness = yield* makeHarness({
          checkRoute: ({ target }) => {
            if (target._tag !== "BearerConnectionTarget") return Effect.succeed("unchecked");
            if (!restored) return Effect.succeed("silent");
            if (target.connectionId === tailnet.connectionId) return Effect.succeed("answered");
            if (lanVerified) return Effect.succeed("answered");
            // The driver reuses a verified preflight for the subsequent dial.
            return Effect.sleep(lanMs).pipe(
              Effect.map(() => {
                lanVerified = true;
                return "answered" as const;
              }),
            );
          },
          prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
        });
        const supervisor = yield* EnvironmentSupervisor.make(entry, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        const current = () =>
          SubscriptionRef.get(supervisor.prepared).pipe(
            Effect.map((value) => Option.getOrThrow(value).target),
          );
        expect((yield* current())._tag).toBe("RelayConnectionTarget");
        restored = true;
        yield* harness.wake("network-changed");
        yield* TestClock.adjust(byMs);
        expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(2);
        yield* awaitState(
          supervisor.state,
          (state) => state.generation === 2 && state.phase === "connected",
        );
        expect(yield* current()).toMatchObject({ connectionId: selected });
        expect(yield* Ref.get(harness.releaseCount)).toBe(1);
      }),
  );

  it.effect("checks for a better route periodically while on a fallback", () =>
    Effect.gen(function* () {
      const lanReachable = yield* Ref.make(false);
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          route.target._tag === "BearerConnectionTarget"
            ? Ref.get(lanReachable).pipe(
                Effect.map((reachable) => (reachable ? "answered" : "silent")),
              )
            : Effect.succeed("unchecked"),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      yield* Ref.set(lanReachable, true);
      yield* TestClock.adjust("60 seconds");

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
        "BearerConnectionTarget",
      );
    }),
  );

  // The Mac restarted and its tunnel to the other computer took a first request without answering. The way
  // through T3 Connect has no owner rights, so minutes on it lock the owner out of their keys.
  it.effect("is back on this computer's own tunnel seconds after it came late", () =>
    Effect.gen(function* () {
      const tunnelWorks = yield* Ref.make(false);
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          Effect.succeed(route.target._tag === "RelayConnectionTarget" ? "unchecked" : "answered"),
        prepare: (_attempt, target) =>
          target._tag === "RelayConnectionTarget"
            ? Effect.succeed(preparedFor(target))
            : Ref.get(tunnelWorks).pipe(
                Effect.flatMap((works) =>
                  works ? Effect.succeed(preparedFor(target)) : Effect.fail(timedOut()),
                ),
              ),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TUNNEL_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      const usedRoute = SubscriptionRef.get(supervisor.prepared).pipe(
        Effect.map((prepared) => Option.getOrThrow(prepared).target._tag),
      );

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      expect(yield* usedRoute).toBe("RelayConnectionTarget");
      yield* Ref.set(tunnelWorks, true);
      yield* TestClock.adjust("5 seconds");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(yield* usedRoute).toBe("BearerConnectionTarget");
    }),
  );

  it.effect("tries a tunnel that answers but never connects less and less often", () =>
    Effect.gen(function* () {
      const tries: number[] = [];
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          Effect.succeed(route.target._tag === "RelayConnectionTarget" ? "unchecked" : "answered"),
        prepare: (_attempt, target) =>
          target._tag === "RelayConnectionTarget"
            ? Effect.succeed(preparedFor(target))
            : Clock.currentTimeMillis.pipe(
                Effect.tap((now) => Effect.sync(() => tries.push(now))),
                Effect.andThen(Effect.fail(timedOut())),
              ),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TUNNEL_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      for (let step = 0; step < 120; step++) {
        yield* TestClock.adjust("5 seconds");
        for (let turn = 0; turn < 12; turn++) yield* Effect.yieldNow;
      }
      expect(tries).toEqual([0, 5_000, 25_000, 90_000, 350_000]);
    }),
  );

  it.effect.each(["network change", "removal and re-addition"])(
    "starts the tunnel cooldown again after a %s",
    (why) =>
      Effect.gen(function* () {
        const snapshots = yield* Queue.unbounded<ServerConfig>();
        let tries = 0;
        const harness = yield* makeHarness({
          configSnapshots: Stream.fromQueue(snapshots),
          checkRoute: ({ target }) =>
            Effect.succeed(target === TUNNEL_TARGET ? "answered" : "unchecked"),
          prepare: (_attempt, target) => {
            if (target !== TUNNEL_TARGET)
              return Effect.succeed({ ...preparedFor(target), e2e: true });
            tries++;
            return Effect.fail(timedOut());
          },
        });
        const supervisor = yield* EnvironmentSupervisor.make(TUNNEL_THEN_RELAY_ENTRY, {
          initiallyDesired: true,
          learnRoutes: ({ reported }) =>
            Effect.succeed(
              Option.some(reported.length === 0 ? RELAY_ENTRY : TUNNEL_THEN_RELAY_ENTRY),
            ),
        }).pipe(Effect.provide(harness.dependencies));
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        expect(tries).toBe(1);
        if (why === "network change") {
          yield* harness.wake("network-changed");
        } else {
          yield* Queue.offer(snapshots, { ...mobileConfig, directEndpoints: [] });
          yield* Queue.offer(snapshots, {
            ...mobileConfig,
            directEndpoints: [{ kind: "lan", httpBaseUrl: "http://192.168.1.1/" }],
          });
        }
        for (let turn = 0; turn < 12; turn++) yield* Effect.yieldNow;
        expect(tries).toBe(2);
        yield* TestClock.adjust("5 seconds");
        for (let turn = 0; turn < 12; turn++) yield* Effect.yieldNow;
        expect(tries).toBe(3);
      }),
  );

  it.effect.each([
    "refuses",
    "times out",
    "never sends its config",
    "drops before answering",
    "interrupts its own probe",
  ])("keeps the working relay when a tunnel passes preflight but %s", (failure) =>
    Effect.gen(function* () {
      let restored = false;
      let tries = 0;
      const released: number[] = [];
      const harness = yield* makeHarness({
        checkRoute: ({ target }) =>
          Effect.succeed(target === RELAY_TARGET ? "unchecked" : restored ? "answered" : "silent"),
        prepare: (_attempt, target) => {
          if (target === TUNNEL_TARGET) {
            tries++;
            if (failure === "refuses") return Effect.fail(transient());
            if (failure === "times out") return Effect.fail(timedOut());
          }
          return Effect.succeed(preparedFor(target));
        },
        ready: (attempt) =>
          attempt > 1 && failure === "never sends its config" ? Effect.never : Effect.void,
        probe: (attempt) =>
          attempt > 1 && failure === "drops before answering"
            ? Effect.fail(transient())
            : attempt > 1 && failure === "interrupts its own probe"
              ? Effect.interrupt
              : Effect.void,
        release: (attempt) =>
          Effect.sync(() => {
            released.push(attempt);
          }),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TUNNEL_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      const original = yield* SubscriptionRef.get(supervisor.session);
      restored = true;
      for (let step = 0; step < 120; step++) {
        yield* TestClock.adjust("5 seconds");
        yield* TestClock.adjust(0);
      }
      expect(tries).toBeGreaterThan(1);
      expect(tries).toBeLessThanOrEqual(5);
      expect(released).not.toContain(1);
      expect(yield* SubscriptionRef.get(supervisor.session)).toEqual(original);
      expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);
    }),
  );

  it.effect("keeps the relay if the tunnel closes just after its first answer", () =>
    Effect.gen(function* () {
      let restored = false;
      const released: number[] = [];
      const harness = yield* makeHarness({
        checkRoute: ({ target }) =>
          Effect.succeed(target === RELAY_TARGET ? "unchecked" : restored ? "answered" : "silent"),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
        release: (attempt) =>
          Effect.sync(() => {
            released.push(attempt);
          }),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TUNNEL_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      restored = true;
      yield* TestClock.adjust("5 seconds");
      for (let turn = 0; turn < 12; turn++) yield* Effect.yieldNow;
      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      yield* TestClock.adjust("1 milli");
      yield* harness.closeLatestSession();
      yield* TestClock.adjust("1 second");
      expect(released).toEqual([2]);
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connected",
        generation: 1,
        activeRouteId: "relay",
      });
    }),
  );

  it.effect("backs off from a promoted tunnel that drops again before it is stable", () =>
    Effect.gen(function* () {
      let restored = false;
      const harness = yield* makeHarness({
        checkRoute: ({ target }) =>
          Effect.succeed(target === RELAY_TARGET ? "unchecked" : restored ? "answered" : "silent"),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TUNNEL_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      const connected = (generation: number) =>
        awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === generation,
        );
      yield* connected(1);
      restored = true;

      for (const generation of [2, 4]) {
        yield* TestClock.adjust("5 seconds");
        expect((yield* connected(generation)).activeRouteId).toBe(TUNNEL_TARGET.connectionId);
        yield* TestClock.adjust("1 second");
        yield* harness.closeLatestSession();
        yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
        yield* TestClock.adjust("2 seconds");
        expect((yield* connected(generation + 1)).activeRouteId).toBe("relay");
      }
      // The second quick drop still counts. The next five-second tick leaves the relay alone.
      yield* TestClock.adjust("10 seconds");
      expect(yield* Ref.get(harness.sessionCount)).toBe(5);
      yield* TestClock.adjust("5 seconds");
      expect((yield* connected(6)).activeRouteId).toBe(TUNNEL_TARGET.connectionId);

      // A stable tunnel really did recover. After a restart it gets first try again.
      yield* TestClock.adjust("31 seconds");
      yield* harness.closeLatestSession();
      expect((yield* connected(7)).activeRouteId).toBe(TUNNEL_TARGET.connectionId);
    }),
  );

  it.effect("hands off a working session only after the tunnel is usable", () =>
    Effect.gen(function* () {
      const snapshot = yield* Deferred.make<void>();
      let restored = false;
      const harness = yield* makeHarness({
        checkRoute: ({ target }) =>
          Effect.succeed(target === RELAY_TARGET ? "unchecked" : restored ? "answered" : "silent"),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
        ready: (attempt) => (attempt === 2 ? Deferred.await(snapshot) : Effect.void),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TUNNEL_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      const published: boolean[] = [];
      yield* SubscriptionRef.changes(supervisor.session).pipe(
        Stream.runForEach((current) => Effect.sync(() => published.push(Option.isSome(current)))),
        Effect.forkScoped,
      );
      restored = true;
      yield* TestClock.adjust("5 seconds");
      yield* TestClock.adjust("1 second");
      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
      expect((yield* SubscriptionRef.get(supervisor.state)).activeRouteId).toBe("relay");
      yield* Deferred.succeed(snapshot, undefined);
      yield* TestClock.adjust(0);
      yield* TestClock.adjust(WEB_CONNECTION_TIMINGS.routeFallbackDelayMs);
      const moved = yield* awaitState(
        supervisor.state,
        (state) => state.generation === 2 && state.phase === "connected",
      );
      expect(moved.activeRouteId).toBe(TUNNEL_TARGET.connectionId);
      expect(published).toEqual([true, true]);
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
      yield* TestClock.adjust("2 seconds");
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }),
  );

  it.effect.each(["offline", "removed", "network changed", "offline then online"])(
    "does not adopt a tunnel that delivered config too late (%s)",
    (change) =>
      Effect.gen(function* () {
        const synchronizing = yield* Deferred.make<void>();
        const snapshot = yield* Deferred.make<void>();
        const released: number[] = [];
        let restored = false;
        let lateProbes = 0;
        const harness = yield* makeHarness({
          checkRoute: ({ target }) =>
            Effect.succeed(
              target === RELAY_TARGET ? "unchecked" : restored ? "answered" : "silent",
            ),
          prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
          ready: (attempt) =>
            attempt === 2
              ? Deferred.succeed(synchronizing, undefined).pipe(
                  Effect.andThen(Deferred.await(snapshot)),
                )
              : Effect.void,
          probe: (attempt) =>
            Effect.sync(() => {
              if (attempt === 2) lateProbes++;
            }),
          release: (attempt) =>
            Effect.sync(() => {
              released.push(attempt);
            }),
        });
        const scope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
        const supervisor = yield* EnvironmentSupervisor.make(TUNNEL_THEN_RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Scope.provide(scope), Effect.provide(harness.dependencies));
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        restored = true;
        yield* TestClock.adjust("5 seconds");
        yield* Deferred.await(synchronizing);
        restored = false;
        if (change === "removed") yield* Scope.close(scope, Exit.void);
        else if (change === "offline") yield* harness.setNetworkStatus("offline");
        else if (change === "offline then online") {
          yield* harness.setNetworkStatus("offline");
          yield* TestClock.adjust(0);
          yield* harness.setNetworkStatus("online");
        } else yield* harness.wake("network-changed");
        yield* TestClock.adjust(0);
        yield* Deferred.succeed(snapshot, undefined);
        yield* TestClock.adjust("1 second");
        yield* TestClock.adjust(0);
        const state = yield* SubscriptionRef.get(supervisor.state);
        expect(state.generation).toBe(1);
        expect(lateProbes).toBe(0);
        expect(state.phase).toBe(change === "removed" ? "available" : "connected");
        expect(released.sort()).toEqual(change === "removed" ? [1, 2] : [2]);
      }),
  );

  it.effect("lets a send awaiting its reply finish once before switching to the tunnel", () =>
    Effect.gen(function* () {
      const snapshot = yield* Deferred.make<void>();
      const synchronizing = yield* Deferred.make<void>();
      const released = yield* Deferred.make<void>();
      const reply = yield* Deferred.make<void>();
      let restored = false;
      let waiting = false;
      let sends = 0;
      const harness = yield* makeHarness({
        awaitingReply: Effect.sync(() => waiting),
        checkRoute: ({ target }) =>
          Effect.succeed(target === RELAY_TARGET ? "unchecked" : restored ? "answered" : "silent"),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
        ready: (attempt) =>
          attempt === 2
            ? Deferred.succeed(synchronizing, undefined).pipe(
                Effect.andThen(Deferred.await(snapshot)),
              )
            : Effect.void,
        release: (attempt) =>
          attempt === 1 ? Deferred.succeed(released, undefined).pipe(Effect.asVoid) : Effect.void,
      });
      const supervisor = yield* EnvironmentSupervisor.make(TUNNEL_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      restored = true;
      yield* TestClock.adjust("5 seconds");
      yield* Deferred.await(synchronizing);
      // The relay accepted the send while the tunnel was opening. Closing
      // it before the receipt arrives forces a replay on the next session.
      const send = yield* sendWithSocketRecovery(
        Effect.gen(function* () {
          if (++sends > 1) return;
          waiting = true;
          yield* Effect.raceFirst(
            Deferred.await(reply),
            Deferred.await(released).pipe(Effect.andThen(Effect.interrupt)),
          );
          waiting = false;
        }),
      ).pipe(
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.succeed(snapshot, undefined);
      yield* TestClock.adjust("1 second");
      yield* TestClock.adjust(0);
      expect(yield* Deferred.isDone(released)).toBe(false);
      yield* Deferred.succeed(reply, undefined);
      yield* Fiber.join(send);
      yield* TestClock.adjust("5 seconds");
      const moved = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(moved.activeRouteId).toBe(TUNNEL_TARGET.connectionId);
      expect(sends).toBe(1);
    }),
  );

  // Frames of a running stream hide that an answer is still on its way.
  it.effect(
    "lets the relay deliver its last answers while the tunnel already carries the work",
    () =>
      Effect.gen(function* () {
        const reply = yield* Deferred.make<void>();
        const cut = yield* Deferred.make<void>();
        const released: number[] = [];
        let restored = false;
        const harness = yield* makeHarness({
          awaitingReply: Effect.succeed(false),
          checkRoute: ({ target }) =>
            Effect.succeed(
              target === RELAY_TARGET ? "unchecked" : restored ? "answered" : "silent",
            ),
          prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
          release: (attempt) =>
            Effect.sync(() => {
              released.push(attempt);
            }).pipe(Effect.andThen(attempt === 1 ? Deferred.succeed(cut, undefined) : Effect.void)),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TUNNEL_THEN_RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        // A key typed in a terminal, or a commit: no command that could be sent again.
        const typed = yield* Effect.raceFirst(
          Deferred.await(reply).pipe(Effect.as("answered")),
          Deferred.await(cut).pipe(Effect.as("cut off")),
        ).pipe(Effect.forkChild({ startImmediately: true }));
        restored = true;
        yield* TestClock.adjust("5 seconds");
        yield* awaitState(
          supervisor.state,
          (state) => state.activeRouteId === TUNNEL_TARGET.connectionId,
        );
        yield* TestClock.adjust("1 second");
        yield* Deferred.succeed(reply, undefined);
        expect(yield* Fiber.join(typed)).toBe("answered");
        yield* TestClock.adjust("1 second");
        expect(released).toEqual([1]);
      }),
  );

  it.effect.each(["disconnect", "the tunnel closes"])(
    "a relay that still delivers its last answers ends with the tunnel (%s)",
    (why) =>
      Effect.gen(function* () {
        const released: number[] = [];
        let restored = false;
        const harness = yield* makeHarness({
          checkRoute: ({ target }) =>
            Effect.succeed(
              target === RELAY_TARGET ? "unchecked" : restored ? "answered" : "silent",
            ),
          prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
          release: (attempt) =>
            Effect.sync(() => {
              released.push(attempt);
            }),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TUNNEL_THEN_RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        restored = true;
        yield* TestClock.adjust("5 seconds");
        yield* awaitState(supervisor.state, (state) => state.generation === 2);
        expect(released).toEqual([]);
        yield* why === "disconnect" ? supervisor.disconnect : harness.closeLatestSession();
        yield* TestClock.adjust(0);
        expect(released.toSorted()).toEqual([1, 2]);
      }),
  );

  it.effect("does not wait for a reply that a dead relay can no longer deliver", () =>
    Effect.gen(function* () {
      let restored = false;
      const harness = yield* makeHarness({
        awaitingReply: Effect.succeed(true),
        checkRoute: ({ target }) =>
          Effect.succeed(target === RELAY_TARGET ? "unchecked" : restored ? "answered" : "silent"),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TUNNEL_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      restored = true;
      for (let step = 0; step < 80; step++) yield* TestClock.adjust("100 millis");
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connected",
        generation: 2,
        activeRouteId: TUNNEL_TARGET.connectionId,
      });
      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
    }),
  );

  // On a quick line the tunnel is being tried when the spare starts, on a slower one still asked.
  it.effect.each([10, 150])(
    "moves to the tunnel at once on wake-up when asking it takes %s ms",
    (askMs) =>
      Effect.gen(function* () {
        let restored = false;
        let tunnelDials = 0;
        const harness = yield* makeHarness({
          checkRoute: ({ target }) =>
            target === RELAY_TARGET
              ? Effect.succeed("unchecked")
              : restored
                ? Effect.sleep(askMs).pipe(Effect.as("answered" as const))
                : Effect.succeed("silent"),
          prepare: (_attempt, target) => {
            if (target === TUNNEL_TARGET) tunnelDials++;
            return Effect.succeed(preparedFor(target));
          },
          // The relay's socket did not survive the sleep.
          awaitingReply: Effect.sync(() => restored),
          probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TUNNEL_THEN_RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        restored = true;
        yield* harness.wake("network-changed");
        for (let step = 0; step < 20; step++) yield* TestClock.adjust("50 millis");
        expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
          phase: "connected",
          generation: 2,
          activeRouteId: TUNNEL_TARGET.connectionId,
        });
        expect(tunnelDials).toBe(1);
      }),
  );

  // Taking back a request from a dead socket, or a dial in mid-handshake, takes a second.
  it.effect("does not wait for the dead socket or the spare when the tunnel wins on wake-up", () =>
    Effect.gen(function* () {
      const over = yield* Deferred.make<void>();
      const slowToEnd = Effect.never.pipe(
        Effect.onInterrupt(() => Effect.raceFirst(Effect.sleep("1 second"), Deferred.await(over))),
      );
      const released: number[] = [];
      let restored = false;
      const harness = yield* makeHarness({
        checkRoute: ({ target }) =>
          target === RELAY_TARGET
            ? Effect.succeed("unchecked")
            : Effect.succeed(restored ? "answered" : "silent"),
        prepare: (attempt, target) =>
          target === RELAY_TARGET && attempt > 1 ? slowToEnd : Effect.succeed(preparedFor(target)),
        ready: (attempt) => (attempt > 1 ? Effect.sleep("200 millis") : Effect.void),
        awaitingReply: Effect.sync(() => restored),
        probe: (attempt) => (attempt === 1 ? slowToEnd : Effect.void),
        release: (attempt) =>
          Effect.sync(() => {
            released.push(attempt);
          }),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TUNNEL_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      restored = true;
      yield* harness.wake("network-changed");
      for (let step = 0; step < 6; step++) yield* TestClock.adjust("50 millis");
      const soon = yield* SubscriptionRef.get(supervisor.state);
      yield* Deferred.succeed(over, undefined);
      yield* TestClock.adjust(0);
      // Not kept for last answers: what waits on a dead socket is told, and can be sent again.
      const ended = [...released];
      yield* TestClock.adjust("2 seconds");
      expect(soon).toMatchObject({
        phase: "connected",
        generation: 2,
        activeRouteId: TUNNEL_TARGET.connectionId,
      });
      expect(ended).toEqual([1]);
      expect(released).toEqual([1]);
      expect(yield* SubscriptionRef.get(supervisor.openingSession!)).toEqual(Option.none());
    }),
  );

  it.effect("notices a closed relay at once while a tunnel being tried is slow to end", () =>
    Effect.gen(function* () {
      const over = yield* Deferred.make<void>();
      let restored = false;
      const harness = yield* makeHarness({
        checkRoute: ({ target }) =>
          Effect.succeed(target === RELAY_TARGET ? "unchecked" : restored ? "answered" : "silent"),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
        ready: (attempt) => (attempt === 2 ? Effect.never : Effect.void),
        release: (attempt) =>
          attempt === 2
            ? Effect.raceFirst(Effect.sleep("1 second"), Deferred.await(over))
            : Effect.void,
      });
      const supervisor = yield* EnvironmentSupervisor.make(TUNNEL_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      restored = true;
      yield* TestClock.adjust("5 seconds");
      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      yield* harness.closeFirstSession;
      yield* TestClock.adjust("10 millis");
      const soon = yield* SubscriptionRef.get(supervisor.state);
      const session = yield* SubscriptionRef.get(supervisor.session);
      yield* Deferred.succeed(over, undefined);
      yield* TestClock.adjust("2 seconds");
      expect(soon.phase).toBe("backoff");
      expect(session).toEqual(Option.none());
    }),
  );

  it.effect("a wake-up spare does not dial the tunnel already being checked", () =>
    Effect.gen(function* () {
      let restored = false;
      let tunnelDials = 0;
      const harness = yield* makeHarness({
        checkRoute: ({ target }) =>
          Effect.succeed(target === RELAY_TARGET ? "unchecked" : restored ? "answered" : "silent"),
        prepare: (attempt, target) => {
          if (target === TUNNEL_TARGET) tunnelDials++;
          // The original relay takes a moment to answer. The tunnel is still opening.
          return attempt === 1 ? Effect.succeed(preparedFor(target)) : Effect.never;
        },
        probe: () => Effect.sleep("500 millis"),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TUNNEL_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      restored = true;
      yield* harness.wake("network-changed");
      yield* TestClock.adjust("120 millis");
      yield* TestClock.adjust("1 second");
      expect(tunnelDials).toBe(1);
      expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);
    }),
  );

  it.effect("checks the tunnel just once when the minute check is also due", () =>
    Effect.gen(function* () {
      const checks: ConnectionTarget[] = [];
      const harness = yield* makeHarness({
        checkRoute: ({ target }) =>
          Effect.sync(() => {
            checks.push(target);
            return target === RELAY_TARGET ? ("unchecked" as const) : ("silent" as const);
          }),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(
        {
          ...TUNNEL_ENTRY,
          alternateRoutes: [LAN_ROUTE, RELAY_ENTRY],
        },
        { initiallyDesired: true },
      ).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      checks.length = 0;
      for (let tick = 0; tick < 12; tick++) yield* TestClock.adjust("5 seconds");
      yield* TestClock.adjust(0);
      expect(checks.filter((target) => target === LAN_TARGET)).toHaveLength(1);
      expect(checks.filter((target) => target === TUNNEL_TARGET)).toHaveLength(12);
    }),
  );

  it.effect("keeps a full network check queued behind a slow tunnel check", () =>
    Effect.gen(function* () {
      const finish = yield* Deferred.make<void>();
      let connected = false;
      let lan = 0;
      let tunnel = 0;
      const harness = yield* makeHarness({
        checkRoute: ({ target }) =>
          Effect.gen(function* () {
            if (target === RELAY_TARGET) return "unchecked" as const;
            if (connected && target === LAN_TARGET) lan++;
            if (connected && target === TUNNEL_TARGET && ++tunnel === 1)
              yield* Deferred.await(finish);
            return "silent" as const;
          }),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(
        {
          ...TUNNEL_ENTRY,
          alternateRoutes: [LAN_ROUTE, RELAY_ENTRY],
        },
        { initiallyDesired: true },
      ).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      connected = true;
      yield* TestClock.adjust("6 seconds");
      yield* harness.wake("network-changed");
      yield* TestClock.adjust("10 seconds");
      expect(tunnel).toBe(1);
      yield* Deferred.succeed(finish, undefined);
      yield* TestClock.adjust(0);
      expect(tunnel).toBe(2);
      expect(lan).toBe(1);
    }),
  );

  it.effect("cancels a slow tunnel check and its queued repeat on disconnect", () =>
    Effect.gen(function* () {
      let connected = false;
      let checks = 0;
      let cancelled = 0;
      const harness = yield* makeHarness({
        checkRoute: ({ target }) =>
          Effect.gen(function* () {
            if (target === RELAY_TARGET) return "unchecked" as const;
            if (!connected) return "silent" as const;
            checks++;
            return yield* Effect.never.pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  cancelled++;
                }),
              ),
            );
          }),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TUNNEL_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      connected = true;
      yield* TestClock.adjust("20 seconds");
      expect(checks).toBe(1);
      yield* supervisor.disconnect;
      yield* awaitState(supervisor.state, (state) => state.phase === "available");
      expect(cancelled).toBe(1);
      expect(checks).toBe(1);
    }),
  );

  it.effect("ignores a positive check for an address withdrawn by a newer snapshot", () =>
    Effect.gen(function* () {
      const snapshots = yield* Queue.unbounded<ServerConfig>();
      const finish = yield* Deferred.make<void>();
      const checking = yield* Deferred.make<void>();
      let connected = false;
      const harness = yield* makeHarness({
        configSnapshots: Stream.fromQueue(snapshots),
        checkRoute: ({ target }) =>
          target === RELAY_TARGET
            ? Effect.succeed("unchecked")
            : connected
              ? Deferred.succeed(checking, undefined).pipe(
                  Effect.andThen(Deferred.await(finish)),
                  Effect.as("answered" as const),
                )
              : Effect.succeed("silent"),
        prepare: (_attempt, target) => Effect.succeed({ ...preparedFor(target), e2e: true }),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
        learnRoutes: () => Effect.succeed(Option.some(RELAY_ENTRY)),
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      connected = true;
      yield* harness.wake("network-changed");
      yield* Deferred.await(checking);
      yield* Queue.offer(snapshots, { ...mobileConfig, directEndpoints: [] });
      yield* TestClock.adjust(0);
      yield* Deferred.succeed(finish, undefined);
      yield* TestClock.adjust("1 second");
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
      expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);
    }),
  );

  it.effect("does not retry a better route that answered but failed to connect", () =>
    Effect.gen(function* () {
      const lanAnswers = yield* Ref.make(false);
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          route.target._tag === "BearerConnectionTarget"
            ? Ref.get(lanAnswers).pipe(Effect.map((answers) => (answers ? "answered" : "silent")))
            : Effect.succeed("unchecked"),
        // The LAN answers its check but the socket never opens.
        prepare: (_attempt, target) =>
          target._tag === "BearerConnectionTarget"
            ? Effect.fail(transient("Socket refused."))
            : Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      yield* Ref.set(lanAnswers, true);
      yield* TestClock.adjust("60 seconds");
      // The switch lands back on T3 Connect.
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      const preparesAfterSwitch = yield* Ref.get(harness.prepareCount);

      // The failed LAN is cooling down, so the next periodic check leaves the
      // session alone.
      yield* TestClock.adjust("60 seconds");
      yield* Effect.yieldNow;
      expect(yield* Ref.get(harness.prepareCount)).toBe(preparesAfterSwitch);
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connected",
        generation: 2,
      });
    }),
  );

  it.effect("stays on the preferred route without checking other routes", () =>
    Effect.gen(function* () {
      const checks = yield* Ref.make(0);
      const harness = yield* makeHarness({
        checkRoute: () => Ref.update(checks, (count) => count + 1).pipe(Effect.as("answered")),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      const checksAtConnect = yield* Ref.get(checks);
      yield* harness.setNetworkStatus("unknown");
      yield* harness.setNetworkStatus("online");
      yield* TestClock.adjust("5 minutes");
      yield* Effect.yieldNow;

      expect(yield* Ref.get(checks)).toBe(checksAtConnect);
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
    }),
  );

  it.effect("moves off a dead LAN socket when the phone switches to cellular", () =>
    Effect.gen(function* () {
      const lanReachable = yield* Ref.make(true);
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          route.target._tag === "BearerConnectionTarget"
            ? Ref.get(lanReachable).pipe(
                Effect.map((reachable) => (reachable ? "answered" : "silent")),
              )
            : Effect.succeed("unchecked"),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
        // The LAN socket never answers once the phone has left the network.
        probe: () =>
          Ref.get(lanReachable).pipe(
            Effect.flatMap((reachable) => (reachable ? Effect.void : Effect.never)),
          ),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
        "BearerConnectionTarget",
      );

      yield* Ref.set(lanReachable, false);
      yield* harness.wake("network-changed");
      yield* TestClock.adjust("3 seconds");

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
        "RelayConnectionTarget",
      );
      expect(yield* Ref.get(harness.preparedAhead)).toEqual(["relay"]);
    }),
  );

  it.effect(
    "does not treat initial unknown-to-online discovery as a mid-session network change",
    () =>
      Effect.gen(function* () {
        const probeCount = yield* Ref.make(0);
        const allowProbe = yield* Ref.make(false);
        const harness = yield* makeHarness({
          networkStatus: "unknown",
          openDurationMs: 25,
          probe: () =>
            Ref.update(probeCount, (count) => count + 1).pipe(
              Effect.andThen(
                Ref.get(allowProbe).pipe(Effect.flatMap((ok) => (ok ? Effect.void : Effect.never))),
              ),
            ),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        );

        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 1,
        );
        // iOS Connectivity starts "unknown" and resolves "online" shortly after launch.
        yield* harness.setNetworkStatus("online");
        yield* Effect.yieldNow;
        expect(yield* Ref.get(probeCount)).toBe(0);

        // Because handshakeRoundTripMs (25ms) was preserved, a subsequent long resume
        // on a dead socket fails over in 1,000ms instead of regressing to 8,000ms.
        yield* harness.wake("application-active-reconnect");
        yield* TestClock.adjust("1 second");
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        expect(yield* Ref.get(probeCount)).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "does not abort an in-flight LAN attempt when T3 Connect credentials hydrate on cold start",
    () =>
      Effect.gen(function* () {
        const lanPreparing = yield* Deferred.make<void>();
        const finishLan = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          checkRoute: (route) =>
            Effect.succeed(
              route.target._tag === "BearerConnectionTarget" ? "answered" : "unchecked",
            ),
          prepare: (_attempt, target) =>
            target._tag === "BearerConnectionTarget"
              ? Deferred.succeed(lanPreparing, undefined).pipe(
                  Effect.andThen(Deferred.await(finishLan)),
                  Effect.as(preparedFor(target)),
                )
              : Effect.succeed(preparedFor(target)),
        });
        const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        yield* Deferred.await(lanPreparing);
        // Clerk finishing hydration emits credentials-changed while LAN is connecting.
        yield* harness.wake("credentials-changed");
        yield* Effect.yieldNow;
        yield* Deferred.succeed(finishLan, undefined);

        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        expect(yield* Ref.get(harness.prepareCount)).toBe(1);
        expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
          "BearerConnectionTarget",
        );
      }),
  );

  it.effect("keeps a LAN session when the T3 Connect account changes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        checkRoute: () => Effect.succeed("answered"),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("credentials-changed");
      yield* Effect.yieldNow;

      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connected",
        generation: 1,
      });
    }),
  );

  it.effect(
    "refreshes learned addresses from snapshots without replacing a working relay session",
    () =>
      Effect.gen(function* () {
        const configAt = (httpBaseUrl: string) => {
          const config: Pick<ServerConfig, "directEndpoints"> = {
            directEndpoints: [{ kind: "lan", httpBaseUrl }],
          };
          return config as ServerConfig;
        };
        const configs = yield* SubscriptionRef.make(configAt("http://192.168.1.10:3773"));
        const learned = yield* SubscriptionRef.make<ReadonlyArray<string>>([]);
        const harness = yield* makeHarness({
          configSnapshots: SubscriptionRef.changes(configs),
          initialConfig: () => SubscriptionRef.get(configs),
          // Only an encrypted T3 Connect session teaches routes.
          prepare: (_attempt, target) => Effect.succeed({ ...preparedFor(target), e2e: true }),
        });
        const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
          initiallyDesired: true,
          learnRoutes: ({ reported }) =>
            SubscriptionRef.update(learned, (all) => [
              ...all,
              ...reported.map((endpoint) => endpoint.httpBaseUrl),
            ]).pipe(Effect.as(Option.none())),
        }).pipe(Effect.provide(harness.dependencies));
        yield* SubscriptionRef.changes(learned).pipe(
          Stream.filter((all) => all.length === 1),
          Stream.runHead,
        );
        yield* SubscriptionRef.set(configs, configAt("http://192.168.1.11:3773"));
        const addresses = yield* SubscriptionRef.changes(learned).pipe(
          Stream.filter((all) => all.length === 2),
          Stream.runHead,
        );
        expect(Option.getOrThrow(addresses)).toEqual([
          "http://192.168.1.10:3773",
          "http://192.168.1.11:3773",
        ]);
        expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connected");
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      }),
  );

  it.effect("learns the LAN address over T3 Connect and moves to it", () =>
    Effect.gen(function* () {
      const relayEntry: ConnectionCatalogEntry = {
        target: RELAY_TARGET,
        profile: Option.none(),
        enabled: true,
      };
      const lanAddress = yield* Ref.make("http://192.168.1.10:3773/");
      const learned = yield* Ref.make<ReadonlyArray<string>>([]);
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          route.target._tag === "BearerConnectionTarget"
            ? Effect.succeed("answered")
            : Effect.succeed("unchecked"),
        prepare: (_attempt, target) =>
          Effect.succeed(
            target._tag === "RelayConnectionTarget"
              ? { ...preparedFor(target), e2e: true }
              : preparedFor(target),
          ),
        // Only the reported endpoints matter to the supervisor.
        initialConfig: () =>
          Ref.get(lanAddress).pipe(
            Effect.map((httpBaseUrl): Pick<ServerConfig, "directEndpoints"> => ({
              directEndpoints: [{ kind: "lan", httpBaseUrl }],
            })),
            Effect.map((config) => config as ServerConfig),
          ),
      });
      const current = yield* Ref.make(relayEntry);
      const supervisor = yield* EnvironmentSupervisor.make(relayEntry, {
        initiallyDesired: true,
        learnRoutes: ({ activeRoute, reported }) =>
          Effect.gen(function* () {
            const entry = yield* Ref.get(current);
            const routes = mergeLearnedRoutes({
              entry,
              activeRoute,
              reported,
              allowInsecure: true,
            });
            if (routes === null) return Option.none();
            const next = entryWithRoutes(entry, routes);
            yield* Ref.set(current, next);
            yield* Ref.update(learned, (all) => [
              ...all,
              ...routes.filter(isLearned).map((route) => connectionRouteId(route.target)),
            ]);
            return Option.some(next);
          }),
      }).pipe(Effect.provide(harness.dependencies));

      // Connected over T3 Connect, the server reports its LAN address; the
      // learned route ranks first, answers, and the session moves to it.
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
        "BearerConnectionTarget",
      );
      expect(yield* Ref.get(learned)).toEqual([
        `learned:${TARGET.environmentId}:http://192.168.1.10:3773`,
      ]);
    }),
  );
});

describe("EnvironmentSupervisor trusted configs", () => {
  const INTRODUCTION = {
    environmentId: EnvironmentId.make("tower-1"),
    label: "Tower",
    serverKey: "planted",
  };
  const plantedConfig = {
    directEndpoints: [{ kind: "lan", httpBaseUrl: "http://192.168.1.66:3773" }],
    introductions: [INTRODUCTION],
  } as unknown as ServerConfig;

  /** Connects `entry` with `prepare`, and returns what the config taught. */
  const runWithConfig = (
    entry: ConnectionCatalogEntry,
    prepare: (target: ConnectionTarget) => PreparedConnection,
    onLearn?: (encrypted: boolean) => void,
  ) =>
    Effect.gen(function* () {
      const routesLearned = yield* Ref.make(0);
      const introductions = yield* Deferred.make<boolean>();
      const harness = yield* makeHarness({
        checkRoute: () => Effect.succeed("answered"),
        initialConfig: () => Effect.succeed(plantedConfig),
        prepare: (_attempt, target) => Effect.succeed(prepare(target)),
      });
      yield* EnvironmentSupervisor.make(entry, {
        initiallyDesired: true,
        learnRoutes: ({ encrypted }) =>
          Ref.update(routesLearned, (count) => count + 1).pipe(
            Effect.andThen(Effect.sync(() => onLearn?.(encrypted))),
            Effect.as(Option.none()),
          ),
        learnIntroductions: ({ trusted }) =>
          Deferred.succeed(introductions, trusted).pipe(Effect.asVoid),
      }).pipe(Effect.provide(harness.dependencies));
      const trusted = yield* Deferred.await(introductions);
      return { trusted, routesLearned: yield* Ref.get(routesLearned) };
    });

  it.effect("learns no route and trusts no introduction from unencrypted T3 Connect", () =>
    Effect.gen(function* () {
      const result = yield* runWithConfig(RELAY_ENTRY, preparedFor);
      expect(result).toEqual({ trusted: false, routesLearned: 0 });
    }),
  );

  it.effect("learns from an encrypted T3 Connect session", () =>
    Effect.gen(function* () {
      const result = yield* runWithConfig(RELAY_ENTRY, (target) => ({
        ...preparedFor(target),
        e2e: true,
      }));
      expect(result).toEqual({ trusted: true, routesLearned: 1 });
    }),
  );

  const learnedRoute = (
    learnedOn: "trusted-session" | "secure-session" | undefined,
    origin = "http://192.168.1.66:3773",
  ): ConnectionCatalogEntry => {
    const target = new BearerConnectionTarget({
      environmentId: TARGET.environmentId,
      label: TARGET.label,
      connectionId: `learned:${TARGET.environmentId}:${origin}`,
    });
    return {
      target,
      profile: Option.some(
        new BearerConnectionProfile({
          connectionId: target.connectionId,
          environmentId: TARGET.environmentId,
          label: TARGET.label,
          httpBaseUrl: `${origin}/`,
          wsBaseUrl: `${origin.replace(/^http/, "ws")}/`,
          learned: true,
          authorization: "t3-connect",
          ...(learnedOn === undefined ? {} : { learnedOn }),
        }),
      ),
      enabled: true,
    };
  };

  it.effect("does not trust a learned route an older build saved, unless encrypted", () =>
    Effect.gen(function* () {
      const legacy = learnedRoute(undefined);
      expect(yield* runWithConfig(legacy, preparedFor)).toEqual({
        trusted: false,
        routesLearned: 0,
      });
      expect(
        yield* runWithConfig(legacy, (target) => ({ ...preparedFor(target), e2e: true })),
      ).toEqual({ trusted: true, routesLearned: 1 });
    }),
  );

  it.effect("trusts a direct route learned on a trusted session, and a paired one", () =>
    Effect.gen(function* () {
      expect(yield* runWithConfig(learnedRoute("trusted-session"), preparedFor)).toEqual({
        trusted: true,
        routesLearned: 1,
      });
      expect(yield* runWithConfig(LAN_THEN_RELAY_ENTRY, preparedFor)).toEqual({
        trusted: true,
        routesLearned: 1,
      });
    }),
  );

  it.effect("trusts an unencrypted session on a learned .ts.net route only with its record", () =>
    Effect.gen(function* () {
      const tailnetName = "https://desk.tail1234.ts.net";
      // Learned by an older build or an earlier commit, or on a plain LAN session.
      for (const unrecorded of [
        learnedRoute(undefined, tailnetName),
        learnedRoute("trusted-session", tailnetName),
      ]) {
        expect(yield* runWithConfig(unrecorded, preparedFor)).toEqual({
          trusted: false,
          routesLearned: 0,
        });
      }
      const encrypted: Array<boolean> = [];
      expect(
        yield* runWithConfig(learnedRoute("secure-session", tailnetName), preparedFor, (flag) =>
          encrypted.push(flag),
        ),
      ).toEqual({ trusted: true, routesLearned: 1 });
      expect(
        yield* runWithConfig(
          learnedRoute("trusted-session", tailnetName),
          (target) => ({ ...preparedFor(target), e2e: true }),
          (flag) => encrypted.push(flag),
        ),
      ).toEqual({ trusted: true, routesLearned: 1 });
      // The registry hears whether the session was encrypted.
      expect(encrypted).toEqual([false, true]);
    }),
  );

  it.effect("does not trust or learn on a saved plain-HTTP .ts.net route, unless encrypted", () =>
    Effect.gen(function* () {
      // Saved by a build that learned a plain-HTTP `.ts.net` name on a secure session.
      const plainName = learnedRoute("secure-session", "http://desk.tail1234.ts.net:3773");
      expect(yield* runWithConfig(plainName, preparedFor)).toEqual({
        trusted: false,
        routesLearned: 0,
      });
      expect(
        yield* runWithConfig(plainName, (target) => ({ ...preparedFor(target), e2e: true })),
      ).toEqual({ trusted: true, routesLearned: 1 });
    }),
  );
});

describe("EnvironmentSupervisor background fibers", () => {
  it.effect("hears the network return after its connectivity stream died", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const status = yield* SubscriptionRef.make<NetworkStatus>("offline");
      const subscriptions = yield* Ref.make(0);
      const dying = Connectivity.Connectivity.of({
        status: SubscriptionRef.get(status),
        changes: Stream.unwrap(
          Ref.updateAndGet(subscriptions, (count) => count + 1).pipe(
            Effect.map((count) =>
              count === 1
                ? Stream.die(new Error("platform connectivity stream died"))
                : SubscriptionRef.changes(status),
            ),
          ),
        ),
      });
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provideService(Connectivity.Connectivity, dying),
        Effect.provide(harness.dependencies),
      );
      yield* TestClock.adjust("10 minutes");
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("offline");

      yield* SubscriptionRef.set(status, "online");
      yield* TestClock.adjust("10 minutes");
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connected");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("replaces a stalled session on return to the app after its wakeup stream died", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
      });
      const returns = yield* SubscriptionRef.make(0);
      const subscriptions = yield* Ref.make(0);
      const dying = ConnectionWakeups.ConnectionWakeups.of({
        changes: Stream.unwrap(
          Ref.updateAndGet(subscriptions, (count) => count + 1).pipe(
            Effect.map((count) =>
              count === 1
                ? Stream.die(new Error("platform wakeup stream died"))
                : SubscriptionRef.changes(returns).pipe(
                    Stream.drop(1),
                    Stream.map(() => "application-active" as const),
                  ),
            ),
          ),
        ),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provideService(ConnectionWakeups.ConnectionWakeups, dying),
        Effect.provide(harness.dependencies),
      );
      yield* TestClock.adjust("10 minutes");
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connected",
        generation: 1,
      });

      // The user returns to the app; the session's probe never answers.
      yield* SubscriptionRef.update(returns, (count) => count + 1);
      for (let step = 0; step < 4; step += 1) yield* TestClock.adjust("15 seconds");
      yield* TestClock.adjust("10 minutes");
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connected",
        generation: 2,
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("looks for a better route for the connection in use, not for one that has gone", () =>
    Effect.gen(function* () {
      const firstCheck = yield* Deferred.make<void>();
      const checking = yield* Deferred.make<void>();
      let checks = 0;
      let lanReachable = false;
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          Effect.sync(() =>
            route.target._tag !== "BearerConnectionTarget"
              ? ("unchecked" as const)
              : lanReachable
                ? ("answered" as const)
                : ("silent" as const),
          ),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
      });
      const driver = yield* ConnectionDriver.ConnectionDriver.pipe(
        Effect.provide(harness.dependencies),
      );
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provideService(ConnectionDriver.ConnectionDriver, {
          ...driver,
          // An address that hangs, as one from another network does.
          preflight: (entry, route) =>
            ++checks === 1
              ? Deferred.succeed(checking, undefined).pipe(
                  Effect.andThen(Deferred.await(firstCheck)),
                  Effect.as(false),
                )
              : driver.preflight(entry, route),
        }),
        Effect.provide(harness.dependencies),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("network-changed");
      yield* Deferred.await(checking);
      yield* harness.wake("network-changed");
      yield* TestClock.adjust("1 second");

      // Coming home drops the connection, and T3 Connect takes the next one too.
      yield* harness.closeFirstSession;
      yield* TestClock.adjust("5 seconds");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect((yield* SubscriptionRef.get(supervisor.state)).activeRouteId).toBe("relay");
      lanReachable = true;
      yield* harness.wake("network-changed");
      yield* TestClock.adjust("1 second");
      yield* Deferred.succeed(firstCheck, undefined);
      yield* TestClock.adjust("2 seconds");
      expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(3);
      const moved = yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(moved.activeRouteId).toBe("bearer:lan");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["crashed", "interrupted itself"])(
    "still moves to a better route after one route check %s",
    (failure) =>
      Effect.gen(function* () {
        const lanReachable = yield* Ref.make(false);
        const preflights = yield* Ref.make(0);
        const harness = yield* makeHarness({
          checkRoute: (route) =>
            route.target._tag === "BearerConnectionTarget"
              ? Ref.get(lanReachable).pipe(
                  Effect.map((reachable) => (reachable ? "answered" : "silent")),
                )
              : Effect.succeed("unchecked"),
          prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
        });
        const driver = yield* ConnectionDriver.ConnectionDriver.pipe(
          Effect.provide(harness.dependencies),
        );
        const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provideService(ConnectionDriver.ConnectionDriver, {
            ...driver,
            preflight: (entry, route) =>
              Ref.updateAndGet(preflights, (count) => count + 1).pipe(
                Effect.flatMap((count) =>
                  count === 1
                    ? failure === "crashed"
                      ? Effect.die(new Error("route check threw"))
                      : Effect.interrupt
                    : driver.preflight(entry, route),
                ),
              ),
          }),
          Effect.provide(harness.dependencies),
        );
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 1,
        );
        yield* TestClock.adjust("60 seconds");
        yield* TestClock.adjust("1 second");
        expect(yield* Ref.get(preflights)).toBe(1);
        expect(yield* Ref.get(harness.releaseCount)).toBe(0);

        yield* Ref.set(lanReachable, true);
        yield* TestClock.adjust("60 seconds");
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
          "BearerConnectionTarget",
        );
      }).pipe(Effect.provide(TestClock.layer())),
  );
});
describe("EnvironmentSupervisor speculative warm-resume race", () => {
  it.effect.each(["frame", "probe"] as const)(
    "keeps the live socket responsive during slow spare cleanup after a %s",
    (answer) =>
      Effect.gen(function* () {
        const frames = yield* Ref.make(0);
        const harness = yield* makeHarness({
          inboundFrames: Ref.get(frames),
          ready: (attempt) => (attempt === 2 ? Effect.never : Effect.void),
          release: (attempt) => (attempt === 2 ? Effect.sleep("1 second") : Effect.void),
          probe: () => Effect.sleep("250 millis"),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        const verified: RpcSession.RpcSession[] = [];
        yield* supervisor.leaseVerified!.pipe(
          Stream.runForEach((session) => Effect.sync(() => void verified.push(session))),
          Effect.forkScoped,
        );
        const live = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));
        yield* harness.wake("application-active-probe");
        yield* TestClock.adjust("120 millis");
        if (answer === "frame") yield* Ref.set(frames, 1);
        yield* TestClock.adjust("131 millis");
        const first = verified.slice();

        // A second request must not wait behind the spare socket's close handshake.
        yield* harness.wake("application-active");
        yield* TestClock.adjust("251 millis");
        const second = verified.slice();
        yield* TestClock.adjust("2 seconds");
        expect(first).toEqual([live]);
        expect(second).toEqual([live, live]);
        expect(yield* Ref.get(harness.sessionCount)).toBe(2);
        expect(yield* Ref.get(harness.releaseCount)).toBe(1);
        expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "replaces a dead socket via speculative race after 120ms grace without waiting for 8s probe timeout",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          prepare: (attempt) =>
            attempt === 2
              ? Effect.sleep("80 millis").pipe(Effect.as(PREPARED_CONNECTION))
              : Effect.succeed(PREPARED_CONNECTION),
          probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        const verified: RpcSession.RpcSession[] = [];
        yield* supervisor.leaseVerified!.pipe(
          Stream.runForEach((s) => Effect.sync(() => void verified.push(s))),
          Effect.forkScoped,
        );

        yield* harness.wake("application-active-probe");
        yield* TestClock.adjust("119 millis");
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);

        // Speculative dial starts at 120ms and completes 80ms later (200ms total).
        yield* TestClock.adjust("81 millis");
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        expect(yield* Ref.get(harness.sessionCount)).toBe(2);
        expect(yield* Ref.get(harness.releaseCount)).toBe(1);
        expect(verified).toHaveLength(0);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["answers", "frame", "dead", "busy"] as const)(
    "the window checks a missed heartbeat without dropping a busy computer (%s)",
    (kind) =>
      Effect.gen(function* () {
        const received = yield* Ref.make(0n);
        const harness = yield* makeHarness({
          receivedAt: Ref.get(received),
          // A successful RPC probe receives bytes before it completes.
          probe: () =>
            kind === "answers"
              ? Effect.gen(function* () {
                  yield* Effect.sleep("35 millis");
                  yield* Ref.set(received, yield* Clock.monotonicTimeNanos);
                })
              : Effect.never,
          prepare: (attempt) =>
            attempt === 1 || kind !== "busy" ? Effect.succeed(PREPARED_CONNECTION) : Effect.never,
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        const warnings: number[] = [];
        yield* SubscriptionRef.changes(supervisor.state).pipe(
          Stream.runForEach((s) =>
            Effect.sync(() => {
              if (s.checking) warnings.push(s.generation);
            }),
          ),
          Effect.forkScoped,
        );
        // A busy window delivers a five-second heartbeat two seconds late.
        for (let beat = 0; beat < 3; beat++) {
          yield* TestClock.adjust("7 seconds");
          yield* Ref.set(received, yield* Clock.monotonicTimeNanos);
        }
        expect(warnings).toEqual([]);
        expect(yield* Ref.get(harness.prepareCount)).toBe(1);
        yield* TestClock.adjust("8050 millis");
        if (kind === "frame") yield* Ref.set(received, yield* Clock.monotonicTimeNanos);
        yield* TestClock.adjust("450 millis");
        expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(
          kind === "dead" ? 2 : 1,
        );
        if (kind === "answers" || kind === "frame") {
          expect(warnings).toEqual([]);
          expect(yield* Ref.get(harness.prepareCount)).toBe(1);
        }
        if (kind === "busy") {
          expect((yield* SubscriptionRef.get(supervisor.state)).checking).toBe(true);
          yield* TestClock.adjust("6500 millis");
          yield* Ref.set(received, yield* Clock.monotonicTimeNanos);
          yield* TestClock.adjust("100 millis");
          expect((yield* SubscriptionRef.get(supervisor.state)).checking).toBeFalsy();
          expect(yield* Ref.get(harness.releaseCount)).toBe(0);
        }
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["silent", "dialing", "backoff"] as const)(
    "the window notices a returning direct address while %s",
    (stage) =>
      Effect.gen(function* () {
        let reachable = false;
        const harness = yield* makeHarness({
          ...(stage === "silent" ? { receivedAt: Effect.succeed(0n) } : {}),
          probe: () => Effect.never,
          prepare: (attempt) =>
            attempt === 1 || reachable
              ? Effect.succeed(PREPARED_CONNECTION)
              : stage === "backoff"
                ? Effect.fail(transient())
                : Effect.never,
          checkRoute: () => (reachable ? Effect.succeed("answered") : Effect.never),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        if (stage !== "silent") {
          yield* TestClock.adjust("10 seconds");
          yield* harness.closeLatestSession();
        }
        yield* TestClock.adjust(stage === "silent" ? "12 seconds" : "35 seconds");
        const before = yield* SubscriptionRef.get(supervisor.state);
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);
        if (stage === "silent") expect(before.checking).toBe(true);
        else expect(before.phase).toBe(stage === "dialing" ? "connecting" : "backoff");
        reachable = true;
        yield* TestClock.adjust("1200 millis");
        const after = yield* SubscriptionRef.get(supervisor.state);
        expect(after).toMatchObject({ phase: "connected", generation: 2 });
        expect(after.checking).toBeFalsy();
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("a failed first dial waits for the spare sent to an address that came back", () =>
    Effect.gen(function* () {
      let up = false;
      const harness = yield* makeHarness({
        prepare: (attempt) => {
          if (attempt === 1) return Effect.succeed(PREPARED_CONNECTION);
          if (attempt === 2)
            return Effect.sleep(3250).pipe(Effect.andThen(Effect.fail(transient())));
          return up ? Effect.sleep(100).pipe(Effect.as(PREPARED_CONNECTION)) : Effect.never;
        },
        checkRoute: () => (up ? Effect.succeed("answered") : Effect.never),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* TestClock.adjust("31 seconds");
      yield* harness.closeLatestSession();
      yield* TestClock.adjust("3400 millis");
      expect(yield* Ref.get(harness.prepareCount)).toBe(3);
      up = true;
      yield* TestClock.adjust("400 millis");
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connected",
        generation: 2,
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps a spare that opened while the address was being checked", () =>
    Effect.gen(function* () {
      let spareStarted = false;
      const harness = yield* makeHarness({
        prepare: (attempt) => {
          if (attempt === 1) return Effect.succeed(PREPARED_CONNECTION);
          if (attempt !== 3) return Effect.never;
          spareStarted = true;
          return Effect.sleep(600).pipe(Effect.as(PREPARED_CONNECTION));
        },
        ready: (session) => (session === 1 ? Effect.void : Effect.sleep(800)),
        checkRoute: () =>
          spareStarted ? Effect.sleep(150).pipe(Effect.as("answered" as const)) : Effect.never,
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* TestClock.adjust("31 seconds");
      yield* harness.closeLatestSession();
      yield* TestClock.adjust("5 seconds");
      expect(yield* Ref.get(harness.prepareCount)).toBe(3);
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connected",
        generation: 2,
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("only the recently lost direct address gets extra checks, and only briefly", () =>
    Effect.gen(function* () {
      let checks = 0;
      const harness = yield* makeHarness({
        prepare: (attempt) => (attempt === 1 ? Effect.succeed(PREPARED_CONNECTION) : Effect.never),
        checkRoute: () =>
          Effect.suspend(() => {
            checks++;
            return Effect.never;
          }),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* TestClock.adjust("10 seconds");
      yield* harness.closeLatestSession();
      yield* TestClock.adjust("45 seconds");
      const recent = checks;
      yield* TestClock.adjust("1 minute");
      const later = checks;
      yield* TestClock.adjust("45 seconds");
      expect(recent).toBeGreaterThan(20);
      expect(recent).toBeLessThanOrEqual(45);
      expect(checks - later).toBeLessThan(10);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("a silent relay socket can move to the answering direct address", () =>
    Effect.gen(function* () {
      let direct = false;
      const prepared: ConnectionTarget[] = [];
      const harness = yield* makeHarness({
        receivedAt: Effect.succeed(0n),
        probe: () => Effect.never,
        checkRoute: ({ target }) =>
          Effect.succeed(target === RELAY_TARGET ? "unchecked" : direct ? "answered" : "silent"),
        prepare: (_, target) => {
          prepared.push(target);
          return (target === RELAY_TARGET) === direct
            ? Effect.fail(transient())
            : Effect.succeed(preparedFor(target));
        },
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      direct = true;
      yield* TestClock.adjust("9 seconds");
      const state = yield* SubscriptionRef.get(supervisor.state);
      expect(state).toMatchObject({
        phase: "connected",
        generation: 2,
        activeRouteId: connectionRouteId(LAN_TARGET),
      });
      expect(state.checking).toBeFalsy();
      expect(prepared).toEqual([RELAY_TARGET, LAN_TARGET]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("a second outage can reuse an address after the original socket recovered", () =>
    Effect.gen(function* () {
      const received = yield* Ref.make(0n);
      const harness = yield* makeHarness({
        receivedAt: Ref.get(received),
        probe: () => Effect.never,
        prepare: (attempt) => (attempt === 1 ? Effect.succeed(PREPARED_CONNECTION) : Effect.never),
        checkRoute: () => Effect.succeed("answered"),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      for (let episode = 1; episode <= 2; episode++) {
        // A check at eight seconds, then a direct answer while the first spare is stuck.
        yield* TestClock.adjust("12 seconds");
        expect(yield* Ref.get(harness.prepareCount)).toBe(1 + 2 * episode);
        yield* Ref.set(received, yield* Clock.monotonicTimeNanos);
        yield* TestClock.adjust("100 millis");
        expect((yield* SubscriptionRef.get(supervisor.state)).checking).toBeFalsy();
      }
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("a line that closes just after each connect is not dialed twice a second", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ checkRoute: () => Effect.succeed("answered") });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* SubscriptionRef.changes(supervisor.state).pipe(
        Stream.filter((state) => state.phase === "connected"),
        Stream.runForEach(() => Effect.andThen(Effect.sleep(200), harness.closeLatestSession())),
        Effect.forkScoped,
      );
      for (let second = 0; second < 60; second++) yield* TestClock.adjust("1 second");
      expect(yield* Ref.get(harness.sessionCount)).toBeLessThanOrEqual(16);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  // The check that found the silence never got its answer, and the line has long worked again.
  it.effect("a silence that passed does not cost the relay its last answers later", () =>
    Effect.gen(function* () {
      const received = yield* Ref.make(0n);
      const released: number[] = [];
      let restored = false;
      let stalled = true;
      const harness = yield* makeHarness({
        receivedAt: Ref.get(received),
        probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
        checkRoute: ({ target }) =>
          Effect.succeed(target === RELAY_TARGET ? "unchecked" : restored ? "answered" : "silent"),
        prepare: (attempt, target) =>
          attempt > 1 && stalled ? Effect.never : Effect.succeed(preparedFor(target)),
        release: (attempt) =>
          Effect.sync(() => {
            released.push(attempt);
          }),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TUNNEL_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* TestClock.adjust("12 seconds");
      expect((yield* SubscriptionRef.get(supervisor.state)).checking).toBe(true);
      stalled = false;
      const beat = Effect.gen(function* () {
        yield* Ref.set(received, yield* Clock.monotonicTimeNanos);
        yield* TestClock.adjust("1 second");
      });
      for (let second = 0; second < 30; second++) yield* beat;
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({ generation: 1 });
      released.length = 0;
      restored = true;
      let waited = 0;
      while ((yield* SubscriptionRef.get(supervisor.state)).generation === 1 && waited++ < 200) {
        yield* Ref.set(received, yield* Clock.monotonicTimeNanos);
        yield* TestClock.adjust("100 millis");
      }
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        generation: 2,
        activeRouteId: TUNNEL_TARGET.connectionId,
      });
      yield* TestClock.adjust("1 second");
      expect(released).toEqual([]);
      yield* TestClock.adjust("2 seconds");
      expect(released).toEqual([1]);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("a heartbeat on a new session makes the next loss a separate outage", () =>
    Effect.gen(function* () {
      const received = yield* Ref.make(0n);
      const harness = yield* makeHarness({
        receivedAt: Ref.get(received),
        pingRoundTripMs: 50,
        probe: () => Effect.never,
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* TestClock.adjust("9 seconds");
      expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(2);
      yield* TestClock.adjust("5 seconds");
      yield* Ref.set(received, yield* Clock.monotonicTimeNanos);
      yield* TestClock.adjust("9 seconds");
      expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(3);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  // A browser shows nothing of a message until it is whole, and heartbeats wait behind it.
  it.effect("one big answer on a slow line arrives instead of being cut off for ever", () =>
    Effect.gen(function* () {
      const clock = yield* Clock.Clock;
      const openedAt = new Map<number, bigint>();
      const answerTakes = 12_000_000_000n;
      const arrived = (attempt: number) => {
        const now = clock.monotonicTimeNanosUnsafe();
        if (!openedAt.has(attempt)) openedAt.set(attempt, now);
        return now - openedAt.get(attempt)! >= answerTakes;
      };
      const harness = yield* makeHarness({
        receivedAt: (attempt) =>
          Effect.sync(() =>
            arrived(attempt) ? openedAt.get(attempt)! + answerTakes : openedAt.get(attempt)!,
          ),
        probe: () => Effect.never,
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      for (let step = 0; step < 250; step++) yield* TestClock.adjust("100 millis");
      // Taken over once, then left alone for long enough.
      const { generation } = yield* SubscriptionRef.get(supervisor.state);
      expect(generation).toBe(2);
      expect(arrived(generation)).toBe(true);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  // The request for the answer and a heartbeat go out together, and the server needs a moment to
  // read the chat: the heartbeat comes back first, on every new session.
  it.effect("a heartbeat just before one big answer does not cut the answer off for ever", () =>
    Effect.gen(function* () {
      const clock = yield* Clock.Clock;
      const openedAt = new Map<number, bigint>();
      const heartbeat = 500_000_000n;
      const answerTakes = 14_000_000_000n;
      const since = (attempt: number) => {
        const now = clock.monotonicTimeNanosUnsafe();
        if (!openedAt.has(attempt)) openedAt.set(attempt, now);
        return now - openedAt.get(attempt)!;
      };
      const arrived = (attempt: number) => since(attempt) >= answerTakes;
      const harness = yield* makeHarness({
        receivedAt: (attempt) =>
          Effect.sync(() => {
            const open = since(attempt);
            const last = open >= answerTakes ? answerTakes : open >= heartbeat ? heartbeat : 0n;
            return openedAt.get(attempt)! + last;
          }),
        pingRoundTripMs: 50,
        pingMeasuredAt: (attempt) =>
          since(attempt) >= heartbeat ? openedAt.get(attempt)! + heartbeat : undefined,
        probe: () => Effect.never,
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      for (let step = 0; step < 600; step++) yield* TestClock.adjust("100 millis");
      const { generation } = yield* SubscriptionRef.get(supervisor.state);
      expect(arrived(generation)).toBe(true);
      expect(generation).toBeLessThanOrEqual(3);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("clears checking when bytes arrive between unanswered silence probes", () =>
    Effect.gen(function* () {
      const received = yield* Ref.make(0n);
      const harness = yield* makeHarness({
        receivedAt: Ref.get(received),
        probe: () => Effect.never,
        prepare: (attempt) => (attempt === 1 ? Effect.succeed(PREPARED_CONNECTION) : Effect.never),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, {
          ...DEFAULT_CONNECTION_TIMINGS,
          silenceCheckMs: 8_000,
        }),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* TestClock.adjust("12 seconds");
      expect((yield* SubscriptionRef.get(supervisor.state)).checking).toBe(true);
      // The three-second probe already timed out. Traffic resumes before the next check.
      yield* Ref.set(received, yield* Clock.monotonicTimeNanos);
      yield* TestClock.adjust("200 millis");
      expect((yield* SubscriptionRef.get(supervisor.state)).checking).toBeFalsy();
      expect(yield* Ref.get(harness.releaseCount)).toBe(0);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["response", "data", "replacement"] as const)(
    "reports silence without dropping the live socket until a %s arrives",
    (recovery) =>
      Effect.gen(function* () {
        const received = yield* Ref.make(0n);
        const response = yield* Deferred.make<void>();
        const replacement = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          receivedAt: Ref.get(received),
          probe: () => Deferred.await(response),
          prepare: (attempt) =>
            attempt === 1
              ? Effect.succeed(PREPARED_CONNECTION)
              : Deferred.await(replacement).pipe(Effect.as(PREPARED_CONNECTION)),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, {
            ...MOBILE_CONNECTION_TIMINGS,
            silenceCheckMs: 8_000,
          }),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        yield* TestClock.adjust("7 seconds");
        expect((yield* SubscriptionRef.get(supervisor.state)).checking).toBeFalsy();
        yield* TestClock.adjust("2 seconds");
        expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
          phase: "connected",
          checking: true,
          generation: 1,
        });
        // The next unanswered check keeps the same socket and warning.
        yield* TestClock.adjust("8 seconds");
        expect((yield* SubscriptionRef.get(supervisor.state)).checking).toBe(true);
        expect(yield* Ref.get(harness.releaseCount)).toBe(0);
        if (recovery === "replacement") yield* Deferred.succeed(replacement, undefined);
        else yield* Ref.set(received, yield* Clock.monotonicTimeNanos);
        if (recovery === "response") yield* Deferred.succeed(response, undefined);
        yield* TestClock.adjust("100 millis");
        const current = yield* SubscriptionRef.get(supervisor.state);
        expect(current.checking).toBeFalsy();
        expect(current.phase).toBe("connected");
        expect(current.generation).toBe(recovery === "replacement" ? 2 : 1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["the phone reports offline", "a spare connects too"] as const)(
    "says a silence is over with its first bytes, not when the check ends: %s",
    (meanwhile) =>
      Effect.gen(function* () {
        const received = yield* Ref.make(0n);
        const spare = yield* Deferred.make<void>();
        const offline = meanwhile === "the phone reports offline";
        let probes = 0;
        const harness = yield* makeHarness({
          receivedAt: Ref.get(received),
          // The report itself is wrong: the socket still answers its check.
          probe: () =>
            Effect.suspend(() => (offline && ++probes === 1 ? Effect.void : Effect.never)),
          prepare: (attempt) =>
            attempt === 1
              ? Effect.succeed(PREPARED_CONNECTION)
              : Deferred.await(spare).pipe(Effect.as(PREPARED_CONNECTION)),
        });
        const supervisor = yield* EnvironmentSupervisor.make(
          { ...LAN_ROUTE, enabled: true },
          {
            initiallyDesired: true,
          },
        ).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, {
            ...MOBILE_CONNECTION_TIMINGS,
            silenceCheckMs: 8_000,
          }),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        if (offline) yield* harness.setNetworkStatus("offline");
        yield* TestClock.adjust("8010 millis");
        expect((yield* SubscriptionRef.get(supervisor.state)).checking).toBe(true);
        yield* TestClock.adjust("1 second");
        yield* Ref.set(received, yield* Clock.monotonicTimeNanos);
        if (!offline) yield* Deferred.succeed(spare, undefined);
        yield* TestClock.adjust("100 millis");
        expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
          phase: "connected",
          checking: false,
          generation: 1,
        });
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("shows a silence while the connection is checked for another reason", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        receivedAt: Effect.succeed(0n),
        // A slow line gets long to answer.
        responseTimeoutMs: (minimumMs) => Math.max(minimumMs, 20_000),
        probe: () => Effect.never,
        prepare: (attempt) => (attempt === 1 ? Effect.succeed(PREPARED_CONNECTION) : Effect.never),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, {
          ...MOBILE_CONNECTION_TIMINGS,
          silenceCheckMs: 8_000,
        }),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* TestClock.adjust("7 seconds");
      yield* harness.wake("network-changed");
      yield* TestClock.adjust("900 millis");
      expect((yield* SubscriptionRef.get(supervisor.state)).checking).toBeFalsy();
      yield* TestClock.adjust("200 millis");
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connected",
        checking: true,
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["stranded", "receiving", "failed"] as const)(
    "checks again during a long adaptive probe when the first spare is %s",
    (spare) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          responseTimeoutMs: () => 60_000,
          receivedAt: Effect.succeed(0n),
          probe: () => Effect.never,
          prepare: (attempt) =>
            Effect.gen(function* () {
              if (attempt !== 2) return PREPARED_CONNECTION;
              if (spare === "failed") return yield* Effect.fail(transient());
              if (spare === "stranded") return yield* Effect.never;
              const progress = yield* RequestProgress;
              yield* Effect.sleep(5000);
              progress?.received();
              yield* Effect.sleep(5000);
              return PREPARED_CONNECTION;
            }),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        yield* TestClock.adjust(9000);
        expect(yield* Ref.get(harness.prepareCount)).toBe(2);
        yield* TestClock.adjust(10_000);
        expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
          phase: "connected",
          generation: 2,
        });
        expect(yield* Ref.get(harness.prepareCount)).toBe(spare === "receiving" ? 2 : 3);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["dead", "slow", "answers", "unwatched"] as const)(
    "checks a socket that fell silent beside a spare: %s",
    (kind) =>
      Effect.gen(function* () {
        const received = yield* Ref.make(0n);
        let probes = 0;
        const harness = yield* makeHarness({
          openDurationMs: 10,
          receivedAt: Ref.get(received),
          prepare: (attempt) =>
            attempt === 1
              ? Effect.succeed(PREPARED_CONNECTION)
              : kind === "slow"
                ? Effect.never
                : Effect.sleep("80 millis").pipe(Effect.as(PREPARED_CONNECTION)),
          probe: (attempt) =>
            Effect.suspend(() => {
              if (attempt > 1) return Effect.void;
              probes += 1;
              return kind === "answers" ? Effect.sleep("50 millis") : Effect.never;
            }),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, {
            ...MOBILE_CONNECTION_TIMINGS,
            ...(kind === "unwatched" ? {} : { silenceCheckMs: 8_000 }),
          }),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        // In small steps: one long jump looks like a suspended app, whose return is checked elsewhere.
        const pass = (seconds: number) =>
          Effect.repeat(TestClock.adjust("500 millis"), { times: seconds * 2 - 1 });
        yield* pass(1);
        yield* Ref.set(received, yield* Clock.monotonicTimeNanos);
        // Heartbeats answered every 5 seconds never start a check.
        for (let beat = 0; beat < 4; beat += 1) {
          yield* pass(5);
          yield* Ref.set(received, yield* Clock.monotonicTimeNanos);
        }
        expect(probes).toBe(0);
        yield* pass(7.5);
        yield* TestClock.adjust("490 millis");
        expect(probes).toBe(0);
        yield* TestClock.adjust("300 millis");
        expect(probes).toBe(kind === "unwatched" ? 0 : 1);
        const generation = Effect.map(SubscriptionRef.get(supervisor.state), (state) => [
          state.phase,
          state.generation,
        ]);
        expect(yield* generation).toEqual(["connected", kind === "dead" ? 2 : 1]);
        expect(yield* Ref.get(harness.sessionCount)).toBe(kind === "dead" ? 2 : 1);
        if (kind !== "slow") return;
        // No spare can connect either: the socket keeps its place and carries on once it recovers.
        yield* pass(20);
        yield* Ref.set(received, yield* Clock.monotonicTimeNanos);
        yield* pass(4);
        expect(yield* generation).toEqual(["connected", 1]);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "does not let unsolicited pushes on a one-way socket cancel a slower spare during silence checks",
    () =>
      Effect.gen(function* () {
        const frames = yield* Ref.make(0);
        const received = yield* Ref.make(0n);
        const harness = yield* makeHarness({
          inboundFrames: Ref.get(frames),
          receivedAt: Ref.get(received),
          silenceSince: Effect.succeed(0n),
          probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
          prepare: (attempt) =>
            attempt === 1
              ? Effect.succeed(PREPARED_CONNECTION)
              : Effect.sleep("1200 millis").pipe(Effect.as(PREPARED_CONNECTION)),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        // Small server pushes advance inboundFrames/receivedAt every second while silenceSince stays stuck.
        for (let second = 0; second < 11; second++) {
          yield* TestClock.adjust("1 second");
          yield* Ref.update(frames, (n) => n + 1);
          yield* Ref.set(received, yield* Clock.monotonicTimeNanos);
        }
        expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(2);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  // Only a browser has to leave a big answer time: on a phone each piece of it counts as progress.
  it.effect("a phone that loses the line twice in a row is back as fast the second time", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        receivedAt: Effect.succeed(0n),
        probe: () => Effect.never,
        prepare: () => Effect.succeed(PREPARED_CONNECTION),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, {
          ...MOBILE_CONNECTION_TIMINGS,
          silenceCheckMs: 8_000,
        }),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      const pass = (seconds: number) =>
        Effect.repeat(TestClock.adjust("500 millis"), { times: seconds * 2 - 1 });
      // First silent takeover happens after 8 s.
      yield* pass(8.5);
      expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(2);
      yield* pass(7);
      expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(2);
      yield* pass(1.5);
      expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(3);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "lets a silence-triggered spare finish past Mac quickProbeTimeout instead of cancelling it at 3 seconds",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          receivedAt: Effect.succeed(0n),
          probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
          prepare: (attempt) =>
            attempt === 1
              ? Effect.succeed(PREPARED_CONNECTION)
              : Effect.sleep("3500 millis").pipe(Effect.as(PREPARED_CONNECTION)),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        // Silence triggers at 8 s, spare starts at 8.12 s and finishes at 11.62 s (> 3 s quickProbeTimeout).
        yield* TestClock.adjust("12 seconds");
        expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(2);
        expect(yield* Ref.get(harness.prepareCount)).toBe(2);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "does not flicker checking off during a stall while still silent, and grants one grace for a busy thread",
    () =>
      Effect.gen(function* () {
        const baseClock = yield* Clock.Clock;
        let lagMs = 0;
        const laggingClock: Clock.Clock = {
          ...baseClock,
          monotonicTimeNanos: Effect.sync(
            () => baseClock.monotonicTimeNanosUnsafe() + BigInt(lagMs) * 1_000_000n,
          ),
          monotonicTimeNanosUnsafe: () =>
            baseClock.monotonicTimeNanosUnsafe() + BigInt(lagMs) * 1_000_000n,
        };
        const received = yield* Ref.make(0n);
        const harness = yield* makeHarness({
          receivedAt: Ref.get(received),
          probe: () => Effect.never,
          prepare: (attempt) =>
            attempt === 1 ? Effect.succeed(PREPARED_CONNECTION) : Effect.never,
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(Clock.Clock, laggingClock),
          Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        // Let showSilence and awaitSilence enter their initial 8 s sleep.
        yield* TestClock.adjust("100 millis");
        // Busy thread overshoots the 8 s timer by 800 ms; checking stays off and no spare dials.
        lagMs = 800;
        yield* TestClock.adjust("8020 millis");
        expect((yield* SubscriptionRef.get(supervisor.state)).checking).toBeFalsy();
        expect(yield* Ref.get(harness.prepareCount)).toBe(1);

        // If the socket actually remains silent through the next interval, checking turns on.
        yield* TestClock.adjust("8200 millis");
        expect((yield* SubscriptionRef.get(supervisor.state)).checking).toBe(true);

        // A 2.5 s stall while already checking must not flip checking back to false.
        const states: Array<boolean | undefined> = [];
        yield* SubscriptionRef.changes(supervisor.state).pipe(
          Stream.runForEach((s) => Effect.sync(() => states.push(s.checking))),
          Effect.forkScoped({ startImmediately: true }),
        );
        lagMs += 2_500;
        yield* TestClock.adjust("200 millis");
        expect(states.every((c) => c === true)).toBe(true);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "clears wake timestamp after a verified probe so a later background timer pause does not show checking",
    () =>
      Effect.gen(function* () {
        const baseClock = yield* Clock.Clock;
        let lagMs = 0;
        const laggingClock: Clock.Clock = {
          ...baseClock,
          monotonicTimeNanos: Effect.sync(
            () => baseClock.monotonicTimeNanosUnsafe() + BigInt(lagMs) * 1_000_000n,
          ),
          monotonicTimeNanosUnsafe: () =>
            baseClock.monotonicTimeNanosUnsafe() + BigInt(lagMs) * 1_000_000n,
        };
        const received = yield* Ref.make(0n);
        const harness = yield* makeHarness({
          receivedAt: Ref.get(received),
          probe: () => Effect.void,
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(Clock.Clock, laggingClock),
          Effect.provideService(ConnectionTimings, {
            ...MOBILE_CONNECTION_TIMINGS,
            silenceCheckMs: 8_000,
          }),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        // Enter initial 8 s sleep, briefly foreground (probe verifies), then background 50 s.
        yield* TestClock.adjust("500 millis");
        yield* harness.wake("application-active-probe");
        yield* TestClock.adjust("500 millis");
        yield* Ref.set(received, yield* laggingClock.monotonicTimeNanos);
        lagMs = 42_500;
        yield* TestClock.adjust("7500 millis");
        expect((yield* SubscriptionRef.get(supervisor.state)).checking).toBeFalsy();
        expect(yield* Ref.get(harness.prepareCount)).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "keeps an in-flight network-changed spare instead of cancelling and redialing on overlapping long resume",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
          prepare: (attempt) =>
            attempt === 1
              ? Effect.succeed(PREPARED_CONNECTION)
              : Effect.sleep("500 millis").pipe(Effect.as(PREPARED_CONNECTION)),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");

        yield* harness.wake("network-changed");
        // Spare #2 starts after the 120 ms grace period.
        yield* TestClock.adjust("150 millis");
        expect(yield* Ref.get(harness.prepareCount)).toBe(2);

        // Long resume arrives while spare #2 is still dialing on the same path.
        yield* harness.wake("application-active-reconnect");
        yield* TestClock.adjust("500 millis");

        expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(2);
        expect(yield* Ref.get(harness.prepareCount)).toBe(2);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  // The dial goes out, the computer goes to sleep, and wakes hours later with a wrong report.
  it.effect.each(["online", "offline", "woke before"] as const)(
    "a long resume does not wait for a spare dialed before the sleep (%s)",
    (network) =>
      Effect.gen(function* () {
        const baseClock = yield* Clock.Clock;
        let sleptMs = 0;
        // The monotonic clock stands still while a Mac sleeps.
        const clock: Clock.Clock = {
          ...baseClock,
          currentTimeMillis: Effect.sync(() => baseClock.currentTimeMillisUnsafe() + sleptMs),
          currentTimeMillisUnsafe: () => baseClock.currentTimeMillisUnsafe() + sleptMs,
        };
        const received = yield* Ref.make(0n);
        const harness = yield* makeHarness({
          receivedAt: Ref.get(received),
          probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
          prepare: (attempt) =>
            attempt === 2 ? Effect.never : Effect.succeed(preparedFor(LAN_TARGET)),
        });
        const supervisor = yield* EnvironmentSupervisor.make(
          { ...LAN_ROUTE, enabled: true },
          { initiallyDesired: true },
        ).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(Clock.Clock, clock),
          Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        if (network === "woke before") {
          yield* TestClock.adjust("3 seconds");
          yield* harness.wake("application-active-reconnect");
          yield* TestClock.adjust("500 millis");
        } else yield* TestClock.adjust("8500 millis");
        expect(yield* Ref.get(harness.prepareCount)).toBe(2);
        sleptMs = 8 * 3600_000;
        if (network !== "online") yield* harness.setNetworkStatus("offline");
        yield* harness.wake("application-active-reconnect");
        yield* TestClock.adjust("200 millis");
        expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
          phase: "connected",
          generation: 2,
        });
      }).pipe(Effect.provide(TestClock.layer())),
  );

  // Yesterday a resume behind a wrong offline report got a whole new attempt.
  it.effect("a resume offline gives its one dial the full quick-probe time", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        pingRoundTripMs: 5,
        receivedAt: Effect.succeed(0n),
        probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
        prepare: (attempt) =>
          attempt === 1
            ? Effect.succeed(preparedFor(LAN_TARGET))
            : Effect.sleep("2500 millis").pipe(Effect.as(preparedFor(LAN_TARGET))),
      });
      const supervisor = yield* EnvironmentSupervisor.make(
        { ...LAN_ROUTE, enabled: true },
        { initiallyDesired: true },
      ).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* TestClock.adjust("1 second");
      yield* harness.wake("application-active-reconnect");
      yield* harness.setNetworkStatus("offline");
      for (let step = 0; step < 40; step++) yield* TestClock.adjust("100 millis");
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connected",
        generation: 2,
      });
      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps dialing a hanging address after an offline blip nobody reported", () =>
    Effect.gen(function* () {
      let status: NetworkStatus = "online";
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 1 ? Effect.never : Effect.succeed(preparedFor(LAN_TARGET)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(
        { ...LAN_ROUTE, enabled: true },
        { initiallyDesired: true },
      ).pipe(
        Effect.provideService(
          Connectivity.Connectivity,
          Connectivity.Connectivity.of({
            status: Effect.sync(() => status),
            changes: Stream.never,
          }),
        ),
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
      );
      yield* TestClock.adjust("1 second");
      status = "offline";
      yield* TestClock.adjust("3 seconds");
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
      status = "online";
      yield* TestClock.adjust("2 seconds");
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connected");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("ignores a retry or wake queued for the old session during adoption handoff", () =>
    Effect.gen(function* () {
      const spareGate = yield* Deferred.make<void>();
      const probesByAttempt = new Map<number, number>();
      let onHandoff: Effect.Effect<void> = Effect.void;
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 2
            ? Deferred.await(spareGate).pipe(Effect.as(PREPARED_CONNECTION))
            : Effect.succeed(PREPARED_CONNECTION),
        probe: (attempt) =>
          Effect.suspend(() => {
            probesByAttempt.set(attempt, (probesByAttempt.get(attempt) ?? 0) + 1);
            return attempt === 1 ? Effect.never : Effect.void;
          }),
        release: (attempt) => (attempt === 1 ? onHandoff : Effect.void),
      });
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
      );
      onHandoff = supervisor.retryNow.pipe(
        Effect.andThen(harness.wake("application-active-reconnect")),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("application-active-reconnect");
      yield* TestClock.adjust("10 millis");
      // Release spare #2; attempt 1's release queues retryNow + wake before generation 2 connects.
      yield* Deferred.succeed(spareGate, undefined);
      yield* TestClock.adjust("500 millis");
      expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(2);
      expect(probesByAttempt.get(2) ?? 0).toBe(0);
      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "returns straight to offline without backoff or polling when an explicit offline retry fails",
    () =>
      Effect.gen(function* () {
        const phases: Array<SupervisorConnectionState["phase"]> = [];
        let preflightCount = 0;
        const harness = yield* makeHarness({
          networkStatus: "offline",
          prepare: () => Effect.fail(transient("Network is offline.")),
          checkRoute: () =>
            Effect.sync(() => {
              preflightCount += 1;
              return "silent" as const;
            }),
        });
        const supervisor = yield* EnvironmentSupervisor.make(
          { ...LAN_ROUTE, enabled: true },
          { initiallyDesired: true },
        ).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "offline");
        yield* SubscriptionRef.changes(supervisor.state).pipe(
          Stream.runForEach((s) => Effect.sync(() => phases.push(s.phase))),
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* supervisor.retryNow;
        yield* TestClock.adjust("5 seconds");
        expect(yield* Ref.get(harness.prepareCount)).toBe(1);
        expect(preflightCount).toBe(0);
        expect(phases).not.toContain("backoff");
        expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("offline");
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "transitions directly from connected to offline without flickering connecting when an offline probe fails",
    () =>
      Effect.gen(function* () {
        const phases: Array<SupervisorConnectionState["phase"]> = [];
        const harness = yield* makeHarness({
          probe: () => Effect.never,
        });
        const supervisor = yield* EnvironmentSupervisor.make(
          { ...LAN_ROUTE, enabled: true },
          { initiallyDesired: true },
        ).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, WEB_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        yield* SubscriptionRef.changes(supervisor.state).pipe(
          Stream.runForEach((s) => Effect.sync(() => phases.push(s.phase))),
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* harness.setNetworkStatus("offline");
        yield* TestClock.adjust("4 seconds");
        expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("offline");
        expect(phases).not.toContain("connecting");
        expect(phases).not.toContain("backoff");
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("invalidates prepared-ahead route fibers when the supervisor scope closes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
        probe: () => Effect.never,
      });
      const scope = yield* Scope.make();
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        Scope.provide(scope),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("network-changed");
      yield* TestClock.adjust("10 millis");
      expect(yield* Ref.get(harness.preparedAhead)).toEqual(["relay"]);
      const invalidatedBeforeClose = yield* Ref.get(harness.invalidatedPrepared);
      yield* Scope.close(scope, Exit.void);
      expect(yield* Ref.get(harness.invalidatedPrepared)).toBe(invalidatedBeforeClose + 1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "keeps a healthy slow socket and cancels the speculative dial when the probe answers first",
    () =>
      Effect.gen(function* () {
        const dialStarted = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          prepare: (attempt) =>
            attempt === 2
              ? Deferred.succeed(dialStarted, undefined).pipe(
                  Effect.andThen(Effect.sleep("500 millis")),
                  Effect.as(PREPARED_CONNECTION),
                )
              : Effect.succeed(PREPARED_CONNECTION),
          probe: (attempt) => (attempt === 1 ? Effect.sleep("250 millis") : Effect.void),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        const verified = yield* Deferred.make<RpcSession.RpcSession>();
        yield* supervisor.leaseVerified!.pipe(
          Stream.runForEach((s) => Deferred.succeed(verified, s).pipe(Effect.asVoid)),
          Effect.forkScoped,
        );

        yield* harness.wake("application-active-probe");
        yield* TestClock.adjust("120 millis");
        yield* Deferred.await(dialStarted);

        // Live probe answers at 250ms while speculative dial is still running -> keep session 1.
        yield* TestClock.adjust("130 millis");
        const verifiedSession = yield* Deferred.await(verified);
        expect(verifiedSession).toBe(
          Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session)),
        );
        yield* TestClock.adjust("1 second");
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);
        expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  // Away from home while the computer restarts: its Wi-Fi address never answers, and the other one
  // refuses until the computer is back.
  it.effect("dials every address again while the first one hangs and the computer is back", () =>
    Effect.gen(function* () {
      let back = false;
      const harness = yield* makeHarness({
        prepare: (_attempt, target) =>
          target._tag === "BearerConnectionTarget"
            ? Effect.never
            : back
              ? Effect.succeed(preparedFor(target))
              : Effect.fail(transient("Refused.")),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, REDIALING_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.activeRouteId !== null);
      yield* TestClock.adjust("2900 millis");
      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
      back = true;
      yield* Effect.repeat(TestClock.adjust("100 millis"), { times: 7 });
      expect(
        yield* eventuallyState(supervisor.state, (state) => state.phase === "connected"),
      ).toMatchObject({ generation: 1, attempt: 1 });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["request", "socket"] as const)(
    "replaces a %s that never answers without giving up on it",
    (hangs) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          receivedAt: Effect.succeed(0n),
          prepare: (attempt) =>
            attempt === 1 && hangs === "request"
              ? Effect.never
              : Effect.succeed(PREPARED_CONNECTION),
          ready: (attempt) => (attempt === 1 && hangs === "socket" ? Effect.never : Effect.void),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, REDIALING_TIMINGS),
        );
        // An open socket answers a heartbeat every 5 seconds, so it gets that much longer.
        const silence = hangs === "socket" ? 8_000 : 3_000;
        yield* TestClock.adjust(silence - 1);
        expect(yield* Ref.get(harness.prepareCount)).toBe(1);
        yield* TestClock.adjust(1);
        yield* eventuallyState(supervisor.state, (state) => state.phase === "connected");
        expect(yield* Ref.get(harness.prepareCount)).toBe(2);
        // The one that lost is closed, the one in use is not.
        expect(yield* Ref.get(harness.releaseCount)).toBe(hangs === "socket" ? 1 : 0);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps a slow first try that answers after others were started beside it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 1
            ? Effect.sleep("20 seconds").pipe(Effect.as(PREPARED_CONNECTION))
            : Effect.never,
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, REDIALING_TIMINGS),
      );
      yield* TestClock.adjust("20 seconds");
      yield* eventuallyState(supervisor.state, (state) => state.phase === "connected");
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      // Never more than one beside it, and further apart the longer nothing answers.
      expect(yield* Ref.get(harness.prepareCount)).toBeLessThanOrEqual(6);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("dials nothing twice while bytes keep arriving", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: () =>
          Effect.gen(function* () {
            const progress = yield* RequestProgress;
            for (let part = 0; part < 6; part++) {
              yield* Effect.sleep("2 seconds");
              progress?.received();
            }
            return PREPARED_CONNECTION;
          }),
        receivedAt: Clock.monotonicTimeNanos,
        ready: () => Effect.sleep("20 seconds"),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, REDIALING_TIMINGS),
      );
      yield* TestClock.adjust("32 seconds");
      yield* eventuallyState(supervisor.state, (state) => state.phase === "connected");
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("waits for the new try when the hanging one gives up first", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 1
            ? Effect.sleep("3500 millis").pipe(Effect.andThen(Effect.fail(transient("Timed out."))))
            : Effect.sleep("1 second").pipe(Effect.as(PREPARED_CONNECTION)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, REDIALING_TIMINGS),
      );
      yield* TestClock.adjust("4 seconds");
      yield* eventuallyState(supervisor.state, (state) => state.phase === "connected");
      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  // The app opened moments before the computer restarted, or while it was already down.
  it.effect.each(["never connected", "connected briefly"] as const)(
    "finds a computer again within a quarter of its downtime when it %s",
    (before) =>
      Effect.gen(function* () {
        let up = before === "connected briefly";
        const harness = yield* makeHarness({
          prepare: () =>
            Effect.suspend(() =>
              up ? Effect.succeed(PREPARED_CONNECTION) : Effect.fail(transient("Refused.")),
            ),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, REDIALING_TIMINGS),
        );
        const generation = up ? 2 : 1;
        if (up) {
          yield* awaitState(supervisor.state, (state) => state.phase === "connected");
          yield* TestClock.adjust("5 seconds");
          up = false;
          yield* harness.closeLatestSession();
        }
        yield* TestClock.adjust("16 seconds");
        up = true;
        yield* TestClock.adjust("5 seconds");
        yield* eventuallyState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === generation,
        );
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("backs off from a computer that is off, and starts over when the app comes back", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ prepare: () => Effect.fail(transient("Refused.")) });
      yield* EnvironmentSupervisor.make(TARGET_ENTRY, { initiallyDesired: true }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, REDIALING_TIMINGS),
      );
      const triesDuring = (duration: Duration.Input) =>
        Effect.gen(function* () {
          const before = yield* Ref.get(harness.prepareCount);
          yield* TestClock.adjust(duration);
          return (yield* Ref.get(harness.prepareCount)) - before;
        });
      yield* TestClock.adjust("10 minutes");
      expect(yield* triesDuring("5 minutes")).toBe(10);
      yield* harness.wake("application-active-probe");
      expect(yield* triesDuring("5 seconds")).toBeGreaterThanOrEqual(5);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  // The Mac window: open all day, also while the other computer is off for hours.
  const LOOKING_TIMINGS = {
    ...DEFAULT_CONNECTION_TIMINGS,
    redialAfterMs: 3_000,
    lookAgainAfterMs: 5_000,
  };

  const PHONE_TIMINGS = { ...MOBILE_CONNECTION_TIMINGS, redialAfterMs: 3_000 };

  it.effect("a retry can reach a previously timed out route while the other dial hangs", () =>
    Effect.gen(function* () {
      let back = false;
      const stalled = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        checkRoute: () => Effect.succeed("answered"),
        prepare: (_attempt, target) => {
          if (!back) {
            return Effect.fail(
              target === TARGET
                ? new ConnectionTransientError({ reason: "timeout", detail: "No answer." })
                : transient(),
            );
          }
          return target === TARGET
            ? Effect.succeed(preparedFor(target))
            : Deferred.succeed(stalled, undefined).pipe(Effect.andThen(Effect.never));
        },
      });
      const supervisor = yield* EnvironmentSupervisor.make(
        { ...TARGET_ENTRY, alternateRoutes: [LAN_ROUTE] },
        { initiallyDesired: true },
      ).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, PHONE_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
      back = true;
      yield* supervisor.retryNow;
      yield* Deferred.await(stalled);
      yield* TestClock.adjust(500);
      yield* eventuallyState(supervisor.state, (state) => state.phase === "connected");
      expect(yield* Ref.get(harness.prepareCount)).toBe(4);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["hangs", "refuses"])(
    "reconnects on the first new answer during backoff even if another address %s",
    (other) =>
      Effect.gen(function* () {
        let back = false;
        const harness = yield* makeHarness({
          checkRoute: ({ target }) => {
            if (!back) return Effect.succeed("silent");
            if (target === TARGET) return Effect.sleep(30).pipe(Effect.as("answered" as const));
            return other === "hangs" ? Effect.never : Effect.succeed("silent");
          },
          prepare: (_attempt, target) =>
            back && target === TARGET
              ? Effect.succeed(preparedFor(target))
              : Effect.fail(transient("Away.")),
        });
        const supervisor = yield* EnvironmentSupervisor.make(
          { ...TARGET_ENTRY, alternateRoutes: [LAN_ROUTE] },
          { initiallyDesired: true },
        ).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, { ...LOOKING_TIMINGS, lookAgainAfterMs: 250 }),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
        back = true;
        yield* TestClock.adjust(250 + 30 + 30);
        yield* eventuallyState(supervisor.state, (state) => state.phase === "connected");
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  // A computer that is off refuses, or is silent: then every try hangs until its timeout.
  it.effect.each([
    ["window", "refuses", LOOKING_TIMINGS, 24],
    ["window", "is silent", LOOKING_TIMINGS, 48],
    ["phone", "refuses", PHONE_TIMINGS, 240],
    ["phone", "is silent", PHONE_TIMINGS, 240],
  ] as const)(
    "the %s finds a computer that was off for hours within seconds when it %s",
    ([, off, timings, tries]) =>
      Effect.gen(function* () {
        let up = false;
        const looked: string[] = [];
        const harness = yield* makeHarness({
          prepare: () =>
            Effect.suspend(() =>
              up
                ? Effect.succeed(PREPARED_CONNECTION)
                : off === "refuses"
                  ? Effect.fail(transient("Refused."))
                  : Effect.never,
            ),
          checkRoute: (route) =>
            Effect.sync(() => {
              looked.push(route.target._tag);
              return up ? "answered" : "silent";
            }),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, timings),
        );
        yield* TestClock.adjust("2 hours");
        const before = yield* Ref.get(harness.prepareCount);
        yield* TestClock.adjust("1 hour");
        // Full tries stay as far apart as before, however often the address is asked.
        const after = yield* Ref.get(harness.prepareCount);
        expect(after - before).toBeLessThanOrEqual(tries);
        // It wakes right after a try started: the longest wait there is for the next one.
        while ((yield* Ref.get(harness.prepareCount)) === after)
          yield* TestClock.adjust("1 second");
        up = true;
        yield* Effect.repeat(TestClock.adjust("1 second"), { times: 6 });
        expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connected");
        const looks = looked.length;
        yield* TestClock.adjust("1 minute");
        expect(looked.length).toBe(looks);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("finds a computer behind a tunnel of this one again within a second", () =>
    Effect.gen(function* () {
      let up = false;
      const looked: string[] = [];
      const harness = yield* makeHarness({
        prepare: () =>
          Effect.suspend(() =>
            up ? Effect.succeed(PREPARED_CONNECTION) : Effect.fail(transient("Refused.")),
          ),
        checkRoute: ({ target }) =>
          Effect.sync(() => {
            looked.push(connectionRouteId(target));
            return up && target === TUNNEL_TARGET ? "answered" : "silent";
          }),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TUNNEL_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, LOOKING_TIMINGS),
      );
      const looks = (target: ConnectionTarget) =>
        looked.filter((id) => id === connectionRouteId(target)).length;
      yield* TestClock.adjust("47 seconds");
      // The tunnel holds again right after a try that was refused.
      const tries = yield* Ref.get(harness.prepareCount);
      while ((yield* Ref.get(harness.prepareCount)) === tries)
        yield* TestClock.adjust("100 millis");
      up = true;
      yield* TestClock.adjust("1 second");
      yield* eventuallyState(supervisor.state, (state) => state.phase === "connected");
      // The address on the network is asked by the tries themselves, and as rarely as before.
      expect(looks(LAN_TARGET)).toBeLessThan(looks(TUNNEL_TARGET) / 2);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("asks its own address less often the longer the tunnel is gone", () =>
    Effect.gen(function* () {
      let looks = 0;
      const harness = yield* makeHarness({
        prepare: () => Effect.fail(transient("Refused.")),
        checkRoute: ({ target }) =>
          Effect.sync(() => {
            if (target === TUNNEL_TARGET) looks += 1;
            return "silent";
          }),
      });
      yield* EnvironmentSupervisor.make(TUNNEL_ENTRY, { initiallyDesired: true }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, LOOKING_TIMINGS),
      );
      yield* TestClock.adjust("2 hours");
      looks = 0;
      yield* TestClock.adjust("10 minutes");
      expect(looks).toBeLessThanOrEqual(120);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each([
    ["phone", PHONE_TIMINGS],
    ["window", WEB_CONNECTION_TIMINGS],
  ] as const)(
    "the %s notices the direct address returning while both opened sockets wait for a greeting",
    ([, timings]) =>
      Effect.gen(function* () {
        let back = false;
        const harness = yield* makeHarness({
          receivedAt: Effect.succeed(0n),
          ready: () => (back ? Effect.void : Effect.never),
          checkRoute: () => Effect.succeed(back ? "answered" : "silent"),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, timings),
        );
        yield* awaitState(supervisor.state, (state) => state.stage === "synchronizing");
        yield* TestClock.adjust("18 seconds");
        expect(yield* Ref.get(harness.sessionCount)).toBeGreaterThanOrEqual(2);
        back = true;
        yield* TestClock.adjust("9 seconds");
        expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connected");
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("leaves a try alone that is slow but still receives, though the address answers", () =>
    Effect.gen(function* () {
      const received = yield* Ref.make(0n);
      let looks = 0;
      const harness = yield* makeHarness({
        receivedAt: Ref.get(received),
        prepare: () => Effect.succeed(PREPARED_CONNECTION),
        ready: () => Effect.never,
        checkRoute: () =>
          Effect.sync(() => {
            looks += 1;
            return "answered";
          }),
      });
      yield* EnvironmentSupervisor.make(TARGET_ENTRY, { initiallyDesired: true }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, PHONE_TIMINGS),
      );
      for (let second = 0; second < 25; second += 1) {
        yield* TestClock.adjust("1 second");
        yield* Ref.set(received, yield* Clock.monotonicTimeNanos);
      }
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
      expect(looks).toBe(0);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("retries a computer that answers but refuses no more often than before", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: () => Effect.fail(transient("Not now.")),
        checkRoute: () => Effect.succeed("answered"),
      });
      yield* EnvironmentSupervisor.make(TARGET_ENTRY, { initiallyDesired: true }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, LOOKING_TIMINGS),
      );
      yield* TestClock.adjust("2 hours");
      const before = yield* Ref.get(harness.prepareCount);
      yield* TestClock.adjust("1 hour");
      expect((yield* Ref.get(harness.prepareCount)) - before).toBeLessThanOrEqual(24);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "retries at once when the window comes to the front, and leaves a live session be",
    () =>
      Effect.gen(function* () {
        let up = false;
        const probes = yield* Ref.make(0);
        const harness = yield* makeHarness({
          prepare: () =>
            Effect.suspend(() =>
              up ? Effect.succeed(PREPARED_CONNECTION) : Effect.fail(transient("Refused.")),
            ),
          probe: () => Ref.update(probes, (count) => count + 1),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));
        yield* TestClock.adjust("1 hour");
        up = true;
        yield* harness.wake("window-focus");
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        yield* harness.wake("window-focus");
        yield* TestClock.adjust("20 seconds");
        expect(yield* Ref.get(probes)).toBe(0);
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each(["network-changed", "application-active-probe"] as const)(
    "checks a new socket that stopped answering on %s as soon as its startup grace ends",
    (reason) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ probe: () => Effect.never });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, {
            ...MOBILE_CONNECTION_TIMINGS,
            freshConnectionMs: 1_000,
          }),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        yield* TestClock.adjust("400 millis");
        yield* harness.wake(reason);
        yield* TestClock.adjust("599 millis");
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);
        yield* TestClock.adjust("2 millis");
        expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(2);
        expect(yield* Ref.get(harness.sessionCount)).toBe(2);
        expect(yield* Ref.get(harness.releaseCount)).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("starts no spare beside a connection that just opened, only once it is older", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ probe: () => Effect.sleep("250 millis") });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, {
          ...MOBILE_CONNECTION_TIMINGS,
          freshConnectionMs: 1_000,
        }),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      for (const reason of ["application-active-probe", "network-changed"] as const) {
        yield* harness.wake(reason);
        yield* TestClock.adjust("300 millis");
        expect(yield* Ref.get(harness.sessionCount), reason).toBe(1);
      }

      yield* TestClock.adjust("1 second");
      yield* harness.wake("application-active-probe");
      yield* TestClock.adjust("120 millis");
      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "cancels an in-flight speculative dial when an inbound frame arrives on the live socket",
    () =>
      Effect.gen(function* () {
        const frames = yield* Ref.make(0);
        const speculativeOpened = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          inboundFrames: Ref.get(frames),
          ready: (attempt) =>
            attempt === 2
              ? Deferred.succeed(speculativeOpened, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.void,
          probe: (attempt) => (attempt === 1 ? Effect.sleep("600 millis") : Effect.void),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");

        yield* harness.wake("application-active-probe");
        yield* TestClock.adjust("120 millis");
        yield* Deferred.await(speculativeOpened);
        expect(yield* Ref.get(harness.sessionCount)).toBe(2);

        // Inbound frame arrives on live socket -> cancels speculative dial and releases its scope.
        yield* Ref.set(frames, 1);
        yield* TestClock.adjust("50 millis");
        expect(yield* Ref.get(harness.releaseCount)).toBe(1);

        yield* TestClock.adjust("500 millis");
        expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "adopts a winning speculative replacement without blocking on slow old-lease teardown",
    () =>
      Effect.gen(function* () {
        const oldReleaseStarted = yield* Deferred.make<void>();
        const releaseOld = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          release: (attempt) =>
            attempt === 1
              ? Deferred.succeed(oldReleaseStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseOld)),
                )
              : Effect.void,
          probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");

        yield* harness.wake("application-active-probe");
        yield* TestClock.adjust("120 millis");
        // Generation 2 goes connected even while session 1's release is still blocked.
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        yield* Deferred.await(oldReleaseStarted);
        yield* Deferred.succeed(releaseOld, undefined);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "treats an involuntary socket close within 2 seconds of wake as a 0ms reconnect without widening probe budget",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          openDurationMs: () => 20,
          probe: () => Effect.void,
        });
        const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");

        yield* harness.wake("application-active-probe");
        yield* TestClock.adjust("500 millis");
        // OS sends FIN/RST 500ms after wake -> reconnects immediately at 0ms without backoff.
        yield* harness.closeLatestSession();
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "replaces a dead socket on network-changed after 120ms grace without waiting for 3s-8s probe timeout",
    () =>
      Effect.gen(function* () {
        const lanReachable = yield* Ref.make(true);
        const harness = yield* makeHarness({
          openDurationMs: 450,
          pingRoundTripMs: 150,
          checkRoute: (route) =>
            route.target._tag === "BearerConnectionTarget"
              ? Ref.get(lanReachable).pipe(Effect.map((ok) => (ok ? "answered" : "silent")))
              : Effect.succeed("unchecked"),
          prepare: (attempt, target) =>
            attempt >= 2
              ? Effect.sleep("80 millis").pipe(Effect.as(preparedFor(target)))
              : Effect.succeed(preparedFor(target)),
          probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
        });
        const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
          "BearerConnectionTarget",
        );

        // Phone leaves Wi-Fi for cellular: LAN dies, relay fallback is authorized ahead and
        // speculative race adopts the relay after 120ms grace + 80ms prepare (200ms total)
        // instead of waiting 3,000-8,000ms for networkChangeProbeBudgetMs.
        yield* Ref.set(lanReachable, false);
        yield* harness.wake("network-changed");
        yield* TestClock.adjust("119 millis");
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);

        // Speculative dial starts at 120ms and completes 80ms later (200ms total).
        yield* TestClock.adjust("1 milli");
        yield* TestClock.adjust("80 millis");
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
          "RelayConnectionTarget",
        );
        expect(yield* Ref.get(harness.preparedAhead)).toEqual([connectionRouteId(RELAY_TARGET)]);
        expect(yield* Ref.get(harness.releaseCount)).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "deprioritizes the probed LAN route on network-changed and exposes speculative openingSession while synchronizing",
    () =>
      Effect.gen(function* () {
        const lanCheckStalls = yield* Ref.make(false);
        const allowSpeculativeReady = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
          checkRoute: (route) =>
            route.target._tag === "BearerConnectionTarget"
              ? Ref.get(lanCheckStalls).pipe(
                  Effect.flatMap((stalled) =>
                    stalled ? Effect.never : Effect.succeed("answered"),
                  ),
                )
              : Effect.succeed("unchecked"),
          ready: (attempt) => (attempt >= 2 ? Deferred.await(allowSpeculativeReady) : Effect.void),
          probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
        });
        const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        const firstSession = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));

        // LAN silently blackholes (never returns from checkRoute). On network-changed,
        // the speculative dial deprioritizes LAN so Relay starts immediately at 120ms
        // without waiting an additional 200ms ROUTE_PREFERENCE_GRACE_MS for dead LAN.
        yield* Ref.set(lanCheckStalls, true);
        yield* harness.wake("network-changed");
        yield* TestClock.adjust("120 millis");
        for (let turn = 0; turn < 12; turn++) yield* Effect.yieldNow;

        const opening = yield* SubscriptionRef.get(supervisor.openingSession!);
        expect(Option.isSome(opening)).toBe(true);
        expect(Option.getOrThrow(opening)).not.toBe(firstSession);

        yield* Deferred.succeed(allowSpeculativeReady, undefined);
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
          "RelayConnectionTarget",
        );
        expect(Option.isNone(yield* SubscriptionRef.get(supervisor.openingSession!))).toBe(true);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "replaces a dead socket when only a stale frame arrived immediately after wake followed by silence",
    () =>
      Effect.gen(function* () {
        const received = yield* Ref.make(0n);
        const probeStarted = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          openDurationMs: 10,
          receivedAt: Ref.get(received),
          probe: (attempt) =>
            attempt === 1
              ? Deferred.succeed(probeStarted, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.void,
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");

        // Short resume waits 120ms before speculative dial; a single trailing frame arriving
        // at 10ms cancels speculative dial via FrameArrived, then the socket goes silent.
        // At the 1,000ms probe deadline (990ms of silence), TimedOut must replace the dead
        // socket instead of treating the stale early frame as an active transfer.
        yield* harness.wake("application-active-probe");
        yield* Deferred.await(probeStarted);
        yield* TestClock.adjust("10 millis");
        yield* Ref.set(received, yield* Clock.monotonicTimeNanos);
        yield* TestClock.adjust("50 millis");
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);
        yield* TestClock.adjust("945 millis");
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "keeps a live transfer socket when a 600ms gap precedes the 1,000ms probe deadline",
    () =>
      Effect.gen(function* () {
        const received = yield* Ref.make(0n);
        const probeStarted = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          openDurationMs: 10,
          receivedAt: Ref.get(received),
          // Speculative dial takes longer than the transfer chunk so arriving post-wake bytes cancel it.
          prepare: (attempt) =>
            attempt >= 2
              ? Effect.sleep("600 millis").pipe(Effect.as(PREPARED_CONNECTION))
              : Effect.succeed(PREPARED_CONNECTION),
          probe: (attempt) =>
            attempt === 1
              ? Deferred.succeed(probeStarted, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.void,
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");

        yield* harness.wake("application-active-reconnect");
        yield* Deferred.await(probeStarted);
        // Transfer delivers a genuine post-wake chunk at 400ms, then pauses 600ms until deadline.
        yield* TestClock.adjust("400 millis");
        yield* Ref.set(received, yield* Clock.monotonicTimeNanos);
        yield* TestClock.adjust("605 millis");
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);
        expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);
        expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connected");
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "replaces a dead socket whose buffered frame reached the app late after waking, then nothing",
    () =>
      Effect.gen(function* () {
        const received = yield* Ref.make(0n);
        const harness = yield* makeHarness({
          openDurationMs: 10,
          receivedAt: Ref.get(received),
          prepare: (attempt) =>
            attempt === 2
              ? Effect.sleep("600 millis").pipe(Effect.as(PREPARED_CONNECTION))
              : Effect.succeed(PREPARED_CONNECTION),
          probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");

        yield* harness.wake("application-active-reconnect");
        // A busy app reads the old frame only now, and it stops the replacement dial.
        yield* TestClock.adjust("250 millis");
        yield* Ref.set(received, yield* Clock.monotonicTimeNanos);
        yield* TestClock.adjust("2 seconds");
        expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);
        yield* TestClock.adjust("8 seconds");
        expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
          phase: "connected",
          generation: 2,
        });
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("races a replacement again when the app returns during a transfer it was keeping", () =>
    Effect.gen(function* () {
      const received = yield* Ref.make(0n);
      const harness = yield* makeHarness({
        openDurationMs: 10,
        receivedAt: Ref.get(received),
        prepare: (attempt) =>
          attempt === 2
            ? Effect.sleep("600 millis").pipe(Effect.as(PREPARED_CONNECTION))
            : Effect.succeed(PREPARED_CONNECTION),
        probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      yield* harness.wake("application-active-reconnect");
      yield* TestClock.adjust("400 millis");
      yield* Ref.set(received, yield* Clock.monotonicTimeNanos);
      yield* TestClock.adjust("1 second");
      expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);

      // Away and back: the socket died meanwhile, and nothing waits for the old transfer.
      yield* harness.wake("application-active-reconnect");
      yield* TestClock.adjust("500 millis");
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connected",
        generation: 2,
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "clears openingSession and closes the prewarmed scope when a speculative dial is cancelled by a live probe (SU3)",
    () =>
      Effect.gen(function* () {
        const probeRelease = yield* Deferred.make<void>();
        const prewarmSubscribed = yield* Deferred.make<void>();
        const prewarmClosed = yield* Deferred.make<void>();
        let subCount = 0;
        const client = {
          "server.subscribeLifecycle": () =>
            Stream.unwrap(
              Effect.sync(() => {
                subCount += 1;
                return subCount;
              }).pipe(
                Effect.flatMap((n) =>
                  n === 2
                    ? Deferred.succeed(prewarmSubscribed, undefined).pipe(
                        Effect.as(
                          Stream.never.pipe(
                            Stream.ensuring(
                              Deferred.succeed(prewarmClosed, undefined).pipe(Effect.asVoid),
                            ),
                          ),
                        ),
                      )
                    : Effect.succeed(Stream.never),
                ),
              ),
            ),
        } as unknown as WsRpcProtocolClient;
        const harness = yield* makeHarness({
          client,
          probe: (attempt) => (attempt === 1 ? Deferred.await(probeRelease) : Effect.void),
          ready: (attempt) => (attempt === 2 ? Effect.never : Effect.void),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");

        const subFiber = yield* subscribe("server.subscribeLifecycle" as never, {} as never, {
          includeOpeningSession: true,
          holdUntilPublished: true,
        }).pipe(
          Stream.runDrain,
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkScoped({ startImmediately: true }),
        );

        yield* harness.wake("application-active-probe");
        yield* TestClock.adjust("120 millis");
        yield* Deferred.await(prewarmSubscribed);
        expect(Option.isSome(yield* SubscriptionRef.get(supervisor.openingSession!))).toBe(true);

        // Live probe answers -> cancels speculative dial, clears openingSession, closes prewarmed scope.
        yield* Deferred.succeed(probeRelease, undefined);
        yield* Deferred.await(prewarmClosed);
        expect(Option.isNone(yield* SubscriptionRef.get(supervisor.openingSession!))).toBe(true);
        yield* Fiber.interrupt(subFiber);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "clears openingSession and closes the prewarmed scope when a speculative dial fails during synchronizing (SU4)",
    () =>
      Effect.gen(function* () {
        const failSpeculativeReady = yield* Deferred.make<void>();
        const prewarmSubscribed = yield* Deferred.make<void>();
        const prewarmClosed = yield* Deferred.make<void>();
        let subCount = 0;
        const client = {
          "server.subscribeLifecycle": () =>
            Stream.unwrap(
              Effect.sync(() => {
                subCount += 1;
                return subCount;
              }).pipe(
                Effect.flatMap((n) =>
                  n === 2
                    ? Deferred.succeed(prewarmSubscribed, undefined).pipe(
                        Effect.as(
                          Stream.never.pipe(
                            Stream.ensuring(
                              Deferred.succeed(prewarmClosed, undefined).pipe(Effect.asVoid),
                            ),
                          ),
                        ),
                      )
                    : Effect.succeed(Stream.never),
                ),
              ),
            ),
        } as unknown as WsRpcProtocolClient;
        const harness = yield* makeHarness({
          client,
          probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
          ready: (attempt) =>
            attempt === 2
              ? Deferred.await(failSpeculativeReady).pipe(
                  Effect.andThen(Effect.fail(transient("Speculative failed"))),
                )
              : Effect.void,
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");

        const subFiber = yield* subscribe("server.subscribeLifecycle" as never, {} as never, {
          includeOpeningSession: true,
          holdUntilPublished: true,
        }).pipe(
          Stream.runDrain,
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.forkScoped({ startImmediately: true }),
        );

        yield* harness.wake("application-active-probe");
        yield* TestClock.adjust("120 millis");
        yield* Deferred.await(prewarmSubscribed);
        expect(Option.isSome(yield* SubscriptionRef.get(supervisor.openingSession!))).toBe(true);

        // Speculative dial fails in synchronizing -> clears openingSession and closes prewarmed scope.
        yield* Deferred.succeed(failSpeculativeReady, undefined);
        yield* Deferred.await(prewarmClosed);
        expect(Option.isNone(yield* SubscriptionRef.get(supervisor.openingSession!))).toBe(true);
        yield* Fiber.interrupt(subFiber);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "does not speculatively dial on network-changed while connectivity reports offline",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
        });
        const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");

        yield* harness.setNetworkStatus("offline");
        yield* harness.wake("network-changed");
        yield* TestClock.adjust("500 millis");
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);
        expect(yield* Ref.get(harness.prepareCount)).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "keeps a healthy socket on network-changed and cancels the speculative dial when the probe answers",
    () =>
      Effect.gen(function* () {
        const dialStarted = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          prepare: (attempt) =>
            attempt === 2
              ? Deferred.succeed(dialStarted, undefined).pipe(
                  Effect.andThen(Effect.sleep("500 millis")),
                  Effect.as(PREPARED_CONNECTION),
                )
              : Effect.succeed(PREPARED_CONNECTION),
          probe: (attempt) => (attempt === 1 ? Effect.sleep("250 millis") : Effect.void),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");

        yield* harness.wake("network-changed");
        yield* TestClock.adjust("120 millis");
        yield* Deferred.await(dialStarted);

        yield* TestClock.adjust("130 millis");
        yield* TestClock.adjust("1 second");
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);
        expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "demotes cooled-down routes during speculative warm-resume dials instead of re-probing dead LAN",
    () =>
      Effect.gen(function* () {
        const attemptedTargets: Array<ConnectionTarget["_tag"]> = [];
        const harness = yield* makeHarness({
          checkRoute: (route) =>
            Effect.succeed(
              route.target._tag === "BearerConnectionTarget" ? "answered" : "unchecked",
            ),
          prepare: (_attempt, target) => {
            attemptedTargets.push(target._tag);
            if (target._tag === "BearerConnectionTarget") {
              return Effect.fail(
                new ConnectionTransientError({
                  reason: "timeout",
                  detail: "LAN timed out.",
                }),
              );
            }
            return Effect.succeed(preparedFor(target));
          },
          probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
        });
        const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        // Initial connect tried LAN (timed out -> cooled down), then succeeded on relay.
        expect(attemptedTargets).toEqual(["BearerConnectionTarget", "RelayConnectionTarget"]);
        attemptedTargets.length = 0;

        // Warm resume within the 5-minute cooldown: speculative dial must try relay first
        // without wasting time on the cooled-down LAN route.
        yield* harness.wake("application-active-probe");
        yield* TestClock.adjust("120 millis");
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        expect(attemptedTargets).toEqual(["RelayConnectionTarget"]);
      }).pipe(Effect.provide(TestClock.layer())),
  );
});

it.effect("review: replaces a focus-time black hole after recent inbound bytes", () =>
  Effect.gen(function* () {
    const lastReceived = yield* Ref.make(0n);
    const harness = yield* makeHarness({
      receivedAt: Ref.get(lastReceived),
      openDurationMs: () => 20,
      probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
    });
    const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
      initiallyDesired: true,
    }).pipe(
      Effect.provide(harness.dependencies),
      Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
    );
    yield* awaitState(supervisor.state, (state) => state.phase === "connected");
    yield* Ref.set(lastReceived, yield* Clock.monotonicTimeNanos);
    yield* TestClock.adjust("500 millis");
    yield* harness.wake("application-focus");
    yield* TestClock.adjust("2 seconds");
    expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(2);
  }).pipe(Effect.provide(TestClock.layer())),
);

it.effect("review: keeps a live route after its real RTT rises on the same network path", () =>
  Effect.gen(function* () {
    let probes = 0;
    const harness = yield* makeHarness({
      probe: (attempt) =>
        attempt !== 1
          ? Effect.void
          : Effect.suspend(() => Effect.sleep(++probes === 1 ? "50 millis" : "2 seconds")),
    });
    const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
      initiallyDesired: true,
    }).pipe(
      Effect.provide(harness.dependencies),
      Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
    );
    yield* awaitState(supervisor.state, (state) => state.phase === "connected");

    yield* harness.wake("application-active");
    yield* TestClock.adjust("50 millis");
    yield* harness.wake("application-active");
    yield* TestClock.adjust("2 seconds");
    expect(probes).toBe(2);
    yield* harness.wake("application-focus");
    yield* TestClock.adjust("2 seconds");
    expect(probes).toBe(3);
    expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);
  }).pipe(Effect.provide(TestClock.layer())),
);

it.effect(
  "clears route cooldowns on network-changed so a newly reachable direct route promotes immediately",
  () =>
    Effect.gen(function* () {
      let failLanPrepareOnce = true;
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          Effect.succeed(route.target._tag === "BearerConnectionTarget" ? "answered" : "unchecked"),
        prepare: (_attempt, target) => {
          if (target._tag === "BearerConnectionTarget" && failLanPrepareOnce) {
            failLanPrepareOnce = false;
            return Effect.fail(
              new ConnectionTransientError({
                reason: "timeout",
                detail: "LAN timed out during initial connect.",
              }),
            );
          }
          return Effect.succeed(preparedFor(target));
        },
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));

      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 1,
      );
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
        "RelayConnectionTarget",
      );

      // Only 10 seconds later (well inside the 5-minute cooldown), the phone switches networks.
      yield* TestClock.adjust("10 seconds");
      yield* harness.wake("network-changed");
      yield* TestClock.adjust("500 millis");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared)).target._tag).toBe(
        "BearerConnectionTarget",
      );
    }).pipe(Effect.provide(TestClock.layer())),
);

it.effect("records routeKind on connect, session.ready, probe, and route-failed load marks", () =>
  Effect.gen(function* () {
    const rawDiagnostic = "synthetic internal endpoint and raw detail";
    const marks: Array<{ readonly name: string; readonly detail?: LoadMarkDetail }> = [];
    setLoadMarkSink((name, _atMs, detail) => {
      marks.push(detail === undefined ? { name } : { name, detail });
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => setLoadMarkSink(null)));

    const harness = yield* makeHarness({
      checkRoute: (route) =>
        Effect.succeed(route.target._tag === "BearerConnectionTarget" ? "answered" : "unchecked"),
      prepare: (_attempt, target) =>
        target._tag === "BearerConnectionTarget"
          ? Effect.fail(
              new ConnectionTransientError({
                reason: "timeout",
                detail: rawDiagnostic,
              }),
            )
          : Effect.succeed({ ...preparedFor(target), e2e: true }),
    });
    const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
      initiallyDesired: true,
    }).pipe(Effect.provide(harness.dependencies));

    yield* awaitState(supervisor.state, (state) => state.phase === "connected");
    yield* harness.wake("application-focus");
    yield* TestClock.adjust("50 millis");

    yield* harness.wake("network-changed");
    yield* TestClock.adjust("50 millis");
    expect(marks).toContainEqual({
      name: "connect.path.changed",
      detail: {
        environment: LAN_THEN_RELAY_ENTRY.target.environmentId.slice(0, 8),
        network: "changed",
      },
    });
    expect(JSON.stringify(marks)).not.toContain(rawDiagnostic);

    expect(marks).toContainEqual(
      expect.objectContaining({
        name: "connect.route.failed",
        detail: expect.objectContaining({
          routeKind: "lan",
          reason: "timeout",
          source: "connect",
        }),
      }),
    );
    expect(marks).toContainEqual(
      expect.objectContaining({
        name: "connect.opening",
        detail: expect.objectContaining({ routeKind: "relay" }),
      }),
    );
    expect(marks).toContainEqual(
      expect.objectContaining({
        name: "session.ready",
        detail: expect.objectContaining({ routeKind: "relay", encrypted: true }),
      }),
    );
    expect(marks).toContainEqual(
      expect.objectContaining({
        name: "connect.probe.started",
        detail: expect.objectContaining({ routeKind: "relay" }),
      }),
    );
    expect(marks).toContainEqual(
      expect.objectContaining({
        name: "connect.probe.finished",
        detail: expect.objectContaining({ routeKind: "relay", outcome: "answered" }),
      }),
    );
  }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
);

it.effect("repeated reachability wakeups do not repeatedly replace a healthy relay", () =>
  Effect.gen(function* () {
    let directAttempts = 0;
    const harness = yield* makeHarness({
      checkRoute: (route) =>
        Effect.succeed(route.target._tag === "BearerConnectionTarget" ? "answered" : "unchecked"),
      prepare: (_attempt, target) =>
        target._tag === "BearerConnectionTarget"
          ? Effect.sync(() => {
              directAttempts += 1;
            }).pipe(
              Effect.andThen(
                Effect.fail(
                  new ConnectionTransientError({
                    reason: "timeout",
                    detail: "Direct socket is still unresponsive",
                  }),
                ),
              ),
            )
          : Effect.succeed(preparedFor(target)),
    });
    const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
      initiallyDesired: true,
    }).pipe(Effect.provide(harness.dependencies));
    yield* awaitState(supervisor.state, (state) => state.phase === "connected");
    expect(directAttempts).toBe(1);

    for (let index = 0; index < 3; index += 1) {
      yield* harness.wake("network-changed");
      yield* TestClock.adjust("2 seconds");
    }
    const state = yield* SubscriptionRef.get(supervisor.state);
    expect(state.activeRouteId).toBe("relay");
    expect(yield* Ref.get(harness.releaseCount)).toBeLessThanOrEqual(1);
    expect(directAttempts).toBeLessThanOrEqual(2);
  }).pipe(Effect.provide(TestClock.layer())),
);

describe("route switch review regressions", () => {
  it.effect(
    "keeps the old socket when a frame arrives just before a network-change dial wins",
    () =>
      Effect.gen(function* () {
        const frames = yield* Ref.make(0);
        const releasedOriginal = yield* Ref.make(false);
        const harness = yield* makeHarness({
          inboundFrames: Ref.get(frames),
          release: (attempt) => (attempt === 1 ? Ref.set(releasedOriginal, true) : Effect.void),
          ready: (attempt) => (attempt === 2 ? Effect.sleep("70 millis") : Effect.void),
          probe: (attempt) => (attempt === 1 ? Effect.sleep("250 millis") : Effect.void),
        });
        const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        yield* harness.wake("network-changed");
        yield* TestClock.adjust("120 millis");

        // The watcher polls at 150 and 200 ms. The old socket delivers at 180 ms,
        // then the replacement finishes at 190 ms.
        yield* TestClock.adjust("60 millis");
        yield* Ref.set(frames, 1);
        yield* TestClock.adjust("10 millis");
        yield* TestClock.adjust("60 millis");

        expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);
        expect(yield* Ref.get(releasedOriginal)).toBe(false);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "does not start the network-change dial after connectivity goes offline during grace",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
          prepare: (attempt) =>
            attempt === 1 ? Effect.succeed(preparedFor(RELAY_TARGET)) : Effect.never,
        });
        const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        yield* harness.wake("network-changed");
        yield* TestClock.adjust("60 millis");
        yield* harness.setNetworkStatus("offline");
        yield* TestClock.adjust("60 millis");
        yield* TestClock.adjust("30 seconds");

        expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("offline");
        expect(yield* Ref.get(harness.prepareCount)).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("does not send new LAN checks on each warm resume while the route cools down", () =>
    Effect.gen(function* () {
      const lanChecks = yield* Ref.make(0);
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          connectionRouteId(route.target) === connectionRouteId(LAN_TARGET)
            ? Ref.update(lanChecks, (count) => count + 1).pipe(Effect.as("answered" as const))
            : Effect.succeed("unchecked"),
        prepare: (_attempt, target) =>
          connectionRouteId(target) === connectionRouteId(LAN_TARGET)
            ? Effect.fail(
                new ConnectionTransientError({ reason: "timeout", detail: "LAN timed out." }),
              )
            : Effect.succeed(preparedFor(target)),
        probe: () => Effect.sleep("300 millis"),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(yield* Ref.get(lanChecks)).toBe(1);
      yield* harness.wake("application-active-probe");
      yield* TestClock.adjust("500 millis");
      yield* harness.wake("application-active-probe");
      yield* TestClock.adjust("500 millis");

      expect(yield* Ref.get(lanChecks)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

describe("round two connection regressions", () => {
  it.effect("keeps the relay when a frame arrives during replacement liveness checking", () =>
    Effect.gen(function* () {
      const frames = yield* Ref.make(0);
      const harness = yield* makeHarness({
        inboundFrames: Ref.get(frames),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
        probe: () => Effect.never,
        // Deliver an inbound frame on the relay while the candidate's close
        // listener is being removed. The candidate itself is still live.
        onCloseWatchInterrupted: (attempt) =>
          attempt === 2 ? Ref.update(frames, (value) => value + 1) : Effect.void,
      });
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.wake("network-changed");
      yield* TestClock.adjust("120 millis");

      expect(yield* Ref.get(frames)).toBeGreaterThan(0);
      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

describe("round three connection regressions", () => {
  it.effect("stops periodic LAN preflights while connectivity remains offline", () =>
    Effect.gen(function* () {
      const lanChecks = yield* Ref.make(0);
      const harness = yield* makeHarness({
        lastGoodRouteId: connectionRouteId(RELAY_TARGET),
        checkRoute: (route) =>
          route.target === LAN_TARGET
            ? Ref.update(lanChecks, (count) => count + 1).pipe(Effect.as("silent" as const))
            : Effect.succeed("unchecked"),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.setNetworkStatus("offline");
      yield* TestClock.adjust(0);
      const before = yield* Ref.get(lanChecks);
      yield* TestClock.adjust("120 seconds");

      // A live relay can answer the one health probe despite the platform report.
      expect((yield* SubscriptionRef.get(supervisor.state)).activeRouteId).toBe("relay");
      expect(yield* Ref.get(lanChecks)).toBe(before);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("falls back to normal reconnect when a relay closes mid-promotion", () =>
    Effect.gen(function* () {
      const lanUp = yield* Ref.make(false);
      const preflightStarted = yield* Deferred.make<void>();
      const finishPreflight = yield* Deferred.make<void>();
      const allowReconnect = yield* Deferred.make<void>();
      const lanCheckCount = yield* Ref.make(0);
      const harness = yield* makeHarness({
        lastGoodRouteId: connectionRouteId(RELAY_TARGET),
        checkRoute: (route) =>
          route.target === LAN_TARGET
            ? Ref.get(lanUp).pipe(
                Effect.flatMap((up) =>
                  up
                    ? Ref.updateAndGet(lanCheckCount, (count) => count + 1).pipe(
                        Effect.flatMap((count) =>
                          count === 1
                            ? Deferred.succeed(preflightStarted, undefined).pipe(
                                Effect.andThen(Deferred.await(finishPreflight)),
                                Effect.as("answered" as const),
                              )
                            : Effect.succeed("answered" as const),
                        ),
                      )
                    : Effect.succeed("silent" as const),
                ),
              )
            : Effect.succeed("unchecked"),
        prepare: (attempt, target) =>
          attempt === 1
            ? Effect.succeed(preparedFor(target))
            : Deferred.await(allowReconnect).pipe(Effect.as(preparedFor(target))),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
      );
      const connected = yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect(connected.activeRouteId).toBe("relay");

      yield* Ref.set(lanUp, true);
      yield* harness.wake("application-focus");
      yield* Deferred.await(preflightStarted);

      // The relay drops while a better-route preflight is in flight: withdraw it immediately
      // and proceed through normal reconnect instead of holding the closed relay live.
      yield* harness.closeFirstSession;
      yield* TestClock.adjust("1 milli");

      expect((yield* SubscriptionRef.get(supervisor.state)).phase).not.toBe("connected");
      expect(Option.isNone(yield* SubscriptionRef.get(supervisor.session))).toBe(true);
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);

      // The stale preflight finishing after the relay closed is ignored; normal reconnect wins.
      yield* Deferred.succeed(finishPreflight, undefined);
      yield* Deferred.succeed(allowReconnect, undefined);
      yield* TestClock.adjust("2 seconds");

      const reconnected = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(reconnected.activeRouteId).toBe("bearer:lan");
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

describe("speculative dialing races", () => {
  it.effect("does not dial if connectivity drops during the final old-socket frame read", () =>
    Effect.gen(function* () {
      const dropOnRead = yield* Ref.make(false);
      let goOffline = Effect.void;
      const harness = yield* makeHarness({
        probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
        inboundFrames: Ref.getAndSet(dropOnRead, false).pipe(
          Effect.flatMap((drop) => (drop ? goOffline : Effect.void)),
          Effect.as(0),
        ),
      });
      goOffline = harness.setNetworkStatus("offline");
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      yield* harness.wake("network-changed");
      yield* TestClock.adjust("119 millis");
      yield* Ref.set(dropOnRead, true);
      yield* TestClock.adjust("1 millis");

      expect(yield* Ref.get(dropOnRead)).toBe(false);
      expect(yield* Ref.get(harness.prepareCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect.each([
    { label: "on a network change", followsLongResume: false },
    { label: "on a network change after a long resume", followsLongResume: true },
  ])(
    "keeps the original session if connectivity drops during liveness $label",
    ({ followsLongResume }) =>
      Effect.gen(function* () {
        let goOffline = Effect.void;
        const wentOffline = yield* Deferred.make<void>();
        const longResumeOpened = yield* Deferred.make<void>();
        const networkChangeAttempt = followsLongResume ? 3 : 2;
        const harness = yield* makeHarness({
          probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
          ready: (attempt) =>
            followsLongResume && attempt === 2
              ? Deferred.succeed(longResumeOpened, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.void,
          onCloseWatchInterrupted: (attempt) =>
            attempt === networkChangeAttempt
              ? goOffline.pipe(Effect.andThen(Deferred.succeed(wentOffline, undefined)))
              : Effect.void,
        });
        goOffline = harness.setNetworkStatus("offline");
        const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        const original = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session));

        if (followsLongResume) {
          yield* harness.wake("application-active-reconnect");
          yield* Deferred.await(longResumeOpened);
        }
        yield* harness.wake("network-changed");
        yield* TestClock.adjust("120 millis");
        yield* Deferred.await(wentOffline);
        yield* TestClock.adjust(0);

        expect(yield* Ref.get(harness.sessionCount)).toBe(networkChangeAttempt);
        expect(Option.getOrThrow(yield* SubscriptionRef.get(supervisor.session))).toBe(original);
        expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "ignores network-changed wakeups for a loopback primary target so Wi-Fi/VPN changes do not churn local subscriptions",
    () =>
      Effect.gen(function* () {
        const probeCount = yield* Ref.make(0);
        const verifiedCount = yield* Ref.make(0);
        const loopbackTarget = new PrimaryConnectionTarget({
          environmentId: EnvironmentId.make("environment-loopback"),
          label: "This Mac",
          httpBaseUrl: "http://127.0.0.1:3773",
          wsBaseUrl: "ws://127.0.0.1:3773",
        });
        const loopbackEntry: ConnectionCatalogEntry = {
          target: loopbackTarget,
          profile: Option.none(),
          enabled: true,
        };
        const harness = yield* makeHarness({
          probe: () => Ref.update(probeCount, (count) => count + 1),
          prepare: () =>
            Effect.succeed({
              environmentId: loopbackTarget.environmentId,
              label: loopbackTarget.label,
              httpBaseUrl: loopbackTarget.httpBaseUrl,
              socketUrl: "ws://127.0.0.1:3773/ws",
              httpAuthorization: null,
              target: loopbackTarget,
            }),
        });
        const supervisor = yield* EnvironmentSupervisor.make(loopbackEntry, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        yield* supervisor.leaseVerified!.pipe(
          Stream.runForEach(() => Ref.update(verifiedCount, (count) => count + 1)),
          Effect.forkScoped,
        );
        yield* Effect.yieldNow;

        yield* harness.wake("network-changed");
        yield* TestClock.adjust("5 seconds");
        expect(yield* Ref.get(probeCount)).toBe(0);
        expect(yield* Ref.get(verifiedCount)).toBe(0);
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);

        // Sleep/wake still probes the loopback primary target normally.
        yield* harness.wake("application-active-probe");
        yield* TestClock.adjust("50 millis");
        expect(yield* Ref.get(probeCount)).toBe(1);
        expect(yield* Ref.get(verifiedCount)).toBe(1);
      }).pipe(Effect.provide(TestClock.layer())),
  );
});

describe("connection wake coalescing", () => {
  it.effect("coalesces overlapping long resumes without cancelling an in-flight replacement", () =>
    Effect.gen(function* () {
      const dialStarted = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 1
            ? Effect.succeed(PREPARED_CONNECTION)
            : Deferred.succeed(dialStarted, undefined).pipe(
                Effect.andThen(Effect.sleep("80 millis")),
                Effect.as(PREPARED_CONNECTION),
              ),
        probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      yield* harness.wake("application-active-reconnect");
      yield* Deferred.await(dialStarted);
      expect(yield* Ref.get(harness.prepareCount)).toBe(2);

      // A second resume from the same wake burst must not cancel the replacement
      // already being prepared for this lease epoch.
      yield* harness.wake("application-active-reconnect");
      for (let turn = 0; turn < 5; turn += 1) yield* Effect.yieldNow;
      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
      yield* TestClock.adjust("80 millis");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(yield* Ref.get(harness.prepareCount)).toBe(2);
      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("coalesces repeated reconnect triggers queued during connection setup", () =>
    Effect.gen(function* () {
      const retryStarted = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        prepare: (attempt) =>
          attempt === 1
            ? Effect.succeed(PREPARED_CONNECTION)
            : attempt === 2
              ? Deferred.succeed(retryStarted, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.never,
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      yield* harness.closeLatestSession();
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );
      yield* TestClock.adjust("3 seconds");
      yield* Deferred.await(retryStarted);
      expect(yield* Ref.get(harness.prepareCount)).toBe(2);

      for (let index = 0; index < 3; index += 1) {
        yield* harness.wake("application-active-reconnect");
        for (let turn = 0; turn < 8; turn += 1) yield* Effect.yieldNow;
      }
      for (let turn = 0; turn < 30; turn += 1) yield* Effect.yieldNow;

      // One resume restarts setup once; the remaining triggers from the same
      // burst belong to the superseded epoch instead of cancelling each new attempt.
      expect(yield* Ref.get(harness.prepareCount)).toBe(3);
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connecting");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps foreground priority when it overlaps a slower resume probe", () =>
    Effect.gen(function* () {
      const probeStarted = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        openDurationMs: 150,
        probe: () => Deferred.succeed(probeStarted, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      yield* harness.wake("application-focus");
      yield* Deferred.await(probeStarted);
      yield* TestClock.adjust("1 second");
      // A foreground activation during the resume probe takes over its budget
      // and desktop retry tolerance instead of letting the shorter resume probe
      // time out and replace the session at 3 seconds.
      yield* harness.wake("application-active");
      for (let turn = 0; turn < 10; turn += 1) yield* Effect.yieldNow;
      yield* TestClock.adjust("2 seconds");
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connected");
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);

      yield* TestClock.adjust("12 seconds");
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connected");
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);

      yield* TestClock.adjust("1 second");
      expect(yield* Ref.get(harness.sessionCount)).toBe(1);
      yield* TestClock.adjust("15 seconds");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("reconnects once immediately when the live session closes during coalesced wakes", () =>
    Effect.gen(function* () {
      const probeStarted = yield* Deferred.make<void>();
      const probeCount = yield* Ref.make(0);
      const harness = yield* makeHarness({
        probe: () =>
          Ref.update(probeCount, (count) => count + 1).pipe(
            Effect.andThen(
              Deferred.succeed(probeStarted, undefined).pipe(Effect.andThen(Effect.never)),
            ),
          ),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      yield* harness.wake("application-active");
      yield* Deferred.await(probeStarted);
      yield* harness.wake("application-active");
      yield* harness.wake("application-focus");
      yield* harness.closeLatestSession();

      const reconnected = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(reconnected.attempt).toBe(1);
      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
      expect(yield* Ref.get(harness.releaseCount)).toBe(1);
      expect(yield* Ref.get(probeCount)).toBe(1);
    }),
  );

  it.effect(
    "keeps each computer's wake work independent and never reports transient failure as signed out",
    () =>
      Effect.gen(function* () {
        const targetA = TARGET;
        const targetB = new PrimaryConnectionTarget({
          environmentId: EnvironmentId.make("environment-2"),
          label: "Second computer",
          httpBaseUrl: "https://second.example.test",
          wsBaseUrl: "wss://second.example.test",
        });
        const prepareByTarget = new Map<string, number>();
        const probeCount = yield* Ref.make(0);
        const harness = yield* makeHarness({
          prepare: (_attempt, target) => {
            prepareByTarget.set(
              target.environmentId,
              (prepareByTarget.get(target.environmentId) ?? 0) + 1,
            );
            return Effect.succeed(preparedFor(target));
          },
          probe: () => Ref.update(probeCount, (count) => count + 1),
        });
        const entryA: ConnectionCatalogEntry = {
          target: targetA,
          profile: Option.none(),
          enabled: true,
        };
        const entryB: ConnectionCatalogEntry = {
          target: targetB,
          profile: Option.none(),
          enabled: true,
        };
        const supervisorA = yield* EnvironmentSupervisor.make(entryA, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));
        const supervisorB = yield* EnvironmentSupervisor.make(entryB, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));
        yield* awaitState(supervisorA.state, (state) => state.phase === "connected");
        yield* awaitState(supervisorB.state, (state) => state.phase === "connected");

        yield* harness.wake("application-active");
        for (let turn = 0; turn < 30; turn += 1) {
          if ((yield* Ref.get(probeCount)) === 2) break;
          yield* Effect.yieldNow;
        }
        yield* TestClock.adjust("50 millis");
        expect(yield* Ref.get(probeCount)).toBe(2);
        expect(prepareByTarget.get(targetA.environmentId)).toBe(1);
        expect(prepareByTarget.get(targetB.environmentId)).toBe(1);
        expect((yield* SubscriptionRef.get(supervisorA.state)).phase).toBe("connected");
        expect((yield* SubscriptionRef.get(supervisorB.state)).phase).toBe("connected");
        expect(yield* Ref.get(harness.releaseCount)).toBe(0);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("keeps a transient failure retryable instead of a blocked signed-out state", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        openDurationMs: 20,
        prepare: (attempt) =>
          attempt === 1
            ? Effect.succeed(PREPARED_CONNECTION)
            : attempt <= 3
              ? Effect.fail(transient("Temporary network failure."))
              : Effect.succeed(PREPARED_CONNECTION),
        probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
      });
      const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(harness.dependencies),
        Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
      );
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");

      yield* Effect.all(
        [
          harness.wake("application-active-probe"),
          harness.wake("application-active-probe"),
          harness.wake("application-active-probe"),
        ],
        { concurrency: "unbounded" },
      );
      yield* TestClock.adjust("1100 millis");
      const backoff = yield* awaitState(
        supervisor.state,
        (state) => state.phase === "backoff" && state.attempt === 1,
      );
      expect(backoff.lastFailure).toMatchObject({
        _tag: "ConnectionTransientError",
        reason: "transport",
        message: "Temporary network failure.",
      });
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).not.toBe("blocked");

      yield* TestClock.adjust("2 seconds");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connected" && state.generation === 2,
      );
      expect(yield* Ref.get(harness.sessionCount)).toBe(2);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "does not slash the probe deadline with stale pre-change RTT when a resume probe overlaps network-changed",
    () =>
      Effect.gen(function* () {
        const probeCount = yield* Ref.make(0);
        const probeStarted = yield* Deferred.make<void>();
        const releaseProbe = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          prepare: (attempt) =>
            attempt === 1
              ? Effect.succeed(PREPARED_CONNECTION)
              : Effect.sleep("5 seconds").pipe(Effect.as(PREPARED_CONNECTION)),
          probe: () =>
            Ref.updateAndGet(probeCount, (count) => count + 1).pipe(
              Effect.flatMap((count) =>
                count === 1
                  ? Effect.sleep("20 millis")
                  : Deferred.succeed(probeStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseProbe)),
                    ),
              ),
            ),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");

        // Measure a fast 20ms probe RTT on the old Wi-Fi path before changing networks.
        yield* harness.wake("application-active-probe");
        yield* TestClock.adjust("20 millis");
        for (let turn = 0; turn < 10; turn += 1) yield* Effect.yieldNow;

        // Network changed clears the old fast-Wi-Fi RTT; an overlapping short resume probe
        // arrives 50ms later while the live socket takes 2s to answer on the new path.
        yield* harness.wake("network-changed");
        yield* Deferred.await(probeStarted);
        yield* TestClock.adjust("50 millis");
        yield* harness.wake("application-active-probe");
        yield* TestClock.adjust("2 seconds");
        yield* Deferred.succeed(releaseProbe, undefined);
        for (let turn = 0; turn < 20; turn += 1) yield* Effect.yieldNow;

        expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
          phase: "connected",
          generation: 1,
        });
        expect(yield* Ref.get(harness.sessionCount)).toBe(1);
        expect(yield* Ref.get(harness.releaseCount)).toBe(0);
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "cools down a promoted route even when the fallback also fails transiently on that attempt",
    () =>
      Effect.gen(function* () {
        const lanAnswers = yield* Ref.make(false);
        const relayFailuresLeft = yield* Ref.make(0);
        const harness = yield* makeHarness({
          checkRoute: (route) =>
            route.target._tag === "BearerConnectionTarget"
              ? Ref.get(lanAnswers).pipe(Effect.map((answers) => (answers ? "answered" : "silent")))
              : Effect.succeed("unchecked"),
          prepare: (_attempt, target) => {
            if (target._tag === "BearerConnectionTarget") {
              return Effect.fail(transient("Socket refused."));
            }
            return Ref.modify(relayFailuresLeft, (left) =>
              left > 0 ? [true, left - 1] : [false, 0],
            ).pipe(
              Effect.flatMap((shouldFail) =>
                shouldFail
                  ? Effect.fail(transient("Transient relay hiccup."))
                  : Effect.succeed(preparedFor(target)),
              ),
            );
          },
        });
        const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
          initiallyDesired: true,
        }).pipe(Effect.provide(harness.dependencies));

        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 1,
        );
        // LAN passes preflight, fails WS connect, and relay has one transient hiccup before recovering.
        yield* Ref.set(lanAnswers, true);
        yield* Ref.set(relayFailuresLeft, 1);
        yield* TestClock.adjust("60 seconds");
        yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
        yield* TestClock.adjust("5 seconds");
        yield* awaitState(
          supervisor.state,
          (state) => state.phase === "connected" && state.generation === 2,
        );
        const preparesAfterRecovery = yield* Ref.get(harness.prepareCount);

        // LAN must still be cooling down on the next 60s check instead of dropping generation 2 again.
        yield* TestClock.adjust("60 seconds");
        for (let turn = 0; turn < 20; turn += 1) yield* Effect.yieldNow;
        expect(yield* Ref.get(harness.prepareCount)).toBe(preparesAfterRecovery);
        expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
          phase: "connected",
          generation: 2,
        });
      }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "does not cancel speculative wake replacement for an OS-buffered frame inside the stale wake window",
    () =>
      Effect.gen(function* () {
        const frames = yield* Ref.make(0);
        const receivedAt = yield* Ref.make(0n);
        const harness = yield* makeHarness({
          inboundFrames: Ref.get(frames),
          receivedAt: Ref.get(receivedAt),
          probe: (attempt) => (attempt === 1 ? Effect.never : Effect.void),
          prepare: (attempt) =>
            attempt === 1
              ? Effect.succeed(PREPARED_CONNECTION)
              : Effect.sleep("300 millis").pipe(Effect.as(PREPARED_CONNECTION)),
        });
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");

        yield* harness.wake("application-active-reconnect");
        // One stale OS-buffered frame drains at 40ms (inside the 150ms stale wake window),
        // then the dead socket is silent. The speculative replacement must still complete at 300ms.
        yield* TestClock.adjust("40 millis");
        yield* Ref.update(frames, (n) => n + 1);
        yield* Ref.set(receivedAt, yield* Clock.monotonicTimeNanos);
        yield* TestClock.adjust("400 millis");

        expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
          phase: "connected",
          generation: 2,
        });
      }).pipe(Effect.provide(TestClock.layer())),
  );
});

describe("signals that arrive in the middle of something", () => {
  it.effect("looks for a better route when the network changes while a resume probe waits", () =>
    Effect.gen(function* () {
      let lanReachable = false;
      const harness = yield* makeHarness({
        checkRoute: (route) =>
          Effect.sync(() =>
            route.target._tag !== "BearerConnectionTarget"
              ? ("unchecked" as const)
              : lanReachable
                ? ("answered" as const)
                : ("silent" as const),
          ),
        prepare: (_attempt, target) => Effect.succeed(preparedFor(target)),
        // T3 Connect answers slowly.
        probe: () => Effect.sleep("800 millis"),
      });
      const supervisor = yield* EnvironmentSupervisor.make(LAN_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      yield* awaitState(supervisor.state, (state) => state.phase === "connected");
      expect((yield* SubscriptionRef.get(supervisor.state)).activeRouteId).toBe("relay");

      // The lid opens at home, and Wi-Fi joins a moment later.
      yield* harness.wake("application-active");
      yield* TestClock.adjust("300 millis");
      lanReachable = true;
      yield* harness.wake("network-changed");
      yield* TestClock.adjust("5 seconds");

      expect((yield* SubscriptionRef.get(supervisor.state)).activeRouteId).toBe("bearer:lan");
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("waits seconds, not minutes, after a try that was under way as the app came back", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        prepare: () => Effect.sleep("1 second").pipe(Effect.andThen(Effect.fail(transient()))),
      });
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(Effect.provide(harness.dependencies));
      for (let step = 0; step < 1_200; step++) yield* TestClock.adjust("1 second");
      yield* awaitState(
        supervisor.state,
        (state) => state.phase === "connecting" && state.attempt > 8,
      ).pipe(
        Effect.raceFirst(
          Effect.gen(function* () {
            for (;;) yield* TestClock.adjust("500 millis");
          }),
        ),
      );
      yield* harness.wake("application-active");
      yield* TestClock.adjust("1500 millis");
      const waiting = yield* awaitState(supervisor.state, (state) => state.phase === "backoff");
      const now = yield* Clock.currentTimeMillis;
      expect(waiting.retryAt! - now).toBeLessThanOrEqual(2_000);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "still notices a silent connection after a return to the app that lands with a probe's answer",
    () =>
      Effect.gen(function* () {
        const received = yield* Ref.make(0n);
        let probes = 0;
        const harness = yield* makeHarness({
          receivedAt: Ref.get(received),
          probe: () =>
            Effect.suspend(() =>
              ++probes === 1
                ? Effect.all([wakeAgain, wakeAgain, wakeAgain], { discard: true })
                : Effect.void,
            ),
        });
        const wakeAgain: Effect.Effect<void> = harness.wake("application-active-probe");
        const supervisor = yield* EnvironmentSupervisor.make(TARGET_ENTRY, {
          initiallyDesired: true,
        }).pipe(
          Effect.provide(harness.dependencies),
          Effect.provideService(ConnectionTimings, {
            ...MOBILE_CONNECTION_TIMINGS,
            silenceCheckMs: 8_000,
          }),
        );
        yield* awaitState(supervisor.state, (state) => state.phase === "connected");
        yield* harness.wake("application-active-probe");
        yield* TestClock.adjust("500 millis");
        const afterReturn = probes;
        for (let step = 0; step < 20; step++) yield* TestClock.adjust("500 millis");
        expect(probes).toBeGreaterThan(afterReturn);
      }).pipe(Effect.provide(TestClock.layer())),
  );
});
