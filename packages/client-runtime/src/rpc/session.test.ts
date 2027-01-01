import {
  ORCHESTRATION_V2_WS_METHODS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerConfig,
  type ServerConfig as ServerConfigType,
  ServerConfigStreamEvent,
  type ServerConfigStreamEvent as ServerConfigStreamEventType,
  type ServerProvider,
  WS_METHODS,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import { ServerConfigStreamWireEvent } from "@t3tools/contracts/serverConfigWire";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as References from "effect/References";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Scope from "effect/Scope";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import * as Socket from "effect/socket/Socket";
import { deflateSync, strToU8 } from "fflate";

import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionBlockedError,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import { savedDigest } from "../platform/savedDigest.ts";
import * as RpcSession from "./session.ts";
import { makeEnvironmentServerConfigState } from "../state/server.ts";
import { applyServerConfigProjection } from "../state/serverConfigProjection.ts";
import { compressedRpcBomb } from "./messageCompression.test-fixtures.ts";
import { NETWORK_BLOCKING_HINT } from "../errors/network.ts";
import { ConnectionTimings, MOBILE_CONNECTION_TIMINGS } from "../connection/timings.ts";

type SocketEventType = "open" | "message" | "close" | "error";
type SocketEvent = {
  readonly code?: number;
  readonly data?: unknown;
  readonly reason?: string;
  readonly type: SocketEventType;
};
type SocketListener = (event: SocketEvent) => void;

class TestWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = TestWebSocket.CONNECTING;
  readonly sent: string[] = [];
  readonly url: string;
  private readonly listeners = new Map<SocketEventType, Set<SocketListener>>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: SocketEventType, listener: SocketListener) {
    const listeners = this.listeners.get(type) ?? new Set<SocketListener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: SocketEventType, listener: SocketListener) {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close(code = 1000, reason = "") {
    if (this.readyState === TestWebSocket.CLOSED) {
      return;
    }
    this.readyState = TestWebSocket.CLOSED;
    this.emit("close", { code, reason, type: "close" });
  }

  open() {
    this.readyState = TestWebSocket.OPEN;
    this.emit("open", { type: "open" });
  }

  serverMessage(data: string | Uint8Array) {
    this.emit("message", { data, type: "message" });
  }

  private emit(type: SocketEventType, event: SocketEvent) {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(event);
    }
  }
}

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const PREPARED: PreparedConnection = {
  environmentId: TARGET.environmentId,
  label: TARGET.label,
  httpBaseUrl: TARGET.httpBaseUrl,
  socketUrl: "wss://environment.example.test/ws?wsTicket=test",
  httpAuthorization: null,
  target: TARGET,
};

const SERVER_CONFIG: ServerConfigType = {
  environment: {
    environmentId: TARGET.environmentId,
    label: TARGET.label,
    platform: {
      os: "darwin",
      arch: "arm64",
    },
    serverVersion: "0.0.0-test",
    capabilities: {
      repositoryIdentity: true,
      connectionProbe: true,
    },
  },
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie", "bearer-access-token"],
    sessionCookieName: "t3_session",
  },
  cwd: "/tmp/workspace",
  keybindingsConfigPath: "/tmp/workspace/keybindings.json",
  keybindings: [],
  issues: [],
  providers: [],
  availableEditors: [],
  observability: {
    logsDirectoryPath: "/tmp/logs",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
    otlpLogsEnabled: false,
  },
  settings: DEFAULT_SERVER_SETTINGS,
};

const RpcRequest = Schema.TaggedStruct("Request", {
  id: Schema.Union([Schema.String, Schema.Number]),
  payload: Schema.Unknown,
  tag: Schema.String,
});
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const isRpcRequest = Schema.is(RpcRequest);
const isPing = Schema.is(Schema.TaggedStruct("Ping", {}));
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeServerConfig = Schema.encodeSync(ServerConfig);
const encodeServerConfigStreamEvent = Schema.encodeSync(ServerConfigStreamEvent);
const encodeServerConfigStreamWireEvent = Schema.encodeSync(ServerConfigStreamWireEvent);
const encodeDefect = Schema.encodeSync(Schema.Defect());
const ENCODED_SERVER_CONFIG = encodeServerConfig(SERVER_CONFIG);
const THEME_SERVER_CONFIG: ServerConfigType = {
  ...SERVER_CONFIG,
  environment: {
    ...SERVER_CONFIG.environment,
    capabilities: {
      ...SERVER_CONFIG.environment.capabilities,
      environmentThemes: true,
    },
  },
};
const ENCODED_THEME_SERVER_CONFIG = encodeServerConfig(THEME_SERVER_CONFIG);
const SOURCE_SERVER_CONFIG: ServerConfigType = {
  ...THEME_SERVER_CONFIG,
  environment: {
    ...THEME_SERVER_CONFIG.environment,
    capabilities: { ...THEME_SERVER_CONFIG.environment.capabilities, usageLimitSources: true },
  },
};
const SOURCE_EVENT: ServerConfigStreamEventType = {
  version: 1,
  type: "usageLimitSourcesUpdated",
  payload: {
    sources: [
      {
        id: UsageLimitSourceId.make("proxy"),
        kind: "cliproxy",
        label: "Proxy",
        checkedAt: "2026-09-04T00:00:00Z",
        accounts: [],
      },
    ],
  },
};

const LEGACY_SERVER_CONFIG = {
  ...ENCODED_SERVER_CONFIG,
  environment: {
    ...ENCODED_SERVER_CONFIG.environment,
    capabilities: {
      repositoryIdentity: true,
    },
  },
};

const makeFactory = Effect.fn("TestRpcSessionFactory.make")(function* (
  options: RpcSession.RpcSessionOptions = {},
  cachedConfig?: ServerConfigType,
  bootstrapFrames?: ReadonlyArray<string>,
  loadConfig?: () => Effect.Effect<Option.Option<ServerConfigType>>,
) {
  const sockets: TestWebSocket[] = [];
  const layerConstructor = Layer.succeed(Socket.WebSocketConstructor, (url) => {
    const socket = new TestWebSocket(url);
    if (bootstrapFrames !== undefined) {
      Object.assign(socket, { sentBootstrapFramePayloads: bootstrapFrames });
    }
    sockets.push(socket);
    return socket as unknown as globalThis.WebSocket;
  });
  const layerCache =
    cachedConfig === undefined && loadConfig === undefined
      ? Layer.empty
      : Layer.succeed(
          Persistence.EnvironmentCacheStore,
          Persistence.EnvironmentCacheStore.of({
            loadShell: () => Effect.succeedNone,
            saveShell: () => Effect.void,
            loadThread: () => Effect.succeedNone,
            saveThread: () => Effect.void,
            removeThread: () => Effect.void,
            loadServerConfig:
              loadConfig ?? (() => Effect.succeed(Option.fromNullishOr(cachedConfig))),
            saveServerConfig: () => Effect.void,
            loadVcsRefs: () => Effect.succeedNone,
            saveVcsRefs: () => Effect.void,
            removeVcsRefs: () => Effect.void,
            clearVcsRefs: () => Effect.void,
            clear: () => Effect.void,
          }),
        );
  const layer = RpcSession.layer(options).pipe(
    Layer.provide(Layer.merge(layerConstructor, layerCache)),
  );
  const factory = yield* RpcSession.RpcSessionFactory.pipe(Effect.provide(layer));
  return { factory, sockets };
});

const awaitSocket = Effect.fn("TestRpcSessionFactory.awaitSocket")(function* (
  sockets: ReadonlyArray<TestWebSocket>,
  index = 0,
) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const socket = sockets[index];
    if (socket) {
      return socket;
    }
    yield* Effect.yieldNow;
  }
  return yield* Effect.die(new Error("Expected the RPC protocol to create a websocket."));
});

const awaitRequest = Effect.fn("TestRpcSessionFactory.awaitRequest")(function* (
  socket: TestWebSocket,
  index = 0,
) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const request = socket.sent.map((message) => decodeJson(message)).filter(isRpcRequest)[index];
    if (request) {
      return request;
    }
    yield* Effect.yieldNow;
  }
  return yield* Effect.die(new Error("Expected the RPC protocol to send a request."));
});

const completeInitialConfig = Effect.fn("TestRpcSessionFactory.completeInitialConfig")(function* (
  socket: TestWebSocket,
  config: unknown = ENCODED_SERVER_CONFIG,
  payload: unknown = {},
) {
  const request = yield* awaitRequest(socket);
  expect(request).toMatchObject({
    _tag: "Request",
    tag: WS_METHODS.subscribeServerConfig,
    payload,
  });
  socket.serverMessage(
    encodeJson({
      _tag: "Chunk",
      requestId: request.id,
      values: [{ version: 1, type: "snapshot", config }],
    }),
  );
});

const publishConfigEvents = Effect.fn("TestRpcSessionFactory.publishConfigEvents")(function* (
  socket: TestWebSocket,
  events: ReadonlyArray<ServerConfigStreamWireEvent>,
) {
  const request = yield* awaitRequest(socket);
  socket.serverMessage(
    encodeJson({
      _tag: "Chunk",
      requestId: request.id,
      values: events.map((event) => encodeServerConfigStreamWireEvent(event)),
    }),
  );
});

const CONFIG_PROVIDER: ServerProvider = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "2.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-10-18T00:00:00.000Z",
  models: [],
  skills: [{ name: "review", path: "/skills/review", enabled: true }],
  slashCommands: [{ name: "help" }],
};
const CONFIG_WORKSPACE = {
  cwd: "/workspace",
  checkedAt: CONFIG_PROVIDER.checkedAt,
  slashCommandsPending: true,
};
const COMPACT_CONFIG = {
  ...ENCODED_SERVER_CONFIG,
  providers: [
    {
      ...CONFIG_PROVIDER,
      workspaceSnapshots: [{ ...CONFIG_WORKSPACE, inheritsProviderCatalog: true }],
    },
  ],
};
const EXPANDED_CONFIG = {
  ...SERVER_CONFIG,
  providers: [
    {
      ...CONFIG_PROVIDER,
      workspaceSnapshots: [
        {
          ...CONFIG_WORKSPACE,
          skills: CONFIG_PROVIDER.skills,
          slashCommands: CONFIG_PROVIDER.slashCommands,
        },
      ],
    },
  ],
};

