import { EnvironmentId, type ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const ConnectionTargetBase = {
  environmentId: EnvironmentId,
  label: Schema.String,
};

export class PrimaryConnectionTarget extends Schema.TaggedClass<PrimaryConnectionTarget>()(
  "PrimaryConnectionTarget",
  {
    ...ConnectionTargetBase,
    httpBaseUrl: Schema.String,
    wsBaseUrl: Schema.String,
  },
) {}

export class BearerConnectionTarget extends Schema.TaggedClass<BearerConnectionTarget>()(
  "BearerConnectionTarget",
  {
    ...ConnectionTargetBase,
    connectionId: Schema.String,
  },
) {}

export class RelayConnectionTarget extends Schema.TaggedClass<RelayConnectionTarget>()(
  "RelayConnectionTarget",
  {
    ...ConnectionTargetBase,
  },
) {}

export class SshConnectionTarget extends Schema.TaggedClass<SshConnectionTarget>()(
  "SshConnectionTarget",
  {
    ...ConnectionTargetBase,
    connectionId: Schema.String,
  },
) {}

export const ConnectionTarget = Schema.Union([
  PrimaryConnectionTarget,
  BearerConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
]);
export type ConnectionTarget = typeof ConnectionTarget.Type;

export const PersistedConnectionTarget = Schema.Union([
  BearerConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
]);
export type PersistedConnectionTarget = typeof PersistedConnectionTarget.Type;

export type ConnectionTargetKind = ConnectionTarget["_tag"];

export type NetworkStatus = "unknown" | "offline" | "online";

export const ConnectionTransientReason = Schema.Literals([
  "network",
  "timeout",
  "transport",
  "endpoint-unavailable",
  "relay-unavailable",
  "remote-unavailable",
]);
export type ConnectionTransientReason = typeof ConnectionTransientReason.Type;

export const ConnectionBlockedReason = Schema.Literals([
  "authentication",
  "configuration",
  "permission",
  "unsupported",
]);
export type ConnectionBlockedReason = typeof ConnectionBlockedReason.Type;

/**
 * Set on the failure of an environment that connects encrypted when that connection could not
 * be made while the environment itself answers. Nothing connects in its place by itself: a
 * client may offer its user `connectWithoutEncryption`.
 */
const PlaintextOffer = Schema.optionalKey(Schema.Boolean);

const ConnectionFailureSource = {
  source: Schema.optionalKey(Schema.Literals(["relay", "cloud-session"])),
  relayCode: Schema.optionalKey(Schema.String),
  relayReason: Schema.optionalKey(Schema.String),
};

export class ConnectionTransientError extends Schema.TaggedError<ConnectionTransientError>()(
  "ConnectionTransientError",
  {
    reason: ConnectionTransientReason,
    detail: Schema.String,
    traceId: Schema.optionalKey(Schema.String),
    /** HTTP status of a refused header-authorized WebSocket upgrade before open. */
    httpStatus: Schema.optionalKey(Schema.Number),
    plaintextOffer: PlaintextOffer,
    ...ConnectionFailureSource,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export class ConnectionBlockedError extends Schema.TaggedError<ConnectionBlockedError>()(
  "ConnectionBlockedError",
  {
    reason: ConnectionBlockedReason,
    pairingExpired: Schema.optionalKey(Schema.Boolean),
    detail: Schema.String,
    traceId: Schema.optionalKey(Schema.String),
    ...ConnectionFailureSource,
    /** The host speaks an older orchestration protocol; updating it restores the connection. */
    serverUpdateRequired: Schema.optionalKey(Schema.Boolean),
    plaintextOffer: PlaintextOffer,
    /**
     * The route answered the encrypted handshake with a key other than the one this device
     * remembers. Nothing was sent on it; see {@link isIdentityRefusal}.
     */
    identityChanged: Schema.optionalKey(Schema.Boolean),
  },
) {
  override get message(): string {
    return this.detail;
  }
}

export type ConnectionAttemptError = ConnectionTransientError | ConnectionBlockedError;

/**
 * A route that answered with a different identity. It outranks every other failure so the
 * person is told, and its route is not dialed again until something changes.
 */
export function isIdentityRefusal(
  error: ConnectionAttemptError | null | undefined,
): error is ConnectionBlockedError {
  return error?._tag === "ConnectionBlockedError" && error.identityChanged === true;
}

/** The same failure, as one its user may answer by connecting without encryption. */
export function withPlaintextOffer(error: ConnectionAttemptError): ConnectionAttemptError {
  return error._tag === "ConnectionTransientError"
    ? new ConnectionTransientError({ ...error, plaintextOffer: true })
    : new ConnectionBlockedError({ ...error, plaintextOffer: true });
}

export const DPOP_ACCESS_TOKEN_REFRESH_SKEW_MS = 60_000;

export type PreparedHttpAuthorization =
  | {
      readonly _tag: "Bearer";
      readonly token: string;
    }
  | {
      readonly _tag: "Dpop";
      readonly accessToken: string;
      readonly expiresAtEpochMs: number;
    };

export interface PreparedConnection {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** Where requests go. On an encrypted connection, the pseudo-origin `https://<label>.e2e.invalid`. */
  readonly httpBaseUrl: string;
  /**
   * The real address, for what users see and for identity (webhook address, links, favicon and
   * history keys, update polling, routing). Absent: the same as `httpBaseUrl`. Read it with
   * {@link displayBaseUrl}.
   */
  readonly displayBaseUrl?: string;
  readonly socketUrl: string;
  readonly socketHeaders?: Readonly<Record<string, string>>;
  readonly httpAuthorization: PreparedHttpAuthorization | null;
  readonly target: ConnectionTarget;
  readonly descriptor?: ExecutionEnvironmentDescriptor;
  /** True when the HTTP descriptor check was skipped ahead of a TLS/loopback upgrade-header WS. */
  readonly skipDescriptor?: true;
  /** True when a cached relay token was signed locally without contacting the endpoint yet. */
  readonly fromCachedRelayToken?: true;
  /** Set on an end-to-end encrypted connection; `socketUrl` is then the route's address. */
  readonly e2e?: true;
  /**
   * Session mode: the login this encrypted socket carries inside its handshake, in place of an
   * enrolled key. Always set together with `plain`.
   */
  readonly session?: SessionModeLogin;
  /**
   * Session mode: this same route as it connects without encryption. Read it with
   * {@link plainConnection}.
   */
  readonly plain?: PreparedConnection;
  /**
   * The user chose to connect this environment without encryption when the encrypted
   * connection cannot be made. Its unencrypted socket says so in its signed login, and an
   * unencrypted connection is reported as chosen ({@link connectionEncryption}).
   */
  readonly plaintextChosen?: true;
  /**
   * Session mode on a direct route whose server this device has never reached encrypted: when
   * the encrypted socket cannot be made, the route connects without it, as it did before.
   */
  readonly plaintextFallback?: true;
}

/**
 * Whether the server and this client alone can read a live connection: `end-to-end`, `none`
 * on T3 Connect, or `none-chosen` when the user picked an unencrypted connection over an
 * encrypted one that could not be made.
 */
export type ConnectionEncryption = "end-to-end" | "none" | "none-chosen";

/**
 * A connection's {@link ConnectionEncryption}. Undefined for an unencrypted route nobody else
 * carries (this machine, a LAN or tailnet address, SSH) that its user did not choose, where the
 * question does not come up.
 */
export function connectionEncryption(
  connection: PreparedConnection,
): ConnectionEncryption | undefined {
  if (connection.e2e === true) return "end-to-end";
  if (connection.plaintextChosen === true) return "none-chosen";
  return connection.target._tag === "RelayConnectionTarget" ? "none" : undefined;
}

/**
 * A route's login as session mode carries it: what its `/ws` upgrade would have held, without
 * that upgrade's proof. The proof is made during the handshake and for it, so a login read by
 * anyone but the server it was meant for opens nothing.
 */
export interface SessionModeLogin {
  /** The upgrade's path and query: its socket ticket and client parameters. */
  readonly url: string;
  /** The upgrade's `Authorization` header, on a platform that sends its access token there. */
  readonly authorization?: string;
  /**
   * A proof of the login's key that names the encrypted socket and one handshake (its
   * transcript hash, base64url).
   */
  readonly prove: (handshake: string) => Effect.Effect<string, ConnectionAttemptError>;
}

/**
 * The connection for what an encrypted session cannot carry yet: live Device panel and browser
 * preview streams, which need channels. In session mode that is the route's own login outside
 * the session, as before; a device-keyed connection has none and gets itself back.
 */
export function plainConnection(connection: PreparedConnection): PreparedConnection {
  return connection.plain ?? connection;
}

/** The address to show for a connection, or to key its identity by (§8.4). */
export function displayBaseUrl(
  connection: Pick<PreparedConnection, "httpBaseUrl" | "displayBaseUrl">,
): string {
  return connection.displayBaseUrl ?? connection.httpBaseUrl;
}

export type SupervisorConnectionPhase =
  | "available"
  | "offline"
  | "connecting"
  | "backoff"
  | "connected"
  | "blocked";

export type ConnectionAttemptStage = "preparing" | "opening" | "synchronizing";

export interface SupervisorConnectionState {
  readonly desired: boolean;
  readonly network: NetworkStatus;
  readonly phase: SupervisorConnectionPhase;
  readonly stage: ConnectionAttemptStage | null;
  readonly attempt: number;
  readonly generation: number;
  /** Nothing came in for `silenceCheckMs`. The session and its subscriptions are still live. */
  readonly checking?: boolean;
  readonly lastFailure: ConnectionAttemptError | null;
  /** Last failed check or connection per route, retained through retries until recovery or disconnect. */
  readonly routeFailures: ReadonlyMap<string, ConnectionAttemptError>;
  readonly activeRouteId: string | null;
  readonly retryAt: number | null;
  /** The live connection's {@link ConnectionEncryption}; absent while not connected. */
  readonly encryption?: ConnectionEncryption;
  /** True once this supervisor has reached a connected generation. */
  readonly hasConnected?: true;
}

export type ConnectionProjectionPhase = "disconnected" | "synchronizing" | "ready";

export function connectionProjectionPhase(
  state: SupervisorConnectionState,
): ConnectionProjectionPhase {
  switch (state.phase) {
    case "connecting":
      return "synchronizing";
    case "connected":
      return "ready";
    case "available":
    case "offline":
    case "backoff":
    case "blocked":
      return "disconnected";
  }
}

/**
 * Whether both states are the same live session. It changes what the screen says while a silent
 * socket is checked, and its subscriptions go on: a list or chat that took each for a new connection
 * would drop its error and wait for a synchronization nobody sends.
 */
export const isSameLiveSession = (
  previous: SupervisorConnectionState,
  next: SupervisorConnectionState,
): boolean =>
  previous.phase === "connected" &&
  next.phase === "connected" &&
  previous.generation === next.generation;

export const AVAILABLE_CONNECTION_STATE: SupervisorConnectionState = Object.freeze({
  desired: false,
  network: "unknown",
  phase: "available",
  stage: null,
  attempt: 0,
  generation: 0,
  lastFailure: null,
  routeFailures: new Map(),
  activeRouteId: null,
  retryAt: null,
});
