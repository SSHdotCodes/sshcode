import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_V2_WS_METHODS,
  ServerConfig as ServerConfigSchema,
  type ServerConfig,
  WS_METHODS,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Random from "effect/Random";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient } from "effect/http";

import { RemoteEnvironmentAuthorization } from "../authorization/service.ts";
import { BearerConnectionProfile } from "../connection/catalog.ts";
import { Connectivity } from "../connection/connectivity.ts";
import * as Driver from "../connection/driver.ts";
import {
  BearerConnectionTarget,
  type NetworkStatus,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { makeNetworkTiming, NetworkTiming } from "../connection/networkTiming.ts";
import { ConnectionResolver } from "../connection/resolver.ts";
import { routeHttpBaseUrl } from "../connection/routes.ts";
import * as Supervisor from "../connection/supervisor.ts";
import {
  ConnectionTimings,
  MOBILE_CONNECTION_TIMINGS,
  WEB_CONNECTION_TIMINGS,
  type ConnectionTimingsShape,
} from "../connection/timings.ts";
import { ConnectionWakeups, type ConnectionWakeup } from "../connection/wakeups.ts";
import { EnvironmentCacheStore } from "../platform/persistence.ts";
import { RpcPermissionGuard, subscribeDynamic } from "./client.ts";
import { executeEnvironmentHttpRequest, layerRemoteHttpClient } from "./http.ts";
import * as RpcSession from "./session.ts";

/** TCP loss delays delivery for a retransmit; it does not silently drop application bytes. */
const link = (rttMs: number, kbitPerSecond: number, lossPercent: number) => {
  const chunk = new Uint8Array(8_000).fill(120);
  const chunks = 40;
  const interval = (chunk.length * 8) / kbitPerSecond;
  const packetsPerChunk = Math.ceil(chunk.length / 1_400);
  const lossesThrough = (index: number) =>
    Math.floor((index * packetsPerChunk * lossPercent) / 100);
  const body = Stream.range(1, chunks).pipe(
    Stream.mapEffect((index) =>
      Effect.sleep(interval + (lossesThrough(index) - lossesThrough(index - 1)) * rttMs).pipe(
        Effect.as(chunk),
      ),
    ),
  );
  return {
    body: Stream.concat(Stream.fromEffect(Effect.sleep(rttMs)).pipe(Stream.drain), body),
    bytes: chunks * chunk.length,
    durationMs: rttMs + interval * chunks + lossesThrough(chunks) * rttMs,
  };
};

describe("slow network HTTP transfers", () => {
  it.effect("preserves empty successful response bodies", () =>
    executeEnvironmentHttpRequest(
      "https://mac.test/empty",
      20_000,
      HttpClient.get("https://mac.test/empty").pipe(Effect.flatMap((response) => response.text)),
    ).pipe(
      Effect.provide(layerRemoteHttpClient(async () => new Response(null, { status: 204 }))),
      Effect.tap((text) =>
        Effect.sync(() => {
          expect(text).toBe("");
        }),
      ),
    ),
  );

  it.effect.each([
    [300, 200, 1],
    [900, 100, 3],
    [1_500, 50, 5],
  ] as const)(
    "finishes at %i ms RTT / %i kbit/s / %i percent loss without restarting",
    ([rtt, rate, loss]) =>
      Effect.gen(function* () {
        for (const previousTotalDeadline of [true, false]) {
          const network = link(rtt, rate, loss);
          const body = yield* Stream.toReadableStreamEffect(network.body);
          const requested = yield* Deferred.make<void>();
          let requests = 0;
          let elapsedMs = 0;
          const startedAt = yield* Clock.currentTimeMillis;
          const fetchFn: typeof fetch = async () => {
            requests++;
            return new Response(body);
          };
          const transfer = executeEnvironmentHttpRequest(
            "https://mac.test/snapshot",
            20_000,
            HttpClient.get("https://mac.test/snapshot").pipe(
              Effect.tap(() => Deferred.succeed(requested, undefined)),
              Effect.flatMap((response) => response.text),
            ),
          );
          // Reproduce the former total deadline on the identical byte stream.
          const request = (
            previousTotalDeadline
              ? transfer.pipe(
                  Effect.timeoutOrElse({
                    duration: 20_000,
                    orElse: () => Effect.fail("previous total deadline" as const),
                  }),
                )
              : transfer
          ).pipe(
            Effect.onExit(() =>
              Clock.currentTimeMillis.pipe(
                Effect.tap((now) =>
                  Effect.sync(() => {
                    elapsedMs = now - startedAt;
                  }),
                ),
              ),
            ),
            Effect.provide(layerRemoteHttpClient(fetchFn)),
          );
          const result = yield* request.pipe(Effect.result, Effect.forkChild);
          yield* Deferred.await(requested);
          yield* TestClock.adjust(network.durationMs + rtt + 1_000);
          const completed = yield* Fiber.join(result);
          const shouldFinish = !previousTotalDeadline || network.durationMs < 20_000;
          expect(completed._tag).toBe(shouldFinish ? "Success" : "Failure");
          if (completed._tag === "Success") expect(completed.success.length).toBe(network.bytes);
          expect(elapsedMs).toBe(shouldFinish ? network.durationMs : 20_000);
          expect(requests).toBe(1);
          yield* Effect.logInfo(
            JSON.stringify({
              rtt,
              rate,
              loss,
              bytes: network.bytes,
              policy: previousTotalDeadline ? "before" : "after",
              elapsedMs,
              outcome: completed._tag,
              requests,
            }),
          ).pipe(
            Effect.provideService(References.MinimumLogLevel, "Info"),
            Effect.provideService(Console.Console, Console.Console.defaultValue()),
          );
        }
      }).pipe(Effect.scoped),
  );

  it.effect("caps a continuously trickling HTTP body at five minutes", () =>
    Effect.gen(function* () {
      const requested = yield* Deferred.make<void>();
      const body = yield* Stream.toReadableStreamEffect(
        Stream.fromEffectRepeat(Effect.sleep("10 seconds").pipe(Effect.as(new Uint8Array([32])))),
      );
      const result = yield* executeEnvironmentHttpRequest(
        "https://mac.test/trickle",
        20_000,
        HttpClient.get("https://mac.test/trickle").pipe(
          Effect.tap(() => Deferred.succeed(requested, undefined)),
          Effect.flatMap((response) => response.text),
        ),
      ).pipe(
        Effect.provide(layerRemoteHttpClient(async () => new Response(body))),
        Effect.result,
        Effect.forkChild,
      );
      yield* Deferred.await(requested);
      yield* TestClock.adjust("299 seconds");
      expect(result.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 second");
      expect(result.pollUnsafe()).toBeDefined();
      if (result.pollUnsafe() !== undefined) {
        expect(yield* Fiber.join(result)).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "RemoteEnvironmentAuthTimeoutError", timeoutMs: 300_000 },
        });
      }
    }).pipe(Effect.scoped),
  );

  it.effect("still times out a body that stops delivering bytes", () =>
    Effect.gen(function* () {
      const body = yield* Stream.toReadableStreamEffect(
        Stream.concat(Stream.make(new Uint8Array([120])), Stream.never),
      );
      const requested = yield* Deferred.make<void>();
      const result = yield* executeEnvironmentHttpRequest(
        "https://mac.test/snapshot",
        20_000,
        HttpClient.get("https://mac.test/snapshot").pipe(
          Effect.tap(() => Deferred.succeed(requested, undefined)),
          Effect.flatMap((response) => response.text),
        ),
      ).pipe(
        Effect.provide(layerRemoteHttpClient(async () => new Response(body))),
        Effect.result,
        Effect.forkChild,
      );
      yield* Deferred.await(requested);
      yield* TestClock.adjust("21 seconds");
      expect(yield* Fiber.join(result)).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "RemoteEnvironmentAuthTimeoutError" },
      });
    }).pipe(Effect.scoped),
  );
});