describe("RpcSessionFactory", () => {
  it.effect("compares complete-message and chunked delivery on a slow cellular link", () =>
    Effect.gen(function* () {
      for (const chunked of [false, true])
        yield* Effect.gen(function* () {
          const { factory, sockets } = yield* makeFactory({ messageCompression: true });
          const session = yield* factory.connect(PREPARED);
          const ready = yield* Effect.forkChild(session.ready);
          const socket = yield* awaitSocket(sockets);
          socket.open();
          yield* completeInitialConfig(socket);
          yield* Fiber.join(ready);
          const startedAt = yield* Clock.monotonicTimeNanos;
          let disconnectedAfterMs: number | undefined;
          const closed = yield* session.closed.pipe(
            Effect.onExit(() =>
              Clock.monotonicTimeNanos.pipe(
                Effect.tap((now) =>
                  Effect.sync(() => {
                    disconnectedAfterMs = Number(now - startedAt) / 1_000_000;
                  }),
                ),
              ),
            ),
            Effect.forkChild,
          );
          let seed = 17;
          const text: string[] = [];
          for (let index = 0; index < 500_000; index++) {
            seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
            text.push(String.fromCharCode(32 + ((seed >>> 24) % 90)));
          }
          const compressed = deflateSync(
            strToU8(JSON.stringify({ _tag: "Chunk", requestId: "other", values: [text.join("")] })),
          );
          let elapsed = 0;
          for (let offset = 0; offset < compressed.length; offset += 8192) {
            const part = compressed.subarray(offset, offset + 8192);
            const milliseconds =
              Math.ceil((part.length * 8) / 50) + (offset % (8192 * 20) === 0 ? 1500 : 0);
            yield* TestClock.adjust(milliseconds);
            elapsed += milliseconds;
            const bytes = new Uint8Array(12 + part.length);
            const header = new DataView(bytes.buffer);
            header.setUint32(0, 0x54334331);
            header.setUint32(4, compressed.length);
            header.setUint32(8, offset);
            bytes.set(part, 12);
            // The old native transport exposes none of the partial message.
            if (chunked) socket.serverMessage(bytes);
          }
          expect(elapsed).toBeGreaterThan(40_000);
          if (chunked) {
            expect(closed.pollUnsafe()).toBeUndefined();
            expect(socket.readyState).toBe(TestWebSocket.OPEN);
          } else {
            expect(closed.pollUnsafe()).toBeDefined();
            expect(disconnectedAfterMs).toBe(45_000);
          }
          yield* Effect.logInfo(
            JSON.stringify({
              policy: chunked ? "chunked" : "complete-message",
              compressedBytes: compressed.length,
              rate: 50,
              elapsedMs: elapsed,
              disconnectedAfterMs,
            }),
          ).pipe(
            Effect.provideService(References.MinimumLogLevel, "Info"),
            Effect.provideService(Console.Console, Console.Console.defaultValue()),
          );
          // A silent link must still be replaced.
          yield* TestClock.adjust("125 seconds");
          expect(closed.pollUnsafe()).toBeDefined();
        }).pipe(Effect.scoped);
    }).pipe(
      Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
      Effect.provide(TestClock.layer()),
    ),
  );
  it.effect(
    "fails and closes a session receiving a deflate bomb",
    () =>
      Effect.gen(function* () {
        const { factory, sockets } = yield* makeFactory({ messageCompression: true });
        const scope = yield* Scope.fork(yield* Scope.Scope);
        const session = yield* factory.connect(PREPARED).pipe(Scope.provide(scope));
        const socket = yield* awaitSocket(sockets);
        socket.open();
        const ready = yield* session.ready.pipe(Effect.forkChild);
        yield* completeInitialConfig(socket);
        yield* Fiber.join(ready);
        const closed = yield* session.closed.pipe(
          Effect.onExit((exit) => Scope.close(scope, exit)),
          Effect.result,
          Effect.forkChild,
        );
        socket.serverMessage(compressedRpcBomb());
        yield* TestClock.adjust(0);
        expect(closed.pollUnsafe()).toBeDefined();
        if (closed.pollUnsafe() !== undefined) {
          expect(yield* Fiber.join(closed)).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "ConnectionTransientError", reason: "transport" },
          });
        }
        expect(socket.readyState).toBe(TestWebSocket.CLOSED);
      }),
    30_000,
  );

  it.effect("distinguishes pong liveness from partial RPC response progress", () =>
    Effect.gen(function* () {
      const { factory, sockets } = yield* makeFactory({ messageCompression: true });
      const session = yield* factory.connect(PREPARED);
      const socket = yield* awaitSocket(sockets);
      socket.open();
      yield* awaitRequest(socket);
      const progress = session as RpcSession.RpcSession & {
        readonly rpcReceivedAt?: Effect.Effect<bigint>;
      };
      expect(progress.rpcReceivedAt).toBeDefined();
      if (progress.rpcReceivedAt === undefined) return;
      const initial = yield* progress.rpcReceivedAt;
      yield* TestClock.adjust("5 seconds");
      socket.serverMessage('{"_tag":"Pong"}');
      yield* TestClock.adjust(0);
      expect(yield* session.receivedAt!).toBeGreaterThan(initial);
      expect(yield* progress.rpcReceivedAt).toBe(initial);
      const bytes = new Uint8Array(13);
      const header = new DataView(bytes.buffer);
      header.setUint32(0, 0x54334331);
      header.setUint32(4, 100);
      socket.serverMessage(bytes);
      yield* TestClock.adjust(0);
      expect(yield* progress.rpcReceivedAt).toBe(yield* Clock.monotonicTimeNanos);
    }),
  );

  it.effect(
    "a server push cannot answer a heartbeat, but a partial reply still shows progress",
    () =>
      Effect.gen(function* () {
        const options = { usageLimitSources: true };
        const { factory, sockets } = yield* makeFactory({ ...options, messageCompression: true });
        const session = yield* factory.connect(PREPARED);
        const socket = yield* awaitSocket(sockets);
        socket.open();
        yield* completeInitialConfig(socket, encodeServerConfig(SOURCE_SERVER_CONFIG), options);
        yield* session.ready;
        yield* TestClock.adjust(5000);
        socket.serverMessage('{"_tag":"Pong"}');
        yield* TestClock.adjust(0);
        const confirmed = yield* Clock.monotonicTimeNanos;
        yield* TestClock.adjust(6000);
        yield* publishConfigEvents(socket, [SOURCE_EVENT]);
        yield* TestClock.adjust(0);
        expect(yield* session.receivedAt!).toBeGreaterThan(confirmed);
        // Only the heartbeat sent five seconds after that answer is still open.
        const unanswered = confirmed + 5_000_000_000n;
        expect(yield* session.silenceSince!).toBe(unanswered);
        yield* TestClock.adjust(6000);
        yield* publishConfigEvents(socket, [SOURCE_EVENT]);
        yield* TestClock.adjust(0);
        expect(yield* session.silenceSince!).toBe(unanswered);

        const bytes = new Uint8Array(13);
        const header = new DataView(bytes.buffer);
        header.setUint32(0, 0x54334331);
        header.setUint32(4, 100);
        socket.serverMessage(bytes);
        yield* TestClock.adjust(0);
        expect(yield* session.silenceSince!).toBe(yield* Clock.monotonicTimeNanos);
      }),
  );

  it.effect("a line whose round trip grows to six seconds does not look silent", () =>
    Effect.gen(function* () {
      const options = { usageLimitSources: true };
      const { factory, sockets } = yield* makeFactory(options);
      const session = yield* factory.connect(PREPARED);
      const socket = yield* awaitSocket(sockets);
      socket.open();
      yield* completeInitialConfig(socket, encodeServerConfig(SOURCE_SERVER_CONFIG), options);
      yield* session.ready;
      const quiet: number[] = [];
      for (let second = 1; second <= 30; second++) {
        yield* TestClock.adjust(1000);
        // Heartbeats leave at 5, 10, 15... The first is answered at once, the others late.
        if (second === 5 || (second > 15 && second % 5 === 1))
          socket.serverMessage('{"_tag":"Pong"}');
        yield* publishConfigEvents(socket, [SOURCE_EVENT]);
        yield* TestClock.adjust(0);
        quiet.push(
          Number((yield* Clock.monotonicTimeNanos) - (yield* session.silenceSince!)) / 1e9,
        );
      }
      expect(Math.max(...quiet)).toBeLessThan(8);
      // Once nothing arrives any more, a later heartbeat does not hide how long that is.
      for (let open = 0; open < 2; open++) socket.serverMessage('{"_tag":"Pong"}');
      yield* publishConfigEvents(socket, [SOURCE_EVENT]);
      yield* TestClock.adjust(0);
      const last = yield* session.receivedAt!;
      yield* TestClock.adjust(9000);
      expect(yield* session.silenceSince!).toBe(last);
    }),
  );

  it.effect(
    "bulk complete chunks count as silence progress while a ping waits behind them on a slow line",
    () =>
      Effect.gen(function* () {
        const options = { usageLimitSources: true };
        const { factory, sockets } = yield* makeFactory(options);
        const session = yield* factory.connect(PREPARED);
        const socket = yield* awaitSocket(sockets);
        socket.open();
        yield* completeInitialConfig(socket, encodeServerConfig(SOURCE_SERVER_CONFIG), options);
        yield* session.ready;
        yield* TestClock.adjust(5000);
        socket.serverMessage('{"_tag":"Pong"}');
        yield* TestClock.adjust(0);
        const confirmed = yield* Clock.monotonicTimeNanos;
        yield* TestClock.adjust(6000);
        // Large complete chunk (>= 8 KiB) advances silenceSince even while Ping is unanswered.
        const largeEvent = {
          ...SOURCE_EVENT,
          payload: {
            sources: [
              {
                ...SOURCE_EVENT.payload.sources[0]!,
                label: "x".repeat(12 * 1024),
              },
            ],
          },
        };
        yield* publishConfigEvents(socket, [largeEvent]);
        yield* TestClock.adjust(0);
        const afterLarge = yield* Clock.monotonicTimeNanos;
        expect(afterLarge).toBeGreaterThan(confirmed);
        expect(yield* session.silenceSince!).toBe(afterLarge);

        // Many smaller complete chunks totaling >= 16 KiB within 5 s also advance silenceSince.
        yield* TestClock.adjust(6000);
        const mediumEvent = {
          ...SOURCE_EVENT,
          payload: {
            sources: [
              {
                ...SOURCE_EVENT.payload.sources[0]!,
                label: "y".repeat(3 * 1024),
              },
            ],
          },
        };
        for (let i = 0; i < 6; i++) {
          yield* TestClock.adjust(100);
          yield* publishConfigEvents(socket, [mediumEvent]);
          yield* TestClock.adjust(0);
        }
        expect(yield* session.silenceSince!).toBe(yield* Clock.monotonicTimeNanos);
      }),
  );

  it.effect(
    "measures overlapping heartbeat round trips accurately when RTT exceeds 5 seconds",
    () =>
      Effect.gen(function* () {
        const { factory, sockets } = yield* makeFactory();
        const session = yield* factory.connect(PREPARED);
        const socket = yield* awaitSocket(sockets);
        socket.open();
        yield* completeInitialConfig(socket);
        yield* session.ready;

        // Ping #1 at 5 s, Ping #2 at 10 s, Pong #1 at 11 s (6 s RTT), Ping #3 at 15 s, Pong #2 at 16 s (6 s RTT).
        yield* TestClock.adjust("11 seconds");
        socket.serverMessage('{"_tag":"Pong"}');
        yield* TestClock.adjust(0);
        expect((yield* session.pingRoundTrip!)?.milliseconds).toBe(6000);

        yield* TestClock.adjust("5 seconds");
        socket.serverMessage('{"_tag":"Pong"}');
        yield* TestClock.adjust(0);
        expect((yield* session.pingRoundTrip!)?.milliseconds).toBe(6000);
      }),
  );

  it.effect("reports the heartbeat round trip once a pong answers", () =>
    Effect.gen(function* () {
      const { factory, sockets } = yield* makeFactory();
      const session = yield* factory.connect(PREPARED);
      const ready = yield* Effect.forkChild(session.ready);
      const socket = yield* awaitSocket(sockets);
      yield* TestClock.adjust("300 millis");
      socket.open();
      yield* completeInitialConfig(socket);
      yield* Fiber.join(ready);
      expect(yield* session.pingRoundTrip!).toBeUndefined();
      // The protocol pings 5 seconds after it starts; the pong arrives 80 ms later.
      yield* TestClock.adjust("4700 millis");
      yield* TestClock.adjust("80 millis");
      socket.serverMessage('{"_tag":"Pong"}');
      yield* TestClock.adjust(0);
      expect(yield* session.pingRoundTrip!).toEqual({
        milliseconds: 80,
        measuredAt: yield* Clock.monotonicTimeNanos,
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect("measures the socket handshake separately from config readiness", () =>
    Effect.gen(function* () {
      const { factory, sockets } = yield* makeFactory();
      const session = yield* factory.connect(PREPARED);
      const ready = yield* Effect.forkChild(session.ready);
      const socket = yield* awaitSocket(sockets);
      yield* TestClock.adjust("100 millis");
      socket.open();
      expect(session.openDurationMs).toBeDefined();
      if (session.openDurationMs === undefined) return;
      expect(yield* session.openDurationMs).toBe(100);
      yield* TestClock.adjust("2 seconds");
      yield* completeInitialConfig(socket);
      yield* Fiber.join(ready);
      expect(yield* session.openDurationMs).toBe(100);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "expands compact snapshots and deltas before initialConfig, active subscribers, and late replay",
    () =>
      Effect.gen(function* () {
        const options = { compactProviders: true };
        const { factory, sockets } = yield* makeFactory(options);
        const session = yield* factory.connect(PREPARED);
        const ready = yield* Effect.forkChild(session.ready);
        const socket = yield* awaitSocket(sockets);
        socket.open();
        yield* completeInitialConfig(socket, COMPACT_CONFIG, options);
        yield* Fiber.join(ready);
        expect(yield* session.initialConfig).toEqual(EXPANDED_CONFIG);
        const observed = yield* Queue.unbounded<ServerConfigStreamEventType>();
        yield* session.subscribeServerConfig(options).pipe(
          Stream.runForEach((event) => Queue.offer(observed, event)),
          Effect.forkChild,
        );
        expect(yield* Queue.take(observed)).toEqual({
          version: 1,
          type: "snapshot",
          config: EXPANDED_CONFIG,
        });
        const added = { ...CONFIG_PROVIDER, instanceId: ProviderInstanceId.make("second") };
        yield* publishConfigEvents(socket, [
          {
            version: 1,
            type: "providerStatuses",
            payload: {
              providers: [added],
              removedProviderIds: [],
              providerOrder: [added.instanceId, CONFIG_PROVIDER.instanceId],
            },
          },
        ]);
        expect(yield* Queue.take(observed)).toEqual({
          version: 1,
          type: "providerStatuses",
          payload: { providers: [added, ...EXPANDED_CONFIG.providers] },
        });
        const replay = yield* session.subscribeServerConfig(options).pipe(Stream.runHead);
        expect(replay).toEqual(
          Option.some({
            version: 1,
            type: "snapshot",
            config: { ...EXPANDED_CONFIG, providers: [added, ...EXPANDED_CONFIG.providers] },
          }),
        );
        yield* publishConfigEvents(socket, [
          {
            version: 1,
            type: "providerStatuses",
            payload: {
              providers: [],
              removedProviderIds: [CONFIG_PROVIDER.instanceId],
              providerOrder: [added.instanceId],
            },
          },
        ]);
        expect(yield* Queue.take(observed)).toEqual({
          version: 1,
          type: "providerStatuses",
          payload: { providers: [added] },
        });
        expect(socket.sent.map((message) => decodeJson(message)).filter(isRpcRequest)).toHaveLength(
          1,
        );
      }).pipe(Effect.scoped),
  );

  it.effect("reports the catalogs it holds and restores the ones a reconnect leaves out", () =>
    Effect.gen(function* () {
      const options = { compactProviders: true, heldCatalogs: true };
      const model = { slug: "big", name: "Big", isCustom: false, capabilities: null };
      const held = { ...CONFIG_PROVIDER, models: [model], catalogDigest: "digest-1" };
      const fullConfig = { ...SERVER_CONFIG, providers: [held] };
      const saved = {
        ...SERVER_CONFIG,
        providers: [{ ...held, catalogDigest: savedDigest("digest-1") }],
      };
      const { factory, sockets } = yield* makeFactory(options);

      const first = yield* Scope.make();
      const session = yield* factory.connect(PREPARED).pipe(Scope.provide(first));
      const socket = yield* awaitSocket(sockets);
      socket.open();
      // Nothing is held yet, but the empty list asks for digests from now on.
      yield* completeInitialConfig(socket, encodeServerConfig(fullConfig), {
        ...options,
        heldCatalogs: [],
      });
      expect(yield* session.initialConfig).toEqual(saved);
      yield* Scope.close(first, Exit.void);

      const replacement = yield* factory.connect(PREPARED);
      const nextSocket = yield* awaitSocket(sockets, 1);
      nextSocket.open();
      const leftOut = {
        ...encodeServerConfig(SERVER_CONFIG),
        providers: [
          {
            ...held,
            models: [],
            skills: [],
            slashCommands: [],
            unchangedCatalogs: ["models", "skills", "slashCommands"],
          },
        ],
      };
      yield* completeInitialConfig(nextSocket, leftOut, {
        heldCatalogs: [{ instanceId: held.instanceId, catalogDigest: "digest-1" }],
      });
      expect(yield* replacement.initialConfig).toEqual(saved);
    }).pipe(Effect.scoped),
  );

  it.effect("reports the catalogs of the cached config on its first connection", () =>
    Effect.gen(function* () {
      const cached = {
        ...SERVER_CONFIG,
        providers: [{ ...CONFIG_PROVIDER, catalogDigest: savedDigest("cached-digest") }],
      };
      const { factory, sockets } = yield* makeFactory(
        { compactProviders: true, heldCatalogs: true },
        cached,
      );
      const session = yield* factory.connect(PREPARED);
      const socket = yield* awaitSocket(sockets);
      socket.open();
      yield* completeInitialConfig(
        socket,
        {
          ...encodeServerConfig(SERVER_CONFIG),
          providers: [
            {
              ...cached.providers[0],
              catalogDigest: "cached-digest",
              skills: [],
              slashCommands: [],
              unchangedCatalogs: ["models", "skills", "slashCommands"],
            },
          ],
        },
        {
          heldCatalogs: [
            { instanceId: CONFIG_PROVIDER.instanceId, catalogDigest: "cached-digest" },
          ],
        },
      );
      expect(yield* session.initialConfig).toEqual(cached);
    }).pipe(Effect.scoped),
  );

  it.effect("asks for everything once when another version of the app saved the settings", () =>
    Effect.gen(function* () {
      const cached = {
        ...SERVER_CONFIG,
        cwd: "/saved",
        providers: [{ ...CONFIG_PROVIDER, catalogDigest: "digest-1" }],
      };
      let saved: Persistence.BootSyncCursor = { serverConfigDigest: "zz123:config-1" };
      const { factory, sockets } = yield* makeFactory(
        { compactProviders: true, heldCatalogs: true },
        cached,
      );
      const session = yield* factory.connect(PREPARED).pipe(
        Effect.provideService(Persistence.BootSyncCursorStore, {
          readSync: () => saved,
          save: (_id, patch) => Effect.sync(() => void (saved = { ...saved, ...patch })),
        }),
      );
      const socket = yield* awaitSocket(sockets);
      socket.open();
      const request = yield* awaitRequest(socket);
      expect(request.payload).toMatchObject({ heldCatalogs: [] });
      expect(request.payload).not.toHaveProperty("knownConfigDigest");
      socket.serverMessage(
        encodeJson({
          _tag: "Chunk",
          requestId: request.id,
          values: [
            encodeServerConfigStreamWireEvent({
              version: 1,
              type: "snapshot",
              config: SERVER_CONFIG,
              configDigest: "config-1",
            }),
          ],
        }),
      );
      expect((yield* session.initialConfig).cwd).toBe(SERVER_CONFIG.cwd);
      expect(saved.serverConfigDigest).toBe(savedDigest("config-1"));
    }).pipe(Effect.scoped),
  );

  it.effect("replays and updates endpoint snapshots without another config RPC", () =>
    Effect.gen(function* () {
      const { factory, sockets } = yield* makeFactory();
      const session = yield* factory.connect(PREPARED);
      const ready = yield* Effect.forkChild(session.ready);
      const socket = yield* awaitSocket(sockets);
      socket.open();
      yield* completeInitialConfig(socket);
      yield* Fiber.join(ready);
      const observed = yield* Queue.unbounded<ServerConfigType>();
      yield* session.configSnapshots!.pipe(
        Stream.runForEach((config) => Queue.offer(observed, config)),
        Effect.forkChild,
      );
      yield* Queue.take(observed);
      const endpoints = [{ kind: "lan" as const, httpBaseUrl: "http://192.168.1.11:3773" }];
      yield* publishConfigEvents(socket, [
        {
          version: 1,
          type: "snapshot",
          config: { ...SERVER_CONFIG, directEndpoints: endpoints },
        },
      ]);
      expect((yield* Queue.take(observed)).directEndpoints).toEqual(endpoints);
      expect(socket.sent.map((message) => decodeJson(message)).filter(isRpcRequest)).toHaveLength(
        1,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("normalizes custom subscriptions through the exposed client too", () =>
    Effect.gen(function* () {
      const { factory, sockets } = yield* makeFactory();
      const session = yield* factory.connect(PREPARED);
      const ready = yield* Effect.forkChild(session.ready);
      const socket = yield* awaitSocket(sockets);
      socket.open();
      yield* completeInitialConfig(socket);
      yield* Fiber.join(ready);
      const subscriber = yield* session.client[WS_METHODS.subscribeServerConfig]({
        compactProviders: true,
      }).pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
      const request = yield* awaitRequest(socket, 1);
      expect(request.payload).toEqual({
        compactProviders: true,
        reuseProviderCatalogs: true,
        reuseWorkspaceCatalogs: true,
      });
      const changed = { ...CONFIG_PROVIDER, status: "warning" as const };
      socket.serverMessage(
        encodeJson({
          _tag: "Chunk",
          requestId: request.id,
          values: [
            { version: 1, type: "snapshot", config: COMPACT_CONFIG },
            encodeServerConfigStreamWireEvent({
              version: 1,
              type: "providerStatuses",
              payload: {
                providers: [
                  {
                    ...changed,
                    workspaceSnapshots: [{ ...CONFIG_WORKSPACE, inheritsProviderCatalog: true }],
                  },
                ],
                removedProviderIds: [],
                providerOrder: [changed.instanceId],
              },
            }),
          ],
        }),
      );
      expect(Array.from(yield* Fiber.join(subscriber))).toEqual([
        { version: 1, type: "snapshot", config: EXPANDED_CONFIG },
        {
          version: 1,
          type: "providerStatuses",
          payload: {
            providers: [{ ...EXPANDED_CONFIG.providers[0]!, status: "warning" }],
          },
        },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "recovers a slow subscriber with a full snapshot after compact deltas overflow the buffer",
    () =>
      Effect.gen(function* () {
        const options = { compactProviders: true };
        const { factory, sockets } = yield* makeFactory(options);
        const session = yield* factory.connect(PREPARED);
        const ready = yield* Effect.forkChild(session.ready);
        const socket = yield* awaitSocket(sockets);
        socket.open();
        yield* completeInitialConfig(socket, COMPACT_CONFIG, options);
        yield* Fiber.join(ready);
        const started = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let first = true;
        const slow = yield* session.subscribeServerConfig(options).pipe(
          Stream.mapEffect((event) => {
            if (!first) return Effect.succeed(event);
            first = false;
            return Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(event),
            );
          }),
          Stream.take(2),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Deferred.await(started);
        const observed = yield* Queue.unbounded<ServerConfigStreamEventType>();
        yield* session.subscribeServerConfig(options).pipe(
          Stream.runForEach((event) => Queue.offer(observed, event)),
          Effect.forkChild,
        );
        yield* Queue.take(observed);
        const additions = Array.from({ length: 70 }, (_, index) => ({
          ...CONFIG_PROVIDER,
          instanceId: ProviderInstanceId.make(`provider-${index}`),
        }));
        for (const [index, provider] of additions.entries()) {
          yield* publishConfigEvents(socket, [
            {
              version: 1,
              type: "providerStatuses",
              payload: {
                providers: [provider],
                removedProviderIds: [],
                providerOrder: [
                  CONFIG_PROVIDER.instanceId,
                  ...additions.slice(0, index + 1).map((item) => item.instanceId),
                ],
              },
            },
          ]);
          yield* Queue.take(observed);
        }
        yield* Deferred.succeed(release, undefined);
        const events = Array.from(yield* Fiber.join(slow));
        expect(events[1]?.type).toBe("snapshot");
        if (events[1]?.type !== "snapshot") throw new Error("Expected complete replay snapshot");
        const recovered = events[1].config.providers;
        expect(recovered.length).toBeGreaterThan(1);
        expect(recovered).toEqual([
          ...EXPANDED_CONFIG.providers,
          ...additions.slice(0, recovered.length - 1),
        ]);
        const latest = yield* session.subscribeServerConfig(options).pipe(Stream.runHead);
        expect(latest).toEqual(
          Option.some({
            version: 1,
            type: "snapshot",
            config: { ...EXPANDED_CONFIG, providers: [...EXPANDED_CONFIG.providers, ...additions] },
          }),
        );
      }).pipe(Effect.scoped),
  );

  it.effect("owns one scoped websocket attempt and exposes readiness and closure", () =>
    Effect.gen(function* () {
      const { factory, sockets } = yield* makeFactory();
      const session = yield* factory.connect(PREPARED);
      const readyFiber = yield* Effect.forkChild(session.ready);
      const socket = yield* awaitSocket(sockets);

      expect(socket.url).toBe(PREPARED.socketUrl);
      socket.open();
      yield* completeInitialConfig(socket);
      yield* Fiber.join(readyFiber);

      const config = yield* session.initialConfig;
      expect(config).toEqual(SERVER_CONFIG);
      expect(socket.sent.map((message) => decodeJson(message)).filter(isRpcRequest)).toHaveLength(
        1,
      );

      const probeFiber = yield* Effect.forkChild(session.probe);
      const probeRequest = yield* awaitRequest(socket, 1);
      expect(probeRequest).toMatchObject({
        _tag: "Request",
        tag: WS_METHODS.serverProbe,
        payload: {},
      });
      socket.serverMessage(
        encodeJson({
          _tag: "Exit",
          requestId: probeRequest.id,
          exit: {
            _tag: "Success",
            value: {},
          },
        }),
      );
      yield* Fiber.join(probeFiber);

      expect(
        socket.sent
          .map((message) => decodeJson(message))
          .filter(isRpcRequest)
          .map((request) => request.tag),
      ).toEqual([WS_METHODS.subscribeServerConfig, WS_METHODS.serverProbe]);

      socket.close(1012, "service restart");
      const error = yield* Effect.flip(session.closed);
      const configStreamError = yield* session
        .subscribeServerConfig({})
        .pipe(Stream.runDrain, Effect.flip);

      expect(error).toBeInstanceOf(ConnectionTransientError);
      expect(error).toMatchObject({
        reason: "transport",
        message: "Test environment disconnected.",
      });
      expect(configStreamError).toMatchObject({ _tag: "RpcClientError" });
      yield* Effect.yieldNow;
      expect(sockets).toHaveLength(1);
    }),
  );

  it.effect("closes the websocket when the session scope is released", () =>
    Effect.gen(function* () {
      const { factory, sockets } = yield* makeFactory();

      yield* Effect.scoped(
        Effect.gen(function* () {
          const session = yield* factory.connect(PREPARED);
          const readyFiber = yield* Effect.forkChild(session.ready);
          const socket = yield* awaitSocket(sockets);
          socket.open();
          yield* completeInitialConfig(socket);
          yield* Fiber.join(readyFiber);
        }),
      );

      expect(sockets[0]?.readyState).toBe(TestWebSocket.CLOSED);
    }),
  );

  it.effect("replays current config and broadcasts updates to every subscriber", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { factory, sockets } = yield* makeFactory();
        const session = yield* factory.connect(PREPARED);
        const readyFiber = yield* Effect.forkChild(session.ready);
        const socket = yield* awaitSocket(sockets);
        socket.open();
        yield* completeInitialConfig(socket);
        yield* Fiber.join(readyFiber);

        const collectTwo = session
          .subscribeServerConfig({})
          .pipe(Stream.take(2), Stream.runCollect);
        const firstSubscriber = yield* Effect.forkChild(collectTwo);
        const secondSubscriber = yield* Effect.forkChild(collectTwo);
        yield* Effect.yieldNow;

        const shortcut = {
          key: "k",
          metaKey: false,
          ctrlKey: false,
          shiftKey: false,
          altKey: false,
          modKey: true,
        };
        const request = yield* awaitRequest(socket);
        socket.serverMessage(
          encodeJson({
            _tag: "Chunk",
            requestId: request.id,
            values: [
              {
                version: 1,
                type: "keybindingsUpdated",
                payload: {
                  keybindings: [{ command: "terminal.toggle", shortcut }],
                  issues: [],
                },
              },
            ],
          }),
        );

        const firstEvents = Array.from(yield* Fiber.join(firstSubscriber));
        const secondEvents = Array.from(yield* Fiber.join(secondSubscriber));
        expect(firstEvents.map((event) => event.type)).toEqual(["snapshot", "keybindingsUpdated"]);
        expect(secondEvents).toEqual(firstEvents);

        const replay = yield* session.subscribeServerConfig({}).pipe(Stream.runHead);
        expect(replay).toMatchObject({
          _tag: "Some",
          value: {
            type: "snapshot",
            config: { keybindings: [{ command: "terminal.toggle", shortcut }] },
          },
        });
      }),
    ),
  );

  it.effect.each([
    { compactProviders: true },
    { environmentThemes: true },
    { usageLimitSources: true },
    { environmentThemes: true, usageLimitSources: true },
  ])("shares only a config subscription with the same opt-ins: %j", (options) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { factory, sockets } = yield* makeFactory(options);
        const session = yield* factory.connect(PREPARED);
        const readyFiber = yield* Effect.forkChild(session.ready);
        const socket = yield* awaitSocket(sockets);
        socket.open();
        yield* completeInitialConfig(socket, ENCODED_THEME_SERVER_CONFIG, options);
        yield* Fiber.join(readyFiber);

        const shared = yield* session.subscribeServerConfig(options).pipe(Stream.runHead);
        expect(shared).toMatchObject({ _tag: "Some", value: { type: "snapshot" } });
        expect(socket.sent.map((message) => decodeJson(message)).filter(isRpcRequest)).toHaveLength(
          1,
        );

        const fallbackFiber = yield* session
          .subscribeServerConfig({})
          .pipe(Stream.runHead, Effect.forkChild);
        const fallbackRequest = yield* awaitRequest(socket, 1);
        expect(fallbackRequest).toMatchObject({
          tag: WS_METHODS.subscribeServerConfig,
          payload: {},
        });
        socket.serverMessage(
          encodeJson({
            _tag: "Chunk",
            requestId: fallbackRequest.id,
            values: [
              {
                version: 1,
                type: "snapshot",
                config: ENCODED_THEME_SERVER_CONFIG,
              },
            ],
          }),
        );
        expect(yield* Fiber.join(fallbackFiber)).toMatchObject({
          _tag: "Some",
          value: { type: "snapshot" },
        });
      }),
    ),
  );

  it.effect.each([
    { usageLimitSources: true },
    { environmentThemes: true, usageLimitSources: true },
  ])("replays usage sources, removal, and capability downgrade with %j", (options) =>
    Effect.scoped(
      Effect.gen(function* () {
        const { factory, sockets } = yield* makeFactory(options);
        const session = yield* factory.connect(PREPARED);
        const ready = yield* Effect.forkChild(session.ready);
        const socket = yield* awaitSocket(sockets);
        socket.open();
        yield* completeInitialConfig(socket, encodeServerConfig(SOURCE_SERVER_CONFIG), options);
        yield* Fiber.join(ready);
        const observed = yield* Queue.unbounded<ServerConfigStreamEventType>();
        yield* session.subscribeServerConfig(options).pipe(
          Stream.runForEach((event) => Queue.offer(observed, event)),
          Effect.forkChild,
        );
        expect((yield* Queue.take(observed)).type).toBe("snapshot");
        const themes: ServerConfigStreamEventType[] = options.environmentThemes
          ? [{ version: 1, type: "environmentThemesUpdated", payload: { themes: [] } }]
          : [];
        for (const event of themes) {
          yield* publishConfigEvents(socket, [event]);
          expect(yield* Queue.take(observed)).toEqual(event);
        }
        const events: ServerConfigStreamEventType[] = [
          SOURCE_EVENT,
          { version: 1, type: "usageLimitSourcesUpdated", payload: { sources: [] } },
          SOURCE_EVENT,
          { version: 1, type: "snapshot", config: THEME_SERVER_CONFIG },
        ];
        for (const event of events) {
          yield* publishConfigEvents(socket, [event]);
          expect(yield* Queue.take(observed)).toEqual(event);
          const started = yield* Deferred.make<void>();
          const replay = yield* session.subscribeServerConfig(options).pipe(
            Stream.tap(() => Deferred.succeed(started, undefined)),
            Stream.takeUntil((item) => item.type === "keybindingsUpdated"),
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* Deferred.await(started);
          // A live end marker makes a missing or stale replay event fail without a timeout.
          const marker: ServerConfigStreamEventType = {
            version: 1,
            type: "keybindingsUpdated",
            payload: { keybindings: [], issues: [] },
          };
          yield* publishConfigEvents(socket, [marker]);
          expect(yield* Queue.take(observed)).toEqual(marker);
          const replayed = Array.from(yield* Fiber.join(replay));
          expect(replayed.slice(1)).toEqual([
            ...themes,
            ...(event.type === "snapshot" ? [] : [event]),
            marker,
          ]);
          let projection = applyServerConfigProjection(Option.none(), {
            version: 1,
            type: "snapshot",
            config: SOURCE_SERVER_CONFIG,
          });
          projection = applyServerConfigProjection(projection, SOURCE_EVENT);
          for (const item of replayed) projection = applyServerConfigProjection(projection, item);
          expect(Option.getOrThrow(projection).config.usageLimitSources).toEqual(
            event.type === "usageLimitSourcesUpdated" && event.payload.sources.length > 0
              ? event.payload.sources
              : undefined,
          );
        }
        expect(socket.sent.map((message) => decodeJson(message)).filter(isRpcRequest)).toHaveLength(
          1,
        );
      }),
    ),
  );

  it.effect("replays theme updates and deletion as authoritative events", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { factory, sockets } = yield* makeFactory({ environmentThemes: true });
        const session = yield* factory.connect(PREPARED);
        const readyFiber = yield* Effect.forkChild(session.ready);
        const socket = yield* awaitSocket(sockets);
        socket.open();
        yield* completeInitialConfig(socket, ENCODED_THEME_SERVER_CONFIG, {
          environmentThemes: true,
        });
        yield* Fiber.join(readyFiber);

        const firstThemes = [
          {
            id: "nightfall",
            name: "Nightfall",
            appearance: "dark" as const,
            canvas: "#1a1b26",
            accent: "#7aa2f7",
          },
        ];
        const replacementThemes = [
          {
            id: "midnight",
            name: "Midnight",
            appearance: "dark" as const,
            canvas: "#000000",
            accent: "#ffffff",
          },
        ];
        const subscriberStarted = yield* Deferred.make<void>();
        const subscriber = yield* session.subscribeServerConfig({ environmentThemes: true }).pipe(
          Stream.mapEffect((event) =>
            Deferred.succeed(subscriberStarted, undefined).pipe(Effect.as(event)),
          ),
          Stream.take(4),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Deferred.await(subscriberStarted);
        yield* publishConfigEvents(socket, [
          {
            version: 1,
            type: "environmentThemesUpdated",
            payload: { themes: firstThemes },
          },
          {
            version: 1,
            type: "environmentThemesUpdated",
            payload: { themes: replacementThemes },
          },
          {
            version: 1,
            type: "environmentThemesUpdated",
            payload: { themes: [] },
          },
        ]);

        const liveEvents = Array.from(yield* Fiber.join(subscriber));
        expect(liveEvents.map((event) => event.type)).toEqual([
          "snapshot",
          "environmentThemesUpdated",
          "environmentThemesUpdated",
          "environmentThemesUpdated",
        ]);
        expect(liveEvents[2]).toMatchObject({ payload: { themes: replacementThemes } });

        const replay = Array.from(
          yield* session
            .subscribeServerConfig({ environmentThemes: true })
            .pipe(Stream.take(2), Stream.runCollect),
        );
        expect(replay.map((event) => event.type)).toEqual(["snapshot", "environmentThemesUpdated"]);
        expect(replay[1]).toMatchObject({ payload: { themes: [] } });

        let projection = applyServerConfigProjection(Option.none(), {
          version: 1,
          type: "snapshot",
          config: THEME_SERVER_CONFIG,
        });
        projection = applyServerConfigProjection(projection, {
          version: 1,
          type: "environmentThemesUpdated",
          payload: { themes: firstThemes },
        });
        for (const event of replay) {
          projection = applyServerConfigProjection(projection, event);
        }
        expect(Option.getOrThrow(projection).config.environmentThemes).toBeUndefined();
      }),
    ),
  );

  it.effect("recovers a slow subscriber after it misses theme and usage-source deletion", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { factory, sockets } = yield* makeFactory({
          environmentThemes: true,
          usageLimitSources: true,
        });
        const session = yield* factory.connect(PREPARED);
        const readyFiber = yield* Effect.forkChild(session.ready);
        const socket = yield* awaitSocket(sockets);
        socket.open();
        yield* completeInitialConfig(socket, encodeServerConfig(SOURCE_SERVER_CONFIG), {
          environmentThemes: true,
          usageLimitSources: true,
        });
        yield* Fiber.join(readyFiber);

        const slowSubscriberStarted = yield* Deferred.make<void>();
        const releaseSlowSubscriber = yield* Deferred.make<void>();
        let firstEvent = true;
        const slowSubscriber = yield* session
          .subscribeServerConfig({ environmentThemes: true, usageLimitSources: true })
          .pipe(
            Stream.mapEffect((event) => {
              if (!firstEvent) return Effect.succeed(event);
              firstEvent = false;
              return Deferred.succeed(slowSubscriberStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseSlowSubscriber)),
                Effect.as(event),
              );
            }),
            Stream.take(4),
            Stream.runCollect,
            Effect.forkChild,
          );
        yield* Deferred.await(slowSubscriberStarted);

        const firstThemes = [
          {
            id: "nightfall",
            name: "Nightfall",
            appearance: "dark" as const,
            canvas: "#1a1b26",
            accent: "#7aa2f7",
          },
        ];
        const themeEvents: ServerConfigStreamEventType[] = [
          {
            version: 1,
            type: "environmentThemesUpdated",
            payload: { themes: firstThemes },
          },
          {
            version: 1,
            type: "environmentThemesUpdated",
            payload: {
              themes: [{ ...firstThemes[0]!, name: "Nightfall 2" }],
            },
          },
          {
            version: 1,
            type: "environmentThemesUpdated",
            payload: { themes: [] },
          },
        ];
        const settingsEvents = Array.from({ length: 65 }, (): ServerConfigStreamEventType => ({
          version: 1,
          type: "settingsUpdated",
          payload: { settings: DEFAULT_SERVER_SETTINGS },
        }));
        const sourceEvents: ServerConfigStreamEventType[] = [
          SOURCE_EVENT,
          { version: 1, type: "usageLimitSourcesUpdated", payload: { sources: [] } },
        ];
        const allEvents = [...themeEvents, ...sourceEvents, ...settingsEvents];
        const observedByFastSubscriber = yield* Queue.unbounded<ServerConfigStreamEventType>();
        yield* session
          .subscribeServerConfig({ environmentThemes: true, usageLimitSources: true })
          .pipe(
            Stream.runForEach((event) => Queue.offer(observedByFastSubscriber, event)),
            Effect.forkChild,
          );
        expect((yield* Queue.take(observedByFastSubscriber)).type).toBe("snapshot");
        for (const event of allEvents) {
          yield* publishConfigEvents(socket, [event]);
          expect(yield* Queue.take(observedByFastSubscriber)).toEqual(event);
        }
        yield* Deferred.succeed(releaseSlowSubscriber, undefined);

        const recovered = Array.from(yield* Fiber.join(slowSubscriber));
        expect(recovered.map((event) => event.type)).toEqual([
          "snapshot",
          "snapshot",
          "environmentThemesUpdated",
          "usageLimitSourcesUpdated",
        ]);
        expect(recovered[2]).toMatchObject({ payload: { themes: [] } });
        expect(recovered[3]).toMatchObject({ payload: { sources: [] } });

        let projection = applyServerConfigProjection(Option.none(), {
          version: 1,
          type: "snapshot",
          config: SOURCE_SERVER_CONFIG,
        });
        projection = applyServerConfigProjection(projection, themeEvents[0]!);
        projection = applyServerConfigProjection(projection, SOURCE_EVENT);
        for (const event of recovered.slice(1)) {
          projection = applyServerConfigProjection(projection, event);
        }
        expect(Option.getOrThrow(projection).config.environmentThemes).toBeUndefined();
        expect(Option.getOrThrow(projection).config.usageLimitSources).toBeUndefined();
      }),
    ),
  );

  it.effect("closes the session when the config source dies", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { factory, sockets } = yield* makeFactory();
        const session = yield* factory.connect(PREPARED);
        const readyFiber = yield* Effect.forkChild(session.ready);
        const socket = yield* awaitSocket(sockets);
        socket.open();
        yield* completeInitialConfig(socket);
        yield* Fiber.join(readyFiber);

        const closedFiber = yield* session.closed.pipe(Effect.exit, Effect.forkChild);
        socket.serverMessage(
          encodeJson({
            _tag: "Defect",
            defect: encodeDefect(new Error("config stream died")),
          }),
        );

        const closed = yield* Fiber.join(closedFiber);
        expect(Exit.isFailure(closed)).toBe(true);
        if (Exit.isFailure(closed)) {
          expect(Cause.hasDies(closed.cause)).toBe(true);
        }
      }),
    ),
  );

  it.effect("closes the session when the server cuts off the settings stream", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { factory, sockets } = yield* makeFactory();
        const session = yield* factory.connect(PREPARED);
        const readyFiber = yield* Effect.forkChild(session.ready);
        const socket = yield* awaitSocket(sockets);
        socket.open();
        yield* completeInitialConfig(socket);
        yield* Fiber.join(readyFiber);

        const closedFiber = yield* session.closed.pipe(Effect.exit, Effect.forkChild);
        const request = yield* awaitRequest(socket);
        socket.serverMessage(
          encodeJson({
            _tag: "Exit",
            requestId: request.id,
            exit: { _tag: "Failure", cause: [{ _tag: "Interrupt", fiberId: 7 }] },
          }),
        );
        for (let turn = 0; turn < 100; turn += 1) yield* Effect.yieldNow;

        // Left open, the connection would show old settings and agents until the next one.
        const closed = closedFiber.pollUnsafe();
        expect(closed !== undefined && Exit.isSuccess(closed) && Exit.isFailure(closed.value)).toBe(
          true,
        );
      }),
    ),
  );

  it.effect.each([{ failure: "defect" as const }, { failure: "typed" as const }])(
    "keeps durable config state alive after an owned $failure failure",
    ({ failure }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const { factory, sockets } = yield* makeFactory({ environmentThemes: true });
          const firstSession = yield* factory.connect(PREPARED);
          const firstReady = yield* Effect.forkChild(firstSession.ready);
          const firstSocket = yield* awaitSocket(sockets);
          firstSocket.open();
          yield* completeInitialConfig(firstSocket, ENCODED_THEME_SERVER_CONFIG, {
            environmentThemes: true,
          });
          yield* Fiber.join(firstReady);

          const activeSession = yield* SubscriptionRef.make(Option.some(firstSession));
          const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
            target: TARGET,
            state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
            session: activeSession,
            prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
            connect: Effect.void,
            disconnect: Effect.void,
            retryNow: Effect.void,
          } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
          const cache = Persistence.EnvironmentCacheStore.of({
            loadShell: () => Effect.succeedNone,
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
          const configState = yield* makeEnvironmentServerConfigState({
            environmentThemes: true,
          }).pipe(
            Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
            Effect.provideService(Persistence.EnvironmentCacheStore, cache),
          );
          const awaitConfig = (predicate: (config: ServerConfigType) => boolean) =>
            SubscriptionRef.changes(configState).pipe(
              Stream.filter(Option.isSome),
              Stream.map((projection) => projection.value.config),
              Stream.filter(predicate),
              Stream.runHead,
              Effect.map(Option.getOrThrow),
            );

          const firstThemes = [
            {
              id: "first-theme",
              name: "First theme",
              appearance: "dark" as const,
              canvas: "#111111",
              accent: "#ffffff",
            },
          ];
          const firstThemeState = yield* awaitConfig(
            (config) => config.environmentThemes?.[0]?.id === "first-theme",
          ).pipe(Effect.forkChild);
          yield* publishConfigEvents(firstSocket, [
            {
              version: 1,
              type: "environmentThemesUpdated",
              payload: { themes: firstThemes },
            },
          ]);
          expect((yield* Fiber.join(firstThemeState)).environmentThemes).toEqual(firstThemes);

          const firstClosed = yield* firstSession.closed.pipe(Effect.exit, Effect.forkChild);
          const firstRequest = yield* awaitRequest(firstSocket);
          firstSocket.serverMessage(
            failure === "defect"
              ? encodeJson({
                  _tag: "Defect",
                  defect: encodeDefect(new Error("config stream died")),
                })
              : encodeJson({
                  _tag: "Exit",
                  requestId: firstRequest.id,
                  exit: {
                    _tag: "Failure",
                    cause: [
                      {
                        _tag: "Fail",
                        error: {
                          _tag: "EnvironmentAuthorizationError",
                          message: "config subscription rejected",
                          requiredScope: "orchestration:read",
                        },
                      },
                    ],
                  },
                }),
          );
          const firstClosedExit = yield* Fiber.join(firstClosed);
          expect(Exit.isFailure(firstClosedExit)).toBe(true);
          if (failure === "typed" && Exit.isFailure(firstClosedExit)) {
            expect(Cause.squash(firstClosedExit.cause)).toBeInstanceOf(ConnectionBlockedError);
            expect(Cause.squash(firstClosedExit.cause)).toMatchObject({ reason: "permission" });
          }
          yield* SubscriptionRef.set(activeSession, Option.none());

          const recoveredConfig = {
            ...THEME_SERVER_CONFIG,
            environment: {
              ...THEME_SERVER_CONFIG.environment,
              label: "Recovered environment",
            },
          } satisfies ServerConfigType;
          const secondSession = yield* factory.connect(PREPARED);
          const secondReady = yield* Effect.forkChild(secondSession.ready);
          const secondSocket = yield* awaitSocket(sockets, 1);
          secondSocket.open();
          yield* completeInitialConfig(secondSocket, encodeServerConfig(recoveredConfig), {
            environmentThemes: true,
          });
          yield* Fiber.join(secondReady);

          const recoveredState = yield* awaitConfig(
            (config) => config.environment.label === "Recovered environment",
          ).pipe(Effect.forkChild);
          yield* SubscriptionRef.set(activeSession, Option.some(secondSession));
          expect((yield* Fiber.join(recoveredState)).environmentThemes).toEqual(firstThemes);

          const recoveredThemes = [
            {
              id: "recovered-theme",
              name: "Recovered theme",
              appearance: "dark" as const,
              canvas: "#000000",
              accent: "#eeeeee",
            },
          ];
          const liveRecoveredState = yield* awaitConfig(
            (config) => config.environmentThemes?.[0]?.id === "recovered-theme",
          ).pipe(Effect.forkChild);
          yield* publishConfigEvents(secondSocket, [
            {
              version: 1,
              type: "environmentThemesUpdated",
              payload: { themes: recoveredThemes },
            },
          ]);
          expect((yield* Fiber.join(liveRecoveredState)).environmentThemes).toEqual(
            recoveredThemes,
          );
        }),
      ),
  );

  it.effect.each<{
    readonly event: ServerConfigStreamEventType;
    readonly expectedConfig: Partial<ServerConfigType>;
  }>([
    {
      event: {
        version: 1,
        type: "providerStatuses",
        payload: {
          providers: [
            {
              instanceId: ProviderInstanceId.make("codex"),
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              installed: true,
              version: "1.0.0",
              status: "ready",
              auth: { status: "authenticated" },
              checkedAt: "2026-08-27T00:00:00.000Z",
              models: [],
              slashCommands: [],
              skills: [],
            },
          ],
        },
      },
      expectedConfig: {
        providers: [
          {
            instanceId: ProviderInstanceId.make("codex"),
            driver: ProviderDriverKind.make("codex"),
            enabled: true,
            installed: true,
            version: "1.0.0",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-08-27T00:00:00.000Z",
            models: [],
            slashCommands: [],
            skills: [],
          },
        ],
      },
    },
    {
      event: {
        version: 1,
        type: "settingsUpdated",
        payload: {
          settings: {
            ...DEFAULT_SERVER_SETTINGS,
            newWorktreesStartFromOrigin: !DEFAULT_SERVER_SETTINGS.newWorktreesStartFromOrigin,
          },
        },
      },
      expectedConfig: {
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          newWorktreesStartFromOrigin: !DEFAULT_SERVER_SETTINGS.newWorktreesStartFromOrigin,
        },
      },
    },
  ])(
    "preserves $event.type events and includes them in replay snapshots",
    ({ event, expectedConfig }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const { factory, sockets } = yield* makeFactory();
          const session = yield* factory.connect(PREPARED);
          const readyFiber = yield* Effect.forkChild(session.ready);
          const socket = yield* awaitSocket(sockets);
          socket.open();
          yield* completeInitialConfig(socket);
          yield* Fiber.join(readyFiber);

          const subscriber = yield* session
            .subscribeServerConfig({})
            .pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);
          yield* Effect.yieldNow;

          const request = yield* awaitRequest(socket);
          socket.serverMessage(
            encodeJson({
              _tag: "Chunk",
              requestId: request.id,
              values: [encodeServerConfigStreamEvent(event)],
            }),
          );

          const events = Array.from(yield* Fiber.join(subscriber));
          expect(events[1]).toEqual(event);

          const replay = yield* session.subscribeServerConfig({}).pipe(Stream.runHead);
          expect(replay).toMatchObject({
            _tag: "Some",
            value: {
              type: "snapshot",
              config: expectedConfig,
            },
          });
        }),
      ),
  );

  it.effect("connects to a newer server whose settings and chats hold words it does not know", () =>
    Effect.gen(function* () {
      const { factory, sockets } = yield* makeFactory();
      const session = yield* factory.connect(PREPARED);
      const ready = yield* Effect.forkChild(session.ready);
      const socket = yield* awaitSocket(sockets);
      socket.open();
      yield* completeInitialConfig(socket, {
        ...(ENCODED_SERVER_CONFIG as object),
        settings: { subagentGrading: false, responseStreamingMode: "of-2027" },
      });
      yield* Fiber.join(ready);
      expect((yield* session.initialConfig).settings.subagentGrading).toBe(false);

      const items = yield* session.client[ORCHESTRATION_V2_WS_METHODS.subscribeShell]({}).pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild,
      );
      const request = yield* awaitRequest(socket, 1);
      const removed = { kind: "thread.removed", location: "active", threadId: "thread-1" };
      for (const item of [
        { ...removed, sequence: 1, location: "of-2027" },
        { ...removed, sequence: 2 },
      ])
        socket.serverMessage(encodeJson({ _tag: "Chunk", requestId: request.id, values: [item] }));
      expect(yield* Fiber.join(items)).toEqual([{ ...removed, sequence: 2 }]);
    }).pipe(Effect.scoped),
  );

  it.effect("rejects a server config for a different environment", () =>
    Effect.gen(function* () {
      const { factory, sockets } = yield* makeFactory();
      const session = yield* factory.connect(PREPARED);
      const readyFiber = yield* Effect.forkChild(Effect.flip(session.ready));
      const configFiber = yield* session
        .subscribeServerConfig({})
        .pipe(Stream.runHead, Effect.flip, Effect.forkChild);
      const customConfigFiber = yield* session
        .subscribeServerConfig({ environmentThemes: true })
        .pipe(Stream.runHead, Effect.flip, Effect.forkChild);
      const socket = yield* awaitSocket(sockets);
      socket.open();
      yield* completeInitialConfig(socket, {
        ...ENCODED_SERVER_CONFIG,
        environment: {
          ...ENCODED_SERVER_CONFIG.environment,
          environmentId: "environment-2",
        },
      });

      const error = yield* Fiber.join(readyFiber);
      expect(error).toMatchObject({
        reason: "configuration",
        message:
          "Another computer answers at this address. If you set SSHCode up anew on it, pair with it again.",
      });
      expect((yield* Fiber.join(configFiber))._tag).toBe("RpcClientError");
      expect((yield* Fiber.join(customConfigFiber))._tag).toBe("RpcClientError");
    }),
  );

  it.effect("closes the session after 15 seconds without a frame from the server", () =>
    Effect.gen(function* () {
      const { factory, sockets } = yield* makeFactory();
      const session = yield* factory.connect(PREPARED);
      const readyFiber = yield* Effect.forkChild(session.ready);
      const closedFiber = yield* Effect.forkChild(Effect.flip(session.closed));
      const socket = yield* awaitSocket(sockets);

      socket.open();
      yield* completeInitialConfig(socket);
      yield* Fiber.join(readyFiber);

      yield* TestClock.adjust("15 seconds");
      expect(closedFiber.pollUnsafe()).toBeUndefined();
      expect(socket.sent.map((message) => decodeJson(message)).filter(isPing)).toEqual([
        { _tag: "Ping" },
        { _tag: "Ping" },
        { _tag: "Ping" },
      ]);

      yield* TestClock.adjust("5 seconds");
      const error = yield* Fiber.join(closedFiber);
      expect(error).toBeInstanceOf(ConnectionTransientError);
      expect(error).toMatchObject({
        reason: "transport",
        detail: "Test environment stopped responding.",
      });
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect(
    "gives a resumed socket one watchdog interval after OS suspension and ignores suspended Pong RTT",
    () =>
      Effect.gen(function* () {
        const baseClock = yield* Clock.Clock;
        let suspensionOffsetNanos = 0n;
        const suspendableClock: Clock.Clock = {
          currentTimeMillisUnsafe: () =>
            baseClock.currentTimeMillisUnsafe() + Number(suspensionOffsetNanos / 1_000_000n),
          currentTimeMillis: Effect.sync(
            () => baseClock.currentTimeMillisUnsafe() + Number(suspensionOffsetNanos / 1_000_000n),
          ),
          currentTimeNanosUnsafe: () => baseClock.currentTimeNanosUnsafe() + suspensionOffsetNanos,
          currentTimeNanos: Effect.sync(
            () => baseClock.currentTimeNanosUnsafe() + suspensionOffsetNanos,
          ),
          monotonicTimeNanosUnsafe: () =>
            baseClock.monotonicTimeNanosUnsafe() + suspensionOffsetNanos,
          monotonicTimeNanos: Effect.sync(
            () => baseClock.monotonicTimeNanosUnsafe() + suspensionOffsetNanos,
          ),
          sleep: (duration) => baseClock.sleep(duration),
        };

        const { factory, sockets } = yield* makeFactory();
        const session = yield* factory
          .connect(PREPARED)
          .pipe(Effect.provideService(Clock.Clock, suspendableClock));
        const readyFiber = yield* Effect.forkChild(session.ready);
        const closedFiber = yield* Effect.forkChild(Effect.flip(session.closed));
        const socket = yield* awaitSocket(sockets);

        socket.open();
        yield* completeInitialConfig(socket);
        yield* Fiber.join(readyFiber);

        // Let one ping go out before the OS suspends the app for 60 seconds.
        yield* TestClock.adjust("5 seconds");
        expect(socket.sent.map((message) => decodeJson(message)).filter(isPing)).toHaveLength(1);

        // Simulate iOS suspending the process for 60s before the next 5s tick fires.
        suspensionOffsetNanos += 60_000_000_000n;
        // A buffered Pong arriving on wake must not poison RTT / timeout budgets.
        socket.serverMessage(encodeJson({ _tag: "Pong" }));
        yield* TestClock.adjust("5 seconds");

        expect(closedFiber.pollUnsafe()).toBeUndefined();
        expect(yield* session.pingRoundTrip!).toBeUndefined();
        expect(yield* session.responseTimeoutMs!(1_000)).toBe(1_000);

        // Next normal 5s tick sees the fresh receivedAt from wake and keeps the socket alive.
        yield* TestClock.adjust("5 seconds");
        expect(closedFiber.pollUnsafe()).toBeUndefined();
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect.each([
    { extraDelay: 0n, tick: "normal" },
    { extraDelay: 60_000_000_000n, tick: "delayed" },
  ])("closes a dead socket on the next $tick tick after OS suspension", ({ extraDelay }) =>
    Effect.gen(function* () {
      const baseClock = yield* Clock.Clock;
      let suspensionOffsetNanos = 0n;
      const suspendableClock: Clock.Clock = {
        currentTimeMillisUnsafe: () =>
          baseClock.currentTimeMillisUnsafe() + Number(suspensionOffsetNanos / 1_000_000n),
        currentTimeMillis: Effect.sync(
          () => baseClock.currentTimeMillisUnsafe() + Number(suspensionOffsetNanos / 1_000_000n),
        ),
        currentTimeNanosUnsafe: () => baseClock.currentTimeNanosUnsafe() + suspensionOffsetNanos,
        currentTimeNanos: Effect.sync(
          () => baseClock.currentTimeNanosUnsafe() + suspensionOffsetNanos,
        ),
        monotonicTimeNanosUnsafe: () =>
          baseClock.monotonicTimeNanosUnsafe() + suspensionOffsetNanos,
        monotonicTimeNanos: Effect.sync(
          () => baseClock.monotonicTimeNanosUnsafe() + suspensionOffsetNanos,
        ),
        sleep: (duration) => baseClock.sleep(duration),
      };

      const { factory, sockets } = yield* makeFactory();
      const session = yield* factory
        .connect(PREPARED)
        .pipe(Effect.provideService(Clock.Clock, suspendableClock));
      const readyFiber = yield* Effect.forkChild(session.ready);
      const closedFiber = yield* Effect.forkChild(Effect.flip(session.closed));
      const socket = yield* awaitSocket(sockets);

      socket.open();
      yield* completeInitialConfig(socket);
      yield* Fiber.join(readyFiber);

      // Simulate 60s OS suspension: first wake tick gives a grace interval.
      suspensionOffsetNanos += 60_000_000_000n;
      yield* TestClock.adjust("5 seconds");
      expect(closedFiber.pollUnsafe()).toBeUndefined();

      // With no frames arriving during the grace interval, the next 5s tick closes it.
      suspensionOffsetNanos += extraDelay;
      yield* TestClock.adjust("5 seconds");
      expect(closedFiber.pollUnsafe()).toBeDefined();
      const error = yield* Fiber.join(closedFiber);
      expect(error).toBeInstanceOf(ConnectionTransientError);
      expect(error).toMatchObject({
        reason: "transport",
        detail: "Test environment stopped responding.",
      });
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect("keeps reading replies after closing a stream with a full buffer", () =>
    Effect.gen(function* () {
      const { factory, sockets } = yield* makeFactory();
      const session = yield* factory.connect(PREPARED);
      const readyFiber = yield* Effect.forkChild(session.ready);
      const socket = yield* awaitSocket(sockets);
      socket.open();
      yield* completeInitialConfig(socket);
      yield* Fiber.join(readyFiber);

      // The consumer takes one event and stops pulling, so the stream buffer fills.
      const consuming = yield* Deferred.make<void>();
      const streamFiber = yield* session.client[WS_METHODS.subscribeServerConfig]({}).pipe(
        Stream.runForEach(() =>
          Deferred.succeed(consuming, undefined).pipe(Effect.andThen(Effect.never)),
        ),
        Effect.forkChild,
      );
      const streamRequest = yield* awaitRequest(socket, 1);
      const snapshot = { version: 1, type: "snapshot", config: ENCODED_SERVER_CONFIG };
      socket.serverMessage(
        encodeJson({
          _tag: "Chunk",
          requestId: streamRequest.id,
          values: Array.from({ length: 64 }, () => snapshot),
        }),
      );
      yield* Deferred.await(consuming);
      yield* Fiber.interrupt(streamFiber);

      const probeFiber = yield* Effect.forkChild(session.probe);
      const probeRequest = yield* awaitRequest(socket, 2);
      expect(probeRequest).toMatchObject({ tag: WS_METHODS.serverProbe });
      socket.serverMessage(
        encodeJson({
          _tag: "Exit",
          requestId: probeRequest.id,
          exit: { _tag: "Success", value: {} },
        }),
      );
      yield* Fiber.join(probeFiber);
    }).pipe(Effect.scoped),
  );

  it.effect("reaches ready when a newer server sends unknown config members", () =>
    Effect.gen(function* () {
      const { factory, sockets } = yield* makeFactory();
      const session = yield* factory.connect(PREPARED);
      const readyFiber = yield* Effect.forkChild(session.ready);
      const socket = yield* awaitSocket(sockets);
      socket.open();

      const shortcut = {
        key: "p",
        metaKey: false,
        ctrlKey: false,
        shiftKey: false,
        altKey: false,
        modKey: true,
      };
      yield* completeInitialConfig(socket, {
        ...ENCODED_SERVER_CONFIG,
        keybindings: [
          { command: "someFuture.toggle", shortcut },
          { command: "terminal.toggle", shortcut },
        ],
        issues: [{ kind: "keybindings.future-issue", message: "From a newer server" }],
        availableEditors: ["some-future-editor", "zed"],
      });
      yield* Fiber.join(readyFiber);

      const config = yield* session.initialConfig;
      expect(config.keybindings).toEqual([{ command: "terminal.toggle", shortcut }]);
      expect(config.issues).toEqual([]);
      expect(config.availableEditors).toEqual(["zed"]);
    }),
  );

  it.effect("uses the legacy config RPC for probes when the server lacks the capability", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { factory, sockets } = yield* makeFactory();
        const session = yield* factory.connect(PREPARED);
        const readyFiber = yield* Effect.forkChild(session.ready);
        const socket = yield* awaitSocket(sockets);

        socket.open();
        yield* completeInitialConfig(socket, LEGACY_SERVER_CONFIG);
        yield* Fiber.join(readyFiber);

        const probeFiber = yield* Effect.forkChild(session.probe);
        const probeRequest = yield* awaitRequest(socket, 1);
        expect(probeRequest).toMatchObject({
          _tag: "Request",
          tag: WS_METHODS.serverGetConfig,
          payload: {},
        });
        socket.serverMessage(
          encodeJson({
            _tag: "Exit",
            requestId: probeRequest.id,
            exit: {
              _tag: "Success",
              value: LEGACY_SERVER_CONFIG,
            },
          }),
        );
        yield* Fiber.join(probeFiber);

        expect(
          socket.sent
            .map((message) => decodeJson(message))
            .filter(isRpcRequest)
            .map((request) => request.tag),
        ).toEqual([WS_METHODS.subscribeServerConfig, WS_METHODS.serverGetConfig]);
      }),
    ),
  );

  it.effect.each([
    { relay: false, label: "direct" },
    { relay: true, label: "relay" },
  ])("fails readiness when the $label websocket never opens", ({ relay }) =>
    Effect.gen(function* () {
      const { factory, sockets } = yield* makeFactory();

      const error = yield* Effect.scoped(
        Effect.gen(function* () {
          const session = yield* factory.connect({
            ...PREPARED,
            target: relay
              ? new RelayConnectionTarget({
                  environmentId: TARGET.environmentId,
                  label: TARGET.label,
                })
              : TARGET,
          });
          const readyFiber = yield* Effect.forkChild(Effect.flip(session.ready));
          yield* awaitSocket(sockets);

          yield* TestClock.adjust("15 seconds");
          return yield* Fiber.join(readyFiber);
        }),
      );

      expect(error).toBeInstanceOf(ConnectionTransientError);
      expect(error).toMatchObject({
        reason: "transport",
        message: `The connection to Test environment did not open.${relay ? ` ${NETWORK_BLOCKING_HINT}` : ""}`,
      });
      expect(sockets[0]?.readyState).toBe(TestWebSocket.CLOSED);
    }).pipe(Effect.provide(TestClock.layer())),
  );

  it.effect(
    "echoes knownConfigDigest on reconnect and hydrates snapshotUnchanged from RAM cache",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { factory, sockets } = yield* makeFactory({ compactProviders: true });

          const firstScope = yield* Scope.make();
          const first = yield* factory.connect(PREPARED).pipe(Scope.provide(firstScope));
          const firstSocket = yield* awaitSocket(sockets, 0);
          firstSocket.open();
          const firstReq = yield* awaitRequest(firstSocket, 0);
          expect(firstReq.payload).not.toHaveProperty("knownConfigDigest");
          firstSocket.serverMessage(
            encodeJson({
              _tag: "Chunk",
              requestId: firstReq.id,
              values: [
                encodeServerConfigStreamWireEvent({
                  version: 1,
                  type: "snapshot",
                  config: SERVER_CONFIG,
                  configDigest: "digest-abc",
                }),
              ],
            }),
          );
          expect((yield* first.initialConfig).cwd).toBe(SERVER_CONFIG.cwd);
          yield* Scope.close(firstScope, Exit.void);

          const second = yield* factory.connect(PREPARED);
          const secondSocket = yield* awaitSocket(sockets, 1);
          secondSocket.open();
          const secondReq = yield* awaitRequest(secondSocket, 0);
          expect(secondReq.payload).toMatchObject({ knownConfigDigest: "digest-abc" });
          secondSocket.serverMessage(
            encodeJson({
              _tag: "Chunk",
              requestId: secondReq.id,
              values: [
                encodeServerConfigStreamWireEvent({
                  version: 1,
                  type: "snapshot",
                  snapshotUnchanged: true,
                  configDigest: "digest-abc",
                  environment: { ...SERVER_CONFIG.environment, serverVersion: "0.0.1-test" },
                }),
              ],
            }),
          );
          const hydrated = yield* second.initialConfig;
          expect(hydrated.cwd).toBe(SERVER_CONFIG.cwd);
          expect(hydrated.environment.serverVersion).toBe("0.0.1-test");
        }),
      ),
  );

  it.effect(
    "hydrates snapshotUnchanged from disk cache on cold boot and falls back to serverGetConfig if evicted",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const digestStore = new Map([
            [TARGET.environmentId as string, savedDigest("cold-digest")],
          ]);
          const digestLayer = Layer.succeed(RpcSession.ServerConfigDigestCache, {
            getSync: (id) => digestStore.get(id),
            set: (id, digest) => {
              digestStore.set(id, digest);
            },
          });

          // Case 1: disk cache has ServerConfig -> hydrates without serverGetConfig.
          {
            const { factory, sockets } = yield* makeFactory(
              { compactProviders: true },
              SERVER_CONFIG,
            ).pipe(Effect.provide(digestLayer));
            const session = yield* factory.connect(PREPARED);
            const socket = yield* awaitSocket(sockets, 0);
            socket.open();
            const req = yield* awaitRequest(socket, 0);
            expect(req.payload).toMatchObject({ knownConfigDigest: "cold-digest" });
            socket.serverMessage(
              encodeJson({
                _tag: "Chunk",
                requestId: req.id,
                values: [
                  encodeServerConfigStreamWireEvent({
                    version: 1,
                    type: "snapshot",
                    snapshotUnchanged: true,
                    configDigest: "cold-digest",
                    environment: SERVER_CONFIG.environment,
                  }),
                ],
              }),
            );
            expect((yield* session.initialConfig).cwd).toBe(SERVER_CONFIG.cwd);
          }

          // Case 2: disk cache evicted -> automatically falls back to serverGetConfig.
          {
            const { factory, sockets } = yield* makeFactory({ compactProviders: true }).pipe(
              Effect.provide(digestLayer),
            );
            const session = yield* factory.connect(PREPARED);
            const socket = yield* awaitSocket(sockets, 0);
            socket.open();
            const subReq = yield* awaitRequest(socket, 0);
            expect(subReq.payload).toMatchObject({ knownConfigDigest: "cold-digest" });
            socket.serverMessage(
              encodeJson({
                _tag: "Chunk",
                requestId: subReq.id,
                values: [
                  encodeServerConfigStreamWireEvent({
                    version: 1,
                    type: "snapshot",
                    snapshotUnchanged: true,
                    configDigest: "cold-digest",
                    environment: SERVER_CONFIG.environment,
                  }),
                ],
              }),
            );
            const fallbackReq = yield* awaitRequest(socket, 1);
            expect(fallbackReq.tag).toBe(WS_METHODS.serverGetConfig);
            socket.serverMessage(
              encodeJson({
                _tag: "Exit",
                requestId: fallbackReq.id,
                exit: { _tag: "Success", value: ENCODED_SERVER_CONFIG },
              }),
            );
            expect((yield* session.initialConfig).cwd).toBe(SERVER_CONFIG.cwd);
          }
        }),
      ),
  );

  it.effect(
    "skips unchanged serverConfigDigest writes and avoids double-writing shared boot cursor stores",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          // Shared backing store (matches mobile boot-snapshot setup).
          let sharedDigest: string | undefined = savedDigest("d1");
          let digestWrites = 0;
          let cursorWrites = 0;
          const sharedLayer = Layer.merge(
            Layer.succeed(RpcSession.ServerConfigDigestCache, {
              getSync: () => sharedDigest,
              set: (_id, digest) => {
                digestWrites += 1;
                sharedDigest = digest;
              },
            }),
            Layer.succeed(Persistence.BootSyncCursorStore, {
              readSync: () =>
                sharedDigest === undefined ? undefined : { serverConfigDigest: sharedDigest },
              save: (_id, patch) =>
                Effect.sync(() => {
                  cursorWrites += 1;
                  if (patch.serverConfigDigest !== undefined) {
                    sharedDigest = patch.serverConfigDigest;
                  }
                }),
            }),
          );
          const { factory, sockets } = yield* makeFactory(
            { compactProviders: true },
            SERVER_CONFIG,
          ).pipe(Effect.provide(sharedLayer));
          const session = yield* factory.connect(PREPARED);
          const socket = yield* awaitSocket(sockets, 0);
          socket.open();
          const req = yield* awaitRequest(socket, 0);
          // Unchanged digest -> 0 writes.
          socket.serverMessage(
            encodeJson({
              _tag: "Chunk",
              requestId: req.id,
              values: [
                encodeServerConfigStreamWireEvent({
                  version: 1,
                  type: "snapshot",
                  snapshotUnchanged: true,
                  configDigest: "d1",
                  environment: SERVER_CONFIG.environment,
                }),
              ],
            }),
          );
          yield* session.initialConfig;
          expect(digestWrites).toBe(0);
          expect(cursorWrites).toBe(0);

          // Changed digest -> written once via digestCache, no mirror cursor write.
          socket.serverMessage(
            encodeJson({
              _tag: "Chunk",
              requestId: req.id,
              values: [
                encodeServerConfigStreamWireEvent({
                  version: 1,
                  type: "providerStatuses",
                  configDigest: "d2",
                  payload: { providers: [] },
                }),
              ],
            }),
          );
          yield* Effect.yieldNow;
          expect(digestWrites).toBe(1);
          expect(cursorWrites).toBe(0);
          expect(sharedDigest).toBe(savedDigest("d2"));

          // Repeat of same digest -> still 1 write total.
          socket.serverMessage(
            encodeJson({
              _tag: "Chunk",
              requestId: req.id,
              values: [
                encodeServerConfigStreamWireEvent({
                  version: 1,
                  type: "providerStatuses",
                  configDigest: "d2",
                  payload: { providers: [] },
                }),
              ],
            }),
          );
          yield* Effect.yieldNow;
          expect(digestWrites).toBe(1);
          expect(cursorWrites).toBe(0);
        }),
      ),
  );
});

