// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto has no generateKeyPairSync or sign.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Runs the authenticated RPC handler on a test socket.
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  authScopeResponse,
  AuthAdministrativeScopes,
  AuthOwnerConnectScopes,
  AuthStandardClientScopes,
  EnvironmentAuthenticatedAuth,
  type EnvironmentAuthInvalidError,
  type EnvironmentInternalError,
} from "@t3tools/contracts";
import {
  computeDpopAccessTokenHash,
  computeDpopJwkThumbprint,
  type DpopPublicJwk,
} from "@t3tools/shared/dpop";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import { currentDesktopBootstrapToken } from "@t3tools/shared/desktopBootstrapToken";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as RpcServer from "effect/rpc/RpcServer";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as SqlClient from "effect/sql/SqlClient";
import { HttpServerRequest, HttpServerResponse } from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import { ownerMediaRoute, canUseOwnerBrowser } from "../preview/OwnerMediaRoute.ts";
import { httpRequestProvenance, isDirectOwnerProof } from "../requestProvenance.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PersistenceErrors from "../persistence/Errors.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as AuthPairingLinks from "../persistence/AuthPairingLinks.ts";
import * as PairingGrantStore from "./PairingGrantStore.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import * as OwnerSession from "./OwnerSession.ts";
import * as AuthHttp from "./http.ts";

import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as SessionStore from "./SessionStore.ts";

/** Pinned so dev-mode cookie tests can assert the port-scoped name. */
const TEST_SERVER_PORT = 13_773;
const isPairingCredentialIssueError = Schema.is(PairingGrantStore.PairingCredentialIssueError);
const isPersistenceSqlError = Schema.is(PersistenceErrors.PersistenceSqlError);

const layerServerConfig = (overrides?: Partial<ServerConfig.ServerConfig["Service"]>) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return {
        ...config,
        ...overrides,
        // Keep the test server deterministic even when the default test layer
        // changes its development port.
        port: TEST_SERVER_PORT,
      } satisfies ServerConfig.ServerConfig["Service"];
    }),
  ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-auth-server-test-" })));

const layerEnvironmentAuth = (overrides?: Partial<ServerConfig.ServerConfig["Service"]>) =>
  EnvironmentAuth.layer.pipe(
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provideMerge(layerServerConfig(overrides)),
  );

const makeCookieRequest = (
  cookieName: string,
  sessionToken: string,
): Parameters<EnvironmentAuth.EnvironmentAuth["Service"]["authenticateHttpRequest"]>[0] =>
  ({
    cookies: {
      [cookieName]: sessionToken,
    },
    headers: {},
  }) as unknown as Parameters<
    EnvironmentAuth.EnvironmentAuth["Service"]["authenticateHttpRequest"]
  >[0];

const makeBearerRequest = (
  token: string,
): Parameters<EnvironmentAuth.EnvironmentAuth["Service"]["authenticateHttpRequest"]>[0] =>
  ({
    cookies: {},
    headers: {
      authorization: `Bearer ${token}`,
    },
  }) as unknown as Parameters<
    EnvironmentAuth.EnvironmentAuth["Service"]["authenticateHttpRequest"]
  >[0];

const requestMetadata = {
  deviceType: "desktop" as const,
  os: "macOS",
  browser: "Chrome",
  ipAddress: "192.168.1.23",
};

const makeDpopKey = () => {
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const publicJwk = publicKey.export({ format: "jwk" }) as DpopPublicJwk;
  let proofCount = 0;
  return {
    thumbprint: computeDpopJwkThumbprint(publicJwk),
    sign: (input: {
      readonly method: string;
      readonly url: string;
      readonly token: string;
      readonly iat: number;
    }) => {
      const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const header = encode({ typ: "dpop+jwt", alg: "ES256", jwk: publicJwk });
      const payload = encode({
        htm: input.method,
        htu: input.url,
        jti: `proof-${++proofCount}`,
        iat: input.iat,
        ath: computeDpopAccessTokenHash(input.token),
      });
      const signature = NodeCrypto.sign("sha256", Buffer.from(`${header}.${payload}`), {
        key: privateKey,
        dsaEncoding: "ieee-p1363",
      }).toString("base64url");
      return `${header}.${payload}.${signature}`;
    },
  };
};