const SLOW_WS_ENV_ID = EnvironmentId.make("slow-ws-env");
const encodeServerConfigSync = Schema.encodeSync(ServerConfigSchema);
const encodeServerConfig = Schema.encodeEffect(ServerConfigSchema);
const PHONE_TIMINGS: ConnectionTimingsShape = {
  ...MOBILE_CONNECTION_TIMINGS,
  freshConnectionMs: 1_000,
  silenceCheckMs: 8_000,
  redialAfterMs: 3_000,
};

const makeSlowConfig = (cwd = "/test"): ServerConfig => ({
  environment: {
    environmentId: SLOW_WS_ENV_ID,
    label: "Tower",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "0.0.0-test",
    orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
    capabilities: { connectionProbe: true, repositoryIdentity: true, usageLimitSources: true },
  },
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie"],
    sessionCookieName: "test",
  },
  cwd,
  keybindingsConfigPath: "/test/keys",
  keybindings: [],
  issues: [],
  providers: [],
  availableEditors: [],
  settings: DEFAULT_SERVER_SETTINGS,
  shellResumeCompletionMarker: true,
  threadResumeCompletionMarker: true,
  observability: {
    logsDirectoryPath: "/test",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpLogsEnabled: false,
    otlpMetricsEnabled: false,
  },
});