it.effect("review: adopts the native boot:config subscription on cold launch", () =>
  Effect.gen(function* () {
    const options = {
      chatTabs: true,
      usageLimitSources: true,
      usageLimitsCommand: true,
      compactProviders: true,
    } as const;
    const bootId = "boot:config";
    const digest = "boot-digest";
    const digestLayer = Layer.succeed(RpcSession.ServerConfigDigestCache, {
      getSync: () => savedDigest(digest),
      set: () => {},
    });
    const { factory, sockets } = yield* makeFactory(
      { ...options, heldCatalogs: true },
      SERVER_CONFIG,
      [
        encodeJson({
          _tag: "Request",
          id: bootId,
          tag: WS_METHODS.subscribeServerConfig,
          payload: {
            ...options,
            reuseProviderCatalogs: true,
            reuseWorkspaceCatalogs: true,
            knownConfigDigest: digest,
          },
          headers: [],
        }),
      ],
    ).pipe(Effect.provide(digestLayer));
    const session = yield* factory.connect(PREPARED);
    const socket = yield* awaitSocket(sockets);
    socket.open();
    yield* Effect.yieldNow;
    const duplicate = socket.sent.map((message) => decodeJson(message)).filter(isRpcRequest);
    socket.serverMessage(
      encodeJson({
        _tag: "Chunk",
        requestId: duplicate[0]?.id ?? bootId,
        values: [
          encodeServerConfigStreamWireEvent({
            version: 1,
            type: "snapshot",
            snapshotUnchanged: true,
            configDigest: digest,
            environment: SERVER_CONFIG.environment,
          }),
        ],
      }),
    );
    yield* session.initialConfig;
    expect(socket.sent.map((message) => decodeJson(message)).filter(isRpcRequest)).toEqual([]);
    expect(socket.sent.map((message) => JSON.parse(message))).toContainEqual({
      _tag: "Ack",
      requestId: bootId,
    });
  }).pipe(Effect.scoped),
);

