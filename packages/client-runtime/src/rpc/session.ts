import {
  type EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  type ServerConfig,
  type ServerConfigStreamEvent,
  type ServerProvider,
  WsSubscribeServerConfigRpc,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Exit from "effect/Exit";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as Rpc from "effect/rpc/Rpc";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";
import { makeE2eRpcSocket } from "@t3tools/shared/e2e/client/rpcSocket";
import type { SessionCredential } from "@t3tools/shared/e2e/client/socket";

import {
  bootstrapFramePayloadsOf,
  gateSocketReader,
  makeBootstrapProtocolAdapter,
} from "./bootstrapProtocol.ts";
import { inflatingJson, withMessageCompression } from "./messageCompression.ts";
import { withFastStreamCodecs } from "./fastCodec.ts";
import { E2eClient } from "../e2e/client.ts";
import { e2eConnectionError } from "../e2e/failures.ts";
import { inflateRpcBounded } from "../e2e/inflate.ts";
import type { E2eSessionHandle } from "../e2e/registry.ts";
import { makeWsRpcProtocolClient, type WsRpcProtocolClient } from "./protocol.ts";
import { ConnectionTimings } from "../connection/timings.ts";
import { NetworkTiming, RequestProgress, makeNetworkTiming } from "../connection/networkTiming.ts";
import { NETWORK_BLOCKING_HINT } from "../errors/network.ts";
import type {
  ConnectionAttemptError,
  PreparedConnection,
  SessionModeLogin,
} from "../connection/model.ts";
import {
  ConnectionBlockedError,
  ConnectionTransientError as ConnectionTransientErrorClass,
  displayBaseUrl,
} from "../connection/model.ts";
import {
  applyServerConfigProjection,
  type ServerConfigProjection,
  withoutEnvironmentThemes,
} from "../state/serverConfigProjection.ts";
import { orchestrationProtocolCompatibilityError } from "../connection/compatibility.ts";
import { environmentMismatchError } from "../connection/errors.ts";
import { markLoad } from "../loadMarks.ts";
import * as Persistence from "../platform/persistence.ts";
import { savedDigest, usableDigest, withSavedCatalogDigests } from "../platform/savedDigest.ts";

/** A session-mode login for the shared client: its proof is made for the handshake it is given. */
const sessionLogin =
  (login: SessionModeLogin) =>
  (handshake: string): Promise<SessionCredential> =>
    Effect.runPromise(login.prove(handshake)).then((dpop) => ({
      url: login.url,
      ...(login.authorization === undefined ? {} : { authorization: login.authorization }),
      dpop,
    }));

/**
 * @public
 * Whether this platform's WebSocket can send headers on the upgrade. A browser's
 * cannot, so it authenticates with a ticket in the socket URL instead.
 */
export class WebSocketUpgradeHeaders extends Context.Reference<boolean>(
  "@t3tools/client-runtime/rpc/session/WebSocketUpgradeHeaders",
  { defaultValue: () => false },
) {}

/** A platform socket that keeps the HTTP status of a refused upgrade, which a browser's hides. */
export interface WebSocketWithUpgradeStatus extends Socket.WebSocketLike {
  readonly upgradeStatus?: number | undefined;
}

/**
 * @public
 * Told when a header-authorized socket passed validation, so a platform can open the same
 * socket before its app code loads at the next launch. `socketUrl` is the URL the socket used.
 */
export class HeaderSocketValidated extends Context.Reference<
  (input: {
    readonly prepared: PreparedConnection;
    readonly socketUrl: string;
  }) => Effect.Effect<void>
>("@t3tools/client-runtime/rpc/session/HeaderSocketValidated", {
  defaultValue: () => () => Effect.void,
}) {}

/**
 * @public
 * Optional persistent SHA-256 digest cache for `ServerConfig` snapshots so cold starts
 * can send `knownConfigDigest` on RTT #1 before SQLite cache hydration finishes.
 */
export interface ServerConfigDigestCacheService {
  readonly getSync: (environmentId: EnvironmentId) => string | undefined;
  readonly set: (environmentId: EnvironmentId, digest: string) => void;
}

export class ServerConfigDigestCache extends Context.Reference<ServerConfigDigestCacheService>(
  "@t3tools/client-runtime/rpc/session/ServerConfigDigestCache",
  {
    defaultValue: () => ({
      getSync: () => undefined,
      set: () => {},
    }),
  },
) {}

/** @public The URL a session's socket dials for a prepared connection. */
export function sessionSocketUrl(
  preparedSocketUrl: string,
  options?: { readonly messageCompression?: boolean },
): string {
  return options?.messageCompression === true
    ? withMessageCompression(preparedSocketUrl)
    : preparedSocketUrl;
}

const upgradeStatusOf = (socket: Socket.WebSocketLike | undefined) =>
  socket !== undefined && "upgradeStatus" in socket && typeof socket.upgradeStatus === "number"
    ? socket.upgradeStatus
    : undefined;

export interface RpcSession {
  readonly client: WsRpcProtocolClient;
  /** Optional raw RPC protocol context for dynamically merged extension RPC groups. */
  readonly protocol?: Context.Context<RpcClient.Protocol>;
  /** The exact URL dialed by this session's socket (including compression params when enabled). */
  readonly socketUrl?: string;
  /** The HTTP base URL of the route this session opened against. */
  readonly httpBaseUrl?: string;
  /** The prepared route connection this session opened against. */
  readonly prepared?: PreparedConnection;
  readonly initialConfig: Effect.Effect<ServerConfig, ConnectionAttemptError>;
  /** Replays snapshots from the session's existing config stream. */
  readonly configSnapshots?: Stream.Stream<ServerConfig>;
  readonly subscribeServerConfig: (
    input: ServerConfigSubscriptionInput,
  ) => ServerConfigSubscription;
  readonly ready: Effect.Effect<void, ConnectionAttemptError>;
  /** Socket handshake duration, excluding the initial config's server and decode work. */
  readonly openDurationMs?: Effect.Effect<number>;
  /**
   * Smoothed heartbeat round trip on this socket, and when the latest pong
   * arrived (monotonic nanoseconds). Undefined until a pong answers.
   */
  readonly pingRoundTrip?: Effect.Effect<
    { readonly milliseconds: number; readonly measuredAt: bigint } | undefined
  >;
  /** Last received transport bytes, including an incomplete compressed message. */
  readonly receivedAt?: Effect.Effect<bigint>;
  /** Progress for heartbeat checks. A pushed update can arrive on a one-way socket. */
  readonly silenceSince?: Effect.Effect<bigint>;
  /** RPC response progress, including compressed parts, excluding control frames. */
  readonly rpcReceivedAt?: Effect.Effect<bigint>;
  /** Inbound WebSocket message frames delivered on this session's socket. */
  readonly inboundFrames?: Effect.Effect<number>;
  /** Whether a request has been sent on this socket without any subsequent inbound frame. */
  readonly awaitingReply?: Effect.Effect<boolean>;
  readonly responseTimeoutMs?: (minimumMs: number) => Effect.Effect<number>;
  readonly probe: Effect.Effect<void, ConnectionAttemptError>;
  readonly closed: Effect.Effect<never, ConnectionAttemptError>;
}

/**
 * Both config streams below run through applyServerConfigProjection, which
 * restores the provider catalogs a compact delta leaves out.
 */
function withCatalogReuse(input: ServerConfigSubscriptionInput): ServerConfigSubscriptionInput {
  return input.compactProviders === true
    ? { ...input, reuseProviderCatalogs: true, reuseWorkspaceCatalogs: true }
    : input;
}

export interface RpcSessionOptions {
  readonly environmentThemes?: boolean;
  readonly chatTabs?: boolean;
  readonly usageLimitSources?: boolean;
  /** This client answers /usage-limits itself, so the server may advertise it. */
  readonly usageLimitsCommand?: boolean;
  readonly compactProviders?: boolean;
  /**
   * With `compactProviders`, keep each environment's provider catalogs between
   * sessions (from the environment cache after a launch) and report them, so a
   * reconnect is not sent catalogs it already holds.
   */
  readonly heldCatalogs?: boolean;
  /**
   * Ask the server to deflate large messages itself, for a WebSocket that
   * cannot negotiate permessage-deflate (React Native's on iOS).
   */
  readonly messageCompression?: boolean;
}

export class RpcSessionFactory extends Context.Service<
  RpcSessionFactory,
  {
    readonly connect: (
      connection: PreparedConnection,
    ) => Effect.Effect<RpcSession, ConnectionAttemptError, Scope.Scope>;
  }
>()("@t3tools/client-runtime/rpc/session/RpcSessionFactory") {}

type InitialConfigError = Effect.Error<
  ReturnType<WsRpcProtocolClient[typeof WS_METHODS.serverGetConfig]>
>;
type ProbeError = Effect.Error<ReturnType<WsRpcProtocolClient[typeof WS_METHODS.serverProbe]>>;
type ServerConfigSubscriptionError =
  | Rpc.ErrorExit<typeof WsSubscribeServerConfigRpc>
  | RpcClientError.RpcClientError;
type ServerConfigSubscription = Stream.Stream<
  ServerConfigStreamEvent & { readonly configDigest?: string },
  ServerConfigSubscriptionError
>;
type ServerConfigSubscriptionInput = Parameters<
  WsRpcProtocolClient[typeof WS_METHODS.subscribeServerConfig]
>[0];
type EnvironmentThemesUpdatedEvent = Extract<
  ServerConfigStreamEvent,
  { readonly type: "environmentThemesUpdated" }
>;
type UsageLimitSourcesUpdatedEvent = Extract<
  ServerConfigStreamEvent,
  { readonly type: "usageLimitSourcesUpdated" }
>;

interface ServerConfigReplayState {
  readonly configDigest: string | undefined;
  readonly projection: ServerConfigProjection;
  readonly revision: number;
  readonly themesEvent: EnvironmentThemesUpdatedEvent | undefined;
  readonly sourcesEvent: UsageLimitSourcesUpdatedEvent | undefined;
}

interface BufferedServerConfigEvent {
  readonly event: ServerConfigStreamEvent;
  readonly replay: ServerConfigReplayState;
  readonly revision: number;
}

function serverConfigReplayEvents(
  state: ServerConfigReplayState,
): ReadonlyArray<ServerConfigStreamEvent> {
  const snapshot = {
    version: 1 as const,
    type: "snapshot" as const,
    config: withoutEnvironmentThemes(state.projection.config),
    ...(state.configDigest === undefined ? {} : { configDigest: state.configDigest }),
  };
  return [
    snapshot,
    ...(state.themesEvent === undefined ? [] : [state.themesEvent]),
    ...(state.sourcesEvent === undefined ? [] : [state.sourcesEvent]),
  ];
}

const isSocketErrorReason = Schema.is(Socket.SocketErrorReason);

function mapSessionRpcError(
  error: InitialConfigError | ProbeError | ServerConfigSubscriptionError,
  networkHint: string,
): ConnectionAttemptError {
  switch (error._tag) {
    case "EnvironmentAuthorizationError":
      return new ConnectionBlockedError({
        reason: "permission",
        detail: error.message,
      });
    case "KeybindingsConfigParseError":
    case "ServerSettingsError":
      return new ConnectionTransientErrorClass({
        reason: "remote-unavailable",
        detail: error.message,
      });
    case "RpcClientError":
      return new ConnectionTransientErrorClass({
        reason: "transport",
        detail: `${error.message}${isSocketErrorReason(error.reason) ? networkHint : ""}`,
      });
  }
}

// If a 5s watchdog sleep wakes this long after it started, the OS suspended the
// process (iOS backgrounding, macOS sleep). Give the resumed socket one grace
// interval to drain buffered frames and answer the supervisor's resume probe,
// and discard any Pong round-trip that spanned the suspension.
const WATCHDOG_SUSPENSION_THRESHOLD_MS = 10_000;
const BULK_BUCKET_NS = 2_500n * 1_000_000n;
// 16 KiB over 2.5–5 s or a single >= 8 KiB chunk indicates a bulk transfer that
// can legitimately queue a Pong behind it on a slow link, while small periodic
// server pushes on a broken send path stay far below it.
const BULK_TRANSFER_WINDOW_BYTES = 16 * 1024;
const BULK_TRANSFER_FRAME_BYTES = 8 * 1024;
const MAX_TRACKED_PINGS = 16;

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.fn("RpcSessionFactory.make")(function* (
  options: RpcSessionOptions = {},
) {
  const webSocketConstructor = yield* Socket.WebSocketConstructor;
  const e2e = yield* Effect.serviceOption(E2eClient);
  const timings = yield* ConnectionTimings;
  const sharedTiming = yield* Effect.serviceOption(NetworkTiming);
  const digestCache = yield* ServerConfigDigestCache;
  const serverConfigInput: ServerConfigSubscriptionInput = {
    ...(options.environmentThemes === true ? { environmentThemes: true } : {}),
    ...(options.chatTabs === true ? { chatTabs: true } : {}),
    ...(options.usageLimitSources === true ? { usageLimitSources: true } : {}),
    ...(options.usageLimitsCommand === true ? { usageLimitsCommand: true } : {}),
    ...(options.compactProviders === true ? { compactProviders: true } : {}),
  };
  // The providers each environment's last session received, catalogs included.
  const heldProviders = new Map<EnvironmentId, ReadonlyArray<ServerProvider>>();
  // In-memory ServerConfig + SHA-256 digest per environment for zero-I/O warm-resume `snapshotUnchanged`.
  const cachedConfigs = new Map<
    EnvironmentId,
    { readonly config: ServerConfig; readonly digest: string }
  >();
  const cache = yield* Effect.serviceOption(Persistence.EnvironmentCacheStore);
  const loadHeldProviders = (environmentId: EnvironmentId) => {
    if (options.heldCatalogs !== true || options.compactProviders !== true) {
      return Effect.succeed(undefined);
    }
    const held = heldProviders.get(environmentId);
    if (held !== undefined || Option.isNone(cache)) return Effect.succeed(held ?? []);
    return cache.value.loadServerConfig(environmentId).pipe(
      Effect.map(Option.match({ onNone: () => [], onSome: (config) => config.providers })),
      Effect.orElseSucceed((): ReadonlyArray<ServerProvider> => []),
    );
  };

  const connect = Effect.fnUntraced(function* (connection: PreparedConnection) {
    const networkHint =
      connection.target._tag === "RelayConnectionTarget" ? ` ${NETWORK_BLOCKING_HINT}` : "";
    const mapRpcError = (error: Parameters<typeof mapSessionRpcError>[0]) =>
      mapSessionRpcError(error, networkHint);
    yield* Effect.annotateCurrentSpan({
      "connection.environment.id": connection.environmentId,
    });

    const openingAt = yield* Clock.monotonicTimeNanos;
    const clock = yield* Clock.Clock;
    const network = Option.isSome(sharedTiming) ? sharedTiming.value : makeNetworkTiming();
    const progress = yield* RequestProgress;
    let receivedAt = openingAt;
    let replyAt = openingAt;
    let lastChunkAt: bigint | undefined;
    let bulkBucket = openingAt / BULK_BUCKET_NS;
    let bulkPrevBytes = 0;
    let bulkCurrBytes = 0;
    let rpcReceivedAt = openingAt;
    let watchdogTickAt = openingAt;
    let pingPending = false;
    const pingSentTimes: bigint[] = [];
    let pingRoundTrip: { readonly milliseconds: number; readonly measuredAt: bigint } | undefined;
    const isBulkChunkTransfer = (bytes: number, at: bigint): boolean => {
      const bucket = at / BULK_BUCKET_NS;
      if (bucket === bulkBucket) {
        bulkCurrBytes += bytes;
      } else if (bucket === bulkBucket + 1n) {
        bulkPrevBytes = bulkCurrBytes;
        bulkCurrBytes = bytes;
        bulkBucket = bucket;
      } else {
        bulkPrevBytes = 0;
        bulkCurrBytes = bytes;
        bulkBucket = bucket;
      }
      return (
        bytes >= BULK_TRANSFER_FRAME_BYTES ||
        bulkPrevBytes + bulkCurrBytes >= BULK_TRANSFER_WINDOW_BYTES
      );
    };
    const timeoutMs = (minimumMs: number) => network.budget(connection.httpBaseUrl, minimumMs);
    const encrypted = connection.e2e === true;
    if (encrypted && Option.isNone(e2e)) {
      return yield* new ConnectionBlockedError({
        reason: "configuration",
        detail: `${connection.label} needs an encrypted connection, which this app can't make.`,
      });
    }
    // An encrypted session carries whole, already inflated RPC messages: plain JSON (§4.4).
    const serialization =
      !encrypted && options.messageCompression === true ? inflatingJson : RpcSerialization.json;
    const layerSerialization = Layer.succeed(RpcSerialization.RpcSerialization, {
      ...serialization,
      codecFor: withFastStreamCodecs(serialization.codecFor),
      makeUnsafe: () => {
        const parser = serialization.makeUnsafe();
        return {
          decode: (data) => {
            const hasBytes = data.length > 0;
            if (hasBytes) receivedAt = clock.monotonicTimeNanosUnsafe();
            const responses = parser.decode(data);
            let hasChunk = false;
            let hasRpcPayload = false;
            let hasPong = false;
            for (let i = 0; i < responses.length; i++) {
              const value = responses[i];
              if (typeof value !== "object" || value === null || !("_tag" in value)) continue;
              const tag = (value as { readonly _tag: unknown })._tag;
              if (tag === "Chunk") {
                hasChunk = true;
                lastChunkAt = receivedAt;
              }
              if (tag === "Pong" || tag === "Exit") replyAt = receivedAt;
              if (tag === "Chunk" || tag === "Exit" || tag === "Defect") {
                hasRpcPayload = true;
              } else if (tag === "Pong") {
                hasPong = true;
              }
            }
            if (hasChunk && hasBytes) {
              const frameBytes = typeof data === "string" ? data.length : data.byteLength;
              if (isBulkChunkTransfer(frameBytes, receivedAt)) {
                replyAt = receivedAt;
              }
            }
            if (
              hasBytes &&
              ((typeof data !== "string" && responses.length === 0) || hasRpcPayload)
            ) {
              if (responses.length === 0) replyAt = receivedAt;
              rpcReceivedAt = receivedAt;
              progress?.received();
            }
            // Only an actual pong supplies a round-trip sample. Incomplete
            // compressed messages still advance the receive timestamp above.
            if (hasPong) {
              const sentAt = pingSentTimes.shift();
              pingPending = pingSentTimes.length > 0;
              if (sentAt !== undefined) {
                const suspendedSinceTick =
                  Number(receivedAt - watchdogTickAt) / 1_000_000 >=
                  WATCHDOG_SUSPENSION_THRESHOLD_MS;
                if (!suspendedSinceTick) {
                  const sampleMs = Number(receivedAt - sentAt) / 1_000_000;
                  network.observe(connection.httpBaseUrl, sampleMs);
                  pingRoundTrip = {
                    milliseconds:
                      pingRoundTrip === undefined
                        ? sampleMs
                        : 0.7 * pingRoundTrip.milliseconds + 0.3 * sampleMs,
                    measuredAt: receivedAt,
                  };
                }
              }
            }
            return responses;
          },
          encode: (value) => {
            if (
              typeof value === "object" &&
              value !== null &&
              "_tag" in value &&
              value._tag === "Ping"
            ) {
              pingPending = true;
              if (pingSentTimes.length < MAX_TRACKED_PINGS) {
                pingSentTimes.push(clock.monotonicTimeNanosUnsafe());
              }
            }
            return parser.encode(value);
          },
        };
      },
    });
    const connected = yield* Deferred.make<number>();
    const disconnected = yield* Deferred.make<never, ConnectionAttemptError>();
    // How an encrypted connection ended, set before its socket reports the close.
    let e2eFailure: ConnectionAttemptError | undefined;
    // This connection's session, so its end never removes a newer one (H4).
    let e2eSession: E2eSessionHandle | undefined;
    // Set when the socket closes because the server stopped answering, so the failure says so
    // instead of looking like the server closed the connection.
    const pingTimedOut = yield* Ref.make(false);
    let socket: Socket.WebSocketLike | undefined;
    let inboundFrames = 0;
    let awaitingReply = false;
    const sessionScope = yield* Scope.Scope;
    const readerReadyLatch = Latch.makeUnsafe(false);
    const socketCreated = Deferred.makeUnsafe<void>();
    let registerBootstrapFrames:
      | ((payloads: ReadonlyArray<string> | undefined) => void)
      | undefined;
    let socketWasCreated = false;
    let pendingBootstrapPayloads: ReadonlyArray<string> | undefined;
    const refusedUpgrade = (wasConnected: boolean) => {
      const httpStatus =
        connection.socketHeaders === undefined || wasConnected
          ? undefined
          : upgradeStatusOf(socket);
      return httpStatus === undefined ? {} : { httpStatus };
    };
    const countMessage = () => {
      inboundFrames += 1;
      awaitingReply = false;
    };
    const countingWebSocketConstructor: typeof webSocketConstructor = (url, wsOptions) => {
      try {
        const opened = webSocketConstructor(url, wsOptions);
        socket = opened;
        socketWasCreated = true;
        const payloads = bootstrapFramePayloadsOf(opened);
        if (registerBootstrapFrames !== undefined) {
          registerBootstrapFrames(payloads);
        } else {
          pendingBootstrapPayloads = payloads;
        }
        if (payloads === undefined) {
          opened.addEventListener("message", countMessage);
        } else {
          // Defer attaching the frame counter until Socket.fromWebSocket attaches its message
          // listener so an early-claimed socket cannot flush buffered frames before the reader
          // subscribes.
          const originalAddEventListener = opened.addEventListener.bind(opened);
          let countingAttached = false;
          opened.addEventListener = (type, listener, listenerOptions) => {
            if (type === "message" && !countingAttached) {
              countingAttached = true;
              originalAddEventListener("message", countMessage);
            }
            return originalAddEventListener(type, listener, listenerOptions);
          };
        }
        return opened;
      } finally {
        Deferred.doneUnsafe(socketCreated, Exit.void);
      }
    };
    const hooks = RpcClient.ConnectionHooks.of({
      onConnect: Effect.gen(function* () {
        const openedAt = yield* Clock.monotonicTimeNanos;
        receivedAt = openedAt;
        replyAt = openedAt;
        watchdogTickAt = openedAt;
        pingPending = false;
        pingSentTimes.length = 0;
        progress?.received();
        network.observe(connection.httpBaseUrl, Number(openedAt - openingAt) / 1_000_000);
        markLoad("socket.open");
        yield* Deferred.succeed(connected, Number(openedAt - openingAt) / 1_000_000);
      }),
      onDisconnect: Effect.all([Deferred.isDone(connected), Ref.get(pingTimedOut)]).pipe(
        Effect.flatMap(([wasConnected, timedOut]) =>
          Deferred.fail(
            disconnected,
            e2eFailure ??
              new ConnectionTransientErrorClass({
                reason: "transport",
                detail: `${
                  !wasConnected
                    ? `The connection to ${connection.label} did not open.`
                    : timedOut
                      ? `${connection.label} stopped responding.`
                      : `${connection.label} disconnected.`
                }${networkHint}`,
                ...refusedUpgrade(wasConnected),
              }),
          ),
        ),
        Effect.asVoid,
      ),
    });
    const openTimeout = timeoutMs(
      Duration.toMillis(Duration.fromInputUnsafe(timings.socketOpenTimeout)),
    );
    const socketUrl = encrypted
      ? connection.socketUrl
      : sessionSocketUrl(connection.socketUrl, options);
    const layerSocket =
      encrypted && Option.isSome(e2e)
        ? Layer.effect(
            Socket.Socket,
            makeE2eRpcSocket({
              address: connection.socketUrl,
              environmentId: connection.environmentId,
              primitives: e2e.value.platform.primitives,
              trust: e2e.value.platform.trust,
              clock: e2e.value.clock,
              enrolledAt: e2e.value.platform.enrolledAt,
              openSocket: e2e.value.platform.openSocket,
              orchestrationProtocol: ORCHESTRATION_PROTOCOL_VERSION,
              client: e2e.value.platform.client,
              ...(e2e.value.platform.textCodec ? { textCodec: e2e.value.platform.textCodec } : {}),
              inflateRpc: e2e.value.platform.inflateRpc ?? inflateRpcBounded,
              // Session mode: this route's login rides inside the handshake, proved for it.
              ...(connection.session === undefined
                ? {}
                : { session: sessionLogin(connection.session) }),
              // The supervisor owns reconnects.
              retryDelay: () => undefined,
              openTimeout,
              // §5.7: each ciphertext record feeds the watchdog before it is decrypted.
              onActivity: () => {
                receivedAt = clock.monotonicTimeNanosUnsafe();
                inboundFrames += 1;
                awaitingReply = false;
                progress?.received();
              },
              onEvent: (event) => {
                if (event.type === "open") {
                  e2eSession = event.session;
                  e2e.value.sessions.opened(connection.environmentId, event.session);
                  e2e.value.platform.onEncryptedOnly?.(
                    connection.environmentId,
                    event.ready.require,
                  );
                } else if (event.type === "require-changed") {
                  e2e.value.platform.onEncryptedOnly?.(connection.environmentId, event.require);
                } else if ("stream" in event) {
                  e2e.value.sessions.dispatch(connection.environmentId, event);
                }
              },
              onEnd: (outcome) => {
                const login = connection.session !== undefined;
                if (login) {
                  e2e.value.sessionMode.ended(
                    connection.environmentId,
                    displayBaseUrl(connection),
                    outcome,
                  );
                }
                e2eFailure = e2eConnectionError(outcome, connection.label, { login }) ?? undefined;
                e2e.value.sessions.ended(connection.environmentId, e2eFailure, e2eSession);
              },
            }),
          )
        : Layer.effect(
            Socket.Socket,
            Effect.map(Effect.service(Socket.Socket), (rawSocket) =>
              gateSocketReader(rawSocket, readerReadyLatch),
            ),
          ).pipe(
            Layer.provide(
              Socket.layerWebSocket(socketUrl, {
                openTimeout,
                ...(connection.socketHeaders === undefined
                  ? {}
                  : { headers: connection.socketHeaders }),
              }),
            ),
            Layer.provide(Layer.succeed(Socket.WebSocketConstructor, countingWebSocketConstructor)),
          );
    const layerProtocol = Layer.effect(
      RpcClient.Protocol,
      Effect.gen(function* () {
        const baseProtocol = yield* RpcClient.makeProtocolSocket({
          // Keep sending pings; the monotonic watchdog below owns the adaptive
          // receive deadline, including bytes that do not yet decode into an RPC.
          pingTimeout: Duration.infinity,
          retryTransientErrors: false,
          retryPolicy: Schedule.recurs(0),
        });
        // Teardown sends an interrupt per open stream, and a write to a closed or
        // never-opened socket waits out the client's 1s interrupt timeout before
        // releasing a losing route or reconnecting. Requests still go through,
        // so they fail with the protocol error.
        const guardedProtocol: RpcClient.Protocol["Service"] = {
          ...baseProtocol,
          send: (clientId, request, transferables) =>
            request._tag === "Request" ||
            (Deferred.isDoneUnsafe(connected) && !Deferred.isDoneUnsafe(disconnected))
              ? baseProtocol.send(clientId, request, transferables)
              : Effect.void,
        };
        if (encrypted) {
          return {
            ...guardedProtocol,
            send: (clientId, request, transferables) =>
              request._tag === "Request"
                ? Effect.sync(() => {
                    awaitingReply = true;
                  }).pipe(Effect.andThen(guardedProtocol.send(clientId, request, transferables)))
                : guardedProtocol.send(clientId, request, transferables),
          };
        }
        const adapter = yield* makeBootstrapProtocolAdapter({
          protocol: guardedProtocol,
          scope: sessionScope,
          readerReadyLatch,
          awaitSocketCreated: Deferred.await(socketCreated),
          onReplayedFrame: () => {
            inboundFrames += 1;
            awaitingReply = false;
          },
        });
        registerBootstrapFrames = adapter.registerSentFrames;
        if (socketWasCreated) {
          adapter.registerSentFrames(pendingBootstrapPayloads);
          pendingBootstrapPayloads = undefined;
        }
        return {
          ...adapter.protocol,
          send: Effect.fnUntraced(function* (clientId, request, transferables) {
            if (request._tag === "Request") {
              awaitingReply = true;
            }
            return yield* adapter.protocol.send(clientId, request, transferables);
          }),
        };
      }),
    ).pipe(
      Layer.provide(
        Layer.mergeAll(
          layerSocket,
          layerSerialization,
          Layer.succeed(RpcClient.ConnectionHooks, hooks),
        ),
      ),
    );
    const protocolContext = yield* Layer.build(layerProtocol).pipe(
      Effect.withSpan("environment.websocket.connect"),
    );
    const protocolClient = yield* makeWsRpcProtocolClient.pipe(Effect.provide(protocolContext));
    yield* Effect.gen(function* () {
      yield* Deferred.await(connected);
      let graceForReceivedAt: bigint | undefined;
      for (;;) {
        const sleptAt = clock.monotonicTimeNanosUnsafe();
        watchdogTickAt = sleptAt;
        yield* Effect.sleep("5 seconds");
        const now = clock.monotonicTimeNanosUnsafe();
        watchdogTickAt = now;
        const suspended = Number(now - sleptAt) / 1_000_000 >= WATCHDOG_SUSPENSION_THRESHOLD_MS;
        if (suspended) {
          pingSentTimes.length = 0;
        }
        const budget = timeoutMs(Duration.toMillis(Duration.fromInputUnsafe(timings.pingTimeout)));
        if (Number(now - receivedAt) / 1_000_000 > budget) {
          // Background timer throttling can delay every tick. Grant grace
          // once per receive timestamp, until the socket shows life again.
          if (suspended && graceForReceivedAt !== receivedAt) {
            graceForReceivedAt = receivedAt;
            continue;
          }
          yield* Ref.set(pingTimedOut, true);
          yield* Deferred.fail(
            disconnected,
            new ConnectionTransientErrorClass({
              reason: "transport",
              detail: `${connection.label} stopped responding.${networkHint}`,
            }),
          );
          return;
        }
      }
    }).pipe(Effect.forkScoped);
    const initialConfigDeferred = yield* Deferred.make<ServerConfig>();
    const serverConfigExit = yield* Deferred.make<void, ServerConfigSubscriptionError>();
    const configSubscriptionClosed = yield* Deferred.make<never, ConnectionAttemptError>();
    const serverConfigState = yield* Ref.make(Option.none<ServerConfigReplayState>());
    const serverConfigUpdates = yield* PubSub.sliding<BufferedServerConfigEvent>(64);
    const configSubscriptionEndedError = new ConnectionTransientErrorClass({
      reason: "remote-unavailable",
      detail: `${connection.label} config subscription ended.`,
    });
    const bootCursorStore = yield* Persistence.BootSyncCursorStore;
    const ramCached = cachedConfigs.get(connection.environmentId);
    const storedDigest = () =>
      usableDigest(
        digestCache.getSync(connection.environmentId) ??
          bootCursorStore.readSync(connection.environmentId)?.serverConfigDigest,
      );
    const knownConfigDigest = ramCached?.digest ?? storedDigest();
    // Avoid blocking subscribeServerConfig on disk loadServerConfig when a knownConfigDigest
    // is already available synchronously; if the server answers with snapshotUnchanged: true
    // we hydrate lazily from RAM or cache (falling back to serverGetConfig if cache is missing).
    const held =
      knownConfigDigest !== undefined
        ? options.compactProviders === true && options.heldCatalogs === true
          ? (ramCached?.config.providers ?? heldProviders.get(connection.environmentId))
          : undefined
        : yield* loadHeldProviders(connection.environmentId);
    const persistConfigDigest = (config: ServerConfig, digest: string | undefined) => {
      if (digest === undefined || config.environment.environmentId !== connection.environmentId) {
        return Effect.void;
      }
      cachedConfigs.set(connection.environmentId, {
        config: withoutEnvironmentThemes(config),
        digest,
      });
      const saved = savedDigest(digest);
      if (digestCache.getSync(connection.environmentId) !== saved) {
        digestCache.set(connection.environmentId, saved);
      }
      // Skip the mirror cursor write when ServerConfigDigestCache shares the same backing store.
      if (bootCursorStore.readSync(connection.environmentId)?.serverConfigDigest === saved) {
        return Effect.void;
      }
      return bootCursorStore
        .save(connection.environmentId, { serverConfigDigest: saved })
        .pipe(Effect.ignore);
    };
    let hasDigestBase = true;
    const serverConfigSource = protocolClient[WS_METHODS.subscribeServerConfig]({
      ...withCatalogReuse(serverConfigInput),
      ...(knownConfigDigest === undefined ? {} : { knownConfigDigest }),
      ...(held === undefined
        ? {}
        : {
            heldCatalogs: held.flatMap(({ instanceId, catalogDigest: saved }) => {
              const catalogDigest = usableDigest(saved);
              return catalogDigest === undefined ? [] : [{ instanceId, catalogDigest }];
            }),
          }),
    }).pipe(
      Stream.runForEach((wireEvent) =>
        Effect.gen(function* () {
          let effectiveEvent = withSavedCatalogDigests(wireEvent);
          let cachedBase: ServerConfig | undefined = ramCached?.config;
          if (wireEvent.type === "snapshot") hasDigestBase = true;
          if (wireEvent.type === "snapshot" && wireEvent.snapshotUnchanged === true) {
            if (cachedBase === undefined && Option.isSome(cache)) {
              cachedBase = Option.getOrUndefined(
                yield* cache.value
                  .loadServerConfig(connection.environmentId)
                  .pipe(Effect.orElseSucceed(() => Option.none<ServerConfig>())),
              );
              // Another connection may have replaced the disk snapshot during the handshake.
              if (storedDigest() !== knownConfigDigest) cachedBase = undefined;
            }
            if (cachedBase === undefined) {
              const fullConfig = yield* protocolClient[WS_METHODS.serverGetConfig]({});
              // A separate request can already be newer. Its deltas cannot prove a match either.
              hasDigestBase = false;
              effectiveEvent = { version: 1, type: "snapshot", config: fullConfig };
            }
          }
          const eventDigest =
            hasDigestBase && "configDigest" in effectiveEvent
              ? effectiveEvent.configDigest
              : undefined;
          const buffered = yield* Ref.modify(serverConfigState, (current) => {
            const projection = applyServerConfigProjection(
              Option.map(current, (state) => state.projection),
              effectiveEvent,
              held,
              cachedBase,
            );
            if (Option.isNone(projection)) {
              return [Option.none<BufferedServerConfigEvent>(), current] as const;
            }

            const event = projection.value.latestEvent;
            // These separate feeds do not participate in the settings digest. A later subscriber
            // still needs the last settings digest with its replayed snapshot.
            const configDigest =
              event.type === "environmentThemesUpdated" ||
              event.type === "usageLimitSourcesUpdated" ||
              event.type === "chatTabsUpdated"
                ? Option.getOrUndefined(current)?.configDigest
                : eventDigest;
            const next = {
              configDigest,
              projection: projection.value,
              revision: Option.match(current, {
                onNone: () => 1,
                onSome: (state) => state.revision + 1,
              }),
              themesEvent:
                event.type === "environmentThemesUpdated"
                  ? event
                  : event.type === "snapshot" &&
                      event.config.environment.capabilities.environmentThemes !== true
                    ? undefined
                    : Option.getOrUndefined(current)?.themesEvent,
              sourcesEvent:
                event.type === "usageLimitSourcesUpdated"
                  ? event
                  : event.type === "snapshot" &&
                      event.config.environment.capabilities.usageLimitSources !== true
                    ? undefined
                    : Option.getOrUndefined(current)?.sourcesEvent,
            } satisfies ServerConfigReplayState;
            return [
              Option.some({
                event: eventDigest === undefined ? event : { ...event, configDigest: eventDigest },
                replay: next,
                revision: next.revision,
              }),
              Option.some(next),
            ] as const;
          });
          if (Option.isSome(buffered)) {
            const { config } = buffered.value.replay.projection;
            if (
              options.compactProviders === true &&
              options.heldCatalogs === true &&
              config.environment.environmentId === connection.environmentId
            ) {
              heldProviders.set(connection.environmentId, config.providers);
            }
            if (eventDigest !== undefined) {
              yield* persistConfigDigest(config, eventDigest);
            }
            yield* PubSub.publish(serverConfigUpdates, buffered.value);
            if (buffered.value.event.type === "snapshot") {
              replyAt = receivedAt;
              markLoad("config.snapshot", {
                providers: buffered.value.event.config.providers.length,
                unchanged: wireEvent.type === "snapshot" && wireEvent.snapshotUnchanged === true,
              });
              yield* Deferred.succeed(initialConfigDeferred, buffered.value.event.config);
            } else if (buffered.value.event.type === "providerStatuses") {
              markLoad("config.providerStatuses", {
                changed:
                  wireEvent.type === "providerStatuses" ? wireEvent.payload.providers.length : 0,
              });
            }
          }
        }),
      ),
      // Not run when this session closes: the server cut the stream off, so it has ended.
      Effect.catchCauseIf(Cause.hasInterruptsOnly, () => Effect.void),
      Effect.onExit((exit) => {
        if (Exit.isSuccess(exit)) {
          return Effect.all([
            Deferred.succeed(serverConfigExit, undefined),
            Deferred.fail(configSubscriptionClosed, configSubscriptionEndedError),
          ]).pipe(Effect.asVoid);
        }
        if (Cause.hasInterruptsOnly(exit.cause)) {
          return Effect.void;
        }
        return Effect.all([
          Deferred.failCause(serverConfigExit, exit.cause),
          Deferred.failCause(configSubscriptionClosed, Cause.map(exit.cause, mapRpcError)),
        ]).pipe(Effect.asVoid);
      }),
    );
    yield* serverConfigSource.pipe(Effect.forkScoped({ startImmediately: true }));
    const initialConfig = Effect.raceFirst(
      Deferred.await(initialConfigDeferred),
      Deferred.await(serverConfigExit).pipe(
        Effect.mapError(mapRpcError),
        Effect.flatMap(() => Effect.fail(configSubscriptionEndedError)),
      ),
    ).pipe(
      Effect.filterOrElse(
        (config) => config.environment.environmentId === connection.environmentId,
        (config) =>
          environmentMismatchError({
            expected: connection.environmentId,
            actual: config.environment.environmentId,
          }),
      ),
      Effect.flatMap((config) => {
        // When upgrade-header auth skipped GET /.well-known/t3/environment on TLS/loopback,
        // the socket's first ServerConfig carries the environment descriptor to check compatibility.
        const compatibilityError =
          connection.skipDescriptor === true &&
          config.environment.orchestrationProtocolVersion !== undefined
            ? orchestrationProtocolCompatibilityError(config.environment)
            : null;
        return compatibilityError !== null
          ? Effect.fail(compatibilityError)
          : Effect.succeed(config);
      }),
      Effect.withSpan("environment.initialSync"),
    );
    const serverConfigEvents = Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(serverConfigUpdates);
        const snapshot = yield* Ref.get(serverConfigState);
        if (Option.isNone(snapshot)) {
          return Stream.empty;
        }
        const updates = Stream.fromSubscription(subscription).pipe(
          Stream.filter((buffered) => buffered.revision > snapshot.value.revision),
          Stream.mapAccum(
            () => snapshot.value.revision,
            (revision, buffered) => [
              buffered.revision,
              buffered.revision === revision + 1
                ? [buffered.event]
                : serverConfigReplayEvents(buffered.replay),
            ],
          ),
        );
        const terminal = Stream.fromEffect(Deferred.await(serverConfigExit)).pipe(Stream.drain);
        return Stream.concat(
          Stream.fromIterable(serverConfigReplayEvents(snapshot.value)),
          Stream.merge(updates, terminal, { haltStrategy: "either" }),
        );
      }),
    ).pipe(
      Stream.catchCause((cause) => {
        if (Cause.hasInterruptsOnly(cause)) {
          return Stream.failCause(cause);
        }
        // The supervisor keeps the original cause. Shared durable consumers
        // need a transport-shaped failure so they wait for its replacement.
        return Stream.fail(
          new RpcClientError.RpcClientError({
            reason: new RpcClientError.RpcClientDefect({
              message: `${connection.label} config subscription failed.`,
              cause,
            }),
          }),
        );
      }),
    );
    const validatedInitialConfig = initialConfig.pipe(
      Effect.mapError(
        (cause) =>
          new RpcClientError.RpcClientError({
            reason: new RpcClientError.RpcClientDefect({
              message: `${connection.label} config subscription failed.`,
              cause,
            }),
          }),
      ),
    );
    const subscribeRawServerConfig = (input: ServerConfigSubscriptionInput) =>
      protocolClient[WS_METHODS.subscribeServerConfig](withCatalogReuse(input)).pipe(
        Stream.mapAccum(
          () => Option.none<ServerConfigProjection>(),
          (current, event) => {
            const projection = applyServerConfigProjection(current, event);
            if (Option.isNone(projection)) return [projection, []];
            const expanded = projection.value.latestEvent;
            return [
              projection,
              [
                "configDigest" in event
                  ? { ...expanded, configDigest: event.configDigest }
                  : expanded,
              ],
            ];
          },
        ),
      );
    const subscribeServerConfig = (input: ServerConfigSubscriptionInput) =>
      Stream.unwrap(
        validatedInitialConfig.pipe(
          Effect.as(
            Equal.equals(input, serverConfigInput)
              ? serverConfigEvents
              : subscribeRawServerConfig(input),
          ),
        ),
      );
    const probe = initialConfig.pipe(
      Effect.flatMap((config) =>
        (config.environment.capabilities.connectionProbe === true
          ? protocolClient[WS_METHODS.serverProbe]({})
          : protocolClient[WS_METHODS.serverGetConfig]({})
        ).pipe(Effect.mapError(mapRpcError)),
      ),
      Effect.asVoid,
      Effect.withSpan("clientRuntime.connection.rpcSession.probe"),
    );

    return {
      client: { ...protocolClient, [WS_METHODS.subscribeServerConfig]: subscribeRawServerConfig },
      protocol: protocolContext,
      socketUrl,
      httpBaseUrl: connection.httpBaseUrl,
      prepared: connection,
      initialConfig,
      configSnapshots: serverConfigEvents.pipe(
        Stream.filter((event) => event.type === "snapshot"),
        Stream.map((event) => event.config),
        Stream.catch(() => Stream.empty),
      ),
      subscribeServerConfig,
      ready: Deferred.await(connected).pipe(
        Effect.andThen(initialConfig),
        Effect.asVoid,
        Effect.raceFirst(Deferred.await(disconnected)),
      ),
      openDurationMs: Deferred.await(connected),
      pingRoundTrip: Effect.sync(() => pingRoundTrip),
      receivedAt: Effect.sync(() => receivedAt),
      // Count bulk stream downloads and partial replies as progress so a Pong
      // queued behind a multi-MB chat on a slow link does not look silent, while
      // small periodic pushes on a broken send path still expose a missed heartbeat.
      // Count that from the unanswered heartbeat, not from the reply before it: when a
      // healthy line gets a few seconds slower, text goes on arriving ahead of the Pong.
      silenceSince: Effect.sync(() => {
        if (!pingPending || receivedAt !== lastChunkAt) return receivedAt;
        const askedAt = pingSentTimes[0];
        if (askedAt === undefined || askedAt <= replyAt) return replyAt;
        return askedAt < receivedAt ? askedAt : receivedAt;
      }),
      rpcReceivedAt: Effect.sync(() => rpcReceivedAt),
      inboundFrames: Effect.sync(() => inboundFrames),
      awaitingReply: Effect.sync(() => awaitingReply),
      responseTimeoutMs: (minimumMs) => Effect.sync(() => timeoutMs(minimumMs)),
      probe,
      closed: Effect.raceFirst(
        Deferred.await(disconnected),
        Deferred.await(configSubscriptionClosed),
      ),
    } satisfies RpcSession;
  });

  return RpcSessionFactory.of({ connect });
});

export const layer = (options: RpcSessionOptions) => Layer.effect(RpcSessionFactory, make(options));
