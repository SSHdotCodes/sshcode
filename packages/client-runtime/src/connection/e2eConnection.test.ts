/**
 * E10a: the connection pipeline (route check, resolver, RPC session) with and without the
 * E2E client. Negative tests: design-v3 §18 E10a and E8 rows as amended.
 */
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  ServerConfig,
  type ServerConfig as ServerConfigType,
  WS_METHODS,
} from "@t3tools/contracts";
import type { RelayEnvironmentConnectResponse } from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import type { E2eWireSocket } from "@t3tools/shared/e2e/client/socket";
import type { NoisePrimitives } from "@t3tools/shared/e2e/primitives";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as TokenStore from "../authorization/tokenStore.ts";
import * as E2eClient from "../e2e/client.ts";
import {
  fakeMac,
  fakeMacPrimitives,
  FAKE_ENROLLED_AT,
  memoryTrust,
  realClock,
} from "../e2e/fakeMac.test-fixtures.ts";
import { layerRecentEnvironmentDescriptors } from "../environment/descriptor.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import * as RelayDiscovery from "../relay/discovery.ts";
import * as RpcHttp from "../rpc/http.ts";
import * as RpcSession from "../rpc/session.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
} from "./catalog.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  displayBaseUrl,
  RelayConnectionTarget,
} from "./model.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import * as ConnectionResolver from "./resolver.ts";
import { ConnectionTimings, DEFAULT_CONNECTION_TIMINGS } from "./timings.ts";

const ENVIRONMENT_ID = EnvironmentId.make("studio-env");
const LABEL = "Studio";

const SERVER_CONFIG: ServerConfigType = {
  environment: {
    environmentId: ENVIRONMENT_ID,
    label: LABEL,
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

const DESCRIPTOR = {
  environmentId: ENVIRONMENT_ID,
  label: LABEL,
  platform: { os: "darwin", arch: "arm64" },
  serverVersion: "0.0.0-test",
  orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
  capabilities: { repositoryIdentity: true },
};

// --- Routes ------------------------------------------------------------------------------------

const bearerRoute = (
  id: string,
  host: string,
  authorization?: "t3-connect",
  environmentId: EnvironmentId = ENVIRONMENT_ID,
): ConnectionRoute => ({
  target: new BearerConnectionTarget({
    environmentId,
    label: LABEL,
    connectionId: id,
  }),
  profile: Option.some(
    new BearerConnectionProfile({
      connectionId: id,
      environmentId,
      label: LABEL,
      httpBaseUrl: `https://${host}/`,
      wsBaseUrl: `wss://${host}/`,
      ...(authorization ? { authorization } : {}),
    }),
  ),
});
const entryOf = (routes: ReadonlyArray<ConnectionRoute>): ConnectionCatalogEntry => ({
  target: routes[0]!.target,
  profile: routes[0]!.profile,
  ...(routes.length > 1 ? { alternateRoutes: routes.slice(1) } : {}),
  enabled: true,
});
const LAN = bearerRoute("lan", "studio.lan.example.test");
const TAILNET = bearerRoute("tailnet", "studio.tail0000.ts.net");
const RELAY: ConnectionRoute = {
  target: new RelayConnectionTarget({ environmentId: ENVIRONMENT_ID, label: LABEL }),
  profile: Option.none(),
};

// --- A plain environment: recorded HTTP and an answering WebSocket ----------------------------

class PlainWebSocket {
  readyState = 0;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();
  readonly url: string;
  constructor(url: string) {
    this.url = url;
    queueMicrotask(() => {
      this.readyState = 1;
      this.emit("open", { type: "open" });
    });
  }
  addEventListener(type: string, listener: (event: unknown) => void) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.get(type)?.delete(listener);
  }
  send(data: string) {
    this.sent.push(data);
    const message = decodeJson(data);
    if (isRequest(message) && message.tag === WS_METHODS.subscribeServerConfig) {
      queueMicrotask(() =>
        this.emit("message", { type: "message", data: CONFIG_CHUNK(message.id) }),
      );
    }
  }
  close(code = 1000) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", { type: "close", code, reason: "" });
  }
  private emit(type: string, event: unknown) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

interface FetchCall {
  readonly method: string;
  readonly url: string;
  readonly headers: ReadonlyArray<readonly [string, string]>;
  readonly body: string | null;
}

function recordingFetch() {
  const calls: FetchCall[] = [];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const headers: Array<[string, string]> = [];
    request.headers.forEach((value, name) => {
      if (!["traceparent", "tracestate", "b3"].includes(name)) headers.push([name, value]);
    });
    calls.push({
      method: request.method,
      url: request.url,
      headers: headers.sort(),
      body: request.body ? await request.text() : null,
    });
    if (request.url.includes("/.well-known/t3/environment")) return Response.json(DESCRIPTOR);
    if (request.url.includes("ticket")) {
      return Response.json({ ticket: "ticket-1", expiresAt: "2099-01-01T00:00:00.000Z" });
    }
    return new Response("unexpected", { status: 404 });
  }) satisfies typeof fetch;
  return { calls, fetchFn };
}