it.effect("review: sends the initial config request while cold config hydration is pending", () =>
  Effect.gen(function* () {
    const pending = yield* Deferred.make<Option.Option<ServerConfigType>>();
    const { factory, sockets } = yield* makeFactory(
      { compactProviders: true, heldCatalogs: true },
      undefined,
      undefined,
      () => Deferred.await(pending),
    ).pipe(
      Effect.provideService(RpcSession.ServerConfigDigestCache, {
        getSync: () => savedDigest("old-digest"),
        set: () => {},
      }),
    );
    yield* factory.connect(PREPARED).pipe(Effect.forkScoped);
    const socket = yield* awaitSocket(sockets);
    socket.open();
    const request = yield* awaitRequest(socket);
    expect(request.tag).toBe(WS_METHODS.subscribeServerConfig);
  }).pipe(Effect.scoped),
);

it.effect("does not apply an unchanged reply to settings replaced during the handshake", () =>
  Effect.gen(function* () {
    let digest = savedDigest("before");
    const { factory, sockets } = yield* makeFactory(
      { compactProviders: true },
      { ...SERVER_CONFIG, cwd: "/different" },
    );
    const session = yield* factory.connect(PREPARED).pipe(
      Effect.provideService(Persistence.BootSyncCursorStore, {
        readSync: () => ({ serverConfigDigest: digest }),
        save: () => Effect.void,
      }),
    );
    const socket = yield* awaitSocket(sockets);
    socket.open();
    const request = yield* awaitRequest(socket);
    expect(request.payload).toMatchObject({ knownConfigDigest: "before" });
    digest = savedDigest("after");
    yield* publishConfigEvents(socket, [
      {
        version: 1,
        type: "snapshot",
        snapshotUnchanged: true,
        configDigest: "before",
        environment: SERVER_CONFIG.environment,
      },
    ]);
    const fallback = yield* awaitRequest(socket, 1);
    expect(fallback.tag).toBe(WS_METHODS.serverGetConfig);
    socket.serverMessage(
      encodeJson({
        _tag: "Exit",
        requestId: fallback.id,
        exit: { _tag: "Success", value: ENCODED_SERVER_CONFIG },
      }),
    );
    expect((yield* session.initialConfig).cwd).toBe(SERVER_CONFIG.cwd);
    const replay = yield* session
      .subscribeServerConfig({ compactProviders: true })
      .pipe(Stream.runHead);
    expect(Option.getOrThrow(replay)).not.toHaveProperty("configDigest");
  }).pipe(Effect.scoped),
);

