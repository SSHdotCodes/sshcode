import {
  type ClientConnectionMethod,
  EnvironmentId,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts";
import { RelayEnvironmentConnectScope } from "@t3tools/contracts/relay";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import {
  exchangeRemoteDpopAccessToken,
  type RemoteEnvironmentAuthError,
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
import { addressKeepsItsHost } from "../connection/routes.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import { withReceiveIdleTimeout } from "../connection/networkTiming.ts";
import { ConnectionTimings } from "../connection/timings.ts";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import { WebSocketUpgradeHeaders } from "../rpc/session.ts";
import * as TokenStore from "./tokenStore.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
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
    }) => Effect.Effect<void, ConnectionBlockedError>;
    readonly authorizeDpopHttp: (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly rejectedAccessToken?: string;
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
// Evicts a half-open OS keep-alive socket on foreground resume without aborting non-idempotent RPCs.
// Relay links over high-RTT cellular can exceed 500 ms legitimately, so give relay descriptors more headroom.
const FIRST_DIRECT_DESCRIPTOR_TIMEOUT_MS = 500;
const FIRST_RELAY_DESCRIPTOR_TIMEOUT_MS = 1_500;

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
  const firstAttemptTimeoutMs =
    connectionMethod === "relay"
      ? FIRST_RELAY_DESCRIPTOR_TIMEOUT_MS
      : FIRST_DIRECT_DESCRIPTOR_TIMEOUT_MS;
  if (timeoutMs > firstAttemptTimeoutMs) {
    return yield* fetchRemoteEnvironmentDescriptor({
      httpBaseUrl,
      timeoutMs: firstAttemptTimeoutMs,
    }).pipe(
      Effect.catchTags({
        RemoteEnvironmentAuthTimeoutError: () =>
          fetchRemoteEnvironmentDescriptor({
            httpBaseUrl,
            timeoutMs: timeoutMs - firstAttemptTimeoutMs,
          }),
      }),
      Effect.mapError((error) => mapRemoteEnvironmentError(error, connectionMethod)),
    );
  }
  return yield* fetchRemoteEnvironmentDescriptor({ httpBaseUrl, timeoutMs }).pipe(
    Effect.mapError((error) => mapRemoteEnvironmentError(error, connectionMethod)),
  );
});

export const make = Effect.gen(function* () {
  const serviceScope = yield* Scope.Scope;
  const signer = yield* ManagedRelay.ManagedRelayDpopSigner;
  const relay = yield* ManagedRelay.ManagedRelayClient;
  const cloudSession = yield* ClientCapabilities.CloudSession;
  const deviceIdentity = yield* ClientCapabilities.RelayDeviceIdentity;
  const presentation = yield* ClientCapabilities.ClientPresentation;
  const tokenStore = yield* TokenStore.RemoteDpopAccessTokenStore;
  const httpClient = yield* HttpClient.HttpClient;
  const recentDescriptors = yield* Effect.serviceOption(RecentEnvironmentDescriptors);
  const { connectRequestTimeoutMs } = yield* ConnectionTimings;
  const upgradeHeaders = yield* WebSocketUpgradeHeaders;
  const headerRefusingHosts = new Set<string>();
  const sendsUpgradeHeaders = (httpBaseUrl: string, { ticket }: SocketCredentialOptions) =>
    upgradeHeaders && ticket !== true && !headerRefusingHosts.has(httpBaseUrl);
  // TLS or loopback proves the host without a preflight HTTP descriptor read; the open WS's
  // first ServerConfig validates environmentId and protocol compatibility directly.
  // Plain non-loopback http: MUST always verify GET /.well-known/t3/environment first.
  const opensBeforeDescriptor = (httpBaseUrl: string, credentialOptions: SocketCredentialOptions) =>
    sendsUpgradeHeaders(httpBaseUrl, credentialOptions) && addressKeepsItsHost(httpBaseUrl);
  const tokenLock = yield* Semaphore.make(1);
  const tokenOwners = new Map<
    EnvironmentId,
    { readonly accessToken: string; readonly identity: ClientCapabilities.CloudSessionIdentity }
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
            detail: "Could not create the websocket authorization proof.",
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
      detail: "Your cloud sign-in changed. Sign in again to authorize the environment.",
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

  // Called under tokenLock so a late rejection cannot remove a newer credential.
  const removeRejectedToken = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    accessToken: string,
  ) {
    const cached = yield* tokenStore.get(environmentId);
    if (Option.isSome(cached) && cached.value.accessToken === accessToken) {
      yield* tokenStore.remove(environmentId);
      tokenOwners.delete(environmentId);
    }
  });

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
    ) {
      const bootstrap = yield* obtainBootstrap(environmentId, identity);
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
                detail: "Could not create the environment authorization proof.",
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
            detail: "Could not load the environment authorization key.",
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
        const owner = tokenOwners.get(input.expectedEnvironmentId);
        if (
          Option.isSome(cached) &&
          cached.value.environmentId === input.expectedEnvironmentId &&
          cached.value.accountId === identity.accountId &&
          cached.value.dpopThumbprint === thumbprint &&
          cached.value.expiresAtEpochMs > now + DPOP_ACCESS_TOKEN_REFRESH_SKEW_MS &&
          cached.value.accessToken !== input.rejectedAccessToken &&
          (owner?.accessToken !== cached.value.accessToken || owner.identity === identity)
        ) {
          tokenOwners.set(input.expectedEnvironmentId, {
            accessToken: cached.value.accessToken,
            identity,
          });
          return { token: Effect.succeed(cached.value), fromCache: true };
        }
        if (input.rejectedAccessToken !== undefined) {
          yield* removeRejectedToken(input.expectedEnvironmentId, input.rejectedAccessToken);
        }
        const pending = pendingTokens.get(input.expectedEnvironmentId);
        if (pending?.identity === identity && pending.thumbprint === thumbprint) {
          return { token: pending.token, fromCache: false };
        }

        const id = {};
        const fiber = yield* exchangeDpopToken(
          input.expectedEnvironmentId,
          thumbprint,
          identity,
        ).pipe(
          Effect.flatMap((token) =>
            tokenLock.withPermits(1)(
              Effect.gen(function* () {
                yield* assertSession(identity);
                yield* tokenStore
                  .put(token)
                  .pipe(Effect.withSpan("environment.authorization.accessToken.persist"));
                const current = yield* cloudSession.identity;
                if (Option.isNone(current) || current.value !== identity) {
                  yield* removeRejectedToken(input.expectedEnvironmentId, token.accessToken);
                  return yield* sessionChanged();
                }
                tokenOwners.set(input.expectedEnvironmentId, {
                  accessToken: token.accessToken,
                  identity,
                });
                if (pendingTokens.get(input.expectedEnvironmentId)?.id === id) {
                  pendingTokens.delete(input.expectedEnvironmentId);
                }
                return token;
              }),
            ),
          ),
          (request) =>
            withReceiveIdleTimeout(relay.relayUrl, DPOP_AUTHORIZATION_TIMEOUT_MS, request, () =>
              Effect.fail(
                new ConnectionTransientError({
                  reason: "timeout",
                  detail: "Timed out renewing the environment credential.",
                }),
              ),
            ),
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
        return { token, fromCache: false };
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
        Effect.map(({ token }) => httpAuthorization(token)),
        Effect.withSpan("environment.authorization.http"),
        withRelayClientTracing,
      ),
  });
});

export const layer = Layer.effect(RemoteEnvironmentAuthorization, make);
