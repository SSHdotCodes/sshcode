import {
  AuthAdministrativeScopes,
  AuthStandardClientScopes,
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts";
import {
  RelayAuthInvalidError,
  RelayEnvironmentConnectNotAuthorizedError,
  RelayEnvironmentConnectScope,
  type RelayEnvironmentConnectResponse,
} from "@t3tools/contracts/relay";
import { ownerPhoneTokenBinding } from "@t3tools/shared/dpopCommon";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { layerRecentEnvironmentDescriptors } from "../environment/descriptor.ts";
import * as ConnectionResolver from "../connection/resolver.ts";
import { ConnectionCredentialStore } from "../connection/credentialStore.ts";
import { ConnectionProfileStore } from "../connection/profileStore.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  RelayConnectionTarget,
} from "../connection/model.ts";
import { DPOP_UNKNOWN_HINT } from "../relay/errorPresentation.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import * as RpcHttp from "../rpc/http.ts";
import { WebSocketUpgradeHeaders } from "../rpc/session.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import { ConnectionTargetStore } from "../platform/persistence.ts";
import * as RemoteEnvironmentAuthorization from "./service.ts";
import * as TokenStore from "./tokenStore.ts";
import { ConnectionTimings, MOBILE_CONNECTION_TIMINGS } from "../connection/timings.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const ENDPOINT = {
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
  providerKind: "cloudflare_tunnel" as const,
};
const DESCRIPTOR = {
  environmentId: ENVIRONMENT_ID,
  label: "Remote environment",
  platform: {
    os: "linux",
    arch: "x64",
  },
  serverVersion: "0.0.0-test",
  capabilities: {
    repositoryIdentity: true,
  },
};
const BOOTSTRAP: RelayEnvironmentConnectResponse = {
  environmentId: ENVIRONMENT_ID,
  endpoint: ENDPOINT,
  credential: "relay-bootstrap",
  expiresAt: "2026-06-06T01:00:00.000Z",
};

type RecordedResponse = Response | ((init: RequestInit) => Response | Promise<Response>);

function recordedFetch(
  responses: ReadonlyArray<RecordedResponse>,
  answer?: (url: string) => Response | Promise<Response>,
) {
  const calls: Array<readonly [RequestInfo | URL, RequestInit]> = [];
  let responseIndex = 0;
  const fetchFn = ((input, init) => {
    calls.push([input, init ?? {}]);
    if (answer !== undefined) return Promise.resolve(answer(String(input)));
    const response = responses[responseIndex++];
    return response === undefined
      ? Promise.reject(new Error(`Unexpected fetch call to ${String(input)}`))
      : Promise.resolve(typeof response === "function" ? response(init ?? {}) : response);
  }) satisfies typeof fetch;
  return { calls, fetchFn };
}

const websocketTicket = (ticket: string) =>
  Response.json({
    ticket,
    expiresAt: "2026-06-06T01:00:00.000Z",
  });

const accessToken = (token: string, scope = AuthStandardClientScopes.join(" ")) =>
  Response.json({
    access_token: token,
    issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
    token_type: "DPoP",
    expires_in: 3_600,
    scope,
  });

const authInvalid = () =>
  Response.json(
    {
      _tag: "EnvironmentAuthInvalidError",
      code: "auth_invalid",
      reason: "invalid_credential",
      traceId: "trace-auth-invalid",
    },
    { status: 401 },
  );

const persistedToken = (
  input: {
    readonly environmentId?: EnvironmentId;
    readonly accessToken?: string;
    readonly expiresAtEpochMs?: number;
    readonly dpopThumbprint?: string;
  } = {},
) =>
  new TokenStore.RemoteDpopAccessToken({
    environmentId: input.environmentId ?? ENVIRONMENT_ID,
    accountId: "account-1",
    label: DESCRIPTOR.label,
    endpoint: ENDPOINT,
    accessToken: input.accessToken ?? "cached-access-token",
    expiresAtEpochMs: input.expiresAtEpochMs ?? Number.MAX_SAFE_INTEGER,
    dpopThumbprint: input.dpopThumbprint ?? "thumbprint-1",
  });

const makeHarness = Effect.fn("TestRemoteAuthorization.makeHarness")(function* (input: {
  readonly initialToken?: TokenStore.RemoteDpopAccessToken;
  readonly sharedRefusals?: Ref.Ref<Map<EnvironmentId, TokenStore.RelayDirectSignInRefusal>>;
  readonly responses?: ReadonlyArray<RecordedResponse>;
  /** Answers by address instead of in order, for requests that run side by side. */
  readonly answer?: (url: string) => Response | Promise<Response>;
  readonly surface?: "web" | "desktop" | "mobile";
  readonly bootstrap?: RelayEnvironmentConnectResponse;
  readonly beforeBootstrap?: Effect.Effect<void, ManagedRelay.ManagedRelayClientError>;
  readonly beforePut?: Effect.Effect<void>;
  readonly clerkToken?: ClientCapabilities.CloudSession["Service"]["clerkToken"];
  readonly upgradeHeaders?: boolean;
}) {
  const tokens = yield* Ref.make(
    new Map(
      input.initialToken === undefined
        ? []
        : [[input.initialToken.environmentId, input.initialToken]],
    ),
  );
  const refusals =
    input.sharedRefusals ??
    (yield* Ref.make(new Map<EnvironmentId, TokenStore.RelayDirectSignInRefusal>()));
  const bootstrapCalls = yield* Ref.make(0);
  const relayInputs = yield* Ref.make<
    ReadonlyArray<Parameters<ManagedRelay.ManagedRelayClient["Service"]["connectEnvironment"]>[0]>
  >([]);
  const session = yield* Ref.make<Option.Option<ClientCapabilities.CloudSessionIdentity>>(
    Option.some({ accountId: "account-1" }),
  );
  const thumbprint = yield* Ref.make("thumbprint-1");
  const tokenReads = yield* Queue.unbounded<EnvironmentId>();
  const proofInputs = yield* Ref.make<
    ReadonlyArray<{
      readonly method: string;
      readonly url: string;
      readonly accessToken?: string;
    }>
  >([]);
  const fetch = recordedFetch(input.responses ?? [], input.answer);

  const tokenStore = TokenStore.RemoteDpopAccessTokenStore.of({
    get: (environmentId) =>
      Ref.get(tokens).pipe(
        Effect.map((current) => Option.fromUndefinedOr(current.get(environmentId))),
        Effect.tap(() => Queue.offer(tokenReads, environmentId)),
      ),
    put: (token) =>
      (input.beforePut ?? Effect.void).pipe(
        Effect.andThen(
          Ref.update(tokens, (current) => {
            const next = new Map(current);
            next.set(token.environmentId, token);
            return next;
          }),
        ),
      ),
    remove: (environmentId) =>
      Ref.update(tokens, (current) => {
        const next = new Map(current);
        next.delete(environmentId);
        return next;
      }),
    getRelayRefusal: (environmentId) =>
      Ref.get(refusals).pipe(
        Effect.map((current) => Option.fromUndefinedOr(current.get(environmentId))),
      ),
    putRelayRefusal: (refusal) =>
      Ref.update(refusals, (current) => {
        const next = new Map(current);
        next.set(refusal.environmentId, refusal);
        return next;
      }),
    removeRelayRefusal: (environmentId) =>
      Ref.update(refusals, (current) => {
        const next = new Map(current);
        next.delete(environmentId);
        return next;
      }),
  });
  const signer = ManagedRelay.ManagedRelayDpopSigner.of({
    thumbprint: Ref.get(thumbprint),
    createProof: (proofInput) =>
      Ref.update(proofInputs, (current) => [...current, proofInput]).pipe(
        Effect.as(`proof:${proofInput.url}`),
      ),
  });
  const unexpected = () => Effect.die("Unexpected relay request");
  const relay = ManagedRelay.ManagedRelayClient.of({
    relayUrl: "https://relay.example.test",
    listEnvironments: unexpected,
    listDevices: unexpected,
    createEnvironmentLinkChallenge: unexpected,
    linkEnvironment: unexpected,
    unlinkEnvironment: unexpected,
    getEnvironmentStatus: unexpected,
    connectEnvironment: (request) =>
      Effect.gen(function* () {
        yield* Ref.update(bootstrapCalls, (count) => count + 1);
        yield* Ref.update(relayInputs, (current) => [...current, request]);
        yield* input.beforeBootstrap ?? Effect.void;
        return input.bootstrap ?? BOOTSTRAP;
      }),
    registerDevice: unexpected,
    unregisterDevice: unexpected,
    registerLiveActivity: unexpected,
    getAgentActivitySnapshot: unexpected,
    resetTokenCache: Effect.void,
  });
  const layer = RemoteEnvironmentAuthorization.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        RpcHttp.layerRemoteHttpClient(fetch.fetchFn),
        Layer.succeed(WebSocketUpgradeHeaders, input.upgradeHeaders ?? false),
        Layer.succeed(ManagedRelay.ManagedRelayDpopSigner, signer),
        Layer.succeed(ManagedRelay.ManagedRelayClient, relay),
        Layer.succeed(ClientCapabilities.CloudSession, {
          identity: Ref.get(session),
          clerkToken: input.clerkToken ?? Effect.succeed("clerk-session"),
        }),
        Layer.succeed(ClientCapabilities.RelayDeviceIdentity, {
          deviceId: Effect.succeedSome("device-1"),
        }),
        Layer.succeed(TokenStore.RemoteDpopAccessTokenStore, tokenStore),
        Layer.succeed(
          ClientCapabilities.ClientPresentation,
          ClientCapabilities.ClientPresentation.of({
            metadata: {
              label: "SSHCode Test",
              deviceType: "mobile",
              os: "test",
              ...(input.surface === undefined ? {} : { surface: input.surface }),
            },
          }),
        ),
      ),
    ),
  );
  return {
    layer,
    tokens,
    refusals,
    bootstrapCalls,
    proofInputs,
    fetch,
    relayInputs,
    session,
    thumbprint,
    tokenReads,
  };
});

