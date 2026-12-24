// @effect-diagnostics-next-line nodeBuiltinImport:off -- Signs a real DPoP proof for the HTTP regression.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- a temporary trust file for the phone test.
import * as NodeFS from "node:fs";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- a temporary trust file for the phone test.
import * as NodePath from "node:path";
import * as PlatformError from "effect/PlatformError";
import * as Duration from "effect/Duration";
import * as TestClock from "effect/testing/TestClock";
import * as DateTime from "effect/DateTime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthSessionId,
  AuthTokenExchangeGrantType,
  AuthEnvironmentBootstrapTokenType,
  AuthAccessTokenType,
  AuthAdministrativeScopes,
  AuthOwnerConnectScopes,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthInvalidError,
  EnvironmentHttpApi,
} from "@t3tools/contracts";
import {
  computeDpopAccessTokenHash,
  computeDpopJwkThumbprint,
  type DpopPublicJwk,
} from "@t3tools/shared/dpop";
import { canUseOwnerBrowser } from "../preview/OwnerMediaRoute.ts";
import {
  claimOwnerPhonePairing,
  isTrustedOwnerKey,
  loadTrustedOwnerKeys,
  noteOwnerPhoneSession,
  ownerPhonePairingProof,
  resetTrustedOwnerKeysForTest,
  startOwnerPhonePairing,
} from "./TrustedOwnerKeys.ts";
import { RelayClientTracer } from "@t3tools/shared/relayTracing";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import { HttpServerRequest } from "effect/http";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpRouter from "effect/http/HttpRouter";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AuthPairingLinks from "../persistence/AuthPairingLinks.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import { E2eRequestSession } from "./E2eRequestSession.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as AuthHttp from "./http.ts";
import { layerTransportSecurity } from "../httpSecurity.ts";

const DEV_TOKEN = "reusable-dev-auth-token-that-is-long-enough";
class AuthTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}

const layerConfig = Layer.effect(
  ServerConfig.ServerConfig,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return {
      ...config,
      mode: "web",
      devUrl: new URL("http://127.0.0.1:5173"),
      devAuthToken: Redacted.make(DEV_TOKEN),
    } satisfies ServerConfig.ServerConfig["Service"];
  }),
).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-auth-http-test-" })));

const layerEnvironmentAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerEnvironment.layerIdentity),
  Layer.provide(layerConfig),
);
const makeRoutes = (authLayer = layerEnvironmentAuth) =>
  HttpApiBuilder.layer(AuthTestApi).pipe(
    Layer.provide(AuthHttp.layer),
    Layer.provide(layerTransportSecurity),
    Layer.provide(AuthHttp.layerAuthenticatedAuth),
    Layer.provideMerge(authLayer),
    Layer.provide(layerConfig),
    Layer.provideMerge(
      HttpPlatform.layer.pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provideMerge(Etag.layerWeak),
      ),
    ),
    Layer.provide(NodeServices.layer),
  );
