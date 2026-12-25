// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalFetch:off globalFetchInEffect:off globalDate:off -- Real Node HTTP/WebSocket server, real Unix control socket, real Noise XX handshakes, and real temp dirs.
/**
 * End-to-end proof for the encrypted-only remote connections switch:
 * real Noise XX handshakes, real /oauth/token + /api/auth/websocket-ticket/rpc,
 * real RPC server + RpcAuthorization, real ControlListener (/local/pair, /local/connect-session),
 * and real restarts on disk.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  ApiKeyError,
  AuthAdministrativeScopes,
  AuthOwnerConnectScopes,
  AuthSessionId,
  AuthStandardClientScopes,
  EnvironmentHttpApi,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import {
  computeDpopAccessTokenHash,
  computeDpopJwkThumbprint,
  DPOP_HANDSHAKE_CLAIM,
  DPOP_PLAINTEXT_CLAIM,
  type DpopPublicJwk,
} from "@t3tools/shared/dpop";
import * as ControlClient from "@t3tools/shared/e2e/controlClient";
import { nodeNoisePrimitives } from "@t3tools/shared/e2e/node";
import {
  createNoiseHandshake,
  NoiseIdentity,
  sshCodeNoisePrologue,
} from "@t3tools/shared/e2e/noise";
import {
  createStreamSession,
  type ControlMessage,
  type StreamClock,
} from "@t3tools/shared/e2e/streams";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { RpcClient, RpcClientError, RpcGroup, RpcSerialization, RpcServer } from "effect/rpc";
import * as Socket from "effect/socket/Socket";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import { ownerPhoneRpcHandlers } from "../auth/ownerPhoneRpcHandlers.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as Secrets from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as OwnerKeys from "../auth/TrustedOwnerKeys.ts";
import { tryControlCreatePairingLink } from "../cli/auth.ts";
import * as Config from "../config.ts";
import * as ControlListener from "../control/ControlListener.ts";
import * as Environment from "../environment/ServerEnvironment.ts";
import { layerTransportSecurity } from "../httpSecurity.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { httpRequestProvenance, isDirectOwnerProof } from "../requestProvenance.ts";
import { canManageApiKeys } from "../secrets/ApiKeyAccess.ts";
import * as ApiKeyHttp from "../secrets/ApiKeyHttp.ts";
import * as ApiKeyStore from "../secrets/ApiKeyStore.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Devices from "./E2eDeviceStore.ts";
import * as Enrollment from "./E2eEnrollment.ts";
import * as E2eRequire from "./E2eRequire.ts";
import * as E2eRequireSwitch from "./E2eRequireSwitch.ts";
import * as E2eSessionLogin from "./E2eSessionLogin.ts";
import {
  E2E_SOCKET_PATH,
  HalfOpenTables,
  serveE2eSocket,
  toRpcSession,
  type E2eSessionContext,
} from "./E2eSocket.ts";

const primitives = nodeNoisePrimitives;
const encoder = new TextEncoder();
const DESKTOP_TOKEN = "desktop-bootstrap-test-secret-0123456789";

const TEST_RPC_METHODS = [
  WS_METHODS.ownerPhonesList,
  WS_METHODS.ownerPhonesRemove,
  WS_METHODS.ownerPhonesStartPairing,
  WS_METHODS.ownerPhonesClaim,
  WS_METHODS.ownerPhonesSync,
  WS_METHODS.ownerPhonesEncryptedOnlyGet,
  WS_METHODS.ownerPhonesEncryptedOnlySet,
  WS_METHODS.apiKeysManage,
  WS_METHODS.terminalWrite,
] as const;

const TestRpcGroup = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      (typeof TEST_RPC_METHODS)[number]
    > => !(TEST_RPC_METHODS as ReadonlyArray<string>).includes(tag),
  ),
);

class AuthApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}
const authApi = HttpApiBuilder.layer(AuthApi).pipe(
  Layer.provide(AuthHttp.layer),
  Layer.provide(layerTransportSecurity),
  Layer.provide(AuthHttp.layerAuthenticatedAuth),
  Layer.provide(HttpPlatform.layer.pipe(Layer.provideMerge(Etag.layerWeak))),
);

const base64url = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

interface PhoneIdentity {
  readonly thumbprint: string;
  readonly signDpop: (input: {
    readonly method: "GET" | "POST";
    readonly url: string;
    readonly accessToken?: string;
    readonly handshake?: string;
    readonly plaintextChosen?: true;
  }) => string;
}

function makePhoneIdentity(): PhoneIdentity {
  const pair = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = pair.publicKey.export({ format: "jwk" }) as DpopPublicJwk;
  const thumbprint = computeDpopJwkThumbprint(jwk);
  return {
    thumbprint,
    signDpop: ({ method, url, accessToken, handshake, plaintextChosen }) => {
      const head = base64url({ typ: "dpop+jwt", alg: "ES256", jwk });
      const body = base64url({
        htm: method,
        htu: url,
        jti: NodeCrypto.randomUUID(),
        iat: Math.floor(Date.now() / 1_000),
        ...(accessToken ? { ath: computeDpopAccessTokenHash(accessToken) } : {}),
        ...(handshake ? { [DPOP_HANDSHAKE_CLAIM]: handshake } : {}),
        ...(plaintextChosen ? { [DPOP_PLAINTEXT_CLAIM]: true } : {}),
      });
      const sig = NodeCrypto.sign("sha256", Buffer.from(`${head}.${body}`), {
        key: pair.privateKey,
        dsaEncoding: "ieee-p1363",
      }).toString("base64url");
      return `${head}.${body}.${sig}`;
    },
  };
}

interface StartedServer {
  readonly port: number;
  readonly environmentId: EnvironmentId;
  readonly baseDir: string;
  readonly stateDir: string;
  readonly runtimeStatePath: string;
  readonly auth: EnvironmentAuth.EnvironmentAuth["Service"];
  readonly sessions: SessionStore.SessionStore["Service"];
  readonly store: Devices.E2eDeviceStore["Service"];
  readonly toggle: E2eRequireSwitch.E2eRequireSwitch["Service"];
  readonly apiKeyTickets: Set<string>;
  readonly mcpSessions: McpSessionRegistry.McpSessionRegistryShape;
  readonly serverKey: Uint8Array;
  readonly contexts: E2eSessionContext[];
  readonly terminalWrites: string[];
}

const startTestServer = Effect.fn("EncryptedOnlySwitch.startTestServer")(function* (options: {
  readonly baseDir: string;
  readonly environmentId: EnvironmentId;
  readonly withControl?: boolean;
  readonly initialSettings?: Parameters<typeof ServerSettings.layerTest>[0];
}) {
  const paths = yield* Config.deriveServerPaths(options.baseDir, undefined, {
    baseDirIsExplicit: true,
  });
  yield* Config.ensureServerDirectories(paths);
  OwnerKeys.loadTrustedOwnerKeys(OwnerKeys.trustedOwnerKeysFile(paths.stateDir));
  yield* Effect.addFinalizer(() => Effect.sync(OwnerKeys.resetTrustedOwnerKeysForTest));

  const contexts: E2eSessionContext[] = [];
  const terminalWrites: string[] = [];

  const buildRpcHandlers = (input: {
    readonly session: EnvironmentAuth.AuthenticatedSession;
    readonly directOwner: boolean;
    readonly encrypted: boolean;
    readonly auth: EnvironmentAuth.EnvironmentAuth["Service"];
    readonly sessions: SessionStore.SessionStore["Service"];
    readonly store: Devices.E2eDeviceStore["Service"];
    readonly toggle: E2eRequireSwitch.E2eRequireSwitch["Service"];
    readonly scope: Scope.Scope;
  }) => {
    const ownerHandlers = ownerPhoneRpcHandlers({
      session: input.session,
      directOwner: input.directOwner,
      encrypted: input.encrypted,
      endSessions: (ids) =>
        Effect.forEach(ids, (id) =>
          input.auth.revokeSession(AuthSessionId.make(id)).pipe(Effect.orDie),
        ).pipe(Effect.as(0)),
      scope: input.scope,
      encryptedOnly: {
        available: true,
        requireState: input.store.requireState,
        canEnable: input.toggle.canEnable,
        setRequire: input.toggle.setRequire,
        reset: input.toggle.reset,
        impact: Effect.gen(function* () {
          const active = yield* input.sessions.listActive().pipe(Effect.orElseSucceed(() => []));
          return {
            otherSessions: active.filter(
              (s) =>
                s.subject !== E2eRequire.DESKTOP_BOOTSTRAP_SUBJECT &&
                !(s.subject === "cloud-connect" && OwnerKeys.ownerKeyForSession(s.sessionId)),
            ).length,
            pairingLinks: 0,
            guestLinks: 0,
            remoteLinks: 0,
            unsignedWebhooks: 0,
            outsideAgents: false,
            cloudSessions: 0,
          };
        }),
      },
    });
    return TestRpcGroup.toLayer({
      ...ownerHandlers,
      [WS_METHODS.apiKeysManage]: () =>
        Effect.succeed([
          {
            id: "key-1",
            name: "OPENAI_API_KEY",
            label: "OpenAI",
            scope: "all" as const,
            threadId: null,
            createdAt: 1700000000000,
            expiresAt: null,
          },
        ]),
      [WS_METHODS.terminalWrite]: (payload) =>
        Effect.sync(() => {
          terminalWrites.push(payload.data);
        }),
    });
  };

  const probeRoute = HttpRouter.add(
    "GET",
    "/api/probe",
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

  const plainWsRoute = HttpRouter.add(
    "GET",
    "/ws",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const store = yield* Devices.E2eDeviceStore;
      const toggle = yield* E2eRequireSwitch.E2eRequireSwitch;
      const session = yield* auth
        .authenticateWebSocketUpgrade(request, "rpc")
        .pipe(Effect.orElseSucceed(() => undefined));
      if (!session) return HttpServerResponse.empty({ status: 401 });
      const provenance = httpRequestProvenance(request);
      const directOwner = isDirectOwnerProof(session, provenance);
      const scope = yield* Effect.scope;
      const { protocol, httpEffect } = yield* RpcServer.makeProtocolWithHttpEffectWebsocket.pipe(
        Effect.provide(RpcSerialization.layerJson),
      );
      yield* RpcServer.make(TestRpcGroup).pipe(
        Effect.provide(
          Layer.merge(
            buildRpcHandlers({
              session,
              directOwner,
              encrypted: false,
              auth,
              sessions,
              store,
              toggle,
              scope,
            }),
            RpcAuthorization.layer(session.scopes, directOwner),
          ),
        ),
        Effect.provideService(RpcServer.Protocol, protocol),
        Effect.forkScoped,
      );
      return yield* httpEffect;
    }),
  );

  const e2eRoute = Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* HttpRouter.HttpRouter;
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const store = yield* Devices.E2eDeviceStore;
      const toggle = yield* E2eRequireSwitch.E2eRequireSwitch;
      yield* router.add(
        "GET",
        E2E_SOCKET_PATH,
        serveE2eSocket({
          tables: new HalfOpenTables(),
          router,
          authenticateSession: E2eSessionLogin.authenticate,
          serveRpc: (context, socket) =>
            Effect.flatMap(HttpServerRequest.HttpServerRequest, (outer) => {
              const inner = Object.create(outer, {
                upgrade: { get: () => Effect.succeed(socket) },
                headers: { value: {} },
              }) as HttpServerRequest.HttpServerRequest;
              return Effect.gen(function* () {
                contexts.push(context);
                const session = toRpcSession(context);
                const directOwner =
                  context.trustedOwnerPhone === false
                    ? false
                    : canManageApiKeys(session, httpRequestProvenance(outer), {
                        encrypted: true,
                      });
                const scope = yield* Effect.scope;
                const { protocol, httpEffect } =
                  yield* RpcServer.makeProtocolWithHttpEffectWebsocket.pipe(
                    Effect.provide(RpcSerialization.layerJson),
                  );
                yield* RpcServer.make(TestRpcGroup).pipe(
                  Effect.provide(
                    Layer.merge(
                      buildRpcHandlers({
                        session,
                        directOwner,
                        encrypted: true,
                        auth,
                        sessions,
                        store,
                        toggle,
                        scope,
                      }),
                      RpcAuthorization.layer(context.scopes, directOwner),
                    ),
                  ),
                  Effect.provideService(RpcServer.Protocol, protocol),
                  Effect.forkScoped,
                );
                yield* httpEffect.pipe(
                  Effect.provideService(HttpServerRequest.HttpServerRequest, inner),
                );
              }).pipe(
                Effect.scoped,
                Effect.catchCause(() => Effect.void),
              );
            }),
        }),
      );
    }),
  );

  const serverConfig = Layer.effect(
    Config.ServerConfig,
    Effect.map(Config.ServerConfig, (current) => ({
      ...current,
      ...paths,
      baseDir: options.baseDir,
      mode: "web" as const,
      desktopBootstrapToken: DESKTOP_TOKEN,
    })),
  ).pipe(Layer.provide(Config.layerTest(process.cwd(), { prefix: "t3-enc-switch-" })));

  const storage = Layer.mergeAll(Secrets.layer, SqlitePersistence.layerFromPath(paths.dbPath)).pipe(
    Layer.provideMerge(serverConfig),
  );

  const devices = Devices.layer.pipe(Layer.provideMerge(storage));
  const settings = ServerSettings.layerTest(options.initialSettings ?? {});
  const auth = EnvironmentAuth.layer.pipe(
    Layer.provideMerge(E2eRequire.layer),
    Layer.provideMerge(settings),
    Layer.provideMerge(
      Layer.succeed(Environment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(options.environmentId),
        getDescriptor: Effect.succeed({
          environmentId: options.environmentId,
          label: "Studio Mac",
          platform: { os: "darwin" as const, arch: "arm64" as const },
          serverVersion: "test",
          capabilities: {
            repositoryIdentity: true,
          },
        }),
      }),
    ),
    Layer.provideMerge(Environment.layerIdentity),
    Layer.provideMerge(devices),
  );
  const toggleLayer = E2eRequireSwitch.layer.pipe(Layer.provideMerge(auth));
  const apiKeyTickets = new Set<string>();
  const apiKeyLayer = Layer.succeed(ApiKeyStore.ApiKeyStore, {
    exchange: (ticket: string) =>
      apiKeyTickets.delete(ticket)
        ? Effect.succeed({
            name: "OPENAI_API_KEY",
            base: "http://127.0.0.1:9",
            token: "local-tool-token",
          })
        : Effect.fail(new ApiKeyError({ reason: "invalid_ticket" })),
  } as unknown as ApiKeyStore.ApiKeyStore["Service"]);
  const mcpLayer = McpSessionRegistry.layer.pipe(
    Layer.provideMerge(
      Layer.succeed(Environment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(options.environmentId),
        getDescriptor: Effect.die("unused"),
      }),
    ),
  );

  const services = yield* Layer.build(
    HttpRouter.serve(
      Layer.mergeAll(e2eRoute, probeRoute, plainWsRoute, authApi, ApiKeyHttp.layer),
      { disableListenLog: true, disableLogger: true },
    ).pipe(
      Layer.provideMerge(Enrollment.layer),
      Layer.provideMerge(toggleLayer),
      Layer.provideMerge(apiKeyLayer),
      Layer.provideMerge(mcpLayer),
      Layer.provideMerge(
        NodeHttpServer.layer(() => NodeHttp.createServer(), { port: 0, host: "127.0.0.1" }),
      ),
      Layer.provideMerge(NodeServices.layer),
    ),
  );

  const httpServer = Context.get(services, HttpServer.HttpServer);
  const address = httpServer.address;
  if (!("port" in address)) return yield* Effect.die("Expected a TCP port.");
  const configValue = Context.get(services, Config.ServerConfig);
  const authService = Context.get(services, EnvironmentAuth.EnvironmentAuth);
  const sessionsService = Context.get(services, SessionStore.SessionStore);
  const storeService = Context.get(services, Devices.E2eDeviceStore);
  const toggleService = Context.get(services, E2eRequireSwitch.E2eRequireSwitch);
  const enrollmentService = Context.get(services, Enrollment.E2eEnrollment);
  const mcpSessionsService = Context.get(services, McpSessionRegistry.McpSessionRegistry);

  if (options.withControl) {
    NodeFS.chmodSync(options.baseDir, 0o700);
    NodeFS.chmodSync(paths.stateDir, 0o700);
    const control = yield* ControlListener.start({
      runtimeStatePath: paths.serverRuntimeStatePath,
      desktop: false,
      accountHome: options.baseDir,
      deviceManagement: {
        store: storeService,
        enrollment: enrollmentService,
        requireSwitch: toggleService,
        e2eAvailable: true,
      },
      localAuth: authService,
    }).pipe(Effect.provide(NodeServices.layer));
    const runtimeState = yield* makePersistedServerRuntimeState({
      config: configValue,
      port: address.port,
      serviceManaged: false,
      controlSocketPath: control.path,
    }).pipe(Effect.provide(NodeServices.layer));
    yield* persistServerRuntimeState({
      path: paths.serverRuntimeStatePath,
      state: runtimeState,
    }).pipe(Effect.provide(NodeServices.layer));
  }

  const serverKey = yield* storeService
    .withIdentity((identity) => Uint8Array.from(identity.publicKey()))
    .pipe(Effect.orElseSucceed(() => new Uint8Array(0)));

  return {
    port: address.port,
    environmentId: options.environmentId,
    baseDir: options.baseDir,
    stateDir: paths.stateDir,
    runtimeStatePath: paths.serverRuntimeStatePath,
    auth: authService,
    sessions: sessionsService,
    store: storeService,
    toggle: toggleService,
    apiKeyTickets,
    mcpSessions: mcpSessionsService,
    serverKey,
    contexts,
    terminalWrites,
  } satisfies StartedServer;
});

/** Signs in via real HTTP POST /oauth/token and POST /api/auth/websocket-ticket/rpc. */
async function signInPhoneHttp(
  port: number,
  credential: string,
  phone: PhoneIdentity,
  host = "127.0.0.1",
) {
  const tokenUrl = `http://${host}:${port}/oauth/token`;
  const tokenRes = await fetch(`http://127.0.0.1:${port}/oauth/token`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      dpop: phone.signDpop({ method: "POST", url: tokenUrl }),
    },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: credential,
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    }),
  });
  if (!tokenRes.ok) return { ok: false as const, stage: "token" as const, status: tokenRes.status };
  const tokenJson = (await tokenRes.json()) as { access_token: string };
  const ticketUrl = `http://${host}:${port}/api/auth/websocket-ticket/rpc`;
  const ticketRes = await fetch(`http://127.0.0.1:${port}/api/auth/websocket-ticket/rpc`, {
    method: "POST",
    headers: {
      authorization: `DPoP ${tokenJson.access_token}`,
      dpop: phone.signDpop({
        method: "POST",
        url: ticketUrl,
        accessToken: tokenJson.access_token,
      }),
    },
  });
  if (!ticketRes.ok) {
    return {
      ok: false as const,
      stage: "ticket" as const,
      status: ticketRes.status,
      accessToken: tokenJson.access_token,
    };
  }
  const ticketJson = (await ticketRes.json()) as { ticket: string };
  return {
    ok: true as const,
    accessToken: tokenJson.access_token,
    ticket: ticketJson.ticket,
  };
}