describe("RemoteEnvironmentAuthorization", () => {
  it.effect("reuses a validated bearer descriptor while issuing fresh websocket tickets", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        responses: [
          Response.json(DESCRIPTOR),
          websocketTicket("first-ticket"),
          websocketTicket("second-ticket"),
        ],
      });

      const [first, second] = yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        const authorize = () =>
          remote.authorizeBearer({
            expectedEnvironmentId: ENVIRONMENT_ID,
            httpBaseUrl: ENDPOINT.httpBaseUrl,
            wsBaseUrl: ENDPOINT.wsBaseUrl,
            bearerToken: "bearer-token",
            connectionMethod: "direct",
          });
        return [yield* authorize(), yield* authorize()] as const;
      }).pipe(Effect.provide(harness.layer));

      expect(first.socketUrl).toContain("wsTicket=first-ticket");
      expect(second.socketUrl).toContain("wsTicket=second-ticket");
      expect(
        harness.fetch.calls.filter(([url]) => String(url).endsWith("/.well-known/t3/environment")),
      ).toHaveLength(1);
      expect(
        harness.fetch.calls.filter(([url]) =>
          String(url).endsWith("/api/auth/websocket-ticket/rpc"),
        ),
      ).toHaveLength(2);
    }),
  );

  it.effect("revalidates a bearer descriptor after the cache expires", () =>
    Effect.gen(function* () {
      const reassignedEnvironmentId = EnvironmentId.make("environment-2");
      const harness = yield* makeHarness({
        responses: [
          Response.json(DESCRIPTOR),
          websocketTicket("first-ticket"),
          Response.json({
            ...DESCRIPTOR,
            environmentId: reassignedEnvironmentId,
          }),
        ],
      });

      const failure = yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        const authorize = () =>
          remote.authorizeBearer({
            expectedEnvironmentId: ENVIRONMENT_ID,
            httpBaseUrl: ENDPOINT.httpBaseUrl,
            wsBaseUrl: ENDPOINT.wsBaseUrl,
            bearerToken: "bearer-token",
            connectionMethod: "direct",
          });

        yield* authorize();
        yield* TestClock.adjust("10 seconds");
        return yield* authorize().pipe(Effect.flip);
      }).pipe(Effect.provide(Layer.merge(harness.layer, TestClock.layer())));

      expect(failure).toEqual(
        expect.objectContaining({
          _tag: "ConnectionBlockedError",
          reason: "configuration",
          detail:
            "Another computer answers at this address. If you set SSHCode up anew on it, pair with it again.",
        }),
      );
      expect(
        harness.fetch.calls.filter(([url]) => String(url).endsWith("/.well-known/t3/environment")),
      ).toHaveLength(2);
    }),
  );

  it.effect("reuses a same-account persisted environment token without contacting the relay", () =>
    Effect.gen(function* () {
      const cached = new TokenStore.RemoteDpopAccessToken({
        environmentId: ENVIRONMENT_ID,
        accountId: "account-1",
        label: DESCRIPTOR.label,
        endpoint: ENDPOINT,
        accessToken: "cached-access-token",
        expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
        dpopThumbprint: "thumbprint-1",
      });
      const harness = yield* makeHarness({
        initialToken: cached,
        responses: [websocketTicket("cached-ticket")],
      });

      const authorized = yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        return yield* remote.authorizeDpop({
          expectedEnvironmentId: ENVIRONMENT_ID,
        });
      }).pipe(Effect.provide(harness.layer));

      expect(authorized.socketUrl).toContain("wsTicket=cached-ticket");
      expect(authorized.socketUrl).toContain("connectionMethod=relay");
      expect(yield* Ref.get(harness.bootstrapCalls)).toBe(0);
      expect(harness.fetch.calls).toHaveLength(1);
      expect(String(harness.fetch.calls[0]?.[0])).toBe(
        "https://environment.example.test/api/auth/websocket-ticket/rpc",
      );
    }),
  );

  it.effect("uses the T3 Connect token on a learned direct address without the relay", () =>
    Effect.gen(function* () {
      const cached = new TokenStore.RemoteDpopAccessToken({
        environmentId: ENVIRONMENT_ID,
        accountId: "account-1",
        label: DESCRIPTOR.label,
        endpoint: ENDPOINT,
        accessToken: "cached-access-token",
        expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
        dpopThumbprint: "thumbprint-1",
      });
      const harness = yield* makeHarness({
        initialToken: cached,
        responses: [Response.json(DESCRIPTOR), websocketTicket("lan-ticket")],
      });

      const authorized = yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        return yield* remote.authorizeDpop({
          expectedEnvironmentId: ENVIRONMENT_ID,
          directEndpoint: {
            httpBaseUrl: "http://192.168.1.10:3773/",
            wsBaseUrl: "ws://192.168.1.10:3773/",
          },
        });
      }).pipe(Effect.provide(harness.layer));

      expect(authorized.httpBaseUrl).toBe("http://192.168.1.10:3773/");
      expect(authorized.socketUrl).toMatch(/^ws:\/\/192\.168\.1\.10:3773\/ws\?/);
      expect(yield* Ref.get(harness.bootstrapCalls)).toBe(0);
      expect(harness.fetch.calls.map(([url]) => String(url))).toEqual([
        "http://192.168.1.10:3773/.well-known/t3/environment",
        "http://192.168.1.10:3773/api/auth/websocket-ticket/rpc",
      ]);
    }),
  );

  it.effect("sends no token to a direct address that answers as another machine", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        initialToken: persistedToken({ accessToken: "cached-access-token" }),
        responses: [
          Response.json({ ...DESCRIPTOR, environmentId: EnvironmentId.make("someone-else") }),
        ],
      });

      const error = yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        return yield* remote
          .authorizeDpop({
            expectedEnvironmentId: ENVIRONMENT_ID,
            directEndpoint: {
              httpBaseUrl: "http://192.168.1.10:3773/",
              wsBaseUrl: "ws://192.168.1.10:3773/",
            },
          })
          .pipe(Effect.flip);
      }).pipe(Effect.provide(harness.layer));

      expect(error).toMatchObject({ _tag: "ConnectionBlockedError", reason: "configuration" });
      expect(harness.fetch.calls.map(([url]) => String(url))).toEqual([
        "http://192.168.1.10:3773/.well-known/t3/environment",
      ]);
      // The token stays saved for the T3 Connect route.
      expect((yield* Ref.get(harness.tokens)).get(ENVIRONMENT_ID)?.accessToken).toBe(
        "cached-access-token",
      );
    }),
  );

  it.effect("replaces a token a learned direct address rejects", () =>
    Effect.gen(function* () {
      const cached = new TokenStore.RemoteDpopAccessToken({
        environmentId: ENVIRONMENT_ID,
        accountId: "account-1",
        label: DESCRIPTOR.label,
        endpoint: ENDPOINT,
        accessToken: "revoked-access-token",
        expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
        dpopThumbprint: "thumbprint-1",
      });
      const harness = yield* makeHarness({
        initialToken: cached,
        responses: [
          Response.json(DESCRIPTOR),
          authInvalid(),
          Response.json(DESCRIPTOR),
          accessToken("replacement-access-token"),
          websocketTicket("lan-ticket"),
        ],
      });

      const authorized = yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        return yield* remote.authorizeDpop({
          expectedEnvironmentId: ENVIRONMENT_ID,
          directEndpoint: {
            httpBaseUrl: "http://192.168.1.10:3773/",
            wsBaseUrl: "ws://192.168.1.10:3773/",
          },
        });
      }).pipe(Effect.provide(harness.layer));

      expect(authorized.socketUrl).toContain("wsTicket=lan-ticket");
      expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
      expect((yield* Ref.get(harness.tokens)).get(ENVIRONMENT_ID)?.accessToken).toBe(
        "replacement-access-token",
      );
    }),
  );

  it.effect.each([40, 150, 600])(
    "prepares a renewed relay route in four round trips at %i ms RTT",
    (rtt) =>
      Effect.gen(function* () {
        // Release each simulated response after one virtual round trip. The same
        // queue also signals completion so an extra request is measured.
        const responses = yield* Queue.unbounded<(() => void) | "ready">();
        const reply = <A>(value: A) =>
          new Promise<A>((resolve) => {
            Queue.offerUnsafe(responses, () => resolve(value));
          });
        const descriptor = () =>
          Response.json({
            ...DESCRIPTOR,
            orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          });
        const harness = yield* makeHarness({
          beforeBootstrap: Effect.promise(() => reply(undefined)),
          responses: [
            descriptor(),
            accessToken("fresh"),
            websocketTicket("fresh"),
            descriptor(),
          ].map((response) => () => reply(response)),
        });
        const start = yield* Clock.currentTimeMillis;
        const prepare = yield* Effect.gen(function* () {
          const resolver = yield* ConnectionResolver.make;
          yield* resolver.prepare({
            enabled: true,
            profile: Option.none(),
            target: new RelayConnectionTarget({ environmentId: ENVIRONMENT_ID, label: "Desk" }),
          });
          const elapsed = (yield* Clock.currentTimeMillis) - start;
          yield* Queue.offer(responses, "ready");
          return elapsed;
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              harness.layer,
              RpcHttp.layerRemoteHttpClient(harness.fetch.fetchFn),
              Layer.mock(ClientCapabilities.PrimaryEnvironmentAuth)({}),
              Layer.succeed(ClientCapabilities.ClientPresentation, { metadata: {} }),
              Layer.mock(ConnectionProfileStore)({}),
              Layer.mock(ConnectionCredentialStore)({}),
              Layer.mock(ClientCapabilities.SshEnvironmentGateway)({}),
            ).pipe(Layer.provideMerge(layerRecentEnvironmentDescriptors)),
          ),
          Effect.forkChild({ startImmediately: true }),
        );
        for (;;) {
          const release = yield* Queue.take(responses);
          if (release === "ready") break;
          yield* TestClock.adjust(rtt);
          release();
        }
        expect(yield* Fiber.join(prepare)).toBe(4 * rtt);
        expect(harness.fetch.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
          "/.well-known/t3/environment",
          "/oauth/token",
          "/api/auth/websocket-ticket/rpc",
        ]);
      }),
  );

  it.effect("refreshes and persists an expired environment token", () =>
    Effect.gen(function* () {
      const expired = new TokenStore.RemoteDpopAccessToken({
        environmentId: ENVIRONMENT_ID,
        accountId: "account-1",
        label: DESCRIPTOR.label,
        endpoint: ENDPOINT,
        accessToken: "expired-access-token",
        expiresAtEpochMs: 0,
        dpopThumbprint: "thumbprint-1",
      });
      const harness = yield* makeHarness({
        initialToken: expired,
        responses: [
          Response.json(DESCRIPTOR),
          accessToken("fresh-access-token"),
          websocketTicket("fresh-ticket"),
        ],
      });

      const authorized = yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        return yield* remote.authorizeDpop({
          expectedEnvironmentId: ENVIRONMENT_ID,
        });
      }).pipe(Effect.provide(harness.layer));

      expect(authorized.socketUrl).toContain("wsTicket=fresh-ticket");
      expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
      expect((yield* Ref.get(harness.tokens)).get(ENVIRONMENT_ID)).toEqual(
        expect.objectContaining({
          accessToken: "fresh-access-token",
          dpopThumbprint: "thumbprint-1",
        }),
      );
      expect(harness.fetch.calls).toHaveLength(3);
    }),
  );

  it.effect.each([
    { name: "read-only", grantScopes: ["orchestration:read"] },
    { name: "administrative", grantScopes: AuthAdministrativeScopes },
  ] as const)(
    "inherits $name pairing grant scopes for websocket authorization and HTTP renewal",
    ({ grantScopes }) =>
      Effect.gen(function* () {
        const grantedScope = grantScopes.join(" ");
        let exchangeCount = 0;
        const tokenFields = (init: RequestInit) =>
          new URLSearchParams(
            init.body instanceof Uint8Array
              ? new TextDecoder().decode(init.body)
              : String(init.body),
          );
        const exchangeGrant = (init: RequestInit) => {
          const fields = tokenFields(init);
          expect(fields.get("scope")).toBeNull();
          const scope = fields.get("scope") ?? grantedScope;
          const scopes = scope.split(" ");
          if (scopes.some((requested) => !grantScopes.some((grant) => grant === requested))) {
            return authInvalid();
          }
          return accessToken(`access-token:${++exchangeCount}:${scopes.join(",")}`, scope);
        };
        const harness = yield* makeHarness({
          responses: [
            Response.json(DESCRIPTOR),
            exchangeGrant,
            websocketTicket("granted-ticket"),
            Response.json(DESCRIPTOR),
            exchangeGrant,
          ],
        });

        const [authorized, refreshed] = yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          const first = yield* remote.authorizeDpop({
            expectedEnvironmentId: ENVIRONMENT_ID,
          });
          yield* TestClock.adjust("1 hour");
          const refreshed = yield* remote.authorizeDpopHttp({
            expectedEnvironmentId: ENVIRONMENT_ID,
          });
          return [first, refreshed] as const;
        }).pipe(Effect.provide(Layer.merge(harness.layer, TestClock.layer())));

        expect(authorized.socketUrl).toContain("wsTicket=granted-ticket");
        expect(authorized.httpAuthorization).toMatchObject({
          _tag: "Dpop",
          accessToken: `access-token:1:${grantScopes.join(",")}`,
        });
        expect(refreshed.httpAuthorization).toMatchObject({
          _tag: "Dpop",
          accessToken: `access-token:2:${grantScopes.join(",")}`,
        });
        expect((yield* Ref.get(harness.tokens)).get(ENVIRONMENT_ID)).toMatchObject({
          accessToken: `access-token:2:${grantScopes.join(",")}`,
          dpopThumbprint: "thumbprint-1",
        });
        expect(yield* Ref.get(harness.bootstrapCalls)).toBe(2);
        const exchanges = harness.fetch.calls.filter(([url]) =>
          String(url).endsWith("/oauth/token"),
        );
        expect(exchanges).toHaveLength(2);
        for (const [, init] of exchanges) {
          expect(Object.fromEntries(tokenFields(init))).toMatchObject({
            subject_token: BOOTSTRAP.credential,
            client_label: "SSHCode Test",
            client_device_type: "mobile",
            client_os: "test",
          });
        }
      }),
  );

  it.effect("renews a live socket's token in the minute before each expiry", () =>
    Effect.gen(function* () {
      const puts = yield* Queue.unbounded<void>();
      const relayBlips = yield* Ref.make(1);
      const harness = yield* makeHarness({
        beforeBootstrap: Ref.getAndUpdate(relayBlips, (count) => count - 1).pipe(
          Effect.flatMap((count) =>
            count > 0
              ? Effect.fail(
                  new ManagedRelay.ManagedRelayRequestTimeoutError({
                    activity: "Relay environment connection",
                    timeoutMs: 30_000,
                    traceId: null,
                  }),
                )
              : Effect.void,
          ),
        ),
        initialToken: persistedToken({ expiresAtEpochMs: 3_600_000 }),
        responses: [
          // First try hits a relay blip; direct fallback probes an older server (404), then
          // the 5 s retry succeeds through the relay.
          new Response("not found", { status: 404 }),
          Response.json(DESCRIPTOR),
          accessToken("renewed-1"),
          Response.json(DESCRIPTOR),
          accessToken("renewed-2"),
        ],
        beforePut: Queue.offer(puts, undefined).pipe(Effect.asVoid),
      });

      yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        yield* remote
          .renewDpopBeforeExpiry({
            expectedEnvironmentId: ENVIRONMENT_ID,
            expiresAtEpochMs: 3_600_000,
          })
          .pipe(Effect.forkScoped);
        yield* TestClock.adjust(3_540_000 - 1);
        expect(yield* Ref.get(harness.bootstrapCalls)).toBe(0);
        // The first try hits a relay blip, and the retry 5 s later succeeds.
        yield* TestClock.adjust(1);
        expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
        yield* TestClock.adjust(5_000);
        yield* Queue.take(puts);
        // Renewed at 0:59:05, so the next renewal is at 1:58:05.
        yield* TestClock.adjust(7_085_000 - 3_545_000 - 1);
        expect(yield* Ref.get(harness.bootstrapCalls)).toBe(2);
        yield* TestClock.adjust(1);
        yield* Queue.take(puts);
        expect(yield* Ref.get(harness.bootstrapCalls)).toBe(3);
      }).pipe(Effect.scoped, Effect.provide(Layer.merge(harness.layer, TestClock.layer())));
    }),
  );

  it.effect("evicts an auth-invalid cached token and obtains a fresh bootstrap", () =>
    Effect.gen(function* () {
      const cached = new TokenStore.RemoteDpopAccessToken({
        environmentId: ENVIRONMENT_ID,
        accountId: "account-1",
        label: DESCRIPTOR.label,
        endpoint: ENDPOINT,
        accessToken: "invalid-access-token",
        expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
        dpopThumbprint: "thumbprint-1",
      });
      const harness = yield* makeHarness({
        initialToken: cached,
        responses: [
          authInvalid(),
          Response.json(DESCRIPTOR),
          accessToken("replacement-access-token"),
          websocketTicket("replacement-ticket"),
        ],
      });

      const authorized = yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        return yield* remote.authorizeDpop({
          expectedEnvironmentId: ENVIRONMENT_ID,
        });
      }).pipe(Effect.provide(harness.layer));

      expect(authorized.socketUrl).toContain("wsTicket=replacement-ticket");
      expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
      expect((yield* Ref.get(harness.tokens)).get(ENVIRONMENT_ID)).toEqual(
        expect.objectContaining({
          accessToken: "replacement-access-token",
        }),
      );
      expect(harness.fetch.calls).toHaveLength(4);
    }),
  );

  it.effect("presents clock skew as one possible cause for a generic DPoP rejection", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        responses: [Response.json(DESCRIPTOR), authInvalid()],
      });

      const failure = yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        return yield* remote.authorizeDpop({
          expectedEnvironmentId: ENVIRONMENT_ID,
        });
      }).pipe(Effect.provide(harness.layer), Effect.flip);

      expect(failure).toMatchObject({
        _tag: "ConnectionBlockedError",
        reason: "authentication",
        detail: `The sign-in to this computer is no longer valid. ${DPOP_UNKNOWN_HINT}`,
        traceId: "trace-auth-invalid",
      });
    }),
  );

  it.effect("keeps a newly issued token if the ticket transport fails", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        responses: [
          Response.json(DESCRIPTOR),
          accessToken("fresh-token"),
          () => {
            throw new TypeError("Network unavailable");
          },
        ],
      });
      const result = yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        return yield* remote.authorizeDpop({ expectedEnvironmentId: ENVIRONMENT_ID });
      }).pipe(Effect.provide(harness.layer), Effect.result);
      expect(result._tag).toBe("Failure");
      expect((yield* Ref.get(harness.tokens)).get(ENVIRONMENT_ID)?.accessToken).toBe("fresh-token");
    }),
  );

  it.effect("keeps a cached relay credential when a ticket takes longer than three seconds", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const bytes = new TextEncoder().encode(
        JSON.stringify({ ticket: "slow-ticket", expiresAt: "2026-06-06T01:00:00.000Z" }),
      );
      const body = yield* Stream.toReadableStreamEffect(
        Stream.fromEffect(
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.sleep("5 seconds")),
            Effect.as(bytes),
          ),
        ),
      );
      const harness = yield* makeHarness({
        initialToken: persistedToken(),
        responses: [new Response(body)],
      });
      const result = yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        return yield* remote.authorizeDpop({ expectedEnvironmentId: ENVIRONMENT_ID });
      }).pipe(
        Effect.provide(harness.layer),
        Effect.provideService(ConnectionTimings, MOBILE_CONNECTION_TIMINGS),
        Effect.result,
        Effect.forkChild,
      );
      yield* Deferred.await(started);
      yield* TestClock.adjust("6 seconds");
      expect(yield* Fiber.join(result)).toMatchObject({
        _tag: "Success",
        success: { socketUrl: expect.stringContaining("wsTicket=slow-ticket") },
      });
      expect(yield* Ref.get(harness.bootstrapCalls)).toBe(0);
      expect((yield* Ref.get(harness.tokens)).get(ENVIRONMENT_ID)?.accessToken).toBe(
        "cached-access-token",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("refreshes a cached endpoint after its first transient failure", () =>
    Effect.gen(function* () {
      const cached = new TokenStore.RemoteDpopAccessToken({
        environmentId: ENVIRONMENT_ID,
        accountId: "account-1",
        label: DESCRIPTOR.label,
        endpoint: ENDPOINT,
        accessToken: "cached-access-token",
        expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
        dpopThumbprint: "thumbprint-1",
      });
      const harness = yield* makeHarness({
        initialToken: cached,
        responses: [
          new Response("endpoint unavailable", { status: 503 }),
          Response.json(DESCRIPTOR),
          accessToken("replacement-access-token"),
          websocketTicket("replacement-ticket"),
        ],
      });

      const authorized = yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        return yield* remote.authorizeDpop({
          expectedEnvironmentId: ENVIRONMENT_ID,
        });
      }).pipe(Effect.provide(harness.layer));

      expect(authorized.socketUrl).toContain("wsTicket=replacement-ticket");
      expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
      expect((yield* Ref.get(harness.tokens)).get(ENVIRONMENT_ID)).toEqual(
        expect.objectContaining({
          accessToken: "replacement-access-token",
        }),
      );
      expect(harness.fetch.calls).toHaveLength(4);
    }),
  );

  it.effect("removes a newly refreshed token when websocket ticket authorization fails", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        responses: [
          Response.json(DESCRIPTOR),
          accessToken("unusable-access-token"),
          new Response("endpoint unavailable", { status: 503 }),
        ],
      });

      yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        return yield* remote.authorizeDpop({
          expectedEnvironmentId: ENVIRONMENT_ID,
        });
      }).pipe(Effect.provide(harness.layer), Effect.flip);

      expect((yield* Ref.get(harness.tokens)).has(ENVIRONMENT_ID)).toBe(false);
      expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
      expect(harness.fetch.calls).toHaveLength(3);
    }),
  );

  it.effect("uses the current cached HTTP token without a relay request or websocket ticket", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ initialToken: persistedToken(), responses: [] });
      const authorized = yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        return yield* remote.authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID });
      }).pipe(Effect.provide(harness.layer));

      expect(authorized).toEqual({
        environmentId: ENVIRONMENT_ID,
        label: DESCRIPTOR.label,
        httpBaseUrl: ENDPOINT.httpBaseUrl,
        httpAuthorization: {
          _tag: "Dpop",
          accessToken: "cached-access-token",
          expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
        },
      });
      expect(harness.fetch.calls).toHaveLength(0);
      expect(yield* Ref.get(harness.bootstrapCalls)).toBe(0);
      expect(yield* Ref.get(harness.proofInputs)).toEqual([]);
    }),
  );

  it.effect(
    "renews HTTP credentials near expiry through the current cloud account and device",
    () =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const harness = yield* makeHarness({
          initialToken: persistedToken({ expiresAtEpochMs: now + 61_000 }),
          responses: [Response.json(DESCRIPTOR), accessToken("fresh-access-token")],
        });
        yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          const before = yield* remote.authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID });
          expect(before.httpAuthorization.accessToken).toBe("cached-access-token");
          yield* TestClock.adjust("1 second");
          const after = yield* remote.authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID });
          expect(after.httpAuthorization.accessToken).toBe("fresh-access-token");
          expect(after.httpAuthorization.expiresAtEpochMs).toBe(now + 3_601_000);
        }).pipe(Effect.provide(harness.layer));

        expect(yield* Ref.get(harness.relayInputs)).toEqual([
          {
            environmentId: ENVIRONMENT_ID,
            clerkToken: "clerk-session",
            scopes: [RelayEnvironmentConnectScope],
            deviceId: "device-1",
          },
        ]);
        expect(harness.fetch.calls.map(([url]) => String(url))).toEqual([
          `${ENDPOINT.httpBaseUrl}/.well-known/t3/environment`,
          `${ENDPOINT.httpBaseUrl}/oauth/token`,
        ]);
        expect(yield* Ref.get(harness.proofInputs)).toEqual([
          {
            method: "POST",
            url: `${ENDPOINT.httpBaseUrl}/oauth/token`,
          },
        ]);
      }),
  );

  it.effect("does not evict a replacement token when a late request rejects the old one", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        initialToken: persistedToken(),
        responses: [Response.json(DESCRIPTOR), accessToken("replacement-token")],
      });
      yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        const initial = yield* remote.authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID });
        const retry = {
          expectedEnvironmentId: ENVIRONMENT_ID,
          rejectedAccessToken: initial.httpAuthorization.accessToken,
        };
        const first = yield* remote.authorizeDpopHttp(retry);
        const late = yield* remote.authorizeDpopHttp(retry);
        expect(first.httpAuthorization.accessToken).toBe("replacement-token");
        expect(late).toEqual(first);
      }).pipe(Effect.provide(harness.layer));

      expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
      expect(harness.fetch.calls).toHaveLength(2);
      expect((yield* Ref.get(harness.tokens)).get(ENVIRONMENT_ID)?.accessToken).toBe(
        "replacement-token",
      );
    }),
  );

  it.effect("shares one in-flight renewal between concurrent HTTP requests", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        initialToken: persistedToken({ expiresAtEpochMs: 0 }),
        beforeBootstrap: Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        ),
        responses: [Response.json(DESCRIPTOR), accessToken("shared-token")],
      });
      yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        const requests = yield* Effect.all(
          Array.from({ length: 6 }, () =>
            remote.authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID }),
          ),
          { concurrency: "unbounded" },
        ).pipe(Effect.forkChild);
        yield* Queue.takeN(harness.tokenReads, 6);
        yield* Deferred.await(started);
        expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
        yield* Deferred.succeed(release, undefined);
        const results = yield* Fiber.join(requests);
        expect(results.map((result) => result.httpAuthorization.accessToken)).toEqual(
          Array(6).fill("shared-token"),
        );
      }).pipe(Effect.provide(harness.layer));

      expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
      expect(harness.fetch.calls).toHaveLength(2);
    }),
  );

  it.effect(
    "shares a failed renewal and allows a later attempt instead of caching its failure",
    () =>
      Effect.gen(function* () {
        const release = yield* Deferred.make<void, ManagedRelay.ManagedRelayClientError>();
        const failure = new ManagedRelay.ManagedRelayRequestTimeoutError({
          activity: "Relay environment connection",
          timeoutMs: ManagedRelay.MANAGED_RELAY_REQUEST_TIMEOUT_MS,
          traceId: null,
        });
        const harness = yield* makeHarness({
          responses: [],
          beforeBootstrap: Deferred.await(release),
        });
        yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          const requests = yield* Effect.all(
            Array.from({ length: 6 }, () =>
              remote.authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID }).pipe(Effect.flip),
            ),
            { concurrency: "unbounded" },
          ).pipe(Effect.forkChild);
          yield* Queue.takeN(harness.tokenReads, 6);
          yield* Deferred.fail(release, failure);
          const failures = yield* Fiber.join(requests);
          expect(failures).toEqual(
            Array(6).fill(
              expect.objectContaining({
                _tag: "ConnectionTransientError",
                reason: "timeout",
              }),
            ),
          );
          expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
          yield* remote
            .authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID })
            .pipe(Effect.flip);
          expect(yield* Ref.get(harness.bootstrapCalls)).toBe(2);
        }).pipe(Effect.provide(harness.layer));
        expect(harness.fetch.calls).toHaveLength(0);
      }),
  );

  it.effect("does not block another environment behind a pending renewal", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const otherEnvironmentId = EnvironmentId.make("environment-2");
      const harness = yield* makeHarness({
        initialToken: persistedToken({
          environmentId: otherEnvironmentId,
          accessToken: "other-token",
        }),
        beforeBootstrap: Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        ),
        responses: [Response.json(DESCRIPTOR), accessToken("fresh-token")],
      });
      yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        const pending = yield* remote
          .authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID })
          .pipe(Effect.forkChild);
        yield* Deferred.await(started);
        const other = yield* remote.authorizeDpopHttp({
          expectedEnvironmentId: otherEnvironmentId,
        });
        expect(other.httpAuthorization.accessToken).toBe("other-token");
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(pending);
      }).pipe(Effect.provide(harness.layer));
    }),
  );

  it.effect("does not return or persist credentials after logout during renewal", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        beforeBootstrap: Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        ),
        responses: [],
      });
      yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        const pending = yield* remote
          .authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID })
          .pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(started);
        yield* Ref.set(harness.session, Option.none());
        yield* Deferred.succeed(release, undefined);
        expect(yield* Fiber.join(pending)).toMatchObject({
          _tag: "ConnectionBlockedError",
          reason: "authentication",
        });
      }).pipe(Effect.provide(harness.layer));
      expect((yield* Ref.get(harness.tokens)).size).toBe(0);
      expect(harness.fetch.calls).toHaveLength(0);
    }),
  );

  it.effect("removes an obsolete credential if logout overlaps the persistent write", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        beforePut: Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        ),
        responses: [Response.json(DESCRIPTOR), accessToken("obsolete-token")],
      });
      yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        const pending = yield* remote
          .authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID })
          .pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(started);
        yield* Ref.set(harness.session, Option.none());
        yield* Deferred.succeed(release, undefined);
        expect(yield* Fiber.join(pending)).toMatchObject({
          _tag: "ConnectionBlockedError",
          reason: "authentication",
        });
      }).pipe(Effect.provide(harness.layer));
      expect((yield* Ref.get(harness.tokens)).size).toBe(0);
    }),
  );

  it.effect(
    "renews another account's persisted token after the authorization service restarts",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          initialToken: persistedToken(),
          responses: [Response.json(DESCRIPTOR), accessToken("account-2-token")],
        });
        const authorize = Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          return yield* remote.authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID });
        }).pipe(Effect.provide(harness.layer));

        expect((yield* authorize).httpAuthorization.accessToken).toBe("cached-access-token");
        yield* Ref.set(harness.session, Option.some({ accountId: "account-2" }));
        expect((yield* authorize).httpAuthorization.accessToken).toBe("account-2-token");
        expect((yield* Ref.get(harness.tokens)).get(ENVIRONMENT_ID)?.accountId).toBe("account-2");

        yield* Ref.set(harness.session, Option.some({ accountId: "account-2" }));
        expect((yield* authorize).httpAuthorization.accessToken).toBe("account-2-token");
        expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
        expect(harness.fetch.calls).toHaveLength(2);
      }),
  );

  it.effect("renews a legacy unowned token once and reuses its account-bound replacement", () =>
    Effect.gen(function* () {
      const legacy = new TokenStore.RemoteDpopAccessToken({
        environmentId: ENVIRONMENT_ID,
        label: DESCRIPTOR.label,
        endpoint: ENDPOINT,
        accessToken: "legacy-access-token",
        expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
        dpopThumbprint: "thumbprint-1",
      });
      const harness = yield* makeHarness({
        initialToken: legacy,
        responses: [Response.json(DESCRIPTOR), accessToken("account-bound-token")],
      });
      const authorize = Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        return yield* remote.authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID });
      }).pipe(Effect.provide(harness.layer));

      expect((yield* authorize).httpAuthorization.accessToken).toBe("account-bound-token");
      expect((yield* Ref.get(harness.tokens)).get(ENVIRONMENT_ID)?.accountId).toBe("account-1");
      expect((yield* authorize).httpAuthorization.accessToken).toBe("account-bound-token");
      expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
      expect(harness.fetch.calls).toHaveLength(2);
    }),
  );

  it.effect("requires fresh credentials after signing back into the same account", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        initialToken: persistedToken(),
        responses: [Response.json(DESCRIPTOR), accessToken("new-session-token")],
      });
      yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        yield* remote.authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID });
        yield* Ref.set(harness.session, Option.none());
        const signedOut = yield* remote
          .authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID })
          .pipe(Effect.flip);
        expect(signedOut).toMatchObject({
          _tag: "ConnectionBlockedError",
          reason: "authentication",
        });
        yield* Ref.set(harness.session, Option.some({ accountId: "account-1" }));
        const signedIn = yield* remote.authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID });
        expect(signedIn.httpAuthorization.accessToken).toBe("new-session-token");
      }).pipe(Effect.provide(harness.layer));
      expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
    }),
  );

  it.effect("renews a cached credential bound to a different signing key", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        initialToken: persistedToken(),
        responses: [Response.json(DESCRIPTOR), accessToken("new-key-token")],
      });
      yield* Ref.set(harness.thumbprint, "thumbprint-2");
      yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        const authorized = yield* remote.authorizeDpopHttp({
          expectedEnvironmentId: ENVIRONMENT_ID,
        });
        expect(authorized.httpAuthorization.accessToken).toBe("new-key-token");
      }).pipe(Effect.provide(harness.layer));
      expect((yield* Ref.get(harness.tokens)).get(ENVIRONMENT_ID)?.dpopThumbprint).toBe(
        "thumbprint-2",
      );
    }),
  );

  it.effect("rejects a relay bootstrap for a different environment before contacting it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        responses: [],
        bootstrap: { ...BOOTSTRAP, environmentId: EnvironmentId.make("wrong-environment") },
      });
      const failure = yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        return yield* remote.authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID });
      }).pipe(Effect.provide(harness.layer), Effect.flip);
      expect(failure).toMatchObject({ _tag: "ConnectionBlockedError", reason: "configuration" });
      expect(harness.fetch.calls).toHaveLength(0);
    }),
  );

  it.effect("keeps a shared renewal alive when one waiting request is interrupted", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const harness = yield* makeHarness({
        beforeBootstrap: Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        ),
        responses: [Response.json(DESCRIPTOR), accessToken("fresh-token")],
      });
      yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        const pending = yield* remote
          .authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID })
          .pipe(Effect.forkChild);
        yield* Deferred.await(started);
        const other = yield* remote
          .authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID })
          .pipe(Effect.forkChild);
        yield* Queue.takeN(harness.tokenReads, 2);
        yield* Fiber.interrupt(pending);
        yield* Deferred.succeed(release, undefined);
        const authorized = yield* Fiber.join(other);
        expect(authorized.httpAuthorization.accessToken).toBe("fresh-token");
        const cached = yield* remote.authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID });
        expect(cached).toEqual(authorized);
      }).pipe(Effect.provide(harness.layer));
      expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
    }),
  );

  it.effect("times out a stalled cloud token read so later requests can renew again", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const reads = yield* Ref.make(0);
      const harness = yield* makeHarness({
        clerkToken: Effect.gen(function* () {
          const read = yield* Ref.updateAndGet(reads, (value) => value + 1);
          if (read === 1) {
            yield* Deferred.succeed(started, undefined);
            return yield* Effect.never;
          }
          return "clerk-session";
        }),
        responses: [Response.json(DESCRIPTOR), accessToken("fresh-token")],
      });
      yield* Effect.gen(function* () {
        const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
        const pending = yield* remote
          .authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID })
          .pipe(Effect.flip, Effect.forkChild);
        yield* Deferred.await(started);
        yield* TestClock.adjust("30 seconds");
        expect(yield* Fiber.join(pending)).toMatchObject({
          _tag: "ConnectionTransientError",
          reason: "timeout",
        });
        const authorized = yield* remote.authorizeDpopHttp({
          expectedEnvironmentId: ENVIRONMENT_ID,
        });
        expect(authorized.httpAuthorization.accessToken).toBe("fresh-token");
      }).pipe(Effect.provide(harness.layer));
      expect(yield* Ref.get(reads)).toBe(2);
      expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
    }),
  );

  it.effect(
    "skips HTTP descriptor and ticket only on TLS DNS-name routes when upgrade headers are supported",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          responses: [],
          upgradeHeaders: true,
        });
        yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          const tls = yield* remote.authorizeBearer({
            expectedEnvironmentId: ENVIRONMENT_ID,
            httpBaseUrl: "https://mac.tailnet.ts.net:3773",
            wsBaseUrl: "wss://mac.tailnet.ts.net:3773",
            bearerToken: "secret-bearer",
            connectionMethod: "direct",
          });
          expect(tls.skipDescriptor).toBe(true);
          expect(tls.socketUrl).toMatch(/^wss:\/\/mac\.tailnet\.ts\.net:3773\/ws\?/);
          expect(tls.socketUrl).not.toContain("wsTicket");
          expect(tls.socketHeaders).toEqual({ authorization: "Bearer secret-bearer" });
        }).pipe(Effect.provide(harness.layer));
        expect(harness.fetch.calls).toEqual([]);
      }),
  );

  it.effect(
    "always verifies /.well-known/t3/environment on loopback, IP-literal HTTPS, and plain HTTP even with upgrade headers",
    () =>
      Effect.gen(function* () {
        const okDescriptor = () =>
          Response.json({
            ...DESCRIPTOR,
            orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          });
        const harness = yield* makeHarness({
          upgradeHeaders: true,
          responses: [okDescriptor(), okDescriptor(), okDescriptor(), okDescriptor()],
        });
        yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          const lan = yield* remote.authorizeBearer({
            expectedEnvironmentId: ENVIRONMENT_ID,
            httpBaseUrl: "http://192.168.1.50:3773",
            wsBaseUrl: "ws://192.168.1.50:3773",
            bearerToken: "lan-secret",
            connectionMethod: "direct",
          });
          expect(lan.skipDescriptor).toBeUndefined();
          expect(lan.descriptor?.environmentId).toBe(ENVIRONMENT_ID);

          const loopback = yield* remote.authorizeBearer({
            expectedEnvironmentId: ENVIRONMENT_ID,
            httpBaseUrl: "http://127.0.0.1:3773",
            wsBaseUrl: "ws://127.0.0.1:3773",
            bearerToken: "loopback-secret",
            connectionMethod: "direct",
          });
          expect(loopback.skipDescriptor).toBeUndefined();
          expect(loopback.descriptor?.environmentId).toBe(ENVIRONMENT_ID);

          const tlsIp = yield* remote.authorizeBearer({
            expectedEnvironmentId: ENVIRONMENT_ID,
            httpBaseUrl: "https://100.90.80.70:3774",
            wsBaseUrl: "wss://100.90.80.70:3774",
            bearerToken: "ip-secret",
            connectionMethod: "direct",
          });
          expect(tlsIp.skipDescriptor).toBeUndefined();
          expect(tlsIp.descriptor?.environmentId).toBe(ENVIRONMENT_ID);

          const tlsLocalhost = yield* remote.authorizeBearer({
            expectedEnvironmentId: ENVIRONMENT_ID,
            httpBaseUrl: "https://localhost:3773",
            wsBaseUrl: "wss://localhost:3773",
            bearerToken: "localhost-secret",
            connectionMethod: "direct",
          });
          expect(tlsLocalhost.skipDescriptor).toBeUndefined();
          expect(tlsLocalhost.descriptor?.environmentId).toBe(ENVIRONMENT_ID);
        }).pipe(Effect.provide(harness.layer));
        expect(harness.fetch.calls.map(([input]) => String(input))).toEqual([
          "http://192.168.1.50:3773/.well-known/t3/environment",
          "http://127.0.0.1:3773/.well-known/t3/environment",
          "https://100.90.80.70:3774/.well-known/t3/environment",
          "https://localhost:3773/.well-known/t3/environment",
        ]);
      }),
  );

  it.effect(
    "falls back directly to the known tunnel address when the relay answers 504 on an expired token",
    () =>
      Effect.gen(function* () {
        const expired = persistedToken({
          accessToken: "expired-token",
          expiresAtEpochMs: 1_000,
        });
        const harness = yield* makeHarness({
          initialToken: expired,
          upgradeHeaders: true,
          beforeBootstrap: Effect.fail(
            new ManagedRelay.ManagedRelayRequestFailedError({
              action: "connect relay environment",
              cause: new Error("504"),
              status: 504,
              traceId: "trace-504",
            }),
          ),
          responses: [
            Response.json({ challenge: "fresh-direct-challenge" }),
            accessToken("direct-owner-token"),
          ],
        });

        const authorized = yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          return yield* remote.authorizeDpop({ expectedEnvironmentId: ENVIRONMENT_ID });
        }).pipe(Effect.provide(harness.layer));

        expect(authorized.httpAuthorization).toMatchObject({
          _tag: "Dpop",
          accessToken: "direct-owner-token",
        });
        expect(authorized.httpBaseUrl).toBe(ENDPOINT.httpBaseUrl);
        expect(harness.fetch.calls.map(([input]) => String(input))).toEqual([
          `${ENDPOINT.httpBaseUrl}/api/auth/owner-challenge`,
          `${ENDPOINT.httpBaseUrl}/api/auth/owner-token`,
        ]);
        const proofs = yield* Ref.get(harness.proofInputs);
        // Neither the token that ran out nor the phone's name goes along.
        const sent = harness.fetch.calls.map(([, init]) =>
          init.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : init.body,
        );
        expect(JSON.parse(String(sent[1]))).toEqual({
          challenge: "fresh-direct-challenge",
          client_device_type: "mobile",
          client_os: "test",
        });
        expect(JSON.stringify(harness.fetch.calls)).not.toContain("expired-token");
        expect(proofs[0]).toEqual({
          method: "POST",
          url: `${ENDPOINT.httpBaseUrl}/api/auth/owner-token`,
          accessToken: ownerPhoneTokenBinding(ENVIRONMENT_ID, "fresh-direct-challenge"),
        });
      }),
  );

  it.effect(
    "races direct fallback after a short delay when the relay hangs, without waiting 10-30s",
    () =>
      Effect.gen(function* () {
        const expired = persistedToken({
          accessToken: "expired-token",
          expiresAtEpochMs: 1_000,
        });
        const relayStarted = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          initialToken: expired,
          upgradeHeaders: true,
          beforeBootstrap: Deferred.succeed(relayStarted, undefined).pipe(
            Effect.andThen(Effect.never),
          ),
          responses: [
            Response.json({ challenge: "race-challenge" }),
            accessToken("raced-direct-token"),
          ],
        });

        yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          const pending = yield* remote
            .authorizeDpop({ expectedEnvironmentId: ENVIRONMENT_ID })
            .pipe(Effect.forkChild);
          yield* Deferred.await(relayStarted);
          // Before the fallback delay, no direct request is sent.
          yield* TestClock.adjust(1_400);
          expect(harness.fetch.calls).toHaveLength(0);
          // Once the fallback delay passes, direct owner auth wins immediately.
          yield* TestClock.adjust(200);
          const authorized = yield* Fiber.join(pending);
          expect(authorized.httpAuthorization).toMatchObject({
            _tag: "Dpop",
            accessToken: "raced-direct-token",
          });
        }).pipe(Effect.provide(harness.layer));
      }),
  );

  it.effect(
    "never falls back to direct auth when the relay returns a definite no (link removed or auth invalid)",
    () =>
      Effect.gen(function* () {
        const expired = persistedToken({
          accessToken: "expired-token",
          expiresAtEpochMs: 1_000,
        });
        for (const relayError of [
          new RelayEnvironmentConnectNotAuthorizedError({
            code: "environment_connect_not_authorized",
            reason: "environment_link_not_found",
            traceId: "trace-unlinked",
          }),
          new RelayAuthInvalidError({
            code: "auth_invalid",
            reason: "invalid_bearer",
            traceId: "trace-signed-out",
          }),
        ]) {
          const harness = yield* makeHarness({
            initialToken: expired,
            upgradeHeaders: true,
            beforeBootstrap: Effect.fail(
              new ManagedRelay.ManagedRelayRequestFailedError({
                action: "connect relay environment",
                cause: relayError,
                relayError,
                traceId: relayError.traceId,
              }),
            ),
            responses: [],
          });
          const failure = yield* Effect.gen(function* () {
            const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
            return yield* remote
              .authorizeDpop({
                expectedEnvironmentId: ENVIRONMENT_ID,
                directEndpoint: {
                  httpBaseUrl: "https://mac.tailnet.ts.net",
                  wsBaseUrl: "wss://mac.tailnet.ts.net",
                },
              })
              .pipe(Effect.flip);
          }).pipe(Effect.provide(harness.layer));

          expect(failure._tag).toBe("ConnectionBlockedError");
          expect(harness.fetch.calls).toHaveLength(0);
        }
      }),
  );

  it.effect(
    "keeps the relay outage error when direct fallback fails with 401 (untrusted) or 404 (old server)",
    () =>
      Effect.gen(function* () {
        const expired = persistedToken({
          accessToken: "expired-token",
          expiresAtEpochMs: 1_000,
        });
        for (const directResponses of [
          [new Response("not found", { status: 404 })],
          [Response.json({ challenge: "untrusted-ch" }), authInvalid()],
        ]) {
          const harness = yield* makeHarness({
            initialToken: expired,
            upgradeHeaders: true,
            beforeBootstrap: Effect.fail(
              new ManagedRelay.ManagedRelayRequestFailedError({
                action: "connect relay environment",
                cause: new Error("504"),
                status: 504,
                traceId: "trace-504",
              }),
            ),
            responses: directResponses,
          });
          const failure = yield* Effect.gen(function* () {
            const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
            return yield* remote
              .authorizeDpop({ expectedEnvironmentId: ENVIRONMENT_ID })
              .pipe(Effect.flip);
          }).pipe(Effect.provide(harness.layer));

          expect(failure).toMatchObject({
            _tag: "ConnectionTransientError",
            reason: "relay-unavailable",
            source: "relay",
            relayCode: "http_504",
          });
        }
      }),
  );

  it.effect(
    "preserves the known tunnel endpoint in tokenStore when direct fallback runs over LAN, and renews live sockets directly",
    () =>
      Effect.gen(function* () {
        const puts = yield* Queue.unbounded<void>();
        const harness = yield* makeHarness({
          initialToken: persistedToken({ expiresAtEpochMs: 3_600_000 }),
          beforeBootstrap: Effect.fail(
            new ManagedRelay.ManagedRelayRequestFailedError({
              action: "connect relay environment",
              cause: new Error("504"),
              status: 504,
              traceId: "trace-504",
            }),
          ),
          responses: [
            Response.json(DESCRIPTOR),
            Response.json({ challenge: "lan-renew-challenge" }),
            accessToken("lan-renewed-token"),
          ],
          beforePut: Queue.offer(puts, undefined).pipe(Effect.asVoid),
        });

        yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          yield* remote
            .renewDpopBeforeExpiry({
              expectedEnvironmentId: ENVIRONMENT_ID,
              expiresAtEpochMs: 3_600_000,
              directEndpoint: {
                httpBaseUrl: "http://192.168.1.50:3773",
                wsBaseUrl: "ws://192.168.1.50:3773",
              },
            })
            .pipe(Effect.forkScoped);
          yield* TestClock.adjust(3_540_000);
          yield* Queue.take(puts);
          const stored = (yield* Ref.get(harness.tokens)).get(ENVIRONMENT_ID);
          expect(stored?.accessToken).toBe("lan-renewed-token");
          // Cached T3 Connect tunnel endpoint must stay intact, never overwritten by the LAN IP.
          expect(stored?.endpoint).toEqual(ENDPOINT);
        }).pipe(Effect.scoped, Effect.provide(Layer.merge(harness.layer, TestClock.layer())));
      }),
  );

  describe("direct sign-in beside a relay that has not answered", () => {
    const LAN = { httpBaseUrl: "http://192.168.1.50:3773", wsBaseUrl: "ws://192.168.1.50:3773" };
    const outage = new ManagedRelay.ManagedRelayRequestFailedError({
      action: "connect relay environment",
      cause: new Error("504"),
      status: 504,
      traceId: "trace-504",
    });
    const linkRemovedError = new RelayEnvironmentConnectNotAuthorizedError({
      code: "environment_connect_not_authorized",
      reason: "environment_link_not_found",
      traceId: "trace-unlinked",
    });
    const linkRemoved = new ManagedRelay.ManagedRelayRequestFailedError({
      action: "connect relay environment",
      cause: linkRemovedError,
      relayError: linkRemovedError,
      traceId: "trace-unlinked",
    });
    /** A computer that trusts this phone, or one that does not. */
    const computer = (trusted = true) => {
      let issued = 0;
      return (url: string) => {
        if (url.endsWith("/.well-known/t3/environment")) return Response.json(DESCRIPTOR);
        if (url.endsWith("/api/auth/owner-challenge")) return Response.json({ challenge: "c" });
        if (url.endsWith("/api/auth/owner-token")) {
          issued += 1;
          return trusted ? accessToken(`direct-${issued}`) : authInvalid();
        }
        if (url.endsWith("/oauth/token")) return accessToken("relay-token");
        return new Response("unexpected", { status: 500 });
      };
    };
    const expired = persistedToken({ accessToken: "expired", expiresAtEpochMs: 1_000 });
    const asked = (harness: { fetch: { calls: ReadonlyArray<readonly [unknown, unknown]> } }) => ({
      challenges: harness.fetch.calls.filter(([url]) => String(url).endsWith("owner-challenge"))
        .length,
      direct: harness.fetch.calls.filter(([url]) => String(url).endsWith("owner-token")).length,
      relay: harness.fetch.calls.filter(([url]) => String(url).endsWith("/oauth/token")).length,
    });
    const settle = Effect.gen(function* () {
      for (let i = 0; i < 500; i += 1) yield* Effect.promise(() => Promise.resolve());
      yield* TestClock.adjust(1);
    });

    it.effect("takes the sign-in back when the relay says no after all", () =>
      Effect.gen(function* () {
        const relayAnswer = yield* Deferred.make<void, ManagedRelay.ManagedRelayClientError>();
        let relay: Effect.Effect<void, ManagedRelay.ManagedRelayClientError> =
          Deferred.await(relayAnswer);
        const harness = yield* makeHarness({
          initialToken: expired,
          upgradeHeaders: true,
          beforeBootstrap: Effect.suspend(() => relay),
          answer: computer(),
        });
        yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          const pending = yield* remote
            .authorizeDpop({ expectedEnvironmentId: ENVIRONMENT_ID })
            .pipe(Effect.forkChild);
          yield* TestClock.adjust(1_600);
          expect((yield* Fiber.join(pending)).httpAuthorization).toMatchObject({
            accessToken: "direct-1",
          });
          const refused = yield* remote.directSignInRefused!(ENVIRONMENT_ID).pipe(
            Effect.flip,
            Effect.forkChild({ startImmediately: true }),
          );

          yield* Deferred.fail(relayAnswer, linkRemoved);
          expect(yield* Fiber.join(refused)).toMatchObject({
            _tag: "ConnectionBlockedError",
            relayReason: "environment_link_not_found",
          });
          yield* settle;
          expect((yield* Ref.get(harness.tokens)).has(ENVIRONMENT_ID)).toBe(false);

          // The no holds while the relay is down again, until the relay itself says yes.
          relay = Effect.fail(outage);
          const again = yield* remote
            .authorizeDpop({ expectedEnvironmentId: ENVIRONMENT_ID, directEndpoint: LAN })
            .pipe(Effect.flip);
          expect(again).toMatchObject({ _tag: "ConnectionTransientError", source: "relay" });
          expect(asked(harness).challenges).toBe(1);
          relay = Effect.void;
          yield* remote.authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID });
          expect(asked(harness)).toEqual({ challenges: 1, direct: 1, relay: 1 });
        }).pipe(Effect.scoped, Effect.provide(Layer.merge(harness.layer, TestClock.layer())));
      }),
    );

    it.effect.each([
      ["no", linkRemoved, "account-2"],
      ["yes", null, "account-2"],
      // Signing out and in again is a new session, even with the same account.
      ["no", linkRemoved, "account-1"],
      ["yes", null, "account-1"],
    ] as const)(
      "a late %s for an earlier sign-in leaves the new one alone (%#)",
      ([, no, accountId]) =>
        Effect.gen(function* () {
          const earlier = yield* Deferred.make<void, ManagedRelay.ManagedRelayClientError>();
          let relay: Effect.Effect<void, ManagedRelay.ManagedRelayClientError> =
            Deferred.await(earlier);
          const harness = yield* makeHarness({
            initialToken: expired,
            beforeBootstrap: Effect.suspend(() => relay),
            answer: computer(),
          });
          yield* Effect.gen(function* () {
            const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
            const options = { expectedEnvironmentId: ENVIRONMENT_ID, directEndpoint: LAN };
            const first = yield* remote.authorizeDpopHttp(options).pipe(Effect.forkChild);
            yield* TestClock.adjust(1_600);
            yield* Fiber.join(first);

            yield* Ref.set(harness.session, Option.some({ accountId }));
            relay = Effect.fail(outage);
            yield* remote.authorizeDpopHttp(options);
            const saved = Effect.map(Ref.get(harness.tokens), (tokens) =>
              tokens.get(ENVIRONMENT_ID),
            );
            const token = yield* saved;
            expect(token?.accountId).toBe(accountId);

            yield* no === null ? Deferred.succeed(earlier, undefined) : Deferred.fail(earlier, no);
            yield* settle;
            expect(yield* saved).toEqual(token);
            // T3 Connect is still asked about the new account.
            const before = yield* Ref.get(harness.bootstrapCalls);
            yield* TestClock.adjust("2 minutes");
            expect((yield* Ref.get(harness.bootstrapCalls)) - before).toBeGreaterThan(0);
          }).pipe(Effect.scoped, Effect.provide(harness.layer));
        }),
    );

    it.effect("starts no second session when the relay's yes comes late", () =>
      Effect.gen(function* () {
        const relayAnswer = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          initialToken: expired,
          beforeBootstrap: Deferred.await(relayAnswer),
          answer: computer(),
        });
        yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          const pending = yield* remote
            .authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID })
            .pipe(Effect.forkChild);
          yield* TestClock.adjust(1_600);
          yield* Fiber.join(pending);
          const refused = yield* remote.directSignInRefused!(ENVIRONMENT_ID).pipe(
            Effect.exit,
            Effect.forkChild({ startImmediately: true }),
          );
          yield* Deferred.succeed(relayAnswer, undefined);
          yield* settle;
          expect(asked(harness)).toEqual({ challenges: 1, direct: 1, relay: 0 });
          expect((yield* Ref.get(harness.tokens)).get(ENVIRONMENT_ID)?.accessToken).toBe(
            "direct-1",
          );
          expect(refused.pollUnsafe()).toBeUndefined();
        }).pipe(Effect.scoped, Effect.provide(Layer.merge(harness.layer, TestClock.layer())));
      }),
    );

    it.effect("starts one session for many requests over several addresses at once", () =>
      Effect.gen(function* () {
        const answer = computer();
        const release = Promise.withResolvers<void>();
        const harness = yield* makeHarness({
          initialToken: expired,
          beforeBootstrap: Effect.never,
          answer: async (url) => {
            if (url.endsWith("owner-challenge")) await release.promise;
            return answer(url);
          },
        });
        yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          const requests = yield* Effect.forEach(
            Array.from({ length: 10 }, (_, index) => index),
            (index) =>
              remote.authorizeDpopHttp({
                expectedEnvironmentId: ENVIRONMENT_ID,
                ...(index % 2 === 0 ? {} : { directEndpoint: LAN }),
              }),
            { concurrency: "unbounded" },
          ).pipe(Effect.forkChild);
          yield* TestClock.adjust(1_600);
          yield* settle;
          release.resolve();
          const tokens = (yield* Fiber.join(requests)).map(
            ({ httpAuthorization }) => httpAuthorization.accessToken,
          );
          expect(new Set(tokens)).toEqual(new Set(["direct-1"]));
          expect(asked(harness)).toEqual({ challenges: 2, direct: 1, relay: 0 });
        }).pipe(Effect.scoped, Effect.provide(Layer.merge(harness.layer, TestClock.layer())));
      }),
    );

    it.effect("starts one session for requests that follow each other during a fast failure", () =>
      Effect.gen(function* () {
        const answer = computer();
        const reached = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const harness = yield* makeHarness({
          initialToken: expired,
          beforeBootstrap: Effect.fail(outage),
          answer: async (url) => {
            if (url.endsWith("owner-token")) {
              reached.resolve();
              await release.promise;
            }
            return answer(url);
          },
        });
        yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          const request = remote.authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID });
          const first = yield* request.pipe(Effect.forkChild);
          yield* Effect.promise(() => reached.promise);
          const second = yield* request.pipe(Effect.forkChild);
          yield* settle;
          release.resolve();
          yield* Fiber.join(first);
          yield* Fiber.join(second);
          expect(asked(harness).direct).toBe(1);
        }).pipe(Effect.scoped, Effect.provide(Layer.merge(harness.layer, TestClock.layer())));
      }),
    );

    it.effect("does not try a silent address twice for one failed sign-in", () =>
      Effect.gen(function* () {
        const relayAnswer = yield* Deferred.make<void, ManagedRelay.ManagedRelayClientError>();
        const harness = yield* makeHarness({
          initialToken: expired,
          beforeBootstrap: Deferred.await(relayAnswer),
          answer: () => Promise.reject(new TypeError("fetch failed")),
        });
        yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          const failure = yield* remote
            .authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID })
            .pipe(Effect.flip, Effect.forkChild);
          yield* TestClock.adjust(1_600);
          yield* settle;
          yield* Deferred.fail(relayAnswer, outage);
          expect(yield* Fiber.join(failure)).toMatchObject({ relayCode: "http_504" });
          expect(asked(harness).challenges).toBe(1);
        }).pipe(Effect.scoped, Effect.provide(Layer.merge(harness.layer, TestClock.layer())));
      }),
    );

    it.effect("asks a computer that does not trust this phone once, not at every retry", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          initialToken: expired,
          beforeBootstrap: Effect.fail(outage),
          answer: computer(false),
        });
        yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          const attempt = remote
            .authorizeDpop({ expectedEnvironmentId: ENVIRONMENT_ID })
            .pipe(Effect.flip);
          for (let i = 0; i < 20; i += 1) {
            expect(yield* attempt).toMatchObject({ _tag: "ConnectionTransientError" });
          }
          expect(asked(harness)).toEqual({ challenges: 1, direct: 1, relay: 0 });
          // The phone may have been added meanwhile.
          yield* TestClock.adjust("5 minutes");
          yield* attempt;
          expect(asked(harness)).toEqual({ challenges: 2, direct: 2, relay: 0 });
        }).pipe(Effect.scoped, Effect.provide(Layer.merge(harness.layer, TestClock.layer())));
      }),
    );

    it.effect("still tries the home network when the tunnel's host knows no such page", () =>
      Effect.gen(function* () {
        const answer = computer();
        const harness = yield* makeHarness({
          initialToken: expired,
          beforeBootstrap: Effect.fail(outage),
          answer: (url) =>
            url.startsWith(ENDPOINT.httpBaseUrl) ? new Response("", { status: 404 }) : answer(url),
        });
        yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          yield* remote
            .authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID })
            .pipe(Effect.flip);
          const viaLan = yield* remote.authorizeDpopHttp({
            expectedEnvironmentId: ENVIRONMENT_ID,
            directEndpoint: LAN,
          });
          expect(viaLan.httpAuthorization.accessToken).toBe("direct-1");
        }).pipe(Effect.provide(harness.layer));
      }),
    );

    it.effect("is not tried by the web and desktop apps, whose keys are never trusted", () =>
      Effect.gen(function* () {
        for (const surface of ["web", "desktop"] as const) {
          const harness = yield* makeHarness({
            initialToken: expired,
            beforeBootstrap: Effect.fail(outage),
            answer: computer(),
            surface,
          });
          yield* Effect.gen(function* () {
            const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
            yield* remote
              .authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID, directEndpoint: LAN })
              .pipe(Effect.flip);
          }).pipe(Effect.provide(harness.layer));
          expect(harness.fetch.calls).toHaveLength(0);
        }
      }),
    );

    it.effect(
      "re-asks the relay with growing pauses after a 504 outage and drops the direct sign-in on a later no",
      () =>
        Effect.gen(function* () {
          let relay: Effect.Effect<void, ManagedRelay.ManagedRelayClientError> =
            Effect.fail(outage);
          const harness = yield* makeHarness({
            initialToken: expired,
            upgradeHeaders: true,
            beforeBootstrap: Effect.suspend(() => relay),
            answer: computer(),
          });
          yield* Effect.gen(function* () {
            const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
            const authorized = yield* remote.authorizeDpop({
              expectedEnvironmentId: ENVIRONMENT_ID,
            });
            expect(authorized.httpAuthorization).toMatchObject({ accessToken: "direct-1" });
            expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);

            const refused = yield* remote.directSignInRefused!(ENVIRONMENT_ID).pipe(
              Effect.flip,
              Effect.forkChild({ startImmediately: true }),
            );

            // First recheck after 15 s (still 504).
            yield* TestClock.adjust("14 seconds");
            expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
            yield* TestClock.adjust("1 second");
            yield* settle;
            expect(yield* Ref.get(harness.bootstrapCalls)).toBe(2);

            // Second recheck after 30 s more (still 504).
            yield* TestClock.adjust("29 seconds");
            expect(yield* Ref.get(harness.bootstrapCalls)).toBe(2);
            yield* TestClock.adjust("1 second");
            yield* settle;
            expect(yield* Ref.get(harness.bootstrapCalls)).toBe(3);

            // Third recheck after 60 s more: relay now says no.
            relay = Effect.fail(linkRemoved);
            yield* TestClock.adjust("59 seconds");
            expect(yield* Ref.get(harness.bootstrapCalls)).toBe(3);
            yield* TestClock.adjust("1 second");

            expect(yield* Fiber.join(refused)).toMatchObject({
              _tag: "ConnectionBlockedError",
              relayReason: "environment_link_not_found",
            });
            expect(yield* Ref.get(harness.bootstrapCalls)).toBe(4);
            expect((yield* Ref.get(harness.tokens)).has(ENVIRONMENT_ID)).toBe(false);
            expect((yield* Ref.get(harness.refusals)).get(ENVIRONMENT_ID)?.accountId).toBe(
              "account-1",
            );
          }).pipe(Effect.scoped, Effect.provide(Layer.merge(harness.layer, TestClock.layer())));
        }),
    );

    it.effect(
      "stops re-asking the relay once a follow-up check succeeds, without starting a second session",
      () =>
        Effect.gen(function* () {
          let relay: Effect.Effect<void, ManagedRelay.ManagedRelayClientError> =
            Effect.fail(outage);
          const harness = yield* makeHarness({
            initialToken: expired,
            upgradeHeaders: true,
            beforeBootstrap: Effect.suspend(() => relay),
            answer: computer(),
          });
          yield* Effect.gen(function* () {
            const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
            yield* remote.authorizeDpop({ expectedEnvironmentId: ENVIRONMENT_ID });
            expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);

            relay = Effect.void;
            yield* TestClock.adjust("15 seconds");
            yield* settle;
            expect(yield* Ref.get(harness.bootstrapCalls)).toBe(2);
            expect(asked(harness)).toEqual({ challenges: 1, direct: 1, relay: 0 });
            expect(
              (yield* Ref.get(harness.tokens)).get(ENVIRONMENT_ID)?.directSignIn,
            ).toBeUndefined();

            // Once confirmed, no further background checks run.
            yield* TestClock.adjust("10 minutes");
            yield* settle;
            expect(yield* Ref.get(harness.bootstrapCalls)).toBe(2);
          }).pipe(Effect.scoped, Effect.provide(Layer.merge(harness.layer, TestClock.layer())));
        }),
    );

    it.effect.each(["removed", "disabled", "signed out"] as const)(
      "stops delayed relay checks when the computer is %s during an outage",
      (change) =>
        Effect.gen(function* () {
          const harness = yield* makeHarness({
            initialToken: expired,
            beforeBootstrap: Effect.fail(outage),
            answer: computer(),
          });
          const target = new RelayConnectionTarget({
            environmentId: ENVIRONMENT_ID,
            label: "Desk",
          });
          let saved = true;
          let enabled = true;
          const layer = harness.layer.pipe(
            Layer.provide(
              Layer.succeed(ConnectionTargetStore, {
                list: Effect.sync(() => (saved ? [target] : [])),
                listDisabled: Effect.sync(() => (enabled ? [] : [ENVIRONMENT_ID])),
              }),
            ),
          );
          yield* Effect.gen(function* () {
            const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
            const request = remote.authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID });
            yield* request;
            yield* TestClock.adjust("15 seconds");
            expect(yield* Ref.get(harness.bootstrapCalls)).toBe(2);

            if (change === "removed") saved = false;
            if (change === "disabled") enabled = false;
            if (change === "signed out") yield* Ref.set(harness.session, Option.none());
            yield* TestClock.adjust("10 minutes");
            expect(yield* Ref.get(harness.bootstrapCalls)).toBe(2);

            if (change === "disabled") {
              enabled = true;
              yield* request;
              yield* request;
              yield* TestClock.adjust("15 seconds");
              expect(yield* Ref.get(harness.bootstrapCalls)).toBe(3);
              expect(asked(harness).direct).toBe(1);
            }
          }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, TestClock.layer())));
        }),
    );

    it.effect("keeps checking after a missed check in the same cloud session", () =>
      Effect.gen(function* () {
        let available = true;
        const harness = yield* makeHarness({
          initialToken: expired,
          clerkToken: Effect.suspend(() =>
            available
              ? Effect.succeed("clerk-session")
              : Effect.fail(
                  new ConnectionBlockedError({
                    reason: "authentication",
                    source: "cloud-session",
                    detail: "The T3 Connect session is unavailable.",
                  }),
                ),
          ),
          beforeBootstrap: Effect.fail(outage),
          answer: computer(),
        });
        yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          yield* remote.authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID });
          available = false;
          yield* TestClock.adjust("15 seconds");
          expect(yield* Ref.get(harness.bootstrapCalls)).toBe(1);
          available = true;
          yield* TestClock.adjust("30 seconds");
          expect(yield* Ref.get(harness.bootstrapCalls)).toBe(2);
        }).pipe(Effect.scoped, Effect.provide(Layer.merge(harness.layer, TestClock.layer())));
      }),
    );

    it.effect("keeps asking T3 Connect about a computer saved under its own address", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          initialToken: expired,
          beforeBootstrap: Effect.fail(outage),
          answer: computer(),
        });
        const target = new BearerConnectionTarget({
          environmentId: ENVIRONMENT_ID,
          label: "Desk",
          connectionId: "bearer:desk",
        });
        const layer = harness.layer.pipe(
          Layer.provide(
            Layer.succeed(ConnectionTargetStore, {
              list: Effect.succeed([target]),
              listDisabled: Effect.succeed([]),
            }),
          ),
        );
        yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          yield* remote.authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID });
          yield* TestClock.adjust("2 minutes");
          expect(yield* Ref.get(harness.bootstrapCalls)).toBeGreaterThan(2);
        }).pipe(Effect.scoped, Effect.provide(Layer.merge(layer, TestClock.layer())));
      }),
    );

    it.effect("does not remember a key this device could not load as the relay's no", () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({
          initialToken: expired,
          upgradeHeaders: true,
          beforeBootstrap: Effect.fail(
            new ManagedRelay.ManagedRelayDpopKeyLoadError({
              keyStore: "expo-secure-store",
              cause: "locked",
            }),
          ),
          answer: computer(),
        });
        yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          yield* remote
            .authorizeDpop({ expectedEnvironmentId: ENVIRONMENT_ID, directEndpoint: LAN })
            .pipe(Effect.exit);
          expect(yield* Ref.get(harness.bootstrapCalls)).toBeGreaterThan(0);
          expect((yield* Ref.get(harness.refusals)).size).toBe(0);
        }).pipe(Effect.scoped, Effect.provide(harness.layer));
      }),
    );

    it.effect("remembers a relay no across app restarts until the relay says yes", () =>
      Effect.gen(function* () {
        const sharedRefusals = yield* Ref.make(
          new Map<EnvironmentId, TokenStore.RelayDirectSignInRefusal>(),
        );
        const firstRun = yield* makeHarness({
          initialToken: expired,
          sharedRefusals,
          upgradeHeaders: true,
          beforeBootstrap: Effect.fail(linkRemoved),
          answer: computer(),
        });
        yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          const failure = yield* remote
            .authorizeDpop({ expectedEnvironmentId: ENVIRONMENT_ID, directEndpoint: LAN })
            .pipe(Effect.flip);
          expect(failure._tag).toBe("ConnectionBlockedError");
        }).pipe(Effect.scoped, Effect.provide(firstRun.layer));

        // Fresh service instance (app restart) with the same persisted refusal store.
        let relay: Effect.Effect<void, ManagedRelay.ManagedRelayClientError> = Effect.fail(outage);
        const afterRestart = yield* makeHarness({
          initialToken: expired,
          sharedRefusals,
          upgradeHeaders: true,
          beforeBootstrap: Effect.suspend(() => relay),
          answer: computer(),
        });
        yield* Effect.gen(function* () {
          const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
          const failure = yield* remote
            .authorizeDpop({ expectedEnvironmentId: ENVIRONMENT_ID, directEndpoint: LAN })
            .pipe(Effect.flip);
          expect(failure).toMatchObject({ _tag: "ConnectionTransientError", source: "relay" });
          expect(asked(afterRestart).challenges).toBe(0);

          // Once the relay says yes, the remembered no is cleared.
          relay = Effect.void;
          yield* remote.authorizeDpopHttp({ expectedEnvironmentId: ENVIRONMENT_ID });
          expect((yield* Ref.get(sharedRefusals)).has(ENVIRONMENT_ID)).toBe(false);
        }).pipe(Effect.scoped, Effect.provide(afterRestart.layer));
      }),
    );
  });
});