const layerRoutes = makeRoutes();

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const postJson = (path: string, body: unknown, headers?: Readonly<Record<string, string>>) =>
  new Request(`http://127.0.0.1${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", host: "127.0.0.1", ...headers },
    body: encodeJson(body),
  });

const authRequestContext = Effect.map(Crypto.Crypto, (crypto) =>
  Context.make(Crypto.Crypto, crypto).pipe(
    Context.add(ServerSecretStore.ServerSecretStore, {
      get: () => Effect.succeedNone,
      set: () => Effect.void,
      create: () => Effect.void,
      getOrCreateRandom: () => Effect.die("Not used by these routes."),
      remove: () => Effect.void,
    }),
  ),
);

it.effect("rejects persisted links using the desktop subject at both HTTP exchange routes", () =>
  Effect.gen(function* () {
    const requestContext = yield* authRequestContext;
    const authLayer = Layer.effectDiscard(
      Effect.gen(function* () {
        const links = yield* AuthPairingLinks.AuthPairingLinkRepository;
        const now = yield* DateTime.now;
        yield* Effect.forEach(
          ["ABCDEFGH", "BCDEFGHJ"],
          (credential) =>
            links.create({
              id: credential,
              credential,
              subject: "desktop-bootstrap",
              method: "one-time-token",
              scopes: AuthAdministrativeScopes,
              label: null,
              proofKeyThumbprint: null,
              createdAt: now,
              expiresAt: DateTime.add(now, { hours: 1 }),
            }),
          { discard: true },
        );
      }).pipe(Effect.orDie),
    ).pipe(Layer.provideMerge(layerEnvironmentAuth));
    yield* Effect.acquireUseRelease(
      Effect.sync(() => HttpRouter.toWebHandler(makeRoutes(authLayer), { disableLogger: true })),
      ({ handler }) =>
        Effect.promise(async () => {
          const cookie = await handler(
            postJson("/api/auth/browser-session", { credential: "ABCDEFGH" }),
            requestContext,
          );
          expect(cookie.status).toBe(401);
          expect(cookie.headers.has("set-cookie")).toBe(false);
          const bearer = await handler(
            new Request("http://127.0.0.1/oauth/token", {
              method: "POST",
              body: new URLSearchParams({
                grant_type: AuthTokenExchangeGrantType,
                subject_token: "BCDEFGHJ",
                subject_token_type: AuthEnvironmentBootstrapTokenType,
                requested_token_type: AuthAccessTokenType,
              }),
            }),
            requestContext,
          );
          expect(bearer.status).toBe(401);
          expect(await bearer.json()).toMatchObject({ code: "auth_invalid" });
        }),
      ({ dispose }) => Effect.promise(dispose),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  "keeps HTTP pairing issuance on the one-time subject even with a supplied desktop subject",
  () =>
    Effect.gen(function* () {
      const requestContext = yield* authRequestContext;
      yield* Effect.acquireUseRelease(
        Effect.sync(() => HttpRouter.toWebHandler(layerRoutes, { disableLogger: true })),
        ({ handler }) =>
          Effect.promise(async () => {
            const headers = { authorization: `Bearer ${DEV_TOKEN}` };
            const response = await handler(
              postJson("/api/auth/pairing-token", { subject: "desktop-bootstrap" }, headers),
              requestContext,
            );
            expect(response.status).toBe(200);
            const issued = (await response.json()) as { readonly id: string };
            const list = await handler(
              new Request("http://127.0.0.1/api/auth/pairing-links", { headers }),
              requestContext,
            );
            expect(list.status).toBe(200);
            const links = (await list.json()) as ReadonlyArray<{
              readonly id: string;
              readonly subject: string;
            }>;
            expect(links.find((link) => link.id === issued.id)?.subject).toBe("one-time-token");
          }),
        ({ dispose }) => Effect.promise(dispose),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("revoking an owner phone's client also removes it from Your phones", () =>
  Effect.gen(function* () {
    const requestContext = yield* authRequestContext;
    const directory = NodeFS.mkdtempSync(
      NodePath.join(NodeFS.realpathSync("/tmp"), "trusted-keys-"),
    );
    const key = "phone-key-thumbprint-2222222222222222222222";
    loadTrustedOwnerKeys(NodePath.join(directory, "trusted-owner-keys.json"));
    const { code } = startOwnerPhonePairing();
    expect(claimOwnerPhonePairing(key, ownerPhonePairingProof(code, key))).toBe("trusted");
    let phoneSessionId = "";
    const authLayer = Layer.effectDiscard(
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const issued = yield* auth.issueSession({
          subject: "cloud-connect",
          scopes: AuthOwnerConnectScopes,
        });
        phoneSessionId = issued.sessionId;
      }).pipe(Effect.orDie),
    ).pipe(Layer.provideMerge(layerEnvironmentAuth));
    yield* Effect.acquireUseRelease(
      Effect.sync(() => HttpRouter.toWebHandler(makeRoutes(authLayer), { disableLogger: true })),
      ({ handler }) =>
        Effect.promise(async () => {
          const admin = { authorization: `Bearer ${DEV_TOKEN}` };
          // Builds the routes, which issue the phone's session.
          await handler(
            new Request("http://127.0.0.1/api/auth/session", {
              headers: { host: "127.0.0.1", ...admin },
            }),
            requestContext,
          );
          expect(phoneSessionId).not.toBe("");
          // An hourly renewal is recorded when it is issued, before any socket opens.
          noteOwnerPhoneSession(key, phoneSessionId);
          const revoked = await handler(
            postJson("/api/auth/clients/revoke", { sessionId: phoneSessionId }, admin),
            requestContext,
          );
          expect(revoked.status).toBe(200);
          expect(isTrustedOwnerKey(key)).toBe(false);
        }),
      ({ dispose }) =>
        Effect.promise(dispose).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              resetTrustedOwnerKeysForTest();
              NodeFS.rmSync(directory, { recursive: true, force: true });
            }),
          ),
        ),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
it.effect("sets the selected browser session cookies through the HTTP route", () =>
  Effect.gen(function* () {
    const requestContext = yield* authRequestContext;
    return yield* Effect.acquireUseRelease(
      Effect.sync(
        () =>
          [
            HttpRouter.toWebHandler(layerRoutes, { disableLogger: true }),
            HttpRouter.toWebHandler(layerRoutes, { disableLogger: true }),
          ] as const,
      ),
      ([environmentA, environmentB]) =>
        Effect.tryPromise(async () => {
          const devResponse = await environmentA.handler(
            postJson("/api/auth/browser-session", { credential: DEV_TOKEN }),
            requestContext,
          );
          expect(devResponse.status).toBe(200);
          const retiredScopeResponse = await environmentA.handler(
            new Request("http://127.0.0.1/oauth/token", {
              method: "POST",
              body: new URLSearchParams({
                grant_type: AuthTokenExchangeGrantType,
                subject_token: DEV_TOKEN,
                subject_token_type: AuthEnvironmentBootstrapTokenType,
                requested_token_type: AuthAccessTokenType,
                scope: "review:write",
              }),
            }),
            requestContext,
          );
          expect(retiredScopeResponse.status).toBe(400);
          expect(await retiredScopeResponse.json()).toMatchObject({ reason: "invalid_scope" });

          const devCookies = devResponse.headers.getSetCookie();
          const devCookie = devCookies.find((cookie) => cookie.startsWith("t3_dev_session_"));
          expect(devCookie).toContain("HttpOnly");
          expect(devCookie).toContain(`=${DEV_TOKEN};`);
          expect(devCookies).toContainEqual(
            expect.stringMatching(/^t3_session_[^=]*=;.*Max-Age=0/),
          );
          const devCookieHeader = devCookie?.split(";", 1)[0] ?? "";
          const environmentBSession = await environmentB.handler(
            new Request("http://127.0.0.1/api/auth/session", {
              headers: { cookie: devCookieHeader },
            }),
            requestContext,
          );
          expect(environmentBSession.status).toBe(200);
          expect(await environmentBSession.json()).toMatchObject({ authenticated: true });

          const pairingResponse = await environmentA.handler(
            postJson(
              "/api/auth/pairing-token",
              { scopes: ["orchestration:read"] },
              { cookie: devCookieHeader },
            ),
            requestContext,
          );
          expect(pairingResponse.status).toBe(200);
          const pairing = (await pairingResponse.json()) as { credential: string };
          const restrictedResponse = await environmentA.handler(
            postJson("/api/auth/browser-session", { credential: pairing.credential }),
            requestContext,
          );
          expect(restrictedResponse.status).toBe(200);
          const restrictedCookies = restrictedResponse.headers.getSetCookie();
          expect(restrictedCookies).toHaveLength(1);
          expect(restrictedCookies[0]).toMatch(/^t3_session_/);
          expect(restrictedCookies[0]).not.toContain("t3_dev_session_");
          expect(devCookie).not.toMatch(/; Secure(?:;|$)/);
          expect(devResponse.headers.get("strict-transport-security")).toBeNull();

          // Exercise the real auth route and serializer behind a TLS-terminating
          // tunnel, including the expired normal cookie and a fresh normal session.
          const remoteOrigin = "https://remote.example";
          const remoteDev = await environmentA.handler(
            new Request(`${remoteOrigin}/api/auth/browser-session`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                host: "remote.example",
                "x-forwarded-proto": "https",
              },
              body: encodeJson({ credential: DEV_TOKEN }),
            }),
            requestContext,
          );
          expect(remoteDev.status).toBe(200);
          expect(remoteDev.headers.getSetCookie()).toHaveLength(2);
          for (const cookie of remoteDev.headers.getSetCookie()) {
            expect(cookie).toMatch(/; Secure(?:;|$)/);
            expect(cookie).toContain("HttpOnly");
          }
          expect(remoteDev.headers.get("strict-transport-security")).toBe("max-age=31536000");
          const remotePairing = await environmentA.handler(
            new Request(`${remoteOrigin}/api/auth/pairing-token`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                cookie: devCookieHeader,
                host: "remote.example",
                "x-forwarded-proto": "https",
              },
              body: encodeJson({ scopes: ["orchestration:read"] }),
            }),
            requestContext,
          );
          expect(remotePairing.status).toBe(200);
          const remoteCredential = (await remotePairing.json()) as { credential: string };
          const remoteSession = await environmentA.handler(
            new Request(`${remoteOrigin}/api/auth/browser-session`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                host: "remote.example",
                "x-forwarded-proto": "https",
              },
              body: encodeJson({ credential: remoteCredential.credential }),
            }),
            requestContext,
          );
          expect(remoteSession.status).toBe(200);
          expect(remoteSession.headers.getSetCookie()).toHaveLength(1);
          expect(remoteSession.headers.getSetCookie()[0]).toMatch(/; Secure(?:;|$)/);
          const refresh = await environmentA.handler(
            new Request(`${remoteOrigin}/api/auth/session`, {
              headers: {
                host: "remote.example",
                "x-forwarded-proto": "https",
                cookie: remoteSession.headers.getSetCookie()[0]!.split(";", 1)[0]!,
              },
            }),
            requestContext,
          );
          expect(refresh.status).toBe(200);
          expect(await refresh.json()).toMatchObject({ authenticated: true });
          expect(refresh.headers.getSetCookie()).toHaveLength(1);
          expect(refresh.headers.getSetCookie()[0]).toMatch(/; Secure(?:;|$)/);
          expect(refresh.headers.get("cache-control")).toBe("no-store");
        }),
      ([environmentA, environmentB]) =>
        Effect.promise(() => Promise.all([environmentA.dispose(), environmentB.dispose()])),
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("exports only verified T3 Connect requests", () =>
  Effect.gen(function* () {
    const productSpans: Array<string> = [];
    const localSpans: Array<string> = [];
    const collect = (into: Array<string>) =>
      Tracer.make({
        span: (options) => {
          into.push(options.name);
          return new Tracer.NativeSpan(options);
        },
      });
    // "DPoP connect" is a T3 Connect session; any other DPoP token is rejected.
    const environmentAuth = {
      authenticateHttpRequest: (request: HttpServerRequest.HttpServerRequest) =>
        (request.headers.authorization === "DPoP forged"
          ? Effect.fail(
              new EnvironmentAuth.ServerAuthInvalidCredentialError({ diagnostic: "forged" }),
            )
          : Effect.succeed({
              sessionId: AuthSessionId.make("session-1"),
              subject:
                request.headers.authorization === "DPoP connect"
                  ? "cloud-connect"
                  : "cli-issued-session",
              method: "bearer-access-token" as const,
              scopes: ["orchestration:read" as const],
            })
        ).pipe(Effect.withSpan("EnvironmentAuth.authenticateHttpRequest")),
    } as unknown as EnvironmentAuth.EnvironmentAuth["Service"];
    const middleware = yield* Layer.build(AuthHttp.layerAuthenticatedAuth).pipe(
      Effect.provideService(EnvironmentAuth.EnvironmentAuth, environmentAuth),
      Effect.map(Context.get(EnvironmentAuthenticatedAuth)),
    );
    const handle = (authorization: string) =>
      (
        middleware as unknown as (
          effect: Effect.Effect<void>,
        ) => Effect.Effect<void, Error, HttpServerRequest.HttpServerRequest>
      )(Effect.void.pipe(Effect.withSpan("environment.handler"))).pipe(
        Effect.ignore,
        Effect.provideService(
          HttpServerRequest.HttpServerRequest,
          HttpServerRequest.fromWeb(
            new Request("https://environment.example.test/api/orchestration/shell", {
              headers: {
                authorization,
                traceparent: "00-0123456789abcdef0123456789abcdef-0123456789abcdef-01",
              },
            }),
          ),
        ),
        Effect.provideService(RelayClientTracer, Option.some(collect(productSpans))),
        Effect.withTracer(collect(localSpans)),
      );

    yield* handle("DPoP connect");
    expect(productSpans).toEqual([
      "environment.relay.request",
      "EnvironmentAuth.authenticateHttpRequest",
      "environment.handler",
    ]);
    expect(localSpans).toEqual(["EnvironmentAuth.authenticateHttpRequest"]);

    productSpans.length = 0;
    localSpans.length = 0;
    yield* handle("DPoP forged");
    expect(productSpans).toEqual([]);
    expect(localSpans).toEqual(["EnvironmentAuth.authenticateHttpRequest"]);

    localSpans.length = 0;
    yield* handle("Bearer access-token");
    expect(productSpans).toEqual([]);
    expect(localSpans).toEqual(["EnvironmentAuth.authenticateHttpRequest", "environment.handler"]);
  }).pipe(Effect.scoped),
);

it.live("validates the bootstrap credential before persisting DPoP replay state", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const header = encode({
      typ: "dpop+jwt",
      alg: "ES256",
      jwk: publicKey.export({ format: "jwk" }),
    });
    const payload = encode({
      htm: "POST",
      htu: "http://127.0.0.1/oauth/token",
      jti: "credential-first",
      iat: Math.floor(now.epochMilliseconds / 1000),
    });
    const signature = NodeCrypto.sign("sha256", Buffer.from(`${header}.${payload}`), {
      key: privateKey,
      dsaEncoding: "ieee-p1363",
    }).toString("base64url");
    const dpop = `${header}.${payload}.${signature}`;
    const created: string[] = [];
    const markers = new Map<string, Uint8Array>();
    const context = Context.make(Crypto.Crypto, yield* Crypto.Crypto).pipe(
      Context.add(ServerSecretStore.ServerSecretStore, {
        get: (name) => Effect.succeed(Option.fromNullishOr(markers.get(name))),
        set: () => Effect.void,
        create: (name, value) =>
          Effect.suspend(() => {
            if (created.includes(name))
              return Effect.fail(
                new ServerSecretStore.SecretStorePersistError({
                  resource: name,
                  cause: PlatformError.systemError({
                    _tag: "AlreadyExists",
                    module: "FileSystem",
                    method: "open",
                  }),
                }),
              );
            created.push(name);
            markers.set(name, value);
            return Effect.void;
          }),
        getOrCreateRandom: () => Effect.die("unused"),
        remove: () => Effect.void,
      }),
    );
    const app = yield* Effect.acquireRelease(
      Effect.sync(() => HttpRouter.toWebHandler(layerRoutes, { disableLogger: true })),
      ({ dispose }) => Effect.promise(dispose),
    );
    const request = (credential: string) =>
      new Request("http://127.0.0.1/oauth/token", {
        method: "POST",
        headers: { dpop, host: "127.0.0.1" },
        body: new URLSearchParams({
          grant_type: AuthTokenExchangeGrantType,
          subject_token: credential,
          subject_token_type: AuthEnvironmentBootstrapTokenType,
          requested_token_type: AuthAccessTokenType,
        }),
      });
    const invalid = yield* Effect.promise(() => app.handler(request("invalid-bootstrap"), context));
    expect(invalid.status).toBe(401);
    expect(created).toEqual([]);
    const valid = yield* Effect.promise(() => app.handler(request(DEV_TOKEN), context));
    expect({ status: valid.status, body: yield* Effect.promise(() => valid.json()) }).toMatchObject(
      { status: 200 },
    );
    expect(created).toHaveLength(1);
    const replay = yield* Effect.promise(() => app.handler(request(DEV_TOKEN), context));
    expect(replay.status).toBe(401);
    expect(replay.headers.get("www-authenticate")).toContain("DPoP");
    expect(created).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "only reports renewable expiry for an unrevoked paired bearer on the ticket endpoint",
  () =>
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const issue = (subject: string) => auth.issueSession({ subject, ttl: Duration.seconds(1) });
      const paired = yield* issue("one-time-token");
      const revoked = yield* issue("one-time-token");
      const guest = yield* issue("guest:test");
      const relay = yield* issue("cloud-connect");
      yield* auth.revokeClientSession(paired.sessionId, revoked.sessionId);
      yield* TestClock.adjust("2 seconds");
      const middleware = yield* Layer.build(AuthHttp.layerAuthenticatedAuth).pipe(
        Effect.map(Context.get(EnvironmentAuthenticatedAuth)),
      );
      const rejected = (token: string) =>
        (
          middleware as unknown as (
            effect: Effect.Effect<void>,
          ) => Effect.Effect<void, EnvironmentAuthInvalidError, HttpServerRequest.HttpServerRequest>
        )(Effect.void).pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              postJson("/api/auth/websocket-ticket/rpc", {}, { authorization: `Bearer ${token}` }),
            ),
          ),
          Effect.flip,
        );
      expect((yield* rejected(paired.token)).pairingExpired).toBe(true);
      for (const token of [revoked.token, guest.token, relay.token, "malformed"]) {
        expect((yield* rejected(token)).pairingExpired).toBeUndefined();
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(layerEnvironmentAuth.pipe(Layer.provideMerge(NodeServices.layer))),
    ),
);

it.effect(
  "enforces direct-owner proofs and clear errors on access:write pairing links while preserving direct owner and startup sessions",
  () =>
    Effect.gen(function* () {
      const requestContext = yield* authRequestContext;
      const desktopConfig = Layer.effect(
        ServerConfig.ServerConfig,
        Effect.gen(function* () {
          const config = yield* ServerConfig.ServerConfig;
          return {
            ...config,
            mode: "web",
            devUrl: new URL("http://127.0.0.1:5173"),
            devAuthToken: Redacted.make(DEV_TOKEN),
            desktopBootstrapToken: "synthetic-desktop-bootstrap-token",
          } satisfies ServerConfig.ServerConfig["Service"];
        }),
      ).pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-auth-owner-http-" })),
      );
      const baseAuth = EnvironmentAuth.layer.pipe(
        Layer.provide(SqlitePersistence.layerMemory),
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(ServerEnvironment.layerIdentity),
        Layer.provide(desktopConfig),
      );
      let cliAdminToken = "";
      let controllerAdminToken = "";
      let linkPeerAdminToken = "";
      let guestToken = "";
      let mcpToken = "";
      let relayPhoneToken = "";
      let startupAdminToken = "";
      let desktopOwnerToken = "";
      let pairedOwnerToken = "";
      let desktopSession!: EnvironmentAuth.AuthenticatedSession;
      let pairedSession!: EnvironmentAuth.AuthenticatedSession;
      const seededAuth = Layer.effectDiscard(
        Effect.gen(function* () {
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          cliAdminToken = (yield* auth.issueSession({
            subject: "cli-issued-session",
            scopes: AuthAdministrativeScopes,
          })).token;
          controllerAdminToken = (yield* auth.issueSession({
            subject: "workstation-controller",
            scopes: AuthAdministrativeScopes,
          })).token;
          linkPeerAdminToken = (yield* auth.issueSession({
            subject: "link-peer",
            scopes: AuthAdministrativeScopes,
          })).token;
          guestToken = (yield* auth.issueSession({
            subject: "guest:synthetic",
            scopes: AuthAdministrativeScopes,
          })).token;
          mcpToken = (yield* auth.issueMcpClientSession({
            label: "Synthetic MCP",
            access: "full-access",
            client: { deviceType: "bot" },
          })).token;
          relayPhoneToken = (yield* auth.issueSession({
            subject: "cloud-connect",
            scopes: AuthOwnerConnectScopes,
          })).token;
          const startup = yield* auth.createPairingLink({
            subject: EnvironmentAuth.INTERNAL_ADMINISTRATIVE_BOOTSTRAP_SUBJECT,
            scopes: AuthAdministrativeScopes,
          });
          startupAdminToken = (yield* auth.exchangeBootstrapCredentialForAccessToken(
            startup.credential,
            undefined,
            { deviceType: "desktop" },
          )).access_token;
          desktopOwnerToken = (yield* auth.exchangeBootstrapCredentialForAccessToken(
            "synthetic-desktop-bootstrap-token",
            undefined,
            { deviceType: "desktop" },
          )).access_token;
          const ownerPair = yield* auth.createPairingLink({
            subject: "one-time-token",
            scopes: AuthAdministrativeScopes,
          });
          pairedOwnerToken = (yield* auth.exchangeBootstrapCredentialForAccessToken(
            ownerPair.credential,
            undefined,
            { deviceType: "desktop" },
          )).access_token;
          desktopSession = yield* auth.authenticateHttpRequest(
            HttpServerRequest.fromWeb(
              new Request("http://127.0.0.1/", {
                headers: { authorization: `Bearer ${desktopOwnerToken}` },
              }),
            ),
          );
          pairedSession = yield* auth.authenticateHttpRequest(
            HttpServerRequest.fromWeb(
              new Request("http://127.0.0.1/", {
                headers: { authorization: `Bearer ${pairedOwnerToken}` },
              }),
            ),
          );
        }).pipe(Effect.orDie),
      ).pipe(Layer.provideMerge(baseAuth));
      // Test middleware injects synthetic socket peer address and optional E2E transport state.
      let simulatedRemoteAddress: Option.Option<string> = Option.some("127.0.0.1");
      let simulatedE2eSession: EnvironmentAuth.AuthenticatedSession | undefined = undefined;
      const peerMiddleware = HttpRouter.middleware(
        (httpEffect) =>
          Effect.gen(function* () {
            const request = yield* HttpServerRequest.HttpServerRequest;
            const withPeer = request.modify({ remoteAddress: simulatedRemoteAddress });
            const effect = httpEffect.pipe(
              Effect.provideService(HttpServerRequest.HttpServerRequest, withPeer),
            );
            return simulatedE2eSession === undefined
              ? yield* effect
              : yield* effect.pipe(
                  Effect.provideService(E2eRequestSession, { session: simulatedE2eSession }),
                );
          }),
        { global: true },
      );
      const routes = HttpApiBuilder.layer(AuthTestApi).pipe(
        Layer.provide(AuthHttp.layer),
        Layer.provide(peerMiddleware),
        Layer.provide(layerTransportSecurity),
        Layer.provide(AuthHttp.layerAuthenticatedAuth),
        Layer.provideMerge(seededAuth),
        Layer.provide(desktopConfig),
        Layer.provideMerge(
          HttpPlatform.layer.pipe(
            Layer.provideMerge(NodeServices.layer),
            Layer.provideMerge(Etag.layerWeak),
          ),
        ),
        Layer.provide(NodeServices.layer),
      );
      yield* Effect.acquireUseRelease(
        Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
        ({ handler }) =>
          Effect.promise(async () => {
            // Warm the router so seededAuth builds and populates the test tokens.
            await handler(new Request("http://127.0.0.1/api/auth/session"), requestContext);

            const requestAdminLink = (
              token: string,
              opts?: {
                readonly host?: string;
                readonly remoteAddress?: string | undefined;
                readonly extraHeaders?: Readonly<Record<string, string>>;
                readonly e2eSession?: EnvironmentAuth.AuthenticatedSession;
              },
            ) => {
              simulatedRemoteAddress =
                opts && "remoteAddress" in opts
                  ? Option.fromNullishOr(opts.remoteAddress)
                  : Option.some("127.0.0.1");
              simulatedE2eSession = opts?.e2eSession;
              return handler(
                postJson(
                  "/api/auth/pairing-token",
                  { scopes: AuthAdministrativeScopes },
                  {
                    authorization: `Bearer ${token}`,
                    host: opts?.host ?? "127.0.0.1",
                    ...opts?.extraHeaders,
                  },
                ),
                requestContext,
              );
            };

            // 1. Legitimate direct owner and direct headless startup sessions succeed.
            expect((await requestAdminLink(desktopOwnerToken)).status).toBe(200);
            expect((await requestAdminLink(pairedOwnerToken)).status).toBe(200);
            expect(
              (
                await requestAdminLink(pairedOwnerToken, {
                  remoteAddress: "100.64.0.2",
                  host: "mac.tailnet.invalid",
                })
              ).status,
            ).toBe(200);
            expect((await requestAdminLink(startupAdminToken)).status).toBe(200);
            expect(
              (
                await requestAdminLink(startupAdminToken, {
                  remoteAddress: "100.64.0.2",
                  host: "box.tailnet.invalid",
                })
              ).status,
            ).toBe(200);

            // 2. Relayed, proxied, E2E, spoofed-host, and unknown-peer attempts are denied with route guidance.
            for (const extraHeaders of [
              { "cf-ray": "synthetic-ray" },
              { "x-forwarded-for": "203.0.113.1" },
              { via: "1.1 relay" },
              { "cdn-loop": "cloudflare" },
              { "x-t3-relay-delivery": "delivery-1" },
              { "tailscale-user-login": "owner@example.invalid" },
              { "X-Forwarded-For": "203.0.113.1" },
            ]) {
              for (const token of [desktopOwnerToken, pairedOwnerToken, startupAdminToken]) {
                const denied = await requestAdminLink(token, { extraHeaders });
                expect(denied.status).toBe(403);
                expect(await denied.json()).toMatchObject({
                  code: "insufficient_scope",
                  requiredScope: "access:write",
                  requiredPermission: expect.stringContaining("direct-owner"),
                });
              }
            }

            // Loopback relays stripping headers (including alternate loopback forms), remote Host: localhost, and missing peer.
            for (const badRoute of [
              { remoteAddress: "127.0.0.1", host: "tunnel.t3.invalid" },
              { remoteAddress: "127.0.0.2", host: "tunnel.t3.invalid" },
              // T3 Connect steering a tunnel to this computer's own forward to another one.
              { remoteAddress: "127.0.0.1", host: "sshcode-tower.localhost:3774" },
              { remoteAddress: "::ffff:7f00:1", host: "tunnel.t3.invalid" },
              { remoteAddress: "203.0.113.1", host: "localhost" },
              { remoteAddress: undefined, host: "127.0.0.1" },
            ]) {
              const denied = await requestAdminLink(pairedOwnerToken, badRoute);
              expect(denied.status).toBe(403);
              expect(await denied.json()).toMatchObject({
                requiredScope: "access:write",
                requiredPermission: expect.stringContaining("t3 pair"),
              });
            }

            // A login T3 Connect mints can neither make itself an owner login nor sign anyone out.
            for (const host of ["sshcode-tower.localhost:3774", "127.0.0.1"]) {
              expect((await requestAdminLink(relayPhoneToken, { host })).status).toBe(403);
              for (const path of ["/api/auth/clients/revoke", "/api/auth/clients/revoke-others"])
                expect(
                  (
                    await handler(
                      postJson(
                        path,
                        { sessionId: "any" },
                        { authorization: `Bearer ${relayPhoneToken}`, host },
                      ),
                      requestContext,
                    )
                  ).status,
                ).toBe(403);
            }

            // E2E transport denies both desktopBootstrap and owner-paired sessions cleanly.
            for (const [token, e2eSession] of [
              [desktopOwnerToken, desktopSession],
              [pairedOwnerToken, pairedSession],
            ] as const) {
              const denied = await requestAdminLink(token, { e2eSession });
              expect(denied.status).toBe(403);
              expect(await denied.json()).toMatchObject({
                requiredScope: "access:write",
                requiredPermission: expect.stringContaining("direct-owner"),
              });
            }

            // Desktop bootstrap cannot mint admin links over a non-loopback peer.
            const remoteDesktop = await requestAdminLink(desktopOwnerToken, {
              remoteAddress: "100.64.0.2",
              host: "mac.tailnet.invalid",
            });
            expect(remoteDesktop.status).toBe(403);
            expect(await remoteDesktop.json()).toMatchObject({
              requiredScope: "access:write",
              requiredPermission: expect.stringContaining("direct-owner"),
            });

            // 3. Untrusted and non-owner administrative sessions cannot self-mint admin links.
            for (const token of [
              cliAdminToken,
              DEV_TOKEN,
              controllerAdminToken,
              linkPeerAdminToken,
            ]) {
              const forbidden = await requestAdminLink(token);
              expect(forbidden.status).toBe(403);
              expect(await forbidden.json()).toMatchObject({
                code: "insufficient_scope",
                requiredScope: "access:write",
                requiredPermission: expect.stringContaining("t3 pair"),
              });

              // Ordinary non-owner pairing links without access:write still succeed.
              simulatedRemoteAddress = Option.some("127.0.0.1");
              simulatedE2eSession = undefined;
              const standard = await handler(
                postJson("/api/auth/pairing-token", {}, { authorization: `Bearer ${token}` }),
                requestContext,
              );
              expect(standard.status).toBe(200);
            }

            // Restricted guest and MCP client sessions are rejected at authentication (401).
            for (const token of [guestToken, mcpToken]) {
              const rejected = await requestAdminLink(token);
              expect(rejected.status).toBe(401);
              expect(await rejected.json()).toMatchObject({ code: "auth_invalid" });
            }
          }),
        ({ dispose }) => Effect.promise(dispose),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("the phone media endpoint never attests a T3 Connect phone as owner by its route", () =>
  Effect.gen(function* () {
    const requestContext = yield* authRequestContext;
    const host = "100.64.0.5:3774";
    const ip = Option.some("100.64.0.21");
    const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    const jwk = publicKey.export({ format: "jwk" }) as DpopPublicJwk;
    const thumb = computeDpopJwkThumbprint(jwk);
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    let access = "";
    let server: EnvironmentAuth.EnvironmentAuth["Service"] | undefined;
    const seeded = Layer.effectDiscard(
      Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        server = auth;
        const link = yield* auth.createPairingLink({
          subject: "cloud-connect",
          scopes: AuthOwnerConnectScopes,
          proofKeyThumbprint: thumb,
        });
        access = (yield* auth.exchangeBootstrapCredentialForAccessToken(
          link.credential,
          undefined,
          { deviceType: "mobile", os: "iOS" },
          { proofKeyThumbprint: thumb },
        )).access_token;
      }).pipe(Effect.orDie),
    ).pipe(Layer.provideMerge(layerEnvironmentAuth));
    const peer = HttpRouter.middleware(
      (next) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          return yield* next.pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              request.modify({ remoteAddress: ip }),
            ),
          );
        }),
      { global: true },
    );
    const routes = HttpApiBuilder.layer(AuthTestApi).pipe(
      Layer.provide(AuthHttp.layer),
      Layer.provide(peer),
      Layer.provide(layerTransportSecurity),
      Layer.provide(AuthHttp.layerAuthenticatedAuth),
      Layer.provideMerge(seeded),
      Layer.provide(layerConfig),
      Layer.provideMerge(
        HttpPlatform.layer.pipe(
          Layer.provideMerge(NodeServices.layer),
          Layer.provideMerge(Etag.layerWeak),
        ),
      ),
      Layer.provide(NodeServices.layer),
    );
    const handler = yield* Effect.acquireRelease(
      Effect.sync(() => HttpRouter.toWebHandler(routes, { disableLogger: true })),
      (h) => Effect.promise(() => h.dispose()),
    );
    yield* Effect.promise(() =>
      handler.handler(new Request("http://127.0.0.1/api/auth/session"), requestContext),
    );
    const service = server as EnvironmentAuth.EnvironmentAuth["Service"] | undefined;
    if (!service) throw new Error("Missing test service");
    for (const forwarded of [false, true]) {
      const url = "http://" + host + "/api/auth/websocket-ticket/media";
      const header = encode({ typ: "dpop+jwt", alg: "ES256", jwk });
      const body = encode({
        htm: "POST",
        htu: url,
        ath: computeDpopAccessTokenHash(access),
        iat: Math.floor((yield* DateTime.now).epochMilliseconds / 1000),
        jti: NodeCrypto.randomUUID(),
      });
      const signature = NodeCrypto.sign("sha256", Buffer.from(header + "." + body), {
        key: privateKey,
        dsaEncoding: "ieee-p1363",
      }).toString("base64url");
      const response = yield* Effect.promise(() =>
        handler.handler(
          new Request(url, {
            method: "POST",
            headers: {
              host,
              authorization: "DPoP " + access,
              dpop: [header, body, signature].join("."),
              ...(forwarded ? { "cf-ray": "relay" } : {}),
            },
          }),
          requestContext,
        ),
      );
      expect(response.status).toBe(200);
      const ticket = yield* Effect.promise(
        async () => ((await response.json()) as { ticket: string }).ticket,
      );
      const request = HttpServerRequest.fromWeb(
        new Request(
          "http://" + host + "/api/preview-stream/ws?wsTicket=" + encodeURIComponent(ticket),
          { headers: { host } },
        ),
      ).modify({ remoteAddress: ip });
      const session = yield* service.authenticateWebSocketUpgrade(request, "media");
      // The relay mints phone sessions and can reach this server from another of the
      // owner's machines; owner media needs an added phone key inside the encrypted socket.
      expect(canUseOwnerBrowser(session, request)).toBe(false);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