describe("slow network WebSocket streams", () => {
  it.effect.each([
    {
      label: "Mac 50 KB/s, 1.5 s delay, 32 KB pieces",
      timings: WEB_CONNECTION_TIMINGS,
      bandwidthBytesPerSec: 50_000,
      oneWayDelayMs: 1_500,
      chunkBytes: 32_000,
      totalChunks: 80,
      stallMs: 0,
    },
    {
      label: "Phone 25 KB/s, 2 s delay, 16 KB pieces, 3.5 s busy thread",
      timings: PHONE_TIMINGS,
      bandwidthBytesPerSec: 25_000,
      oneWayDelayMs: 2_000,
      chunkBytes: 16_000,
      totalChunks: 96,
      stallMs: 3_500,
    },
  ] as const)(
    "$label finishes multi-MB download without checking flicker or extra sockets",
    ({ timings, bandwidthBytesPerSec, oneWayDelayMs, chunkBytes, totalChunks, stallMs }) =>
      Effect.gen(function* () {
        const baseClock = yield* Clock.Clock;
        let skippedMs = 0;
        const nowMs = () => baseClock.currentTimeMillisUnsafe() + skippedMs;
        const wallNanos = () => baseClock.currentTimeNanosUnsafe() + BigInt(skippedMs) * 1_000_000n;
        const monoNanos = () =>
          baseClock.monotonicTimeNanosUnsafe() + BigInt(skippedMs) * 1_000_000n;
        const clock: Clock.Clock = {
          ...baseClock,
          currentTimeMillis: Effect.sync(nowMs),
          currentTimeMillisUnsafe: nowMs,
          currentTimeNanos: Effect.sync(wallNanos),
          currentTimeNanosUnsafe: wallNanos,
          monotonicTimeNanos: Effect.sync(monoNanos),
          monotonicTimeNanosUnsafe: monoNanos,
        };

        const network = yield* SubscriptionRef.make<NetworkStatus>("online");
        const wakes = yield* PubSub.unbounded<ConnectionWakeup>();
        const delayed: Array<{ at: number; run: () => void }> = [];
        const flush = () => {
          while (delayed.length > 0 && delayed[0]!.at <= nowMs()) {
            delayed.shift()!.run();
          }
        };
        const scheduleAt = (at: number, run: () => void) => {
          if (at <= nowMs()) {
            run();
            return;
          }
          delayed.push({ at, run });
          delayed.sort((a, b) => a.at - b.at);
        };

        let totalDials = 0;
        let openSockets = 0;
        let sendChunkOnLive: ((payload: string) => void) | undefined;
        let configReqId: string | undefined;

        const ctor: Socket.WebSocketConstructor["Service"] = () => {
          totalDials += 1;
          openSockets += 1;
          const listeners = new Map<string, Set<(ev: Socket.WebSocketEvent) => void>>();
          let open = false;
          let closed = false;
          let downQueueEnd = nowMs();

          const emit = (type: string, ev: Socket.WebSocketEvent) => {
            for (const fn of Array.from(listeners.get(type) ?? [])) fn(ev);
          };
          const sendDown = (payload: string) => {
            if (closed) return;
            const txMs =
              (new TextEncoder().encode(payload).byteLength / bandwidthBytesPerSec) * 1000;
            const start = Math.max(nowMs(), downQueueEnd);
            downQueueEnd = start + txMs;
            scheduleAt(downQueueEnd + oneWayDelayMs, () => {
              if (!closed)
                emit("message", { type: "message", data: payload } as Socket.WebSocketEvent);
            });
          };
          sendChunkOnLive = sendDown;

          scheduleAt(nowMs() + oneWayDelayMs, () => {
            if (closed) return;
            open = true;
            emit("open", { type: "open" } as Socket.WebSocketEvent);
          });

          return {
            get readyState() {
              return closed ? 3 : open ? 1 : 0;
            },
            addEventListener(type, listener, listenerOpts) {
              const set = listeners.get(type) ?? new Set();
              listeners.set(type, set);
              if (listenerOpts?.once) {
                const once = (ev: Socket.WebSocketEvent) => {
                  set.delete(once);
                  listener(ev);
                };
                set.add(once);
              } else {
                set.add(listener);
              }
            },
            removeEventListener(type, listener) {
              listeners.get(type)?.delete(listener);
            },
            send(data) {
              if (closed) return;
              const text =
                typeof data === "string" ? data : new TextDecoder().decode(data as Uint8Array);
              scheduleAt(nowMs() + oneWayDelayMs, () => {
                if (closed) return;
                const msg = JSON.parse(text) as { _tag: string; id?: string; tag?: string };
                if (msg._tag === "Ping") {
                  sendDown(JSON.stringify({ _tag: "Pong" }));
                } else if (msg._tag === "Request" && msg.tag === WS_METHODS.serverProbe) {
                  sendDown(
                    JSON.stringify({
                      _tag: "Exit",
                      requestId: msg.id,
                      exit: { _tag: "Success", value: {} },
                    }),
                  );
                } else if (msg._tag === "Request" && msg.tag === WS_METHODS.subscribeServerConfig) {
                  configReqId = msg.id;
                  const encoded = encodeServerConfigSync(makeSlowConfig());
                  sendDown(
                    JSON.stringify({
                      _tag: "Chunk",
                      requestId: msg.id,
                      values: [{ type: "snapshot", version: 1, config: encoded }],
                    }),
                  );
                }
              });
            },
            close() {
              if (closed) return;
              closed = true;
              openSockets -= 1;
            },
          };
        };

        const target = new BearerConnectionTarget({
          label: "Tower",
          environmentId: SLOW_WS_ENV_ID,
          connectionId: "direct",
        });
        const services = yield* Layer.build(
          Driver.layer.pipe(
            Layer.provide(RpcSession.layer({ usageLimitSources: true })),
            Layer.provideMerge(
              Layer.mergeAll(
                Layer.succeed(Clock.Clock, clock),
                Layer.succeed(Random.Random, {
                  nextDoubleUnsafe: () => 0.5,
                  nextIntUnsafe: () => 0,
                }),
                Layer.succeed(ConnectionTimings, timings),
                Layer.succeed(NetworkTiming, makeNetworkTiming()),
                Layer.succeed(Socket.WebSocketConstructor, ctor),
                Layer.succeed(ConnectionWakeups, { changes: Stream.fromPubSub(wakes) }),
                Layer.succeed(Connectivity, {
                  status: SubscriptionRef.get(network),
                  changes: SubscriptionRef.changes(network),
                }),
                Layer.succeed(ConnectionResolver, {
                  prepare: (entry) => {
                    const httpBaseUrl = routeHttpBaseUrl(entry)!;
                    return Effect.succeed({
                      label: "Tower",
                      environmentId: SLOW_WS_ENV_ID,
                      target: entry.target,
                      httpBaseUrl,
                      socketUrl: httpBaseUrl.replace("https:", "wss:") + "/ws",
                      httpAuthorization: null,
                    });
                  },
                  prepareForUpdate: () => Effect.die("unexpected"),
                }),
                Layer.mock(RemoteEnvironmentAuthorization)({}),
                layerRemoteHttpClient(async () =>
                  Response.json({
                    environmentId: SLOW_WS_ENV_ID,
                    label: "Tower",
                    platform: { os: "linux", arch: "x64" },
                    serverVersion: "0.0.0-test",
                    orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
                    capabilities: {
                      connectionProbe: true,
                      repositoryIdentity: true,
                      usageLimitSources: true,
                    },
                  }),
                ),
                Layer.succeed(EnvironmentCacheStore, {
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
                }),
                Layer.succeed(RpcPermissionGuard, { authorize: () => Effect.void }),
              ),
            ),
          ),
        );

        const scope = yield* Scope.make();
        const supervisor = yield* Supervisor.make(
          {
            target,
            profile: Option.some(
              new BearerConnectionProfile({
                label: "Tower",
                environmentId: SLOW_WS_ENV_ID,
                connectionId: "direct",
                httpBaseUrl: "https://direct.test",
                wsBaseUrl: "wss://direct.test",
              }),
            ),
            enabled: true,
          },
          { initiallyDesired: true },
        ).pipe(Effect.provide(services), Scope.provide(scope));

        const states: SupervisorConnectionState[] = [];
        yield* SubscriptionRef.changes(supervisor.state).pipe(
          Stream.runForEach((s) => Effect.sync(() => states.push(s))),
          Effect.forkIn(scope, { startImmediately: true }),
        );

        const advance = Effect.fnUntraced(function* (ms: number, step = 250) {
          let left = ms;
          while (left > 0) {
            const delta = Math.min(left, step);
            yield* TestClock.adjust(delta);
            flush();
            yield* Effect.yieldNow;
            left -= delta;
          }
        });

        yield* advance(10_000);
        expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connected");

        // Keep shell + thread subscriptions open alongside the server config stream.
        const shellSub = yield* subscribeDynamic(ORCHESTRATION_V2_WS_METHODS.subscribeShell, () =>
          Effect.succeed({}),
        ).pipe(
          Stream.runDrain,
          Effect.provideService(Supervisor.EnvironmentSupervisor, supervisor),
          Effect.provide(services),
          Effect.forkIn(scope, { startImmediately: true }),
        );
        const threadSub = yield* subscribeDynamic(ORCHESTRATION_V2_WS_METHODS.subscribeThread, () =>
          Effect.succeed({ threadId: "slow-thread" as never }),
        ).pipe(
          Stream.runDrain,
          Effect.provideService(Supervisor.EnvironmentSupervisor, supervisor),
          Effect.provide(services),
          Effect.forkIn(scope, { startImmediately: true }),
        );
        yield* advance(4_000);

        const statesBeforeTransfer = states.length;
        const encodedChunkConfig = yield* encodeServerConfig(
          makeSlowConfig(`/test/${"a".repeat(chunkBytes)}`),
        );
        const chunkPayload = JSON.stringify({
          _tag: "Chunk",
          requestId: configReqId,
          values: [
            {
              type: "snapshot",
              version: 1,
              config: encodedChunkConfig,
            },
          ],
        });
        // Queue multi-MB of complete Chunk frames down the throttled pipe so heartbeats wait behind them.
        for (let i = 0; i < totalChunks; i += 1) {
          sendChunkOnLive!(chunkPayload);
        }
        const totalDurationMs =
          Math.ceil(
            ((totalChunks * new TextEncoder().encode(chunkPayload).byteLength) /
              bandwidthBytesPerSec) *
              1000,
          ) +
          oneWayDelayMs * 2;
        const halfMs = Math.floor(totalDurationMs / 2);
        yield* advance(halfMs);
        if (stallMs > 0) {
          skippedMs += stallMs;
          flush();
          yield* TestClock.adjust(50);
          flush();
          yield* Effect.yieldNow;
        }
        yield* advance(totalDurationMs - halfMs);

        expect(states.slice(statesBeforeTransfer).some((s) => s.checking === true)).toBe(false);
        expect(totalDials).toBe(1);
        expect((yield* SubscriptionRef.get(supervisor.state)).generation).toBe(1);

        yield* Fiber.interrupt(shellSub);
        yield* Fiber.interrupt(threadSub);
        yield* Scope.close(scope, Exit.void);
        expect(openSockets).toBe(0);
      }).pipe(Effect.scoped),
  );
});