it.layer(NodeServices.layer)("EnvironmentAuth.layer", (it) => {
  it.effect("provides owner authority to desktop bootstrap over HTTP and the RPC upgrade", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      // Call the middleware directly. Router metadata, route params and search params
      // are supplied by HttpApi at runtime and this middleware only reads the request.
      const middleware = Context.get(
        yield* Layer.build(AuthHttp.layerAuthenticatedAuth),
        EnvironmentAuthenticatedAuth,
      ) as unknown as (
        handler: Effect.Effect<HttpServerResponse.HttpServerResponse>,
      ) => Effect.Effect<
        HttpServerResponse.HttpServerResponse,
        EnvironmentAuthInvalidError | EnvironmentInternalError,
        HttpServerRequest.HttpServerRequest
      >;
      const check = (token: string) => {
        const headers = { host: "127.0.0.1", authorization: `Bearer ${token}` };
        const request = HttpServerRequest.fromWeb(new Request("http://127.0.0.1/", { headers }));
        const upgrade = HttpServerRequest.fromWeb(new Request("http://127.0.0.1/ws", { headers }));
        return Effect.gen(function* () {
          const observed =
            yield* Deferred.make<Option.Option<OwnerSession.OwnerSession["Service"]>>();
          yield* middleware(
            OwnerSession.current.pipe(
              Effect.tap((owner) => Deferred.succeed(observed, owner)),
              Effect.as(HttpServerResponse.empty()),
            ),
          ).pipe(Effect.provideService(HttpServerRequest.HttpServerRequest, request));
          const onHttp = yield* Deferred.await(observed);
          const session = yield* auth.authenticateWebSocketUpgrade(upgrade, "rpc");
          const onSocket = yield* OwnerSession.current.pipe(
            OwnerSession.withAuthenticatedSession(session, "plaintext"),
          );
          return { onHttp, onSocket, session };
        });
      };

      const desktop = yield* auth.exchangeBootstrapCredentialForAccessToken(
        "desktop-bootstrap-token",
        undefined,
        requestMetadata,
      );
      const admin = yield* auth.issueSession({ scopes: AuthAdministrativeScopes });
      const pair = yield* auth.createPairingLink({
        subject: "one-time-token",
        label: "t3 pair",
        scopes: AuthAdministrativeScopes,
      });
      const paired = yield* auth.exchangeBootstrapCredentialForAccessToken(
        pair.credential,
        undefined,
        requestMetadata,
      );

      const desktopResult = yield* check(desktop.access_token);
      expect(desktopResult.onHttp).toEqual(Option.some({ source: "desktop-bootstrap" }));
      expect(desktopResult.onSocket).toEqual(Option.some({ source: "desktop-bootstrap" }));
      const adminResult = yield* check(admin.token);
      expect(adminResult.session.scopes).toEqual(AuthAdministrativeScopes);
      expect(adminResult.onHttp).toEqual(Option.none());
      expect(adminResult.onSocket).toEqual(Option.none());
      const pairResult = yield* check(paired.access_token);
      expect(pairResult.session.subject).toBe("one-time-token");
      expect(pairResult.onHttp).toEqual(Option.none());
      expect(pairResult.onSocket).toEqual(Option.none());
    }).pipe(
      Effect.provide(layerEnvironmentAuth({ desktopBootstrapToken: "desktop-bootstrap-token" })),
    ),
  );

  it.effect("carries desktop owner authority into a WebSocket RPC handler", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const group = RpcGroup.make(Rpc.make("isOwner", { success: Schema.Boolean }));
      const handlers = group.toLayer({
        isOwner: () => OwnerSession.current.pipe(Effect.map(Option.isSome)),
      });
      const transport = NodeHttp.createServer();
      const sockets = new Set<{ destroy: () => void }>();
      transport.on("connection", (socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
      });
      const server = yield* NodeHttpServer.make(() => transport, {
        host: "127.0.0.1",
        port: 0,
      });
      yield* server.serve(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (!request.url.startsWith("/ws?")) return HttpServerResponse.empty({ status: 404 });
          const session = yield* auth.authenticateWebSocketUpgrade(request, "rpc");
          const { protocol, httpEffect } = yield* RpcServer.makeProtocolWithHttpEffectWebsocket;
          yield* RpcServer.make(group).pipe(
            Effect.provide(handlers),
            OwnerSession.withAuthenticatedSession(session, "plaintext"),
            Effect.provideService(RpcServer.Protocol, protocol),
            Effect.forkScoped,
          );
          return yield* httpEffect;
        }).pipe(Effect.provide(RpcSerialization.layerJson)),
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const socket of sockets) socket.destroy();
        }),
      );
      if (!("port" in server.address)) return yield* Effect.die("Expected a TCP test address.");
      const port = server.address.port;
      const readOwner = (token: string) =>
        Effect.scoped(
          Effect.gen(function* () {
            const session = yield* auth.authenticateHttpRequest(makeBearerRequest(token));
            const { ticket } = yield* auth.issueWebSocketTicket(session, { use: "rpc" });
            return yield* RpcClient.make(group).pipe(
              Effect.flatMap((client) => client.isOwner()),
              Effect.provide(
                RpcClient.layerProtocolSocket().pipe(
                  Layer.provide(RpcSerialization.layerJson),
                  Layer.provide(
                    Socket.layerWebSocket(`ws://127.0.0.1:${port}/ws?wsTicket=${ticket}`),
                  ),
                  Layer.provide(Socket.layerWebSocketConstructorGlobal),
                ),
              ),
              Effect.timeout("30 seconds"),
            );
          }),
        );
      const desktop = yield* auth.exchangeBootstrapCredentialForAccessToken(
        "desktop-bootstrap-token",
        undefined,
        requestMetadata,
      );
      const admin = yield* auth.issueSession({ scopes: AuthAdministrativeScopes });
      expect(yield* readOwner(desktop.access_token)).toBe(true);
      expect(yield* readOwner(admin.token)).toBe(false);
    }).pipe(
      Effect.provide(layerEnvironmentAuth({ desktopBootstrapToken: "desktop-bootstrap-token" })),
      TestClock.withLive,
    ),
  );

  // The installed desktop app signs in this way: it sends its secret and exchanges
  // the token that secret derives for the current window.
  it.effect("signs a desktop in through the rotating token its secret derives", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const now = yield* DateTime.now;
      const exchanged = yield* auth.exchangeBootstrapCredentialForAccessToken(
        currentDesktopBootstrapToken("desktop-secret", now.epochMilliseconds),
        undefined,
        requestMetadata,
      );
      const upgrade = HttpServerRequest.fromWeb(
        new Request("http://127.0.0.1/ws", {
          headers: { host: "127.0.0.1", authorization: `Bearer ${exchanged.access_token}` },
        }),
      );
      const session = yield* auth.authenticateWebSocketUpgrade(upgrade, "rpc");
      expect(session.subject).toBe("desktop-bootstrap");
      expect(session.scopes).toEqual(AuthAdministrativeScopes);
      expect(session.desktopBootstrap).toBe(true);
    }).pipe(
      Effect.provide(
        layerEnvironmentAuth({
          desktopBootstrapToken: "desktop-bootstrap-token",
          desktopBootstrapSecret: "desktop-secret",
        }),
      ),
    ),
  );

  it.effect("refuses ordinary bearer or pairing issuance with the reserved desktop subject", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const input = {
        scopes: AuthAdministrativeScopes,
        subject: "desktop-bootstrap",
      };
      const issue = yield* auth.issueSession(input).pipe(Effect.flip);
      const pair = yield* auth.createPairingLink(input).pipe(Effect.flip);
      expect(issue).toMatchObject({
        cause: { cause: { _tag: "ReservedDesktopBootstrapSubjectError" } },
      });
      expect(pair).toMatchObject({ cause: { _tag: "ReservedDesktopBootstrapSubjectError" } });
      expect(yield* auth.listSessions()).toEqual([]);
      expect(yield* auth.listPairingLinks()).toEqual([]);
    }).pipe(Effect.provide(layerEnvironmentAuth())),
  );

  it.effect("drops owner authority after a restart until a new desktop exchange", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const exchange = (auth: EnvironmentAuth.EnvironmentAuth["Service"]) =>
        auth.exchangeBootstrapCredentialForAccessToken(
          "desktop-bootstrap-token",
          undefined,
          requestMetadata,
        );
      const bearer = yield* exchange(auth);
      const cookie = yield* auth.createBrowserSession("desktop-bootstrap-token", requestMetadata);
      const cookieRequest = makeCookieRequest(sessions.cookieName, cookie.sessionToken);
      const before = yield* auth.authenticateHttpRequest(cookieRequest);
      expect(before.desktopBootstrap).toBe(true);
      // A new auth instance has an empty process-local allow-list and sees the same
      // durable session records and signing key.
      const restarted = yield* EnvironmentAuth.make;
      const request = makeBearerRequest(bearer.access_token);
      const legacy = yield* restarted.authenticateHttpRequest(request);
      expect(legacy.subject).toBe("desktop-bootstrap");
      expect(
        yield* OwnerSession.current.pipe(
          OwnerSession.withAuthenticatedSession(legacy, "plaintext"),
        ),
      ).toEqual(Option.none());
      expect(
        (yield* restarted.authenticateHttpRequest(cookieRequest)).desktopBootstrap,
      ).toBeUndefined();
      const { ticket } = yield* restarted.issueWebSocketTicket(legacy, { use: "rpc" });
      const socket = yield* restarted.authenticateWebSocketUpgrade(
        HttpServerRequest.fromWeb(new Request(`http://127.0.0.1/ws?wsTicket=${ticket}`)),
        "rpc",
      );
      expect(socket.desktopBootstrap).toBeUndefined();
      const fresh = yield* exchange(restarted);
      expect(
        (yield* restarted.authenticateHttpRequest(makeBearerRequest(fresh.access_token)))
          .desktopBootstrap,
      ).toBe(true);
    }).pipe(
      Effect.provide(layerEnvironmentAuth({ desktopBootstrapToken: "desktop-bootstrap-token" })),
    ),
  );

  it.effect.each([
    ["browser", "one-time-token", "desktop-bootstrap"],
    ["access-token", "one-time-token", "desktop-bootstrap"],
    ["browser", "desktop-bootstrap", "legacy-pairing"],
    ["access-token", "desktop-bootstrap", "legacy-pairing"],
  ] as const)(
    "rejects a %s exchange for a persisted %s grant with subject %s",
    ([exchange, method, subject]) =>
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const links = yield* AuthPairingLinks.AuthPairingLinkRepository;
        const now = yield* DateTime.now;
        const credential = "ABCDEFGH";
        yield* links.create({
          id: "legacy-pairing-id",
          credential,
          method,
          subject,
          scopes: AuthAdministrativeScopes,
          label: null,
          proofKeyThumbprint: null,
          createdAt: now,
          expiresAt: DateTime.add(now, { minutes: 1 }),
        });
        const error =
          exchange === "browser"
            ? yield* auth.createBrowserSession(credential, requestMetadata).pipe(Effect.flip)
            : yield* auth
                .exchangeBootstrapCredentialForAccessToken(credential, undefined, requestMetadata)
                .pipe(Effect.flip);
        expect(error._tag).toBe("ServerAuthInvalidCredentialError");
        expect(yield* auth.listSessions()).toEqual([]);
      }).pipe(Effect.provide(layerEnvironmentAuth())),
  );

  it.effect.each(["e2e", "channel"] as const)(
    "strips owner authority in a %s context",
    (transport) =>
      Effect.gen(function* () {
        const desktop = { desktopBootstrap: true } as const;
        const result = yield* OwnerSession.current.pipe(
          OwnerSession.withAuthenticatedSession(desktop, transport),
          OwnerSession.withAuthenticatedSession(desktop, "plaintext"),
        );
        expect(result).toEqual(Option.none());
      }),
  );

  it.effect("uses the reusable dev cookie without overriding a normal scoped cookie", () =>
    Effect.gen(function* () {
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const token = "reusable-dev-auth-token-that-is-long-enough";
      const devExchange = yield* serverAuth.createBrowserSession(token, requestMetadata);
      const pairing = yield* serverAuth.issuePairingCredential({ scopes: ["orchestration:read"] });
      const scopedExchange = yield* serverAuth.createBrowserSession(
        pairing.credential,
        requestMetadata,
      );
      const request = {
        cookies: {
          [sessions.cookieName]: scopedExchange.sessionToken,
          [devExchange.cookieName ?? "missing"]: devExchange.sessionToken,
        },
        headers: {},
      } as unknown as Parameters<
        EnvironmentAuth.EnvironmentAuth["Service"]["authenticateHttpRequest"]
      >[0];

      const authenticated = yield* serverAuth.authenticateHttpRequest(request);
      expect(devExchange.cookieName).toMatch(/^t3_dev_session_/);
      expect(devExchange.expireNormalCookie).toBe(true);
      expect(devExchange.response).toMatchObject(authScopeResponse(AuthAdministrativeScopes));
      expect(authenticated.scopes).toEqual(["orchestration:read"]);
    }).pipe(
      Effect.provide(
        layerEnvironmentAuth({
          mode: "web",
          devUrl: new URL("http://127.0.0.1:5173"),
          devAuthToken: Redacted.make("reusable-dev-auth-token-that-is-long-enough"),
        }),
      ),
    ),
  );

  it.effect("does not fall back to the dev cookie after a normal cookie is rejected", () =>
    Effect.gen(function* () {
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const token = "reusable-dev-auth-token-that-is-long-enough";
      const devExchange = yield* serverAuth.createBrowserSession(token, requestMetadata);
      const pairing = yield* serverAuth.issuePairingCredential({ scopes: ["orchestration:read"] });
      const scopedExchange = yield* serverAuth.createBrowserSession(
        pairing.credential,
        requestMetadata,
      );
      const scoped = yield* sessions.verify(scopedExchange.sessionToken);
      yield* sessions.revoke(scoped.sessionId);
      const request = {
        cookies: {
          [sessions.cookieName]: scopedExchange.sessionToken,
          [devExchange.cookieName ?? "missing"]: devExchange.sessionToken,
        },
        headers: {},
      } as unknown as Parameters<
        EnvironmentAuth.EnvironmentAuth["Service"]["authenticateHttpRequest"]
      >[0];

      const error = yield* Effect.flip(serverAuth.authenticateHttpRequest(request));
      expect(error._tag).toBe("ServerAuthInvalidCredentialError");
    }).pipe(
      Effect.provide(
        layerEnvironmentAuth({
          mode: "web",
          devUrl: new URL("http://127.0.0.1:5173"),
          devAuthToken: Redacted.make("reusable-dev-auth-token-that-is-long-enough"),
        }),
      ),
    ),
  );

  it.effect("does not use the dev cookie when Authorization is invalid or empty", () =>
    Effect.gen(function* () {
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const token = "reusable-dev-auth-token-that-is-long-enough";
      const devExchange = yield* serverAuth.createBrowserSession(token, requestMetadata);
      for (const authorization of ["Bearer invalid", ""] as const) {
        const request = {
          cookies: { [devExchange.cookieName ?? "missing"]: devExchange.sessionToken },
          headers: { authorization },
        } as unknown as Parameters<
          EnvironmentAuth.EnvironmentAuth["Service"]["authenticateHttpRequest"]
        >[0];
        const error = yield* Effect.flip(serverAuth.authenticateHttpRequest(request));
        expect(EnvironmentAuth.isServerAuthCredentialError(error)).toBe(true);
      }
    }).pipe(
      Effect.provide(
        layerEnvironmentAuth({
          mode: "web",
          devUrl: new URL("http://127.0.0.1:5173"),
          devAuthToken: Redacted.make("reusable-dev-auth-token-that-is-long-enough"),
        }),
      ),
    ),
  );

  it.effect("exchanges the reusable dev token for a local scoped OAuth session", () =>
    Effect.gen(function* () {
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const token = "reusable-dev-auth-token-that-is-long-enough";
      const exchanged = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
        token,
        ["orchestration:read"],
        requestMetadata,
      );

      expect(exchanged.access_token).not.toBe(token);
      expect(exchanged.scope).toBe("orchestration:read");
      const dpop = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
        token,
        ["orchestration:read"],
        requestMetadata,
        { proofKeyThumbprint: "test-proof-key" },
      );
      expect(dpop.access_token).not.toBe(token);
      expect(dpop.access_token).not.toBe(exchanged.access_token);
      expect(dpop.token_type).toBe("DPoP");
      expect(dpop.scope).toBe("orchestration:read");

      const secondBearer = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
        token,
        ["orchestration:read"],
        requestMetadata,
      );
      const firstSession = yield* serverAuth.authenticateHttpRequest(
        makeBearerRequest(exchanged.access_token),
      );
      const secondSession = yield* serverAuth.authenticateHttpRequest(
        makeBearerRequest(secondBearer.access_token),
      );
      expect(firstSession.subject).toBe("reusable-dev-token-child");
      expect(secondSession.subject).toBe("reusable-dev-token-child");
      expect((yield* sessions.verify(token)).subject).toBe("reusable-dev-token");
      const before = yield* serverAuth.listClientSessions(firstSession.sessionId);
      const denied = yield* serverAuth
        .exchangeBootstrapCredentialForAccessToken(token, ["review:write"], requestMetadata)
        .pipe(Effect.flip);
      expect(denied._tag).toBe("ServerAuthScopeNotGrantedError");
      const empty = yield* serverAuth
        .exchangeBootstrapCredentialForAccessToken(token, [], requestMetadata)
        .pipe(Effect.flip);
      expect(empty._tag).toBe("ServerAuthScopeNotGrantedError");
      expect(yield* serverAuth.listClientSessions(firstSession.sessionId)).toEqual(before);
    }).pipe(
      Effect.provide(
        layerEnvironmentAuth({
          mode: "web",
          devUrl: new URL("http://127.0.0.1:5173"),
          devAuthToken: Redacted.make("reusable-dev-auth-token-that-is-long-enough"),
        }),
      ),
    ),
  );

  it.effect("uses a one-time startup credential after local dev token revocation", () =>
    Effect.gen(function* () {
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const token = "reusable-dev-auth-token-that-is-long-enough";
      const initial = yield* serverAuth.issueStartupPairingCredential();
      const seeded = yield* sessions.verify(token);

      yield* sessions.revoke(seeded.sessionId);
      const recovery = yield* serverAuth.issueStartupPairingCredential();

      expect(initial.credential).toBe(token);
      expect(recovery.credential).not.toBe(token);
      expect((yield* Effect.flip(sessions.verify(token)))._tag).toBe("SessionTokenRevokedError");
      expect(
        (yield* serverAuth.createBrowserSession(recovery.credential, requestMetadata)).response,
      ).toMatchObject({ authenticated: true, ...authScopeResponse(AuthAdministrativeScopes) });
    }).pipe(
      Effect.provide(
        layerEnvironmentAuth({
          mode: "web",
          devUrl: new URL("http://127.0.0.1:5173"),
          devAuthToken: Redacted.make("reusable-dev-auth-token-that-is-long-enough"),
        }),
      ),
    ),
  );

  it.effect("keeps the pairing issue error as the immediate recovery failure", () =>
    Effect.gen(function* () {
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const sql = yield* SqlClient.SqlClient;
      const token = "reusable-dev-auth-token-that-is-long-enough";
      const seeded = yield* sessions.verify(token);

      yield* sessions.revoke(seeded.sessionId);
      yield* sql`
        CREATE TRIGGER reject_startup_pairing_link
        BEFORE INSERT ON auth_pairing_links
        BEGIN
          SELECT RAISE(ABORT, 'startup pairing insert rejected');
        END
      `;

      const error = yield* Effect.flip(serverAuth.issueStartupPairingCredential());

      expect(error._tag).toBe("ServerAuthPairingLinkCreationError");
      expect(isPairingCredentialIssueError(error.cause)).toBe(true);
      if (isPairingCredentialIssueError(error.cause)) {
        expect(isPersistenceSqlError(error.cause.cause)).toBe(true);
      }
    }).pipe(
      Effect.provide(
        layerEnvironmentAuth({
          mode: "web",
          devUrl: new URL("http://127.0.0.1:5173"),
          devAuthToken: Redacted.make("reusable-dev-auth-token-that-is-long-enough"),
        }),
      ),
    ),
  );

  it.effect("classifies invalid bootstrap credential failures for the HTTP boundary", () =>
    Effect.sync(() => {
      const error = EnvironmentAuth.toBootstrapExchangeError(
        new PairingGrantStore.UnknownBootstrapCredentialError({}),
      );

      expect(error._tag).toBe("ServerAuthInvalidCredentialError");
    }),
  );

  it.effect("maps unexpected bootstrap failures to 500", () =>
    Effect.sync(() => {
      const cause = new PairingGrantStore.BootstrapCredentialConsumeError({
        cause: new Error("sqlite is unavailable"),
      });
      const error = EnvironmentAuth.toBootstrapExchangeError(cause);

      expect(error._tag).toBe("ServerAuthBootstrapCredentialValidationError");
      expect(error.message).toBe("Failed to validate bootstrap credential.");
      if (error._tag === "ServerAuthBootstrapCredentialValidationError") {
        expect(error.cause).toBe(cause);
      }
    }),
  );

  it.effect("issues standard pairing credentials by default", () =>
    Effect.gen(function* () {
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;

      const pairingCredential = yield* serverAuth.issuePairingCredential();
      const exchanged = yield* serverAuth.createBrowserSession(
        pairingCredential.credential,
        requestMetadata,
      );
      const verified = yield* serverAuth.authenticateHttpRequest(
        makeCookieRequest(sessions.cookieName, exchanged.sessionToken),
      );

      expect(verified.sessionId.length).toBeGreaterThan(0);
      expect(verified.scopes).toEqual(AuthStandardClientScopes);
      expect(verified.subject).toBe("one-time-token");
    }).pipe(Effect.provide(layerEnvironmentAuth())),
  );

  it.effect("prefers a bearer token over a stale legacy cookie", () =>
    Effect.gen(function* () {
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const bearer = yield* serverAuth.issueSession();
      const verified = yield* serverAuth.authenticateHttpRequest({
        cookies: { [sessions.legacyCookieName ?? "t3_session"]: "stale" },
        headers: { authorization: `Bearer ${bearer.token}` },
      } as never);

      expect(verified.sessionId).toBe(bearer.sessionId);
    }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web", host: "192.168.1.50" }))),
  );

  it.effect("preserves pairing grants after rejecting scopes they do not grant", () =>
    Effect.gen(function* () {
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const pairingCredential = yield* serverAuth.issuePairingCredential();

      const error = yield* serverAuth
        .exchangeBootstrapCredentialForAccessToken(
          pairingCredential.credential,
          ["access:write"],
          requestMetadata,
        )
        .pipe(Effect.flip);

      expect(error._tag).toBe("ServerAuthScopeNotGrantedError");
      expect((yield* serverAuth.listPairingLinks()).map((link) => link.id)).toContain(
        pairingCredential.id,
      );
      expect(yield* serverAuth.listSessions()).toEqual([]);

      const token = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
        pairingCredential.credential,
        ["orchestration:read"],
        requestMetadata,
      );
      const session = yield* serverAuth.authenticateHttpRequest(
        makeBearerRequest(token.access_token),
      );

      expect(token.scope).toBe("orchestration:read");
      expect(session.scopes).toEqual(["orchestration:read"]);
      expect((yield* serverAuth.listPairingLinks()).map((link) => link.id)).not.toContain(
        pairingCredential.id,
      );
      const reused = yield* serverAuth
        .exchangeBootstrapCredentialForAccessToken(
          pairingCredential.credential,
          ["orchestration:read"],
          requestMetadata,
        )
        .pipe(Effect.flip);
      expect(reused._tag).toBe("ServerAuthInvalidCredentialError");
    }).pipe(Effect.provide(layerEnvironmentAuth())),
  );

  it.effect.each([
    { label: "omits scope", requestedScopes: undefined },
    {
      label: "requests unsupported permissions alongside a granted one",
      requestedScopes: ["orchestration:read", "access:write"] as const,
    },
  ])("inherits a constrained pairing grant when token exchange $label", ({ requestedScopes }) =>
    Effect.gen(function* () {
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const pairingCredential = yield* serverAuth.issuePairingCredential({
        scopes: ["orchestration:read"],
      });

      const token = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
        pairingCredential.credential,
        requestedScopes,
        requestMetadata,
      );

      expect(token.scope).toBe("orchestration:read");
    }).pipe(Effect.provide(layerEnvironmentAuth())),
  );

  it.effect("narrows seeded desktop grants to the requested scopes", () =>
    Effect.gen(function* () {
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const token = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
        "desktop-bootstrap-token",
        ["orchestration:read"],
        requestMetadata,
      );
      const session = yield* serverAuth.authenticateHttpRequest(
        makeBearerRequest(token.access_token),
      );

      expect(token.scope).toBe("orchestration:read");
      expect(session.scopes).toEqual(["orchestration:read"]);
    }).pipe(
      Effect.provide(layerEnvironmentAuth({ desktopBootstrapToken: "desktop-bootstrap-token" })),
    ),
  );

  it.effect("rotates desktop bearer sessions without accumulating authorized clients", () =>
    Effect.gen(function* () {
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const browser = yield* serverAuth.createBrowserSession(
        "desktop-bootstrap-token",
        requestMetadata,
      );
      const browserSession = yield* serverAuth.authenticateHttpRequest(
        makeCookieRequest(sessions.cookieName, browser.sessionToken),
      );
      const staleSessions = yield* Effect.forEach([1, 2, 3], () =>
        Effect.gen(function* () {
          const grants = yield* PairingGrantStore.PairingGrantStore;
          const grant = yield* grants.consume("desktop-bootstrap-token");
          return yield* sessions.issue(
            { subject: grant.subject, method: "bearer-access-token" },
            grant,
          );
        }),
      );
      const pairing = yield* serverAuth.issuePairingCredential();
      const paired = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
        pairing.credential,
        undefined,
        { ...requestMetadata, label: "SSHCode Desktop" },
      );
      const first = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
        "desktop-bootstrap-token",
        undefined,
        requestMetadata,
      );
      const firstSession = yield* serverAuth.authenticateHttpRequest(
        makeBearerRequest(first.access_token),
      );
      const second = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
        "desktop-bootstrap-token",
        undefined,
        requestMetadata,
      );

      const active = yield* serverAuth.listSessions();
      const firstError = yield* serverAuth
        .authenticateHttpRequest(makeBearerRequest(first.access_token))
        .pipe(Effect.flip);
      const secondSession = yield* serverAuth.authenticateHttpRequest(
        makeBearerRequest(second.access_token),
      );

      expect(active).toHaveLength(3);
      expect(active.map((entry) => entry.sessionId)).toContain(browserSession.sessionId);
      expect(active.map((entry) => entry.sessionId)).toContain(secondSession.sessionId);
      expect(active.map((entry) => entry.sessionId)).not.toContain(firstSession.sessionId);
      expect(firstError._tag).toBe("ServerAuthInvalidCredentialError");
      for (const stale of staleSessions) {
        const error = yield* sessions.verify(stale.token).pipe(Effect.flip);
        expect(error._tag).toBe("SessionTokenRevokedError");
      }
      const pairedSession = yield* serverAuth.authenticateHttpRequest(
        makeBearerRequest(paired.access_token),
      );
      expect(pairedSession.subject).toBe("one-time-token");
      expect(active.map((entry) => entry.sessionId)).toContain(pairedSession.sessionId);
    }).pipe(
      Effect.provide(
        layerEnvironmentAuth({
          desktopBootstrapToken: "desktop-bootstrap-token",
        }),
      ),
    ),
  );

  it.effect("keeps user-issued administrative pairing links manageable", () =>
    Effect.gen(function* () {
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const pairingCredential = yield* serverAuth.issuePairingCredential({
        scopes: AuthAdministrativeScopes,
      });
      const listedPairingLinks = yield* serverAuth.listPairingLinks();

      expect(
        listedPairingLinks.find((pairingLink) => pairingLink.id === pairingCredential.id)?.subject,
      ).toBe("one-time-token");
    }).pipe(Effect.provide(layerEnvironmentAuth())),
  );

  it.effect("issues startup pairing URLs that bootstrap administrative sessions", () =>
    Effect.gen(function* () {
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;

      const pairingUrl = yield* serverAuth.issueStartupPairingUrl("http://127.0.0.1:3773");
      const token = new URLSearchParams(new URL(pairingUrl).hash.slice(1)).get("token");
      const listedPairingLinks = yield* serverAuth.listPairingLinks();
      expect(token).toBeTruthy();
      expect(
        listedPairingLinks.some(
          (pairingLink) => pairingLink.subject === "administrative-bootstrap",
        ),
      ).toBe(false);

      const exchanged = yield* serverAuth.createBrowserSession(token ?? "", requestMetadata);
      const verified = yield* serverAuth.authenticateHttpRequest(
        makeCookieRequest(sessions.cookieName, exchanged.sessionToken),
      );

      expect(verified.scopes).toEqual(AuthAdministrativeScopes);
      expect(verified.subject).toBe("administrative-bootstrap");
    }).pipe(Effect.provide(layerEnvironmentAuth())),
  );

  it.effect(
    "lists pairing links and revokes other sessions while keeping the administrative session",
    () =>
      Effect.gen(function* () {
        const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;

        const administrativeExchange = yield* serverAuth.createBrowserSession(
          "desktop-bootstrap-token",
          requestMetadata,
        );
        const administrativeSession = yield* serverAuth.authenticateHttpRequest(
          makeCookieRequest(sessions.cookieName, administrativeExchange.sessionToken),
        );
        const pairingCredential = yield* serverAuth.issuePairingCredential({
          label: "Julius iPhone",
        });
        const listedPairingLinks = yield* serverAuth.listPairingLinks();
        const clientExchange = yield* serverAuth.createBrowserSession(
          pairingCredential.credential,
          {
            ...requestMetadata,
            deviceType: "mobile",
            os: "iOS",
            browser: "Safari",
            ipAddress: "192.168.1.88",
          },
        );
        const clientSession = yield* serverAuth.authenticateHttpRequest(
          makeCookieRequest(sessions.cookieName, clientExchange.sessionToken),
        );
        const clientsBeforeRevoke = yield* serverAuth.listClientSessions(
          administrativeSession.sessionId,
        );
        const revokedCount = yield* serverAuth.revokeOtherClientSessions(
          administrativeSession.sessionId,
        );
        const clientsAfterRevoke = yield* serverAuth.listClientSessions(
          administrativeSession.sessionId,
        );

        expect(listedPairingLinks.map((entry) => entry.id)).toContain(pairingCredential.id);
        expect(listedPairingLinks.find((entry) => entry.id === pairingCredential.id)?.label).toBe(
          "Julius iPhone",
        );
        expect(clientsBeforeRevoke).toHaveLength(2);
        expect(
          clientsBeforeRevoke.find((entry) => entry.sessionId === administrativeSession.sessionId)
            ?.current,
        ).toBe(true);
        expect(
          clientsBeforeRevoke.find((entry) => entry.sessionId === clientSession.sessionId)?.current,
        ).toBe(false);
        expect(
          clientsBeforeRevoke.find((entry) => entry.sessionId === clientSession.sessionId)?.client
            .label,
        ).toBe("Julius iPhone");
        expect(
          clientsBeforeRevoke.find((entry) => entry.sessionId === clientSession.sessionId)?.client
            .deviceType,
        ).toBe("mobile");
        expect(revokedCount).toBe(1);
        expect(clientsAfterRevoke).toHaveLength(1);
        expect(clientsAfterRevoke[0]?.sessionId).toBe(administrativeSession.sessionId);
      }).pipe(
        Effect.provide(
          layerEnvironmentAuth({
            desktopBootstrapToken: "desktop-bootstrap-token",
          }),
        ),
      ),
  );

  it.effect("accepts cookie sessions on socket upgrades only from the app's own origins", () =>
    Effect.gen(function* () {
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const pairing = yield* serverAuth.issuePairingCredential();
      const exchanged = yield* serverAuth.createBrowserSession(pairing.credential, requestMetadata);
      const upgrade = (headers: Record<string, string>) =>
        serverAuth.authenticateWebSocketUpgrade(
          {
            url: "/ws",
            cookies: { [sessions.cookieName]: exchanged.sessionToken },
            headers: { host: "192.168.1.50:3773", ...headers },
          } as never,
          "rpc",
        );

      // Same host, a proxy-reported host, a trusted app origin, or no browser at all.
      yield* upgrade({ origin: "http://192.168.1.50:3773" });
      yield* upgrade({
        origin: "https://box.tail1234.ts.net",
        "x-forwarded-host": "box.tail1234.ts.net",
      });
      yield* upgrade({ origin: "t3code://app" });
      yield* upgrade({ origin: "http://localhost:5733" });
      yield* upgrade({});

      // Another port on the same machine is the same site but not the app.
      const otherPort = yield* Effect.flip(upgrade({ origin: "http://192.168.1.50:8080" }));
      expect(otherPort._tag).toBe("ServerAuthInvalidCredentialError");
      const opaque = yield* Effect.flip(upgrade({ origin: "null" }));
      expect(opaque._tag).toBe("ServerAuthInvalidCredentialError");
    }).pipe(
      Effect.provide(
        layerEnvironmentAuth({
          mode: "web",
          host: "192.168.1.50",
          devUrl: new URL("http://localhost:5733"),
        }),
      ),
    ),
  );

  it.effect("accepts cookie sessions on HTTP requests only from the app's own origins", () =>
    Effect.gen(function* () {
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const pairing = yield* serverAuth.issuePairingCredential();
      const exchanged = yield* serverAuth.createBrowserSession(pairing.credential, requestMetadata);
      const post = (headers: Record<string, string>) =>
        serverAuth.authenticateHttpRequest({
          cookies: { [sessions.cookieName]: exchanged.sessionToken },
          headers: { host: "localhost:13773", ...headers },
        } as never);

      // The dev proxy rewrites Host, so a LAN page relies on the browser's own verdict.
      yield* post({ origin: "http://192.168.1.50:5733", "sec-fetch-site": "same-origin" });
      yield* post({ origin: "http://localhost:13773" });

      const otherPort = yield* Effect.flip(
        post({ origin: "http://localhost:3000", "sec-fetch-site": "same-site" }),
      );
      expect(otherPort._tag).toBe("ServerAuthInvalidCredentialError");
      const state = yield* serverAuth.getSessionState({
        cookies: { [sessions.cookieName]: exchanged.sessionToken },
        headers: { host: "localhost:13773", origin: "http://localhost:3000" },
      } as never);
      expect(state.authenticated).toBe(false);
    }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web" }))),
  );

  it.effect("keeps bearer socket upgrades independent of the page origin", () =>
    Effect.gen(function* () {
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const bearer = yield* serverAuth.issueSession();
      const verified = yield* serverAuth.authenticateWebSocketUpgrade(
        {
          url: "/ws",
          cookies: {},
          headers: {
            host: "192.168.1.50:3773",
            origin: "http://192.168.1.50:8080",
            authorization: `Bearer ${bearer.token}`,
          },
        } as never,
        "rpc",
      );
      expect(verified.sessionId).toBe(bearer.sessionId);
    }).pipe(Effect.provide(layerEnvironmentAuth({ mode: "web", host: "192.168.1.50" }))),
  );

  it.effect("binds a DPoP session's RPC socket ticket to its proof key", () =>
    Effect.gen(function* () {
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const key = makeDpopKey();
      const other = makeDpopKey();
      const exchanged = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
        "desktop-bootstrap-token",
        ["orchestration:read"],
        requestMetadata,
        { proofKeyThumbprint: key.thumbprint },
      );
      const session = yield* sessions.verify(exchanged.access_token);
      const host = "192.168.1.50:3773";
      const socketUrl = `http://${host}/ws`;
      const iat = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
      const upgrade = (ticket: string, use: "rpc" | "media", proof?: string) =>
        serverAuth.authenticateWebSocketUpgrade(
          {
            method: "GET",
            url: `/ws?orchestrationProtocol=2&wsTicket=${ticket}${proof ? `&dpop=${proof}` : ""}`,
            cookies: {},
            headers: { host },
          } as never,
          use,
        );

      const rpc = yield* serverAuth.issueWebSocketTicket(session, { use: "rpc" });
      const bare = yield* Effect.flip(upgrade(rpc.ticket, "rpc"));
      expect(bare._tag).toBe("ServerAuthInvalidCredentialError");
      const signed = yield* upgrade(
        rpc.ticket,
        "rpc",
        key.sign({ method: "GET", url: socketUrl, token: rpc.ticket, iat }),
      );
      expect(signed.sessionId).toBe(session.sessionId);

      const wrongKey = yield* Effect.flip(
        upgrade(
          rpc.ticket,
          "rpc",
          other.sign({ method: "GET", url: socketUrl, token: rpc.ticket, iat }),
        ),
      );
      expect(wrongKey._tag).toBe("ServerAuthInvalidCredentialError");
      const onMedia = yield* Effect.flip(
        upgrade(
          rpc.ticket,
          "media",
          key.sign({ method: "GET", url: socketUrl, token: rpc.ticket, iat }),
        ),
      );
      expect(onMedia._tag).toBe("ServerAuthInvalidCredentialError");

      const media = yield* serverAuth.issueWebSocketTicket(session, { use: "media" });
      expect((yield* upgrade(media.ticket, "media")).sessionId).toBe(session.sessionId);
      const mediaOnRpc = yield* Effect.flip(upgrade(media.ticket, "rpc"));
      expect(mediaOnRpc._tag).toBe("ServerAuthInvalidCredentialError");

      // The legacy ticket that names no route is bound too: no proof, no socket.
      const legacy = yield* serverAuth.issueWebSocketTicket(session);
      const legacyBare = yield* Effect.flip(upgrade(legacy.ticket, "rpc"));
      expect(legacyBare._tag).toBe("ServerAuthInvalidCredentialError");
      const legacySigned = yield* upgrade(
        legacy.ticket,
        "rpc",
        key.sign({ method: "GET", url: socketUrl, token: legacy.ticket, iat }),
      );
      expect(legacySigned.sessionId).toBe(session.sessionId);
    }).pipe(
      Effect.provide(layerEnvironmentAuth({ desktopBootstrapToken: "desktop-bootstrap-token" })),
    ),
  );

  it.effect("a T3 Connect phone gets no owner media ticket from a direct route alone", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const key = makeDpopKey();
      const link = yield* auth.createPairingLink({
        subject: "cloud-connect",
        scopes: AuthOwnerConnectScopes,
        proofKeyThumbprint: key.thumbprint,
      });
      const issued = yield* auth.exchangeBootstrapCredentialForAccessToken(
        link.credential,
        undefined,
        requestMetadata,
        { proofKeyThumbprint: key.thumbprint },
      );
      const host = "100.64.0.2:3774";
      const address = "100.64.0.3";
      const post = "http://" + host + "/api/auth/websocket-ticket/media";
      const mint = HttpServerRequest.fromWeb(
        new Request(post, {
          method: "POST",
          headers: {
            host,
            authorization: "DPoP " + issued.access_token,
            dpop: key.sign({
              method: "POST",
              url: post,
              token: issued.access_token,
              iat: Math.floor((yield* DateTime.now).epochMilliseconds / 1000),
            }),
          },
        }),
      ).modify({ remoteAddress: Option.some(address) });
      const session = yield* auth.authenticateHttpRequest(mint);
      const binding = ownerMediaRoute(session, mint);
      // The relay mints phone sessions and can reach this server from another of the
      // owner's machines, so the route proves nothing; owner media needs the owner's
      // added phone key inside the encrypted socket.
      expect(binding).toBeUndefined();
      expect(canUseOwnerBrowser(session, mint)).toBe(false);
    }).pipe(Effect.provide(layerEnvironmentAuth())),
  );

  it.effect("rejects a replayed proof on a bound RPC socket ticket", () =>
    Effect.gen(function* () {
      const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const key = makeDpopKey();
      const exchanged = yield* serverAuth.exchangeBootstrapCredentialForAccessToken(
        "desktop-bootstrap-token",
        ["orchestration:read"],
        requestMetadata,
        { proofKeyThumbprint: key.thumbprint },
      );
      const session = yield* sessions.verify(exchanged.access_token);
      const rpc = yield* serverAuth.issueWebSocketTicket(session, { use: "rpc" });
      const request = {
        method: "GET",
        url: `/ws?wsTicket=${rpc.ticket}&dpop=${key.sign({
          method: "GET",
          url: "http://192.168.1.50:3773/ws",
          token: rpc.ticket,
          iat: Math.floor((yield* DateTime.now).epochMilliseconds / 1_000),
        })}`,
        cookies: {},
        headers: { host: "192.168.1.50:3773" },
      } as never;

      yield* serverAuth.authenticateWebSocketUpgrade(request, "rpc");
      const replayed = yield* Effect.flip(serverAuth.authenticateWebSocketUpgrade(request, "rpc"));
      expect(replayed._tag).toBe("ServerAuthInvalidCredentialError");
      if (replayed._tag === "ServerAuthInvalidCredentialError") {
        expect(replayed.dpopFailureReason).toBe("replay");
      }
    }).pipe(
      Effect.provide(layerEnvironmentAuth({ desktopBootstrapToken: "desktop-bootstrap-token" })),
    ),
  );

  it.effect(
    "refuses cloud-connect codes over browser-session or without a matching DPoP proof key",
    () =>
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const key = makeDpopKey();
        const other = makeDpopKey();

        const link = yield* auth.createPairingLink({
          subject: "cloud-connect",
          scopes: ["orchestration:read", "settings:write", "sharing:write"],
          proofKeyThumbprint: key.thumbprint,
        });

        // Browser cookie exchange and bare bearer exchange must fail without consuming the link.
        const browserError = yield* Effect.flip(
          auth.createBrowserSession(link.credential, requestMetadata),
        );
        expect(browserError._tag).toBe("ServerAuthInvalidCredentialError");
        const bareTokenError = yield* Effect.flip(
          auth.exchangeBootstrapCredentialForAccessToken(
            link.credential,
            undefined,
            requestMetadata,
          ),
        );
        expect(bareTokenError._tag).toBe("ServerAuthInvalidCredentialError");
        const wrongKeyError = yield* Effect.flip(
          auth.exchangeBootstrapCredentialForAccessToken(
            link.credential,
            undefined,
            requestMetadata,
            { proofKeyThumbprint: other.thumbprint },
          ),
        );
        expect(wrongKeyError._tag).toBe("ServerAuthInvalidCredentialError");

        // Matching proof key succeeds once and issues a DPoP-bound session.
        const exchanged = yield* auth.exchangeBootstrapCredentialForAccessToken(
          link.credential,
          undefined,
          requestMetadata,
          { proofKeyThumbprint: key.thumbprint },
        );
        expect(exchanged.token_type).toBe("DPoP");

        // Second exchange of the same one-time code fails.
        const replayError = yield* Effect.flip(
          auth.exchangeBootstrapCredentialForAccessToken(
            link.credential,
            undefined,
            requestMetadata,
            { proofKeyThumbprint: key.thumbprint },
          ),
        );
        expect(replayError._tag).toBe("ServerAuthInvalidCredentialError");
      }).pipe(Effect.provide(layerEnvironmentAuth())),
  );

  it.effect("refuses an unbound RPC WebSocket ticket for a DPoP-bound session", () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const key = makeDpopKey();
      const exchanged = yield* auth.exchangeBootstrapCredentialForAccessToken(
        "desktop-bootstrap-token",
        ["orchestration:read"],
        requestMetadata,
        { proofKeyThumbprint: key.thumbprint },
      );
      const verified = yield* sessions.verify(exchanged.access_token);
      // Issue a ticket directly through SessionStore omitting proofKeyThumbprint.
      const unboundTicket = yield* sessions.issueWebSocketToken(verified.sessionId, {
        audience: "rpc",
      });
      const upgradeError = yield* Effect.flip(
        auth.authenticateWebSocketUpgrade(
          {
            method: "GET",
            url: `/ws?wsTicket=${unboundTicket.token}`,
            cookies: {},
            headers: { host: "127.0.0.1:3773" },
          } as never,
          "rpc",
        ),
      );
      expect(upgradeError._tag).toBe("ServerAuthInvalidCredentialError");
    }).pipe(
      Effect.provide(layerEnvironmentAuth({ desktopBootstrapToken: "desktop-bootstrap-token" })),
    ),
  );

  it.effect(
    "clears desktop owner authority when a desktop session is revoked or swept by revokeOtherSessionsExcept",
    () =>
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;

        const firstBrowser = yield* auth.createBrowserSession(
          "desktop-bootstrap-token",
          requestMetadata,
        );
        const firstVerified = yield* auth.authenticateHttpRequest(
          makeCookieRequest(sessions.cookieName, firstBrowser.sessionToken),
        );
        expect(firstVerified.desktopBootstrap).toBe(true);

        expect(yield* auth.revokeSession(firstVerified.sessionId)).toBe(true);
        const revokedError = yield* Effect.flip(
          auth.authenticateHttpRequest(
            makeCookieRequest(sessions.cookieName, firstBrowser.sessionToken),
          ),
        );
        expect(revokedError._tag).toBe("ServerAuthInvalidCredentialError");

        // Second desktop browser session + desktop bearer session: sweeping others drops the other desktop session.
        const secondBrowser = yield* auth.createBrowserSession(
          "desktop-bootstrap-token",
          requestMetadata,
        );
        const bearer = yield* auth.exchangeBootstrapCredentialForAccessToken(
          "desktop-bootstrap-token",
          undefined,
          requestMetadata,
        );
        const browserSession = yield* auth.authenticateHttpRequest(
          makeCookieRequest(sessions.cookieName, secondBrowser.sessionToken),
        );
        const bearerSession = yield* auth.authenticateHttpRequest(
          makeBearerRequest(bearer.access_token),
        );
        expect(browserSession.desktopBootstrap).toBe(true);
        expect(bearerSession.desktopBootstrap).toBe(true);

        expect(yield* auth.revokeOtherSessionsExcept(bearerSession.sessionId)).toBe(1);
        const kept = yield* auth.authenticateHttpRequest(makeBearerRequest(bearer.access_token));
        expect(kept.desktopBootstrap).toBe(true);
        const sweptError = yield* Effect.flip(
          auth.authenticateHttpRequest(
            makeCookieRequest(sessions.cookieName, secondBrowser.sessionToken),
          ),
        );
        expect(sweptError._tag).toBe("ServerAuthInvalidCredentialError");
      }).pipe(
        Effect.provide(layerEnvironmentAuth({ desktopBootstrapToken: "desktop-bootstrap-token" })),
      ),
  );
});
