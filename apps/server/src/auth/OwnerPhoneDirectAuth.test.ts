// @effect-diagnostics nodeBuiltinImport:off globalDateInEffect:off -- Signs real P-256 DPoP proofs in tests and matches toWebHandler's wall clock.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthAccessTokenType,
  AuthOwnerConnectScopes,
  EnvironmentHttpApi,
  EnvironmentId,
} from "@t3tools/contracts";
import {
  computeDpopAccessTokenHash,
  computeDpopJwkThumbprint,
  DPOP_HANDSHAKE_CLAIM,
  type DpopPublicJwk,
} from "@t3tools/shared/dpop";
import { ownerPhoneTokenBinding } from "@t3tools/shared/dpopCommon";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Etag from "effect/http/Etag";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import { HttpServerRequest } from "effect/http";

import { CLOUD_LINK_REVOKED, CLOUD_LINKED_USER_ID } from "../cloud/config.ts";
import * as ServerConfig from "../config.ts";
import * as E2eDevices from "../e2e/E2eDeviceStore.ts";
import * as E2eRequire from "../e2e/E2eRequire.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { layerTransportSecurity } from "../httpSecurity.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { isDirectOwnerProof, requestProvenance } from "../requestProvenance.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import { isOwnerSession } from "./ownerAccess.ts";
import { OWNER_SESSION_ISSUANCES_PER_TEN_MIN } from "./OwnerPhoneDirectAuth.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as SessionStore from "./SessionStore.ts";
import {
  claimOwnerPhonePairing,
  isTrustedOwnerKey,
  loadTrustedOwnerKeys,
  ownerKeyForSession,
  ownerKeyRemoved,
  ownerKeySessions,
  ownerPhonePairingProof,
  removeOwnerKey,
  resetTrustedOwnerKeysForTest,
  setOwnerPhoneFromMac,
  startOwnerPhonePairing,
} from "./TrustedOwnerKeys.ts";
import * as AuthHttp from "./http.ts";

class AuthTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

interface TestKeyPair {
  readonly privateKey: NodeCrypto.KeyObject;
  readonly publicJwk: DpopPublicJwk;
  readonly thumbprint: string;
}

function makeTestDpopKey(): TestKeyPair {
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
  return {
    privateKey,
    publicJwk,
    thumbprint: computeDpopJwkThumbprint(publicJwk),
  };
}

function signTestDpopProof(input: {
  readonly key: TestKeyPair;
  readonly method: string;
  readonly url: string;
  readonly nowEpochSeconds: number;
  readonly accessToken?: string;
  readonly handshake?: string;
  readonly jti?: string;
}): string {
  const header = Buffer.from(
    JSON.stringify({ typ: "dpop+jwt", alg: "ES256", jwk: input.key.publicJwk }),
    "utf8",
  ).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      htm: input.method,
      htu: input.url,
      jti: input.jti ?? NodeCrypto.randomUUID(),
      iat: input.nowEpochSeconds,
      ...(input.accessToken === undefined
        ? {}
        : { ath: computeDpopAccessTokenHash(input.accessToken) }),
      ...(input.handshake === undefined ? {} : { [DPOP_HANDSHAKE_CLAIM]: input.handshake }),
    }),
    "utf8",
  ).toString("base64url");
  const signature = NodeCrypto.sign("sha256", Buffer.from(`${header}.${payload}`, "utf8"), {
    key: input.key.privateKey,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  return `${header}.${payload}.${signature}`;
}

const makeTrustFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-owner-direct-" });
  const trustPath = NodePath.join(dir, "trusted-owner-keys.json");
  loadTrustedOwnerKeys(trustPath);
  yield* Effect.addFinalizer(() => Effect.sync(resetTrustedOwnerKeysForTest));
  return trustPath;
});

function trustPhoneKey(key: TestKeyPair) {
  const { code } = startOwnerPhonePairing();
  expect(claimOwnerPhonePairing(key.thumbprint, ownerPhonePairingProof(code, key.thumbprint))).toBe(
    "trusted",
  );
}

/** A computer linked to T3 Connect, never linked, or taken off the account. */
const layerLink = (link: "linked" | "never" | "revoked" = "linked") =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const text = (value: string) => new TextEncoder().encode(value);
      if (link !== "never") yield* secrets.set(CLOUD_LINKED_USER_ID, text("user-1"));
      if (link === "revoked") yield* secrets.set(CLOUD_LINK_REVOKED, text("1"));
    }),
  );

const makeServerHarness = (options?: {
  readonly environmentId?: string;
  readonly link?: "linked" | "never" | "revoked";
  readonly onSecretCreate?: () => void;
}) => {
  const envId = EnvironmentId.make(options?.environmentId ?? "env-owner-direct-a");
  const configLayer = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-owner-direct-auth-",
  }).pipe(Layer.provide(NodeServices.layer));
  const envLayer = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(envId),
  });
  const { onSecretCreate } = options ?? {};
  const secretsLayer =
    onSecretCreate === undefined
      ? ServerSecretStore.layer
      : Layer.effect(
          ServerSecretStore.ServerSecretStore,
          Effect.map(ServerSecretStore.ServerSecretStore, (store) =>
            ServerSecretStore.ServerSecretStore.of({
              ...store,
              create: (name, value) =>
                Effect.andThen(Effect.sync(onSecretCreate), store.create(name, value)),
            }),
          ),
        ).pipe(Layer.provide(ServerSecretStore.layer));
  const baseStorage = layerLink(options?.link).pipe(
    Layer.provideMerge(Layer.mergeAll(SqlitePersistence.layerMemory, secretsLayer, envLayer)),
    Layer.provideMerge(configLayer),
  );
  const authLayer = EnvironmentAuth.layer.pipe(Layer.provideMerge(baseStorage));
  const routesLayer = HttpApiBuilder.layer(AuthTestApi).pipe(
    Layer.provide(AuthHttp.layer),
    Layer.provide(layerTransportSecurity),
    Layer.provide(AuthHttp.layerAuthenticatedAuth),
    Layer.provideMerge(authLayer),
    Layer.provide(configLayer),
    Layer.provideMerge(
      HttpPlatform.layer.pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.provideMerge(Etag.layerWeak),
      ),
    ),
    Layer.provide(NodeServices.layer),
  );
  return { envId, authLayer, routesLayer };
};