it.effect("review: hydrates an unchanged reply using a config saved during the handshake", () =>
  Effect.gen(function* () {
    let diskConfig = { ...SERVER_CONFIG, cwd: "/old" };
    const cachedAtDigest = { ...SERVER_CONFIG, cwd: "/new" };
    const { factory, sockets } = yield* makeFactory(
      { compactProviders: true, heldCatalogs: true },
      undefined,
      undefined,
      () => Effect.sync(() => Option.some(diskConfig)),
    ).pipe(
      Effect.provideService(RpcSession.ServerConfigDigestCache, {
        getSync: () => savedDigest("new-digest"),
        set: () => {},
      }),
    );
    const session = yield* factory.connect(PREPARED);
    const socket = yield* awaitSocket(sockets);
    diskConfig = cachedAtDigest;
    socket.open();
    const request = yield* awaitRequest(socket);
    socket.serverMessage(
      encodeJson({
        _tag: "Chunk",
        requestId: request.id,
        values: [
          encodeServerConfigStreamWireEvent({
            version: 1,
            type: "snapshot",
            snapshotUnchanged: true,
            configDigest: "new-digest",
            environment: SERVER_CONFIG.environment,
          }),
        ],
      }),
    );
    expect((yield* session.initialConfig).cwd).toBe("/new");
  }).pipe(Effect.scoped),
);