// --- Harness: the real driver, resolver, authorization service and RPC session ----------------

interface HarnessOptions {
  readonly e2e?: E2eClient.E2ePlatform;
  readonly messageCompression?: boolean;
  /** The relay environment list discovery already fetched: environment id → tunnel host. */
  readonly relayList?: ReadonlyArray<readonly [string, string]>;
}

/** The bootstrap credential `connectEnvironment` would mint; it must appear nowhere. */
const RELAY_CREDENTIAL = "relay-bootstrap-credential-7f3a";

const harness = Effect.fn("E2eConnectionTest.harness")(function* (options: HarnessOptions = {}) {
  const fetch = recordingFetch();
  const sockets: PlainWebSocket[] = [];
  const relayCalls = yield* Ref.make(0);
  const tokens = new Map<string, TokenStore.RemoteDpopAccessToken>([
    [
      ENVIRONMENT_ID,
      new TokenStore.RemoteDpopAccessToken({
        environmentId: ENVIRONMENT_ID,
        accountId: "account-1",
        label: LABEL,
        endpoint: {
          httpBaseUrl: "https://tunnel.example.test",
          wsBaseUrl: "wss://tunnel.example.test",
          providerKind: "cloudflare_tunnel",
        },
        accessToken: "cached-access-token",
        expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
        dpopThumbprint: "thumbprint-1",
      }),
    ],
  ]);
  const tokenRemovals: string[] = [];
  const unexpected = () => Effect.die("unexpected relay call");
  const relay = ManagedRelay.ManagedRelayClient.of({
    relayUrl: "https://relay.example.test",
    listEnvironments: unexpected,
    listDevices: unexpected,
    createEnvironmentLinkChallenge: unexpected,
    linkEnvironment: unexpected,
    unlinkEnvironment: unexpected,
    getEnvironmentStatus: unexpected,
    connectEnvironment: () =>
      Ref.update(relayCalls, (n) => n + 1).pipe(
        Effect.as({
          environmentId: ENVIRONMENT_ID,
          endpoint: {
            httpBaseUrl: "https://tunnel.example.test",
            wsBaseUrl: "wss://tunnel.example.test",
            providerKind: "cloudflare_tunnel",
          },
          credential: RELAY_CREDENTIAL,
          expiresAt: "2099-01-01T00:00:00.000Z",
        } satisfies RelayEnvironmentConnectResponse),
      ),
    registerDevice: unexpected,
    unregisterDevice: unexpected,
    registerLiveActivity: unexpected,
    getAgentActivitySnapshot: unexpected,
    resetTokenCache: Effect.void,
  });
  const credentials = new Map([
    ["lan", new BearerConnectionCredential({ token: "bearer-lan" })],
    ["tailnet", new BearerConnectionCredential({ token: "bearer-tailnet" })],
  ]);
  const layerHttp = RpcHttp.layerRemoteHttpClient(fetch.fetchFn);
  const layerBase = Layer.mergeAll(
    layerHttp,
    layerRecentEnvironmentDescriptors,
    Layer.succeed(ConnectionTimings, DEFAULT_CONNECTION_TIMINGS),
    Layer.succeed(
      ManagedRelay.ManagedRelayDpopSigner,
      ManagedRelay.ManagedRelayDpopSigner.of({
        thumbprint: Effect.succeed("thumbprint-1"),
        createProof: (proof) => Effect.succeed(`proof:${proof.url}`),
      }),
    ),
    Layer.succeed(ManagedRelay.ManagedRelayClient, relay),
    Layer.succeed(ClientCapabilities.CloudSession, {
      identity: Effect.succeedSome({ accountId: "account-1" }),
      clerkToken: Effect.succeed("clerk-session"),
    }),
    Layer.succeed(ClientCapabilities.RelayDeviceIdentity, { deviceId: Effect.succeedNone }),
    Layer.succeed(
      TokenStore.RemoteDpopAccessTokenStore,
      TokenStore.RemoteDpopAccessTokenStore.of({
        get: (id) => Effect.succeed(Option.fromUndefinedOr(tokens.get(id))),
        put: (token) => Effect.sync(() => void tokens.set(token.environmentId, token)),
        remove: (id) =>
          Effect.sync(() => {
            tokenRemovals.push(id);
            tokens.delete(id);
          }),
      }),
    ),
    Layer.succeed(
      ClientCapabilities.ClientPresentation,
      ClientCapabilities.ClientPresentation.of({
        metadata: { label: "Test Client", deviceType: "desktop", surface: "web" },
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
        get: (id) => Effect.succeed(Option.fromUndefinedOr(credentials.get(id))),
        put: () => Effect.void,
        remove: () => Effect.void,
      }),
    ),
    Layer.succeed(Socket.WebSocketConstructor, (url) => {
      const socket = new PlainWebSocket(url);
      sockets.push(socket);
      return socket as unknown as globalThis.WebSocket;
    }),
    options.e2e ? E2eClient.layer(options.e2e, fetch.fetchFn) : Layer.empty,
    options.relayList ? discoveryOf(yield* relayListState(options.relayList)) : Layer.empty,
  );
  const layer = ConnectionDriver.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ConnectionResolver.layer,
        RpcSession.layer({ messageCompression: options.messageCompression ?? false }),
      ),
    ),
    Layer.provideMerge(RemoteEnvironmentAuthorization.layer),
    Layer.provideMerge(layerBase),
  );
  return { layer, fetch, sockets, relayCalls, tokens, tokenRemovals };
});