/** Signs in with a bearer pairing or desktop bootstrap token via real HTTP. */
async function signInBearerHttp(port: number, credential: string, hostname = "127.0.0.1") {
  const tokenRes = await fetch(`http://${hostname}:${port}/oauth/token`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      subject_token: credential,
      subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
    }),
  });
  if (!tokenRes.ok) return { ok: false as const, status: tokenRes.status };
  const tokenJson = (await tokenRes.json()) as { access_token: string };
  const ticketRes = await fetch(`http://${hostname}:${port}/api/auth/websocket-ticket/rpc`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${tokenJson.access_token}`,
    },
  });
  if (!ticketRes.ok) return { ok: false as const, status: ticketRes.status };
  const ticketJson = (await ticketRes.json()) as { ticket: string };
  return {
    ok: true as const,
    accessToken: tokenJson.access_token,
    ticket: ticketJson.ticket,
  };
}

type TestRpcClient = RpcClient.RpcClient<
  RpcGroup.Rpcs<typeof TestRpcGroup>,
  RpcClientError.RpcClientError
>;

class TestWsOpenError extends Data.TaggedError("TestWsOpenError")<{
  readonly cause: unknown;
}> {}

/** Runs an RPC client over plaintext GET /ws (for desktop or attacker replay). */
function withPlainWsRpc<A, E>(
  port: number,
  wsPath: string,
  headers: Record<string, string> | undefined,
  use: (client: TestRpcClient) => Effect.Effect<A, E>,
  hostname = "127.0.0.1",
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const ws = new WebSocket(
        `ws://${hostname}:${port}${wsPath}`,
        headers ? ({ headers } as never) : undefined,
      );
      ws.binaryType = "arraybuffer";
      const queue: Array<string | Uint8Array> = [];
      let ended = false;
      let wake: (() => void) | undefined;
      const notify = () => {
        const fn = wake;
        wake = undefined;
        fn?.();
      };
      yield* Effect.tryPromise({
        try: () =>
          new Promise<void>((resolve, reject) => {
            ws.addEventListener("open", () => resolve());
            ws.addEventListener("error", () => reject(new Error("ws-open-failed")));
          }),
        catch: (cause) => new TestWsOpenError({ cause }),
      });
      ws.addEventListener("message", (event) => {
        queue.push(
          typeof event.data === "string" ? event.data : new Uint8Array(event.data as ArrayBuffer),
        );
        notify();
      });
      ws.addEventListener("close", () => {
        ended = true;
        notify();
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => ws.close()));
      const closeError = () =>
        new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: 1000 }) });
      const socket = Socket.make({
        reader: Effect.succeed({
          pull: Effect.callback((resume) => {
            const take = () => {
              if (queue.length > 0) {
                resume(
                  Effect.succeed(
                    queue.splice(0) as unknown as readonly [
                      string | Uint8Array,
                      ...(string | Uint8Array)[],
                    ],
                  ),
                );
              } else if (ended) {
                resume(Effect.fail(closeError()));
              } else {
                wake = take;
              }
            };
            take();
            return Effect.sync(() => {
              if (wake === take) wake = undefined;
            });
          }),
          upgrade: () => Effect.fail(closeError()),
        }),
        writer: Effect.succeed({
          write: (chunk) =>
            Socket.isCloseEvent(chunk)
              ? Effect.sync(() => ws.close())
              : Effect.sync(() => ws.send(chunk)),
          writeAll: (chunks) =>
            Effect.forEach(chunks, (c) =>
              Socket.isCloseEvent(c) ? Effect.void : Effect.sync(() => ws.send(c)),
            ),
        }),
      });
      const protocol = yield* RpcClient.makeProtocolSocket().pipe(
        Effect.provideService(Socket.Socket, socket),
        Effect.provide(RpcSerialization.layerJson),
      );
      const client = yield* RpcClient.make(TestRpcGroup).pipe(
        Effect.provideService(RpcClient.Protocol, protocol),
      );
      return yield* use(client as never);
    }),
  );
}