it.effect(
  "review: restores the boot digest after a competing route writes a different digest",
  () =>
    Effect.gen(function* () {
      let digest = "d1";
      const { factory, sockets } = yield* makeFactory({ compactProviders: true }).pipe(
        Effect.provideService(RpcSession.ServerConfigDigestCache, {
          getSync: () => digest,
          set: (_environmentId, next) => {
            digest = next;
          },
        }),
        Effect.provideService(Persistence.BootSyncCursorStore, {
          readSync: () => ({ serverConfigDigest: digest }),
          save: (_environmentId, patch) =>
            Effect.sync(() => {
              if (patch.serverConfigDigest !== undefined) digest = patch.serverConfigDigest;
            }),
        }),
      );
      const first = yield* factory.connect(PREPARED);
      const second = yield* factory.connect(PREPARED);
      for (const [index, cfg, configDigest, session] of [
        [1, { ...SERVER_CONFIG, cwd: "/other" }, "d2", second],
        [0, SERVER_CONFIG, "d1", first],
      ] as const) {
        const socket = yield* awaitSocket(sockets, index);
        socket.open();
        const request = yield* awaitRequest(socket);
        socket.serverMessage(
          encodeJson({
            _tag: "Chunk",
            requestId: request.id,
            values: [
              encodeServerConfigStreamWireEvent({
                version: 1,
                type: "snapshot",
                config: cfg,
                configDigest,
              }),
            ],
          }),
        );
        yield* session.initialConfig;
      }
      expect(digest).toBe(savedDigest("d1"));
    }).pipe(Effect.scoped),
);