const relayListState = (list: ReadonlyArray<readonly [string, string]>) =>
  SubscriptionRef.make<RelayDiscovery.RelayEnvironmentDiscoveryState>({
    ...RelayDiscovery.EMPTY_RELAY_ENVIRONMENT_DISCOVERY_STATE,
    environments: new Map(
      list.map(([environmentId, host]) => [
        environmentId,
        {
          environment: {
            environmentId,
            label: LABEL,
            endpoint: {
              httpBaseUrl: `https://${host}`,
              wsBaseUrl: `wss://${host}`,
              providerKind: "cloudflare_tunnel",
            },
            linkedAt: "2026-11-01T00:00:00.000Z",
          },
          availability: "online",
          status: Option.none(),
          error: Option.none(),
        } as RelayDiscovery.RelayDiscoveredEnvironment,
      ]),
    ),
  });
const discoveryOf = (
  state: SubscriptionRef.SubscriptionRef<RelayDiscovery.RelayEnvironmentDiscoveryState>,
) =>
  Layer.succeed(
    RelayDiscovery.RelayEnvironmentDiscovery,
    RelayDiscovery.RelayEnvironmentDiscovery.of({
      state,
      refresh: Effect.die("unexpected relay list refresh"),
    }),
  );

const connect = (h: Effect.Success<ReturnType<typeof harness>>, entry: ConnectionCatalogEntry) =>
  Effect.gen(function* () {
    const driver = yield* ConnectionDriver.ConnectionDriver;
    return yield* driver.connect(entry, () => Effect.void);
  }).pipe(Effect.provide(h.layer));

/** An E2E platform on the fake Mac; `primitives` can be slowed down. */
function platform(
  mac: ReturnType<typeof fakeMac>,
  trust: ReturnType<typeof memoryTrust>["trust"],
  options: {
    readonly primitives?: NoisePrimitives;
    readonly openSocket?: (url: string) => E2eWireSocket;
  } = {},
): E2eClient.E2ePlatform {
  return {
    trust,
    primitives: options.primitives ?? fakeMacPrimitives,
    enrolledAt: () => FAKE_ENROLLED_AT,
    openSocket: options.openSocket ?? mac.openSocket,
    client: { surface: "web", appVersion: "test" },
    clock: realClock,
  };
}

