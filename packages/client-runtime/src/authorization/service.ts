import {
  type ClientConnectionMethod,
  EnvironmentId,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts";
import { type RelayManagedEndpoint, RelayEnvironmentConnectScope } from "@t3tools/contracts/relay";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import {
  exchangeRemoteDpopAccessToken,
  redeemOwnerChallenge,
  type RemoteEnvironmentAuthError,
  requestOwnerChallenge,
  resolveRemoteDpopWebSocketConnectionUrl,
  resolveRemoteWebSocketConnectionUrl,
  resolveRemoteWebSocketHeaderConnection,
} from "./remote.ts";
import { RecentEnvironmentDescriptors } from "../environment/descriptor.ts";
import {
  environmentMismatchError,
  mapManagedRelayError,
  mapRemoteDpopEnvironmentError,
  mapRemoteEnvironmentError,
} from "../connection/errors.ts";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  type ConnectionAttemptError,
} from "../connection/model.ts";
import { addressAuthenticatesByTlsDnsName } from "../connection/routes.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import { withReceiveIdleTimeout } from "../connection/networkTiming.ts";
import { ConnectionTimings, DEFAULT_DIRECT_AUTH_FALLBACK_DELAY_MS } from "../connection/timings.ts";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import { ConnectionTargetStore } from "../platform/persistence.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import { WebSocketUpgradeHeaders } from "../rpc/session.ts";
import * as TokenStore from "./tokenStore.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as HttpClient from "effect/http/HttpClient";

import {
  DPOP_ACCESS_TOKEN_REFRESH_SKEW_MS,
  type PreparedHttpAuthorization,
} from "../connection/model.ts";

export interface AuthorizedRemoteEnvironment {
  readonly environmentId: EnvironmentId;
  /** Missing when the socket opens without an HTTP descriptor read; validated from `ServerConfig`. */
  readonly label?: string;
  readonly httpBaseUrl: string;
  readonly socketUrl: string;
  readonly socketHeaders?: Readonly<Record<string, string>>;
  readonly httpAuthorization: PreparedHttpAuthorization;
  readonly descriptor?: ExecutionEnvironmentDescriptor;
  /**
   * True when a TLS (`https:`/`wss:`) or loopback route skipped `GET /.well-known/t3/environment`
   * so the socket can open immediately and validate `environmentId` directly from `ServerConfig`.
   */
  readonly skipDescriptor?: true;
  /** True when a cached relay token was signed locally without contacting the endpoint yet. */
  readonly fromCachedRelayToken?: true;
}

interface RemoteSocket {
  readonly socketUrl: string;
  readonly socketHeaders?: Readonly<Record<string, string>>;
}

interface SocketCredentialOptions {
  /**
   * Asks the host for a socket ticket even where upgrade headers could carry the
   * credential, so the host has checked the credential when this returns.
   */
  readonly ticket?: boolean | undefined;
}

export interface AuthorizedRemoteHttpEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly httpBaseUrl: string;
  readonly httpAuthorization: Extract<PreparedHttpAuthorization, { readonly _tag: "Dpop" }>;
}

export class RemoteEnvironmentAuthorization extends Context.Service<
  RemoteEnvironmentAuthorization,
  {
    readonly authorizeBearer: (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly httpBaseUrl: string;
      readonly wsBaseUrl: string;
      readonly bearerToken: string;
      readonly connectionMethod: ClientConnectionMethod;
      readonly ticket?: SocketCredentialOptions["ticket"];
    }) => Effect.Effect<AuthorizedRemoteEnvironment, ConnectionAttemptError>;
    readonly authorizeDpop: (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      /**
       * Connect to this origin instead of the T3 Connect tunnel. The access
       * token is not bound to an origin, and each proof is minted for the URL
       * it signs, so a token from the relay also works on the environment's
       * LAN or tailnet address.
       */
      readonly directEndpoint?: { readonly httpBaseUrl: string; readonly wsBaseUrl: string };
      readonly ticket?: SocketCredentialOptions["ticket"];
      /**
       * The user chose to connect this environment without encryption: the socket's upgrade
       * proof says so (`DPOP_PLAINTEXT_CLAIM`). A server this device's key has connected to
       * encrypted takes no unencrypted socket from it otherwise.
       */
      readonly plaintextChosen?: boolean;
    }) => Effect.Effect<AuthorizedRemoteEnvironment, ConnectionAttemptError>;
    /**
     * Sends this host's socket credential in a ticket instead of upgrade headers, for this
     * session. The driver sets it when a header upgrade is refused and clears it again
     * when the ticket shows the credential itself was the problem.
     */
    readonly setUpgradeHeadersRefused?: (
      httpBaseUrl: string,
      refused: boolean,
    ) => Effect.Effect<void>;
    /** Drops a cached relay token when its skipped-descriptor socket fails to reach or validate the host. */
    readonly evictCachedDpopToken?: (
      environmentId: EnvironmentId,
      accessToken: string,
    ) => Effect.Effect<void>;
    /** Renews a live socket's credential until its lease closes. */
    readonly renewDpopBeforeExpiry: (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly expiresAtEpochMs: number;
      /** Active direct route (LAN/Tailscale) to renew against if T3 Connect is unreachable. */
      readonly directEndpoint?: { readonly httpBaseUrl: string; readonly wsBaseUrl: string };
    }) => Effect.Effect<void, ConnectionBlockedError>;
    /**
     * Fails when T3 Connect refuses an environment after direct sign-in let this device in without
     * its answer. An open connection must close then: direct sign-in only stands in for a T3
     * Connect that does not answer, never against its no.
     */
    readonly directSignInRefused?: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<never, ConnectionBlockedError>;
    readonly authorizeDpopHttp: (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly rejectedAccessToken?: string;
      /** Direct route (LAN/Tailscale) to authenticate against if T3 Connect is unreachable. */
      readonly directEndpoint?: { readonly httpBaseUrl: string; readonly wsBaseUrl: string };
    }) => Effect.Effect<AuthorizedRemoteHttpEnvironment, ConnectionAttemptError>;
    /**
     * A proof of this device's key for one end-to-end handshake: it names `url`, the encrypted
     * socket as the server sees its upgrade, hashes `token` (the socket ticket or access token
     * the login holds) and carries `handshake`, the transcript hash. Absent where no key signs:
     * such a client has no login an encrypted socket could carry.
     */
    readonly proveSessionHandshake?: (input: {
      readonly url: string;
      readonly token: string;
      readonly handshake: string;
    }) => Effect.Effect<string, ConnectionBlockedError>;
  }
>()("@t3tools/client-runtime/authorization/service/RemoteEnvironmentAuthorization") {}

const BEARER_DESCRIPTOR_CACHE_TTL_MS = 10_000;
const DPOP_AUTHORIZATION_TIMEOUT_MS = 30_000;
/** An address that refused direct sign-in, or is too old for it, is not asked again this long. */
const DIRECT_SIGN_IN_DECLINED_MS = 5 * 60_000;
/** Beyond this a refusal may only mean that the challenge ran out on a slow connection. */
const DIRECT_CHALLENGE_FRESH_MS = 20_000;
/** First wait before asking T3 Connect again after direct sign-in stood in for an outage. */
const DIRECT_RELAY_RECHECK_INITIAL_MS = 15_000;
/** Longest wait between follow-up checks to T3 Connect while on a direct sign-in. */
const DIRECT_RELAY_RECHECK_MAX_MS = 5 * 60_000;

