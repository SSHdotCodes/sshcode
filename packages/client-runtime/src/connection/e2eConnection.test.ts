/**
 * E10a: the connection pipeline (route check, resolver, RPC session) with and without the
 * E2E client. Negative tests: design-v3 §18 E10a and E8 rows as amended.
 */
import {
  AuthOrchestrationOperateScope,
  AuthStandardClientScopes,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  ServerConfig,
  type ServerConfig as ServerConfigType,
  sessionGrantsScope,
  WS_METHODS,
} from "@t3tools/contracts";
import type {
  RelayClientEnvironmentRecord,
  RelayEnvironmentConnectResponse,
} from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";
import type { E2eWireSocket } from "@t3tools/shared/e2e/client/socket";
import type { EncryptedStream, RequestHead } from "@t3tools/shared/e2e/streams";
import type { NoisePrimitives } from "@t3tools/shared/e2e/primitives";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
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
import { fetchEnvironmentSessionState } from "../state/session.ts";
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
  connectionEncryption,
  ConnectionTransientError,
  displayBaseUrl,
  RelayConnectionTarget,
  type SupervisorConnectionState,
} from "./model.ts";
import * as Connectivity from "./connectivity.ts";
import { presentConnectionState } from "./presentation.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import * as EnvironmentRegistry from "./registry.ts";
import * as ConnectionWakeups from "./wakeups.ts";
import * as Persistence from "../platform/persistence.ts";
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
const encodeConfig = Schema.encodeSync(ServerConfig);
const ENCODED_CONFIG = encodeConfig(SERVER_CONFIG);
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
/** A direct address the server reported over T3 Connect: it signs in with that credential. */
const learnedRoute = (origin: string): ConnectionRoute => {
  const connectionId = `learned:${ENVIRONMENT_ID}:${origin}`;
  return {
    target: new BearerConnectionTarget({
      environmentId: ENVIRONMENT_ID,
      label: LABEL,
      connectionId,
    }),
    profile: Option.some(
      new BearerConnectionProfile({
        connectionId,
        environmentId: ENVIRONMENT_ID,
        label: LABEL,
        httpBaseUrl: `${origin}/`,
        wsBaseUrl: `${origin.replace(/^http/, "ws")}/`,
        learned: true,
        learnedOn: "secure-session",
        authorization: "t3-connect",
      }),
    ),
  };
};
const HOME_LAN = "http://192.168.1.20:3773";
/** Tailscale Serve in front of the Mac's server. */
const SERVE = "https://studio.tail0000.ts.net:3773";
const LEARNED_LAN = learnedRoute(HOME_LAN);
const LEARNED_SERVE = learnedRoute(SERVE);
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
  readonly headers: Readonly<Record<string, string>> | undefined;
  private readonly config: (id: unknown) => string;
  constructor(
    url: string,
    config: (id: unknown) => string = CONFIG_CHUNK,
    headers?: Readonly<Record<string, string>>,
  ) {
    this.url = url;
    this.config = config;
    this.headers = headers;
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
        this.emit("message", { type: "message", data: this.config(message.id) }),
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

/** How a direct route's host behaves: nothing answers there, or it answers and takes no login. */
interface DirectHost {
  readonly host: string;
  readonly behaves: "unreachable" | "refuses-login";
}

function recordingFetch(descriptor: object = DESCRIPTOR, direct?: DirectHost) {
  const calls: FetchCall[] = [];
  let tickets = 0;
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
    const onDirectHost = direct !== undefined && new URL(request.url).host === direct.host;
    if (onDirectHost && direct.behaves === "unreachable") {
      throw new TypeError("Network request failed");
    }
    if (request.url.includes("/.well-known/t3/environment")) return Response.json(descriptor);
    if (onDirectHost) return new Response(null, { status: 401 });
    if (request.url.includes("ticket")) {
      // One per request, as the server issues them: a second use would be refused.
      return Response.json({
        ticket: `ticket-${++tickets}`,
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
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
  /** What the relay answers each time the list is fetched, for the real discovery. */
  readonly relayListing?: Effect.Effect<
    ReadonlyArray<RelayClientEnvironmentRecord>,
    ManagedRelay.ManagedRelayClientError
  >;
  /** What `/.well-known/t3/environment` answers; the plain descriptor of an older server. */
  readonly descriptor?: object;
  /** What the plaintext socket's `ServerConfig` says of the environment. */
  readonly config?: ServerConfigType;
  /** A platform whose WebSocket sets upgrade headers (phone, desktop): no ticket, no descriptor. */
  readonly upgradeHeaders?: boolean;
  /** A direct route's host that does not connect. */
  readonly direct?: DirectHost;
}

/** The bootstrap credential `connectEnvironment` would mint; it must appear nowhere. */
const RELAY_CREDENTIAL = "relay-bootstrap-credential-7f3a";

const harness = Effect.fn("E2eConnectionTest.harness")(function* (options: HarnessOptions = {}) {
  const fetch = recordingFetch(options.descriptor, options.direct);
  const sockets: PlainWebSocket[] = [];
  const configChunk = options.config
    ? (id: unknown) =>
        encodeJson({
          _tag: "Chunk",
          requestId: id,
          values: [
            {
              version: 1,
              type: "snapshot",
              config: encodeConfig(options.config!),
            },
          ],
        })
    : CONFIG_CHUNK;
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
    listEnvironments: () => options.relayListing ?? unexpected(),
    listDevices: unexpected,
    createEnvironmentLinkChallenge: unexpected,
    linkEnvironment: unexpected,
    unlinkEnvironment: unexpected,
    getEnvironmentStatus: () => (options.relayListing ? Effect.never : unexpected()),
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
  // As an app's runtime wires them: the HTTP client is built with the E2E client in reach, so
  // a request to an encrypted environment's address rides its session, never `fetch`.
  const layerE2e = options.e2e ? E2eClient.layer(options.e2e, fetch.fetchFn) : Layer.empty;
  const layerHttp = RpcHttp.layerRemoteHttpClient(fetch.fetchFn).pipe(Layer.provide(layerE2e));
  const layerBase = Layer.mergeAll(
    layerHttp,
    layerRecentEnvironmentDescriptors,
    Layer.succeed(ConnectionTimings, DEFAULT_CONNECTION_TIMINGS),
    Layer.succeed(
      ManagedRelay.ManagedRelayDpopSigner,
      ManagedRelay.ManagedRelayDpopSigner.of({
        thumbprint: Effect.succeed("thumbprint-1"),
        // A proof for a handshake says which: the tests read it back out of message 3. One
        // for a socket the user chose to open without encryption says that.
        createProof: (proof) =>
          Effect.succeed(
            `proof:${proof.url}${proof.handshake === undefined ? "" : `#${proof.handshake}`}${
              proof.plaintextChosen === true ? "!plain" : ""
            }`,
          ),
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
        // The saved direct routes' profiles, for a registry that reads them.
        get: (id) =>
          Effect.succeed(
            Option.fromUndefinedOr(
              [LAN, TAILNET, LEARNED_LAN, LEARNED_SERVE]
                .flatMap((route) => Option.toArray(route.profile))
                .find((profile) => profile.connectionId === id),
            ),
          ),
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
    Layer.succeed(Socket.WebSocketConstructor, (url, wsOptions) => {
      const headers =
        typeof wsOptions === "object" && wsOptions !== null && "headers" in wsOptions
          ? (wsOptions.headers as Readonly<Record<string, string>> | undefined)
          : undefined;
      const socket = new PlainWebSocket(url, configChunk, headers);
      sockets.push(socket);
      return socket as unknown as globalThis.WebSocket;
    }),
    options.upgradeHeaders ? Layer.succeed(RpcSession.WebSocketUpgradeHeaders, true) : Layer.empty,
    layerE2e,
    options.relayList ? discoveryOf(yield* relayListState(options.relayList)) : Layer.empty,
  );
  const layerDiscovery = RelayDiscovery.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(Connectivity.Connectivity, {
          status: Effect.succeed("online" as const),
          changes: Stream.never,
        }),
        Layer.succeed(ConnectionWakeups.ConnectionWakeups, { changes: Stream.never }),
      ),
    ),
  );
  const layer = ConnectionDriver.layer.pipe(
    // Merged, so a test can ask the resolver itself.
    Layer.provideMerge(
      Layer.mergeAll(
        ConnectionResolver.layer,
        RpcSession.layer({ messageCompression: options.messageCompression ?? false }),
      ),
    ),
    Layer.provideMerge(options.relayListing ? layerDiscovery : Layer.empty),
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
      address: (environmentId) =>
        SubscriptionRef.get(state).pipe(
          Effect.map(
            ({ environments }) => environments.get(environmentId)?.environment.endpoint.httpBaseUrl,
          ),
        ),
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
    readonly onEncryptedOnly?: E2eClient.E2ePlatform["onEncryptedOnly"];
  } = {},
): E2eClient.E2ePlatform {
  return {
    ...(options.onEncryptedOnly ? { onEncryptedOnly: options.onEncryptedOnly } : {}),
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
    for (;;) {
      const request = connection.rpcSent
        .map((message) => decodeJson(message))
        .find((message) => isRequest(message) && message.tag === WS_METHODS.subscribeServerConfig);
      if (isRequest(request)) {
        await connection.serverMessage(CONFIG_CHUNK(request.id), true);
        return connection;
      }
      await connection.nextRpc();
    }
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
        // Direct routes. T3 Connect is encrypted first for every client that can run the
        // handshake, so it is not dark there ("session mode on T3 Connect" below).
        for (const entry of [entryOf([LAN, TAILNET])]) {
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

  it.live("pinned on T3 Connect: a list that did not come, or is on its way, stops nothing", () =>
    Effect.gen(function* () {
      // Bug covered: a list that failed once at launch was never fetched again, and fetching it
      // again forgot the address meanwhile. Either way the environment stayed unreachable.
      const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
      const { trust } = memoryTrust();
      yield* Effect.promise(() => mac.seedPin(trust));
      let listings = 0;
      const h = yield* harness({
        e2e: platform(mac, trust),
        relayListing: Effect.suspend(() => {
          listings++;
          if (listings === 1)
            return Effect.fail(
              new ManagedRelay.ManagedRelayRequestTimeoutError({
                activity: "Relay environment listing",
                timeoutMs: ManagedRelay.MANAGED_RELAY_REQUEST_TIMEOUT_MS,
                traceId: null,
              }),
            );
          if (listings > 2) return Effect.never;
          return Effect.succeed([
            {
              environmentId: ENVIRONMENT_ID,
              label: LABEL,
              endpoint: {
                httpBaseUrl: "https://studio.tunnel.example.test",
                wsBaseUrl: "wss://studio.tunnel.example.test",
                providerKind: "cloudflare_tunnel" as const,
              },
              linkedAt: "2026-11-01T00:00:00.000Z",
            },
          ]);
        }),
      });
      yield* Effect.gen(function* () {
        const discovery = Option.getOrThrow(
          yield* Effect.serviceOption(RelayDiscovery.RelayEnvironmentDiscovery),
        );
        const driver = yield* ConnectionDriver.ConnectionDriver;
        const open = (index: number) =>
          Effect.gen(function* () {
            const fiber = yield* driver
              .connect(entryOf([RELAY]), () => Effect.void)
              .pipe(Effect.forkChild);
            yield* Effect.raceFirst(answerConfig(mac, index), Fiber.join(fiber));
            return yield* Fiber.join(fiber);
          });
        // At sign-in.
        yield* discovery.refresh;
        expect(Option.isSome((yield* SubscriptionRef.get(discovery.state)).error)).toBe(true);

        expect((yield* open(0)).prepared.displayBaseUrl).toBe("https://studio.tunnel.example.test");
        expect(listings).toBe(2);

        // A network change fetches the list anew just as the connection is made again.
        yield* discovery.refresh.pipe(Effect.forkChild({ startImmediately: true }));
        expect((yield* open(1)).prepared.displayBaseUrl).toBe("https://studio.tunnel.example.test");
      }).pipe(Effect.provide(h.layer));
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

// --- Session mode: end to end by default on T3 Connect ---------------------------------------

/** What a server that takes logins on the encrypted socket says of itself. */
const OFFERING_DESCRIPTOR = {
  ...DESCRIPTOR,
  capabilities: { ...DESCRIPTOR.capabilities, e2eSession: true },
};
const OFFERING_CONFIG: ServerConfigType = {
  ...SERVER_CONFIG,
  environment: {
    ...SERVER_CONFIG.environment,
    capabilities: { ...SERVER_CONFIG.environment.capabilities, e2eSession: true },
  },
};
const TUNNEL = "https://tunnel.example.test";
const encoder = new TextEncoder();
const size = (parts: ReadonlyArray<Uint8Array> = []) =>
  parts.reduce((total, part) => total + part.length, 0);
const RELAY_LIST = [[ENVIRONMENT_ID, "tunnel.example.test"]] as const;
const seenKey = (trust: ReturnType<typeof memoryTrust>["trust"]) =>
  Effect.promise(() => trust.readServerKey(ENVIRONMENT_ID));
/** A socket that never opens: the upgrade is refused or the path is blocked. */
const refusedSocket =
  (attempts: string[]) =>
  (url: string): E2eWireSocket => {
    attempts.push(url);
    return {
      listen: (events) => {
        queueMicrotask(() => {
          events.error();
          events.close();
        });
        return () => {};
      },
      send: () => {},
      close: () => {},
    };
  };

/**
 * The registry and its supervisors over the harness's real driver: what an app runs, with one
 * saved T3 Connect environment and stores that keep nothing else.
 */
const registryOver = (
  h: Effect.Success<ReturnType<typeof harness>>,
  routes: ReadonlyArray<ConnectionRoute> = [RELAY],
) =>
  EnvironmentRegistry.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          Persistence.ConnectionTargetStore,
          Persistence.ConnectionTargetStore.of({
            list: Effect.succeed(routes.map((route) => route.target)),
            listDisabled: Effect.succeed([]),
          }),
        ),
        Layer.succeed(
          Persistence.ConnectionRegistrationStore,
          Persistence.ConnectionRegistrationStore.of({
            register: () => Effect.void,
            setRoutes: () => Effect.void,
            remove: () => Effect.void,
            setEnabled: () => Effect.void,
          }),
        ),
        Layer.succeed(
          Persistence.EnvironmentCacheStore,
          Persistence.EnvironmentCacheStore.of({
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
        ),
        Layer.succeed(
          Persistence.EnvironmentOwnedDataCleanup,
          Persistence.EnvironmentOwnedDataCleanup.of({ clear: () => Effect.void }),
        ),
        Layer.succeed(
          Connectivity.Connectivity,
          Connectivity.Connectivity.of({
            status: Effect.succeed("online"),
            changes: Stream.never,
          }),
        ),
        Layer.succeed(
          ConnectionWakeups.ConnectionWakeups,
          ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.never }),
        ),
      ),
    ),
    Layer.provideMerge(h.layer),
  );

const awaitState = (
  registry: EnvironmentRegistry.EnvironmentRegistry["Service"],
  predicate: (state: SupervisorConnectionState) => boolean,
) =>
  Effect.gen(function* () {
    const current = yield* registry.state(ENVIRONMENT_ID);
    if (predicate(current)) return current;
    return yield* registry
      .stateChanges(ENVIRONMENT_ID)
      .pipe(Stream.filter(predicate), Stream.runHead, Effect.map(Option.getOrThrow));
  });

describe("session mode on T3 Connect", () => {
  it.live(
    "no pin, a server that offers it: the login rides the encrypted socket, with nothing to set",
    () =>
      Effect.gen(function* () {
        // Gate covered: a client that supports the encrypted socket and still opens /ws in
        // plaintext because nothing was enrolled (every install before this change).
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
        const { trust, items } = memoryTrust();
        const h = yield* harness({
          e2e: platform(mac, trust),
          relayList: RELAY_LIST,
          descriptor: OFFERING_DESCRIPTOR,
        });
        const fiber = yield* connect(h, entryOf([RELAY])).pipe(Effect.forkChild);
        const connection = yield* answerConfig(mac);
        const lease = yield* Fiber.join(fiber);
        expect(lease.prepared).toMatchObject({
          e2e: true,
          httpBaseUrl: "https://studio-env.e2e.invalid",
          displayBaseUrl: TUNNEL,
          httpAuthorization: null,
          plain: { httpBaseUrl: TUNNEL, httpAuthorization: { _tag: "Dpop" } },
        });
        // The one socket is the encrypted one, and message 3 carried the /ws ticket.
        expect(h.sockets).toEqual([]);
        expect(mac.connections.map((c) => c.url)).toEqual(["wss://tunnel.example.test/api/e2e/ws"]);
        const login = connection.message3()?.session as {
          readonly url: string;
          readonly dpop: string;
        };
        expect(Object.keys(login).toSorted()).toEqual(["dpop", "url"]);
        const upgrade = new URL(login.url, "https://x.invalid");
        expect(upgrade.pathname).toBe("/ws");
        expect(upgrade.searchParams.get("wsTicket")).toBe("ticket-1");
        // Attack covered (F2): the proof made for `/ws` would open `/ws` for whoever read this
        // message. It stays behind; the one sent names the encrypted socket and this handshake.
        expect(upgrade.searchParams.get("dpop")).toBeNull();
        expect(JSON.stringify(connection.message3())).not.toContain(`proof:${TUNNEL}/ws`);
        expect(connection.transcript()).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(login.dpop).toBe(`proof:${TUNNEL}/api/e2e/ws#${connection.transcript()}`);
        // Outside the socket: the ticket request and the public descriptor, as before.
        expect(h.fetch.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual(
          ["POST /api/auth/websocket-ticket/rpc", "GET /.well-known/t3/environment"],
        );
        // Nothing was enrolled: the server's key is remembered, and no device key or pin exists.
        expect(yield* seenKey(trust)).toEqual(mac.publicKey);
        expect([...items.keys()]).toEqual([`t3code.e2e.seen.${ENVIRONMENT_ID}`]);
        expect(connection.controls).toEqual([]);
        mac.close();
      }).pipe(Effect.scoped),
  );

  it.live(
    "says whether the computer accepts only encrypted connections, at the start and on a change",
    () =>
      Effect.gen(function* () {
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID, encryptedOnly: true });
        const seen: Array<readonly [string, boolean]> = [];
        const changed = yield* Deferred.make<void>();
        const h = yield* harness({
          e2e: platform(mac, memoryTrust().trust, {
            onEncryptedOnly: (id, only) => {
              seen.push([id, only]);
              if (!only) Deferred.doneUnsafe(changed, Exit.void);
            },
          }),
          relayList: RELAY_LIST,
          descriptor: OFFERING_DESCRIPTOR,
        });
        const fiber = yield* connect(h, entryOf([RELAY])).pipe(Effect.forkChild);
        const connection = yield* answerConfig(mac);
        const lease = yield* Fiber.join(fiber);
        expect(seen).toEqual([[ENVIRONMENT_ID, true]]);
        yield* Effect.promise(() =>
          connection.session()!.sendControl({ t: "require-changed", require: false }),
        );
        yield* Deferred.await(changed);
        expect(seen).toEqual([
          [ENVIRONMENT_ID, true],
          [ENVIRONMENT_ID, false],
        ]);
        expect(lease.prepared.e2e).toBe(true);
        mac.close();
      }).pipe(Effect.scoped),
  );

  it.live(
    "T3 Connect only: scopes, an image and an upload all ride the one encrypted session",
    () =>
      Effect.gen(function* () {
        // Bug (12-03, a phone with Wi-Fi and Tailscale off): the chat was connected over the
        // encrypted socket and read-only, because the lookup of what the session may do was a
        // plain HTTP request that never entered that socket. Every request of a connection
        // made in session mode has to ride it: there is no other route here.
        const image = Uint8Array.from({ length: 70_000 }, (_, index) => (index * 31) % 251);
        const upload = Uint8Array.from({ length: 90_000 }, (_, index) => (index * 17) % 253);
        const inside: string[] = [];
        const bodies = new Map<number, number>();
        const answer = (stream: EncryptedStream, type: string, bytes: Uint8Array) =>
          void stream.respond({ s: 200, h: [["content-type", type]], z: false }).then(async () => {
            for (let at = 0; at < bytes.length; at += 16 * 1024) {
              await stream.writeBody(bytes.subarray(at, at + 16 * 1024));
            }
            await stream.writeBody(new Uint8Array(0), true);
          });
        const mac = fakeMac({
          environmentId: ENVIRONMENT_ID,
          onRequest: (head: RequestHead, stream, fin) => {
            inside.push(`${head.m} ${head.p}`);
            if (head.p === "/api/auth/session") {
              return answer(
                stream,
                "application/json",
                encoder.encode(
                  encodeJson({
                    authenticated: true,
                    auth: SERVER_CONFIG.auth,
                    scopes: AuthStandardClientScopes,
                    sessionMethod: "dpop-access-token",
                  }),
                ),
              );
            }
            if (head.m === "GET") return answer(stream, "image/png", image);
            bodies.set(stream.id, 0);
            if (fin) answer(stream, "text/plain", encoder.encode("0"));
          },
          onBody: (stream, bytes, fin) => {
            stream.consume(bytes.length);
            const received = (bodies.get(stream.id) ?? 0) + bytes.length;
            bodies.set(stream.id, received);
            if (fin) answer(stream, "text/plain", encoder.encode(String(received)));
          },
        });
        const { trust } = memoryTrust();
        const h = yield* harness({
          e2e: platform(mac, trust),
          relayList: RELAY_LIST,
          descriptor: OFFERING_DESCRIPTOR,
        });
        // One build, as in an app: the connection and its requests share the E2E client.
        const services = yield* Layer.build(h.layer);
        const fiber = yield* Effect.gen(function* () {
          const driver = yield* ConnectionDriver.ConnectionDriver;
          return yield* driver.connect(entryOf([RELAY]), () => Effect.void);
        }).pipe(Effect.provide(services), Effect.forkChild);
        yield* answerConfig(mac);
        const lease = yield* Fiber.join(fiber);
        const origin = lease.prepared.httpBaseUrl;
        expect(origin).toBe("https://studio-env.e2e.invalid");

        const result = yield* Effect.gen(function* () {
          const session = yield* fetchEnvironmentSessionState({
            prepared: lease.prepared,
            signer: Option.none(),
          });
          const e2e = Option.getOrThrow(yield* Effect.serviceOption(E2eClient.E2eClient));
          const [loaded, uploaded] = yield* Effect.promise(() =>
            Promise.all([
              e2e
                .fetch(`${origin}/api/assets/picture.png`)
                .then((response) => response.arrayBuffer()),
              e2e
                .fetch(`${origin}/api/attachments/upload/upload-1`, {
                  method: "POST",
                  body: upload,
                })
                .then((response) => response.text()),
            ]),
          );
          return { session, loaded: new Uint8Array(loaded), uploaded };
        }).pipe(Effect.provide(services));

        // The session may operate, so the composer's Send is enabled.
        expect(result.session.authenticated).toBe(true);
        expect(sessionGrantsScope(result.session, AuthOrchestrationOperateScope)).toBe(true);
        expect(result.loaded).toEqual(image);
        expect(result.uploaded).toBe(String(upload.length));
        expect(inside.toSorted()).toEqual([
          "GET /api/assets/picture.png",
          "GET /api/auth/session",
          "POST /api/attachments/upload/upload-1",
        ]);
        // Nothing but the sign-in left the session: no plaintext socket, and no request to the
        // tunnel's own address or to the address of an encrypted environment.
        expect(h.sockets).toEqual([]);
        expect(h.fetch.calls.map((call) => `${call.method} ${new URL(call.url).pathname}`)).toEqual(
          ["POST /api/auth/websocket-ticket/rpc", "GET /.well-known/t3/environment"],
        );
        mac.close();
      }).pipe(Effect.scoped),
  );

  it.live.each(["unreachable", "refuses-login"] as const)(
    "a tailnet route that is %s, then T3 Connect: the scope lookup rides the session",
    (behaves) =>
      Effect.gen(function* () {
        // Checked on 12-03: an environment whose routes are a tailnet address and T3 Connect
        // (the phone's), live on T3 Connect. The lookup of what the session may do must go
        // where the live socket is, inside it, and never to the other route's address. It
        // did: the Mac's trace has it at https://<id>.e2e.invalid/api/auth/session.
        const TAILNET_HOST = "studio.tail0000.ts.net";
        const inside: string[] = [];
        const mac = fakeMac({
          environmentId: ENVIRONMENT_ID,
          onRequest: (head: RequestHead, stream) => {
            inside.push(`${head.m} ${head.p}`);
            const body = encoder.encode(
              encodeJson({
                authenticated: true,
                auth: SERVER_CONFIG.auth,
                scopes: AuthStandardClientScopes,
                sessionMethod: "dpop-access-token",
              }),
            );
            void stream
              .respond({ s: 200, h: [["content-type", "application/json"]], z: false })
              .then(() => stream.writeBody(body, true));
          },
        });
        const { trust } = memoryTrust();
        const h = yield* harness({
          e2e: platform(mac, trust),
          relayList: RELAY_LIST,
          descriptor: OFFERING_DESCRIPTOR,
          direct: { host: TAILNET_HOST, behaves },
        });
        const services = yield* Layer.build(h.layer);
        // The tailnet address as the phone learned it: it takes the T3 Connect login.
        const entry = entryOf([bearerRoute("tailnet", TAILNET_HOST, "t3-connect"), RELAY]);
        const fiber = yield* Effect.gen(function* () {
          const driver = yield* ConnectionDriver.ConnectionDriver;
          return yield* driver.connect(entry, () => Effect.void);
        }).pipe(Effect.provide(services), Effect.forkChild);
        yield* answerConfig(mac);
        const lease = yield* Fiber.join(fiber);
        // The live connection is the T3 Connect one, and its address is the session's.
        expect(lease.prepared.target._tag).toBe("RelayConnectionTarget");
        expect(lease.prepared.httpBaseUrl).toBe("https://studio-env.e2e.invalid");
        const outsideBefore = h.fetch.calls.length;

        const session = yield* fetchEnvironmentSessionState({
          prepared: lease.prepared,
          signer: yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner),
          remoteAuthorization: yield* Effect.serviceOption(
            RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
          ),
        }).pipe(Effect.provide(services));

        expect(session.authenticated).toBe(true);
        expect(sessionGrantsScope(session, AuthOrchestrationOperateScope)).toBe(true);
        expect(inside).toEqual(["GET /api/auth/session"]);
        // The lookup sent nothing outside the session: not to the tailnet, not to the tunnel.
        expect(h.fetch.calls).toHaveLength(outsideBefore);
        expect(h.sockets).toEqual([]);
        mac.close();
      }).pipe(Effect.scoped),
    60_000,
  );

  it.live.each([
    ["an older server without the encrypted socket", undefined],
    ["a server whose encrypted socket predates logins", "device-unknown"],
  ] as const)(
    "first use, %s: an error that says why and offers the choice, never plaintext",
    ([, refuse]) =>
      Effect.gen(function* () {
        // Covers an older server and one with "e2eSocket": false, for a device that has never
        // connected to it encrypted. Before first-contact, such a device opened `/ws` in
        // plaintext without a word, and so did one whose carrier made the server look old.
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID, ...(refuse ? { refuse } : {}) });
        const { trust, items } = memoryTrust();
        const attempts: string[] = [];
        const h = yield* harness({
          e2e: platform(mac, trust, refuse ? {} : { openSocket: refusedSocket(attempts) }),
          relayList: RELAY_LIST,
        });
        const error = yield* connect(h, entryOf([RELAY])).pipe(Effect.scoped, Effect.flip);
        expect(error).toMatchObject(
          refuse
            ? {
                _tag: "ConnectionBlockedError",
                reason: "configuration",
                plaintextOffer: true,
                detail:
                  "Studio doesn't take this device's sign-in on its encrypted connection. It needs an SSHCode update.",
              }
            : {
                _tag: "ConnectionTransientError",
                plaintextOffer: true,
                detail:
                  "Can't make an encrypted connection to Studio. It may need an SSHCode update, or the network is blocking it.",
              },
        );
        expect(h.sockets).toEqual([]);
        expect([...items.keys()]).toEqual([]);

        // The user's choice is the way on, and the login says it was chosen.
        yield* Effect.promise(() =>
          trust.setPlaintextChoice(ENVIRONMENT_ID, {
            v: 1,
            hostPort: "tunnel.example.test:443",
            chosenAt: FAKE_ENROLLED_AT,
          }),
        );
        const lease = yield* connect(h, entryOf([RELAY]));
        expect(connectionEncryption(lease.prepared)).toBe("none-chosen");
        expect(h.sockets).toHaveLength(1);
        expect(new URL(h.sockets[0]!.url).searchParams.get("dpop")).toBe(
          `proof:${TUNNEL}/ws!plain`,
        );
        mac.close();
      }).pipe(Effect.scoped),
    60_000,
  );

  it.live.each([
    ["an older server without the encrypted socket", undefined],
    ["a carrier closing the socket with device-unknown", "device-unknown"],
  ] as const)(
    "through the registry, %s: the offer stays in reach, choosing it connects, and it can be taken back",
    ([, refuse]) =>
      Effect.gen(function* () {
        // Bug covered: a session-mode device-unknown was "unsupported", so the registry
        // disabled the environment and the supervisor dropped the failure that carried the
        // offer. The device was locked out, by an older server or by the carrier saying so.
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID, ...(refuse ? { refuse } : {}) });
        const { trust } = memoryTrust();
        const attempts: string[] = [];
        const h = yield* harness({
          e2e: platform(mac, trust, refuse ? {} : { openSocket: refusedSocket(attempts) }),
          relayList: RELAY_LIST,
        });
        yield* Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          yield* registry.start;
          const failed = yield* awaitState(
            registry,
            (state) => state.lastFailure?.plaintextOffer === true,
          );
          expect(failed.desired).toBe(true);
          expect(presentConnectionState(failed)).toMatchObject({ plaintextOffer: true });
          expect(presentConnectionState(failed).phase).not.toBe("unsupported");
          expect(h.sockets).toEqual([]);

          yield* registry.connectWithoutEncryption(ENVIRONMENT_ID);
          const chosen = yield* awaitState(registry, (state) => state.phase === "connected");
          expect(chosen.encryption).toBe("none-chosen");
          expect(presentConnectionState(chosen).encryption).toBe("none-chosen");
          expect(h.sockets).toHaveLength(1);
          expect(new URL(h.sockets[0]!.url).searchParams.get("dpop")).toBe(
            `proof:${TUNNEL}/ws!plain`,
          );

          // "Use encryption again": the plaintext connection drops, the next attempt is
          // encrypted only, and the offer is back.
          yield* registry.stopConnectingWithoutEncryption(ENVIRONMENT_ID);
          const again = yield* awaitState(
            registry,
            (state) => state.phase !== "connected" && state.lastFailure?.plaintextOffer === true,
          );
          expect(again.desired).toBe(true);
          expect(h.sockets).toHaveLength(1);
          expect(h.sockets[0]!.readyState).toBe(3);
        }).pipe(Effect.provide(registryOver(h)));
        mac.close();
      }).pipe(Effect.scoped),
    60_000,
  );

  it.live.each([
    ["without a saved choice", false],
    ["with a saved choice to connect without encryption", true],
  ] as const)(
    "through the registry, protocol-incompatible on the encrypted socket %s: no plaintext, our words, LAN wins",
    ([, choice]) =>
      Effect.gen(function* () {
        // Attack covered: on a first connection whoever answers may be the carrier. Its
        // protocol-incompatible was "unsupported" carrying its own text (switching the
        // environment off and ending the race) and fell back to plaintext on a saved choice.
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID, refuse: "protocol-incompatible" });
        const { trust } = memoryTrust();
        if (choice)
          yield* Effect.promise(() =>
            trust.setPlaintextChoice(ENVIRONMENT_ID, {
              v: 1,
              hostPort: "tunnel.example.test:443",
              chosenAt: FAKE_ENROLLED_AT,
            }),
          );
        const h = yield* harness({ e2e: platform(mac, trust), relayList: RELAY_LIST });
        yield* Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          yield* registry.start;
          const failed = yield* awaitState(registry, (state) => state.lastFailure !== null);
          expect(failed.lastFailure).toMatchObject({
            _tag: "ConnectionBlockedError",
            reason: "configuration",
            detail:
              "Studio and this device run SSHCode versions that can't work together. Update SSHCode on both, then try again.",
          });
          expect(failed.lastFailure).not.toHaveProperty("plaintextOffer");
          expect(failed.desired).toBe(true);
          expect(presentConnectionState(failed).phase).not.toBe("unsupported");
          expect(h.sockets).toEqual([]);
        }).pipe(Effect.provide(registryOver(h)));

        const both = yield* harness({ e2e: platform(mac, trust), relayList: RELAY_LIST });
        yield* Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          yield* registry.start;
          const connected = yield* awaitState(registry, (state) => state.phase === "connected");
          expect(connected.desired).toBe(true);
          expect(both.sockets.map((socket) => new URL(socket.url).host)).toEqual([
            "studio.lan.example.test",
          ]);
        }).pipe(Effect.provide(registryOver(both, [RELAY, LAN])));
        mac.close();
      }).pipe(Effect.scoped),
    60_000,
  );

  it.live(
    "a saved choice to connect without encryption ends once the encrypted connection opens",
    () =>
      Effect.gen(function* () {
        // Bug covered: the choice outlived a working encrypted connection, out of sight (its
        // control shows only while connected without encryption), so a later block of the
        // encrypted socket dropped to plaintext without a word.
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
        const { trust } = memoryTrust();
        yield* Effect.promise(() =>
          trust.setPlaintextChoice(ENVIRONMENT_ID, {
            v: 1,
            hostPort: "tunnel.example.test:443",
            chosenAt: FAKE_ENROLLED_AT,
          }),
        );
        let blocked = false;
        const attempts: string[] = [];
        const h = yield* harness({
          e2e: platform(mac, trust, {
            openSocket: (url) => (blocked ? refusedSocket(attempts)(url) : mac.openSocket(url)),
          }),
          relayList: RELAY_LIST,
        });
        const fiber = yield* connect(h, entryOf([RELAY])).pipe(Effect.scoped, Effect.forkChild);
        yield* answerConfig(mac);
        const lease = yield* Fiber.join(fiber);
        expect(lease.prepared.e2e).toBe(true);
        expect(
          yield* Effect.promise(() => trust.readPlaintextChoice(ENVIRONMENT_ID)),
        ).toBeUndefined();

        blocked = true;
        const error = yield* connect(h, entryOf([RELAY])).pipe(Effect.scoped, Effect.flip);
        expect(error).toMatchObject({ plaintextOffer: true });
        expect(attempts.length).toBeGreaterThan(0);
        expect(h.sockets).toEqual([]);
        mac.close();
      }).pipe(Effect.scoped),
    60_000,
  );

  it.live(
    "an encrypted connection takes back a choice saved for another address of the environment",
    () =>
      Effect.gen(function* () {
        // Bug covered (review 3): a choice saved for an older tunnel address stayed until that
        // address connected encrypted, so a later move back to it dropped to plaintext unseen.
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
        const { trust } = memoryTrust();
        yield* Effect.promise(() =>
          trust.setPlaintextChoice(ENVIRONMENT_ID, {
            v: 1,
            hostPort: "old-tunnel.example.test:443",
            chosenAt: FAKE_ENROLLED_AT,
          }),
        );
        const h = yield* harness({ e2e: platform(mac, trust), relayList: RELAY_LIST });
        const fiber = yield* connect(h, entryOf([RELAY])).pipe(Effect.scoped, Effect.forkChild);
        yield* answerConfig(mac);
        expect((yield* Fiber.join(fiber)).prepared.e2e).toBe(true);
        expect(
          yield* Effect.promise(() => trust.readPlaintextChoice(ENVIRONMENT_ID)),
        ).toBeUndefined();
        mac.close();
      }).pipe(Effect.scoped),
    60_000,
  );

  it.live(
    "a choice the store could not delete stays taken back, and the delete is tried again",
    () =>
      Effect.gen(function* () {
        // Bug covered (review 3): the copy on disk won on the next failed encrypted attempt.
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
        const { trust: inner } = memoryTrust();
        yield* Effect.promise(() =>
          inner.setPlaintextChoice(ENVIRONMENT_ID, {
            v: 1,
            hostPort: "tunnel.example.test:443",
            chosenAt: FAKE_ENROLLED_AT,
          }),
        );
        let deleteBroken = true;
        let deletes = 0;
        const trust: typeof inner = {
          ...inner,
          clearPlaintextChoice: async (id) => {
            deletes++;
            if (deleteBroken) throw new Error("store down");
            await inner.clearPlaintextChoice(id);
          },
        };
        let blocked = false;
        const attempts: string[] = [];
        const h = yield* harness({
          e2e: platform(mac, trust, {
            openSocket: (url) => (blocked ? refusedSocket(attempts)(url) : mac.openSocket(url)),
          }),
          relayList: RELAY_LIST,
        });
        // One run of the app: the same client connects three times.
        yield* Effect.gen(function* () {
          const driver = yield* ConnectionDriver.ConnectionDriver;
          const attempt = driver.connect(entryOf([RELAY]), () => Effect.void).pipe(Effect.scoped);
          const fiber = yield* attempt.pipe(Effect.forkChild);
          yield* answerConfig(mac);
          expect((yield* Fiber.join(fiber)).prepared.e2e).toBe(true);
          expect(deletes).toBe(1);
          expect(
            yield* Effect.promise(() => inner.readPlaintextChoice(ENVIRONMENT_ID)),
          ).toBeDefined();

          // The copy is still on disk, and the encrypted socket is now blocked: no plaintext.
          blocked = true;
          const error = yield* attempt.pipe(Effect.flip);
          expect(error).toMatchObject({ plaintextOffer: true });
          expect(h.sockets).toEqual([]);
          expect(deletes).toBeGreaterThan(1);

          // Once the store works, the next connection deletes the copy.
          deleteBroken = false;
          yield* attempt.pipe(Effect.flip);
          expect(
            yield* Effect.promise(() => inner.readPlaintextChoice(ENVIRONMENT_ID)),
          ).toBeUndefined();
        }).pipe(Effect.provide(h.layer));
        mac.close();
      }).pipe(Effect.scoped),
    60_000,
  );

  it.live(
    "a carrier closing with device-unknown does not stop a healthy direct route",
    () =>
      Effect.gen(function* () {
        // Bug covered: "unsupported" from the relay route ended the race, so a LAN route that
        // would have connected never got the chance.
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID, refuse: "device-unknown" });
        const { trust } = memoryTrust();
        const h = yield* harness({ e2e: platform(mac, trust), relayList: RELAY_LIST });
        const lease = yield* connect(h, entryOf([RELAY, LAN]));
        expect(lease.prepared.target).toBe(LAN.target);
        expect(h.sockets.map((socket) => new URL(socket.url).host)).toEqual([
          "studio.lan.example.test",
        ]);
        mac.close();
      }).pipe(Effect.scoped),
    60_000,
  );

  it.live.each([
    ["strips the capability", DESCRIPTOR],
    [
      "says the server does not take logins there",
      {
        ...DESCRIPTOR,
        capabilities: { ...DESCRIPTOR.capabilities, e2eSession: false },
      },
    ],
    [
      "replays a descriptor from before the encrypted socket",
      {
        ...DESCRIPTOR,
        serverVersion: "0.0.0-older",
        capabilities: { repositoryIdentity: true },
      },
    ],
  ] as const)(
    "attack: on first use, a descriptor that %s still gets the encrypted socket",
    ([, descriptor]) =>
      Effect.gen(function* () {
        // Attack covered (the first-contact gap): the carrier edits what the server says of
        // itself, and a device that has never connected encrypted runs its whole first session
        // in plaintext. Nothing the carrier delivers decides now.
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
        const { trust } = memoryTrust();
        const h = yield* harness({ e2e: platform(mac, trust), relayList: RELAY_LIST, descriptor });
        const fiber = yield* connect(h, entryOf([RELAY])).pipe(Effect.forkChild);
        yield* answerConfig(mac);
        const lease = yield* Fiber.join(fiber);
        expect(connectionEncryption(lease.prepared)).toBe("end-to-end");
        expect(h.sockets).toEqual([]);
        expect(yield* seenKey(trust)).toEqual(mac.publicKey);
        mac.close();
      }).pipe(Effect.scoped),
    60_000,
  );

  it.live(
    "attack: a descriptor that stops offering it changes nothing once a key is remembered",
    () =>
      Effect.gen(function* () {
        // Attack covered (review F1, A): the carrier strips `e2eSession` from the public
        // descriptor, and the client that connected encrypted yesterday opens `/ws` in
        // plaintext today without a word.
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
        const { trust } = memoryTrust();
        yield* Effect.promise(() =>
          trust.rememberServerKey(ENVIRONMENT_ID, mac.publicKey, FAKE_ENROLLED_AT),
        );
        const h = yield* harness({ e2e: platform(mac, trust), relayList: RELAY_LIST });
        const fiber = yield* connect(h, entryOf([RELAY])).pipe(Effect.forkChild);
        yield* answerConfig(mac);
        const lease = yield* Fiber.join(fiber);
        expect(lease.prepared).toMatchObject({ e2e: true });
        expect(connectionEncryption(lease.prepared)).toBe("end-to-end");
        expect(h.sockets).toEqual([]);
        mac.close();
      }).pipe(Effect.scoped),
    60_000,
  );

  it.live(
    "attack: once a key is remembered, a blocked encrypted socket is an error, never plaintext",
    () =>
      Effect.gen(function* () {
        // Attack covered (review F1, B and C): the carrier refuses or cuts `/api/e2e/ws`, and
        // the same attempt reconnects on `/ws` in plaintext with a fresh login; after two of
        // those, ten minutes of plaintext with no attempt at all.
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
        const { trust, items } = memoryTrust();
        yield* Effect.promise(() =>
          trust.rememberServerKey(ENVIRONMENT_ID, mac.publicKey, FAKE_ENROLLED_AT),
        );
        const attempts: string[] = [];
        const h = yield* harness({
          e2e: platform(mac, trust, { openSocket: refusedSocket(attempts) }),
          relayList: RELAY_LIST,
          descriptor: OFFERING_DESCRIPTOR,
        });
        for (const round of [1, 2, 3, 4]) {
          const error = yield* connect(h, entryOf([RELAY])).pipe(Effect.scoped, Effect.flip);
          // The environment itself answers, so the user is told and given the choice.
          expect(error).toBeInstanceOf(ConnectionTransientError);
          expect(error).toMatchObject({
            plaintextOffer: true,
            detail:
              "Can't make an encrypted connection to Studio. It may need an SSHCode update, or the network is blocking it.",
          });
          // No rest: every attempt tries the encrypted socket again.
          expect(attempts).toHaveLength(round);
        }
        expect(h.sockets).toEqual([]);
        // Nothing was chosen for the user.
        expect([...items.keys()]).toEqual([`t3code.e2e.seen.${ENVIRONMENT_ID}`]);
        mac.close();
      }).pipe(Effect.scoped),
    60_000,
  );

  it.live(
    "attack: once a key is remembered, a refused login is not tried again in plaintext",
    () =>
      Effect.gen(function* () {
        // Attack covered (review F1, C): the carrier answers message 3 as the server would
        // answer a bad login, and the client reconnects in plaintext with a fresh one.
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID, refuse: "session-invalid" });
        const { trust } = memoryTrust();
        yield* Effect.promise(() =>
          trust.rememberServerKey(ENVIRONMENT_ID, mac.publicKey, FAKE_ENROLLED_AT),
        );
        const h = yield* harness({
          e2e: platform(mac, trust),
          relayList: RELAY_LIST,
          descriptor: OFFERING_DESCRIPTOR,
        });
        const error = yield* connect(h, entryOf([RELAY])).pipe(Effect.scoped, Effect.flip);
        expect(error).toMatchObject({
          _tag: "ConnectionTransientError",
          plaintextOffer: true,
          detail: "Studio did not accept this device's sign-in.",
        });
        expect(mac.connections).toHaveLength(1);
        expect(h.sockets).toEqual([]);
        mac.close();
      }).pipe(Effect.scoped),
    60_000,
  );

  it.live(
    "attack: a phone that remembers the key opens no plaintext socket when the encrypted one is blocked",
    () =>
      Effect.gen(function* () {
        // Attack covered (review F1, D): upgrade-header platforms open their socket before
        // any descriptor is read, so nothing but the remembered key stands in the way.
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
        const { trust } = memoryTrust();
        yield* Effect.promise(() =>
          trust.rememberServerKey(ENVIRONMENT_ID, mac.publicKey, FAKE_ENROLLED_AT),
        );
        const attempts: string[] = [];
        const h = yield* harness({
          e2e: platform(mac, trust, { openSocket: refusedSocket(attempts) }),
          relayList: RELAY_LIST,
          config: OFFERING_CONFIG,
          upgradeHeaders: true,
        });
        const exit = yield* connect(h, entryOf([RELAY])).pipe(Effect.scoped, Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        expect(attempts.length).toBeGreaterThanOrEqual(1);
        expect(h.sockets).toEqual([]);
        mac.close();
      }).pipe(Effect.scoped),
    60_000,
  );

  it.live(
    "an unreadable key store counts as a remembered key: no plaintext while it cannot be read",
    () =>
      Effect.gen(function* () {
        // Bug covered: a store that fails to read looked like a device that never connected,
        // so a damaged entry quietly turned an encrypted environment into a plaintext one.
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
        const { trust, items } = memoryTrust();
        items.set(`t3code.e2e.seen.${ENVIRONMENT_ID}`, "not a key");
        const h = yield* harness({ e2e: platform(mac, trust), relayList: RELAY_LIST });
        const error = yield* connect(h, entryOf([RELAY])).pipe(Effect.scoped, Effect.flip);
        expect(error).toMatchObject({ _tag: "ConnectionBlockedError", plaintextOffer: true });
        expect(h.sockets).toEqual([]);
        mac.close();
      }).pipe(Effect.scoped),
    60_000,
  );

  it.live(
    "the user's choice: plaintext when the encrypted socket cannot be made, said in the login",
    () =>
      Effect.gen(function* () {
        // The way out of the errors above, and the only one: the choice is stored on this
        // device, bound to the address it was made for, and the login for the unencrypted
        // socket carries it under the device's own signature.
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
        const { trust } = memoryTrust();
        yield* Effect.promise(() =>
          trust.rememberServerKey(ENVIRONMENT_ID, mac.publicKey, FAKE_ENROLLED_AT),
        );
        const choose = (hostPort: string) =>
          Effect.promise(() =>
            trust.setPlaintextChoice(ENVIRONMENT_ID, {
              v: 1,
              hostPort,
              chosenAt: FAKE_ENROLLED_AT,
            }),
          );
        const attempts: string[] = [];
        const blocked = yield* harness({
          e2e: platform(mac, trust, { openSocket: refusedSocket(attempts) }),
          relayList: RELAY_LIST,
          descriptor: OFFERING_DESCRIPTOR,
        });
        // A choice made for another address is not one for this address.
        yield* choose("elsewhere.example.test:443");
        expect(
          yield* connect(blocked, entryOf([RELAY])).pipe(Effect.scoped, Effect.flip),
        ).toMatchObject({ plaintextOffer: true });
        expect(blocked.sockets).toEqual([]);

        yield* choose("tunnel.example.test:443");
        const lease = yield* connect(blocked, entryOf([RELAY]));
        // The encrypted socket was tried first, and the plaintext one says it was chosen.
        expect(attempts).toHaveLength(2);
        expect(lease.prepared).toMatchObject({ plaintextChosen: true });
        expect(lease.prepared.e2e).toBeUndefined();
        expect(connectionEncryption(lease.prepared)).toBe("none-chosen");
        expect(blocked.sockets).toHaveLength(1);
        expect(new URL(blocked.sockets[0]!.url).searchParams.get("dpop")).toBe(
          `proof:${TUNNEL}/ws!plain`,
        );

        // The path heals: the same device, choice still stored, is encrypted again.
        const healed = yield* harness({
          e2e: platform(mac, trust),
          relayList: RELAY_LIST,
          descriptor: OFFERING_DESCRIPTOR,
        });
        const fiber = yield* connect(healed, entryOf([RELAY])).pipe(Effect.forkChild);
        yield* answerConfig(mac);
        const encrypted = yield* Fiber.join(fiber);
        expect(connectionEncryption(encrypted.prepared)).toBe("end-to-end");
        expect(healed.sockets).toEqual([]);
        mac.close();
      }).pipe(Effect.scoped),
    60_000,
  );

  it.live(
    "attack: on first use, a blocked encrypted socket is an error, never plaintext, and never rests",
    () =>
      Effect.gen(function* () {
        // Attack covered (the first-contact gap): the carrier refuses or cuts `/api/e2e/ws` for
        // a device that has never connected encrypted, and the same attempt reconnects on
        // `/ws` in plaintext; after two of those, ten minutes of plaintext with no attempt.
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
        const { trust } = memoryTrust();
        const attempts: string[] = [];
        const h = yield* harness({
          e2e: platform(mac, trust, { openSocket: refusedSocket(attempts) }),
          relayList: RELAY_LIST,
          descriptor: OFFERING_DESCRIPTOR,
        });
        for (const round of [1, 2, 3, 4]) {
          const error = yield* connect(h, entryOf([RELAY])).pipe(Effect.scoped, Effect.flip);
          expect(error).toMatchObject({ _tag: "ConnectionTransientError", plaintextOffer: true });
          expect(attempts).toHaveLength(round);
        }
        expect(h.sockets).toEqual([]);
        expect(yield* seenKey(trust)).toBeUndefined();

        // Recovery: once the path carries it again, the next attempt is encrypted, and nothing
        // went out in plaintext in between.
        const healed = yield* harness({
          e2e: platform(mac, trust),
          relayList: RELAY_LIST,
          descriptor: OFFERING_DESCRIPTOR,
        });
        const fiber = yield* connect(healed, entryOf([RELAY])).pipe(Effect.forkChild);
        yield* answerConfig(mac);
        expect(connectionEncryption((yield* Fiber.join(fiber)).prepared)).toBe("end-to-end");
        expect(healed.sockets).toEqual([]);
        expect(yield* seenKey(trust)).toEqual(mac.publicKey);
        mac.close();
      }).pipe(Effect.scoped),
    60_000,
  );

  it.live("attack: a different server key stops the connection; the login goes nowhere", () =>
    Effect.gen(function* () {
      // Attack covered: whoever carries the traffic answers in the server's place. Falling
      // back to plaintext here would hand them the login the encrypted socket withheld.
      const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
      const impostor = fakeMac({ environmentId: ENVIRONMENT_ID });
      const { trust } = memoryTrust();
      yield* Effect.promise(() =>
        trust.rememberServerKey(ENVIRONMENT_ID, mac.publicKey, FAKE_ENROLLED_AT),
      );
      const h = yield* harness({
        e2e: platform(impostor, trust),
        relayList: RELAY_LIST,
        descriptor: OFFERING_DESCRIPTOR,
      });
      const error = yield* connect(h, entryOf([RELAY])).pipe(Effect.flip);
      expect(error).toBeInstanceOf(ConnectionBlockedError);
      expect(error).toMatchObject({
        reason: "configuration",
        identityChanged: true,
        detail:
          "Studio answered with a different identity. If it was reset on purpose, remove this computer from this device, then add it again.",
      });
      expect(h.sockets).toEqual([]);
      expect(impostor.connections).toHaveLength(1);
      expect(impostor.connections[0]!.message3()).toBeUndefined();
      expect(yield* seenKey(trust)).toEqual(mac.publicKey);
      expect(h.tokenRemovals).toEqual([]);
      mac.close();
      impostor.close();
    }).pipe(Effect.scoped),
  );

  it.live(
    "a refused login: an error on first use; by the user's choice, plaintext that does not rest",
    () =>
      Effect.gen(function* () {
        // Attack covered (first use): the carrier answers message 3 as the server would answer
        // a bad login, and the client reconnects in plaintext with a fresh one. With the
        // user's choice, a stale login is the login's fault: resting session mode for it would
        // leave a healthy encrypted path unused after every expired ticket.
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID, refuse: "session-invalid" });
        const { trust } = memoryTrust();
        const h = yield* harness({
          e2e: platform(mac, trust),
          relayList: RELAY_LIST,
          descriptor: OFFERING_DESCRIPTOR,
        });
        const error = yield* connect(h, entryOf([RELAY])).pipe(Effect.scoped, Effect.flip);
        expect(error).toMatchObject({ plaintextOffer: true });
        expect(h.sockets).toEqual([]);
        yield* Effect.promise(() =>
          trust.setPlaintextChoice(ENVIRONMENT_ID, {
            v: 1,
            hostPort: "tunnel.example.test:443",
            chosenAt: FAKE_ENROLLED_AT,
          }),
        );
        yield* Effect.gen(function* () {
          const driver = yield* ConnectionDriver.ConnectionDriver;
          for (const round of [2, 3, 4]) {
            const prepared = yield* Effect.scoped(
              Effect.map(
                driver.connect(entryOf([RELAY]), () => Effect.void),
                (lease) => lease.prepared,
              ),
            );
            expect(prepared.e2e).toBeUndefined();
            expect(mac.connections).toHaveLength(round);
          }
        }).pipe(Effect.provide(h.layer));
        mac.close();
      }).pipe(Effect.scoped),
    60_000,
  );

  it.live(
    "the updater for an outdated host is a plaintext socket too: refused, or the user's choice",
    () =>
      Effect.gen(function* () {
        // Attack covered: a descriptor that claims an old protocol sends a client that
        // connects encrypted to the updater's bare `/ws` socket, in plaintext, on one tap.
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
        const { trust } = memoryTrust();
        const h = yield* harness({ e2e: platform(mac, trust), relayList: RELAY_LIST });
        const forUpdate = Effect.gen(function* () {
          const resolver = yield* ConnectionResolver.ConnectionResolver;
          return yield* resolver.prepareForUpdate(entryOf([RELAY]));
        }).pipe(Effect.provide(h.layer));
        const proofOf = (socketUrl: string) => new URL(socketUrl).searchParams.get("dpop");
        // First use or not, the updater's plaintext socket needs a choice the user already
        // made; the updater does not offer one (no screen would ask), it names the other way.
        const refused = {
          _tag: "ConnectionBlockedError",
          reason: "unsupported",
          detail:
            "Studio connects encrypted over T3 Connect, and its updater can't. Update it on the Mac, or add a direct (LAN or Tailscale) connection and update over that.",
        };
        const first = yield* Effect.flip(forUpdate);
        expect(first).toMatchObject(refused);
        expect(first).not.toHaveProperty("plaintextOffer");
        yield* Effect.promise(() =>
          trust.rememberServerKey(ENVIRONMENT_ID, mac.publicKey, FAKE_ENROLLED_AT),
        );
        expect(yield* Effect.flip(forUpdate)).toMatchObject(refused);

        // A choice made for another tunnel address does not carry over to this one.
        yield* Effect.promise(() =>
          trust.setPlaintextChoice(ENVIRONMENT_ID, {
            v: 1,
            hostPort: "old-tunnel.example.test:443",
            chosenAt: FAKE_ENROLLED_AT,
          }),
        );
        expect(yield* Effect.flip(forUpdate)).toMatchObject(refused);

        yield* Effect.promise(() =>
          trust.setPlaintextChoice(ENVIRONMENT_ID, {
            v: 1,
            hostPort: "tunnel.example.test:443",
            chosenAt: FAKE_ENROLLED_AT,
          }),
        );
        const chosen = yield* forUpdate;
        expect(chosen.prepared.plaintextChosen).toBe(true);
        expect(proofOf(chosen.prepared.socketUrl)).toBe(`proof:${TUNNEL}/ws!plain`);
        mac.close();
      }).pipe(Effect.scoped),
  );

  it.live(
    "upgrade-header platforms (the phone): the first connection is already encrypted",
    () =>
      Effect.gen(function* () {
        // The first-contact gap: phones and the desktop app open the socket before any
        // descriptor is read, so they learned session mode from the first `ServerConfig` of a
        // plaintext socket, and their whole first session passed the carrier in plaintext.
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
        const { trust } = memoryTrust();
        const options = {
          e2e: platform(mac, trust),
          relayList: RELAY_LIST,
          config: OFFERING_CONFIG,
          upgradeHeaders: true,
        };
        const h = yield* harness(options);
        const fiber = yield* connect(h, entryOf([RELAY])).pipe(Effect.forkChild);
        const connection = yield* answerConfig(mac);
        expect((yield* Fiber.join(fiber)).prepared.e2e).toBe(true);
        // The credential that would have been on the upgrade headers is inside message 3.
        expect(connection.message3()?.session).toEqual({
          url: expect.stringMatching(/^\/ws(\?|$)/),
          authorization: "DPoP cached-access-token",
          dpop: `proof:${TUNNEL}/api/e2e/ws#${connection.transcript()}`,
        });
        expect(h.sockets).toEqual([]);
        // No HTTP request was added to get there.
        expect(h.fetch.calls).toEqual([]);

        // A new run of the app: the same, now against the remembered key.
        const restarted = yield* harness(options);
        const again = yield* connect(restarted, entryOf([RELAY])).pipe(Effect.forkChild);
        yield* answerConfig(mac, 1);
        expect((yield* Fiber.join(again)).prepared.e2e).toBe(true);
        expect(restarted.sockets).toEqual([]);
        expect(restarted.fetch.calls).toEqual([]);
        mac.close();
      }).pipe(Effect.scoped),
    60_000,
  );

  it.live(
    "attack: an active carrier on first use gets a login for its own handshake, and the real server's answer is then a visible stop",
    () =>
      Effect.gen(function* () {
        // The residual without the Mac's pairing code: whoever answers the first encrypted
        // connection is remembered. Covered: what that answer gets (a login bound to its
        // handshake, so it cannot be replayed to the server) and that it cannot stay hidden.
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
        const impostor = fakeMac({ environmentId: ENVIRONMENT_ID });
        const { trust } = memoryTrust();
        const intercepted = yield* harness({
          e2e: platform(impostor, trust),
          relayList: RELAY_LIST,
        });
        const fiber = yield* connect(intercepted, entryOf([RELAY])).pipe(Effect.forkChild);
        const answered = yield* answerConfig(impostor);
        yield* Fiber.join(fiber);
        const login = answered.message3()?.session as { readonly dpop: string };
        expect(login.dpop).toBe(`proof:${TUNNEL}/api/e2e/ws#${answered.transcript()}`);
        expect(intercepted.sockets).toEqual([]);

        // The real server answers next: a different key stops the connection, never plaintext.
        const real = yield* harness({ e2e: platform(mac, trust), relayList: RELAY_LIST });
        const error = yield* connect(real, entryOf([RELAY])).pipe(Effect.scoped, Effect.flip);
        expect(error).toMatchObject({ _tag: "ConnectionBlockedError", reason: "configuration" });
        expect(mac.connections[0]!.message3()).toBeUndefined();
        expect(real.sockets).toEqual([]);
        mac.close();
        impostor.close();
      }).pipe(Effect.scoped),
    60_000,
  );

  it.live(
    "media, a file upload and a reconnect all go through the session, none to the tunnel",
    () =>
      Effect.gen(function* () {
        // Bug covered: a session-mode connection whose attachments, images or uploads still
        // use the tunnel address in plaintext, or stop working after the socket drops.
        const image = Uint8Array.from({ length: 70_000 }, (_, i) => (i * 31) % 251);
        const upload = Uint8Array.from({ length: 90_000 }, (_, i) => (i * 17) % 253);
        const uploads = new Map<EncryptedStream, Uint8Array[]>();
        const heads = new Map<EncryptedStream, RequestHead>();
        const paths: string[] = [];
        const answer = (stream: EncryptedStream, head: RequestHead) => {
          const body = head.m === "GET" ? image : encoder.encode(String(size(uploads.get(stream))));
          void (async () => {
            await stream.respond({ s: 200, h: [["content-type", "application/octet-stream"]] });
            for (let at = 0; at < body.length; at += 16 * 1024) {
              await stream.writeBody(
                body.subarray(at, at + 16 * 1024),
                at + 16 * 1024 >= body.length,
              );
            }
          })();
        };
        const mac = fakeMac({
          environmentId: ENVIRONMENT_ID,
          onRequest: (head, stream, fin) => {
            paths.push(`${head.m} ${head.p}`);
            heads.set(stream, head);
            uploads.set(stream, []);
            if (fin) answer(stream, head);
          },
          onBody: (stream, bytes, fin) => {
            uploads.get(stream)!.push(bytes.slice());
            stream.consume(bytes.length);
            if (fin) answer(stream, heads.get(stream)!);
          },
        });
        const { trust } = memoryTrust();
        const h = yield* harness({
          e2e: platform(mac, trust),
          relayList: RELAY_LIST,
          descriptor: OFFERING_DESCRIPTOR,
        });
        yield* Effect.gen(function* () {
          const driver = yield* ConnectionDriver.ConnectionDriver;
          const service = Option.getOrThrow(yield* Effect.serviceOption(E2eClient.E2eClient));
          const roundTrip = (base: string) =>
            Effect.promise(async () => {
              const shown = await service.fetch(`${base}/attachments/shot.png`);
              const sent = await service.fetch(`${base}/api/attachments/upload`, {
                method: "POST",
                body: upload,
              });
              return {
                image: new Uint8Array(await shown.arrayBuffer()),
                stored: await sent.text(),
              };
            });
          for (const index of [0, 1]) {
            const fiber = yield* driver
              .connect(entryOf([RELAY]), () => Effect.void)
              .pipe(Effect.forkChild);
            const connection = yield* answerConfig(mac, index);
            const lease = yield* Fiber.join(fiber);
            expect(lease.prepared.e2e).toBe(true);
            const result = yield* roundTrip(lease.prepared.httpBaseUrl);
            expect(result.image).toEqual(image);
            expect(result.stored).toBe(String(upload.length));
            // The relay or the network drops the socket; the next round is the reconnect.
            connection.drop();
          }
          expect(mac.connections).toHaveLength(2);
        }).pipe(Effect.provide(h.layer), Effect.scoped);
        expect(paths).toEqual([
          "GET /attachments/shot.png",
          "POST /api/attachments/upload",
          "GET /attachments/shot.png",
          "POST /api/attachments/upload",
        ]);
        // The tunnel itself saw each login being prepared and nothing of the above.
        expect(h.sockets).toEqual([]);
        expect(
          h.fetch.calls.filter((call) => !/websocket-ticket|well-known/.test(call.url)),
        ).toEqual([]);
        mac.close();
      }).pipe(Effect.scoped),
    60_000,
  );

  it.live(
    "a direct route paired with its own token keeps its plaintext socket, key remembered or not",
    () =>
      Effect.gen(function* () {
        // Session mode carries the T3 Connect login only. A paired token is a bearer token: it
        // has no key to prove a handshake with, so it stays off the encrypted socket.
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
        const { trust } = memoryTrust();
        yield* Effect.promise(() =>
          trust.rememberServerKey(ENVIRONMENT_ID, mac.publicKey, FAKE_ENROLLED_AT),
        );
        const h = yield* harness({ e2e: platform(mac, trust), descriptor: OFFERING_DESCRIPTOR });
        const lease = yield* connect(h, entryOf([LAN, TAILNET]));
        expect(lease.prepared.e2e).toBeUndefined();
        expect(connectionEncryption(lease.prepared)).toBeUndefined();
        expect(mac.connections).toHaveLength(0);
        expect(h.sockets).toHaveLength(1);
        mac.close();
      }).pipe(Effect.scoped),
  );
});