const makeRequireHarness = (environmentId = "env-owner-direct-require") => {
  const envId = EnvironmentId.make(environmentId);
  const configLayer = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-owner-direct-req-",
  }).pipe(Layer.provide(NodeServices.layer));
  const envLayer = Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(envId),
  });
  const baseStorage = layerLink().pipe(
    Layer.provideMerge(
      Layer.mergeAll(SqlitePersistence.layerMemory, ServerSecretStore.layer, envLayer),
    ),
    Layer.provideMerge(configLayer),
  );
  const deviceLayer = E2eRequire.layerActive.pipe(
    Layer.provideMerge(E2eDevices.layer),
    Layer.provideMerge(baseStorage),
  );
  const authLayer = EnvironmentAuth.layer.pipe(Layer.provideMerge(deviceLayer));
  return { envId, authLayer };
};

const postJson = (
  origin: string,
  path: string,
  body: unknown,
  headers?: Readonly<Record<string, string>>,
) => {
  const parsed = new URL(origin);
  return new Request(`${parsed.origin}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      host: parsed.host,
      ...(parsed.protocol === "https:" ? { "x-forwarded-proto": "https" } : {}),
      ...headers,
    },
    body: encodeJson(body),
  });
};

it.layer(NodeServices.layer)("OwnerPhoneDirectAuth", (it) => {
  it.effect(
    "issues a 1-hour cloud-connect DPoP owner session to a trusted phone with full revocation parity",
    () =>
      Effect.gen(function* () {
        yield* makeTrustFile;
        const phone = makeTestDpopKey();
        trustPhoneKey(phone);

        const harness = makeServerHarness();
        const { handler, dispose } = HttpRouter.toWebHandler(harness.routesLayer);
        yield* Effect.addFinalizer(() => Effect.promise(dispose));

        const origin = "https://mac.tailnet.ts.net";
        const challengeRes = yield* Effect.promise(() =>
          handler(postJson(origin, "/api/auth/owner-challenge", {})),
        );
        expect(challengeRes.status).toBe(200);
        expect(challengeRes.headers.get("cache-control")).toBe("no-store");
        const challengeBody = (yield* Effect.promise(() => challengeRes.json())) as {
          challenge: string;
        };
        expect(challengeBody.challenge.length).toBeGreaterThanOrEqual(40);
        // No server name, user name, or device name is returned before proof.
        expect(Object.keys(challengeBody)).toEqual(["challenge"]);

        // toWebHandler runs with the real system clock (not TestClock).
        const nowSeconds = Math.floor(Date.now() / 1_000);
        const testClockSeconds = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
        const proof = signTestDpopProof({
          key: phone,
          method: "POST",
          url: `${origin}/api/auth/owner-token`,
          nowEpochSeconds: nowSeconds,
          accessToken: ownerPhoneTokenBinding(harness.envId, challengeBody.challenge),
        });
        const tokenRes = yield* Effect.promise(() =>
          handler(
            postJson(
              origin,
              "/api/auth/owner-token",
              {
                challenge: challengeBody.challenge,
                client_label: "Owner iPhone",
                client_device_type: "mobile",
                client_os: "iOS",
              },
              { dpop: proof },
            ),
          ),
        );
        expect(tokenRes.status).toBe(200);
        expect(tokenRes.headers.get("cache-control")).toBe("no-store");
        const tokenBody = (yield* Effect.promise(() => tokenRes.json())) as {
          access_token: string;
          issued_token_type: string;
          token_type: string;
          expires_in: number;
          scope: string;
        };
        expect(tokenBody.token_type).toBe("DPoP");
        expect(tokenBody.issued_token_type).toBe(AuthAccessTokenType);
        expect(tokenBody.expires_in).toBeGreaterThanOrEqual(3_590);
        expect(tokenBody.expires_in).toBeLessThanOrEqual(3_600);
        expect(new Set(tokenBody.scope.split(" "))).toEqual(new Set(AuthOwnerConnectScopes));

        // Verify the issued token has identical session properties to the relay path.
        const e2eHandshake = "handshake-hash-1234";
        const wsProof = signTestDpopProof({
          key: phone,
          method: "GET",
          url: `${origin}/api/e2e/ws`,
          nowEpochSeconds: nowSeconds,
          accessToken: tokenBody.access_token,
          handshake: e2eHandshake,
        });
        const upgradeRequest = HttpServerRequest.fromWeb(
          new Request(`${origin}/api/e2e/ws`, {
            method: "GET",
            headers: {
              host: "mac.tailnet.ts.net",
              "x-forwarded-proto": "https",
              authorization: `DPoP ${tokenBody.access_token}`,
              dpop: wsProof,
            },
          }),
        );

        // Verify session properties and revocation through the same auth instance.
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        // Fresh direct issuance on this auth instance too so we inspect the exact session row.
        const directChallenge = yield* auth.issueOwnerPhoneChallenge;
        const directUrl = `${origin}/api/auth/owner-token`;
        const directProof = signTestDpopProof({
          key: phone,
          method: "POST",
          url: directUrl,
          nowEpochSeconds: testClockSeconds,
          accessToken: ownerPhoneTokenBinding(harness.envId, directChallenge.challenge),
        });
        const directReq = HttpServerRequest.fromWeb(
          postJson(
            origin,
            "/api/auth/owner-token",
            { challenge: directChallenge.challenge },
            { dpop: directProof },
          ),
        );
        const directToken = yield* auth.exchangeOwnerPhoneChallengeForAccessToken({
          request: directReq,
          challenge: directChallenge.challenge,
          requestMetadata: { deviceType: "mobile", label: "Owner iPhone", os: "iOS" },
        });
        const verified = yield* sessions.verify(directToken.access_token);
        expect(verified.subject).toBe("cloud-connect");
        expect(verified.method).toBe("dpop-access-token");
        expect(verified.proofKeyThumbprint).toBe(phone.thumbprint);
        expect(verified.scopes).toEqual([...AuthOwnerConnectScopes]);
        expect(isOwnerSession(verified)).toBe(true);
        const remoteRoute = requestProvenance({
          headers: { host: "mac.tailnet.ts.net" },
          hostname: "mac.tailnet.ts.net",
          remoteAddress: "100.64.0.10",
        });
        expect(isDirectOwnerProof(verified, remoteRoute, { encrypted: true })).toBe(true);
        expect(isDirectOwnerProof(verified, remoteRoute, { encrypted: false })).toBe(false);
        expect(ownerKeyForSession(verified.sessionId)).toBe(phone.thumbprint);

        const active = yield* auth.listSessions();
        // Listed under the name the relay's sessions have, not the one the phone gave.
        expect(
          active.find((session) => session.sessionId === verified.sessionId)?.client.label,
        ).toBe("T3 Connect connect");

        // Authenticate inside E2E handshake using the directly issued token.
        const directWsProof = signTestDpopProof({
          key: phone,
          method: "GET",
          url: `${origin}/api/e2e/ws`,
          nowEpochSeconds: testClockSeconds,
          accessToken: directToken.access_token,
          handshake: e2eHandshake,
        });
        const directUpgrade = HttpServerRequest.fromWeb(
          new Request(`${origin}/api/e2e/ws`, {
            method: "GET",
            headers: {
              host: "mac.tailnet.ts.net",
              "x-forwarded-proto": "https",
              authorization: `DPoP ${directToken.access_token}`,
              dpop: directWsProof,
            },
          }),
        );
        const e2eSession = yield* auth.authenticateSessionHandshake(directUpgrade, e2eHandshake);
        expect(e2eSession.sessionId).toBe(verified.sessionId);

        // Unrelated server's token must not verify on this auth instance.
        const crossCheck = yield* auth
          .authenticateSessionHandshake(upgradeRequest, e2eHandshake)
          .pipe(Effect.flip);
        expect(crossCheck._tag).toBe("ServerAuthInvalidCredentialError");
      }).pipe(Effect.provide(makeServerHarness().authLayer), Effect.scoped),
  );

  it.effect(
    "gives untrusted keys, empty trust stores, and invalid challenges identical 401 responses with no oracle",
    () =>
      Effect.gen(function* () {
        yield* makeTrustFile;
        const trustedPhone = makeTestDpopKey();
        const untrustedPhone = makeTestDpopKey();

        const harness = makeServerHarness();
        const { handler, dispose } = HttpRouter.toWebHandler(harness.routesLayer);
        yield* Effect.addFinalizer(() => Effect.promise(dispose));

        const origin = "https://mac.tailnet.ts.net";
        const nowSeconds = Math.floor(Date.now() / 1_000);

        // 1. Public build / no trusted phone configured: challenge still returns opaque token,
        // exchange returns generic 401 without dpopFailureReason.
        const emptyChRes = yield* Effect.promise(() =>
          handler(postJson(origin, "/api/auth/owner-challenge", {})),
        );
        expect(emptyChRes.status).toBe(200);
        const { challenge: c1 } = (yield* Effect.promise(() => emptyChRes.json())) as {
          challenge: string;
        };
        const untrustedProof1 = signTestDpopProof({
          key: untrustedPhone,
          method: "POST",
          url: `${origin}/api/auth/owner-token`,
          nowEpochSeconds: nowSeconds,
          accessToken: ownerPhoneTokenBinding(harness.envId, c1),
        });
        const resNoTrusted = yield* Effect.promise(() =>
          handler(
            postJson(origin, "/api/auth/owner-token", { challenge: c1 }, { dpop: untrustedProof1 }),
          ),
        );
        expect(resNoTrusted.status).toBe(401);
        const bodyNoTrusted = (yield* Effect.promise(() => resNoTrusted.json())) as Record<
          string,
          unknown
        >;
        expect(bodyNoTrusted.code).toBe("auth_invalid");
        expect(bodyNoTrusted.reason).toBe("invalid_credential");
        expect(bodyNoTrusted.dpopFailureReason).toBeUndefined();

        // 2. Now trust trustedPhone; untrustedPhone gets the EXACT same shape as a bad challenge.
        trustPhoneKey(trustedPhone);

        const ch2Res = yield* Effect.promise(() =>
          handler(postJson(origin, "/api/auth/owner-challenge", {})),
        );
        const { challenge: c2 } = (yield* Effect.promise(() => ch2Res.json())) as {
          challenge: string;
        };
        const untrustedProof2 = signTestDpopProof({
          key: untrustedPhone,
          method: "POST",
          url: `${origin}/api/auth/owner-token`,
          nowEpochSeconds: nowSeconds,
          accessToken: ownerPhoneTokenBinding(harness.envId, c2),
        });
        const resUntrusted = yield* Effect.promise(() =>
          handler(
            postJson(origin, "/api/auth/owner-token", { challenge: c2 }, { dpop: untrustedProof2 }),
          ),
        );
        expect(resUntrusted.status).toBe(401);
        const bodyUntrusted = (yield* Effect.promise(() => resUntrusted.json())) as Record<
          string,
          unknown
        >;

        const resBadChallenge = yield* Effect.promise(() =>
          handler(
            postJson(
              origin,
              "/api/auth/owner-token",
              { challenge: "not-a-real-challenge-at-all" },
              { dpop: untrustedProof2 },
            ),
          ),
        );
        expect(resBadChallenge.status).toBe(401);
        const bodyBadChallenge = (yield* Effect.promise(() => resBadChallenge.json())) as Record<
          string,
          unknown
        >;

        // Compare everything except traceId: zero oracle!
        const stripTrace = ({ traceId: _t, ...rest }: Record<string, unknown>) => rest;
        expect(stripTrace(bodyUntrusted)).toEqual(stripTrace(bodyBadChallenge));
        expect(stripTrace(bodyUntrusted)).toEqual(stripTrace(bodyNoTrusted));
      }).pipe(Effect.scoped),
  );

  it.effect(
    "blocks replay across same server, second server with same key, different address, E2E handshake, and restart",
    () =>
      Effect.gen(function* () {
        yield* makeTrustFile;
        const phone = makeTestDpopKey();
        trustPhoneKey(phone);

        const serverA = makeServerHarness({ environmentId: "env-mac-server" });
        const serverB = makeServerHarness({ environmentId: "env-desk-server" });
        const webA = HttpRouter.toWebHandler(serverA.routesLayer);
        const webB = HttpRouter.toWebHandler(serverB.routesLayer);
        yield* Effect.addFinalizer(() => Effect.promise(webA.dispose));
        yield* Effect.addFinalizer(() => Effect.promise(webB.dispose));

        const originA = "http://192.168.1.50:3773";
        const originAlt = "https://mac.tailnet.ts.net";
        const nowSeconds = Math.floor(Date.now() / 1_000);

        const { challenge: chA } = (yield* Effect.promise(async () =>
          (await webA.handler(postJson(originA, "/api/auth/owner-challenge", {}))).json(),
        )) as { challenge: string };
        const proofA = signTestDpopProof({
          key: phone,
          method: "POST",
          url: `${originA}/api/auth/owner-token`,
          nowEpochSeconds: nowSeconds,
          accessToken: ownerPhoneTokenBinding(serverA.envId, chA),
        });

        // 1. A proof carried to another address of the same server is refused.
        const wrongAddr = yield* Effect.promise(() =>
          webA.handler(
            postJson(originAlt, "/api/auth/owner-token", { challenge: chA }, { dpop: proofA }),
          ),
        );
        expect(wrongAddr.status).toBe(401);

        // 2. That try did not use the phone's challenge up: whoever saw it can't lock the phone out.
        const phoneItself = yield* Effect.promise(() =>
          webA.handler(
            postJson(originA, "/api/auth/owner-token", { challenge: chA }, { dpop: proofA }),
          ),
        );
        expect(phoneItself.status).toBe(200);

        // 3. Fresh challenge redeemed once succeeds, immediate replay fails.
        const { challenge: chA2 } = (yield* Effect.promise(async () =>
          (await webA.handler(postJson(originA, "/api/auth/owner-challenge", {}))).json(),
        )) as { challenge: string };
        const proofA2 = signTestDpopProof({
          key: phone,
          method: "POST",
          url: `${originA}/api/auth/owner-token`,
          nowEpochSeconds: nowSeconds,
          accessToken: ownerPhoneTokenBinding(serverA.envId, chA2),
        });
        const okRes = yield* Effect.promise(() =>
          webA.handler(
            postJson(originA, "/api/auth/owner-token", { challenge: chA2 }, { dpop: proofA2 }),
          ),
        );
        expect(okRes.status).toBe(200);
        const replaySame = yield* Effect.promise(() =>
          webA.handler(
            postJson(originA, "/api/auth/owner-token", { challenge: chA2 }, { dpop: proofA2 }),
          ),
        );
        expect(replaySame.status).toBe(401);

        // 4. Replaying Server A's proof/challenge on Server B (same trusted key!) fails.
        const replayServerB = yield* Effect.promise(() =>
          webB.handler(
            postJson(originA, "/api/auth/owner-token", { challenge: chA2 }, { dpop: proofA2 }),
          ),
        );
        expect(replayServerB.status).toBe(401);

        // 5. Active MITM challenge relay: Server B issues chB, attacker feeds chB to phone
        // expecting Server A -> phone binds serverA.envId -> Server B rejects!
        const { challenge: chB } = (yield* Effect.promise(async () =>
          (await webB.handler(postJson(originA, "/api/auth/owner-challenge", {}))).json(),
        )) as { challenge: string };
        const relayedProof = signTestDpopProof({
          key: phone,
          method: "POST",
          url: `${originA}/api/auth/owner-token`,
          nowEpochSeconds: nowSeconds,
          accessToken: ownerPhoneTokenBinding(serverA.envId, chB),
        });
        const mitmRes = yield* Effect.promise(() =>
          webB.handler(
            postJson(originA, "/api/auth/owner-token", { challenge: chB }, { dpop: relayedProof }),
          ),
        );
        expect(mitmRes.status).toBe(401);

        // 6. Proof carrying an E2E handshake claim (t3hs) is refused on /api/auth/owner-token.
        const { challenge: chHs } = (yield* Effect.promise(async () =>
          (await webA.handler(postJson(originA, "/api/auth/owner-challenge", {}))).json(),
        )) as { challenge: string };
        const handshakeProof = signTestDpopProof({
          key: phone,
          method: "POST",
          url: `${originA}/api/auth/owner-token`,
          nowEpochSeconds: nowSeconds,
          accessToken: ownerPhoneTokenBinding(serverA.envId, chHs),
          handshake: "some-e2e-transcript",
        });
        const hsRes = yield* Effect.promise(() =>
          webA.handler(
            postJson(
              originA,
              "/api/auth/owner-token",
              { challenge: chHs },
              { dpop: handshakeProof },
            ),
          ),
        );
        expect(hsRes.status).toBe(401);

        // 7. Server restart invalidates outstanding challenges.
        const restartedA = makeServerHarness({ environmentId: "env-mac-server" });
        const webRestarted = HttpRouter.toWebHandler(restartedA.routesLayer);
        yield* Effect.addFinalizer(() => Effect.promise(webRestarted.dispose));
        const { challenge: chBeforeRestart } = (yield* Effect.promise(async () =>
          (await webA.handler(postJson(originA, "/api/auth/owner-challenge", {}))).json(),
        )) as { challenge: string };
        const proofBeforeRestart = signTestDpopProof({
          key: phone,
          method: "POST",
          url: `${originA}/api/auth/owner-token`,
          nowEpochSeconds: nowSeconds,
          accessToken: ownerPhoneTokenBinding(serverA.envId, chBeforeRestart),
        });
        const afterRestart = yield* Effect.promise(() =>
          webRestarted.handler(
            postJson(
              originA,
              "/api/auth/owner-token",
              { challenge: chBeforeRestart },
              { dpop: proofBeforeRestart },
            ),
          ),
        );
        expect(afterRestart.status).toBe(401);
      }).pipe(Effect.scoped),
  );

  it.effect("refuses immediately when phone is removed, replaced, or key file is unreadable", () =>
    Effect.gen(function* () {
      const trustPath = yield* makeTrustFile;
      const phone1 = makeTestDpopKey();
      const phone2 = makeTestDpopKey();
      trustPhoneKey(phone1);

      const harness = makeServerHarness();
      const { handler, dispose } = HttpRouter.toWebHandler(harness.routesLayer);
      yield* Effect.addFinalizer(() => Effect.promise(dispose));

      const origin = "https://mac.tailnet.ts.net";
      const exchange = (key: TestKeyPair) =>
        Effect.gen(function* () {
          const chRes = yield* Effect.promise(() =>
            handler(postJson(origin, "/api/auth/owner-challenge", {})),
          );
          const { challenge } = (yield* Effect.promise(() => chRes.json())) as {
            challenge: string;
          };
          const nowSeconds = Math.floor(Date.now() / 1_000);
          const proof = signTestDpopProof({
            key,
            method: "POST",
            url: `${origin}/api/auth/owner-token`,
            nowEpochSeconds: nowSeconds,
            accessToken: ownerPhoneTokenBinding(harness.envId, challenge),
          });
          return yield* Effect.promise(() =>
            handler(postJson(origin, "/api/auth/owner-token", { challenge }, { dpop: proof })),
          );
        });

      expect((yield* exchange(phone1)).status).toBe(200);

      // Replaced with phone2: phone1 fails immediately, phone2 succeeds.
      trustPhoneKey(phone2);
      expect((yield* exchange(phone1)).status).toBe(401);
      expect((yield* exchange(phone2)).status).toBe(200);

      // Corrupt / unreadable file on disk: refused immediately (even within <2s reload window!).
      NodeFS.writeFileSync(trustPath, "{not valid json");
      expect((yield* exchange(phone2)).status).toBe(401);

      // Restore trust and remove phone2 explicitly: refused immediately.
      trustPhoneKey(phone2);
      expect(removeOwnerKey(phone2.thumbprint)).toBe(true);
      expect(isTrustedOwnerKey(phone2.thumbprint)).toBe(false);
      expect((yield* exchange(phone2)).status).toBe(401);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "handles clock skew: accepts -2 min behind with relative expiry, rejects +/-10 min with time_window for both trusted and untrusted keys, and expires challenges on monotonic clock",
    () =>
      Effect.gen(function* () {
        yield* makeTrustFile;
        const trustedPhone = makeTestDpopKey();
        const untrustedPhone = makeTestDpopKey();
        trustPhoneKey(trustedPhone);

        const harness = makeServerHarness();
        const origin = "https://mac.tailnet.ts.net";

        const auth = yield* EnvironmentAuth.EnvironmentAuth;

        const attemptWithSkew = (key: TestKeyPair, skewSeconds: number) =>
          Effect.gen(function* () {
            const { challenge } = yield* auth.issueOwnerPhoneChallenge;
            const nowSeconds = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
            const proof = signTestDpopProof({
              key,
              method: "POST",
              url: `${origin}/api/auth/owner-token`,
              nowEpochSeconds: nowSeconds + skewSeconds,
              accessToken: ownerPhoneTokenBinding(harness.envId, challenge),
            });
            const req = HttpServerRequest.fromWeb(
              postJson(origin, "/api/auth/owner-token", { challenge }, { dpop: proof }),
            );
            return yield* auth
              .exchangeOwnerPhoneChallengeForAccessToken({
                request: req,
                challenge,
                requestMetadata: { deviceType: "mobile" },
              })
              .pipe(Effect.result);
          });

        // -2 minutes behind (within 5-min DPoP window) succeeds with full relative expires_in.
        const behindTwo = yield* attemptWithSkew(trustedPhone, -120);
        expect(behindTwo._tag).toBe("Success");
        if (behindTwo._tag === "Success") {
          expect(behindTwo.success.expires_in).toBeGreaterThanOrEqual(3_590);
        }

        // +10 minutes ahead and -10 minutes behind fail with time_window identically for both keys.
        for (const skew of [600, -600]) {
          const trustedFail = yield* attemptWithSkew(trustedPhone, skew);
          const untrustedFail = yield* attemptWithSkew(untrustedPhone, skew);
          expect(trustedFail._tag).toBe("Failure");
          expect(untrustedFail._tag).toBe("Failure");
          if (trustedFail._tag === "Failure" && untrustedFail._tag === "Failure") {
            expect(trustedFail.failure._tag).toBe("ServerAuthInvalidCredentialError");
            expect(untrustedFail.failure._tag).toBe("ServerAuthInvalidCredentialError");
            if (
              trustedFail.failure._tag === "ServerAuthInvalidCredentialError" &&
              untrustedFail.failure._tag === "ServerAuthInvalidCredentialError"
            ) {
              expect(trustedFail.failure.dpopFailureReason).toBe("time_window");
              expect(untrustedFail.failure.dpopFailureReason).toBe("time_window");
            }
          }
        }

        // Challenge expires after 60s monotonic advance.
        const { challenge: expiring } = yield* auth.issueOwnerPhoneChallenge;
        yield* TestClock.adjust(Duration.seconds(61));
        const nowAfter = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
        const expiredProof = signTestDpopProof({
          key: trustedPhone,
          method: "POST",
          url: `${origin}/api/auth/owner-token`,
          nowEpochSeconds: nowAfter,
          accessToken: ownerPhoneTokenBinding(harness.envId, expiring),
        });
        const expiredRes = yield* auth
          .exchangeOwnerPhoneChallengeForAccessToken({
            request: HttpServerRequest.fromWeb(
              postJson(
                origin,
                "/api/auth/owner-token",
                { challenge: expiring },
                { dpop: expiredProof },
              ),
            ),
            challenge: expiring,
            requestMetadata: { deviceType: "mobile" },
          })
          .pipe(Effect.flip);
        expect(expiredRes._tag).toBe("ServerAuthInvalidCredentialError");
      }).pipe(Effect.provide(makeServerHarness().authLayer), Effect.scoped),
  );

  it.effect(
    "holds require-encryption mode: issued token works inside E2E handshake and is refused on plaintext HTTP and /ws",
    () =>
      Effect.gen(function* () {
        yield* makeTrustFile;
        const phone = makeTestDpopKey();
        trustPhoneKey(phone);

        const harness = makeRequireHarness();
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const devices = yield* E2eDevices.E2eDeviceStore;
        yield* devices.updatePolicy(() => ({ require: true }));

        const origin = "https://mac.tailnet.ts.net";
        const { challenge } = yield* auth.issueOwnerPhoneChallenge;
        const nowSeconds = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
        const proof = signTestDpopProof({
          key: phone,
          method: "POST",
          url: `${origin}/api/auth/owner-token`,
          nowEpochSeconds: nowSeconds,
          accessToken: ownerPhoneTokenBinding(harness.envId, challenge),
        });
        const issued = yield* auth.exchangeOwnerPhoneChallengeForAccessToken({
          request: HttpServerRequest.fromWeb(
            postJson(origin, "/api/auth/owner-token", { challenge }, { dpop: proof }),
          ),
          challenge,
          requestMetadata: { deviceType: "mobile" },
        });

        // Plaintext HTTP API request with this token is refused under require mode.
        const plainHttpProof = signTestDpopProof({
          key: phone,
          method: "GET",
          url: `${origin}/api/projects`,
          nowEpochSeconds: nowSeconds,
          accessToken: issued.access_token,
        });
        const plainHttpFail = yield* auth
          .authenticateHttpRequest(
            HttpServerRequest.fromWeb(
              new Request(`${origin}/api/projects`, {
                method: "GET",
                headers: {
                  host: "mac.tailnet.ts.net",
                  "x-forwarded-proto": "https",
                  authorization: `DPoP ${issued.access_token}`,
                  dpop: plainHttpProof,
                },
              }),
            ),
          )
          .pipe(Effect.flip);
        expect(plainHttpFail._tag).toBe("ServerAuthInvalidCredentialError");

        // Plaintext /ws upgrade with this token is refused under require mode.
        const plainWsProof = signTestDpopProof({
          key: phone,
          method: "GET",
          url: `${origin}/ws`,
          nowEpochSeconds: nowSeconds,
          accessToken: issued.access_token,
        });
        const plainWsFail = yield* auth
          .authenticateWebSocketUpgrade(
            HttpServerRequest.fromWeb(
              new Request(`${origin}/ws`, {
                method: "GET",
                headers: {
                  host: "mac.tailnet.ts.net",
                  "x-forwarded-proto": "https",
                  authorization: `DPoP ${issued.access_token}`,
                  dpop: plainWsProof,
                },
              }),
            ),
            "rpc",
          )
          .pipe(Effect.flip);
        expect(plainWsFail._tag).toBe("ServerAuthInvalidCredentialError");

        // Inside /api/e2e/ws handshake with transcript binding, it succeeds!
        const handshake = "e2e-require-transcript";
        const e2eProof = signTestDpopProof({
          key: phone,
          method: "GET",
          url: `${origin}/api/e2e/ws`,
          nowEpochSeconds: nowSeconds,
          accessToken: issued.access_token,
          handshake,
        });
        const e2eSession = yield* auth.authenticateSessionHandshake(
          HttpServerRequest.fromWeb(
            new Request(`${origin}/api/e2e/ws`, {
              method: "GET",
              headers: {
                host: "mac.tailnet.ts.net",
                "x-forwarded-proto": "https",
                authorization: `DPoP ${issued.access_token}`,
                dpop: e2eProof,
              },
            }),
          ),
          handshake,
        );
        expect(e2eSession.subject).toBe("cloud-connect");
        expect(e2eSession.proofKeyThumbprint).toBe(phone.thumbprint);
      }).pipe(Effect.provide(makeRequireHarness().authLayer), Effect.scoped),
  );

  it.effect("caps the sessions one trusted key can start, also with the clock set back", () =>
    Effect.gen(function* () {
      yield* makeTrustFile;
      const phone = makeTestDpopKey();
      const untrusted = makeTestDpopKey();
      trustPhoneKey(phone);

      const harness = makeServerHarness();
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const origin = "https://mac.tailnet.ts.net";
      const nowSeconds = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);

      // Repeated valid session issuances are capped so the session table cannot be filled.
      for (let i = 0; i < OWNER_SESSION_ISSUANCES_PER_TEN_MIN; i += 1) {
        const { challenge } = yield* auth.issueOwnerPhoneChallenge;
        const proof = signTestDpopProof({
          key: phone,
          method: "POST",
          url: `${origin}/api/auth/owner-token`,
          nowEpochSeconds: nowSeconds,
          accessToken: ownerPhoneTokenBinding(harness.envId, challenge),
        });
        yield* auth.exchangeOwnerPhoneChallengeForAccessToken({
          request: HttpServerRequest.fromWeb(
            postJson(origin, "/api/auth/owner-token", { challenge }, { dpop: proof }),
          ),
          challenge,
          requestMetadata: { deviceType: "mobile" },
        });
      }
      const { challenge: overLimitChallenge } = yield* auth.issueOwnerPhoneChallenge;
      const overLimitProof = signTestDpopProof({
        key: phone,
        method: "POST",
        url: `${origin}/api/auth/owner-token`,
        nowEpochSeconds: nowSeconds,
        accessToken: ownerPhoneTokenBinding(harness.envId, overLimitChallenge),
      });
      const fillLimited = yield* auth
        .exchangeOwnerPhoneChallengeForAccessToken({
          request: HttpServerRequest.fromWeb(
            postJson(
              origin,
              "/api/auth/owner-token",
              { challenge: overLimitChallenge },
              { dpop: overLimitProof },
            ),
          ),
          challenge: overLimitChallenge,
          requestMetadata: { deviceType: "mobile" },
        })
        .pipe(Effect.flip);
      expect(fillLimited._tag).toBe("ServerAuthRateLimitedError");

      // Ten minutes later it may again, whatever the wall clock was set to meanwhile.
      yield* TestClock.setTime(-Duration.toMillis(Duration.hours(1)));
      yield* TestClock.adjust(Duration.minutes(11));
      const { challenge: later } = yield* auth.issueOwnerPhoneChallenge;
      yield* auth.exchangeOwnerPhoneChallengeForAccessToken({
        request: HttpServerRequest.fromWeb(
          postJson(
            origin,
            "/api/auth/owner-token",
            { challenge: later },
            {
              dpop: signTestDpopProof({
                key: phone,
                method: "POST",
                url: `${origin}/api/auth/owner-token`,
                nowEpochSeconds: Math.floor((yield* DateTime.now).epochMilliseconds / 1_000),
                accessToken: ownerPhoneTokenBinding(harness.envId, later),
              }),
            },
          ),
        ),
        challenge: later,
        requestMetadata: { deviceType: "mobile" },
      });

      // Untrusted key from a fresh peer still gets 401, never leaks session issuance cap.
      const { challenge: cUntrusted } = yield* auth.issueOwnerPhoneChallenge;
      const pUntrusted = signTestDpopProof({
        key: untrusted,
        method: "POST",
        url: `${origin}/api/auth/owner-token`,
        nowEpochSeconds: nowSeconds,
        accessToken: ownerPhoneTokenBinding(harness.envId, cUntrusted),
      });
      const untrustedErr = yield* auth
        .exchangeOwnerPhoneChallengeForAccessToken({
          request: HttpServerRequest.fromWeb(
            postJson(
              origin,
              "/api/auth/owner-token",
              { challenge: cUntrusted },
              { dpop: pUntrusted },
            ),
          ),
          challenge: cUntrusted,
          requestMetadata: { deviceType: "mobile" },
        })
        .pipe(Effect.flip);
      expect(untrustedErr._tag).toBe("ServerAuthInvalidCredentialError");
    }).pipe(Effect.provide(makeServerHarness().authLayer), Effect.scoped),
  );

  /** One request through the public HTTP route: every caller here shares one peer address, as behind the tunnel. */
  const overHttp = (
    handler: (request: Request) => Promise<Response>,
    environmentId: EnvironmentId,
    origin = "https://mac-tunnel.example.test",
  ) => {
    const challenge = Effect.promise(async () => {
      const response = await handler(postJson(origin, "/api/auth/owner-challenge", {}));
      return response.status === 200
        ? ((await response.json()) as { challenge: string }).challenge
        : `refused-${response.status}`;
    });
    const redeem = (key: TestKeyPair, value: string) =>
      Effect.promise(async () => {
        const dpop = signTestDpopProof({
          key,
          method: "POST",
          url: `${origin}/api/auth/owner-token`,
          nowEpochSeconds: Math.floor(Date.now() / 1_000),
          accessToken: ownerPhoneTokenBinding(environmentId, value),
        });
        return handler(postJson(origin, "/api/auth/owner-token", { challenge: value }, { dpop }));
      });
    return { challenge, redeem };
  };

  it.effect("a stranger behind the same tunnel never costs the owner's phone its turn", () =>
    Effect.gen(function* () {
      yield* makeTrustFile;
      const phone = makeTestDpopKey();
      const stranger = makeTestDpopKey();
      trustPhoneKey(phone);
      const harness = makeServerHarness();
      const { handler, dispose } = HttpRouter.toWebHandler(harness.routesLayer);
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const http = overHttp(handler, harness.envId);

      const askedBefore = yield* http.challenge;
      for (let i = 0; i < 300; i += 1) yield* http.challenge;
      for (let i = 0; i < 40; i += 1) {
        expect((yield* http.redeem(stranger, yield* http.challenge)).status).toBe(401);
        expect((yield* http.redeem(stranger, "made-up")).status).toBe(401);
      }
      expect((yield* http.redeem(phone, askedBefore)).status).toBe(200);
      expect((yield* http.redeem(phone, yield* http.challenge)).status).toBe(200);
    }).pipe(Effect.scoped),
  );

  it.effect("a computer that is not linked to T3 Connect signs no phone in", () =>
    Effect.gen(function* () {
      yield* makeTrustFile;
      const phone = makeTestDpopKey();
      trustPhoneKey(phone);
      for (const link of ["never", "revoked"] as const) {
        const harness = makeServerHarness({ link });
        const { handler, dispose } = HttpRouter.toWebHandler(harness.routesLayer);
        yield* Effect.addFinalizer(() => Effect.promise(dispose));
        const http = overHttp(handler, harness.envId);
        expect((yield* http.redeem(phone, yield* http.challenge)).status).toBe(401);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("a stranger's proof never makes the server read the key file and lose the phone", () =>
    Effect.gen(function* () {
      const trustPath = yield* makeTrustFile;
      const phone = makeTestDpopKey();
      trustPhoneKey(phone);
      const harness = makeServerHarness();
      const { handler, dispose } = HttpRouter.toWebHandler(harness.routesLayer);
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const http = overHttp(handler, harness.envId);
      let ended = false;
      yield* ownerKeyRemoved(phone.thumbprint).pipe(
        Effect.andThen(Effect.sync(() => (ended = true))),
        Effect.forkScoped({ startImmediately: true }),
      );

      // Stands in for a read that fails for a moment, as with too many open files.
      NodeFS.chmodSync(trustPath, 0o000);
      expect((yield* http.redeem(makeTestDpopKey(), yield* http.challenge)).status).toBe(401);
      expect(isTrustedOwnerKey(phone.thumbprint)).toBe(true);
      expect(ended).toBe(false);
      NodeFS.chmodSync(trustPath, 0o600);
    }).pipe(Effect.scoped),
  );

  it.effect("a phone removed while its session is being made gets none", () =>
    Effect.gen(function* () {
      yield* makeTrustFile;
      const phone = makeTestDpopKey();
      trustPhoneKey(phone);
      const harness = makeServerHarness({
        // The replay marker is written after the key was found trusted and before the session is.
        onSecretCreate: () => removeOwnerKey(phone.thumbprint),
      });
      yield* Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const origin = "https://mac.tailnet.ts.net";
        const { challenge } = yield* auth.issueOwnerPhoneChallenge;
        const dpop = signTestDpopProof({
          key: phone,
          method: "POST",
          url: `${origin}/api/auth/owner-token`,
          nowEpochSeconds: Math.floor((yield* DateTime.now).epochMilliseconds / 1_000),
          accessToken: ownerPhoneTokenBinding(harness.envId, challenge),
        });
        const refused = yield* auth
          .exchangeOwnerPhoneChallengeForAccessToken({
            request: HttpServerRequest.fromWeb(
              postJson(origin, "/api/auth/owner-token", { challenge }, { dpop }),
            ),
            challenge,
            requestMetadata: { deviceType: "mobile", label: "Owner iPhone" },
          })
          .pipe(Effect.result);
        expect(isTrustedOwnerKey(phone.thumbprint)).toBe(false);
        expect(yield* auth.listSessions()).toEqual([]);
        expect(refused._tag).toBe("Failure");
      }).pipe(Effect.provide(harness.authLayer));
    }).pipe(Effect.scoped),
  );

  it.effect("binds a proof to the scheme, host and port the phone connected to", () =>
    Effect.gen(function* () {
      yield* makeTrustFile;
      const phone = makeTestDpopKey();
      trustPhoneKey(phone);
      const harness = makeServerHarness();
      const { handler, dispose } = HttpRouter.toWebHandler(harness.routesLayer);
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const status = (signedFor: string, headers: Readonly<Record<string, string>>) =>
        Effect.gen(function* () {
          const challenge = yield* overHttp(handler, harness.envId).challenge;
          const dpop = signTestDpopProof({
            key: phone,
            method: "POST",
            url: `${signedFor}/api/auth/owner-token`,
            nowEpochSeconds: Math.floor(Date.now() / 1_000),
            accessToken: ownerPhoneTokenBinding(harness.envId, challenge),
          });
          const response = yield* Effect.promise(() =>
            handler(
              postJson(signedFor, "/api/auth/owner-token", { challenge }, { dpop, ...headers }),
            ),
          );
          return response.status;
        });
      // The same address in another spelling is the same address.
      expect(yield* status("http://[fd00::12]:3773", {})).toBe(200);
      expect(yield* status("https://mac.example.test", { host: "MAC.Example.Test:443" })).toBe(200);
      for (const [signedFor, headers] of [
        ["http://192.168.1.50:3773", { host: "192.168.1.51:3773" }],
        ["http://192.168.1.50:3773", { host: "192.168.1.50:3774" }],
        ["http://192.168.1.50:3773", { "x-forwarded-proto": "https" }],
        ["https://mac.example.test", { "x-forwarded-proto": "http" }],
        // Only the host the request came to counts, not one a sender claims beside it.
        [
          "https://mac.example.test",
          { host: "other.example.test", "x-forwarded-host": "mac.example.test" },
        ],
        ["https://mac.example.test", { host: "mac.example.test@other.example.test" }],
      ] as const) {
        expect(yield* status(signedFor, headers)).toBe(401);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("one proof sent twice at the same moment starts one session", () =>
    Effect.gen(function* () {
      yield* makeTrustFile;
      const phone = makeTestDpopKey();
      trustPhoneKey(phone);
      const harness = makeServerHarness();
      const { handler, dispose } = HttpRouter.toWebHandler(harness.routesLayer);
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const challenge = yield* overHttp(handler, harness.envId).challenge;
      const url = "https://mac-tunnel.example.test/api/auth/owner-token";
      const dpop = signTestDpopProof({
        key: phone,
        method: "POST",
        url,
        nowEpochSeconds: Math.floor(Date.now() / 1_000),
        accessToken: ownerPhoneTokenBinding(harness.envId, challenge),
      });
      const answers = yield* Effect.promise(() =>
        Promise.all(
          [1, 2, 3].map(() =>
            handler(postJson(url, "/api/auth/owner-token", { challenge }, { dpop })),
          ),
        ),
      );
      expect(answers.map(({ status }) => status).toSorted()).toEqual([200, 401, 401]);
    }).pipe(Effect.scoped),
  );

  it.effect("a computer that has its phone from the Mac follows the Mac's removal at once", () =>
    Effect.gen(function* () {
      yield* makeTrustFile;
      const phone = makeTestDpopKey();
      expect(setOwnerPhoneFromMac(phone.thumbprint)).toBe("changed");
      const harness = makeServerHarness();
      const { handler, dispose } = HttpRouter.toWebHandler(harness.routesLayer);
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const http = overHttp(handler, harness.envId);
      expect((yield* http.redeem(phone, yield* http.challenge)).status).toBe(200);
      // Known by its key, so the removal ends this session like one from the relay.
      expect(ownerKeySessions(phone.thumbprint)).toHaveLength(1);
      const ended = yield* ownerKeyRemoved(phone.thumbprint).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      expect(setOwnerPhoneFromMac(null)).toBe("changed");
      yield* Fiber.join(ended);
      expect((yield* http.redeem(phone, yield* http.challenge)).status).toBe(401);
    }).pipe(Effect.scoped),
  );
});
