// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalFetch:off globalFetchInEffect:off globalDate:off globalDateInEffect:off -- Real Node servers, real WebSockets, and real client-runtime integration tests.
/**
 * End-to-end relay outage integration tests: real test servers (Mac + Desk) running the real
 * auth HTTP API and `/api/e2e/ws` encrypted socket, driven by the real `@t3tools/client-runtime`
 * authorization and E2E client layers, with a controllable relay that answers 504, hangs, is
 * unreachable, returns definite "no", or recovers.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import { WebSocket as UndiciWebSocket } from "undici";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  layerRemoteEnvironmentAuthorization,
  RemoteEnvironmentAuthorization,
  TokenStore,
} from "@t3tools/client-runtime/authorization";
import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  ConnectionTimings,
  connectionRecovery,
  presentConnectionState,
  RelayConnectionTarget,
  type ConnectionCatalogEntry,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import {
  E2eClient,
  layer as layerE2eClient,
  sessionModeConnection,
  sessionModePin,
} from "@t3tools/client-runtime/e2e/client";
import { ClientCapabilities } from "@t3tools/client-runtime/platform";
import {
  ManagedRelay,
  RELAY_OUTAGE_DIRECT_HINT,
  RELAY_UNAVAILABLE_TITLE,
} from "@t3tools/client-runtime/relay";
import { layerRemoteHttpClient, WebSocketUpgradeHeaders } from "@t3tools/client-runtime/rpc";
import {
  AuthOwnerConnectScopes,
  EnvironmentHttpApi,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts";
import {
  RelayAuthInvalidError,
  RelayEnvironmentConnectNotAuthorizedError,
  type RelayManagedEndpoint,
} from "@t3tools/contracts/relay";
import {
  computeDpopAccessTokenHash,
  computeDpopJwkThumbprint,
  DPOP_HANDSHAKE_CLAIM,
  DPOP_PLAINTEXT_CLAIM,
  type DpopPublicJwk,
} from "@t3tools/shared/dpop";
import { wireFromWebSocket } from "@t3tools/shared/e2e/client/rpcSocket";
import {
  startE2eClient,
  type E2eClientEvent,
  type E2eOutcome,
} from "@t3tools/shared/e2e/client/socket";
import {
  createClientTrustStore,
  type ClientTrustStorage,
  type ClientTrustStore,
} from "@t3tools/shared/e2e/client/trustStore";
import { nodeNoisePrimitives } from "@t3tools/shared/e2e/node";
import type { StreamClock } from "@t3tools/shared/e2e/streams";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";

import { CLOUD_LINKED_USER_ID } from "../cloud/config.ts";
import * as ServerConfig from "../config.ts";
import * as Devices from "../e2e/E2eDeviceStore.ts";
import * as Enrollment from "../e2e/E2eEnrollment.ts";
import * as E2eRequire from "../e2e/E2eRequire.ts";
import * as E2eSessionLogin from "../e2e/E2eSessionLogin.ts";
import {
  E2E_SOCKET_PATH,
  E2eSwitch,
  HalfOpenTables,
  serveE2eSocket,
  type E2eSessionContext,
} from "../e2e/E2eSocket.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { layerTransportSecurity } from "../httpSecurity.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as SessionStore from "./SessionStore.ts";
import {
  claimOwnerPhonePairing,
  loadTrustedOwnerKeys,
  ownerPhonePairingProof,
  removeOwnerKey,
  resetTrustedOwnerKeysForTest,
  startOwnerPhonePairing,
} from "./TrustedOwnerKeys.ts";
import * as AuthHttp from "./http.ts";

class AuthApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}

interface DpopKey {
  readonly privateKey: NodeCrypto.KeyObject;
  readonly publicJwk: DpopPublicJwk;
  readonly thumbprint: string;
}

function makeDpopKey(): DpopKey {
  const { publicKey, privateKey } = NodeCrypto.generateKeyPairSync("ec", {
    namedCurve: "P-256",
  });
  const exported = publicKey.export({ format: "jwk" });
  const publicJwk: DpopPublicJwk = {
    kty: "EC",
    crv: "P-256",
    x: String(exported.x),
    y: String(exported.y),
  };
  return { privateKey, publicJwk, thumbprint: computeDpopJwkThumbprint(publicJwk) };
}

function makeRealDpopSigner(key: DpopKey, getClockSkewSeconds: () => number = () => 0) {
  return ManagedRelay.ManagedRelayDpopSigner.of({
    thumbprint: Effect.succeed(key.thumbprint),
    createProof: (input) =>
      Effect.sync(() => {
        const header = Buffer.from(
          JSON.stringify({ typ: "dpop+jwt", alg: "ES256", jwk: key.publicJwk }),
          "utf8",
        ).toString("base64url");
        const nowSeconds = Math.floor(Date.now() / 1_000) + getClockSkewSeconds();
        const payload = Buffer.from(
          JSON.stringify({
            htm: input.method,
            htu: input.url,
            jti: NodeCrypto.randomUUID(),
            iat: nowSeconds,
            ...(input.accessToken === undefined
              ? {}
              : { ath: computeDpopAccessTokenHash(input.accessToken) }),
            ...(input.handshake === undefined ? {} : { [DPOP_HANDSHAKE_CLAIM]: input.handshake }),
            ...(input.plaintextChosen === true ? { [DPOP_PLAINTEXT_CLAIM]: true } : {}),
          }),
          "utf8",
        ).toString("base64url");
        const signature = NodeCrypto.sign("sha256", Buffer.from(`${header}.${payload}`, "utf8"), {
          key: key.privateKey,
          dsaEncoding: "ieee-p1363",
        }).toString("base64url");
        return `${header}.${payload}.${signature}`;
      }),
  });
}

function makeMemoryTrustStore(backing = new Map<string, string | Uint8Array>()): ClientTrustStore {
  const storage: ClientTrustStorage = {
    keyFormat: "bytes",
    transact: async (_keys, _mode, operation) => {
      const staged = new Map(backing);
      const deleted = new Set<string>();
      const result = operation({
        get: (key) => (deleted.has(key) ? undefined : staged.get(key)),
        set: (key, value) => {
          deleted.delete(key);
          staged.set(key, typeof value === "string" ? value : value.slice());
        },
        delete: (key) => {
          deleted.add(key);
        },
      });
      backing.clear();
      for (const [k, v] of staged) backing.set(k, v);
      return result;
    },
    announcePinChange: () => {},
    watchPin: () => () => {},
  };
  return createClientTrustStore(storage);
}

const realStreamClock: StreamClock = {
  now: () => performance.now(),
  schedule: (delay, run) => {
    const timer = setTimeout(run, delay);
    return () => clearTimeout(timer);
  },
};

interface TestServer {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly port: number;
  readonly lanOrigin: string;
  readonly auth: EnvironmentAuth.EnvironmentAuth["Service"];
  readonly sessions: SessionStore.SessionStore["Service"];
  readonly devices: Devices.E2eDeviceStore["Service"];
  readonly e2eContexts: Array<E2eSessionContext>;
  readonly stats: {
    ownerChallenges: number;
    ownerTokens: number;
    oauthTokens: number;
  };
  readonly capturedOwnerTokenRequests: Array<{
    readonly host: string;
    readonly proto: string;
    readonly dpop: string;
    readonly challenge: string;
  }>;
}

const startRealServer = Effect.fnUntraced(function* (input: {
  readonly environmentId: string;
  readonly label: string;
  readonly oldServer?: boolean;
}) {
  const environmentId = EnvironmentId.make(input.environmentId);
  const e2eContexts: Array<E2eSessionContext> = [];
  const stats = { ownerChallenges: 0, ownerTokens: 0, oauthTokens: 0 };
  const capturedOwnerTokenRequests: TestServer["capturedOwnerTokenRequests"] = [];

  const descriptorRoute = HttpRouter.add(
    "GET",
    "/.well-known/t3/environment",
    Effect.succeed(
      HttpServerResponse.jsonUnsafe({
        environmentId,
        label: input.label,
        platform: { os: "darwin", arch: "arm64" },
        serverVersion: "0.0.0-test",
        orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
        capabilities: { repositoryIdentity: true, e2eSession: true },
      }),
    ),
  );
  const plainWsRoute = HttpRouter.add(
    "GET",
    "/ws",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const session = yield* auth
        .authenticateWebSocketUpgrade(request, "rpc")
        .pipe(Effect.orElseSucceed(() => undefined));
      return HttpServerResponse.empty({ status: session ? 204 : 401 });
    }),
  );
  const innerProbeRoute = HttpRouter.add(
    "POST",
    "/api/observability/v1/traces",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const session = yield* auth
        .authenticateHttpRequest(request)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (!session) return HttpServerResponse.empty({ status: 401 });
      return HttpServerResponse.jsonUnsafe({
        subject: session.subject,
        sessionId: session.sessionId,
      });
    }),
  );
  const e2eRoute = Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* HttpRouter.HttpRouter;
      yield* router.add(
        "GET",
        E2E_SOCKET_PATH,
        serveE2eSocket({
          tables: new HalfOpenTables(),
          router,
          authenticateSession: E2eSessionLogin.authenticate,
          serveRpc: (context) =>
            Effect.andThen(
              Effect.sync(() => {
                e2eContexts.push(context);
              }),
              Effect.never,
            ),
        }),
      );
    }),
  );

  // Intercept HTTP traffic to count calls, capture proofs for replay attacks, and simulate an
  // older server (404 on `/api/auth/owner-challenge` and `/api/auth/owner-token`).
  const spyMiddleware = HttpRouter.middleware(
    Effect.succeed((httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const path = new URL(request.url, "http://spy.invalid").pathname;
        if (
          input.oldServer &&
          (path === "/api/auth/owner-challenge" || path === "/api/auth/owner-token")
        ) {
          return HttpServerResponse.empty({ status: 404 });
        }
        if (path === "/api/auth/owner-challenge") stats.ownerChallenges += 1;
        if (path === "/oauth/token") stats.oauthTokens += 1;
        if (path === "/api/auth/owner-token") {
          stats.ownerTokens += 1;
          const rawText = yield* request.text.pipe(Effect.orElseSucceed(() => ""));
          let challenge = "";
          try {
            const parsed = JSON.parse(rawText) as { challenge?: string };
            challenge = parsed.challenge ?? "";
          } catch {
            // ignore
          }
          if (request.headers.dpop) {
            capturedOwnerTokenRequests.push({
              host: request.headers.host ?? "",
              proto: request.headers["x-forwarded-proto"] ?? "http",
              dpop: request.headers.dpop,
              challenge,
            });
          }
        }
        return yield* httpEffect;
      }),
    ),
  );

  const authApi = HttpApiBuilder.layer(AuthApi).pipe(
    Layer.provide(AuthHttp.layer),
    Layer.provide(layerTransportSecurity),
    Layer.provide(AuthHttp.layerAuthenticatedAuth),
    Layer.provide(HttpPlatform.layer.pipe(Layer.provideMerge(Etag.layerWeak))),
  );
  const configLayer = ServerConfig.layerTest(process.cwd(), {
    prefix: `t3-relayfree-${input.environmentId}-`,
  }).pipe(Layer.provide(NodeServices.layer));
  const envLayer = Layer.mergeAll(
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(environmentId),
    }),
    Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(environmentId),
      getDescriptor: Effect.succeed({
        environmentId,
        label: input.label,
        platform: { os: "darwin" as const, arch: "arm64" as const },
        serverVersion: "0.0.0-test",
        orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
        capabilities: { repositoryIdentity: true, e2eSession: true },
      }),
    }),
  );
  const linkedLayer = Layer.effectDiscard(
    Effect.flatMap(ServerSecretStore.ServerSecretStore, (secrets) =>
      secrets.set(CLOUD_LINKED_USER_ID, new TextEncoder().encode("owner-acct")),
    ),
  );
  const storageLayer = linkedLayer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(SqlitePersistence.layerMemory, ServerSecretStore.layer, envLayer),
    ),
    Layer.provideMerge(configLayer),
  );
  const deviceAndRequireLayer = E2eRequire.layerActive.pipe(
    Layer.provideMerge(Enrollment.layer),
    Layer.provideMerge(Devices.layer),
    Layer.provideMerge(storageLayer),
  );
  const authLayer = EnvironmentAuth.layer.pipe(Layer.provideMerge(deviceAndRequireLayer));

  const routes = Layer.mergeAll(
    authApi,
    descriptorRoute,
    plainWsRoute,
    innerProbeRoute,
    e2eRoute,
  ).pipe(Layer.provide(spyMiddleware.layer));

  const services = yield* Layer.build(
    HttpRouter.serve(routes, { disableListenLog: true, disableLogger: true }).pipe(
      Layer.provideMerge(authLayer),
      Layer.provide(
        Layer.succeed(E2eSwitch, {
          maybeRun: () => Effect.void,
        }),
      ),
      Layer.provideMerge(
        NodeHttpServer.layer(
          () => {
            const server = NodeHttp.createServer();
            const patchHeaders = (req: NodeHttp.IncomingMessage) => {
              const virtualHost = req.headers["x-test-host"];
              const virtualProto = req.headers["x-test-proto"];
              if (typeof virtualHost === "string") req.headers.host = virtualHost;
              if (typeof virtualProto === "string") req.headers["x-forwarded-proto"] = virtualProto;
            };
            const origEmit = server.emit;
            server.emit = function (this: NodeHttp.Server, event: string | symbol) {
              if ((event === "request" || event === "upgrade") && arguments[1]) {
                patchHeaders(arguments[1] as NodeHttp.IncomingMessage);
              }
              return origEmit.apply(this, arguments as unknown as Parameters<typeof server.emit>);
            } as typeof server.emit;
            return server;
          },
          {
            port: 0,
            host: "127.0.0.1",
            websocket: { perMessageDeflate: true },
          },
        ),
      ),
      Layer.provideMerge(NodeServices.layer),
    ),
  );
  const address = Context.get(services, HttpServer.HttpServer).address;
  if (!("port" in address)) return yield* Effect.die("Expected a TCP address.");
  return {
    environmentId,
    label: input.label,
    port: address.port,
    lanOrigin: `http://127.0.0.1:${address.port}`,
    auth: Context.get(services, EnvironmentAuth.EnvironmentAuth),
    sessions: Context.get(services, SessionStore.SessionStore),
    devices: Context.get(services, Devices.E2eDeviceStore),
    e2eContexts,
    stats,
    capturedOwnerTokenRequests,
  } satisfies TestServer;
});

type RelayMode = "ok" | "504" | "hang" | "unreachable" | "link-removed" | "auth-invalid";

function makeVirtualHostRouter(hostToServer: ReadonlyMap<string, TestServer>) {
  const rewriteHttp = (urlString: string) => {
    const parsed = new URL(urlString);
    const target = hostToServer.get(parsed.host);
    if (!target) return null;
    return {
      actualUrl: `http://127.0.0.1:${target.port}${parsed.pathname}${parsed.search}`,
      host: parsed.host,
      proto: parsed.protocol === "https:" ? "https" : "http",
    };
  };

  // Use Node's http.request for virtual HTTPS hostnames so we can set the exact `Host` header
  // (WHATWG fetch forbids overriding `Host`). Real `http://127.0.0.1:<port>` goes straight through.
  const routingFetch: typeof globalThis.fetch = async (input, init) => {
    const reqUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const rewritten = rewriteHttp(reqUrl);
    if (!rewritten) return globalThis.fetch(input, init);
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    const headers: Record<string, string> = {
      host: rewritten.host,
      "x-forwarded-proto": rewritten.proto,
    };
    const sourceHeaders = init?.headers ?? (input instanceof Request ? input.headers : undefined);
    if (sourceHeaders) {
      new Headers(sourceHeaders).forEach((value, key) => {
        if (key.toLowerCase() !== "host") headers[key] = value;
      });
    }
    let bodyBuf: Buffer | undefined;
    if (init?.body !== undefined && init.body !== null) {
      if (typeof init.body === "string") bodyBuf = Buffer.from(init.body, "utf8");
      else if (init.body instanceof Uint8Array) bodyBuf = Buffer.from(init.body);
      else if (init.body instanceof ArrayBuffer) bodyBuf = Buffer.from(init.body);
      else if (init.body instanceof URLSearchParams)
        bodyBuf = Buffer.from(init.body.toString(), "utf8");
      else bodyBuf = Buffer.from(await new Response(init.body).arrayBuffer());
    } else if (input instanceof Request && method !== "GET" && method !== "HEAD") {
      bodyBuf = Buffer.from(await input.clone().arrayBuffer());
    }
    return await new Promise<Response>((resolve, reject) => {
      const req = NodeHttp.request(rewritten.actualUrl, { method, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const responseHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) {
              for (const item of v) responseHeaders.append(k, item);
            } else if (v !== undefined) {
              responseHeaders.set(k, v);
            }
          }
          const status = res.statusCode ?? 500;
          const body = status === 204 || status === 304 ? null : Buffer.concat(chunks);
          resolve(new Response(body, { status, headers: responseHeaders }));
        });
      });
      req.on("error", reject);
      if (init?.signal) {
        if (init.signal.aborted) {
          req.destroy(new Error("aborted"));
          return;
        }
        init.signal.addEventListener("abort", () => req.destroy(new Error("aborted")), {
          once: true,
        });
      }
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  };

  const routingOpenSocket = (wsUrl: string) => {
    const parsed = new URL(wsUrl);
    const target = hostToServer.get(parsed.host);
    if (!target) return wireFromWebSocket(new WebSocket(wsUrl));
    const actualWs = `ws://127.0.0.1:${target.port}${parsed.pathname}${parsed.search}`;
    return wireFromWebSocket(
      new UndiciWebSocket(actualWs, {
        headers: {
          "x-test-host": parsed.host,
          "x-test-proto": parsed.protocol === "wss:" ? "https" : "http",
        },
      }) as unknown as WebSocket,
    );
  };

  return { routingFetch, routingOpenSocket };
}

interface PhoneRuntimeOptions {
  readonly key: DpopKey;
  readonly servers: ReadonlyArray<{
    readonly server: TestServer;
    readonly tunnelEndpoint: RelayManagedEndpoint;
  }>;
  readonly hostToServer: ReadonlyMap<string, TestServer>;
  readonly getRelayMode: () => RelayMode;
  readonly persistedTokens: Map<string, TokenStore.RemoteDpopAccessToken>;
  readonly persistedTrust: Map<string, string | Uint8Array>;
  readonly signedInRef: Ref.Ref<Option.Option<ClientCapabilities.CloudSessionIdentity>>;
  readonly getClockSkewSeconds?: () => number;
  readonly directAuthFallbackDelayMs?: number;
}

function makePhoneRuntime(options: PhoneRuntimeOptions) {
  const { routingFetch, routingOpenSocket } = makeVirtualHostRouter(options.hostToServer);
  const trust = makeMemoryTrustStore(options.persistedTrust);
  const relayCalls = { connect: 0, list: 0 };
  const serverById = new Map(
    options.servers.map(({ server, tunnelEndpoint }) => [
      server.environmentId,
      { server, tunnelEndpoint },
    ]),
  );

  const relayClient = ManagedRelay.ManagedRelayClient.of({
    relayUrl: "https://relay.example.test",
    listEnvironments: () => {
      relayCalls.list += 1;
      const mode = options.getRelayMode();
      if (mode === "504") {
        return Effect.fail(
          new ManagedRelay.ManagedRelayRequestFailedError({
            action: "list relay-managed environments",
            cause: new Error("504"),
            status: 504,
            traceId: "trace-list-504",
          }),
        );
      }
      if (mode === "hang") return Effect.never;
      if (mode === "unreachable") {
        return Effect.fail(
          new ManagedRelay.ManagedRelayRequestFailedError({
            action: "list relay-managed environments",
            transportFailed: true,
            cause: new TypeError("fetch failed"),
          }),
        );
      }
      return Effect.succeed([]);
    },
    connectEnvironment: ({ environmentId }) =>
      Effect.gen(function* () {
        relayCalls.connect += 1;
        const mode = options.getRelayMode();
        if (mode === "504") {
          return yield* new ManagedRelay.ManagedRelayRequestFailedError({
            action: "connect relay environment",
            cause: new Error("504"),
            status: 504,
            traceId: "trace-connect-504",
          });
        }
        if (mode === "hang") return yield* Effect.never;
        if (mode === "unreachable") {
          return yield* new ManagedRelay.ManagedRelayRequestFailedError({
            action: "connect relay environment",
            transportFailed: true,
            cause: new TypeError("fetch failed"),
          });
        }
        if (mode === "link-removed") {
          const relayError = new RelayEnvironmentConnectNotAuthorizedError({
            code: "environment_connect_not_authorized",
            reason: "environment_link_not_found",
            traceId: "trace-link-removed",
          });
          return yield* new ManagedRelay.ManagedRelayRequestFailedError({
            action: "connect relay environment",
            cause: relayError,
            relayError,
            traceId: relayError.traceId,
          });
        }
        if (mode === "auth-invalid") {
          const relayError = new RelayAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_bearer",
            traceId: "trace-auth-invalid",
          });
          return yield* new ManagedRelay.ManagedRelayRequestFailedError({
            action: "connect relay environment",
            cause: relayError,
            relayError,
            traceId: relayError.traceId,
          });
        }
        const entry = serverById.get(environmentId);
        if (!entry) return yield* Effect.die(`Unknown test environment ${environmentId}`);
        const link = yield* entry.server.auth
          .createPairingLink({
            scopes: AuthOwnerConnectScopes,
            subject: "cloud-connect",
            ttl: Duration.minutes(2),
            label: "T3 Connect connect",
            proofKeyThumbprint: options.key.thumbprint,
          })
          .pipe(Effect.orDie);
        return {
          environmentId,
          endpoint: entry.tunnelEndpoint,
          credential: link.credential,
          expiresAt: new Date(link.expiresAt.epochMilliseconds).toISOString(),
        };
      }),
    listDevices: () => Effect.die("unused"),
    createEnvironmentLinkChallenge: () => Effect.die("unused"),
    linkEnvironment: () => Effect.die("unused"),
    unlinkEnvironment: () => Effect.die("unused"),
    getEnvironmentStatus: () => Effect.die("unused"),
    registerDevice: () => Effect.die("unused"),
    unregisterDevice: () => Effect.die("unused"),
    registerLiveActivity: () => Effect.die("unused"),
    getAgentActivitySnapshot: () => Effect.die("unused"),
    resetTokenCache: Effect.void,
  });

  const tokenStore = TokenStore.RemoteDpopAccessTokenStore.of({
    get: (envId) => Effect.sync(() => Option.fromUndefinedOr(options.persistedTokens.get(envId))),
    put: (token) =>
      Effect.sync(() => {
        options.persistedTokens.set(token.environmentId, token);
      }),
    remove: (envId) =>
      Effect.sync(() => {
        options.persistedTokens.delete(envId);
      }),
  });

  const e2eLayer = layerE2eClient(
    {
      trust,
      primitives: nodeNoisePrimitives,
      enrolledAt: () => new Date().toISOString(),
      openSocket: routingOpenSocket,
      client: { surface: "mobile", appVersion: "0.0.0-test", os: "iOS" },
      clock: realStreamClock,
    },
    routingFetch,
  );

  const authLayer = layerRemoteEnvironmentAuthorization.pipe(
    Layer.provideMerge(e2eLayer),
    Layer.provide(
      Layer.mergeAll(
        layerRemoteHttpClient(routingFetch),
        Layer.succeed(WebSocketUpgradeHeaders, true),
        Layer.succeed(ConnectionTimings.ConnectionTimings, {
          ...ConnectionTimings.DEFAULT_CONNECTION_TIMINGS,
          directAuthFallbackDelayMs: options.directAuthFallbackDelayMs ?? 150,
        }),
        Layer.succeed(
          ManagedRelay.ManagedRelayDpopSigner,
          makeRealDpopSigner(options.key, options.getClockSkewSeconds),
        ),
        Layer.succeed(ManagedRelay.ManagedRelayClient, relayClient),
        Layer.succeed(ClientCapabilities.CloudSession, {
          identity: Ref.get(options.signedInRef),
          clerkToken: Effect.succeed("clerk-jwt-fixture"),
        }),
        Layer.succeed(ClientCapabilities.RelayDeviceIdentity, {
          deviceId: Effect.succeedSome("iphone-fixture"),
        }),
        Layer.succeed(TokenStore.RemoteDpopAccessTokenStore, tokenStore),
        Layer.succeed(
          ClientCapabilities.ClientPresentation,
          ClientCapabilities.ClientPresentation.of({
            metadata: { label: "Owner Phone", deviceType: "mobile", os: "iOS" },
          }),
        ),
      ),
    ),
  );

  return { authLayer, trust, relayCalls, routingFetch, routingOpenSocket };
}

/** Opens a real encrypted `/api/e2e/ws` session from an authorized session-mode connection. */
const openRealE2eSession = Effect.fnUntraced(function* (input: {
  readonly e2e: E2eClient["Service"];
  readonly remote: RemoteEnvironmentAuthorization["Service"];
  readonly entry: ConnectionCatalogEntry;
  readonly plain: PreparedConnection;
}) {
  const pin = yield* sessionModePin(input.e2e, input.entry);
  const prepared = yield* sessionModeConnection(
    input.e2e,
    input.plain,
    input.remote.proveSessionHandshake,
    pin,
  );
  if (!prepared.e2e || !prepared.session) {
    return yield* Effect.die(new Error("Expected an E2E session-mode prepared connection."));
  }
  const sessionLogin = prepared.session;
  // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- startE2eClient requires a plain Promise callback for per-handshake proof signing.
  const runProve = Effect.runPromiseWith(Context.empty());
  return yield* Effect.promise(async () => {
    let resolveOpen!: (ev: Extract<E2eClientEvent, { type: "open" }>) => void;
    let rejectOpen!: (err: unknown) => void;
    const openPromise = new Promise<Extract<E2eClientEvent, { type: "open" }>>((res, rej) => {
      resolveOpen = res;
      rejectOpen = rej;
    });
    const responses = new Map<number, (status: number) => void>();
    const handle = startE2eClient({
      address: prepared.socketUrl,
      environmentId: prepared.environmentId,
      primitives: nodeNoisePrimitives,
      trust: input.e2e.platform.trust,
      clock: realStreamClock,
      enrolledAt: () => new Date().toISOString(),
      openSocket: input.e2e.platform.openSocket,
      orchestrationProtocol: ORCHESTRATION_PROTOCOL_VERSION,
      client: input.e2e.platform.client,
      session: (handshake) =>
        runProve(sessionLogin.prove(handshake)).then((dpop) => ({
          url: sessionLogin.url,
          ...(sessionLogin.authorization === undefined
            ? {}
            : { authorization: sessionLogin.authorization }),
          dpop,
        })),
      retryDelay: () => undefined,
      onEvent: (event) => {
        if (event.type === "open") resolveOpen(event);
        else if (event.type === "response") {
          const cb = responses.get(event.stream.id);
          responses.delete(event.stream.id);
          cb?.(event.head.s);
        }
      },
    });
    const outcomePromise: Promise<E2eOutcome> = handle.done.then((outcome) => {
      rejectOpen(outcome);
      return outcome;
    });
    const opened = await openPromise;
    const postProbe = async (path: string, body: string): Promise<number> => {
      const stream = await opened.session.openStream(
        {
          m: "POST",
          p: path,
          h: [["content-type", "application/json"]],
          ws: false,
        },
        { fin: false },
      );
      const statusPromise = new Promise<number>((resolve) => {
        responses.set(stream.id, resolve);
      });
      await stream.writeBody(new TextEncoder().encode(body), true);
      return await statusPromise;
    };
    return {
      opened,
      postProbe,
      close: handle.close,
      done: outcomePromise,
      prepared,
    };
  });
});

const makeTrustFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-relayfree-trust-" });
  const trustPath = NodePath.join(dir, "trusted-owner-keys.json");
  loadTrustedOwnerKeys(trustPath);
  yield* Effect.addFinalizer(() => Effect.sync(resetTrustedOwnerKeysForTest));
  return trustPath;
});

function trustPhone(key: DpopKey) {
  const { code } = startOwnerPhonePairing();
  expect(claimOwnerPhonePairing(key.thumbprint, ownerPhonePairingProof(code, key.thumbprint))).toBe(
    "trusted",
  );
}

it.live(
  "connects the trusted owner phone to both Mac and Desk across LAN, Tailscale HTTPS, and tunnel addresses during 504, hanging, and unreachable relay outages — and returns to relay cleanly with zero duplicate sessions",
  () =>
    Effect.gen(function* () {
      yield* makeTrustFile;
      const ownerPhone = makeDpopKey();
      trustPhone(ownerPhone);

      const mac = yield* startRealServer({ environmentId: "env-mac-outage", label: "Owner Mac" });
      const desk = yield* startRealServer({
        environmentId: "env-desk-outage",
        label: "Owner Desk",
      });

      const macTunnel: RelayManagedEndpoint = {
        httpBaseUrl: "https://mac-tunnel.t3.codes",
        wsBaseUrl: "wss://mac-tunnel.t3.codes",
        providerKind: "cloudflare_tunnel",
      };
      const deskTunnel: RelayManagedEndpoint = {
        httpBaseUrl: "https://desk-tunnel.t3.codes",
        wsBaseUrl: "wss://desk-tunnel.t3.codes",
        providerKind: "cloudflare_tunnel",
      };
      const macLanUrl = "http://192.168.1.50:3773";
      const hostToServer = new Map<string, TestServer>([
        ["192.168.1.50:3773", mac],
        ["mac.tailnet.ts.net", mac],
        ["mac-tunnel.t3.codes", mac],
        ["desk.tailnet.ts.net", desk],
        ["desk-tunnel.t3.codes", desk],
      ]);

      let relayMode: RelayMode = "504";
      const persistedTokens = new Map<string, TokenStore.RemoteDpopAccessToken>([
        [
          mac.environmentId,
          new TokenStore.RemoteDpopAccessToken({
            environmentId: mac.environmentId,
            accountId: "owner-acct",
            label: mac.label,
            endpoint: macTunnel,
            accessToken: "expired-mac-token",
            expiresAtEpochMs: Date.now() - 60_000,
            dpopThumbprint: ownerPhone.thumbprint,
          }),
        ],
        [
          desk.environmentId,
          new TokenStore.RemoteDpopAccessToken({
            environmentId: desk.environmentId,
            accountId: "owner-acct",
            label: desk.label,
            endpoint: deskTunnel,
            accessToken: "expired-desk-token",
            expiresAtEpochMs: Date.now() - 60_000,
            dpopThumbprint: ownerPhone.thumbprint,
          }),
        ],
      ]);
      const persistedTrust = new Map<string, string | Uint8Array>();
      // As on the owner's phone before the outage, Desk's E2E server key was already remembered
      // from an earlier encrypted connection.
      const deskServerKey = yield* desk.devices
        .withIdentity((identity) => identity.publicKey())
        .pipe(Effect.orDie);
      yield* Effect.promise(() =>
        makeMemoryTrustStore(persistedTrust).rememberServerKey(
          desk.environmentId,
          deskServerKey,
          new Date().toISOString(),
        ),
      );
      const signedInRef = yield* Ref.make<Option.Option<ClientCapabilities.CloudSessionIdentity>>(
        Option.some({ accountId: "owner-acct" }),
      );

      const phone = makePhoneRuntime({
        key: ownerPhone,
        servers: [
          { server: mac, tunnelEndpoint: macTunnel },
          { server: desk, tunnelEndpoint: deskTunnel },
        ],
        hostToServer,
        getRelayMode: () => relayMode,
        persistedTokens,
        persistedTrust,
        signedInRef,
        directAuthFallbackDelayMs: 150,
      });

      yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization;
        const e2e = yield* E2eClient;

        // 1. Relay returns 504: Mac connects over LAN-like plain HTTP, inside encrypted /api/e2e/ws.
        const macLanAuth = yield* remote.authorizeDpop({
          expectedEnvironmentId: mac.environmentId,
          directEndpoint: {
            httpBaseUrl: macLanUrl,
            wsBaseUrl: macLanUrl.replace("http:", "ws:"),
          },
        });
        const macLanEntry: ConnectionCatalogEntry = {
          target: new BearerConnectionTarget({
            environmentId: mac.environmentId,
            label: mac.label,
            connectionId: "learned:mac:lan",
          }),
          profile: Option.some(
            new BearerConnectionProfile({
              connectionId: "learned:mac:lan",
              environmentId: mac.environmentId,
              label: mac.label,
              httpBaseUrl: macLanUrl,
              wsBaseUrl: macLanUrl.replace("http:", "ws:"),
              learned: true,
              authorization: "t3-connect",
            }),
          ),
          enabled: true,
        };
        const macLanConn = yield* openRealE2eSession({
          e2e,
          remote,
          entry: macLanEntry,
          plain: {
            environmentId: mac.environmentId,
            label: mac.label,
            httpBaseUrl: macLanAuth.httpBaseUrl,
            socketUrl: macLanAuth.socketUrl,
            ...(macLanAuth.socketHeaders ? { socketHeaders: macLanAuth.socketHeaders } : {}),
            httpAuthorization: macLanAuth.httpAuthorization,
            target: macLanEntry.target,
            ...(macLanAuth.descriptor ? { descriptor: macLanAuth.descriptor } : {}),
          },
        });
        expect(mac.e2eContexts.at(-1)?.trustedOwnerPhone).toBe(true);
        macLanConn.close();
        yield* Effect.promise(() => macLanConn.done);

        // 2. Relay HANGS: Desk connects over Tailscale HTTPS without waiting 10-30s!
        relayMode = "hang";
        const hangStartMs = Date.now();
        const deskTailnetAuth = yield* remote.authorizeDpop({
          expectedEnvironmentId: desk.environmentId,
          directEndpoint: {
            httpBaseUrl: "https://desk.tailnet.ts.net",
            wsBaseUrl: "wss://desk.tailnet.ts.net",
          },
        });
        expect(Date.now() - hangStartMs).toBeLessThan(2_000);
        const deskTailnetEntry: ConnectionCatalogEntry = {
          target: new BearerConnectionTarget({
            environmentId: desk.environmentId,
            label: desk.label,
            connectionId: "learned:desk:tailnet",
          }),
          profile: Option.some(
            new BearerConnectionProfile({
              connectionId: "learned:desk:tailnet",
              environmentId: desk.environmentId,
              label: desk.label,
              httpBaseUrl: "https://desk.tailnet.ts.net",
              wsBaseUrl: "wss://desk.tailnet.ts.net",
              learned: true,
              authorization: "t3-connect",
            }),
          ),
          enabled: true,
        };
        const deskTailnetConn = yield* openRealE2eSession({
          e2e,
          remote,
          entry: deskTailnetEntry,
          plain: {
            environmentId: desk.environmentId,
            label: desk.label,
            httpBaseUrl: deskTailnetAuth.httpBaseUrl,
            socketUrl: deskTailnetAuth.socketUrl,
            ...(deskTailnetAuth.socketHeaders
              ? { socketHeaders: deskTailnetAuth.socketHeaders }
              : {}),
            httpAuthorization: deskTailnetAuth.httpAuthorization,
            target: deskTailnetEntry.target,
          },
        });
        expect(desk.e2eContexts.at(-1)?.trustedOwnerPhone).toBe(true);
        deskTailnetConn.close();
        yield* Effect.promise(() => deskTailnetConn.done);

        // 3. Cold start during an unreachable relay outage: brand-new client-runtime instance
        // connects directly over the KNOWN T3 Connect tunnel address (mac-tunnel.t3.codes)!
        relayMode = "unreachable";
        // Expire Mac's persisted token so cold start must obtain a brand-new token.
        persistedTokens.set(
          mac.environmentId,
          new TokenStore.RemoteDpopAccessToken({
            ...persistedTokens.get(mac.environmentId)!,
            expiresAtEpochMs: Date.now() - 5_000,
          }),
        );
        const coldPhone = makePhoneRuntime({
          key: ownerPhone,
          servers: [
            { server: mac, tunnelEndpoint: macTunnel },
            { server: desk, tunnelEndpoint: deskTunnel },
          ],
          hostToServer,
          getRelayMode: () => relayMode,
          persistedTokens,
          persistedTrust,
          signedInRef,
          directAuthFallbackDelayMs: 150,
        });
        yield* Effect.gen(function* () {
          const coldRemote = yield* RemoteEnvironmentAuthorization;
          const coldE2e = yield* E2eClient;
          const tunnelAuth = yield* coldRemote.authorizeDpop({
            expectedEnvironmentId: mac.environmentId,
          });
          expect(tunnelAuth.httpBaseUrl).toBe(macTunnel.httpBaseUrl);
          const relayEntry: ConnectionCatalogEntry = {
            target: new RelayConnectionTarget({
              environmentId: mac.environmentId,
              label: mac.label,
            }),
            profile: Option.none(),
            enabled: true,
          };
          const tunnelConn = yield* openRealE2eSession({
            e2e: coldE2e,
            remote: coldRemote,
            entry: relayEntry,
            plain: {
              environmentId: mac.environmentId,
              label: mac.label,
              httpBaseUrl: tunnelAuth.httpBaseUrl,
              socketUrl: tunnelAuth.socketUrl,
              ...(tunnelAuth.socketHeaders ? { socketHeaders: tunnelAuth.socketHeaders } : {}),
              httpAuthorization: tunnelAuth.httpAuthorization,
              target: relayEntry.target,
            },
          });
          expect(mac.e2eContexts.at(-1)?.trustedOwnerPhone).toBe(true);
          tunnelConn.close();
          yield* Effect.promise(() => tunnelConn.done);
        }).pipe(Effect.provide(coldPhone.authLayer));

        // 4. Relay comes back: goes on via relay as before, zero direct owner-challenge calls,
        // and exactly 1 new session (no duplicate sessions).
        relayMode = "ok";
        const challengesBefore = mac.stats.ownerChallenges;
        const sessionsBefore = (yield* mac.auth.listSessions()).length;
        persistedTokens.set(
          mac.environmentId,
          new TokenStore.RemoteDpopAccessToken({
            ...persistedTokens.get(mac.environmentId)!,
            expiresAtEpochMs: Date.now() - 5_000,
          }),
        );
        const recovered = yield* remote.authorizeDpop({
          expectedEnvironmentId: mac.environmentId,
        });
        expect(recovered.httpBaseUrl).toBe(macTunnel.httpBaseUrl);
        expect(mac.stats.ownerChallenges).toBe(challengesBefore);
        expect((yield* mac.auth.listSessions()).length).toBe(sessionsBefore + 1);
      }).pipe(Effect.provide(phone.authLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(
  "keeps an ALREADY OPEN encrypted socket alive without a gap when its token expires during a relay outage",
  () =>
    Effect.gen(function* () {
      yield* makeTrustFile;
      const ownerPhone = makeDpopKey();
      trustPhone(ownerPhone);

      const mac = yield* startRealServer({
        environmentId: "env-mac-live-renew",
        label: "Owner Mac",
      });
      const macTunnel: RelayManagedEndpoint = {
        httpBaseUrl: "https://mac-tunnel.t3.codes",
        wsBaseUrl: "wss://mac-tunnel.t3.codes",
        providerKind: "cloudflare_tunnel",
      };
      const hostToServer = new Map<string, TestServer>([["mac-tunnel.t3.codes", mac]]);

      // Issue a short-lived (1.5 s) initial cloud-connect DPoP session as if 59m58.5s had elapsed.
      const initialIssued = yield* mac.sessions.issue({
        method: "dpop-access-token",
        subject: "cloud-connect",
        scopes: AuthOwnerConnectScopes,
        proofKeyThumbprint: ownerPhone.thumbprint,
        ttl: Duration.millis(1_500),
        client: { deviceType: "mobile", label: "Owner Phone" },
      });
      const persistedTokens = new Map<string, TokenStore.RemoteDpopAccessToken>([
        [
          mac.environmentId,
          new TokenStore.RemoteDpopAccessToken({
            environmentId: mac.environmentId,
            accountId: "owner-acct",
            label: mac.label,
            endpoint: macTunnel,
            accessToken: initialIssued.token,
            expiresAtEpochMs: initialIssued.expiresAt.epochMilliseconds,
            dpopThumbprint: ownerPhone.thumbprint,
          }),
        ],
      ]);
      const signedInRef = yield* Ref.make<Option.Option<ClientCapabilities.CloudSessionIdentity>>(
        Option.some({ accountId: "owner-acct" }),
      );
      const phone = makePhoneRuntime({
        key: ownerPhone,
        servers: [{ server: mac, tunnelEndpoint: macTunnel }],
        hostToServer,
        getRelayMode: () => "504",
        persistedTokens,
        persistedTrust: new Map(),
        signedInRef,
        directAuthFallbackDelayMs: 50,
      });

      yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization;
        const e2e = yield* E2eClient;
        const relayEntry: ConnectionCatalogEntry = {
          target: new RelayConnectionTarget({
            environmentId: mac.environmentId,
            label: mac.label,
          }),
          profile: Option.none(),
          enabled: true,
        };
        // Open the real encrypted socket using the about-to-expire initial session.
        const conn = yield* openRealE2eSession({
          e2e,
          remote,
          entry: relayEntry,
          plain: {
            environmentId: mac.environmentId,
            label: mac.label,
            httpBaseUrl: macTunnel.httpBaseUrl,
            socketUrl: `${macTunnel.wsBaseUrl}/ws`,
            socketHeaders: { authorization: `DPoP ${initialIssued.token}` },
            httpAuthorization: {
              _tag: "Dpop",
              accessToken: initialIssued.token,
              expiresAtEpochMs: initialIssued.expiresAt.epochMilliseconds,
            },
            target: relayEntry.target,
          },
        });
        let closedEarly = false;
        void conn.done.then(() => {
          closedEarly = true;
        });

        // Renew BEFORE the 1.5 s session expires while the relay answers 504!
        const renewed = yield* remote.authorizeDpopHttp({
          expectedEnvironmentId: mac.environmentId,
        });
        expect(renewed.httpAuthorization.accessToken).not.toBe(initialIssued.token);

        // Wait PAST the original 1.5 s expiry.
        yield* Effect.sleep(Duration.millis(1_800));

        // The open socket MUST still be open (zero disconnect, zero gap!) and active in SessionStore!
        expect(closedEarly).toBe(false);
        expect(
          yield* mac.sessions.isSessionActive(initialIssued.sessionId, ownerPhone.thumbprint),
        ).toBe(true);
        // Inner HTTP through the live encrypted socket still succeeds!
        const status = yield* Effect.promise(() =>
          conn.postProbe("/api/observability/v1/traces", "{}"),
        );
        expect(status).toBe(200);

        // Now remove the owner phone on the Mac -> the STILL-OPEN socket closes immediately!
        expect(removeOwnerKey(ownerPhone.thumbprint)).toBe(true);
        const outcome = yield* Effect.promise(() => conn.done);
        expect(outcome).toMatchObject({ state: "blocked", reason: "session-invalid" });
      }).pipe(Effect.provide(phone.authLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live(
  "enforces every security boundary: definite relay no, removed/replaced/corrupt phone, clock off, two-server proof replay, require mode, old server, and outage recovery copy",
  () =>
    Effect.gen(function* () {
      const trustPath = yield* makeTrustFile;
      const phone1 = makeDpopKey();
      const phone2 = makeDpopKey();
      const untrusted = makeDpopKey();
      trustPhone(phone1);

      const mac = yield* startRealServer({ environmentId: "env-mac-sec", label: "Owner Mac" });
      const desk = yield* startRealServer({ environmentId: "env-desk-sec", label: "Owner Desk" });
      const oldMac = yield* startRealServer({
        environmentId: "env-old-mac",
        label: "Old Mac",
        oldServer: true,
      });

      const macTunnel: RelayManagedEndpoint = {
        httpBaseUrl: "https://mac-sec.t3.codes",
        wsBaseUrl: "wss://mac-sec.t3.codes",
        providerKind: "cloudflare_tunnel",
      };
      const deskTunnel: RelayManagedEndpoint = {
        httpBaseUrl: "https://desk-sec.t3.codes",
        wsBaseUrl: "wss://desk-sec.t3.codes",
        providerKind: "cloudflare_tunnel",
      };
      const oldTunnel: RelayManagedEndpoint = {
        httpBaseUrl: "https://old-mac.t3.codes",
        wsBaseUrl: "wss://old-mac.t3.codes",
        providerKind: "cloudflare_tunnel",
      };
      const hostToServer = new Map<string, TestServer>([
        ["mac-sec.t3.codes", mac],
        ["desk-sec.t3.codes", desk],
        ["old-mac.t3.codes", oldMac],
      ]);

      let relayMode: RelayMode = "link-removed";
      let clockSkewSeconds = 0;
      const makeExpiredStore = (key: DpopKey) =>
        new Map<string, TokenStore.RemoteDpopAccessToken>([
          [
            mac.environmentId,
            new TokenStore.RemoteDpopAccessToken({
              environmentId: mac.environmentId,
              accountId: "owner-acct",
              label: mac.label,
              endpoint: macTunnel,
              accessToken: "expired",
              expiresAtEpochMs: Date.now() - 60_000,
              dpopThumbprint: key.thumbprint,
            }),
          ],
          [
            oldMac.environmentId,
            new TokenStore.RemoteDpopAccessToken({
              environmentId: oldMac.environmentId,
              accountId: "owner-acct",
              label: oldMac.label,
              endpoint: oldTunnel,
              accessToken: "expired",
              expiresAtEpochMs: Date.now() - 60_000,
              dpopThumbprint: key.thumbprint,
            }),
          ],
        ]);

      const signedInRef = yield* Ref.make<Option.Option<ClientCapabilities.CloudSessionIdentity>>(
        Option.some({ accountId: "owner-acct" }),
      );
      const persistedTokens = makeExpiredStore(phone1);
      const runtime = makePhoneRuntime({
        key: phone1,
        servers: [
          { server: mac, tunnelEndpoint: macTunnel },
          { server: desk, tunnelEndpoint: deskTunnel },
          { server: oldMac, tunnelEndpoint: oldTunnel },
        ],
        hostToServer,
        getRelayMode: () => relayMode,
        persistedTokens,
        persistedTrust: new Map(),
        signedInRef,
        getClockSkewSeconds: () => clockSkewSeconds,
        directAuthFallbackDelayMs: 50,
      });

      yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization;
        const e2e = yield* E2eClient;

        // 1. Definite "no" from relay (link removed / auth invalid / signed out) NEVER falls back.
        const linkRemovedErr = yield* remote
          .authorizeDpop({ expectedEnvironmentId: mac.environmentId })
          .pipe(Effect.flip);
        expect(linkRemovedErr._tag).toBe("ConnectionBlockedError");
        expect(mac.stats.ownerChallenges).toBe(0);

        relayMode = "auth-invalid";
        const authInvalidErr = yield* remote
          .authorizeDpop({ expectedEnvironmentId: mac.environmentId })
          .pipe(Effect.flip);
        expect(authInvalidErr._tag).toBe("ConnectionBlockedError");
        expect(mac.stats.ownerChallenges).toBe(0);

        relayMode = "504";
        yield* Ref.set(signedInRef, Option.none());
        const signedOutErr = yield* remote
          .authorizeDpop({ expectedEnvironmentId: mac.environmentId })
          .pipe(Effect.flip);
        expect(signedOutErr._tag).toBe("ConnectionBlockedError");
        expect(mac.stats.ownerChallenges).toBe(0);
        yield* Ref.set(signedInRef, Option.some({ accountId: "owner-acct" }));

        // 2. Require-encryption mode ON: direct owner token works over /api/e2e/ws and is
        // refused on plaintext /ws!
        yield* mac.devices.updatePolicy(() => ({ require: true }));
        const reqAuth = yield* remote.authorizeDpop({
          expectedEnvironmentId: mac.environmentId,
        });
        const reqToken =
          reqAuth.httpAuthorization._tag === "Dpop" ? reqAuth.httpAuthorization.accessToken : "";
        expect(reqToken.length).toBeGreaterThan(0);

        // Plaintext /ws upgrade with this token is refused (401)!
        const plainWsCheck = yield* Effect.promise(() =>
          runtime.routingFetch(`${macTunnel.httpBaseUrl}/ws`, {
            method: "GET",
            headers: {
              authorization: `DPoP ${reqToken}`,
              dpop: reqAuth.socketHeaders?.dpop ?? "",
            },
          }),
        );
        expect(plainWsCheck.status).toBe(401);

        // Encrypted /api/e2e/ws succeeds under require mode!
        const reqEntry: ConnectionCatalogEntry = {
          target: new RelayConnectionTarget({
            environmentId: mac.environmentId,
            label: mac.label,
          }),
          profile: Option.none(),
          enabled: true,
        };
        const reqConn = yield* openRealE2eSession({
          e2e,
          remote,
          entry: reqEntry,
          plain: {
            environmentId: mac.environmentId,
            label: mac.label,
            httpBaseUrl: reqAuth.httpBaseUrl,
            socketUrl: reqAuth.socketUrl,
            ...(reqAuth.socketHeaders ? { socketHeaders: reqAuth.socketHeaders } : {}),
            httpAuthorization: reqAuth.httpAuthorization,
            target: reqEntry.target,
          },
        });
        expect(mac.e2eContexts.at(-1)?.trustedOwnerPhone).toBe(true);
        reqConn.close();
        yield* Effect.promise(() => reqConn.done);

        // 3. Captured proof replayed EVERYWHERE (Mac again, Desk with same trusted key,
        // different Host, and /ws) is refused!
        const captured = mac.capturedOwnerTokenRequests.at(-1)!;
        expect(captured).toBeDefined();
        const replayMac = yield* Effect.promise(() =>
          runtime.routingFetch(`${macTunnel.httpBaseUrl}/api/auth/owner-token`, {
            method: "POST",
            headers: { "content-type": "application/json", dpop: captured.dpop },
            body: JSON.stringify({ challenge: captured.challenge }),
          }),
        );
        expect(replayMac.status).toBe(401);
        const replayDesk = yield* Effect.promise(() =>
          runtime.routingFetch(`${deskTunnel.httpBaseUrl}/api/auth/owner-token`, {
            method: "POST",
            headers: { "content-type": "application/json", dpop: captured.dpop },
            body: JSON.stringify({ challenge: captured.challenge }),
          }),
        );
        expect(replayDesk.status).toBe(401);
        const replayLan = yield* Effect.promise(() =>
          fetch(`${mac.lanOrigin}/api/auth/owner-token`, {
            method: "POST",
            headers: { "content-type": "application/json", dpop: captured.dpop },
            body: JSON.stringify({ challenge: captured.challenge }),
          }),
        );
        expect(replayLan.status).toBe(401);

        // 4. Clock off by +10 minutes -> direct auth rejected, client returns relay 504 error.
        persistedTokens.set(
          mac.environmentId,
          new TokenStore.RemoteDpopAccessToken({
            ...persistedTokens.get(mac.environmentId)!,
            expiresAtEpochMs: Date.now() - 5_000,
          }),
        );
        clockSkewSeconds = 600;
        const skewErr = yield* remote
          .authorizeDpop({ expectedEnvironmentId: mac.environmentId })
          .pipe(Effect.flip);
        expect(skewErr).toMatchObject({
          _tag: "ConnectionTransientError",
          reason: "relay-unavailable",
          source: "relay",
        });
        // Clock behind by 2 minutes (within window) -> succeeds!
        clockSkewSeconds = -120;
        const behindTwoOk = yield* remote.authorizeDpop({
          expectedEnvironmentId: mac.environmentId,
        });
        expect(behindTwoOk.httpAuthorization._tag).toBe("Dpop");
        clockSkewSeconds = 0;

        // 5. Old server (404 on /api/auth/owner-challenge) -> behaves as today (relay 504 error)
        // and shared recovery copy says "T3 Connect isn't answering" + what still works!
        const oldErr = yield* remote
          .authorizeDpop({ expectedEnvironmentId: oldMac.environmentId })
          .pipe(Effect.flip);
        expect(oldErr).toMatchObject({
          _tag: "ConnectionTransientError",
          reason: "relay-unavailable",
          source: "relay",
        });
        const recovery = connectionRecovery(
          presentConnectionState({
            desired: true,
            network: "online",
            phase: "backoff",
            stage: null,
            attempt: 2,
            generation: 1,
            lastFailure: oldErr,
            routeFailures: new Map(),
            activeRouteId: null,
            retryAt: null,
          }),
          oldMac.label,
        );
        expect(recovery?.title).toBe(RELAY_UNAVAILABLE_TITLE);
        expect(recovery?.detail).toContain(RELAY_OUTAGE_DIRECT_HINT);

        // 6. Replace phone1 with phone2, and corrupt key file -> phone1 refused!
        trustPhone(phone2);
        persistedTokens.set(
          mac.environmentId,
          new TokenStore.RemoteDpopAccessToken({
            ...persistedTokens.get(mac.environmentId)!,
            expiresAtEpochMs: Date.now() - 5_000,
          }),
        );
        const replacedErr = yield* remote
          .authorizeDpop({ expectedEnvironmentId: mac.environmentId })
          .pipe(Effect.flip);
        expect(replacedErr._tag).toBe("ConnectionTransientError");

        NodeFS.writeFileSync(trustPath, "{corrupt");
        const corruptErr = yield* remote
          .authorizeDpop({ expectedEnvironmentId: mac.environmentId })
          .pipe(Effect.flip);
        expect(corruptErr._tag).toBe("ConnectionTransientError");
      }).pipe(Effect.provide(runtime.authLayer));

      // 7. Untrusted phone gets no session (returns relay 504 error).
      trustPhone(phone1);
      const untrustedRuntime = makePhoneRuntime({
        key: untrusted,
        servers: [{ server: mac, tunnelEndpoint: macTunnel }],
        hostToServer,
        getRelayMode: () => "504",
        persistedTokens: makeExpiredStore(untrusted),
        persistedTrust: new Map(),
        signedInRef,
        directAuthFallbackDelayMs: 50,
      });
      const untrustedErr = yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization;
        return yield* remote
          .authorizeDpop({ expectedEnvironmentId: mac.environmentId })
          .pipe(Effect.flip);
      }).pipe(Effect.provide(untrustedRuntime.authLayer));
      expect(untrustedErr).toMatchObject({
        _tag: "ConnectionTransientError",
        reason: "relay-unavailable",
        source: "relay",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