function mapDpopSocketError(error: RemoteEnvironmentAuthError | ConnectionAttemptError) {
  return error._tag === "ConnectionTransientError" || error._tag === "ConnectionBlockedError"
    ? error
    : mapRemoteDpopEnvironmentError(error);
}

const fetchDescriptor = Effect.fn("clientRuntime.connection.remote.fetchDescriptor")(function* (
  httpBaseUrl: string,
  connectionMethod: ClientConnectionMethod,
  timeoutMs: number,
) {
  return yield* fetchRemoteEnvironmentDescriptor({
    httpBaseUrl,
    timeoutMs,
    connecting: connectionMethod,
  }).pipe(Effect.mapError((error) => mapRemoteEnvironmentError(error, connectionMethod)));
});

export const make = Effect.gen(function* () {
  const serviceScope = yield* Scope.Scope;
  const signer = yield* ManagedRelay.ManagedRelayDpopSigner;
  const relay = yield* ManagedRelay.ManagedRelayClient;
  const cloudSession = yield* ClientCapabilities.CloudSession;
  const deviceIdentity = yield* ClientCapabilities.RelayDeviceIdentity;
  const presentation = yield* ClientCapabilities.ClientPresentation;
  const tokenStore = yield* TokenStore.RemoteDpopAccessTokenStore;
  const savedTargets = yield* Effect.serviceOption(ConnectionTargetStore);
  const httpClient = yield* HttpClient.HttpClient;
  const recentDescriptors = yield* Effect.serviceOption(RecentEnvironmentDescriptors);
  const { connectRequestTimeoutMs, directAuthFallbackDelayMs: configuredFallbackDelayMs } =
    yield* ConnectionTimings;
  const directAuthFallbackDelayMs =
    configuredFallbackDelayMs ?? DEFAULT_DIRECT_AUTH_FALLBACK_DELAY_MS;
  const upgradeHeaders = yield* WebSocketUpgradeHeaders;
  const headerRefusingHosts = new Set<string>();
  const sendsUpgradeHeaders = (httpBaseUrl: string, { ticket }: SocketCredentialOptions) =>
    upgradeHeaders && ticket !== true && !headerRefusingHosts.has(httpBaseUrl);
  // Only TLS routes with a non-loopback DNS name authenticate host identity before
  // reading `/.well-known/t3/environment`; loopback, IP literals, and plain `http:`
  // MUST always verify the credential-free descriptor first.
  const opensBeforeDescriptor = (httpBaseUrl: string, credentialOptions: SocketCredentialOptions) =>
    sendsUpgradeHeaders(httpBaseUrl, credentialOptions) &&
    addressAuthenticatesByTlsDnsName(httpBaseUrl);
  const tokenLock = yield* Semaphore.make(1);
  const tokenOwners = new Map<
    EnvironmentId,
    { readonly accessToken: string; readonly identity: ClientCapabilities.CloudSessionIdentity }
  >();
  // Keeps the last known T3 Connect tunnel endpoint in memory across in-process token evictions
  // (scoped by accountId) so a direct owner-phone fallback can still reach an open tunnel.
  const lastKnownEndpoints = new Map<
    EnvironmentId,
    {
      readonly accountId: string | undefined;
      readonly label: string;
      readonly endpoint: RelayManagedEndpoint;
    }
  >();
  const pendingTokens = new Map<
    EnvironmentId,
    {
      readonly id: object;
      readonly identity: ClientCapabilities.CloudSessionIdentity;
      readonly thumbprint: string;
      readonly token: Effect.Effect<TokenStore.RemoteDpopAccessToken, ConnectionAttemptError>;
    }
  >();
  // T3 Connect and each direct address take turns starting a session, so whoever comes second
  // finds the first one's token instead of starting another.
  const signInLocks = new Map<EnvironmentId, Semaphore.Semaphore>();
  const signInLock = (environmentId: EnvironmentId) => {
    const lock = signInLocks.get(environmentId) ?? Semaphore.makeUnsafe(1);
    signInLocks.set(environmentId, lock);
    return lock.withPermits(1);
  };
  /** Sign-ins T3 Connect has definitely refused, until its next yes. */
  const relayRefused = new Map<EnvironmentId, ClientCapabilities.CloudSessionIdentity>();
  /** Tokens got directly since T3 Connect last said yes. */
  const directTokens = new Map<
    EnvironmentId,
    {
      readonly accessToken: string;
      readonly expiresAtEpochMs: number;
      readonly identity: ClientCapabilities.CloudSessionIdentity;
    }
  >();
  /** Active growing-pause rechecks asking T3 Connect again after an outage fallback. */
  const directRelayRechecks = new Map<
    EnvironmentId,
    { readonly accessToken: string; readonly fiber: Fiber.Fiber<void> }
  >();
  /** Fails for open connections when a direct token is taken back (`directSignInRefused`). */
  const directRefusals = new Map<EnvironmentId, Deferred.Deferred<never, ConnectionBlockedError>>();
  /** By address (`directKey`): what a dead tunnel's host answers says nothing about the LAN. */
  const directDeclinedUntil = new Map<string, bigint>();
  const directKey = (environmentId: EnvironmentId, httpBaseUrl: string) =>
    `${environmentId} ${httpBaseUrl}`;
  /** Direct tries under way, by address, shared by everyone waiting for one. */
  const directSignIns = new Map<
    string,
    {
      readonly identity: ClientCapabilities.CloudSessionIdentity;
      readonly token: Effect.Effect<Option.Option<TokenStore.RemoteDpopAccessToken>>;
    }
  >();
  const directRefusal = (environmentId: EnvironmentId) => {
    const refusal =
      directRefusals.get(environmentId) ?? Deferred.makeUnsafe<never, ConnectionBlockedError>();
    directRefusals.set(environmentId, refusal);
    return refusal;
  };
  const resetDoneDirectRefusal = (environmentId: EnvironmentId) => {
    const refusal = directRefusals.get(environmentId);
    // One nobody failed yet is what open connections still listen to.
    if (refusal !== undefined && Deferred.isDoneUnsafe(refusal))
      directRefusals.delete(environmentId);
  };
  const cancelRelayRecheck = (environmentId: EnvironmentId, interrupt = true) =>
    Effect.suspend(() => {
      const active = directRelayRechecks.get(environmentId);
      if (active === undefined) return Effect.void;
      directRelayRechecks.delete(environmentId);
      return interrupt ? Fiber.interrupt(active.fiber) : Effect.void;
    });
  const clearRelayRefusal = (environmentId: EnvironmentId) =>
    Effect.gen(function* () {
      relayRefused.delete(environmentId);
      resetDoneDirectRefusal(environmentId);
      if (tokenStore.removeRelayRefusal !== undefined) {
        yield* tokenStore.removeRelayRefusal(environmentId).pipe(Effect.ignore);
      }
    });
  const rememberRelayEndpoint = (token: TokenStore.RemoteDpopAccessToken) => {
    if (token.endpoint.providerKind === "manual") return;
    lastKnownEndpoints.set(token.environmentId, {
      accountId: token.accountId,
      label: token.label,
      endpoint: token.endpoint,
    });
  };
  const knownRelayEndpointFor = (
    environmentId: EnvironmentId,
    accountId: string,
    cached: Option.Option<TokenStore.RemoteDpopAccessToken>,
  ): { readonly endpoint: RelayManagedEndpoint; readonly label: string } | undefined => {
    if (Option.isSome(cached)) {
      if (cached.value.accountId !== undefined && cached.value.accountId !== accountId) {
        const stored = lastKnownEndpoints.get(environmentId);
        if (stored !== undefined && stored.accountId !== accountId) {
          lastKnownEndpoints.delete(environmentId);
        }
        return undefined;
      }
      rememberRelayEndpoint(cached.value);
      if (cached.value.endpoint.providerKind !== "manual") {
        return { endpoint: cached.value.endpoint, label: cached.value.label };
      }
    }
    const stored = lastKnownEndpoints.get(environmentId);
    if (stored === undefined) return undefined;
    if (stored.accountId !== undefined && stored.accountId !== accountId) {
      lastKnownEndpoints.delete(environmentId);
      return undefined;
    }
    return { endpoint: stored.endpoint, label: stored.label };
  };
  const bearerDescriptors = yield* Ref.make<
    ReadonlyMap<
      EnvironmentId,
      {
        readonly httpBaseUrl: string;
        readonly descriptor: ExecutionEnvironmentDescriptor;
        readonly validatedAtEpochMs: number;
      }
    >
  >(new Map());

  /**
   * Confirms a direct address still serves the expected environment before a
   * credential is sent there. A saved LAN address can belong to another
   * machine on a different network.
   */
  const verifyDirectEndpoint = Effect.fn("clientRuntime.connection.remote.verifyDirectEndpoint")(
    function* (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly httpBaseUrl: string;
      readonly connectionMethod: ClientConnectionMethod;
    }) {
      const now = yield* Clock.currentTimeMillis;
      const cachedDescriptor = (yield* Ref.get(bearerDescriptors)).get(input.expectedEnvironmentId);
      const canReuseDescriptor =
        cachedDescriptor?.httpBaseUrl === input.httpBaseUrl &&
        cachedDescriptor.validatedAtEpochMs + BEARER_DESCRIPTOR_CACHE_TTL_MS > now;
      // The route check that chose this address usually read its descriptor
      // moments ago; reuse that instead of another round trip.
      const checked = canReuseDescriptor
        ? Option.none<ExecutionEnvironmentDescriptor>()
        : Option.isSome(recentDescriptors)
          ? yield* recentDescriptors.value.recent(input.httpBaseUrl)
          : Option.none<ExecutionEnvironmentDescriptor>();
      const descriptor = canReuseDescriptor
        ? cachedDescriptor.descriptor
        : Option.isSome(checked)
          ? checked.value
          : yield* fetchDescriptor(
              input.httpBaseUrl,
              input.connectionMethod,
              connectRequestTimeoutMs,
            ).pipe(
              Effect.tap((fetched) =>
                Option.isSome(recentDescriptors)
                  ? recentDescriptors.value.remember(input.httpBaseUrl, fetched)
                  : Effect.void,
              ),
              Effect.provideService(HttpClient.HttpClient, httpClient),
            );
      if (descriptor.environmentId !== input.expectedEnvironmentId) {
        return yield* environmentMismatchError({
          expected: input.expectedEnvironmentId,
          actual: descriptor.environmentId,
        });
      }
      if (!canReuseDescriptor) {
        yield* Ref.update(bearerDescriptors, (current) => {
          const next = new Map(current);
          next.set(input.expectedEnvironmentId, {
            httpBaseUrl: input.httpBaseUrl,
            descriptor,
            validatedAtEpochMs: now,
          });
          return next;
        });
      }
      return descriptor;
    },
  );

  const described = (descriptor: ExecutionEnvironmentDescriptor) => ({
    environmentId: descriptor.environmentId,
    label: descriptor.label,
    descriptor,
  });

  const describeDirectEndpoint = Effect.fnUntraced(function* (
    input: Parameters<typeof verifyDirectEndpoint>[0] & SocketCredentialOptions,
  ) {
    if (opensBeforeDescriptor(input.httpBaseUrl, input)) {
      const now = yield* Clock.currentTimeMillis;
      const cachedDescriptor = (yield* Ref.get(bearerDescriptors)).get(input.expectedEnvironmentId);
      if (
        cachedDescriptor?.httpBaseUrl === input.httpBaseUrl &&
        cachedDescriptor.validatedAtEpochMs + BEARER_DESCRIPTOR_CACHE_TTL_MS > now
      ) {
        return described(cachedDescriptor.descriptor);
      }
      if (Option.isSome(recentDescriptors)) {
        const checked = yield* recentDescriptors.value.recent(input.httpBaseUrl);
        if (Option.isSome(checked) && checked.value.environmentId === input.expectedEnvironmentId) {
          return described(checked.value);
        }
      }
      return { environmentId: input.expectedEnvironmentId, skipDescriptor: true as const };
    }
    return described(yield* verifyDirectEndpoint(input));
  });

  const authorizeBearer = Effect.fn("clientRuntime.connection.remote.authorizeBearer")(
    function* (input: {
      readonly expectedEnvironmentId: Parameters<
        RemoteEnvironmentAuthorization["Service"]["authorizeBearer"]
      >[0]["expectedEnvironmentId"];
      readonly httpBaseUrl: string;
      readonly wsBaseUrl: string;
      readonly bearerToken: string;
      readonly connectionMethod: ClientConnectionMethod;
      readonly ticket?: SocketCredentialOptions["ticket"];
    }) {
      const description = yield* describeDirectEndpoint(input);
      const socket: RemoteSocket = sendsUpgradeHeaders(input.httpBaseUrl, input)
        ? yield* resolveRemoteWebSocketHeaderConnection({
            wsBaseUrl: input.wsBaseUrl,
            credential: { _tag: "Bearer", token: input.bearerToken },
            clientMetadata: presentation.metadata,
            connectionMethod: input.connectionMethod,
          })
        : {
            socketUrl: yield* resolveRemoteWebSocketConnectionUrl({
              wsBaseUrl: input.wsBaseUrl,
              httpBaseUrl: input.httpBaseUrl,
              bearerToken: input.bearerToken,
              clientMetadata: presentation.metadata,
              connectionMethod: input.connectionMethod,
              timeoutMs: connectRequestTimeoutMs,
            }).pipe(
              Effect.mapError(mapRemoteEnvironmentError),
              Effect.provideService(HttpClient.HttpClient, httpClient),
            ),
          };
      return {
        ...description,
        httpBaseUrl: input.httpBaseUrl,
        ...socket,
        httpAuthorization: {
          _tag: "Bearer" as const,
          token: input.bearerToken,
        },
      } satisfies AuthorizedRemoteEnvironment;
    },
  );

  const createSocketProof = (proof: Parameters<typeof signer.createProof>[0]) =>
    signer.createProof(proof).pipe(
      Effect.mapError(
        () =>
          new ConnectionBlockedError({
            reason: "configuration",
            detail:
              "This device could not sign in to the computer. Close SSHCode and open it again.",
          }),
      ),
    );

  const openDpopSocket = Effect.fn("clientRuntime.connection.remote.openDpopSocket")(
    function* (input: {
      readonly token: TokenStore.RemoteDpopAccessToken;
      readonly endpoint: { readonly httpBaseUrl: string; readonly wsBaseUrl: string };
      readonly connectionMethod: "relay" | "direct";
      readonly timeoutMs?: number;
      readonly ticket: SocketCredentialOptions["ticket"];
      readonly plaintextChosen?: boolean | undefined;
    }) {
      // The upgrade's proof is the `GET` one; a ticket request's says nothing about the socket.
      const createProof: typeof createSocketProof =
        input.plaintextChosen === true
          ? (proof) =>
              createSocketProof(
                proof.method === "GET" ? { ...proof, plaintextChosen: true } : proof,
              )
          : createSocketProof;
      if (sendsUpgradeHeaders(input.endpoint.httpBaseUrl, input)) {
        return yield* resolveRemoteWebSocketHeaderConnection({
          wsBaseUrl: input.endpoint.wsBaseUrl,
          credential: {
            _tag: "Dpop",
            accessToken: input.token.accessToken,
            createProof,
          },
          clientMetadata: presentation.metadata,
          connectionMethod: input.connectionMethod,
        });
      }
      const socketUrl = yield* resolveRemoteDpopWebSocketConnectionUrl({
        wsBaseUrl: input.endpoint.wsBaseUrl,
        httpBaseUrl: input.endpoint.httpBaseUrl,
        accessToken: input.token.accessToken,
        createProof,
        clientMetadata: presentation.metadata,
        connectionMethod: input.connectionMethod,
        timeoutMs: input.timeoutMs ?? connectRequestTimeoutMs,
      }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
      return { socketUrl } satisfies RemoteSocket;
    },
  );

  const sessionChanged = () =>
    new ConnectionBlockedError({
      reason: "authentication",
      detail: "Your T3 Connect sign-in changed. Sign in again to connect to this computer.",
      source: "cloud-session",
    });

  const assertSession = Effect.fnUntraced(function* (
    identity: ClientCapabilities.CloudSessionIdentity,
  ) {
    const current = yield* cloudSession.identity;
    if (Option.isNone(current) || current.value !== identity) {
      return yield* sessionChanged();
    }
  });

  /** Whether the stored token serves this sign-in. A tunnel route also needs the tunnel's address. */
  const isUsable = (
    token: TokenStore.RemoteDpopAccessToken,
    input: {
      readonly environmentId: EnvironmentId;
      readonly identity: ClientCapabilities.CloudSessionIdentity;
      readonly thumbprint: string;
      readonly direct: boolean;
      readonly rejectedAccessToken?: string | undefined;
    },
    now: number,
  ) => {
    const owner = tokenOwners.get(input.environmentId);
    return (
      token.environmentId === input.environmentId &&
      token.accountId === input.identity.accountId &&
      token.dpopThumbprint === input.thumbprint &&
      token.expiresAtEpochMs > now + DPOP_ACCESS_TOKEN_REFRESH_SKEW_MS &&
      token.accessToken !== input.rejectedAccessToken &&
      (input.direct || token.endpoint.providerKind !== "manual") &&
      (owner?.accessToken !== token.accessToken || owner.identity === input.identity)
    );
  };

  const usableToken = (input: Parameters<typeof isUsable>[1]) =>
    tokenLock.withPermits(1)(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const cached = yield* tokenStore.get(input.environmentId);
        return Option.filter(cached, (token) => isUsable(token, input, now));
      }),
    );

  // Called under tokenLock so a late rejection cannot remove a newer credential.
  const removeRejectedToken = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    accessToken: string,
  ) {
    const cached = yield* tokenStore.get(environmentId);
    if (Option.isSome(cached) && cached.value.accessToken === accessToken) {
      rememberRelayEndpoint(cached.value);
      yield* tokenStore.remove(environmentId);
      tokenOwners.delete(environmentId);
    }
    if (directTokens.get(environmentId)?.accessToken === accessToken) {
      directTokens.delete(environmentId);
      yield* cancelRelayRecheck(environmentId);
    }
  });

  const clearDirectTokenMarker = (environmentId: EnvironmentId, accessToken: string) =>
    tokenLock
      .withPermits(1)(
        Effect.gen(function* () {
          const cached = yield* tokenStore.get(environmentId);
          if (
            Option.isSome(cached) &&
            cached.value.accessToken === accessToken &&
            cached.value.directSignIn === true
          ) {
            yield* tokenStore.put(
              new TokenStore.RemoteDpopAccessToken({
                environmentId: cached.value.environmentId,
                ...(cached.value.accountId === undefined
                  ? {}
                  : { accountId: cached.value.accountId }),
                label: cached.value.label,
                endpoint: cached.value.endpoint,
                accessToken: cached.value.accessToken,
                expiresAtEpochMs: cached.value.expiresAtEpochMs,
                dpopThumbprint: cached.value.dpopThumbprint,
              }),
            );
          }
        }),
      )
      .pipe(Effect.ignore);

  const obtainBootstrap = Effect.fn("relay.connection.bootstrap.obtain")(function* (
    environmentId: EnvironmentId,
    identity: ClientCapabilities.CloudSessionIdentity,
  ) {
    yield* assertSession(identity);
    const clerkToken = yield* cloudSession.clerkToken.pipe(
      Effect.withSpan("relay.connection.cloudSessionToken.resolve"),
    );
    const deviceId = yield* deviceIdentity.deviceId.pipe(
      Effect.withSpan("relay.connection.deviceIdentity.resolve"),
    );
    yield* assertSession(identity);
    const connected = yield* relay
      .connectEnvironment({
        clerkToken,
        scopes: [RelayEnvironmentConnectScope],
        environmentId,
        ...(Option.isSome(deviceId) ? { deviceId: deviceId.value } : {}),
      })
      .pipe(Effect.mapError(mapManagedRelayError));
    if (connected.environmentId !== environmentId) {
      return yield* environmentMismatchError({
        expected: environmentId,
        actual: connected.environmentId,
      });
    }
    yield* assertSession(identity);
    return connected;
  });

  const exchangeDpopToken = Effect.fn("clientRuntime.connection.remote.exchangeDpopToken")(
    function* (
      environmentId: EnvironmentId,
      thumbprint: string,
      identity: ClientCapabilities.CloudSessionIdentity,
      bootstrap: Effect.Success<ReturnType<typeof obtainBootstrap>>,
    ) {
      const descriptor = yield* fetchDescriptor(
        bootstrap.endpoint.httpBaseUrl,
        "relay",
        connectRequestTimeoutMs,
      ).pipe(
        Effect.provideService(HttpClient.HttpClient, httpClient),
        Effect.withSpan("environment.authorization.descriptor"),
      );
      if (descriptor.environmentId !== environmentId) {
        return yield* environmentMismatchError({
          expected: environmentId,
          actual: descriptor.environmentId,
        });
      }
      if (Option.isSome(recentDescriptors)) {
        // The resolver checks protocol compatibility at this same relay address.
        yield* recentDescriptors.value.remember(bootstrap.endpoint.httpBaseUrl, descriptor);
      }
      const bootstrapProof = yield* signer
        .createProof({
          method: "POST",
          url: environmentEndpointUrl(bootstrap.endpoint.httpBaseUrl, "/oauth/token"),
        })
        .pipe(
          Effect.mapError(
            () =>
              new ConnectionBlockedError({
                reason: "configuration",
                detail:
                  "This device could not sign in to the computer. Close SSHCode and open it again.",
              }),
          ),
        );
      yield* assertSession(identity);
      const access = yield* exchangeRemoteDpopAccessToken({
        httpBaseUrl: bootstrap.endpoint.httpBaseUrl,
        credential: bootstrap.credential,
        dpopProof: bootstrapProof,
        clientMetadata: presentation.metadata,
        timeoutMs: connectRequestTimeoutMs,
      }).pipe(
        Effect.mapError(mapRemoteDpopEnvironmentError),
        Effect.provideService(HttpClient.HttpClient, httpClient),
        Effect.withSpan("environment.authorization.accessToken.exchange"),
      );
      const issuedAt = yield* Clock.currentTimeMillis;
      return new TokenStore.RemoteDpopAccessToken({
        environmentId: descriptor.environmentId,
        accountId: identity.accountId,
        label: descriptor.label,
        endpoint: bootstrap.endpoint,
        accessToken: access.access_token,
        expiresAtEpochMs: issuedAt + access.expires_in * 1_000,
        dpopThumbprint: thumbprint,
      });
    },
  );

  const persistIssuedToken = (
    identity: ClientCapabilities.CloudSessionIdentity,
    token: TokenStore.RemoteDpopAccessToken,
  ) =>
    tokenLock.withPermits(1)(
      Effect.gen(function* () {
        yield* assertSession(identity);
        yield* tokenStore
          .put(token)
          .pipe(Effect.withSpan("environment.authorization.accessToken.persist"));
        const current = yield* cloudSession.identity;
        if (Option.isNone(current) || current.value !== identity) {
          yield* removeRejectedToken(token.environmentId, token.accessToken);
          return yield* sessionChanged();
        }
        rememberRelayEndpoint(token);
        tokenOwners.set(token.environmentId, { accessToken: token.accessToken, identity });
        return token;
      }),
    );

  const relaySaidNo = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    identity: ClientCapabilities.CloudSessionIdentity,
    error: ConnectionBlockedError,
    fromRecheck = false,
  ) {
    // The answer can arrive after signing in again. It says nothing about the new sign-in,
    // not even one with the same account, which asks for itself.
    const current = yield* cloudSession.identity;
    if (Option.isSome(current) && current.value !== identity) return;
    // Before the wait: a direct sign-in under way sees it and keeps nothing.
    relayRefused.set(environmentId, identity);
    yield* cancelRelayRecheck(environmentId, !fromRecheck);
    // A key this device could not load is no answer from T3 Connect, so it ends with the app.
    if (error.source === "relay" && tokenStore.putRelayRefusal !== undefined) {
      yield* tokenStore
        .putRelayRefusal(
          new TokenStore.RelayDirectSignInRefusal({
            environmentId,
            accountId: identity.accountId,
          }),
        )
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not remember a sign-in refusal from T3 Connect.", { cause }),
          ),
        );
    }
    yield* signInLock(environmentId)(
      Effect.gen(function* () {
        const direct = directTokens.get(environmentId);
        if (direct?.identity !== identity) return;
        directTokens.delete(environmentId);
        yield* Deferred.fail(directRefusal(environmentId), error);
        yield* tokenLock.withPermits(1)(removeRejectedToken(environmentId, direct.accessToken));
      }),
    ).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not drop a sign-in T3 Connect refused.", { cause }),
      ),
    );
  });

  // The timer belongs to the app, so closing a computer's connection does not cancel it.
  // Only a confirmed removal or switch-off should end the checks on a saved route.
  const relayCheckStopped = (environmentId: EnvironmentId) =>
    Effect.gen(function* () {
      if (Option.isNone(savedTargets)) return false;
      // A computer saved under its own address can sign in with T3 Connect too.
      const targets = yield* savedTargets.value.list;
      if (!targets.some((target) => target.environmentId === environmentId)) return true;
      return (yield* savedTargets.value.listDisabled).includes(environmentId);
    }).pipe(Effect.orElseSucceed(() => false));

  /**
   * Re-asks T3 Connect with growing pauses after direct sign-in stood in for an outage, so a
   * removed phone or unlinked computer is caught soon rather than waiting up to an hour.
   */
  const scheduleRelayRecheck = (
    environmentId: EnvironmentId,
    identity: ClientCapabilities.CloudSessionIdentity,
    accessToken: string,
    expiresAtEpochMs: number,
  ) =>
    Effect.gen(function* () {
      const existing = directRelayRechecks.get(environmentId);
      if (existing?.accessToken === accessToken) return;
      if (existing !== undefined) {
        directRelayRechecks.delete(environmentId);
        yield* Fiber.interrupt(existing.fiber);
      }
      const run = Effect.gen(function* () {
        let delayMs = DIRECT_RELAY_RECHECK_INITIAL_MS;
        while (true) {
          const now = yield* Clock.currentTimeMillis;
          const active = directTokens.get(environmentId);
          if (active?.accessToken !== accessToken || now >= expiresAtEpochMs) return;
          const current = yield* cloudSession.identity;
          if (Option.isNone(current) || current.value !== identity) return;
          yield* Effect.sleep(Math.min(delayMs, expiresAtEpochMs - now));
          if (yield* relayCheckStopped(environmentId)) return;
          if (directTokens.get(environmentId)?.accessToken !== accessToken) return;
          if ((yield* Clock.currentTimeMillis) >= expiresAtEpochMs) return;
          const sessionAfterSleep = yield* cloudSession.identity;
          if (Option.isNone(sessionAfterSleep) || sessionAfterSleep.value !== identity) return;
          if (pendingTokens.has(environmentId)) {
            delayMs = Math.min(delayMs * 2, DIRECT_RELAY_RECHECK_MAX_MS);
            continue;
          }
          const outcome = yield* obtainBootstrap(environmentId, identity).pipe(
            (request) =>
              withReceiveIdleTimeout(relay.relayUrl, DPOP_AUTHORIZATION_TIMEOUT_MS, request, () =>
                Effect.fail(
                  new ConnectionTransientError({
                    reason: "timeout",
                    detail: "The computer did not renew the sign-in in time.",
                  }),
                ),
              ),
            Effect.result,
          );
          if (Result.isSuccess(outcome)) {
            yield* signInLock(environmentId)(
              Effect.gen(function* () {
                if (directTokens.get(environmentId)?.accessToken !== accessToken) return;
                yield* clearRelayRefusal(environmentId);
                directTokens.delete(environmentId);
                yield* clearDirectTokenMarker(environmentId, accessToken);
              }),
            );
            return;
          }
          // A temporarily unavailable cloud session skipped this check. The loop
          // already stops if the account actually changed or signed out.
          if (
            outcome.failure._tag === "ConnectionBlockedError" &&
            outcome.failure.source !== "cloud-session"
          ) {
            yield* relaySaidNo(environmentId, identity, outcome.failure, true);
            return;
          }
          delayMs = Math.min(delayMs * 2, DIRECT_RELAY_RECHECK_MAX_MS);
        }
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (directRelayRechecks.get(environmentId)?.accessToken === accessToken) {
              directRelayRechecks.delete(environmentId);
            }
          }),
        ),
      );
      const fiber = yield* Effect.forkIn(run, serviceScope);
      directRelayRechecks.set(environmentId, { accessToken, fiber });
    });

  /** Runs to its end even when a direct sign-in was faster, so a refusal is always heard. */
  const signInThroughRelay = (
    environmentId: EnvironmentId,
    thumbprint: string,
    identity: ClientCapabilities.CloudSessionIdentity,
  ) =>
    obtainBootstrap(environmentId, identity).pipe(
      Effect.tapError((error) =>
        error._tag === "ConnectionBlockedError" && error.source !== "cloud-session"
          ? relaySaidNo(environmentId, identity, error)
          : Effect.void,
      ),
      Effect.flatMap((bootstrap) =>
        signInLock(environmentId)(
          Effect.gen(function* () {
            yield* clearRelayRefusal(environmentId);
            yield* cancelRelayRecheck(environmentId);
            const priorDirect = directTokens.get(environmentId);
            directTokens.delete(environmentId);
            const direct = yield* usableToken({
              environmentId,
              identity,
              thumbprint,
              direct: false,
            });
            if (Option.isSome(direct)) {
              if (
                priorDirect !== undefined &&
                direct.value.accessToken === priorDirect.accessToken
              ) {
                yield* clearDirectTokenMarker(environmentId, priorDirect.accessToken);
              }
              return direct.value;
            }
            const token = yield* exchangeDpopToken(environmentId, thumbprint, identity, bootstrap);
            return yield* persistIssuedToken(identity, token);
          }),
        ),
      ),
    );

  interface DirectSignIn {
    readonly environmentId: EnvironmentId;
    readonly thumbprint: string;
    readonly identity: ClientCapabilities.CloudSessionIdentity;
    readonly target: { readonly httpBaseUrl: string; readonly wsBaseUrl: string };
    readonly knownRelay:
      | { readonly endpoint: RelayManagedEndpoint; readonly label: string }
      | undefined;
    readonly direct: boolean;
    readonly rejectedAccessToken?: string | undefined;
  }

  /** Signs in at the environment itself. Only the phone trusted on that computer is let in. */
  const signInDirectly = Effect.fn("clientRuntime.connection.remote.signInDirectly")(function* (
    input: DirectSignIn,
  ) {
    const { environmentId, identity, target } = input;
    const key = directKey(environmentId, target.httpBaseUrl);
    const connectionMethod = input.direct ? "direct" : "relay";
    const assertAllowed = Effect.gen(function* () {
      if (relayRefused.get(environmentId) === identity) {
        return yield* new ConnectionBlockedError({
          reason: "permission",
          detail: "T3 Connect refused this computer.",
          source: "relay",
        });
      }
      if (tokenStore.getRelayRefusal !== undefined) {
        // Unreadable now is no refusal, but no yes either: this try fails and the next one asks again.
        const stored = yield* tokenStore.getRelayRefusal(environmentId);
        if (Option.isSome(stored) && stored.value.accountId === identity.accountId) {
          relayRefused.set(environmentId, identity);
          return yield* new ConnectionBlockedError({
            reason: "permission",
            detail: "T3 Connect refused this computer.",
            source: "relay",
          });
        }
      }
      yield* assertSession(identity);
    });
    const declined = directDeclinedUntil.get(key);
    if (declined !== undefined && (yield* Clock.monotonicTimeNanos) < declined) {
      return yield* new ConnectionTransientError({
        reason: "remote-unavailable",
        detail: "This computer does not let this device sign in directly.",
      });
    }
    yield* assertAllowed;
    let label = input.knownRelay?.label ?? "";
    if (!addressAuthenticatesByTlsDnsName(target.httpBaseUrl)) {
      const descriptor = yield* verifyDirectEndpoint({
        expectedEnvironmentId: environmentId,
        httpBaseUrl: target.httpBaseUrl,
        connectionMethod,
      });
      label = descriptor.label;
    }
    const noteDeclined = (sinceNanos: bigint) => (error: RemoteEnvironmentAuthError) =>
      Effect.map(Clock.monotonicTimeNanos, (now) => {
        const tooOld =
          error._tag === "RemoteEnvironmentAuthUndeclaredStatusError" && error.status === 404;
        const refused =
          error._tag === "EnvironmentAuthInvalidError" &&
          error.dpopFailureReason === undefined &&
          now - sinceNanos < BigInt(DIRECT_CHALLENGE_FRESH_MS) * 1_000_000n;
        if (tooOld || refused) {
          directDeclinedUntil.set(key, now + BigInt(DIRECT_SIGN_IN_DECLINED_MS) * 1_000_000n);
        }
      });
    const askedAt = yield* Clock.monotonicTimeNanos;
    const challenge = yield* requestOwnerChallenge({
      httpBaseUrl: target.httpBaseUrl,
      timeoutMs: connectRequestTimeoutMs,
    }).pipe(
      Effect.tapError(noteDeclined(askedAt)),
      Effect.mapError(mapRemoteDpopEnvironmentError),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    return yield* signInLock(environmentId)(
      Effect.gen(function* () {
        const existing = yield* usableToken(input);
        if (Option.isSome(existing)) return existing.value;
        yield* assertAllowed;
        const access = yield* redeemOwnerChallenge({
          environmentId,
          httpBaseUrl: target.httpBaseUrl,
          challenge,
          createProof: createSocketProof,
          clientMetadata: presentation.metadata,
          timeoutMs: connectRequestTimeoutMs,
        }).pipe(
          Effect.tapError((error) =>
            error._tag === "ConnectionBlockedError" ? Effect.void : noteDeclined(askedAt)(error),
          ),
          Effect.mapError((error) =>
            error._tag === "ConnectionBlockedError" ? error : mapRemoteDpopEnvironmentError(error),
          ),
          Effect.provideService(HttpClient.HttpClient, httpClient),
        );
        yield* assertAllowed;
        const issuedAt = yield* Clock.currentTimeMillis;
        const token = yield* persistIssuedToken(
          identity,
          new TokenStore.RemoteDpopAccessToken({
            environmentId,
            accountId: identity.accountId,
            label,
            endpoint: input.knownRelay?.endpoint ?? {
              httpBaseUrl: target.httpBaseUrl,
              wsBaseUrl: target.wsBaseUrl,
              providerKind: "manual",
            },
            accessToken: access.access_token,
            expiresAtEpochMs: issuedAt + access.expires_in * 1_000,
            dpopThumbprint: input.thumbprint,
            directSignIn: true,
          }),
        );
        // A refusal of an earlier sign-in says nothing about this one.
        resetDoneDirectRefusal(environmentId);
        directTokens.set(environmentId, {
          accessToken: token.accessToken,
          expiresAtEpochMs: token.expiresAtEpochMs,
          identity,
        });
        if (pendingTokens.get(environmentId)?.identity !== identity) {
          yield* scheduleRelayRecheck(
            environmentId,
            identity,
            token.accessToken,
            token.expiresAtEpochMs,
          );
        }
        return token;
      }),
    );
  });

  /** One try per address, whoever asks and however many. None when it did not work. */
  const directToken = (input: DirectSignIn) =>
    Effect.gen(function* () {
      const key = directKey(input.environmentId, input.target.httpBaseUrl);
      const running = directSignIns.get(key);
      if (running?.identity === input.identity) return yield* running.token;
      const done = yield* Deferred.make<Option.Option<TokenStore.RemoteDpopAccessToken>>();
      const entry = { identity: input.identity, token: Deferred.await(done) };
      directSignIns.set(key, entry);
      yield* signInDirectly(input).pipe(
        Effect.option,
        Effect.onExit((exit) =>
          Effect.suspend(() => {
            if (directSignIns.get(key) === entry) directSignIns.delete(key);
            return Deferred.done(done, exit);
          }),
        ),
        // One caller's timeout must not cancel it for the others.
        Effect.forkIn(serviceScope),
      );
      return yield* entry.token;
    });

  /** Only a phone's key can be trusted, so the web and desktop apps have nothing to try. */
  const mayBeTrustedPhone =
    presentation.metadata.surface !== "web" && presentation.metadata.surface !== "desktop";

  /**
   * T3 Connect first. When it has not answered after a moment, or could not, the environment
   * itself is asked as well. T3 Connect's own yes or no counts whenever it comes first, and its
   * no also counts later (`relaySaidNo`).
   */
  const fallBackToDirect = (
    relayed: Effect.Effect<TokenStore.RemoteDpopAccessToken, ConnectionAttemptError>,
    direct: Effect.Effect<Option.Option<TokenStore.RemoteDpopAccessToken>>,
  ) =>
    Effect.gen(function* () {
      const relayAnswer = Effect.result(relayed);
      let directFailed = false;
      const early = yield* Effect.timeoutOption(relayAnswer, directAuthFallbackDelayMs);
      const answer = Option.isSome(early)
        ? early.value
        : yield* Effect.raceFirst(
            relayAnswer,
            Effect.flatMap(
              direct,
              Option.match({
                onNone: () => {
                  directFailed = true;
                  return Effect.never;
                },
                onSome: (token) => Effect.succeed(Result.succeed(token)),
              }),
            ),
          );
      if (Result.isSuccess(answer)) return answer.success;
      if (answer.failure._tag === "ConnectionBlockedError") return yield* answer.failure;
      const token = directFailed ? Option.none() : yield* direct;
      return Option.isSome(token) ? token.value : yield* answer.failure;
    });

  const getDpopToken = Effect.fn("clientRuntime.connection.remote.getDpopToken")(function* (
    input: Parameters<RemoteEnvironmentAuthorization["Service"]["authorizeDpopHttp"]>[0],
  ) {
    const session = yield* cloudSession.identity;
    if (Option.isNone(session)) {
      return yield* sessionChanged();
    }
    const identity = session.value;
    const thumbprint = yield* signer.thumbprint.pipe(
      Effect.mapError(
        () =>
          new ConnectionBlockedError({
            reason: "configuration",
            detail: "This device's key could not be read. Close SSHCode and open it again.",
          }),
      ),
      Effect.withSpan("environment.authorization.dpopKey.resolve"),
    );
    const selected = yield* tokenLock.withPermits(1)(
      Effect.gen(function* () {
        yield* assertSession(identity);
        const now = yield* Clock.currentTimeMillis;
        const cached = yield* tokenStore
          .get(input.expectedEnvironmentId)
          .pipe(Effect.withSpan("environment.authorization.accessToken.cache"));
        const knownRelay = knownRelayEndpointFor(
          input.expectedEnvironmentId,
          identity.accountId,
          cached,
        );
        const signIn = {
          environmentId: input.expectedEnvironmentId,
          identity,
          thumbprint,
          direct: input.directEndpoint !== undefined,
          rejectedAccessToken: input.rejectedAccessToken,
        };
        if (Option.isSome(cached) && isUsable(cached.value, signIn, now)) {
          tokenOwners.set(input.expectedEnvironmentId, {
            accessToken: cached.value.accessToken,
            identity,
          });
          if (cached.value.directSignIn === true) {
            if (
              directTokens.get(input.expectedEnvironmentId)?.accessToken !==
              cached.value.accessToken
            ) {
              directTokens.set(input.expectedEnvironmentId, {
                accessToken: cached.value.accessToken,
                expiresAtEpochMs: cached.value.expiresAtEpochMs,
                identity,
              });
            }
            if (pendingTokens.get(input.expectedEnvironmentId)?.identity !== identity) {
              yield* scheduleRelayRecheck(
                input.expectedEnvironmentId,
                identity,
                cached.value.accessToken,
                cached.value.expiresAtEpochMs,
              );
            }
          }
          return { token: Effect.succeed(cached.value), fromCache: true };
        }
        if (input.rejectedAccessToken !== undefined) {
          yield* removeRejectedToken(input.expectedEnvironmentId, input.rejectedAccessToken);
        }
        const target = input.directEndpoint ?? knownRelay?.endpoint;
        const besideDirect = (
          relayed: Effect.Effect<TokenStore.RemoteDpopAccessToken, ConnectionAttemptError>,
        ) =>
          target === undefined || !mayBeTrustedPhone
            ? relayed
            : fallBackToDirect(relayed, directToken({ ...signIn, target, knownRelay }));
        const pending = pendingTokens.get(input.expectedEnvironmentId);
        if (pending?.identity === identity && pending.thumbprint === thumbprint) {
          return { token: besideDirect(pending.token), fromCache: false };
        }

        const id = {};
        const fiber = yield* signInThroughRelay(
          input.expectedEnvironmentId,
          thumbprint,
          identity,
        ).pipe(
          (request) =>
            withReceiveIdleTimeout(relay.relayUrl, DPOP_AUTHORIZATION_TIMEOUT_MS, request, () =>
              Effect.fail(
                new ConnectionTransientError({
                  reason: "timeout",
                  detail: "The computer did not renew the sign-in in time.",
                }),
              ),
            ),
          Effect.tapError((error) => {
            if (error._tag !== "ConnectionTransientError") return Effect.void;
            const active = directTokens.get(input.expectedEnvironmentId);
            return active !== undefined && active.identity === identity
              ? scheduleRelayRecheck(
                  input.expectedEnvironmentId,
                  identity,
                  active.accessToken,
                  active.expiresAtEpochMs,
                )
              : Effect.void;
          }),
          Effect.ensuring(
            tokenLock.withPermits(1)(
              Effect.sync(() => {
                if (pendingTokens.get(input.expectedEnvironmentId)?.id === id) {
                  pendingTokens.delete(input.expectedEnvironmentId);
                }
              }),
            ),
          ),
          // One caller's timeout must not cancel renewal for other HTTP requests.
          Effect.forkIn(serviceScope),
        );
        const token = Fiber.join(fiber);
        pendingTokens.set(input.expectedEnvironmentId, { id, identity, thumbprint, token });
        return { token: besideDirect(token), fromCache: false };
      }),
    );
    yield* Effect.annotateCurrentSpan({
      "connection.remote_token_cache": selected.fromCache ? "hit" : "miss",
    });
    const token = yield* selected.token;
    yield* assertSession(identity);
    return { token, fromCache: selected.fromCache, identity };
  });

  const httpAuthorization = (
    token: TokenStore.RemoteDpopAccessToken,
    httpBaseUrl = token.endpoint.httpBaseUrl,
  ): AuthorizedRemoteHttpEnvironment => ({
    environmentId: token.environmentId,
    label: token.label,
    httpBaseUrl,
    httpAuthorization: {
      _tag: "Dpop",
      accessToken: token.accessToken,
      expiresAtEpochMs: token.expiresAtEpochMs,
    },
  });

  const authorizeDpop = Effect.fn("clientRuntime.connection.remote.authorizeDpop")(function* (
    input: Parameters<RemoteEnvironmentAuthorization["Service"]["authorizeDpop"]>[0],
  ) {
    const endpoint = input.directEndpoint;
    const connectionMethod = endpoint === undefined ? "relay" : "direct";
    const directDescription =
      endpoint === undefined
        ? undefined
        : yield* describeDirectEndpoint({
            expectedEnvironmentId: input.expectedEnvironmentId,
            httpBaseUrl: endpoint.httpBaseUrl,
            connectionMethod: "direct",
            ticket: input.ticket,
          });
    const authorized = (
      token: TokenStore.RemoteDpopAccessToken,
      socket: RemoteSocket,
      fromCache: boolean,
    ): AuthorizedRemoteEnvironment => {
      const targetEndpoint = endpoint ?? token.endpoint;
      const skipRelayDescriptor =
        directDescription === undefined && opensBeforeDescriptor(targetEndpoint.httpBaseUrl, input);
      const skipDescriptor =
        (directDescription !== undefined && "skipDescriptor" in directDescription) ||
        skipRelayDescriptor;
      const skippedCachedRelay = fromCache && endpoint === undefined && skipRelayDescriptor;
      const { label: cachedTokenLabel, ...httpAuth } = httpAuthorization(
        token,
        endpoint?.httpBaseUrl,
      );
      return {
        ...httpAuth,
        ...socket,
        ...(directDescription !== undefined
          ? directDescription
          : skipRelayDescriptor
            ? { environmentId: input.expectedEnvironmentId, skipDescriptor: true as const }
            : { label: cachedTokenLabel }),
        ...(skipDescriptor ? { skipDescriptor: true as const } : {}),
        ...(skippedCachedRelay ? { fromCachedRelayToken: true as const } : {}),
      };
    };
    let selected = yield* getDpopToken(input);
    if (selected.fromCache) {
      const cachedSocket = yield* openDpopSocket({
        token: selected.token,
        endpoint: endpoint ?? selected.token.endpoint,
        connectionMethod,
        timeoutMs: connectRequestTimeoutMs,
        ticket: input.ticket,
        plaintextChosen: input.plaintextChosen,
      }).pipe(Effect.result);
      if (Result.isSuccess(cachedSocket)) {
        yield* assertSession(selected.identity);
        return authorized(selected.token, cachedSocket.success, true);
      }
      if (cachedSocket.failure._tag === "ConnectionBlockedError") {
        return yield* mapDpopSocketError(cachedSocket.failure);
      }
      if (
        cachedSocket.failure._tag === "RemoteEnvironmentAuthTimeoutError" ||
        cachedSocket.failure._tag === "RemoteEnvironmentAuthFetchError"
      ) {
        // Silence is not a rejected credential. Keep it for the next route or
        // reconnect instead of adding a bootstrap and token exchange to a slow link.
        return yield* mapDpopSocketError(cachedSocket.failure);
      }
      // An unreachable direct address says nothing about the token, so keep
      // it for the T3 Connect route rather than forcing a relay round trip.
      // A rejected token falls through and is replaced like on the tunnel.
      if (endpoint !== undefined && cachedSocket.failure._tag !== "EnvironmentAuthInvalidError") {
        return yield* mapDpopSocketError(cachedSocket.failure);
      }
      selected = yield* getDpopToken({
        ...input,
        rejectedAccessToken: selected.token.accessToken,
      });
    }
    const socket = yield* openDpopSocket({
      token: selected.token,
      endpoint: endpoint ?? selected.token.endpoint,
      connectionMethod,
      ticket: input.ticket,
      plaintextChosen: input.plaintextChosen,
    }).pipe(Effect.result);
    if (Result.isFailure(socket)) {
      // A direct address that refuses the socket says nothing about the token.
      if (
        socket.failure._tag !== "RemoteEnvironmentAuthTimeoutError" &&
        socket.failure._tag !== "RemoteEnvironmentAuthFetchError" &&
        (endpoint === undefined || socket.failure._tag === "ConnectionBlockedError")
      ) {
        yield* tokenLock.withPermits(1)(
          removeRejectedToken(input.expectedEnvironmentId, selected.token.accessToken),
        );
      }
      return yield* mapDpopSocketError(socket.failure);
    }
    yield* assertSession(selected.identity);
    return authorized(selected.token, socket.success, false);
  });

  return RemoteEnvironmentAuthorization.of({
    authorizeBearer,
    authorizeDpop: (input) =>
      authorizeDpop(input).pipe(Effect.withSpan("environment.authorization")),
    setUpgradeHeadersRefused: Effect.fnUntraced(function* (httpBaseUrl, refused) {
      yield* Effect.sync(() => {
        if (refused) headerRefusingHosts.add(httpBaseUrl);
        else headerRefusingHosts.delete(httpBaseUrl);
      });
    }),
    proveSessionHandshake: (input) =>
      createSocketProof({
        method: "GET",
        url: input.url,
        accessToken: input.token,
        handshake: input.handshake,
      }),
    evictCachedDpopToken: Effect.fnUntraced(function* (environmentId, accessToken) {
      yield* tokenLock
        .withPermits(1)(removeRejectedToken(environmentId, accessToken))
        .pipe(Effect.ignore);
    }),
    directSignInRefused: (environmentId) =>
      Effect.suspend(() => Deferred.await(directRefusal(environmentId))),
    // Each exchange has a span; this worker lives as long as the socket.
    renewDpopBeforeExpiry: Effect.fnUntraced(function* (input) {
      let expiresAtEpochMs = input.expiresAtEpochMs;
      let now = yield* Clock.currentTimeMillis;
      while (now < expiresAtEpochMs) {
        yield* Effect.sleep(
          Math.max(5_000, expiresAtEpochMs - DPOP_ACCESS_TOKEN_REFRESH_SKEW_MS - now),
        );
        const renewed = yield* getDpopToken({
          expectedEnvironmentId: input.expectedEnvironmentId,
          ...(input.directEndpoint === undefined ? {} : { directEndpoint: input.directEndpoint }),
        }).pipe(
          Effect.map(({ token }) => token.expiresAtEpochMs),
          Effect.withSpan("environment.authorization.renewSocket"),
          withRelayClientTracing,
          Effect.catchTags({ ConnectionTransientError: () => Effect.succeed(expiresAtEpochMs) }),
        );
        expiresAtEpochMs = Math.max(expiresAtEpochMs, renewed);
        now = yield* Clock.currentTimeMillis;
      }
    }),
    authorizeDpopHttp: (input) =>
      getDpopToken(input).pipe(
        Effect.map(({ token }) => httpAuthorization(token, input.directEndpoint?.httpBaseUrl)),
        Effect.withSpan("environment.authorization.http"),
        withRelayClientTracing,
      ),
  });
});

export const layer = Layer.effect(RemoteEnvironmentAuthorization, make);