/**
 * Opens a real Noise XX encrypted socket to GET /api/e2e/ws in session mode (or with an
 * enrolled key), returns the `ready` or `close` control message, plus a live RPC client
 * over the encrypted record layer!
 */
async function openEncryptedSocket(input: {
  readonly port: number;
  readonly environmentId: string;
  readonly clientIdentity?: NoiseIdentity;
  readonly sessionCredential?: (handshake: string) => {
    readonly url: string;
    readonly authorization?: string;
    readonly dpop: string;
  };
  readonly headers?: Record<string, string>;
}) {
  const ws = new WebSocket(
    `ws://127.0.0.1:${input.port}${E2E_SOCKET_PATH}`,
    input.headers ? ({ headers: input.headers } as never) : undefined,
  );
  ws.binaryType = "arraybuffer";
  const inbox: Uint8Array[] = [];
  let deliver: ((bytes: Uint8Array) => void) | undefined;
  let wake: (() => void) | undefined;
  let closedCode: number | undefined;
  let onWsClose: (() => void) | undefined;
  ws.addEventListener("message", (event) => {
    const bytes = new Uint8Array(event.data as ArrayBuffer);
    if (deliver) deliver(bytes);
    else inbox.push(bytes);
    const fn = wake;
    wake = undefined;
    fn?.();
  });
  ws.addEventListener("close", (event) => {
    closedCode = event.code;
    const fn = wake;
    wake = undefined;
    fn?.();
    onWsClose?.();
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error("e2e-ws-open-failed")));
  });
  const nextFrame = async () => {
    while (inbox.length === 0) {
      if (closedCode !== undefined) throw new Error(`closed:${closedCode}`);
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
    return inbox.shift()!;
  };
  const ownedIdentity = input.clientIdentity === undefined;
  const identity =
    input.clientIdentity ?? new NoiseIdentity(primitives, primitives.randomBytes(32));
  const handshake = createNoiseHandshake(primitives, {
    role: "initiator",
    identity,
    prologue: sshCodeNoisePrologue("XX", input.environmentId),
    pattern: "XX",
  });
  const m1Body = await handshake.writeMessage();
  const m1 = new Uint8Array(6 + m1Body.length);
  m1.set([0x54, 0x33, 0x45, 0x32, 1, 1], 0);
  m1.set(m1Body, 6);
  ws.send(m1);

  const m2 = await nextFrame();
  await handshake.readMessage(m2.subarray(1));
  const transcript = Buffer.from(handshake.handshakeHash()).toString("base64url");
  const sessionCred = input.sessionCredential?.(transcript);
  const m3Payload = encoder.encode(
    JSON.stringify({
      v: 1,
      vmax: 1,
      op: ORCHESTRATION_PROTOCOL_VERSION,
      client: { surface: "mobile", appVersion: "test" },
      ...(sessionCred ? { session: sessionCred } : {}),
    }),
  );
  const m3Body = await handshake.writeMessage(m3Payload);
  const m3 = new Uint8Array(1 + m3Body.length);
  m3[0] = 3;
  m3.set(m3Body, 1);
  ws.send(m3);

  const finished = await handshake.finish();
  handshake.close();
  if (ownedIdentity) identity.close();
  if (finished.state !== "ready") {
    ws.close();
    throw new Error("handshake-not-ready");
  }

  const controls: ControlMessage[] = [];
  let controlWaiter: ((msg: ControlMessage) => void) | undefined;
  const rpcQueue: Array<string | Uint8Array> = [];
  let rpcWaiter: (() => void) | undefined;
  let sessionEnded = false;
  let sessionEndWaiter: (() => void) | undefined;
  const clock: StreamClock = {
    now: () => performance.now(),
    schedule: (delay, run) => {
      const id = setTimeout(run, delay);
      return () => clearTimeout(id);
    },
  };
  const streamSession = createStreamSession({
    role: "client",
    transport: finished.result.transport,
    clock,
    sendCiphertext: (bytes) => ws.send(bytes),
    onEvent: (event) => {
      if (event.type === "control") {
        if (controlWaiter) {
          const fn = controlWaiter;
          controlWaiter = undefined;
          fn(event.message);
        } else {
          controls.push(event.message);
        }
      } else if (event.type === "rpc") {
        rpcQueue.push(event.message);
        const fn = rpcWaiter;
        rpcWaiter = undefined;
        fn?.();
      } else if (event.type === "session-close") {
        sessionEnded = true;
        const fn = rpcWaiter;
        rpcWaiter = undefined;
        fn?.();
        sessionEndWaiter?.();
      }
    },
  });
  onWsClose = () => {
    sessionEnded = true;
    streamSession.close();
    const fn = rpcWaiter;
    rpcWaiter = undefined;
    fn?.();
    sessionEndWaiter?.();
  };
  deliver = (bytes) => streamSession.receiveCiphertext(bytes);
  for (const buffered of inbox.splice(0)) streamSession.receiveCiphertext(buffered);

  const nextControl = () =>
    controls.length > 0
      ? Promise.resolve(controls.shift()!)
      : new Promise<ControlMessage>((resolve, reject) => {
          if (sessionEnded) return reject(new Error("session-ended"));
          controlWaiter = resolve;
        });

  const first = await nextControl();
  const closeError = () =>
    new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: 1000 }) });
  const rpcSocket = Socket.make({
    reader: Effect.succeed({
      pull: Effect.callback((resume) => {
        const take = () => {
          if (rpcQueue.length > 0) {
            resume(
              Effect.succeed(
                rpcQueue.splice(0) as unknown as readonly [
                  string | Uint8Array,
                  ...(string | Uint8Array)[],
                ],
              ),
            );
          } else if (sessionEnded) {
            resume(Effect.fail(closeError()));
          } else {
            rpcWaiter = take;
          }
        };
        take();
        return Effect.sync(() => {
          if (rpcWaiter === take) rpcWaiter = undefined;
        });
      }),
      upgrade: () => Effect.fail(closeError()),
    }),
    writer: Effect.succeed({
      write: (chunk) =>
        Socket.isCloseEvent(chunk)
          ? Effect.sync(() => streamSession.close())
          : Effect.tryPromise({
              try: () => streamSession.writeRpc(chunk),
              catch: (cause) =>
                new Socket.SocketError({ reason: new Socket.SocketWriteError({ cause }) }),
            }),
      writeAll: (chunks) =>
        Effect.forEach(chunks, (chunk) =>
          Socket.isCloseEvent(chunk)
            ? Effect.void
            : Effect.tryPromise({
                try: () => streamSession.writeRpc(chunk),
                catch: (cause) =>
                  new Socket.SocketError({ reason: new Socket.SocketWriteError({ cause }) }),
              }),
        ),
    }),
  });

  const waitClosed = () =>
    sessionEnded
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          sessionEndWaiter = resolve;
        });

  return {
    first,
    nextControl,
    sendControl: (message: ControlMessage) => streamSession.sendControl(message),
    rpcSocket,
    waitClosed,
    close: () => {
      streamSession.close();
      ws.close();
    },
  };
}