/** Answers the session's config subscription over the fake Mac (deflated: record-layer DEFLATE). */
const answerConfig = (mac: ReturnType<typeof fakeMac>, index = 0) =>
  Effect.promise(async () => {
    const connection = await mac.nextConnection(index);
    await connection.opened;
    for (let attempt = 0; attempt < 1000; attempt++) {
      const request = connection.rpcSent
        .map((message) => decodeJson(message))
        .find((message) => isRequest(message) && message.tag === WS_METHODS.subscribeServerConfig);
      if (isRequest(request)) {
        await connection.serverMessage(CONFIG_CHUNK(request.id), true);
        return connection;
      }
      await new Promise((resolve) => queueMicrotask(() => resolve(undefined)));
      await Promise.resolve();
      if (attempt % 50 === 49)
        await new Promise((resolve) => realClock.schedule(1, () => resolve(undefined)));
    }
    throw new Error("No config subscription arrived");
  });

function recordLogs(logs: Array<unknown>) {
  return Logger.layer([Logger.make(({ message }) => void logs.push(message))], {
    mergeWithExisting: false,
  });
}

/** Trace ids are random and RPC ids count per process; everything else must match byte for byte. */
function stable(frame: string): string {
  return frame
    .replace(/"(traceId|spanId)":"[0-9a-f]+"/g, '"$1":"-"')
    .replace(/"(id|requestId)":\d+/g, '"$1":"-"');
}

// --- Tests ----------------------------------------------------------------------------------------

