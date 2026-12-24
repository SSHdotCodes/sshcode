/**
 * Security and correctness review 1 failing tests for E10a client entry points.
 */
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ServerConfig,
  type ServerConfig as ServerConfigType,
  WS_METHODS,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "@effect/vitest";
import { pseudoOrigin } from "@t3tools/shared/e2e/client/pseudoOrigin";
import { startE2eClient, type E2eWireSocket } from "@t3tools/shared/e2e/client/socket";
import type { EncryptedStream, RequestHead } from "@t3tools/shared/e2e/streams";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as TokenStore from "../authorization/tokenStore.ts";
import {
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
} from "../connection/catalog.ts";
import * as ConnectionCredentialStore from "../connection/credentialStore.ts";
import * as ConnectionDriver from "../connection/driver.ts";
import { watchDiscoveredCompatibility } from "../connection/layer.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  type NetworkStatus,
  RelayConnectionTarget,
} from "../connection/model.ts";
import * as ConnectionProfileStore from "../connection/profileStore.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as ConnectionResolver from "../connection/resolver.ts";
import { ConnectionTimings, DEFAULT_CONNECTION_TIMINGS } from "../connection/timings.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as RelayDiscovery from "../relay/discovery.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import * as RpcHttp from "../rpc/http.ts";
import * as RpcSession from "../rpc/session.ts";
import * as E2eClient from "./client.ts";
import { e2eConnectionError } from "./failures.ts";
import {
  FAKE_ENROLLED_AT,
  fakeMac,
  fakeMacPrimitives,
  memoryTrust,
  realClock,
} from "./fakeMac.test-fixtures.ts";
import { EnvironmentFetchError, makeEnvironmentFetch } from "./fetch.ts";
import { makeE2eSessionRegistry } from "./registry.ts";

const encoder = new TextEncoder();
const environmentId = EnvironmentId.make("review-mac");
const origin = pseudoOrigin(environmentId);

function manualClock() {
  let now = 0;
  const tasks = new Set<{ at: number; run: () => void }>();
  return {
    clock: {
      now: () => now,
      schedule: (delay: number, run: () => void) => {
        const task = { at: now + delay, run };
        tasks.add(task);
        return () => void tasks.delete(task);
      },
    },
    advance(ms: number) {
      now += ms;
      for (const task of [...tasks].sort((a, b) => a.at - b.at)) {
        if (task.at <= now) {
          tasks.delete(task);
          task.run();
        }
      }
    },
  };
}

interface SeenRequest {
  readonly head: RequestHead;
  readonly stream: EncryptedStream;
  readonly fin: boolean;
}

async function connectedFetch(
  respond: (request: SeenRequest) => void,
  options: { readonly clock?: ReturnType<typeof manualClock>["clock"] } = {},
) {
  const seen: SeenRequest[] = [];
  const mac = fakeMac({
    environmentId,
    onRequest: (head, stream, fin) => {
      const request = { head, stream, fin };
      seen.push(request);
      respond(request);
    },
  });
  const { trust } = memoryTrust();
  await mac.seedPin(trust);
  const registry = makeE2eSessionRegistry(options.clock ?? realClock);
  const fallback = vi.fn(async () => new Response("plain"));
  const environmentFetch = makeEnvironmentFetch({ sessions: registry, fetch: fallback });
  const clients: Array<ReturnType<typeof startE2eClient>> = [];
  const connect = () => {
    registry.connecting(environmentId);
    const client = startE2eClient({
      address: "https://studio.example.test",
      environmentId,
      primitives: fakeMacPrimitives,
      trust,
      clock: realClock,
      enrolledAt: () => FAKE_ENROLLED_AT,
      openSocket: mac.openSocket,
      orchestrationProtocol: 1,
      client: { surface: "web", appVersion: "test" },
      retryDelay: () => undefined,
      onEvent: (event) => {
        if (event.type === "open") registry.opened(environmentId, event.session);
        else if (event.type !== "rpc" && "stream" in event) registry.dispatch(environmentId, event);
      },
    });
    clients.push(client);
    void client.done.then((outcome) => {
      if (outcome.state !== "stopped") {
        registry.ended(environmentId, e2eConnectionError(outcome, "Studio") ?? undefined);
      }
    });
    return client;
  };
  return {
    mac,
    seen,
    registry,
    fallback,
    environmentFetch,
    connect,
    close: () => {
      for (const c of clients) c.close();
      mac.close();
    },
  };
}