it.effect(
  "closes a never-opened blackholed session immediately without waiting for the 1s RPC interrupt timeout",
  () =>
    Effect.gen(function* () {
      const { factory, sockets } = yield* makeFactory({});
      const sessionScope = yield* Scope.make();
      yield* factory.connect(PREPARED).pipe(Scope.provide(sessionScope));
      // Wait for the socket to be constructed, but never open or close it (blackholed route).
      yield* awaitSocket(sockets);
      yield* Effect.yieldNow;

      const closing = yield* Scope.close(sessionScope, Exit.void).pipe(Effect.forkChild);
      // Teardown must settle without advancing the clock by 1,000 ms.
      yield* TestClock.adjust("50 millis");
      expect(closing.pollUnsafe()).toBeDefined();
      yield* Fiber.join(closing);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
);

it.effect(
  "skips RPC interrupt writes when closing a session whose watchdog already marked it disconnected (S3)",
  () =>
    Effect.gen(function* () {
      const { factory, sockets } = yield* makeFactory({});
      const sessionScope = yield* Scope.make();
      const session = yield* factory.connect(PREPARED).pipe(Scope.provide(sessionScope));
      const socket = yield* awaitSocket(sockets);
      socket.open();
      yield* awaitRequest(socket);
      const closedFiber = yield* Effect.flip(session.closed).pipe(Effect.forkChild);

      // Drive the ping watchdog past its timeout so `disconnected` settles while the
      // underlying WebSocket is still open and `serverConfigSource` is still subscribed.
      for (let i = 0; i < 6; i += 1) {
        yield* TestClock.adjust("5 seconds");
        yield* Effect.yieldNow;
      }
      yield* Fiber.join(closedFiber);

      const interruptsBeforeClose = socket.sent.filter((frame) =>
        frame.includes('"Interrupt"'),
      ).length;
      yield* Scope.close(sessionScope, Exit.void);
      const interruptsAfterClose = socket.sent.filter((frame) =>
        frame.includes('"Interrupt"'),
      ).length;
      // No RPC Interrupt frame may be written once `disconnected` is already done.
      expect(interruptsAfterClose).toBe(interruptsBeforeClose);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
);

// The phone keeps the digest and the settings in two places, and the system closes it at any time.
it.effect.each(["before", "after"] as const)(
  "tells the server only of settings it has saved: closed %s they are",
  (closed) =>
    Effect.gen(function* () {
      const writes: Array<[string, string | undefined]> = [];
      const disk: { config: ServerConfigType | undefined; cursor: Persistence.BootSyncCursor } = {
        config: undefined,
        cursor: {},
      };
      const cursors = Persistence.BootSyncCursorStore.of({
        readSync: () => disk.cursor,
        save: (_id, patch) =>
          Effect.sync(() => {
            disk.cursor = { ...disk.cursor, ...patch };
          }),
      });
      const openApp = Effect.gen(function* () {
        const { factory, sockets } = yield* makeFactory(
          { compactProviders: true, heldCatalogs: true },
          undefined,
          undefined,
          () => Effect.sync(() => Option.fromUndefinedOr(disk.config)),
        );
        const session = yield* factory
          .connect(PREPARED)
          .pipe(Effect.provideService(Persistence.BootSyncCursorStore, cursors));
        const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: TARGET,
          state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
          session: yield* SubscriptionRef.make(Option.some(session)),
          prepared: yield* SubscriptionRef.make(Option.some(PREPARED)),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        });
        yield* makeEnvironmentServerConfigState({ compactProviders: true }).pipe(
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(Persistence.BootSyncCursorStore, cursors),
          Effect.provideService(
            Persistence.EnvironmentCacheStore,
            Persistence.EnvironmentCacheStore.of({
              loadShell: () => Effect.succeedNone,
              saveShell: () => Effect.void,
              loadThread: () => Effect.succeedNone,
              saveThread: () => Effect.void,
              removeThread: () => Effect.void,
              loadServerConfig: () => Effect.sync(() => Option.fromUndefinedOr(disk.config)),
              saveServerConfig: (_id, config, digest?: string) =>
                Effect.sync(() => {
                  writes.push([config.cwd, digest]);
                  disk.config = config;
                }),
              loadVcsRefs: () => Effect.succeedNone,
              saveVcsRefs: () => Effect.void,
              removeVcsRefs: () => Effect.void,
              clearVcsRefs: () => Effect.void,
              clear: () => Effect.void,
            }),
          ),
        );
        const socket = yield* awaitSocket(sockets);
        socket.open();
        return { session, socket, request: yield* awaitRequest(socket) };
      });
      const changed = { ...SERVER_CONFIG, cwd: "/changed" };
      const pass = (seconds: number) =>
        Effect.repeat(TestClock.adjust("100 millis"), { times: seconds * 10 - 1 });

      const first = yield* openApp;
      yield* publishConfigEvents(first.socket, [
        { version: 1, type: "snapshot", config: SERVER_CONFIG, configDigest: "d0" },
      ]);
      yield* pass(1);
      expect(disk.config?.cwd).toBe(SERVER_CONFIG.cwd);
      expect(disk.cursor.serverConfigDigest).toBe(savedDigest("d0"));
      expect(writes).toEqual([[SERVER_CONFIG.cwd, savedDigest("d0")]]);
      // Changed on the computer; written here up to ten seconds later.
      yield* publishConfigEvents(first.socket, [
        { version: 1, type: "snapshot", config: changed, configDigest: "d1" },
      ]);
      yield* pass(closed === "before" ? 1 : 11);
      expect(disk.config?.cwd).toBe(closed === "before" ? SERVER_CONFIG.cwd : "/changed");

      if (closed === "after") expect(writes.at(-1)).toEqual(["/changed", savedDigest("d1")]);
      const second = yield* openApp;
      const known = (second.request.payload as { readonly knownConfigDigest?: string })
        .knownConfigDigest;
      expect(known).toBe(closed === "before" ? undefined : "d1");
      yield* publishConfigEvents(second.socket, [
        known === "d1"
          ? {
              version: 1,
              type: "snapshot",
              snapshotUnchanged: true,
              configDigest: "d1",
              environment: SERVER_CONFIG.environment,
            }
          : { version: 1, type: "snapshot", config: changed, configDigest: "d1" },
      ]);
      expect((yield* second.session.initialConfig).cwd).toBe("/changed");
    }).pipe(Effect.scoped),
);

it.effect("replays the digest of the projected settings after a delta and a live-only update", () =>
  Effect.gen(function* () {
    const { factory, sockets } = yield* makeFactory({
      compactProviders: true,
      usageLimitSources: true,
    });
    const session = yield* factory.connect(PREPARED);
    const socket = yield* awaitSocket(sockets);
    socket.open();
    yield* publishConfigEvents(socket, [
      { version: 1, type: "snapshot", config: SERVER_CONFIG, configDigest: "first" },
    ]);
    yield* session.ready;
    const input = { compactProviders: true, usageLimitSources: true };
    const events = yield* Queue.unbounded<ServerConfigStreamEventType>();
    yield* session.subscribeServerConfig(input).pipe(
      Stream.runForEach((event) => Queue.offer(events, event)),
      Effect.forkChild,
    );
    expect(yield* Queue.take(events)).toMatchObject({ type: "snapshot", configDigest: "first" });
    yield* publishConfigEvents(socket, [
      {
        version: 1,
        type: "settingsUpdated",
        payload: { settings: DEFAULT_SERVER_SETTINGS },
        configDigest: "next",
      },
      SOURCE_EVENT,
    ]);
    expect(yield* Queue.take(events)).toMatchObject({
      type: "settingsUpdated",
      configDigest: "next",
    });
    expect(yield* Queue.take(events)).toMatchObject({ type: "usageLimitSourcesUpdated" });
    const replay = yield* session.subscribeServerConfig(input).pipe(Stream.runHead);
    expect(Option.getOrThrow(replay)).toMatchObject({ type: "snapshot", configDigest: "next" });
  }).pipe(Effect.scoped),
);