describe("session mode on a direct route signed in with T3 Connect", () => {
  const rememberKey = (
    trust: ReturnType<typeof memoryTrust>["trust"],
    mac: ReturnType<typeof fakeMac>,
  ) =>
    Effect.promise(() => trust.rememberServerKey(ENVIRONMENT_ID, mac.publicKey, FAKE_ENROLLED_AT));
  const choose = (trust: ReturnType<typeof memoryTrust>["trust"], hostPort: string) =>
    Effect.promise(() =>
      trust.setPlaintextChoice(ENVIRONMENT_ID, { v: 1, hostPort, chosenAt: FAKE_ENROLLED_AT }),
    );
  type SessionLogin = {
    readonly url: string;
    readonly dpop: string;
    readonly authorization?: string;
  };

  it.live(
    "a home LAN address: the T3 Connect login rides the encrypted socket, its proof naming that address",
    () =>
      Effect.gen(function* () {
        // Gate covered: the owner's phone at home prefers the LAN route it learned over T3
        // Connect, and the server grants an added phone's key its owner rights only inside the
        // encrypted socket. Over plain `/ws` it never had them.
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
        const { trust } = memoryTrust();
        yield* rememberKey(trust, mac);
        const h = yield* harness({ e2e: platform(mac, trust), descriptor: OFFERING_DESCRIPTOR });
        const fiber = yield* connect(h, entryOf([LEARNED_LAN])).pipe(Effect.forkChild);
        const connection = yield* answerConfig(mac);
        const lease = yield* Fiber.join(fiber);
        expect(lease.prepared).toMatchObject({
          e2e: true,
          httpBaseUrl: "https://studio-env.e2e.invalid",
          displayBaseUrl: `${HOME_LAN}/`,
          httpAuthorization: null,
          plain: { httpBaseUrl: `${HOME_LAN}/`, httpAuthorization: { _tag: "Dpop" } },
        });
        expect(lease.prepared.target).toEqual(LEARNED_LAN.target);
        expect(connectionEncryption(lease.prepared)).toBe("end-to-end");
        expect(h.sockets).toEqual([]);
        expect(mac.connections.map((c) => c.url)).toEqual(["ws://192.168.1.20:3773/api/e2e/ws"]);
        const login = connection.message3()?.session as SessionLogin;
        const upgrade = new URL(login.url, "https://x.invalid");
        expect(upgrade.pathname).toBe("/ws");
        expect(upgrade.searchParams.get("wsTicket")).toBe("ticket-1");
        expect(upgrade.searchParams.get("dpop")).toBeNull();
        // The URL the server rebuilds from the upgrade's Host on this route, not the tunnel's.
        expect(login.dpop).toBe(`proof:${HOME_LAN}/api/e2e/ws#${connection.transcript()}`);
        // No relay round trip and no extra one: the descriptor and ticket the route always used.
        expect(yield* Ref.get(h.relayCalls)).toBe(0);
        expect(h.fetch.calls.map((call) => `${call.method} ${call.url}`)).toEqual([
          `GET ${HOME_LAN}/.well-known/t3/environment`,
          `POST ${HOME_LAN}/api/auth/websocket-ticket/rpc`,
        ]);
        mac.close();
      }).pipe(Effect.scoped),
    60_000,
  );

  it.live(
    "a phone on Tailscale Serve: the header login goes inside, nothing goes out before the socket",
    () =>
      Effect.gen(function* () {
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
        const { trust } = memoryTrust();
        yield* rememberKey(trust, mac);
        const h = yield* harness({
          e2e: platform(mac, trust),
          config: OFFERING_CONFIG,
          upgradeHeaders: true,
        });
        const fiber = yield* connect(h, entryOf([LEARNED_SERVE])).pipe(Effect.forkChild);
        const connection = yield* answerConfig(mac);
        const lease = yield* Fiber.join(fiber);
        expect(lease.prepared).toMatchObject({ e2e: true, displayBaseUrl: `${SERVE}/` });
        expect(mac.connections.map((c) => c.url)).toEqual([
          "wss://studio.tail0000.ts.net:3773/api/e2e/ws",
        ]);
        const login = connection.message3()?.session as SessionLogin;
        expect(login.authorization).toBe("DPoP cached-access-token");
        expect(new URL(login.url, "https://x.invalid").pathname).toBe("/ws");
        expect(login.dpop).toBe(`proof:${SERVE}/api/e2e/ws#${connection.transcript()}`);
        expect(h.fetch.calls).toEqual([]);
        expect(h.sockets).toEqual([]);
        mac.close();
      }).pipe(Effect.scoped),
    60_000,
  );

  it.live.each([
    ["a server that does not offer it", { descriptor: DESCRIPTOR }],
    ["a phone that opens its socket before any descriptor", { upgradeHeaders: true }],
  ] as const)(
    "first use, %s: the route connects as it did before, nothing tried",
    ([, options]) =>
      Effect.gen(function* () {
        // A device that has never reached this server encrypted has nothing to protect yet on
        // a route the relay does not carry, and the server's own word is all it can go on.
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
        const { trust } = memoryTrust();
        const h = yield* harness({ e2e: platform(mac, trust), ...options });
        const route = "upgradeHeaders" in options ? LEARNED_SERVE : LEARNED_LAN;
        const lease = yield* connect(h, entryOf([route]));
        expect(lease.prepared.e2e).toBeUndefined();
        expect(connectionEncryption(lease.prepared)).toBeUndefined();
        expect(mac.connections).toEqual([]);
        expect(h.sockets).toHaveLength(1);
        mac.close();
      }).pipe(Effect.scoped),
    60_000,
  );

  it.live(
    "first use with a server that offers it: encrypted, and from then on never plaintext by itself",
    () =>
      Effect.gen(function* () {
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
        const { trust } = memoryTrust();
        const h = yield* harness({ e2e: platform(mac, trust), descriptor: OFFERING_DESCRIPTOR });
        const fiber = yield* connect(h, entryOf([LEARNED_LAN])).pipe(
          Effect.scoped,
          Effect.forkChild,
        );
        yield* answerConfig(mac);
        expect((yield* Fiber.join(fiber)).prepared.e2e).toBe(true);
        expect(yield* seenKey(trust)).toEqual(mac.publicKey);

        // The same route, its encrypted socket now blocked: an error with the choice, no
        // plaintext socket.
        const attempts: string[] = [];
        const blocked = yield* harness({
          e2e: platform(mac, trust, { openSocket: refusedSocket(attempts) }),
          descriptor: DESCRIPTOR,
        });
        const error = yield* connect(blocked, entryOf([LEARNED_LAN])).pipe(
          Effect.scoped,
          Effect.flip,
        );
        expect(error).toMatchObject({ _tag: "ConnectionTransientError", plaintextOffer: true });
        expect(attempts).toEqual(["ws://192.168.1.20:3773/api/e2e/ws"]);
        expect(blocked.sockets).toEqual([]);
        mac.close();
      }).pipe(Effect.scoped),
    60_000,
  );

  it.live(
    "first use, a socket that cannot be made: plaintext as before, unchosen, and it rests after two",
    () =>
      Effect.gen(function* () {
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
        const { trust, items } = memoryTrust();
        const attempts: string[] = [];
        const h = yield* harness({
          e2e: platform(mac, trust, { openSocket: refusedSocket(attempts) }),
          descriptor: OFFERING_DESCRIPTOR,
        });
        // One build, as in an app: the rest is this run's memory.
        const services = yield* Layer.build(h.layer);
        for (const [round, tried] of [
          [1, 1],
          [2, 2],
          [3, 2],
        ] as const) {
          const lease = yield* Effect.gen(function* () {
            const driver = yield* ConnectionDriver.ConnectionDriver;
            return yield* driver.connect(entryOf([LEARNED_LAN]), () => Effect.void);
          }).pipe(Effect.provide(services), Effect.scoped);
          expect(lease.prepared.e2e).toBeUndefined();
          expect(connectionEncryption(lease.prepared)).toBeUndefined();
          expect(attempts).toHaveLength(tried);
          expect(h.sockets).toHaveLength(round);
          // Its login does not say the user chose it, because nobody did.
          expect(new URL(h.sockets[round - 1]!.url).searchParams.get("dpop")).toBe(
            `proof:${HOME_LAN}/ws`,
          );
        }
        expect([...items.keys()]).toEqual([]);
        mac.close();
      }).pipe(Effect.scoped),
    60_000,
  );

  it.live(
    "the user's choice is per address: one for the T3 Connect tunnel does not open the LAN",
    () =>
      Effect.gen(function* () {
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
        const { trust } = memoryTrust();
        yield* rememberKey(trust, mac);
        const attempts: string[] = [];
        const h = yield* harness({
          e2e: platform(mac, trust, { openSocket: refusedSocket(attempts) }),
          descriptor: OFFERING_DESCRIPTOR,
        });
        yield* choose(trust, "tunnel.example.test:443");
        expect(
          yield* connect(h, entryOf([LEARNED_LAN])).pipe(Effect.scoped, Effect.flip),
        ).toMatchObject({ plaintextOffer: true });
        expect(h.sockets).toEqual([]);

        yield* choose(trust, "192.168.1.20:3773");
        const lease = yield* connect(h, entryOf([LEARNED_LAN]));
        // Encrypted first, then the plaintext socket, which says it was chosen.
        expect(attempts).toHaveLength(2);
        expect(lease.prepared).toMatchObject({ plaintextChosen: true });
        expect(connectionEncryption(lease.prepared)).toBe("none-chosen");
        expect(h.sockets).toHaveLength(1);
        expect(new URL(h.sockets[0]!.url).searchParams.get("dpop")).toBe(
          `proof:${HOME_LAN}/ws!plain`,
        );
        mac.close();
      }).pipe(Effect.scoped),
    60_000,
  );

  it.live("attack: another key on the LAN address stops there, choice or not", () =>
    Effect.gen(function* () {
      // Attack covered: a host on the LAN answers at the Mac's address with its own key.
      // Falling back to `/ws` would hand it the login the encrypted socket withheld.
      const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
      const impostor = fakeMac({ environmentId: ENVIRONMENT_ID });
      const { trust } = memoryTrust();
      yield* rememberKey(trust, mac);
      yield* choose(trust, "192.168.1.20:3773");
      const h = yield* harness({
        e2e: platform(impostor, trust),
        descriptor: OFFERING_DESCRIPTOR,
      });
      const error = yield* connect(h, entryOf([LEARNED_LAN])).pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "ConnectionBlockedError", identityChanged: true });
      expect(h.sockets).toEqual([]);
      expect(impostor.connections[0]!.message3()).toBeUndefined();
      mac.close();
      impostor.close();
    }).pipe(Effect.scoped),
  );

  it.live(
    "through the registry: the LAN's offer, choosing it, and taking it back",
    () =>
      Effect.gen(function* () {
        const mac = fakeMac({ environmentId: ENVIRONMENT_ID });
        const { trust } = memoryTrust();
        yield* rememberKey(trust, mac);
        const attempts: string[] = [];
        const h = yield* harness({
          e2e: platform(mac, trust, { openSocket: refusedSocket(attempts) }),
          descriptor: OFFERING_DESCRIPTOR,
        });
        yield* Effect.gen(function* () {
          const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
          yield* registry.start;
          yield* awaitState(registry, (state) => state.lastFailure?.plaintextOffer === true);
          expect(h.sockets).toEqual([]);

          yield* registry.connectWithoutEncryption(ENVIRONMENT_ID);
          const chosen = yield* awaitState(registry, (state) => state.phase === "connected");
          expect(chosen.encryption).toBe("none-chosen");
          expect(new URL(h.sockets[0]!.url).host).toBe("192.168.1.20:3773");
          expect(new URL(h.sockets[0]!.url).searchParams.get("dpop")).toBe(
            `proof:${HOME_LAN}/ws!plain`,
          );

          yield* registry.stopConnectingWithoutEncryption(ENVIRONMENT_ID);
          yield* awaitState(
            registry,
            (state) => state.phase !== "connected" && state.lastFailure?.plaintextOffer === true,
          );
          expect(h.sockets).toHaveLength(1);
          expect(h.sockets[0]!.readyState).toBe(3);
        }).pipe(Effect.provide(registryOver(h, [LEARNED_LAN])));
        mac.close();
      }).pipe(Effect.scoped),
    60_000,
  );

  it("routes that race keep their own outcome: a changed key on one stops only that one", () => {
    const memory = E2eClient.makeSessionModeMemory(realClock);
    memory.ended(ENVIRONMENT_ID, `${HOME_LAN}/`, { state: "blocked", reason: "identity-changed" });
    memory.preparing(ENVIRONMENT_ID, `${SERVE}/`);
    memory.ended(ENVIRONMENT_ID, `${SERVE}/`, { state: "blocked", reason: "session-invalid" });
    expect(memory.next(ENVIRONMENT_ID, `${HOME_LAN}/`)).toBe("stop");
    expect(memory.next(ENVIRONMENT_ID, `${SERVE}/`)).toBe("plaintext");
    expect(memory.next(ENVIRONMENT_ID, TUNNEL)).toBe("plaintext-counted");
    memory.forget(ENVIRONMENT_ID);
    expect(memory.next(ENVIRONMENT_ID, `${HOME_LAN}/`)).toBe("plaintext-counted");
  });
});
