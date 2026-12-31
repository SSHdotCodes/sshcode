import * as Context from "effect/Context";
import type * as Duration from "effect/Duration";

/**
 * How long connecting and staying connected may take before the client gives
 * up. The defaults suit a desktop on a wired or home network. A phone on weak
 * cellular stalls for many seconds at a time and answers slowly, so it waits
 * longer before dropping a working socket and retries sooner after a failure.
 *
 * Read once, when the connection services are built.
 */
export interface ConnectionTimingsShape {
  /**
   * Pings go out every 5 seconds. This is the minimum receive-idle budget;
   * measured latency can extend it. Compressed message parts count as traffic.
   */
  readonly pingTimeout: Duration.Input;
  readonly socketOpenTimeout: Duration.Input;
  /**
   * Per route: resolve credentials and create the session. Opening the socket
   * and the first config snapshot have their own budgets.
   */
  readonly establishmentTimeout: Duration.Input;
  /**
   * A probe someone is waiting on: a resume, an explicit retry, a network
   * change or an offline report. A probe that misses it replaces the session.
   */
  readonly quickProbeTimeout: Duration.Input;
  /** HTTP requests made while connecting, such as the WebSocket ticket. */
  readonly connectRequestTimeoutMs: number;
  /** Ceiling on the wait before retrying a connection that keeps failing. */
  readonly retryMaxDelayMs: number;
  /** Try a second route after this much receive silence while establishing. */
  readonly routeFallbackDelayMs?: number;
  /**
   * A return to the app or a network change still probes a new connection, but waits until
   * this age before starting a spare. A phone can report its first "active" and network
   * path right as the connection opens.
   */
  readonly freshConnectionMs?: number;
  /**
   * After this much receive silence on a live socket, check it with a spare connection beside it. A
   * socket can die without a word, such as when the computer changes address, and `pingTimeout` has
   * to be long enough for a link that only stalls. Must exceed the 5 seconds between heartbeats.
   */
  readonly silenceCheckMs?: number;
  /** Optionally start the probe a little before the silence warning. */
  readonly silenceProbeAfterMs?: number;
  /**
   * After this much receive silence while connecting, dial every address again beside the pending
   * try. A request sent while the computer was away can hang long after it is back. Also lets the
   * waits between failed tries follow the outage from the first one, like after a lost session.
   */
  readonly redialAfterMs?: number;
  /**
   * While waiting to retry, or beside a try that hears nothing (`redialAfterMs`), ask every direct
   * address this often, without credentials, whether the computer is back, and dial as soon as one
   * says so. T3 Connect keeps to the retry waits.
   */
  readonly lookAgainAfterMs?: number;
  /** After losing a working direct connection, look more often for this long. */
  readonly quickLookForMs?: number;
  /** Optional acknowledgment deadline for replayable sends; other RPCs are unchanged. */
  readonly commandAckTimeout?: Duration.Input;
  /**
   * How long a relay token request gets before direct owner-phone authentication races
   * alongside it. Healthy relay calls finish well under this; a hanging 504 outage does not.
   */
  readonly directAuthFallbackDelayMs?: number;
}

export const DEFAULT_DIRECT_AUTH_FALLBACK_DELAY_MS = 1_500;

export const DEFAULT_CONNECTION_TIMINGS: ConnectionTimingsShape = {
  pingTimeout: "15 seconds",
  socketOpenTimeout: "15 seconds",
  establishmentTimeout: "15 seconds",
  quickProbeTimeout: "3 seconds",
  connectRequestTimeoutMs: 10_000,
  retryMaxDelayMs: 300_000,
};

// A Mac can lose both direct routes on a Wi-Fi change. Start each fallback
// after a short silence so even the third can connect in the first second.
// Receiving data extends the wait, and a slow first dial can still win.
export const WEB_CONNECTION_TIMINGS = {
  ...DEFAULT_CONNECTION_TIMINGS,
  // A 15s stall can start just before a five-second heartbeat, and the window
  // itself can be busy for two seconds. Race a spare well before giving up.
  pingTimeout: "22 seconds",
  // A queued heartbeat or prompt probe reply gets the spare dial’s grace first.
  silenceProbeAfterMs: 8_000,
  silenceCheckMs: 8_120,
  quickLookForMs: 60_000,
  routeFallbackDelayMs: 300,
  redialAfterMs: 3_000,
  lookAgainAfterMs: 5_000,
} satisfies ConnectionTimingsShape;

/**
 * For a phone on cellular. A 20-second stall no longer drops a socket that is
 * still delivering, and a link that keeps failing is retried at least every
 * 30 seconds while the app is open rather than after up to 5 minutes. A computer
 * that was asleep is found within seconds of waking (`lookAgainAfterMs`).
 */
export const MOBILE_CONNECTION_TIMINGS: ConnectionTimingsShape = {
  pingTimeout: "40 seconds",
  socketOpenTimeout: "30 seconds",
  establishmentTimeout: "30 seconds",
  quickProbeTimeout: "8 seconds",
  connectRequestTimeoutMs: 20_000,
  retryMaxDelayMs: 30_000,
  lookAgainAfterMs: 5_000,
  routeFallbackDelayMs: 500,
  commandAckTimeout: "30 seconds",
};

export class ConnectionTimings extends Context.Reference<ConnectionTimingsShape>(
  "@t3tools/client-runtime/connection/ConnectionTimings",
  { defaultValue: () => DEFAULT_CONNECTION_TIMINGS },
) {}

/** Receive-idle budget while synchronizing the initial configuration. */
export const ROUTE_SYNCHRONIZATION_TIMEOUT = "75 seconds";

/** Total ceiling even when an initial configuration keeps trickling in. */
export const INITIAL_SYNCHRONIZATION_MAX_MS = 5 * 60_000;

/** An answering route gives a higher-ranked address this long to catch up. */
export const ROUTE_PREFERENCE_GRACE_MS = 200;