describe("E2E connection pipeline", () => {
  it.live(
    "dark: with no pin stored, the E2E client changes nothing on the wire (HTTP and WebSocket bytes)",
    () =>
      Effect.gen(function* () {
        // Bug covered: a client that probes, re-routes or re-encodes anything for environments
        // that were never enrolled (every install today).
        const run = (withE2e: boolean, entry: ConnectionCatalogEntry) =>
          Effect.gen(function* () {
            const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
            const { trust } = memoryTrust();
            const h = yield* harness({
              messageCompression: true,
              relayList: [[ENVIRONMENT_ID, "tunnel.example.test"]],
              ...(withE2e ? { e2e: platform(mac, trust) } : {}),
            });
            const lease = yield* connect(h, entry);
            expect(lease.prepared.e2e).toBeUndefined();
            expect(displayBaseUrl(lease.prepared)).toBe(lease.prepared.httpBaseUrl);
            expect(mac.connections).toHaveLength(0);
            mac.close();
            return {
              http: h.fetch.calls,
              relayCalls: yield* Ref.get(h.relayCalls),
              sockets: h.sockets.map((socket) => ({
                url: socket.url,
                sent: socket.sent.map(stable),
              })),
            };
          }).pipe(Effect.scoped);
        // Direct routes, and T3 Connect (whose list the resolver now reads for pinned routes).
        for (const entry of [entryOf([LAN, TAILNET]), entryOf([RELAY])]) {
          const without = yield* run(false, entry);
          const withE2e = yield* run(true, entry);
          expect(without.http.length).toBeGreaterThan(0);
          expect(without.sockets).toHaveLength(1);
          expect(withE2e).toEqual(without);
        }
      }),
  );

  it.live(
    "pinned: only /api/e2e/ws reaches the real address; requests use the pseudo-origin; RPC is plain JSON",
    () =>
      Effect.gen(function* () {
        // Bugs covered: a descriptor probe, ticket or credential sent in plaintext to a pinned
        // environment; the compression query or inflating serializer on the encrypted socket.
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
        const { trust } = memoryTrust();
        yield* Effect.promise(() => mac.seedPin(trust));
        const h = yield* harness({ e2e: platform(mac, trust), messageCompression: true });
        const fiber = yield* connect(h, entryOf([LAN, TAILNET])).pipe(Effect.forkChild);
        yield* answerConfig(mac);
        const lease = yield* Fiber.join(fiber);
        expect(lease.prepared).toMatchObject({
          e2e: true,
          httpBaseUrl: "https://studio-env.e2e.invalid",
          displayBaseUrl: "https://studio.lan.example.test/",
          httpAuthorization: null,
        });
        expect(mac.connections.map((connection) => connection.url)).toEqual([
          "wss://studio.lan.example.test/api/e2e/ws",
        ]);
        expect(h.fetch.calls).toEqual([]);
        expect(h.sockets).toEqual([]);
        expect(yield* Ref.get(h.relayCalls)).toBe(0);
        // The session's `pinned` went once, after ready.
        expect(mac.connections[0]!.controls).toEqual([{ t: "pinned", deviceId: "fake-device" }]);
        mac.close();
      }).pipe(Effect.scoped),
  );

  it.live(
    "pinned on T3 Connect: the address comes from the relay list; no connectEnvironment, no credential",
    () =>
      Effect.gen(function* () {
        // Attack covered: a client that exchanges a relay bootstrap credential for a pinned
        // environment, or carries it to the tunnel, a store or a log (A-E10a ruling 1).
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
        const { trust, items } = memoryTrust();
        yield* Effect.promise(() => mac.seedPin(trust));
        const tokensBefore = new Map(items);
        const logs: unknown[] = [];
        const h = yield* harness({
          e2e: platform(mac, trust),
          relayList: [[ENVIRONMENT_ID, "studio.tunnel.example.test"]],
        });
        const storedToken = h.tokens.get(ENVIRONMENT_ID);
        const fiber = yield* connect(h, entryOf([RELAY])).pipe(
          Effect.provide(recordLogs(logs)),
          Effect.forkChild,
        );
        const connection = yield* answerConfig(mac);
        const lease = yield* Fiber.join(fiber);
        expect(lease.prepared).toMatchObject({
          e2e: true,
          httpBaseUrl: "https://studio-env.e2e.invalid",
          displayBaseUrl: "https://studio.tunnel.example.test",
          httpAuthorization: null,
        });
        expect(mac.connections.map((c) => c.url)).toEqual([
          "wss://studio.tunnel.example.test/api/e2e/ws",
        ]);
        expect(yield* Ref.get(h.relayCalls)).toBe(0);
        expect(h.fetch.calls).toEqual([]);
        expect(h.sockets).toEqual([]);
        // Nothing stored changed, and the credential is nowhere the client could have put it.
        expect(h.tokens.get(ENVIRONMENT_ID)).toBe(storedToken);
        expect(h.tokenRemovals).toEqual([]);
        expect(new Map(items)).toEqual(tokensBefore);
        const seen = JSON.stringify({
          logs,
          rpc: connection.rpcSent,
          controls: connection.controls,
          items: [...items],
          tokens: [...h.tokens],
        });
        expect(seen).not.toContain(RELAY_CREDENTIAL);
        mac.close();
      }).pipe(Effect.scoped),
  );

  it.live("pinned on T3 Connect: a relay list naming another host only fails the handshake", () =>
    Effect.gen(function* () {
      // Attack covered: a relay that routes a pinned environment to a host it controls. The
      // impostor answers with a different static key; the client refuses before sending anything.
      const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
      const impostor = fakeMac({ environmentId: ENVIRONMENT_ID });
      const { trust } = memoryTrust();
      yield* Effect.promise(() => mac.seedPin(trust));
      const h = yield* harness({
        e2e: platform(mac, trust, {
          openSocket: (url) =>
            url.includes("relay-owned") ? impostor.openSocket(url) : mac.openSocket(url),
        }),
        relayList: [[ENVIRONMENT_ID, "relay-owned.example.test"]],
      });
      const error = yield* connect(h, entryOf([RELAY])).pipe(Effect.flip);
      expect(error).toBeInstanceOf(ConnectionBlockedError);
      expect(error).not.toMatchObject({ reason: "authentication" });
      expect(impostor.connections.map((c) => c.url)).toEqual([
        "wss://relay-owned.example.test/api/e2e/ws",
      ]);
      expect(impostor.connections[0]!.rpcSent).toEqual([]);
      expect(impostor.connections[0]!.controls).toEqual([]);
      expect(mac.connections).toEqual([]);
      expect(yield* Ref.get(h.relayCalls)).toBe(0);
      expect(h.fetch.calls).toEqual([]);
      expect(h.sockets).toEqual([]);
      expect(h.tokenRemovals).toEqual([]);
      mac.close();
      impostor.close();
    }).pipe(Effect.scoped),
  );

  it.live("pinned on T3 Connect, not in the relay list or no list: nothing is sent anywhere", () =>
    Effect.gen(function* () {
      // Bug covered: falling back to connectEnvironment (a credential exchange) or to the
      // plaintext relay path when the list has no address for a pinned environment.
      for (const relayList of [[], undefined] as const) {
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
        const { trust } = memoryTrust();
        yield* Effect.promise(() => mac.seedPin(trust));
        const h = yield* harness({
          e2e: platform(mac, trust),
          ...(relayList ? { relayList } : {}),
        });
        const error = yield* connect(h, entryOf([RELAY])).pipe(Effect.flip);
        expect(error).toBeInstanceOf(relayList ? ConnectionTransientError : ConnectionBlockedError);
        expect(yield* Ref.get(h.relayCalls)).toBe(0);
        expect(h.fetch.calls).toEqual([]);
        expect(h.sockets).toEqual([]);
        expect(mac.connections).toEqual([]);
        mac.close();
      }
    }).pipe(Effect.scoped),
  );

  it.live("pinned on T3 Connect: a listed loopback address is refused, never plaintext", () =>
    Effect.gen(function* () {
      // Attack covered: a relay naming a loopback host so the pinned route falls to "plain",
      // which over T3 Connect is the credential exchange.
      const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
      const { trust } = memoryTrust();
      yield* Effect.promise(() => mac.seedPin(trust));
      const h = yield* harness({
        e2e: platform(mac, trust),
        relayList: [[ENVIRONMENT_ID, "127.0.0.1:3773"]],
      });
      const error = yield* connect(h, entryOf([RELAY])).pipe(Effect.flip);
      expect(error).toBeInstanceOf(ConnectionBlockedError);
      expect(yield* Ref.get(h.relayCalls)).toBe(0);
      expect(h.fetch.calls).toEqual([]);
      expect(h.sockets).toEqual([]);
      expect(mac.connections).toEqual([]);
      mac.close();
    }).pipe(Effect.scoped),
  );

  it.live(
    "outer failures on the encrypted path never reach the token removal (authorization/service.ts:297)",
    () =>
      Effect.gen(function* () {
        // Attack covered: a relay that answers the upgrade with 401/404/426 or closes with an
        // auth-looking code to make the client drop its stored credential (§5.6, §13.4).
        // An auth-looking close code (1008, 4001) is not a separate case: the E2E wire
        // (`wireFromWebSocket`) carries no close code at all, so it is "close-before-open".
        type Outer = "error-before-open" | "close-before-open" | "drop-after-m1";
        for (const outer of [
          "error-before-open",
          "close-before-open",
          "drop-after-m1",
        ] satisfies ReadonlyArray<Outer>) {
          const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
          const { trust, items } = memoryTrust();
          yield* Effect.promise(() => mac.seedPin(trust));
          const stored = new Map(items);
          const openSocket = (url: string): E2eWireSocket => {
            if (outer === "drop-after-m1") {
              const wire = mac.openSocket(url);
              return {
                ...wire,
                send: (bytes) => {
                  wire.send(bytes);
                  wire.close();
                },
              };
            }
            return {
              listen: (events) => {
                queueMicrotask(() => {
                  // Browsers report an HTTP status on the upgrade as error then close.
                  if (outer === "error-before-open") events.error();
                  events.close();
                });
                return () => {};
              },
              send: () => {},
              close: () => {},
            };
          };
          const h = yield* harness({ e2e: platform(mac, trust, { openSocket }) });
          // A T3 Connect-authorized direct route: the plaintext path would use the DPoP token.
          const exit = yield* connect(
            h,
            entryOf([bearerRoute("lan", "studio.lan.example.test", "t3-connect")]),
          ).pipe(Effect.exit);
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit))
            expect(JSON.stringify(exit.cause)).toContain("ConnectionTransientError");
          expect(h.tokenRemovals).toEqual([]);
          expect(h.tokens.has(ENVIRONMENT_ID)).toBe(true);
          expect(yield* Ref.get(h.relayCalls)).toBe(0);
          expect(h.fetch.calls).toEqual([]);
          expect(new Map(items)).toEqual(stored);
          mac.close();
        }
      }).pipe(Effect.scoped),
    60_000,
  );

  it.live(
    "label collision: a second environment id with the same label is refused, nothing sent",
    () =>
      Effect.gen(function* () {
        // Attack covered: an environment whose id lowercases to another's label would share its
        // pseudo-origin, so requests meant for one Mac could ride the other's session (ruling 3).
        const OTHER_ID = EnvironmentId.make("STUDIO-ENV");
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
        const other = fakeMac({ environmentId: OTHER_ID });
        const { trust } = memoryTrust();
        yield* Effect.promise(() => mac.seedPin(trust));
        yield* Effect.promise(() => other.seedPin(trust));
        const h = yield* harness({
          e2e: platform(mac, trust, {
            openSocket: (url) =>
              url.includes("other") ? other.openSocket(url) : mac.openSocket(url),
          }),
        });
        const { second } = yield* Effect.gen(function* () {
          const driver = yield* ConnectionDriver.ConnectionDriver;
          const fiber = yield* driver
            .connect(entryOf([LAN]), () => Effect.void)
            .pipe(Effect.forkChild);
          yield* answerConfig(mac);
          yield* Fiber.join(fiber);
          const second = yield* driver
            .connect(
              entryOf([bearerRoute("other", "other.lan.example.test", undefined, OTHER_ID)]),
              () => Effect.void,
            )
            .pipe(Effect.flip);
          return { second };
        }).pipe(Effect.provide(h.layer));
        expect(second).toBeInstanceOf(ConnectionBlockedError);
        expect(second).toMatchObject({ reason: "configuration" });
        expect(other.connections).toEqual([]);
        expect(mac.connections).toHaveLength(1);
        expect(h.fetch.calls).toEqual([]);
        expect(h.sockets).toEqual([]);
        mac.close();
        other.close();
      }).pipe(Effect.scoped),
  );

  it.live("device-unknown: blocked with the §5.6 words, never an authentication error", () =>
    Effect.gen(function* () {
      const mac = fakeMac({ environmentId: ENVIRONMENT_ID, refuse: "device-unknown" });
      const { trust } = memoryTrust();
      yield* Effect.promise(() => mac.seedPin(trust));
      const h = yield* harness({ e2e: platform(mac, trust) });
      const error = yield* connect(h, entryOf([LAN])).pipe(Effect.flip);
      expect(error).toBeInstanceOf(ConnectionBlockedError);
      expect(error).toMatchObject({
        reason: "configuration",
        detail: "Studio doesn't know this device. Scan the Mac's code to add it.",
      });
      // The pin stays: an authenticated device-unknown keeps C and the pin (§5.6).
      expect(yield* Effect.promise(() => trust.readPin(ENVIRONMENT_ID))).toBeDefined();
      mac.close();
    }).pipe(Effect.scoped),
  );

  it.live("watchdog: a ciphertext record moves receivedAt before its slow decrypt finishes", () =>
    Effect.gen(function* () {
      const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
      const { trust } = memoryTrust();
      yield* Effect.promise(() => mac.seedPin(trust));
      let hold: Promise<void> | undefined;
      let release = () => {};
      const slow: NoisePrimitives = {
        ...fakeMacPrimitives,
        importAeadKey: async (raw) => {
          const key = await fakeMacPrimitives.importAeadKey(raw);
          return {
            ...key,
            open: async (nonce, aad, input) => {
              if (hold) await hold;
              return key.open(nonce, aad, input);
            },
          };
        },
      };
      const h = yield* harness({ e2e: platform(mac, trust, { primitives: slow }) });
      const fiber = yield* connect(h, entryOf([LAN])).pipe(Effect.forkChild);
      const connection = yield* answerConfig(mac);
      const lease = yield* Fiber.join(fiber);
      const before = yield* lease.session.receivedAt!;
      hold = new Promise((resolve) => {
        release = resolve;
      });
      yield* Effect.promise(() => connection.serverMessage(encodeJson({ _tag: "Pong" })));
      yield* Effect.promise(
        () => new Promise((resolve) => realClock.schedule(20, () => resolve(undefined))),
      );
      // Still decrypting, yet the watchdog saw the record arrive.
      expect(yield* lease.session.receivedAt!).toBeGreaterThan(before);
      release();
      mac.close();
    }).pipe(Effect.scoped),
  );
});