function callEncryptedRpc<A, E>(
  rpcSocket: Socket.Socket,
  use: (client: TestRpcClient) => Effect.Effect<A, E>,
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const protocol = yield* RpcClient.makeProtocolSocket().pipe(
        Effect.provideService(Socket.Socket, rpcSocket),
        Effect.provide(RpcSerialization.layerJson),
      );
      const client = yield* RpcClient.make(TestRpcGroup).pipe(
        Effect.provideService(RpcClient.Protocol, protocol),
      );
      return yield* use(client as never);
    }),
  );
}

const tempDir = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.makeTempDirectoryScoped({ prefix: "t3-enc-only-" });
});

describe("Encrypted-only remote connections switch (real handshakes)", () => {
  it.live(
    "ON + trusted phone: login, terminal & secret permissions, reconnect after restart, and phone cannot change switch",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dir = yield* tempDir;
          const envId = EnvironmentId.make("enc-only-mac");
          const phone = makePhoneIdentity();

          // --- First server boot: pair phone inside /api/e2e/ws, then turn switch ON ---
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* startTestServer({ baseDir: dir, environmentId: envId });

              // Direct Mac desktop signs in via desktop-bootstrap.
              const desktopLogin = yield* Effect.promise(() =>
                signInBearerHttp(server.port, DESKTOP_TOKEN),
              );
              expect(desktopLogin.ok).toBe(true);
              if (!desktopLogin.ok) return;

              // Before any phone connects: switch is OFF and cannot be turned on.
              const initialStatus = yield* withPlainWsRpc(
                server.port,
                `/ws?wsTicket=${encodeURIComponent(desktopLogin.ticket)}`,
                undefined,
                (client) => client[WS_METHODS.ownerPhonesEncryptedOnlyGet]({}),
              );
              expect(initialStatus).toMatchObject({
                state: "off",
                canEnable: false,
                canManage: true,
                available: true,
              });

              const refusedEarly = yield* withPlainWsRpc(
                server.port,
                `/ws?wsTicket=${encodeURIComponent(desktopLogin.ticket)}`,
                undefined,
                (client) =>
                  client[WS_METHODS.ownerPhonesEncryptedOnlySet]({ action: "on" }).pipe(
                    Effect.exit,
                  ),
              );
              expect(Exit.isFailure(refusedEarly)).toBe(true);

              // Mac shows pairing code; phone connects via /api/e2e/ws and claims code.
              const pairing = yield* withPlainWsRpc(
                server.port,
                `/ws?wsTicket=${encodeURIComponent(desktopLogin.ticket)}`,
                undefined,
                (client) => client[WS_METHODS.ownerPhonesStartPairing]({}),
              );
              const preGrant = yield* server.auth.createPairingLink({
                subject: "cloud-connect",
                scopes: AuthOwnerConnectScopes,
                proofKeyThumbprint: phone.thumbprint,
              });
              const prePhoneLogin = yield* Effect.promise(() =>
                signInPhoneHttp(server.port, preGrant.credential, phone),
              );
              expect(prePhoneLogin.ok).toBe(true);
              if (!prePhoneLogin.ok) return;

              const preConn = yield* Effect.promise(() =>
                openEncryptedSocket({
                  port: server.port,
                  environmentId: envId,
                  sessionCredential: (handshake) => ({
                    url: `/ws?wsTicket=${encodeURIComponent(prePhoneLogin.ticket)}`,
                    dpop: phone.signDpop({
                      method: "GET",
                      url: `http://127.0.0.1:${server.port}${E2E_SOCKET_PATH}`,
                      accessToken: prePhoneLogin.ticket,
                      handshake,
                    }),
                  }),
                }),
              );
              yield* Effect.addFinalizer(() => Effect.sync(preConn.close));
              expect(preConn.first).toMatchObject({ t: "ready", require: false });

              const claimRes = yield* callEncryptedRpc(preConn.rpcSocket, (client) =>
                client[WS_METHODS.ownerPhonesClaim]({
                  proof: OwnerKeys.ownerPhonePairingProof(pairing.code, phone.thumbprint),
                }),
              );
              expect(claimRes).toEqual({ result: "trusted" });

              // Mac turns encrypted-only ON; trusted phone is preserved (not cleared!).
              const turnedOn = yield* withPlainWsRpc(
                server.port,
                `/ws?wsTicket=${encodeURIComponent(desktopLogin.ticket)}`,
                undefined,
                (client) => client[WS_METHODS.ownerPhonesEncryptedOnlySet]({ action: "on" }),
              );
              expect(turnedOn).toEqual({ state: "on", canEnable: true });
              expect(OwnerKeys.isTrustedOwnerKey(phone.thumbprint)).toBe(true);

              // Trusted phone signs in fresh with ON: mint -> /oauth/token -> /websocket-ticket/rpc -> /api/e2e/ws.
              const onGrant = yield* server.auth.createPairingLink({
                subject: "cloud-connect",
                scopes: AuthOwnerConnectScopes,
                proofKeyThumbprint: phone.thumbprint,
              });
              const phoneLogin = yield* Effect.promise(() =>
                signInPhoneHttp(server.port, onGrant.credential, phone),
              );
              expect(phoneLogin.ok).toBe(true);
              if (!phoneLogin.ok) return;

              const phoneConn = yield* Effect.promise(() =>
                openEncryptedSocket({
                  port: server.port,
                  environmentId: envId,
                  sessionCredential: (handshake) => ({
                    url: `/ws?wsTicket=${encodeURIComponent(phoneLogin.ticket)}`,
                    dpop: phone.signDpop({
                      method: "GET",
                      url: `http://127.0.0.1:${server.port}${E2E_SOCKET_PATH}`,
                      accessToken: phoneLogin.ticket,
                      handshake,
                    }),
                  }),
                }),
              );
              yield* Effect.addFinalizer(() => Effect.sync(phoneConn.close));
              expect(phoneConn.first).toMatchObject({ t: "ready", require: true });

              // Inside the encrypted socket: secret permissions, terminal permissions, and read work.
              const keysRes = yield* callEncryptedRpc(phoneConn.rpcSocket, (client) =>
                client[WS_METHODS.apiKeysManage]({ action: "list" }),
              );
              expect(keysRes).toHaveLength(1);

              yield* callEncryptedRpc(phoneConn.rpcSocket, (client) =>
                client[WS_METHODS.terminalWrite]({
                  threadId: ThreadId.make("thread-1"),
                  terminalId: "term-1",
                  data: "echo ok\n",
                }),
              );
              expect(server.terminalWrites).toEqual(["echo ok\n"]);

              const phoneRead = yield* callEncryptedRpc(phoneConn.rpcSocket, (client) =>
                client[WS_METHODS.ownerPhonesEncryptedOnlyGet]({}),
              );
              expect(phoneRead).toMatchObject({ state: "on", canManage: false, available: true });

              // Trusted phone CANNOT change the switch (on, off, or reset).
              for (const action of ["off", "on", "reset"] as const) {
                const denied = yield* callEncryptedRpc(phoneConn.rpcSocket, (client) =>
                  client[WS_METHODS.ownerPhonesEncryptedOnlySet]({ action }).pipe(Effect.exit),
                );
                expect(Exit.isFailure(denied)).toBe(true);
              }
              expect(yield* server.store.requireState).toBe("on");
            }),
          );

          // --- Second server boot (real restart from disk): phone reconnects with full rights ---
          yield* Effect.scoped(
            Effect.gen(function* () {
              const restarted = yield* startTestServer({ baseDir: dir, environmentId: envId });
              expect(yield* restarted.store.requireState).toBe("on");
              expect(OwnerKeys.isTrustedOwnerKey(phone.thumbprint)).toBe(true);

              const grantAfterRestart = yield* restarted.auth.createPairingLink({
                subject: "cloud-connect",
                scopes: AuthOwnerConnectScopes,
                proofKeyThumbprint: phone.thumbprint,
              });
              const loginAfterRestart = yield* Effect.promise(() =>
                signInPhoneHttp(restarted.port, grantAfterRestart.credential, phone),
              );
              expect(loginAfterRestart.ok).toBe(true);
              if (!loginAfterRestart.ok) return;

              const conn = yield* Effect.promise(() =>
                openEncryptedSocket({
                  port: restarted.port,
                  environmentId: envId,
                  sessionCredential: (handshake) => ({
                    url: `/ws?wsTicket=${encodeURIComponent(loginAfterRestart.ticket)}`,
                    dpop: phone.signDpop({
                      method: "GET",
                      url: `http://127.0.0.1:${restarted.port}${E2E_SOCKET_PATH}`,
                      accessToken: loginAfterRestart.ticket,
                      handshake,
                    }),
                  }),
                }),
              );
              yield* Effect.addFinalizer(() => Effect.sync(conn.close));
              expect(conn.first).toMatchObject({ t: "ready", require: true });
              const keysRes = yield* callEncryptedRpc(conn.rpcSocket, (client) =>
                client[WS_METHODS.apiKeysManage]({ action: "list" }),
              );
              expect(keysRes).toHaveLength(1);
            }),
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "ON + attacker cloud-connect key is refused everywhere, and replaying the phone's own token in plaintext is refused",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dir = yield* tempDir;
          const envId = EnvironmentId.make("enc-only-attacks");
          const phone = makePhoneIdentity();
          const attacker = makePhoneIdentity();
          const server = yield* startTestServer({ baseDir: dir, environmentId: envId });

          // Attacker signs in while require is STILL OFF, holding a valid pre-switch ticket.
          const preAttackerGrant = yield* server.auth.createPairingLink({
            subject: "cloud-connect",
            scopes: AuthOwnerConnectScopes,
            proofKeyThumbprint: attacker.thumbprint,
          });
          const preAttackerLogin = yield* Effect.promise(() =>
            signInPhoneHttp(server.port, preAttackerGrant.credential, attacker),
          );
          expect(preAttackerLogin.ok).toBe(true);
          if (!preAttackerLogin.ok) return;

          // Trust phone and turn switch ON.
          const { code } = OwnerKeys.startOwnerPhonePairing();
          expect(
            OwnerKeys.claimOwnerPhonePairing(
              phone.thumbprint,
              OwnerKeys.ownerPhonePairingProof(code, phone.thumbprint),
            ),
          ).toBe("trusted");
          yield* server.toggle.setRequire(true);

          // 1. Relay minting a cloud-connect grant for another (attacker) key is refused.
          const attackerMint = yield* server.auth
            .createPairingLink({
              subject: "cloud-connect",
              scopes: AuthOwnerConnectScopes,
              proofKeyThumbprint: attacker.thumbprint,
            })
            .pipe(Effect.exit);
          expect(Exit.isFailure(attackerMint)).toBe(true);

          // Attacker trying to use their pre-switch ticket inside /api/e2e/ws is refused (zero owner rights).
          const attackerE2e = yield* Effect.promise(() =>
            openEncryptedSocket({
              port: server.port,
              environmentId: envId,
              sessionCredential: (handshake) => ({
                url: `/ws?wsTicket=${encodeURIComponent(preAttackerLogin.ticket)}`,
                dpop: attacker.signDpop({
                  method: "GET",
                  url: `http://127.0.0.1:${server.port}${E2E_SOCKET_PATH}`,
                  accessToken: preAttackerLogin.ticket,
                  handshake,
                }),
              }),
            }),
          );
          yield* Effect.addFinalizer(() => Effect.sync(attackerE2e.close));
          expect(attackerE2e.first).toMatchObject({ t: "close", reason: "session-invalid" });

          const attackerDirectIssue = yield* server.sessions
            .issue({
              subject: "cloud-connect",
              method: "dpop-access-token",
              scopes: AuthOwnerConnectScopes,
              proofKeyThumbprint: attacker.thumbprint,
            })
            .pipe(Effect.exit);
          expect(Exit.isFailure(attackerDirectIssue)).toBe(true);

          // 2. Trusted phone obtains a real access token + rpc ticket, then someone replays them in plaintext.
          const phoneGrant = yield* server.auth.createPairingLink({
            subject: "cloud-connect",
            scopes: AuthOwnerConnectScopes,
            proofKeyThumbprint: phone.thumbprint,
          });
          const phoneLogin = yield* Effect.promise(() =>
            signInPhoneHttp(server.port, phoneGrant.credential, phone),
          );
          expect(phoneLogin.ok).toBe(true);
          if (!phoneLogin.ok) return;

          // Replay phone's access_token on plaintext HTTP data route -> 401!
          const probeUrl = `http://127.0.0.1:${server.port}/api/probe`;
          const probeRes = yield* Effect.promise(() =>
            fetch(probeUrl, {
              headers: {
                authorization: `DPoP ${phoneLogin.accessToken}`,
                dpop: phone.signDpop({
                  method: "GET",
                  url: probeUrl,
                  accessToken: phoneLogin.accessToken,
                }),
              },
            }),
          );
          expect(probeRes.status).toBe(401);

          // Replay phone's access_token on plaintext media ticket endpoint -> 401!
          const mediaTicketUrl = `http://127.0.0.1:${server.port}/api/auth/websocket-ticket/media`;
          const mediaRes = yield* Effect.promise(() =>
            fetch(mediaTicketUrl, {
              method: "POST",
              headers: {
                authorization: `DPoP ${phoneLogin.accessToken}`,
                dpop: phone.signDpop({
                  method: "POST",
                  url: mediaTicketUrl,
                  accessToken: phoneLogin.accessToken,
                }),
              },
            }),
          );
          expect(mediaRes.status).toBe(401);

          // Replay phone's wsTicket on plaintext GET /ws (even with plaintextChosen: true!) -> 401!
          const plainWsUrl = `http://127.0.0.1:${server.port}/ws?wsTicket=${encodeURIComponent(phoneLogin.ticket)}`;
          const plainWsProof = phone.signDpop({
            method: "GET",
            url: plainWsUrl,
            accessToken: phoneLogin.ticket,
            plaintextChosen: true,
          });
          const plainWsAttempt = yield* withPlainWsRpc(
            server.port,
            `/ws?wsTicket=${encodeURIComponent(phoneLogin.ticket)}&dpop=${encodeURIComponent(plainWsProof)}`,
            undefined,
            () => Effect.succeed("opened"),
          ).pipe(Effect.exit);
          expect(Exit.isFailure(plainWsAttempt)).toBe(true);

          // Relay-proxied session on plaintext /ws cannot read or change the switch.
          const adminLink = yield* server.auth.createPairingLink({
            subject: "one-time-token",
            scopes: AuthAdministrativeScopes,
          });
          const adminLogin = yield* Effect.promise(() =>
            signInBearerHttp(server.port, adminLink.credential),
          );
          expect(adminLogin.ok).toBe(true);
          if (!adminLogin.ok) return;
          const proxiedSet = yield* withPlainWsRpc(
            server.port,
            `/ws?wsTicket=${encodeURIComponent(adminLogin.ticket)}`,
            { "x-forwarded-for": "203.0.113.5" },
            (client) =>
              client[WS_METHODS.ownerPhonesEncryptedOnlySet]({ action: "off" }).pipe(Effect.exit),
          );
          expect(Exit.isFailure(proxiedSet)).toBe(true);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "ON + key removed: live encrypted connection drops immediately, pending grant race is refused, and phone stays out",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dir = yield* tempDir;
          const envId = EnvironmentId.make("enc-only-remove");
          const phone = makePhoneIdentity();
          const server = yield* startTestServer({ baseDir: dir, environmentId: envId });

          const { code } = OwnerKeys.startOwnerPhonePairing();
          expect(
            OwnerKeys.claimOwnerPhonePairing(
              phone.thumbprint,
              OwnerKeys.ownerPhonePairingProof(code, phone.thumbprint),
            ),
          ).toBe("trusted");
          yield* server.toggle.setRequire(true);

          const grant1 = yield* server.auth.createPairingLink({
            subject: "cloud-connect",
            scopes: AuthOwnerConnectScopes,
            proofKeyThumbprint: phone.thumbprint,
          });
          // Also mint a second grant before removal to test the race condition.
          const racingGrant = yield* server.auth.createPairingLink({
            subject: "cloud-connect",
            scopes: AuthOwnerConnectScopes,
            proofKeyThumbprint: phone.thumbprint,
          });

          const phoneLogin = yield* Effect.promise(() =>
            signInPhoneHttp(server.port, grant1.credential, phone),
          );
          expect(phoneLogin.ok).toBe(true);
          if (!phoneLogin.ok) return;

          const conn = yield* Effect.promise(() =>
            openEncryptedSocket({
              port: server.port,
              environmentId: envId,
              sessionCredential: (handshake) => ({
                url: `/ws?wsTicket=${encodeURIComponent(phoneLogin.ticket)}`,
                dpop: phone.signDpop({
                  method: "GET",
                  url: `http://127.0.0.1:${server.port}${E2E_SOCKET_PATH}`,
                  accessToken: phoneLogin.ticket,
                  handshake,
                }),
              }),
            }),
          );
          yield* Effect.addFinalizer(() => Effect.sync(conn.close));
          expect(conn.first).toMatchObject({ t: "ready", require: true });

          // Owner removes the phone key: live encrypted socket gets close("session-invalid") and drops.
          const nextCtrlPromise = conn.nextControl();
          expect(OwnerKeys.removeOwnerKey(phone.thumbprint)).toBe(true);
          const closeMsg = yield* Effect.promise(() => nextCtrlPromise);
          expect(closeMsg).toMatchObject({ t: "close", reason: "session-invalid" });
          yield* Effect.promise(() => conn.waitClosed());

          // Racing grant minted BEFORE removal is refused at /oauth/token (401).
          const raceRes = yield* Effect.promise(() =>
            signInPhoneHttp(server.port, racingGrant.credential, phone),
          );
          expect(raceRes).toMatchObject({ ok: false, stage: "token", status: 401 });

          // Reconnecting with the previous ticket is refused inside /api/e2e/ws.
          const retryConn = yield* Effect.promise(() =>
            openEncryptedSocket({
              port: server.port,
              environmentId: envId,
              sessionCredential: (handshake) => ({
                url: `/ws?wsTicket=${encodeURIComponent(phoneLogin.ticket)}`,
                dpop: phone.signDpop({
                  method: "GET",
                  url: `http://127.0.0.1:${server.port}${E2E_SOCKET_PATH}`,
                  accessToken: phoneLogin.ticket,
                  handshake,
                }),
              }),
            }),
          );
          yield* Effect.addFinalizer(() => Effect.sync(retryConn.close));
          expect(retryConn.first).toMatchObject({ t: "close", reason: "session-invalid" });
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "nothing turns it on automatically (pinned on real socket + restart), enrolled device keeps working, and reset recovers from locked state",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const dir = yield* tempDir;
          const envId = EnvironmentId.make("enc-only-no-auto");
          const enrolledIdentity = new NoiseIdentity(primitives, primitives.randomBytes(32));
          yield* Effect.addFinalizer(() => Effect.sync(() => enrolledIdentity.close()));

          // Boot 1: enroll a device, connect over /api/e2e/ws and send CONTROL `pinned`.
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* startTestServer({ baseDir: dir, environmentId: envId });
              const device = yield* server.store.addDevice(
                Uint8Array.from(enrolledIdentity.publicKey()),
                { label: "iPhone", kind: "ios", enrolledVia: "qr" },
                { hasLiveGrant: () => false },
              );
              const conn = yield* Effect.promise(() =>
                openEncryptedSocket({
                  port: server.port,
                  environmentId: envId,
                  clientIdentity: enrolledIdentity,
                }),
              );
              yield* Effect.addFinalizer(() => Effect.sync(conn.close));
              expect(conn.first).toMatchObject({ t: "ready", require: false });
              yield* Effect.promise(() => conn.sendControl({ t: "pinned", deviceId: device.id }));
              yield* Effect.sleep("50 millis");
              expect(yield* server.store.requireState).toBe("off");
            }),
          );

          // Boot 2: after restart, require is STILL off; turn ON, verify enrolled device keeps working, then tear key file to enter `locked`.
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* startTestServer({ baseDir: dir, environmentId: envId });
              expect(yield* server.store.requireState).toBe("off");
              yield* server.toggle.setRequire(true);
              expect(yield* server.store.requireState).toBe("on");

              const enrolledConn = yield* Effect.promise(() =>
                openEncryptedSocket({
                  port: server.port,
                  environmentId: envId,
                  clientIdentity: enrolledIdentity,
                }),
              );
              yield* Effect.addFinalizer(() => Effect.sync(enrolledConn.close));
              expect(enrolledConn.first).toMatchObject({ t: "ready", require: true });
              // Enrolled device keeps working for terminal ops, but cannot flip the switch.
              yield* callEncryptedRpc(enrolledConn.rpcSocket, (client) =>
                client[WS_METHODS.terminalWrite]({
                  threadId: ThreadId.make("thread-2"),
                  terminalId: "term-2",
                  data: "ls\n",
                }),
              );
              expect(server.terminalWrites).toEqual(["ls\n"]);
              const deniedEnrolledSet = yield* callEncryptedRpc(enrolledConn.rpcSocket, (client) =>
                client[WS_METHODS.ownerPhonesEncryptedOnlySet]({ action: "off" }).pipe(Effect.exit),
              );
              expect(Exit.isFailure(deniedEnrolledSet)).toBe(true);
            }),
          );

          // Tear the static key file on disk to force `locked` state with `requireWasOn: true`.
          const paths = yield* Config.deriveServerPaths(dir, undefined, {
            baseDirIsExplicit: true,
          });
          NodeFS.writeFileSync(
            NodePath.join(paths.secretsDir, "e2e-static-x25519.bin"),
            new Uint8Array(7),
          );

          // Boot 3: server starts in `locked`, refuses remote logins, and explicit RPC `reset` recovers to `off`.
          yield* Effect.scoped(
            Effect.gen(function* () {
              const server = yield* startTestServer({ baseDir: dir, environmentId: envId });
              expect(yield* server.store.requireState).toBe("locked");

              const desktopLogin = yield* Effect.promise(() =>
                signInBearerHttp(server.port, DESKTOP_TOKEN),
              );
              expect(desktopLogin.ok).toBe(true);
              if (!desktopLogin.ok) return;

              const lockedStatus = yield* withPlainWsRpc(
                server.port,
                `/ws?wsTicket=${encodeURIComponent(desktopLogin.ticket)}`,
                undefined,
                (client) => client[WS_METHODS.ownerPhonesEncryptedOnlyGet]({}),
              );
              expect(lockedStatus).toMatchObject({
                state: "locked",
                canEnable: false,
                canManage: true,
              });

              // Plain `off` while locked tells the owner to restart, and only then to use Reset.
              const offWhileLocked = yield* withPlainWsRpc(
                server.port,
                `/ws?wsTicket=${encodeURIComponent(desktopLogin.ticket)}`,
                undefined,
                (client) =>
                  client[WS_METHODS.ownerPhonesEncryptedOnlySet]({ action: "off" }).pipe(
                    Effect.exit,
                  ),
              );
              expect(Exit.isFailure(offWhileLocked)).toBe(true);
              expect(String(offWhileLocked)).toContain(
                "Restart SSHCode on it. If that doesn't help, use Reset",
              );

              // Explicit `reset` recovers to `off` with fresh encryption keys.
              const resetRes = yield* withPlainWsRpc(
                server.port,
                `/ws?wsTicket=${encodeURIComponent(desktopLogin.ticket)}`,
                undefined,
                (client) => client[WS_METHODS.ownerPhonesEncryptedOnlySet]({ action: "reset" }),
              );
              expect(resetRes).toEqual({ state: "off", canEnable: false });
              expect(yield* server.store.requireState).toBe("off");
            }),
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