describe("environmentFetch review 1", () => {
  it("refuses trailing-dot http:// and https:// .e2e.invalid. URLs without touching fallback fetch", async () => {
    // Attack/bug covered: trailing-dot FQDN bypasses pseudoOriginTarget and leaks to plaintext fetch.
    const f = await connectedFetch((req) => {
      void req.stream.respond({ s: 200 }, true);
    });
    try {
      f.connect();
      await expect(
        f.environmentFetch(`http://${new URL(origin).host}./api/secret`),
      ).rejects.toBeInstanceOf(EnvironmentFetchError);
      await expect(
        f.environmentFetch(`https://${new URL(origin).host}./api/secret`),
      ).rejects.toBeInstanceOf(EnvironmentFetchError);
      expect(f.fallback).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });

  it("strips disallowed response headers per §8.2 and A-E6.4", async () => {
    // Spec violated: §8.2 + A-E6.4 allow only 11 specific response headers; fetch.ts passes all.
    const f = await connectedFetch((req) => {
      void req.stream
        .respond({
          s: 200,
          h: [
            ["content-type", "text/plain"],
            ["content-security-policy", "sandbox"],
            ["x-content-type-options", "nosniff"],
            ["set-cookie", "session=evil; Path=/"],
            ["www-authenticate", "Bearer realm=evil"],
            ["x-disallowed", "leaked"],
          ],
        })
        .then(() => req.stream.writeBody(encoder.encode("ok"), true))
        .catch(() => undefined);
    });
    try {
      f.connect();
      const response = await f.environmentFetch(`${origin}/api/doc`);
      expect(response.headers.get("content-type")).toBe("text/plain");
      expect(response.headers.get("content-security-policy")).toBe("sandbox");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(response.headers.get("www-authenticate")).toBeNull();
      expect(response.headers.get("x-disallowed")).toBeNull();
      await response.text();
    } finally {
      f.close();
    }
  });

  it("rejects an invalid 1xx HTTP response status with EnvironmentFetchError (never uncaught RangeError)", async () => {
    // Bug covered: fetch.ts:248 calls `new Response(..., { status: res.s })` outside try/catch,
    // throwing a raw RangeError for status 100/101 and leaking watch/abort listeners and stream.
    const f = await connectedFetch((req) => {
      void req.stream.respond({ s: 100 }, true).catch(() => undefined);
    });
    try {
      f.connect();
      await expect(f.environmentFetch(`${origin}/api/status-100`)).rejects.toBeInstanceOf(
        EnvironmentFetchError,
      );
    } finally {
      f.close();
    }
  });

  it("aborting an in-flight request before RES_HEAD rejects with the AbortSignal reason, not EnvironmentFetchError", async () => {
    // Bug covered: streams.ts's abort listener and fetch.ts's stream.reset(1) synchronously emit
    // stream-end before fetch.ts calls fail(reason), masking AbortError as EnvironmentFetchError.
    let requestArrived!: () => void;
    const arrived = new Promise<void>((resolve) => {
      requestArrived = resolve;
    });
    const f = await connectedFetch(() => {
      requestArrived();
    });
    try {
      f.connect();
      const controller = new AbortController();
      const customReason = new DOMException("caller cancelled", "AbortError");
      const pending = f.environmentFetch(`${origin}/api/slow`, { signal: controller.signal });
      await arrived;
      controller.abort(customReason);
      await expect(pending).rejects.toBe(customReason);
    } finally {
      f.close();
    }
  });

  it("aborting while reading a response body rejects with the AbortSignal reason, not EnvironmentFetchError", async () => {
    // Bug covered: same ordering bug in onAbort / streams.ts after RES_HEAD has arrived.
    let bodyStream: EncryptedStream | undefined;
    let headSent!: () => void;
    const sent = new Promise<void>((resolve) => {
      headSent = resolve;
    });
    const f = await connectedFetch((req) => {
      bodyStream = req.stream;
      void req.stream.respond({ s: 200, h: [["content-type", "text/plain"]] }).then(() => {
        headSent();
      });
    });
    try {
      f.connect();
      const controller = new AbortController();
      const customReason = new DOMException("body cancelled", "AbortError");
      const response = await f.environmentFetch(`${origin}/api/stream`, {
        signal: controller.signal,
      });
      await sent;
      expect(bodyStream).toBeDefined();
      const reading = response.text();
      controller.abort(customReason);
      await expect(reading).rejects.toBe(customReason);
    } finally {
      f.close();
    }
  });

  it("removes the AbortSignal listener after a HEAD or 204 response resolves", async () => {
    // Bug covered: NULL_BODY_STATUS / HEAD creates responseBody = null, so unwatch() and
    // signal.removeEventListener("abort", onAbort) inside ReadableStream never execute.
    const f = await connectedFetch((req) => {
      void req.stream.respond({ s: 204 }, true);
    });
    try {
      f.connect();
      const controller = new AbortController();
      let added = 0;
      let removed = 0;
      const origAdd = controller.signal.addEventListener.bind(controller.signal);
      const origRemove = controller.signal.removeEventListener.bind(controller.signal);
      controller.signal.addEventListener = ((...args: Parameters<typeof origAdd>) => {
        if (args[0] === "abort") added++;
        return origAdd(...args);
      }) as typeof controller.signal.addEventListener;
      controller.signal.removeEventListener = ((...args: Parameters<typeof origRemove>) => {
        if (args[0] === "abort") removed++;
        return origRemove(...args);
      }) as typeof controller.signal.removeEventListener;

      const response = await f.environmentFetch(`${origin}/api/no-content`, {
        signal: controller.signal,
      });
      expect(response.status).toBe(204);
      expect(added).toBeGreaterThan(0);
      expect(removed).toBe(added);
    } finally {
      f.close();
    }
  });

  it("fails immediately when GET openStream rejects locally (REQ_HEAD > 16 KiB) instead of hanging 30s", async () => {
    // Bug covered: fetch.ts:109-111 turns every openStream error into SessionLost, making GET
    // call acquire({ after: handle }) and wait 30s for a new session that will never come.
    const timers = manualClock();
    const f = await connectedFetch((req) => void req.stream.respond({ s: 200 }, true), {
      clock: timers.clock,
    });
    try {
      f.connect();
      await f.mac.nextConnection(0).then((c) => c.opened);
      // Let the client process `ready` and mark the session open in the registry.
      await f.registry.acquire(new URL(origin).hostname.replace(".e2e.invalid", ""));
      const hugeUrl = `${origin}/api/ping?q=${"a".repeat(20_000)}`;
      const settled = vi.fn();
      const pending = f.environmentFetch(hugeUrl);
      void pending.then(settled, settled);
      await new Promise((resolve) => realClock.schedule(25, () => resolve(undefined)));
      expect(settled).toHaveBeenCalledTimes(1);
      await expect(pending).rejects.toBeInstanceOf(EnvironmentFetchError);
    } finally {
      f.close();
    }
  });

  it("registry.forget immediately fails pending acquire waiters instead of stranding them for 30s", async () => {
    // Bug covered: forget() calls set(found, { kind: "ended", error: undefined }) and deletes the
    // entry, but acquire()'s check() only rejects on ConnectionBlockedError, stranding waiters.
    const timers = manualClock();
    const registry = makeE2eSessionRegistry(timers.clock);
    registry.connecting(environmentId);
    const waiting = registry.acquire(new URL(origin).hostname.replace(".e2e.invalid", ""));
    const settled = vi.fn();
    void waiting.then(settled, settled);
    registry.forget(environmentId);
    await Promise.resolve();
    expect(settled).toHaveBeenCalledTimes(1);
    await expect(waiting).rejects.toThrow();
  });
});

// --- Connection pipeline & relay review 1 tests ----------------------------------------------

const SERVER_CONFIG: ServerConfigType = {
  environment: {
    environmentId,
    label: "Studio",
    platform: { os: "darwin", arch: "arm64" },
    serverVersion: "0.0.0-test",
    capabilities: { repositoryIdentity: true, connectionProbe: true },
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
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const ENCODED_CONFIG = Schema.encodeSync(ServerConfig)(SERVER_CONFIG);
const CONFIG_CHUNK = (id: unknown) =>
  encodeJson({
    _tag: "Chunk",
    requestId: id,
    values: [{ version: 1, type: "snapshot", config: ENCODED_CONFIG }],
  });
const isRequest = (value: unknown): value is { _tag: "Request"; id: unknown; tag: string } =>
  typeof value === "object" && value !== null && (value as { _tag?: unknown })._tag === "Request";

function makePipelineLayer(options: {
  readonly e2e: E2eClient.E2ePlatform;
  readonly relayHost?: string;
  readonly routeFallbackDelayMs?: number;
}) {
  return Effect.gen(function* () {
    const fetchFn = (async () =>
      new Response("unexpected", { status: 404 })) satisfies typeof fetch;
    const unexpected = () => Effect.die("unexpected relay call");
    const relay = ManagedRelay.ManagedRelayClient.of({
      relayUrl: "https://relay.example.test",
      listEnvironments: unexpected,
      listDevices: unexpected,
      createEnvironmentLinkChallenge: unexpected,
      linkEnvironment: unexpected,
      unlinkEnvironment: unexpected,
      getEnvironmentStatus: unexpected,
      connectEnvironment: unexpected,
      registerDevice: unexpected,
      unregisterDevice: unexpected,
      registerLiveActivity: unexpected,
      getAgentActivitySnapshot: unexpected,
      resetTokenCache: Effect.void,
    });
    const discoveryState =
      yield* SubscriptionRef.make<RelayDiscovery.RelayEnvironmentDiscoveryState>({
        ...RelayDiscovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
        environments: new Map(
          options.relayHost
            ? [
                [
                  environmentId,
                  {
                    environment: {
                      environmentId,
                      label: "Studio",
                      endpoint: {
                        httpBaseUrl: `https://${options.relayHost}`,
                        wsBaseUrl: `wss://${options.relayHost}`,
                        providerKind: "cloudflare_tunnel",
                      },
                      linkedAt: "2026-11-01T00:00:00.000Z",
                    },
                    availability: "online",
                    status: Option.none(),
                    error: Option.none(),
                  } as RelayDiscovery.RelayDiscoveredEnvironment,
                ],
              ]
            : [],
        ),
      });
    const layerBase = Layer.mergeAll(
      RpcHttp.layerRemoteHttpClient(fetchFn),
      Layer.succeed(ConnectionTimings, {
        ...DEFAULT_CONNECTION_TIMINGS,
        ...(options.routeFallbackDelayMs !== undefined
          ? { routeFallbackDelayMs: options.routeFallbackDelayMs }
          : {}),
      }),
      Layer.succeed(
        ManagedRelay.ManagedRelayDpopSigner,
        ManagedRelay.ManagedRelayDpopSigner.of({
          thumbprint: Effect.succeed("tp"),
          createProof: () => Effect.succeed("proof"),
        }),
      ),
      Layer.succeed(ManagedRelay.ManagedRelayClient, relay),
      Layer.succeed(ClientCapabilities.CloudSession, {
        identity: Effect.succeedSome({ accountId: "acc-1" }),
        clerkToken: Effect.succeed("clerk"),
      }),
      Layer.succeed(ClientCapabilities.RelayDeviceIdentity, { deviceId: Effect.succeedNone }),
      Layer.succeed(
        TokenStore.RemoteDpopAccessTokenStore,
        TokenStore.RemoteDpopAccessTokenStore.of({
          get: () => Effect.succeedNone,
          put: () => Effect.void,
          remove: () => Effect.void,
        }),
      ),
      Layer.succeed(
        ClientCapabilities.ClientPresentation,
        ClientCapabilities.ClientPresentation.of({
          metadata: { label: "Test", deviceType: "desktop", surface: "web" },
        }),
      ),
      Layer.succeed(
        ClientCapabilities.PrimaryEnvironmentAuth,
        ClientCapabilities.PrimaryEnvironmentAuth.of({ bearerToken: Effect.succeedNone }),
      ),
      Layer.succeed(
        ClientCapabilities.SshEnvironmentGateway,
        ClientCapabilities.SshEnvironmentGateway.of({
          provision: () => Effect.die("unused"),
          prepare: () => Effect.die("unused"),
          disconnect: () => Effect.void,
        }),
      ),
      Layer.succeed(
        ConnectionProfileStore.ConnectionProfileStore,
        ConnectionProfileStore.ConnectionProfileStore.of({
          get: () => Effect.succeedNone,
          put: () => Effect.void,
          remove: () => Effect.void,
        }),
      ),
      Layer.succeed(
        ConnectionCredentialStore.ConnectionCredentialStore,
        ConnectionCredentialStore.ConnectionCredentialStore.of({
          get: () => Effect.succeedNone,
          put: () => Effect.void,
          remove: () => Effect.void,
        }),
      ),
      Layer.succeed(Socket.WebSocketConstructor, () => {
        throw new Error("Unexpected plaintext WebSocket");
      }),
      E2eClient.layer(options.e2e, fetchFn),
      Layer.succeed(
        RelayDiscovery.RelayEnvironmentDiscovery,
        RelayDiscovery.RelayEnvironmentDiscovery.of({
          state: discoveryState,
          refresh: Effect.die("unexpected refresh"),
          address: (environmentId) =>
            SubscriptionRef.get(discoveryState).pipe(
              Effect.map(
                ({ environments }) =>
                  environments.get(environmentId)?.environment.endpoint.httpBaseUrl,
              ),
            ),
        }),
      ),
    );
    return ConnectionDriver.layer.pipe(
      Layer.provide(Layer.mergeAll(ConnectionResolver.layer, RpcSession.layer({}))),
      Layer.provideMerge(RemoteEnvironmentAuthorization.layer),
      Layer.provideMerge(layerBase),
    );
  });
}

describe("connection pipeline review 1", () => {
  it.live(
    "hedged multi-route connect: closing the losing LAN attempt after RELAY wins must not wipe out the live E2E session",
    () =>
      Effect.gen(function* () {
        // Bug covered: registry.ended() does not check which session handle ended. When route 0
        // (LAN) stalls past routeFallbackDelayMs and route 1 (RELAY) wins, closing route 0's scope
        // runs onEnd -> sessions.ended(environmentId, undefined), wiping the winning RELAY session!
        const mac = fakeMac({
          environmentId,
          onRequest: (head, stream) => {
            void stream
              .respond({ s: 200, h: [["content-type", "text/plain"]] })
              .then(() => stream.writeBody(encoder.encode(`ok:${head.p}`), true));
          },
        });
        const { trust } = memoryTrust();
        yield* Effect.promise(() => mac.seedPin(trust));
        const openSocket = (url: string): E2eWireSocket => {
          if (url.includes("stalled-lan")) {
            // Silently hangs until closed by connectOverRoutes's ensuring block.
            let onClose: (() => void) | undefined;
            return {
              listen: (events) => {
                onClose = events.close;
                return () => {
                  onClose = undefined;
                };
              },
              send: () => {},
              close: () => {
                queueMicrotask(() => onClose?.());
              },
            };
          }
          return mac.openSocket(url);
        };
        const layer = yield* makePipelineLayer({
          e2e: {
            trust,
            primitives: fakeMacPrimitives,
            enrolledAt: () => FAKE_ENROLLED_AT,
            openSocket,
            client: { surface: "web", appVersion: "test" },
            clock: realClock,
          },
          relayHost: "studio.tunnel.example.test",
          routeFallbackDelayMs: 50,
        });
        const lan: ConnectionRoute = {
          target: new BearerConnectionTarget({
            environmentId,
            label: "Studio",
            connectionId: "lan",
          }),
          profile: Option.some(
            new BearerConnectionProfile({
              connectionId: "lan",
              environmentId,
              label: "Studio",
              httpBaseUrl: "https://stalled-lan.example.test/",
              wsBaseUrl: "wss://stalled-lan.example.test/",
            }),
          ),
        };
        const relay: ConnectionRoute = {
          target: new RelayConnectionTarget({ environmentId, label: "Studio" }),
          profile: Option.none(),
        };
        const entry: ConnectionCatalogEntry = {
          target: lan.target,
          profile: lan.profile,
          alternateRoutes: [relay],
          enabled: true,
        };
        yield* Effect.gen(function* () {
          const driver = yield* ConnectionDriver.ConnectionDriver;
          const e2e = yield* E2eClient.E2eClient;
          const connectFiber = yield* driver
            .connect(entry, () => Effect.void)
            .pipe(Effect.forkChild);
          // Answer subscribeServerConfig on the winning RELAY connection.
          yield* Effect.promise(async () => {
            const conn = await mac.nextConnection(0);
            await conn.opened;
            for (let i = 0; i < 500; i++) {
              const req = conn.rpcSent
                .map((m) => decodeJson(m))
                .find((m) => isRequest(m) && m.tag === WS_METHODS.subscribeServerConfig);
              if (isRequest(req)) {
                await conn.serverMessage(CONFIG_CHUNK(req.id), false);
                return;
              }
              await new Promise((r) => realClock.schedule(2, () => r(undefined)));
            }
            throw new Error("No config request");
          });
          yield* Fiber.join(connectFiber);
          // Give the losing LAN socket's close microtask a moment to run onEnd.
          yield* Effect.sleep("50 millis");
          // Now environmentFetch on the live winning RELAY session MUST succeed immediately!
          const bodyText = yield* Effect.promise(async () => {
            const response = await e2e.fetch(`${origin}/api/after-hedge`, {
              signal: AbortSignal.timeout(500),
            });
            return response.text();
          });
          expect(bodyText).toBe("ok:/api/after-hedge");
        }).pipe(Effect.provide(layer), Effect.ensuring(Effect.sync(mac.close)));
      }).pipe(Effect.scoped),
  );

  it.live(
    "pinned on T3 Connect: a listed IPv4-mapped loopback address [::ffff:127.0.0.1] is refused, never dialed",
    () =>
      Effect.gen(function* () {
        // Attack covered: isLocalLoopbackHost misses IPv4-mapped IPv6 loopback `[::ffff:7f00:1]`,
        // so e2eRoute dials `wss://[::ffff:7f00:1]:3773/api/e2e/ws` instead of refusing it.
        const mac = fakeMac({ environmentId });
        const { trust } = memoryTrust();
        yield* Effect.promise(() => mac.seedPin(trust));
        const dialed: string[] = [];
        const layer = yield* makePipelineLayer({
          e2e: {
            trust,
            primitives: fakeMacPrimitives,
            enrolledAt: () => FAKE_ENROLLED_AT,
            openSocket: (url) => {
              dialed.push(url);
              return {
                listen: (events) => {
                  queueMicrotask(() => events.close());
                  return () => {};
                },
                send: () => {},
                close: () => {},
              };
            },
            client: { surface: "web", appVersion: "test" },
            clock: realClock,
          },
          relayHost: "[::ffff:127.0.0.1]:3773",
        });
        const entry: ConnectionCatalogEntry = {
          target: new RelayConnectionTarget({ environmentId, label: "Studio" }),
          profile: Option.none(),
          enabled: true,
        };
        const error = yield* Effect.gen(function* () {
          const driver = yield* ConnectionDriver.ConnectionDriver;
          return yield* driver.connect(entry, () => Effect.void).pipe(Effect.flip);
        }).pipe(Effect.provide(layer), Effect.ensuring(Effect.sync(mac.close)));
        expect(error).toBeInstanceOf(ConnectionBlockedError);
        expect(dialed).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.live(
    "pinned on T3 Connect: unauthenticated relay status descriptor must not mark a pinned environment unsupported",
    () =>
      Effect.gen(function* () {
        // Attack covered: watchDiscoveredCompatibility trusts unauthenticated relay status
        // descriptors even for pinned environments, letting the relay disable them as outdated.
        const mac = fakeMac({ environmentId });
        const { trust } = memoryTrust();
        yield* Effect.promise(() => mac.seedPin(trust));
        const compatibilityCalls: Array<ConnectionBlockedError | null> = [];
        const entry: ConnectionCatalogEntry = {
          target: new RelayConnectionTarget({ environmentId, label: "Studio" }),
          profile: Option.none(),
          enabled: true,
        };
        const entries = yield* SubscriptionRef.make<
          ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
        >(new Map([[environmentId, entry]]));
        const discoveryState =
          yield* SubscriptionRef.make<RelayDiscovery.RelayEnvironmentDiscoveryState>(
            RelayDiscovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
          );
        const networkStatus = yield* SubscriptionRef.make<NetworkStatus>("online");
        const layer = Layer.mergeAll(
          Layer.mock(EnvironmentRegistry.EnvironmentRegistry)({
            entries,
            networkStatus,
            platformSettled: yield* SubscriptionRef.make(true),
            setCompatibility: (_id, error) =>
              Effect.sync(() => {
                compatibilityCalls.push(error);
              }),
          }),
          Layer.succeed(
            RelayDiscovery.RelayEnvironmentDiscovery,
            RelayDiscovery.RelayEnvironmentDiscovery.of({
              state: discoveryState,
              refresh: Effect.void,
              address: (environmentId) =>
                SubscriptionRef.get(discoveryState).pipe(
                  Effect.map(
                    ({ environments }) =>
                      environments.get(environmentId)?.environment.endpoint.httpBaseUrl,
                  ),
                ),
            }),
          ),
          E2eClient.layer(
            {
              trust,
              primitives: fakeMacPrimitives,
              enrolledAt: () => FAKE_ENROLLED_AT,
              openSocket: mac.openSocket,
              client: { surface: "web", appVersion: "test" },
              clock: realClock,
            },
            async () => new Response(),
          ),
        );
        yield* Effect.gen(function* () {
          const fiber = yield* watchDiscoveredCompatibility().pipe(Effect.forkScoped);
          yield* Effect.sleep("20 millis");
          yield* SubscriptionRef.set(discoveryState, {
            ...RelayDiscovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
            environments: new Map([
              [
                environmentId,
                {
                  environment: {
                    environmentId,
                    label: "Studio",
                    endpoint: {
                      httpBaseUrl: "https://studio.tunnel.example.test",
                      wsBaseUrl: "wss://studio.tunnel.example.test",
                      providerKind: "cloudflare_tunnel",
                    },
                    linkedAt: "2026-11-01T00:00:00.000Z",
                  },
                  availability: "online",
                  status: Option.some({
                    environmentId,
                    status: "online",
                    checkedAt: "2026-11-29T00:00:00.000Z",
                    endpoint: {
                      httpBaseUrl: "https://studio.tunnel.example.test",
                      wsBaseUrl: "wss://studio.tunnel.example.test",
                      providerKind: "cloudflare_tunnel",
                    },
                    descriptor: {
                      environmentId,
                      label: "Studio",
                      platform: { os: "darwin", arch: "arm64" },
                      serverVersion: "0.0.1-spoofed",
                      orchestrationProtocolVersion: 0,
                      capabilities: { repositoryIdentity: true },
                    },
                  }),
                  error: Option.none(),
                } as RelayDiscovery.RelayDiscoveredEnvironment,
              ],
            ]),
          });
          yield* Effect.sleep("50 millis");
          yield* Fiber.interrupt(fiber);
          expect(compatibilityCalls).toEqual([]);
        }).pipe(Effect.provide(layer), Effect.ensuring(Effect.sync(mac.close)));
      }).pipe(Effect.scoped),
  );
});
