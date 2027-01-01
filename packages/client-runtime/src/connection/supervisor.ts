import type { ServerIntroduction } from "@t3tools/contracts";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Random from "effect/Random";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Tracer from "effect/Tracer";

import type { ConnectionCatalogEntry, ConnectionRoute } from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  type ConnectionAttemptError,
  type ConnectionBlockedError,
  connectionEncryption,
  isIdentityRefusal,
  type ConnectionTarget,
  ConnectionTransientError,
  type NetworkStatus,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "./model.ts";
import * as RpcSession from "../rpc/session.ts";
import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import { NETWORK_BLOCKING_HINT } from "../errors/network.ts";
import {
  ConnectionTimings,
  INITIAL_SYNCHRONIZATION_MAX_MS,
  DEFAULT_CONNECTION_TIMINGS,
  ROUTE_PREFERENCE_GRACE_MS,
  ROUTE_SYNCHRONIZATION_TIMEOUT,
} from "./timings.ts";
import * as ConnectionWakeups from "./wakeups.ts";
import {
  connectionRouteId,
  connectionRouteKind,
  connectionRoutes,
  entryWithRoutes,
  routeHttpBaseUrl,
  routeIsOnThisComputer,
  sessionTrusted,
  type ConnectionRouteKind,
  type ReportedEndpoint,
} from "./routes.ts";
import { isComputerAwayBehindRelay } from "./errors.ts";
import { markLoad } from "../loadMarks.ts";
import { NetworkTiming, RequestProgress } from "./networkTiming.ts";

const RETRY_BASE_DELAY_MS = 1_000;
// Each route has the timings' establishment budget to resolve credentials and
// create the session, which ends when the driver reports the synchronizing
// stage. Each route that gets that far adds its own budget for the socket to
// open (bounded by the RPC session) and the server to deliver the first config
// snapshot. A cold server with a large database can take longer than 15
// seconds to answer, and that is not a reason to drop a working connection.
const synchronizationTimeout = Duration.fromInputUnsafe(ROUTE_SYNCHRONIZATION_TIMEOUT);
const CONNECTION_PROBE_TIMEOUT = "15 seconds";
const BACKOFF_RESET_AFTER_MS = 30_000;
// After a stable direct session is lost, a retry waits at most this share of
// the outage so far, and at least the floor. A server that restarted is picked
// up within about a quarter of its downtime, and a long outage still backs off.
const OUTAGE_RETRY_SHARE = 0.25;
const OUTAGE_RETRY_MIN_CEILING_MS = 1_000;
// A resume probe waits this many round trips of the live session, plus a
// margin, before replacing it: on a LAN a dead socket costs about a second,
// while a slow link keeps the timings' full quick-probe budget.
const RESUME_PROBE_ROUND_TRIPS = 6;
const RESUME_PROBE_MARGIN_MS = 750;
const RESUME_PROBE_MIN_MS = 1_000;
// The shortest wait on a socket after the device changes networks; the
// desktop's whole quick-probe budget.
const NETWORK_CHANGE_PROBE_MIN_MS = 3_000;
// Short mobile resume waits briefly for a live socket to answer or deliver a frame
// before racing a fresh replacement connection in parallel.
const SPECULATIVE_REPLACE_GRACE_SHORT = Duration.millis(120);
const FRAME_CHECK_EVERY_MS = 50;
// A phone or Mac reports one wake in several signals, all within this time.
const SAME_WAKE_MS = 2_000;
// Bytes arriving only inside this initial post-wake window (followed by silence for the
// entire remaining probe budget) look like a stale OS-buffered frame draining at wake
// rather than fresh network progress.
const STALE_WAKE_FRAME_WINDOW_NS = 150n * 1_000_000n;
// A socket close right after AppState -> active wake is an OS-killed suspended socket,
// so reconnect immediately (0ms) instead of sleeping through backoff.
const POST_WAKE_FAST_RECONNECT_WINDOW_NS = Duration.toNanosUnsafe("2 seconds");
// While connected over a fallback route, how often to look for a better one.
// Network changes and returning to the app also trigger a check.
const BETTER_ROUTE_CHECK_INTERVAL_MS = 60_000;
const SUSPENDED_AFTER_MS = 2_000;
// A timer waking this late means the JS thread was busy across the deadline;
// grant one heartbeat cycle to drain buffered frames before reporting silence.
const BUSY_THREAD_GRACE_MS = 500;
// An open socket is only silent once it also missed a heartbeat, sent every 5 seconds.
const HEARTBEAT_GAP_MS = 5_000;
// An address on this computer refuses for free while its tunnel is down, so it is asked this often
// at first, and later twenty times per wait between tries.
const LOOK_HERE_MS = 1_000;
const QUICK_LOOK_DELAY_MS = 550;

const preferredVerifiedRoute = Effect.fnUntraced(function* (
  routes: readonly ConnectionRoute[],
  verify: (route: ConnectionRoute) => Effect.Effect<boolean>,
) {
  if (routes.length === 1) return (yield* verify(routes[0]!)) ? routes[0] : undefined;
  const answered = yield* Deferred.make<void>();
  const decided = yield* Deferred.make<void>();
  let best = routes.length;
  let firstPending = 0;
  const checked = new Set<number>();
  const checks = Effect.forEach(
    routes,
    (route, index) =>
      verify(route).pipe(
        Effect.tap((ok) =>
          Effect.sync(() => {
            checked.add(index);
            while (checked.has(firstPending)) firstPending++;
            if (ok && index < best) {
              best = index;
              Deferred.doneUnsafe(answered, Exit.void);
            }
            if (firstPending >= best) Deferred.doneUnsafe(decided, Exit.void);
          }),
        ),
      ),
    { concurrency: "unbounded", discard: true },
  );
  const grace = Deferred.await(answered).pipe(
    Effect.andThen(Deferred.await(decided).pipe(Effect.timeoutOption(ROUTE_PREFERENCE_GRACE_MS))),
  );
  yield* Effect.raceFirst(checks, grace);
  return routes[best];
});

// A route that times out, or fails after a successful promotion check, loses
// priority for this long so a flaky LAN cannot bounce the connection.
const BETTER_ROUTE_COOLDOWN_MS = 300_000;
// An address on this computer is a tunnel the app starts itself. It is late while the app
// restarts, and then back: it is asked again after this long, and looked at this often while
// another route stands in, because only the tunnel carries the owner's rights. Each miss in a
// row waits four times as long, up to the usual cooldown.
const ROUTE_HERE_COOLDOWN_MS = 4_000;
const ROUTE_HERE_CHECK_INTERVAL_MS = 5_000;
// Once the tunnel carries the work, the session before it stays open this long: answers to what was
// just sent on it still arrive, instead of failing a key typed in a terminal or a commit.
const LAST_ANSWERS_AFTER_SWITCH = "2 seconds";

interface GlobalConnectionPerfProbe {
  readonly onEnvironmentConnected?: (environmentId: string, generation: number) => void;
}

function notifyEnvironmentConnected(environmentId: string, generation: number): void {
  (
    globalThis as { readonly __t3PerfProbe?: GlobalConnectionPerfProbe }
  ).__t3PerfProbe?.onEnvironmentConnected?.(environmentId, generation);
}

interface SupervisorIntent {
  readonly desired: boolean;
  readonly network: NetworkStatus;
}

type SupervisorSignal =
  | { readonly _tag: "ConnectRequested" }
  | { readonly _tag: "DisconnectRequested" }
  | { readonly _tag: "RetryRequested" }
  | {
      readonly _tag: "NetworkChanged";
      readonly network: NetworkStatus;
      readonly initialDiscovery?: boolean;
    }
  | { readonly _tag: "Wakeup"; readonly reason: ConnectionWakeups.ConnectionWakeup }
  | {
      readonly _tag: "BetterRouteAvailable";
      readonly routeId: string;
      readonly session: RpcSession.RpcSession;
      readonly entry: ConnectionCatalogEntry;
    }
  // Nothing, not even a heartbeat, came in for a while. Never queued.
  | { readonly _tag: "Silent" };

interface QueuedSignal {
  readonly signal: SupervisorSignal;
  /** Work epoch when the signal was queued; older epochs are already superseded. */
  readonly epoch: number;
}

interface PendingRetryTrace {
  readonly previousAttempt: Tracer.Span;
  readonly failureCount: number;
  readonly delayMs: number;
  readonly reason: ConnectionAttemptError["reason"];
}

interface TracedAttemptFailure {
  readonly error: ConnectionAttemptError;
  readonly attemptSpan: Option.Option<Tracer.Span>;
}

interface EstablishedLease {
  readonly attemptSpan: Option.Option<Tracer.Span>;
  readonly lease: ConnectionDriver.EnvironmentConnectionLease;
}

interface SpeculativeReplacement {
  readonly active: EstablishedLease;
  readonly scope: Scope.Closeable;
  /** The session it replaces was working, so answers to what was just sent may still come. */
  readonly previousMayAnswer?: boolean;
}

type MonitorLeaseResult =
  | { readonly _tag: "End"; readonly resetRetry: boolean }
  | { readonly _tag: "Adopted"; readonly replacement: SpeculativeReplacement };

type AttemptOutcome =
  | {
      readonly _tag: "Interrupted";
      readonly established: boolean;
      readonly stable: boolean;
      readonly resetRetry: boolean;
      readonly longResume?: boolean;
    }
  | {
      readonly _tag: "Replaced";
      readonly stable: boolean;
      readonly replacement: SpeculativeReplacement;
    }
  | {
      readonly _tag: "Failure";
      readonly established: boolean;
      readonly stable: boolean;
      readonly failure: TracedAttemptFailure;
    };

type EstablishmentEvent =
  | {
      readonly _tag: "Completed";
      readonly exit: Exit.Exit<EstablishedLease, TracedAttemptFailure>;
    }
  | { readonly _tag: "Interrupted"; readonly resetRetry: boolean; readonly longResume?: boolean }
  | { readonly _tag: "TimedOut" };

type EstablishmentInterrupt = "none" | "reset" | "long-resume";

/** What a pending dial has heard so far: HTTP bytes, and the sockets it opened. */
interface PendingDial {
  readonly progress: { readonly received: () => void; readonly lastReceived: () => bigint };
  readonly sessions: ReadonlyMap<string, RpcSession.RpcSession>;
}

export interface EnvironmentSupervisorOptions {
  readonly initiallyDesired?: boolean;
  /**
   * Saves direct addresses from the live session's config snapshots and
   * returns the entry with its updated routes, which later attempts use. The
   * live session is left alone: it already works.
   */
  readonly learnRoutes?: (input: {
    readonly activeRoute: ConnectionRoute;
    readonly reported: ReadonlyArray<ReportedEndpoint>;
    /** Whether the session is end-to-end encrypted. */
    readonly encrypted: boolean;
  }) => Effect.Effect<Option.Option<ConnectionCatalogEntry>>;
  /**
   * Hands each config snapshot's introductions to the registry, with whether the config
   * reached this device without T3 Connect being able to change it: over the encrypted socket
   * or a direct route. Absent introductions are an empty list.
   */
  readonly learnIntroductions?: (input: {
    readonly trusted: boolean;
    readonly introductions: ReadonlyArray<ServerIntroduction>;
  }) => Effect.Effect<void>;
  readonly isRemoved?: () => boolean;
}

/**
 * Delay before the next attempt after `failureCount` consecutive failures
 * (0 for the first retry). The ceiling doubles from 2s up to `maxDelayMs` (5
 * minutes by default, 30 seconds on a phone), and the delay is a random point
 * in its upper half: never quicker than half the ceiling, and spread out so
 * clients that lost the same server do not all reconnect in the same second.
 * `random` is in [0, 1).
 *
 * The long cap only applies to a connection that keeps failing. Returning to
 * the app, the network coming back, an explicit retry and, with
 * `lookAgainAfterMs`, a direct address that answers again all skip the wait.
 */
/**
 * How long a probe on returning to the app waits, given the session's smoothed
 * probe round trip (undefined before one was measured). The quick-probe budget
 * is the fallback until latency is known; a measured slow link can wait longer.
 */
export function resumeProbeBudgetMs(roundTripMs: number | undefined, quickProbeMs: number): number {
  if (roundTripMs === undefined) return quickProbeMs;
  const budget = RESUME_PROBE_ROUND_TRIPS * roundTripMs + RESUME_PROBE_MARGIN_MS;
  return Math.round(Math.min(120_000, Math.max(RESUME_PROBE_MIN_MS, budget)));
}

/**
 * The retry ceiling after a stable session over a direct route was lost
 * `outageMs` ago, or since T3 Connect first said that the computer is away.
 * Other T3 Connect failures keep the plain ladder: when the relay restarts,
 * every client loses it at once and should not all return together.
 */
export function outageRetryMaxDelayMs(outageMs: number, maxDelayMs: number): number {
  return Math.min(maxDelayMs, Math.max(OUTAGE_RETRY_MIN_CEILING_MS, outageMs * OUTAGE_RETRY_SHARE));
}

/**
 * How long a probe after a network change waits, given the round trip the
 * socket answered in before the change. A relay or LAN socket bound to the old
 * network is usually dead, while a tailnet socket survives once the tunnel
 * re-handshakes on the new path. The new path may be slower, so this allows
 * twice the old round trip, within the floor and the quick-probe budget.
 */
export function networkChangeProbeBudgetMs(
  roundTripMs: number | undefined,
  quickProbeMs: number,
): number {
  if (roundTripMs === undefined) return quickProbeMs;
  return Math.min(
    quickProbeMs,
    Math.max(NETWORK_CHANGE_PROBE_MIN_MS, resumeProbeBudgetMs(2 * roundTripMs, quickProbeMs)),
  );
}

export function retryDelayMs(
  failureCount: number,
  random: number,
  maxDelayMs = DEFAULT_CONNECTION_TIMINGS.retryMaxDelayMs,
): number {
  const ceiling = Math.min(maxDelayMs, RETRY_BASE_DELAY_MS * 2 ** (failureCount + 1));
  return Math.round(ceiling / 2 + (ceiling / 2) * random);
}

function annotateTarget(target: ConnectionTarget) {
  return Effect.annotateCurrentSpan({
    "environment.id": target.environmentId,
    "environment.label": target.label,
    "environment.target.kind": target._tag,
  });
}

function availableState(intent: SupervisorIntent, generation: number): SupervisorConnectionState {
  return {
    desired: false,
    network: intent.network,
    phase: "available",
    stage: null,
    attempt: 0,
    generation,
    lastFailure: null,
    routeFailures: new Map(),
    activeRouteId: null,
    retryAt: null,
  };
}

function offlineState(
  intent: SupervisorIntent,
  generation: number,
  attempt: number,
  lastFailure: ConnectionAttemptError | null,
): SupervisorConnectionState {
  return {
    desired: true,
    network: intent.network,
    phase: "offline",
    stage: null,
    attempt,
    generation,
    lastFailure,
    routeFailures: new Map(),
    activeRouteId: null,
    retryAt: null,
  };
}

function connectingState(
  intent: SupervisorIntent,
  generation: number,
  attempt: number,
  lastFailure: ConnectionAttemptError | null,
  stage: SupervisorConnectionState["stage"] = "preparing",
): SupervisorConnectionState {
  return {
    desired: true,
    network: intent.network,
    phase: "connecting",
    stage,
    attempt,
    generation,
    lastFailure,
    routeFailures: new Map(),
    activeRouteId: null,
    retryAt: null,
  };
}

// Any cause that ends an attempt is a failure to retry, including an
// interruption from inside it: only closing the supervisor's scope stops the loop.
function failureFromCause(
  target: ConnectionTarget,
  cause: Cause.Cause<TracedAttemptFailure>,
  established: boolean,
  stable: boolean,
) {
  return {
    _tag: "Failure",
    established,
    stable,
    failure: cause.reasons.find(Cause.isFailReason)?.error ?? unexpectedFailure(target),
  } satisfies AttemptOutcome;
}

function unexpectedFailure(target: ConnectionTarget): TracedAttemptFailure {
  return {
    error: new ConnectionTransientError({
      reason: "transport",
      detail: `${target.label} connection failed unexpectedly.`,
    }),
    attemptSpan: Option.none(),
  };
}

export class EnvironmentSupervisor extends Context.Service<
  EnvironmentSupervisor,
  {
    readonly target: ConnectionTarget;
    readonly state: SubscriptionRef.SubscriptionRef<SupervisorConnectionState>;
    readonly session: SubscriptionRef.SubscriptionRef<Option.Option<RpcSession.RpcSession>>;
    /** Socket that is synchronizing initial config; lets shell/thread sync pipeline on open. */
    readonly openingSession?: SubscriptionRef.SubscriptionRef<Option.Option<RpcSession.RpcSession>>;
    /**
     * Emits the current live session after a wakeup probe confirms it is still healthy, so
     * shell/thread subscriptions wait for verification instead of resubscribing onto a dead lease.
     */
    readonly leaseVerified?: Stream.Stream<RpcSession.RpcSession>;
    readonly prepared: SubscriptionRef.SubscriptionRef<Option.Option<PreparedConnection>>;
    readonly connect: Effect.Effect<void>;
    readonly disconnect: Effect.Effect<void>;
    readonly retryNow: Effect.Effect<void>;
    /**
     * Takes over the computer's new name and addresses. A live session stays; the next attempt
     * uses them.
     */
    readonly updateEntry?: (entry: ConnectionCatalogEntry) => Effect.Effect<void>;
    /**
     * Whether the user removed this computer. Lists and chats save themselves as they close, and
     * after a removal that would put them back on disk.
     */
    readonly isRemoved?: () => boolean;
  }
>()("@t3tools/client-runtime/connection/supervisor/EnvironmentSupervisor") {}

function isLoopbackPrimaryTarget(target: ConnectionTarget): boolean {
  if (target._tag !== "PrimaryConnectionTarget") return false;
  try {
    const hostname = new URL(target.httpBaseUrl).hostname.toLowerCase();
    return (
      hostname === "127.0.0.1" ||
      hostname === "::1" ||
      hostname === "[::1]" ||
      hostname === "localhost"
    );
  } catch {
    return false;
  }
}

export const make = Effect.fn("EnvironmentSupervisor.make")(function* (
  entry: ConnectionCatalogEntry,
  options?: EnvironmentSupervisorOptions,
): Effect.fn.Return<
  EnvironmentSupervisor["Service"],
  never,
  | Connectivity.Connectivity
  | ConnectionDriver.ConnectionDriver
  | Scope.Scope
  | ConnectionWakeups.ConnectionWakeups
> {
  let target = entry.target;
  const loopbackPrimary = isLoopbackPrimaryTarget(target);
  // Relay-specific handling applies when any route is T3 Connect, since the
  // attempt or the live session may be using it.
  const hasRelay = (of: ConnectionCatalogEntry) =>
    connectionRoutes(of).some((route) => route.target._tag === "RelayConnectionTarget");
  let usesRelay = hasRelay(entry);
  const setupTimeoutDetail = () =>
    `${target.label} did not respond during connection setup.${
      usesRelay ? ` ${NETWORK_BLOCKING_HINT}` : ""
    }`;
  yield* annotateTarget(target);

  const connectivity = yield* Connectivity.Connectivity;
  const driver = yield* ConnectionDriver.ConnectionDriver;
  const wakeups = yield* ConnectionWakeups.ConnectionWakeups;
  const timings = yield* ConnectionTimings;
  const networkTiming = yield* Effect.serviceOption(NetworkTiming);
  const clock = yield* Clock.Clock;
  const supervisorScope = yield* Scope.Scope;
  const establishmentTimeout = Duration.fromInputUnsafe(timings.establishmentTimeout);
  const quickProbeMs = Duration.toMillis(Duration.fromInputUnsafe(timings.quickProbeTimeout));
  // Smoothed round trip of answered probes for the current session. Until a
  // probe answers, the session's heartbeat round trip stands in, then the
  // socket handshake. A handshake spans several round trips (TCP, TLS, the
  // upgrade), so it overstates the link, and config loading would inflate it
  // further with server work and decoding.
  let probeRoundTripMs: number | undefined;
  let handshakeRoundTripMs: number | undefined;
  // Heartbeats measured before the device last changed networks describe the old path.
  let pathChangedAt = -1n;
  let probeBudgetWidened = false;
  let synchronizingSince: bigint | undefined;
  const synchronizingSessions = new Map<string, RpcSession.RpcSession>();
  const recordProbeRoundTrip = (sampleMs: number) => {
    probeRoundTripMs =
      probeRoundTripMs === undefined ? sampleMs : 0.7 * probeRoundTripMs + 0.3 * sampleMs;
  };
  // A round trip measured on this socket (an answered probe or a heartbeat),
  // or undefined when only the handshake or nothing is known.
  const measuredRoundTripMs = (lease: ConnectionDriver.EnvironmentConnectionLease) =>
    Effect.gen(function* () {
      if (probeRoundTripMs !== undefined) return probeRoundTripMs;
      const ping =
        lease.session.pingRoundTrip === undefined ? undefined : yield* lease.session.pingRoundTrip;
      return ping !== undefined && ping.measuredAt > pathChangedAt ? ping.milliseconds : undefined;
    });
  // The primary served this client or runs alongside it on loopback. Offline
  // reports are often wrong, so they probe its session without parking it.
  const targetNetwork = (network: NetworkStatus): NetworkStatus =>
    network === "offline" && target._tag === "PrimaryConnectionTarget" ? "unknown" : network;
  const initialIntent: SupervisorIntent = {
    desired: options?.initiallyDesired ?? false,
    network: targetNetwork(yield* connectivity.status),
  };
  let hasKnownNetwork = initialIntent.network !== "unknown";
  const intent = yield* Ref.make(initialIntent);
  const signals = yield* Queue.unbounded<QueuedSignal>();
  // Advances when a new attempt or probe cycle starts and after a live probe is
  // verified, so triggers queued for an older cycle coalesce instead of replaying.
  let signalEpoch = 0;
  const resetRetryState = yield* Ref.make(false);
  // Set while a probe of the live session is running, and kept when it fails
  // or times out: something asked whether the connection still works and it
  // closed or failed before answering, so the follow-up reconnect skips the
  // first backoff rung instead of sleeping.
  const probeUnanswered = yield* Ref.make(false);
  // Set with it when that probe was for a long resume: the replacement then
  // connects even while the network reports offline, as the report is often
  // wrong and the replaced session must not leave the client offline.
  const longResumeProbeUnanswered = yield* Ref.make(false);
  // Whether such a probe runs right now. A check of a silence can end without an answer and leave
  // its mark; the next bytes then settle it, but never a probe still under way.
  let probing = false;
  const lastWakeAtNanos = yield* Ref.make<bigint | undefined>(undefined);
  const leaseVerifiedPubSub = yield* PubSub.sliding<RpcSession.RpcSession>(16);
  // Advanced as a session goes live and kept across loop restarts, so no two sessions share one.
  let generation = 0;
  const state = yield* SubscriptionRef.make<SupervisorConnectionState>(
    !initialIntent.desired
      ? availableState(initialIntent, 0)
      : initialIntent.network === "offline"
        ? offlineState(initialIntent, 0, 0, null)
        : connectingState(initialIntent, 0, 1, null),
  );
  const session = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(Option.none());
  const openingSession = yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(
    Option.none(),
  );
  const prepared = yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none());
  // Learned routes arrive while a session is live, so the route list is read
  // fresh by each attempt and check instead of being fixed at creation.
  const currentEntry = yield* Ref.make(entry);
  const currentRoutes = Ref.get(currentEntry).pipe(Effect.map(connectionRoutes));
  // Set when a better route answered while connected over a worse one; the
  // replacement attempt tries it first. Cleared once an attempt starts.
  const preferredRouteId = yield* Ref.make(Option.none<string>());
  // Monotonic cooldown per route that timed out or failed a promotion.
  const routeCooldowns = new Map<string, { until: bigint; missesHere: number }>();
  // Routes that answered with a different identity. The refusal stays on show until that route
  // connects or the person disconnects; the route is held, never dialed, until a signal that
  // would wake a blocked connection (the person acting, a network change, the app coming back).
  const identityRefusals = new Map<string, ConnectionBlockedError>();
  const heldRoutes = new Set<string>();
  const noteIdentityRefusal = (routeId: string, error: ConnectionAttemptError) => {
    if (!isIdentityRefusal(error)) return;
    identityRefusals.set(routeId, error);
    heldRoutes.add(routeId);
  };
  const shownIdentityRefusal = (): ConnectionBlockedError | null =>
    identityRefusals.values().next().value ?? null;

  // A wake-up spare can race a scheduled promotion. Let them try different
  // addresses, but never open two sockets to the same tunnel beside a live one.
  const pendingTunnels = connectionRoutes(entry).some(routeIsOnThisComputer)
    ? new Set<string>()
    : undefined;
  const withAvailableTunnels = <A, E, R>(
    routes: readonly ConnectionRoute[],
    run: (available: readonly ConnectionRoute[]) => Effect.Effect<A, E, R>,
  ) => {
    if (pendingTunnels === undefined) return run(routes);
    return Effect.acquireUseRelease(
      Effect.sync(() => {
        const available = routes.filter(
          (route) => !pendingTunnels.has(connectionRouteId(route.target)),
        );
        const here = available
          .filter(routeIsOnThisComputer)
          .map((route) => connectionRouteId(route.target));
        for (const id of here) pendingTunnels.add(id);
        return { available, here };
      }),
      ({ available }) => run(available),
      ({ here }) =>
        Effect.sync(() => {
          for (const id of here) pendingTunnels.delete(id);
        }),
    );
  };

  /**
   * A spare dial beside a live socket leaves cooled routes alone unless all
   * others fail. With no live socket, let the driver race them in last place:
   * an address that worked yesterday can hang while a timed-out one is back.
   */
  const connectWithCooldowns = Effect.fnUntraced(function* (
    reportProgress: (progress: ConnectionDriver.ConnectionDriverProgress) => Effect.Effect<void>,
    mode: "connect" | "spare" | "redial",
    deprioritizeRouteId?: string,
  ) {
    const latest = yield* Ref.get(currentEntry);
    const routes = connectionRoutes(latest).filter(
      (route) => !heldRoutes.has(connectionRouteId(route.target)),
    );
    const held = shownIdentityRefusal();
    if (routes.length === 0 && held !== null) return yield* Effect.fail(held);
    const preferred =
      mode === "connect"
        ? yield* Ref.getAndSet(preferredRouteId, Option.none())
        : Option.none<string>();
    const now = yield* Clock.monotonicTimeNanos;
    const cooling = (route: ConnectionRoute) =>
      (routeCooldowns.get(connectionRouteId(route.target))?.until ?? 0n) > now;
    let eligible = routes.filter((route) => !cooling(route));
    const cooled = routes.filter(cooling);
    if (Option.isSome(preferred)) {
      const preferredRoute = routes.find(
        (candidate) => connectionRouteId(candidate.target) === preferred.value,
      );
      if (preferredRoute !== undefined) {
        eligible = [
          preferredRoute,
          ...eligible.filter((candidate) => candidate !== preferredRoute),
        ];
      }
    }
    if (deprioritizeRouteId !== undefined && eligible.length > 1) {
      const deprioritized = eligible.find(
        (candidate) => connectionRouteId(candidate.target) === deprioritizeRouteId,
      );
      if (deprioritized !== undefined) {
        eligible = [...eligible.filter((candidate) => candidate !== deprioritized), deprioritized];
      }
    }
    const deferred = cooled.filter((route) => !eligible.includes(route));
    const dial = (routes: readonly ConnectionRoute[]) => {
      const connect = (available: readonly ConnectionRoute[]) =>
        available.length === 0
          ? Effect.fail(
              new ConnectionTransientError({
                reason: "endpoint-unavailable",
                detail: "These addresses are already being checked.",
              }),
            )
          : driver.connect(entryWithRoutes(latest, available), reportProgress);
      return mode === "spare" ? withAvailableTunnels(routes, connect) : connect(routes);
    };
    if (
      mode === "redial" ||
      (mode === "connect" && timings.routeFallbackDelayMs !== undefined) ||
      eligible.length === 0 ||
      deferred.length === 0
    ) {
      return yield* dial([...eligible, ...deferred]);
    }
    return yield* dial(eligible).pipe(
      Effect.catch((primaryError) => {
        if (primaryError.reason === "unsupported") return Effect.fail(primaryError);
        return dial(deferred).pipe(
          Effect.catch((fallbackError) => {
            if (fallbackError.reason === "unsupported") return Effect.fail(fallbackError);
            const reported: ConnectionAttemptError = isIdentityRefusal(primaryError)
              ? primaryError
              : isIdentityRefusal(fallbackError)
                ? fallbackError
                : primaryError._tag === "ConnectionTransientError"
                  ? primaryError
                  : fallbackError;
            return Effect.fail(reported);
          }),
        );
      }),
    );
  });

  const learnRoutesFrom = Effect.fnUntraced(function* (
    learn: NonNullable<EnvironmentSupervisorOptions["learnRoutes"]>,
    lease: ConnectionDriver.EnvironmentConnectionLease,
    reported: ReadonlyArray<ReportedEndpoint> | undefined,
    requestBetterRouteCheck: Effect.Effect<void>,
  ) {
    if (reported === undefined) return;
    const activeId = connectionRouteId(lease.prepared.target);
    const activeRoute = (yield* currentRoutes).find(
      (route) => connectionRouteId(route.target) === activeId,
    );
    if (activeRoute === undefined) return;
    const updated = yield* learn({
      activeRoute,
      reported,
      encrypted: lease.prepared.e2e === true,
    });
    if (Option.isSome(updated)) {
      yield* Ref.set(currentEntry, updated.value);
      const routes = connectionRoutes(updated.value);
      for (const id of routeCooldowns.keys()) {
        if (!routes.some((route) => connectionRouteId(route.target) === id))
          routeCooldowns.delete(id);
      }
      // A learned route may rank above the one in use.
      yield* requestBetterRouteCheck;
    }
  });

  const betterRoutes = (
    latest: ConnectionCatalogEntry,
    lease: ConnectionDriver.EnvironmentConnectionLease,
  ) => {
    const routes = connectionRoutes(latest);
    const activeId = connectionRouteId(lease.prepared.target);
    const index = routes.findIndex((route) => connectionRouteId(route.target) === activeId);
    return index > 0 ? routes.slice(0, index) : [];
  };

  const routeKindFor = Effect.fnUntraced(function* (
    routeTarget: ConnectionTarget | undefined,
  ): Effect.fn.Return<ConnectionRouteKind | undefined> {
    if (routeTarget === undefined) return undefined;
    const routeId = connectionRouteId(routeTarget);
    const matched = (yield* currentRoutes).find(
      (candidate) => connectionRouteId(candidate.target) === routeId,
    );
    return connectionRouteKind(matched ?? { target: routeTarget, profile: Option.none() });
  });

  const coolRoute = Effect.fnUntraced(function* (routeId: string) {
    const route = (yield* currentRoutes).find(
      (candidate) => connectionRouteId(candidate.target) === routeId,
    );
    if (route === undefined) return;
    const missesHere = routeIsOnThisComputer(route)
      ? (routeCooldowns.get(routeId)?.missesHere ?? 0) + 1
      : 0;
    const coolMs =
      missesHere === 0
        ? BETTER_ROUTE_COOLDOWN_MS
        : Math.min(BETTER_ROUTE_COOLDOWN_MS, ROUTE_HERE_COOLDOWN_MS * 4 ** (missesHere - 1));
    const until = (yield* Clock.monotonicTimeNanos) + BigInt(coolMs) * 1_000_000n;
    routeCooldowns.set(routeId, { until, missesHere });
  });

  const markRouteFailure = (
    routeKind: ConnectionRouteKind | undefined,
    error: ConnectionAttemptError,
    source: "connect" | "preflight",
    attempt?: number,
  ) =>
    markLoad("connect.route.failed", {
      ...(attempt === undefined ? {} : { attempt }),
      environment: target.environmentId.slice(0, 8),
      ...(routeKind === undefined ? {} : { routeKind }),
      reason: error.reason,
      ...(error._tag === "ConnectionTransientError" && error.httpStatus !== undefined
        ? { status: error.httpStatus }
        : {}),
      source,
    });

  // A public descriptor and a ticket cannot tell us whether the tunnel can
  // carry a working socket. Keep using the current session through the first
  // config and an answered probe. Only the winning lease is ever published.
  const tryTunnel = Effect.fnUntraced(function* (
    latest: ConnectionCatalogEntry,
    route: ConnectionRoute,
    canSwitch: Effect.Effect<boolean>,
    onAdopt: (replacement: SpeculativeReplacement) => boolean,
  ) {
    const routeId = connectionRouteId(route.target);
    // A single-route dial skips the driver's multi-route descriptor check.
    // Recheck before consuming the authorization cached by preflight.
    if ((yield* driver.checkRoute(latest, route)) !== "answered" || !(yield* canSwitch)) return;
    const verify = Effect.fnUntraced(function* (
      candidate: ConnectionDriver.EnvironmentConnectionLease,
    ) {
      // Give a socket that closes as soon as it opens the same grace
      // the client gives a route before starting its fallback. Not while the
      // current socket owes a health check its answer: it may be dead.
      if (timings.routeFallbackDelayMs !== undefined && !(yield* Ref.get(probeUnanswered)))
        yield* Effect.sleep(timings.routeFallbackDelayMs);
      if (!(yield* canSwitch)) return;
      yield* candidate.session.probe;
      return candidate;
    });
    let adopted = false;
    return yield* Effect.acquireUseRelease(
      acquireLeaseScope,
      (scope) =>
        Effect.gen(function* () {
          const dial = driver
            .connect(entryWithRoutes(latest, [route]), () => Effect.void)
            .pipe(
              Scope.provide(scope),
              Effect.flatMap((candidate) =>
                Effect.raceFirst(candidate.session.closed, verify(candidate)),
              ),
              Effect.timeoutOrElse({
                duration: establishmentTimeout,
                orElse: () =>
                  Effect.fail(
                    new ConnectionTransientError({
                      reason: "timeout",
                      detail: setupTimeoutDetail(),
                    }),
                  ),
              }),
              Effect.exit,
            );
          const result = yield* dial.pipe(
            Effect.forkIn(scope, { startImmediately: true }),
            Effect.flatMap(Fiber.join),
          );
          if (!(yield* canSwitch)) return;
          if (Exit.isFailure(result)) {
            const error =
              result.cause.reasons.find(Cause.isFailReason)?.error ??
              unexpectedFailure(route.target).error;
            markRouteFailure(connectionRouteKind(route), error, "connect");
            if (isIdentityRefusal(error)) {
              noteIdentityRefusal(routeId, error);
              yield* recordRouteFailure(routeId, error);
            }
            yield* coolRoute(routeId);
            return;
          }
          if (result.value === undefined) return;
          const replacement = {
            active: { lease: result.value, attemptSpan: Option.none<Tracer.Span>() },
            scope,
            previousMayAnswer: !(yield* Ref.get(probeUnanswered)),
          };
          adopted = onAdopt(replacement);
          return adopted ? replacement : undefined;
        }),
      // A dial can take a second to end. The current session may just have closed, and its
      // replacement must not wait for that: closing the scope ends the dial on its own.
      (scope) => (adopted ? Effect.void : forkReleaseLeaseScope(scope, Exit.void)),
    );
  });

  /**
   * Preflights the routes ranked above the one in use and signals the best
   * that would connect. Routes without a cheap check (T3 Connect, SSH) never
   * pass, so they are fallbacks, not destinations. `here` asks only addresses on this computer.
   */
  const checkBetterRoutes = Effect.fnUntraced(function* (
    lease: ConnectionDriver.EnvironmentConnectionLease,
    here: boolean,
    onAdopt: (replacement: SpeculativeReplacement) => boolean,
  ) {
    const path = networkPathVersion;
    const latest = yield* Ref.get(currentEntry);
    const earlier = betterRoutes(latest, lease);
    if (!earlier.length || targetNetwork(yield* connectivity.status) === "offline") return;
    const now = yield* Clock.monotonicTimeNanos;
    const better = earlier.filter(
      (route) =>
        (!here || routeIsOnThisComputer(route)) &&
        !heldRoutes.has(connectionRouteId(route.target)) &&
        (routeCooldowns.get(connectionRouteId(route.target))?.until ?? 0n) <= now,
    );
    if (!better.length) return;
    const verify = (route: ConnectionRoute) =>
      driver.preflight(latest, route, (error) =>
        Effect.sync(() => markRouteFailure(connectionRouteKind(route), error, "preflight")),
      );
    // An old Wi-Fi address can take seconds to time out. Give it the same
    // preference as on initial connect, without keeping a verified VPN link
    // waiting for every other address. The current lease stays live throughout.
    const candidate = yield* preferredVerifiedRoute(better, verify);
    if (candidate === undefined || path !== networkPathVersion) return;
    if (!routeIsOnThisComputer(candidate)) {
      yield* signal({
        _tag: "BetterRouteAvailable",
        routeId: connectionRouteId(candidate.target),
        session: lease.session,
        entry: latest,
      });
      return;
    }
    const canSwitch = Effect.gen(function* () {
      return (
        targetNetwork(yield* connectivity.status) !== "offline" &&
        (yield* Ref.get(currentEntry)) === latest &&
        (yield* Ref.get(intent)).desired &&
        !options?.isRemoved?.() &&
        path === networkPathVersion
      );
    });
    if (!(yield* canSwitch)) return;
    // Only now is the tunnel taken. A spare after a wake-up needs it while its address is still
    // being asked: the spare replaces a socket that may be dead, and must not settle for less.
    return yield* withAvailableTunnels([candidate], (available) =>
      available.length === 0
        ? Effect.succeed(undefined)
        : tryTunnel(latest, candidate, canSwitch, onAdopt),
    );
  });

  // One worker and one pending request per lease. A five-second tick must never
  // crowd out a full check requested by a network change or the minute timer.
  const startBetterRouteChecks = Effect.fnUntraced(function* (
    lease: ConnectionDriver.EnvironmentConnectionLease,
    onAdopt: (replacement: SpeculativeReplacement) => boolean,
  ) {
    const checks = yield* Queue.sliding<"all" | "here">(1);
    const request = Queue.offer(checks, "all").pipe(Effect.asVoid);
    const watch = keepRunning(
      "better-route-checker",
      Effect.gen(function* () {
        for (;;) {
          const kind = yield* Queue.take(checks);
          // A check can interrupt itself. Only the supervisor ending this
          // lease may interrupt the monitor beside it.
          const replacement = yield* checkBetterRoutes(lease, kind === "here", onAdopt).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.failCause(cause),
            ),
          );
          if (replacement !== undefined) return { _tag: "Adopted", replacement } as const;
        }
      }),
    );
    // A local address is saved, never learned. Other addresses can appear
    // during this session, so keep the minute check even on the first route.
    const earlier = betterRoutes(yield* Ref.get(currentEntry), lease);
    const interval = earlier.some(routeIsOnThisComputer)
      ? ROUTE_HERE_CHECK_INTERVAL_MS
      : BETTER_ROUTE_CHECK_INTERVAL_MS;
    let elapsed = 0;
    yield* Stream.tick(interval).pipe(
      Stream.drop(1),
      Stream.runForEach(() => {
        elapsed += interval;
        if (elapsed >= BETTER_ROUTE_CHECK_INTERVAL_MS) {
          elapsed = 0;
          return request;
        }
        return Queue.isFullUnsafe(checks)
          ? Effect.void
          : Queue.offer(checks, "here").pipe(Effect.asVoid);
      }),
      Effect.forkScoped,
    );
    return { request, watch };
  });

  const clearLease = Effect.all(
    [
      SubscriptionRef.set(openingSession, Option.none()),
      SubscriptionRef.set(session, Option.none()),
      SubscriptionRef.set(prepared, Option.none()),
    ],
    { discard: true },
  );

  let routeFailures: ReadonlyMap<string, ConnectionAttemptError> = new Map();
  let activeRouteId: string | null = null;
  let attemptStartedT3ConnectRoute = false;

  const routeUsesT3Connect = (route: ConnectionRoute) =>
    route.target._tag === "RelayConnectionTarget" ||
    (Option.isSome(route.profile) &&
      route.profile.value._tag === "BearerConnectionProfile" &&
      route.profile.value.authorization === "t3-connect");

  const markRouteIfT3Connect = Effect.fnUntraced(function* (routeTarget: ConnectionTarget) {
    if (routeTarget._tag === "RelayConnectionTarget") {
      attemptStartedT3ConnectRoute = true;
      return;
    }
    const routeId = connectionRouteId(routeTarget);
    const matched = (yield* currentRoutes).find(
      (candidate) => connectionRouteId(candidate.target) === routeId,
    );
    if (matched !== undefined && routeUsesT3Connect(matched)) {
      attemptStartedT3ConnectRoute = true;
    }
  });

  const recordRouteFailure = (routeId: string, error: ConnectionAttemptError) =>
    SubscriptionRef.update(state, (current) => {
      routeFailures = new Map(routeFailures).set(routeId, error);
      return { ...current, routeFailures };
    });

  const setState = Effect.fn("EnvironmentSupervisor.setState")(function* (
    next: Omit<SupervisorConnectionState, "routeFailures" | "activeRouteId" | "hasConnected">,
  ) {
    if (next.phase === "available") {
      identityRefusals.clear();
      heldRoutes.clear();
    }
    if (next.phase === "connected" && activeRouteId !== null) {
      identityRefusals.delete(activeRouteId);
      heldRoutes.delete(activeRouteId);
    }
    // A refusal on another route outlives the connection, so it stays in its details.
    if (next.phase === "available" || next.phase === "connected")
      routeFailures = new Map(identityRefusals);
    if (next.phase !== "connecting" && next.phase !== "connected") activeRouteId = null;
    yield* SubscriptionRef.set(state, {
      ...next,
      routeFailures,
      activeRouteId,
      ...(next.generation > 0 ? { hasConnected: true as const } : {}),
    });
  });

  let networkPathVersion = 0;
  // Guard cooldown clears against rapid reachability flaps on the same Wi-Fi/cellular link so
  // repeated network-changed signals do not tear down a healthy relay for a failing direct route.
  const NETWORK_CHANGE_COOLDOWN_CLEAR_GUARD_NANOS = 30_000n * 1_000_000n;
  let lastCooldownClearAtNanos: bigint | undefined;
  const signal = Effect.fn("EnvironmentSupervisor.signal")(function* (next: SupervisorSignal) {
    // External Wi-Fi/Ethernet/VPN changes never change the loopback path to a local server.
    if (loopbackPrimary && next._tag === "Wakeup" && next.reason === "network-changed") {
      return;
    }
    if (next._tag !== "BetterRouteAvailable") heldRoutes.clear();
    const pathChanged =
      (next._tag === "NetworkChanged" && next.initialDiscovery !== true) ||
      (next._tag === "Wakeup" && next.reason === "network-changed");
    if (pathChanged) {
      networkPathVersion++;
      markLoad("connect.path.changed", {
        environment: target.environmentId.slice(0, 8),
        network: next._tag === "NetworkChanged" ? next.network : "changed",
      });
      yield* driver.invalidatePrepared?.(target.environmentId) ?? Effect.void;
    }
    // A new network may restore previously timed-out LAN or tailnet routes right away, but
    // rate-limit clears so reachability flaps cannot repeatedly drop a healthy relay lease.
    if (pathChanged && !(next._tag === "NetworkChanged" && next.network === "offline")) {
      const nowNanos = yield* Clock.monotonicTimeNanos;
      if (
        lastCooldownClearAtNanos === undefined ||
        nowNanos - lastCooldownClearAtNanos >= NETWORK_CHANGE_COOLDOWN_CLEAR_GUARD_NANOS
      ) {
        if (routeCooldowns.size > 0) {
          lastCooldownClearAtNanos = nowNanos;
          routeCooldowns.clear();
        }
      }
    }
    if (Option.isSome(networkTiming) && pathChanged) {
      for (const route of connectionRoutes(yield* Ref.get(currentEntry))) {
        const url = routeHttpBaseUrl(route);
        if (url !== null) networkTiming.value.reset(url);
      }
      const active = yield* SubscriptionRef.get(prepared);
      if (Option.isSome(active)) networkTiming.value.reset(active.value.httpBaseUrl);
    }
    yield* Queue.offer(signals, { signal: next, epoch: signalEpoch });
  });

  const logManagedRelayAccountChange = Effect.logInfo(
    "Managed relay account changed; restarting the environment connection.",
  ).pipe(
    Effect.annotateLogs({
      "environment.id": target.environmentId,
      "environment.label": target.label,
    }),
  );

  const logUnexpectedFailure = (
    failed: "attempt" | "release" | "loop",
    cause: Cause.Cause<TracedAttemptFailure>,
  ) => {
    const died = cause.reasons.find(Cause.isDieReason);
    if (!died && cause.reasons.some(Cause.isFailReason)) return Effect.void;
    return Effect.logError(
      `Connection ${failed} failed with an unexpected ${died ? "defect" : "interruption"}.`,
    ).pipe(
      Effect.annotateLogs({
        "environment.id": target.environmentId,
        "environment.label": target.label,
        "cause.reason_count": cause.reasons.length,
        ...(died ? safeErrorLogAttributes(died.defect) : {}),
      }),
    );
  };

  // Tracks every active or speculative lease scope so handover, disconnects, and
  // supervisor shutdown never leak a socket or background fiber.
  const ownedScopes = new Set<Scope.Closeable>();
  const acquireLeaseScope = Effect.uninterruptible(
    Scope.make().pipe(
      Effect.tap((scope) =>
        Effect.sync(() => {
          ownedScopes.add(scope);
        }),
      ),
    ),
  );
  const releaseLeaseScope = (scope: Scope.Closeable, exit: Exit.Exit<unknown, unknown>) =>
    Effect.uninterruptible(
      Scope.close(scope, exit).pipe(
        Effect.catchCause((cause) => logUnexpectedFailure("release", cause)),
        Effect.ensuring(
          Effect.sync(() => {
            ownedScopes.delete(scope);
          }),
        ),
      ),
    );
  const forkReleaseLeaseScope = (scope: Scope.Closeable, exit: Exit.Exit<unknown, unknown>) =>
    releaseLeaseScope(scope, exit).pipe(
      Effect.forkIn(supervisorScope, { startImmediately: true }),
      Effect.asVoid,
    );
  const closeOwnedScopes = Effect.suspend(() => {
    const scopes = Array.from(ownedScopes);
    ownedScopes.clear();
    return Effect.forEach(scopes, (scope) => releaseLeaseScope(scope, Exit.void), {
      discard: true,
    });
  });

  const reportProgress = Effect.fn("EnvironmentSupervisor.reportProgress")(function* (
    attempt: number,
    nextGeneration: number,
    lastFailure: ConnectionAttemptError | null,
    progress: ConnectionDriver.ConnectionDriverProgress,
  ) {
    if (progress.stage === "route-failed") {
      const routeId = connectionRouteId(progress.target);
      synchronizingSessions.delete(routeId);
      noteIdentityRefusal(routeId, progress.error);
      yield* recordRouteFailure(routeId, progress.error);
      markRouteFailure(yield* routeKindFor(progress.target), progress.error, "connect", attempt);
      if (progress.error.reason === "timeout") {
        yield* coolRoute(routeId);
      }
      return;
    }
    if (progress.stage === "preparing") {
      if (progress.target === undefined) {
        synchronizingSessions.clear();
        synchronizingSince = undefined;
        yield* SubscriptionRef.set(openingSession, Option.none());
      } else {
        activeRouteId = connectionRouteId(progress.target);
        synchronizingSessions.delete(activeRouteId);
        yield* markRouteIfT3Connect(progress.target);
      }
    }
    if ("prepared" in progress) {
      activeRouteId = connectionRouteId(progress.prepared.target);
      yield* markRouteIfT3Connect(progress.prepared.target);
      yield* SubscriptionRef.set(prepared, Option.some(progress.prepared));
    }
    const routeKind = yield* routeKindFor(
      "prepared" in progress ? progress.prepared.target : progress.target,
    );
    markLoad(`connect.${progress.stage}`, {
      attempt,
      environment: target.environmentId.slice(0, 8),
      ...(routeKind === undefined ? {} : { routeKind }),
    });
    if (progress.stage === "synchronizing") {
      synchronizingSince = yield* Clock.monotonicTimeNanos;
      if (progress.session !== undefined) {
        synchronizingSessions.set(connectionRouteId(progress.prepared.target), progress.session);
        yield* SubscriptionRef.set(openingSession, Option.some(progress.session));
      }
    }
    yield* setState(
      connectingState(yield* Ref.get(intent), nextGeneration, attempt, lastFailure, progress.stage),
    );
  });

  const establishConnection = Effect.fnUntraced(function* (
    attempt: number,
    nextGeneration: number,
    lastFailure: ConnectionAttemptError | null,
    synchronizedRoutes: Ref.Ref<number>,
  ) {
    attemptStartedT3ConnectRoute = false;
    return yield* connectWithCooldowns(
      (progress) =>
        (progress.stage === "synchronizing"
          ? Ref.update(synchronizedRoutes, (count) => count + 1)
          : Effect.void
        ).pipe(Effect.andThen(reportProgress(attempt, nextGeneration, lastFailure, progress))),
      "connect",
    );
  });

  const traceRelayEstablishment = (
    effect: Effect.Effect<
      ConnectionDriver.EnvironmentConnectionLease,
      ConnectionAttemptError,
      Scope.Scope
    >,
    attempt: number,
    nextGeneration: number,
    pendingRetry: Option.Option<PendingRetryTrace>,
  ) => {
    const traced = Effect.gen(function* () {
      const attemptSpan = yield* Effect.currentSpan.pipe(Effect.orDie);
      yield* annotateTarget(target);
      yield* Effect.annotateCurrentSpan({
        "connection.attempt": attempt,
        "connection.generation": nextGeneration,
        "connection.retry.failure_count": Option.match(pendingRetry, {
          onNone: () => 0,
          onSome: (retry) => retry.failureCount,
        }),
      });
      const lease = yield* effect.pipe(
        Effect.mapError((error): TracedAttemptFailure => ({
          error,
          attemptSpan: Option.some(attemptSpan),
        })),
      );
      return { attemptSpan: Option.some(attemptSpan), lease };
    }).pipe(Effect.withSpan("relay.connection.attempt", { root: true }));

    return Option.match(pendingRetry, {
      onNone: () => traced,
      onSome: (retry) =>
        traced.pipe(
          Effect.linkSpans(retry.previousAttempt, {
            "connection.retry.delay_ms": retry.delayMs,
            "connection.retry.reason": retry.reason,
          }),
        ),
    }).pipe(withRelayClientTracing);
  };

  const establishTracedConnection = Effect.fnUntraced(function* (
    attempt: number,
    nextGeneration: number,
    lastFailure: ConnectionAttemptError | null,
    pendingRetry: Option.Option<PendingRetryTrace>,
    synchronizedRoutes: Ref.Ref<number>,
  ) {
    if (usesRelay) {
      return yield* traceRelayEstablishment(
        establishConnection(attempt, nextGeneration, lastFailure, synchronizedRoutes),
        attempt,
        nextGeneration,
        pendingRetry,
      );
    }
    return yield* establishConnection(
      attempt,
      nextGeneration,
      lastFailure,
      synchronizedRoutes,
    ).pipe(
      Effect.map((lease) => ({
        attemptSpan: Option.none<Tracer.Span>(),
        lease,
      })),
      Effect.mapError((error): TracedAttemptFailure => ({
        error,
        attemptSpan: Option.none(),
      })),
    );
  });

  const establishSpeculativeConnection = Effect.fnUntraced(function* (
    nextGeneration: number,
    deprioritizeRouteId?: string,
    redialSessions?: Map<string, RpcSession.RpcSession>,
  ) {
    const dial = connectWithCooldowns(
      (progress) => {
        if (progress.stage === "synchronizing" && progress.session !== undefined) {
          redialSessions?.set(connectionRouteId(progress.prepared.target), progress.session);
          return SubscriptionRef.set(openingSession, Option.some(progress.session));
        }
        if (progress.stage === "route-failed") {
          redialSessions?.delete(connectionRouteId(progress.target));
        }
        if (progress.stage === "route-failed" && isIdentityRefusal(progress.error)) {
          return Effect.sync(() =>
            noteIdentityRefusal(connectionRouteId(progress.target), progress.error),
          );
        }
        if (progress.stage === "route-failed" && progress.error.reason === "timeout") {
          return coolRoute(connectionRouteId(progress.target));
        }
        return Effect.void;
      },
      redialSessions === undefined ? "spare" : "redial",
      deprioritizeRouteId,
    );
    if (usesRelay) {
      return yield* traceRelayEstablishment(dial, 1, nextGeneration, Option.none());
    }
    return yield* dial.pipe(
      Effect.map((lease): EstablishedLease => ({
        attemptSpan: Option.none(),
        lease,
      })),
      Effect.mapError((error): TracedAttemptFailure => ({
        error,
        attemptSpan: Option.none(),
      })),
    );
  });

  const makeDialProgress = () => {
    let receivedAt = clock.monotonicTimeNanosUnsafe();
    return {
      received: () => {
        receivedAt = clock.monotonicTimeNanosUnsafe();
      },
      lastReceived: () => receivedAt,
    };
  };

  // Direct addresses whose answer ended a wait and led to no session. Each must fall silent before
  // it ends another, so a computer that answers but refuses is still retried ever more rarely.
  const answeredInVain = new Set<string>();
  /** Asks direct addresses once: whether one that was silent answers as this computer. */
  const isBackAtDirectAddress = Effect.fnUntraced(function* (
    asks: (route: ConnectionRoute) => boolean = () => true,
  ) {
    const latest = yield* Ref.get(currentEntry);
    const routes = connectionRoutes(latest).filter(
      (route) => !heldRoutes.has(connectionRouteId(route.target)) && asks(route),
    );
    if (routes.length === 0) return false;
    // A new answer ends the wait immediately. A silent or already tried address
    // must neither win the race nor hold up an answer on another network.
    const checks = routes.map((route) =>
      driver.checkRoute(latest, route).pipe(
        Effect.flatMap((check) => {
          const routeId = connectionRouteId(route.target);
          if (check !== "answered") answeredInVain.delete(routeId);
          if (check !== "answered" || answeredInVain.has(routeId)) return Effect.fail(false);
          answeredInVain.add(routeId);
          return Effect.void;
        }),
      ),
    );
    return yield* Effect.isSuccess(Effect.raceAll(checks));
  });

  // A laptop changing networks can leave HTTP requests stranded on the old path too.
  // For a short outage ask only direct addresses, without credentials. Keep the normal
  // attempts (and their full timeouts) for a slow link, a relay or a longer outage.
  let quickLookUntil = 0n;
  const startQuickLooks = () => {
    if (!liveOverRelay && timings.quickLookForMs !== undefined)
      quickLookUntil =
        clock.monotonicTimeNanosUnsafe() + BigInt(timings.quickLookForMs) * 1_000_000n;
  };
  const lookingQuickly = () => clock.monotonicTimeNanosUnsafe() < quickLookUntil;
  // Stay below the descriptor's 500ms hedge. One outstanding check per address.
  const quickCheck = isBackAtDirectAddress((route) => routeHttpBaseUrl(route) !== null).pipe(
    Effect.timeoutOrElse({ duration: "450 millis", orElse: () => Effect.succeed(false) }),
  );
  const quickReturn = Effect.gen(function* () {
    while (lookingQuickly()) {
      yield* Effect.sleep(QUICK_LOOK_DELAY_MS);
      const current = yield* SubscriptionRef.get(state);
      if (current.phase === "connected" && !current.checking) {
        // Traffic came back on the original socket. The next outage starts fresh.
        quickLookUntil = 0n;
        answeredInVain.clear();
        break;
      }
      if (lookingQuickly() && (yield* quickCheck)) return;
    }
    return yield* Effect.never;
  });

  /**
   * Dials every address again, quietly, while a pending try hears nothing, and returns the first
   * result that settles the attempt. Within one try a refused address is not dialed twice and a
   * hanging one holds on until its timeout, so a computer that came back would go unnoticed. The
   * pending try stays: on a very slow link it is the one that answers. The dials get further apart
   * the longer the computer is away, but one follows at once when a direct address answers again
   * (`lookAgainAfterMs`).
   */
  const redialWhileSilent = Effect.fnUntraced(function* (
    pending: PendingDial,
    nextGeneration: number,
    redialAfterMs: number,
    unreachableSince: number,
    onRedial: (finished: Deferred.Deferred<void>) => void,
  ) {
    const attemptScope = yield* Scope.Scope;
    let addressReturned = false;
    const awaitSilence = Effect.fnUntraced(function* (dial: PendingDial, notBefore: bigint) {
      let lookedAt = notBefore;
      const mayLookQuickly = () =>
        lookingQuickly() && dial.sessions.size === 0 && pending.sessions.size === 0;
      const lastHeard = Effect.gen(function* () {
        let heardAt = dial.progress.lastReceived();
        if (notBefore > heardAt) heardAt = notBefore;
        for (const { receivedAt } of dial.sessions.values()) {
          const received = receivedAt === undefined ? 0n : yield* receivedAt;
          if (received > heardAt) heardAt = received;
        }
        return heardAt;
      });
      for (;;) {
        // A retry can try once through an incorrect offline report. Its automatic
        // redials wait for the online signal, which restarts the whole attempt.
        // That signal can get lost, so keep looking instead of waiting for it.
        if (targetNetwork(yield* connectivity.status) === "offline") {
          yield* Effect.sleep(LOOK_HERE_MS);
          continue;
        }
        const heardAt = yield* lastHeard;
        const heartbeatGapMs = dial.sessions.size > 0 ? HEARTBEAT_GAP_MS : 0;
        const silenceMs =
          Math.max(
            redialAfterMs,
            outageRetryMaxDelayMs(
              (yield* Clock.currentTimeMillis) - unreachableSince,
              timings.retryMaxDelayMs,
            ),
          ) + heartbeatGapMs;
        const now = yield* Clock.monotonicTimeNanos;
        const msSince = (since: bigint) => Number(now - since) / 1_000_000;
        const remainingMs = silenceMs - msSince(heardAt);
        if (remainingMs <= 0) return;
        const quick = mayLookQuickly();
        // An open socket gets a full heartbeat before the first check. Once
        // silent, keep checking the address even while the spare is pending.
        const interval = quick ? QUICK_LOOK_DELAY_MS : (timings.lookAgainAfterMs ?? Infinity);
        const untilLookMs = Math.max(
          interval - msSince(lookedAt),
          (heartbeatGapMs ? heartbeatGapMs + redialAfterMs : interval) - msSince(heardAt),
        );
        if (untilLookMs <= 0) {
          const back = yield* quick ? quickCheck : isBackAtDirectAddress();
          // Either socket can start answering during the address check.
          if (back && (!quick || mayLookQuickly()) && (yield* lastHeard) <= heardAt) {
            // If the second dial also stalled, replace it without another wait.
            addressReturned = true;
            return;
          }
          lookedAt = yield* Clock.monotonicTimeNanos;
        } else {
          yield* Effect.sleep(Math.ceil(Math.min(remainingMs, untilLookMs)));
        }
      }
    });
    let dialedAt = yield* Clock.monotonicTimeNanos;
    let finished: Deferred.Deferred<void> | undefined;
    for (;;) {
      if (finished === undefined) {
        yield* awaitSilence(pending, dialedAt);
        finished = yield* Deferred.make<void>();
        onRedial(finished);
      }
      addressReturned = false;
      dialedAt = yield* Clock.monotonicTimeNanos;
      markLoad("connect.redial", { environment: target.environmentId.slice(0, 8) });
      const dial = { progress: makeDialProgress(), sessions: new Map() };
      const scope = yield* Effect.uninterruptible(
        acquireLeaseScope.pipe(
          Effect.tap((created) =>
            Scope.addFinalizerExit(attemptScope, (exit) => releaseLeaseScope(created, exit)),
          ),
        ),
      );
      const exit = yield* Effect.raceFirst(
        establishSpeculativeConnection(nextGeneration, undefined, dial.sessions).pipe(
          Scope.provide(scope),
          Effect.provideService(RequestProgress, dial.progress),
          Effect.exit,
        ),
        awaitSilence(dial, dialedAt).pipe(Effect.as(undefined)),
      );
      if (exit !== undefined) {
        if (Exit.isSuccess(exit)) return exit;
        const error = exit.cause.reasons.find(Cause.isFailReason)?.error.error;
        if (error?._tag === "ConnectionBlockedError" && !isIdentityRefusal(error)) return exit;
      }
      // Subscriptions must not wait on the socket that is going away.
      yield* SubscriptionRef.set(
        openingSession,
        Option.fromNullishOr([...pending.sessions.values()].at(-1)),
      );
      yield* forkReleaseLeaseScope(scope, Exit.void);
      // Do not release a failed first attempt into backoff while replacing
      // a stalled spare on the strength of a fresh answer.
      if (!addressReturned) {
        yield* Deferred.succeed(finished, undefined);
        finished = undefined;
      }
    }
  });

  // The app came back, or the network did, while an attempt was under way. The attempt goes on,
  // but if it fails, the waits after it start short again, as they do for a pending retry.
  let wokeDuringAttempt = false;

  const isSessionClosed = (candidate: RpcSession.RpcSession) =>
    Effect.raceFirst(
      candidate.closed.pipe(Effect.match({ onFailure: () => true, onSuccess: () => true })),
      Effect.succeed(false),
    );

  const waitForEstablishmentInterrupt = Effect.fnUntraced(function* (
    ignoreOffline: boolean,
    startingPathVersion: number,
    attemptEpoch: number,
    ignoreLongResumeSetup: boolean,
  ): Effect.fn.Return<EstablishmentInterrupt> {
    // Primary and explicit attempts can survive an offline report. Restart
    // them on recovery in case the old route is still hanging.
    let deviceOffline = (yield* connectivity.status) === "offline";
    for (;;) {
      const queued = yield* Queue.take(signals);
      const next = queued.signal;
      // Triggers queued before this attempt began are already reflected in the
      // routes/credentials/session it is building (or in the trigger that
      // started it), so replaying them would cancel fresh setup for nothing.
      if (
        queued.epoch < attemptEpoch &&
        next._tag !== "DisconnectRequested" &&
        next._tag !== "NetworkChanged" &&
        !(next._tag === "Wakeup" && next.reason === "network-changed")
      ) {
        continue;
      }
      switch (next._tag) {
        case "DisconnectRequested":
          return "none";
        case "RetryRequested":
          // Once the loop has taken this retry's flag, the running attempt is
          // the one the retry asked for.
          if (yield* Ref.get(resetRetryState)) {
            return "none";
          }
          break;
        case "NetworkChanged":
          if (next.network === "offline") {
            if (target._tag !== "PrimaryConnectionTarget" && !ignoreOffline) return "none";
            deviceOffline = true;
          } else if (deviceOffline) {
            return "reset";
          }
          break;
        case "ConnectRequested":
        case "BetterRouteAvailable":
        case "Silent":
          break;
        case "Wakeup":
          if (ConnectionWakeups.resetsRetryBackoff(next.reason)) wokeDuringAttempt = true;
          // A request on the old interface can remain pending until its HTTP
          // or socket timeout. A wake already queued before this attempt is
          // harmless: the attempt selected its routes on the new path.
          if (next.reason === "network-changed" && startingPathVersion !== networkPathVersion) {
            return "none";
          }
          if (next.reason === "application-active-reconnect") {
            if (ignoreLongResumeSetup) break;
            return "long-resume";
          }
          if (next.reason === "credentials-changed" && usesRelay) {
            const routes = yield* currentRoutes;
            if (attemptStartedT3ConnectRoute || routes.every(routeUsesT3Connect)) {
              yield* logManagedRelayAccountChange;
              return "none";
            }
          }
          break;
      }
    }
  });

  // Signals that end a connected lease whatever its health: "reset" ends it
  // and restarts the retry ladder, "end" ends it, undefined keeps it.
  const isRelayLease = (lease: ConnectionDriver.EnvironmentConnectionLease) =>
    lease.prepared.target._tag === "RelayConnectionTarget";

  const connectedLeaseEnd = Effect.fnUntraced(function* (
    next: SupervisorSignal,
    lease: ConnectionDriver.EnvironmentConnectionLease,
  ) {
    if (next._tag === "DisconnectRequested") {
      return "end" as const;
    }
    if (next._tag === "BetterRouteAvailable") {
      if (
        next.session !== lease.session ||
        next.entry !== (yield* Ref.get(currentEntry)) ||
        targetNetwork(yield* connectivity.status) === "offline"
      ) {
        return undefined;
      }
      // Replaced like a long resume: the new attempt prefers the better route
      // and its session takes over the durable subscriptions.
      yield* Ref.set(preferredRouteId, Option.some(next.routeId));
      return "reset" as const;
    }
    if (next._tag !== "Wakeup") {
      return undefined;
    }
    // Only a session over T3 Connect holds the old account's credential.
    if (next.reason === "credentials-changed" && isRelayLease(lease)) {
      yield* logManagedRelayAccountChange;
      return "end" as const;
    }
    return undefined;
  });

  // How long a signal waits for the live session to answer a probe, or
  // undefined when the signal does not question the connection. `roundTripMs`
  // is the round trip measured on the live socket, if any.
  const probeTimeoutFor = (
    next: SupervisorSignal,
    roundTripMs: number | undefined,
  ): Duration.Input | undefined => {
    if (next._tag === "NetworkChanged" && next.initialDiscovery === true) {
      return undefined;
    }
    const roundTripBeforeChange = roundTripMs;
    if (
      next._tag === "NetworkChanged" ||
      (next._tag === "Wakeup" && next.reason === "network-changed")
    ) {
      probeRoundTripMs = undefined;
      handshakeRoundTripMs = undefined;
      roundTripMs = undefined;
      pathChangedAt = clock.monotonicTimeNanosUnsafe();
    }
    switch (next._tag) {
      case "RetryRequested":
      case "Silent":
        return timings.quickProbeTimeout;
      case "NetworkChanged":
        return next.network === "unknown"
          ? undefined
          : Duration.millis(networkChangeProbeBudgetMs(roundTripBeforeChange, quickProbeMs));
      case "Wakeup":
        switch (next.reason) {
          case "application-active":
            return CONNECTION_PROBE_TIMEOUT;
          // Back in the app. A suspended socket usually still works, and
          // keeping it is much quicker than reconnecting and re-downloading
          // the snapshots. A socket the OS killed without a close event misses
          // a probe sized to the round trip it used to answer in.
          case "application-focus":
          case "application-active-probe":
          case "application-active-reconnect":
            return Duration.millis(
              resumeProbeBudgetMs(roundTripMs ?? handshakeRoundTripMs, quickProbeMs),
            );
          // A socket opened on the previous network may now be unroutable.
          case "network-changed":
            return Duration.millis(networkChangeProbeBudgetMs(roundTripBeforeChange, quickProbeMs));
          case "window-focus":
          case "credentials-changed":
            return undefined;
        }
      case "ConnectRequested":
      case "DisconnectRequested":
      case "BetterRouteAvailable":
        return undefined;
    }
  };

  /** A new network or a return to the app may have brought a better route back. */
  const mayBringBetterRoute = (next: SupervisorSignal) =>
    (next._tag === "NetworkChanged" &&
      next.network !== "offline" &&
      next.initialDiscovery !== true) ||
    (next._tag === "Wakeup" && ConnectionWakeups.resetsRetryBackoff(next.reason));

  const isForegroundProbe = (next: SupervisorSignal) =>
    next._tag === "Wakeup" && next.reason === "application-active";

  const isLongResume = (next: SupervisorSignal) =>
    next._tag === "Wakeup" && next.reason === "application-active-reconnect";

  const isShortResumeProbe = (next: SupervisorSignal) =>
    next._tag === "Wakeup" && next.reason === "application-active-probe";

  const isNetworkChangeProbe = (next: SupervisorSignal) =>
    next._tag === "Wakeup" && next.reason === "network-changed";

  const isApplicationActiveSignal = (next: SupervisorSignal) =>
    next._tag === "Wakeup" && ConnectionWakeups.isApplicationActiveWakeup(next.reason);

  const shouldNotifyLeaseVerified = (next: SupervisorSignal) =>
    isApplicationActiveSignal(next) ||
    (next._tag === "Wakeup" && next.reason === "network-changed");

  const isResume = (next: SupervisorSignal) =>
    next._tag === "Wakeup" &&
    (next.reason === "application-focus" ||
      next.reason === "application-active-probe" ||
      next.reason === "application-active-reconnect");

  const timedProbe = (lease: ConnectionDriver.EnvironmentConnectionLease) =>
    Effect.gen(function* () {
      const startedAt = yield* Clock.monotonicTimeNanos;
      const routeKind = yield* routeKindFor(lease.prepared.target);
      yield* lease.session.probe.pipe(
        Effect.onExit((exit) =>
          Clock.monotonicTimeNanos.pipe(
            Effect.flatMap((finishedAt) =>
              Effect.sync(() => {
                markLoad("connect.probe.finished", {
                  environment: target.environmentId.slice(0, 8),
                  ...(routeKind === undefined ? {} : { routeKind }),
                  ms: Math.round(Number(finishedAt - startedAt) / 1_000_000),
                  outcome: Exit.isSuccess(exit)
                    ? "answered"
                    : Cause.hasInterruptsOnly(exit.cause)
                      ? "interrupted"
                      : "failed",
                });
              }),
            ),
          ),
        ),
      );
      recordProbeRoundTrip(Number((yield* Clock.monotonicTimeNanos) - startedAt) / 1_000_000);
      probeBudgetWidened = false;
    });

  // How many sessions in a row took over from one that had fallen silent. A browser shows nothing of
  // a message until it is whole, so one big answer on a slow line looks like a dead one. Asked for
  // again over the next session it would be cut off at the same point, for ever: each takeover in
  // a row gives the next session twice as long. A phone gets such answers in pieces.
  let silentTakeovers = 0;

  // A timer paused by the OS can run several seconds after the app came
  // back. Count the silence since that wake, or since what came in after it,
  // without granting a second grace. Traffic older than the whole grace means
  // that the app slept again after that wake.
  const resumedAt = (sleptAt: bigint, now: bigint, received: bigint, graceMs: number) =>
    Ref.get(lastWakeAtNanos).pipe(
      Effect.map((wake) => {
        if (wake === undefined || wake <= sleptAt) return now;
        if (received <= wake) return wake;
        return Number(now - received) / 1_000_000 < graceMs ? received : now;
      }),
    );

  /**
   * Says that nothing came in for `silenceCheckMs`, and takes it back with the first bytes. Apart from
   * the checks of the connection: one may already run for another reason as the silence begins, and
   * go on after the bytes are back.
   */
  const showSilence = Effect.fnUntraced(function* ({
    session,
  }: ConnectionDriver.EnvironmentConnectionLease) {
    const receivedAt = session.silenceSince ?? session.receivedAt;
    const { silenceCheckMs } = timings;
    if (silenceCheckMs === undefined || receivedAt === undefined) return yield* Effect.never;
    const show = (checking: boolean) =>
      SubscriptionRef.update(state, (current) => ({ ...current, checking }));
    let since = yield* Clock.monotonicTimeNanos;
    let shown = false;
    let busyGraceFor: bigint | undefined;
    for (;;) {
      const now = yield* Clock.monotonicTimeNanos;
      const received = yield* receivedAt;
      if (received > since) {
        since = received;
        if (!probing) yield* Ref.set(probeUnanswered, false);
      }
      const waitMs = silenceCheckMs - Number(now - since) / 1_000_000;
      if (shown !== waitMs <= 0) yield* show((shown = !shown));
      const sleepMs = shown ? FRAME_CHECK_EVERY_MS : waitMs;
      yield* Effect.sleep(sleepMs);
      const wokeAt = yield* Clock.monotonicTimeNanos;
      // Once checking is already shown, only fresh bytes clear it; a later stall
      // must not flip a silent socket back to "connected".
      if (shown) continue;
      const overshootMs = Number(wokeAt - now) / 1_000_000 - sleepMs;
      // The app was suspended, or the JS thread was busy across the deadline.
      if (overshootMs > SUSPENDED_AFTER_MS) {
        since = yield* resumedAt(now, wokeAt, yield* receivedAt, silenceCheckMs);
      } else if (overshootMs > BUSY_THREAD_GRACE_MS && busyGraceFor !== received) {
        busyGraceFor = received;
        since = yield* resumedAt(now, wokeAt, yield* receivedAt, silenceCheckMs);
      }
    }
  });

  // Holds a connected lease until it must end, and returns whether to restart
  // the retry ladder or seamlessly adopt a speculative replacement. Returning
  // to the app, an explicit retry, and the network reporting offline all probe
  // the live session instead of replacing it, so a healthy slow socket is not
  // torn down. Mobile resumes race a speculative replacement WebSocket in
  // parallel after a short grace period (120ms short resume, 0ms long resume),
  // adopting whichever wins without killing a healthy socket.
  const monitorConnectedLease = Effect.fnUntraced(function* (
    lease: ConnectionDriver.EnvironmentConnectionLease,
    leaseGeneration: number,
    leaseEpoch: number,
    requestBetterRouteCheck: Effect.Effect<void>,
    onAdopt: (replacement: SpeculativeReplacement) => boolean,
    /** Whether a tunnel tried beside this lease takes over, so nothing here is worth waiting for. */
    tunnelTakesOver: () => boolean,
  ): Effect.fn.Return<MonitorLeaseResult, ConnectionAttemptError, Scope.Scope> {
    // A probe answers an explicit retry here, so the retry must not also reset
    // the backoff of a later, unrelated failure.
    const takeQueuedSignal = Queue.take(signals).pipe(
      Effect.tap(({ signal }) =>
        signal._tag === "RetryRequested" ? Ref.set(resetRetryState, false) : Effect.void,
      ),
    );
    const takeSignal = takeQueuedSignal.pipe(Effect.map(({ signal }) => signal));
    const readInboundFrames = lease.session.inboundFrames ?? Effect.succeed(0);
    const waitForInboundFrame = (framesBefore: number, startedAt: bigint, forSilence = false) => {
      if (forSilence) {
        const progressAt = lease.session.silenceSince ?? lease.session.receivedAt;
        if (progressAt !== undefined) {
          return Effect.sleep(FRAME_CHECK_EVERY_MS).pipe(
            Effect.andThen(progressAt),
            Effect.repeat({ while: (received) => received <= startedAt }),
            Effect.asVoid,
          );
        }
      }
      return lease.session.inboundFrames !== undefined
        ? Effect.sleep(FRAME_CHECK_EVERY_MS).pipe(
            Effect.andThen(lease.session.inboundFrames),
            Effect.repeat({ while: (frames) => frames === framesBefore }),
            Effect.asVoid,
          )
        : lease.session.receivedAt !== undefined
          ? Effect.sleep(FRAME_CHECK_EVERY_MS).pipe(
              Effect.andThen(lease.session.receivedAt),
              Effect.repeat({ while: (received) => received <= startedAt }),
              Effect.asVoid,
            )
          : Effect.never;
    };
    const connectedAt = yield* Clock.monotonicTimeNanos;
    // The first path report can arrive just after launch. Give the new socket its
    // startup grace, but still check a real network change if it never answers.
    const freshUntil = connectedAt + BigInt(timings.freshConnectionMs ?? 0) * 1_000_000n;
    const spareGrace = Effect.map(Clock.monotonicTimeNanos, (now) =>
      Duration.max(SPECULATIVE_REPLACE_GRACE_SHORT, Duration.nanos(freshUntil - now)),
    );
    const takeovers = silentTakeovers;
    silentTakeovers = 0;
    // Waits until nothing came in for `silenceCheckMs` since the last bytes or the last check.
    let silenceCheckedAt = connectedAt;
    const takeoversInARow = (heardAt: bigint) =>
      Number(heardAt - connectedAt) / 1_000_000 < BACKOFF_RESET_AFTER_MS ? takeovers : 0;
    const awaitSilence = Effect.fnUntraced(function* (spare?: PendingDial["progress"]) {
      const receivedAt = lease.session.silenceSince ?? lease.session.receivedAt;
      const checkAfterMs = timings.silenceProbeAfterMs ?? timings.silenceCheckMs;
      if (checkAfterMs === undefined || receivedAt === undefined) {
        return yield* Effect.never;
      }
      let busyGraceFor: bigint | undefined;
      for (;;) {
        const received = yield* receivedAt;
        const checked = received > silenceCheckedAt ? received : silenceCheckedAt;
        const progress = spare?.lastReceived() ?? 0n;
        const since = progress > checked ? progress : checked;
        const askedAt = yield* Clock.monotonicTimeNanos;
        // A heartbeat after the handoff makes the next silence a new outage, but only once: a
        // large reply asked for again can start right behind that heartbeat on every session.
        const ping =
          takeovers === 1 && lease.session.pingRoundTrip
            ? yield* lease.session.pingRoundTrip
            : undefined;
        const inARow = ping && ping.measuredAt > connectedAt ? 0 : takeoversInARow(since);
        const probeAfterMs = checkAfterMs * 2 ** Math.min(2, inARow);
        const waitMs = Math.min(checkAfterMs, probeAfterMs - Number(askedAt - since) / 1_000_000);
        if (waitMs <= 0) {
          silenceCheckedAt = askedAt;
          return { signal: { _tag: "Silent" }, epoch: signalEpoch } satisfies QueuedSignal;
        }
        yield* Effect.sleep(Duration.millis(waitMs));
        // A sleep that ran far over means the app was suspended or the JS thread was busy.
        const wokeAt = yield* Clock.monotonicTimeNanos;
        const overshootMs = Number(wokeAt - askedAt) / 1_000_000 - waitMs;
        if (overshootMs > SUSPENDED_AFTER_MS) {
          silenceCheckedAt = yield* resumedAt(askedAt, wokeAt, yield* receivedAt, checkAfterMs);
        } else if (overshootMs > BUSY_THREAD_GRACE_MS && busyGraceFor !== received) {
          busyGraceFor = received;
          silenceCheckedAt = yield* resumedAt(askedAt, wokeAt, yield* receivedAt, checkAfterMs);
        }
      }
    });
    // The first spare can itself have been sent into the outage. Between
    // checks a verified return can bring the next one forward.
    const waitForSignalOrSilence = Effect.suspend(() => {
      if (!lookingQuickly()) return Effect.raceFirst(takeQueuedSignal, awaitSilence());
      return Effect.raceAllFirst([
        takeQueuedSignal,
        awaitSilence(),
        Effect.gen(function* () {
          yield* quickReturn;
          if (
            !(yield* SubscriptionRef.get(state)).checking ||
            !lease.session.receivedAt ||
            (yield* lease.session.receivedAt) > silenceCheckedAt
          )
            return yield* Effect.never;
          silenceCheckedAt = yield* Clock.monotonicTimeNanos;
          return { signal: { _tag: "Silent" }, epoch: signalEpoch } satisfies QueuedSignal;
        }),
      ]);
    });
    let lastVerifiedProbeEpoch = -1;
    let lastVerifiedNotified = false;
    const isRedundantVerifiedWake = (signal: SupervisorSignal) =>
      signal._tag === "ConnectRequested" ||
      (signal._tag === "Wakeup" &&
        (signal.reason === "application-focus" ||
          signal.reason === "application-active" ||
          signal.reason === "application-active-probe" ||
          signal.reason === "application-active-reconnect"));
    // Decisions queued before this session became live belonged to its predecessor
    // or setup attempt and must not probe or replace the fresh successor.
    const isStalePreLeaseSignal = (queued: QueuedSignal) =>
      queued.epoch < leaseEpoch &&
      (queued.signal._tag === "RetryRequested" || isRedundantVerifiedWake(queued.signal));
    // Arrived while a transfer kept a socket whose probe is still unanswered: checked afresh.
    let nextQueued: QueuedSignal | undefined;
    for (;;) {
      let queued = nextQueued ?? (yield* waitForSignalOrSilence);
      nextQueued = undefined;
      while (
        isStalePreLeaseSignal(queued) ||
        (queued.epoch <= lastVerifiedProbeEpoch && isRedundantVerifiedWake(queued.signal))
      ) {
        const skipped = queued.signal;
        if (
          !isStalePreLeaseSignal(queued) &&
          skipped._tag === "Wakeup" &&
          shouldNotifyLeaseVerified(skipped) &&
          !lastVerifiedNotified
        ) {
          yield* PubSub.publish(leaseVerifiedPubSub, lease.session);
          lastVerifiedNotified = true;
        }
        if (skipped._tag === "Wakeup" && ConnectionWakeups.resetsRetryBackoff(skipped.reason)) {
          yield* requestBetterRouteCheck;
        }
        queued = yield* waitForSignalOrSilence;
      }
      const next = queued.signal;
      const end = yield* connectedLeaseEnd(next, lease);
      if (end !== undefined) {
        return { _tag: "End", resetRetry: end === "reset" } as const;
      }
      if (mayBringBetterRoute(next)) yield* requestBetterRouteCheck;
      const roundTripMs = yield* measuredRoundTripMs(lease);
      const baseProbeTimeout = probeTimeoutFor(next, roundTripMs);
      if (baseProbeTimeout === undefined) {
        continue;
      }
      // A resume sized to a round trip measured on this socket stands on its
      // own. The shared estimate also averages whole HTTP requests and socket
      // handshakes, which would hold a dead socket for seconds longer.
      const sizedToSocket = isResume(next) && roundTripMs !== undefined;
      const probeTimeout =
        lease.session.responseTimeoutMs === undefined || sizedToSocket
          ? baseProbeTimeout
          : Duration.millis(
              yield* lease.session.responseTimeoutMs(
                Duration.toMillis(Duration.fromInputUnsafe(baseProbeTimeout)),
              ),
            );
      const probeEpoch = ++signalEpoch;
      lastVerifiedNotified = false;
      const markProbeVerified = Effect.sync(() => {
        lastVerifiedProbeEpoch = probeEpoch;
        if (signalEpoch <= probeEpoch) signalEpoch = probeEpoch + 1;
      });
      const probeOutcome = yield* Effect.gen(function* () {
        probing = true;
        yield* Ref.set(probeUnanswered, true);
        yield* Ref.set(longResumeProbeUnanswered, isLongResume(next));
        // When the network changes while on a direct route, authorize a relay fallback
        // ahead so leaving Wi-Fi does not pay relay discovery after the probe.
        if (
          driver.prepareAhead !== undefined &&
          next._tag === "Wakeup" &&
          next.reason === "network-changed" &&
          lease.prepared.target._tag !== "RelayConnectionTarget"
        ) {
          const relayFallback = (yield* currentRoutes).find(
            (candidate) => candidate.target._tag === "RelayConnectionTarget",
          );
          if (relayFallback !== undefined) {
            yield* driver.prepareAhead(yield* Ref.get(currentEntry), relayFallback);
          }
        }
        const probeRouteKind = yield* routeKindFor(lease.prepared.target);
        markLoad("connect.probe.started", {
          environment: target.environmentId.slice(0, 8),
          ...(probeRouteKind === undefined ? {} : { routeKind: probeRouteKind }),
          budgetMs: Duration.toMillis(Duration.fromInputUnsafe(probeTimeout)),
          reason: next._tag === "Wakeup" ? next.reason : next._tag,
        });
        let framesAtStart = yield* readInboundFrames;
        let probeStartedAt = yield* Clock.monotonicTimeNanos;
        let probe: Fiber.Fiber<void, ConnectionAttemptError> | undefined = yield* Effect.forkScoped(
          timedProbe(lease),
        );
        // A busy host can miss one foreground probe on a live socket. Ask once
        // more before replacing it; explicit retries and mobile resume probes
        // still need a definite answer within their original budget.
        let explicitRetry = next._tag === "RetryRequested";
        let probeBudget = probeTimeout;
        let toleratesMiss = isForegroundProbe(next);
        let notifyVerifiedOnProbeSuccess = shouldNotifyLeaseVerified(next);
        let longResume = isLongResume(next);
        let longResumeAtMs = longResume ? yield* Clock.currentTimeMillis : undefined;
        let shortProbe = isShortResumeProbe(next);
        let networkChangeProbe = isNetworkChangeProbe(next);
        // A slow link can fall silent and recover, so silence alone never gives up the socket: only
        // a spare that connects first takes over.
        let onlySilence = next._tag === "Silent";
        let checkingSilence = onlySilence;
        let frameSeenSinceWake = false;
        let keptByTransfer = false;
        let speculativeStarted = false;
        let speculativeGraceTimer:
          | { readonly fiber: Fiber.Fiber<void>; readonly allowOffline: boolean }
          | undefined;
        let frameWatcher: Fiber.Fiber<void> | undefined;
        let speculative:
          | {
              readonly scope: Scope.Closeable;
              readonly fiber: Fiber.Fiber<EstablishedLease, TracedAttemptFailure>;
              readonly progress: PendingDial["progress"];
              /** Wall clock: the monotonic one can stand still while the device sleeps. */
              readonly startedAtMs: number;
              allowOffline: boolean;
            }
          | undefined;
        let adopted = false;

        const cancelDial = (liveSocketAnswered: boolean) =>
          Effect.uninterruptible(
            Effect.suspend(() => {
              const current = speculative;
              speculative = undefined;
              const clearOpening = SubscriptionRef.set(openingSession, Option.none());
              if (current === undefined) return clearOpening;
              const close = clearOpening.pipe(
                Effect.andThen(Fiber.interrupt(current.fiber)),
                Effect.andThen(releaseLeaseScope(current.scope, Exit.void)),
              );
              // A losing socket can take a second to close mid-handshake. Let the
              // supervisor own cleanup while the healthy socket handles the next wake.
              return liveSocketAnswered
                ? clearOpening.pipe(
                    Effect.andThen(
                      Fiber.interrupt(current.fiber).pipe(
                        Effect.andThen(releaseLeaseScope(current.scope, Exit.void)),
                        Effect.forkIn(supervisorScope, {
                          startImmediately: true,
                          uninterruptible: true,
                        }),
                      ),
                    ),
                    Effect.asVoid,
                  )
                : close;
            }),
          );
        const cancelSpeculative = cancelDial(false);
        const discardSpare = cancelDial(true);

        const cancelSpeculativeGrace = Effect.suspend(() => {
          const timer = speculativeGraceTimer;
          speculativeGraceTimer = undefined;
          return timer === undefined ? Effect.void : Fiber.interrupt(timer.fiber);
        });

        const cancelGraceAndFrameWatcher = Effect.suspend(() =>
          Effect.all(
            [cancelSpeculativeGrace, frameWatcher ? Fiber.interrupt(frameWatcher) : Effect.void],
            { discard: true },
          ).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                frameWatcher = undefined;
              }),
            ),
          ),
        );

        const ensureFrameWatcher = Effect.gen(function* () {
          if (frameWatcher !== undefined || frameSeenSinceWake) return;
          frameWatcher = yield* Effect.forkChild(
            waitForInboundFrame(framesAtStart, probeStartedAt, checkingSilence),
          );
        });

        const hasInboundFrameSinceStart = Effect.gen(function* () {
          if (checkingSilence) {
            const progressAt = lease.session.silenceSince ?? lease.session.receivedAt;
            if (progressAt !== undefined) return (yield* progressAt) > probeStartedAt;
          }
          if (lease.session.receivedAt !== undefined) {
            return (yield* lease.session.receivedAt) > probeStartedAt + STALE_WAKE_FRAME_WINDOW_NS;
          }
          if (lease.session.inboundFrames !== undefined) {
            return (yield* lease.session.inboundFrames) !== framesAtStart;
          }
          return false;
        });

        const startSpeculativeDial = (allowOffline: boolean) =>
          Effect.uninterruptibleMask((restore) =>
            Effect.gen(function* () {
              if (speculativeStarted || frameSeenSinceWake) return;
              if (probe?.pollUnsafe() !== undefined) return;
              if (yield* hasInboundFrameSinceStart) {
                frameSeenSinceWake = true;
                return;
              }
              if (checkingSilence) {
                // This was not a wake. Even a frame in the stale-wake window
                // (for example, a heartbeat queued behind a busy renderer) counts.
                const progressAt = lease.session.silenceSince ?? lease.session.receivedAt;
                if (progressAt && (yield* progressAt) > silenceCheckedAt) {
                  frameSeenSinceWake = true;
                  return;
                }
                if (quickLookUntil === 0n) startQuickLooks();
              }
              const scope = yield* acquireLeaseScope;
              if (!allowOffline && targetNetwork(yield* connectivity.status) === "offline") {
                return yield* releaseLeaseScope(scope, Exit.void);
              }
              speculativeStarted = true;
              // When the network changes while on a LAN route, the live probe is already
              // testing LAN; deprioritize it in the speculative dial so Tailscale/Relay
              // can start immediately instead of waiting behind the dead LAN check.
              const deprioritizeRouteId =
                networkChangeProbe && (yield* routeKindFor(lease.prepared.target)) === "lan"
                  ? connectionRouteId(lease.prepared.target)
                  : undefined;
              // Restore interruptibility so the dial can stop when the live socket answers.
              // It belongs to its own scope: a monitor that ends would wait for a child.
              const progress = makeDialProgress();
              const startedAtMs = yield* Clock.currentTimeMillis;
              const fiber = yield* restore(
                establishSpeculativeConnection(leaseGeneration + 1, deprioritizeRouteId).pipe(
                  Scope.provide(scope),
                  Effect.provideService(RequestProgress, progress),
                ),
              ).pipe(Effect.forkIn(scope, { startImmediately: true }));
              speculative = { scope, fiber, allowOffline, progress, startedAtMs };
            }),
          );

        const armSpeculativeRace = Effect.fnUntraced(function* (allowOffline: boolean) {
          if (frameSeenSinceWake) return;
          if (probe?.pollUnsafe() !== undefined) return;
          yield* ensureFrameWatcher;
          if (speculativeStarted) return;
          if (allowOffline) yield* cancelSpeculativeGrace;
          if (speculativeGraceTimer === undefined) {
            // On a long resume, yield once so an already-ready probe can win before dialing.
            const fiber = yield* Effect.forkChild(
              allowOffline ? Effect.yieldNow : Effect.sleep(yield* spareGrace),
            );
            speculativeGraceTimer = { fiber, allowOffline };
          }
        });

        const armForSignal = Effect.fnUntraced(function* (sig: SupervisorSignal) {
          if (isLongResume(sig)) {
            yield* armSpeculativeRace(true);
          } else if (
            isShortResumeProbe(sig) ||
            ((isNetworkChangeProbe(sig) || sig._tag === "Silent") &&
              targetNetwork(yield* connectivity.status) !== "offline")
          ) {
            yield* armSpeculativeRace(false);
          }
        });

        const cleanupProbeCycle = Effect.suspend(() =>
          Effect.all(
            [
              cancelSpeculativeGrace,
              frameWatcher ? Fiber.interrupt(frameWatcher) : Effect.void,
              // When adopting a winning replacement, avoid waiting on a blackholed socket's
              // 1s RpcClient interrupt timeout; oldScope teardown completes probe cleanup.
              probe
                ? adopted || tunnelTakesOver()
                  ? Fiber.interrupt(probe).pipe(
                      Effect.forkIn(supervisorScope, { startImmediately: true }),
                      Effect.asVoid,
                    )
                  : Fiber.interrupt(probe)
                : Effect.void,
              adopted ? Effect.void : tunnelTakesOver() ? discardSpare : cancelSpeculative,
            ],
            { discard: true },
          ),
        );

        return yield* Effect.gen(function* () {
          yield* armForSignal(next);
          // Monotonic nanoseconds, so a wall-clock correction cannot move the deadline.
          let deadline = probeStartedAt + Duration.toNanosUnsafe(probeTimeout);
          for (;;) {
            const remaining = deadline - (yield* Clock.monotonicTimeNanos);
            const probeEvent = yield* Effect.raceAllFirst([
              Fiber.await(probe!).pipe(
                Effect.map((exit) => ({ _tag: "ProbeCompleted" as const, exit })),
              ),
              takeSignal.pipe(Effect.map((signal) => ({ _tag: "Signal" as const, signal }))),
              // A slow path can give the probe a minute. A spare sent into
              // the same outage gets another try if neither hears anything.
              !speculativeGraceTimer
                ? awaitSilence(speculative?.progress).pipe(
                    Effect.as({ _tag: "SilenceElapsed" as const }),
                  )
                : Effect.never,
              (frameWatcher ? Fiber.join(frameWatcher) : Effect.never).pipe(
                Effect.as({ _tag: "FrameArrived" as const }),
              ),
              (speculative ? Fiber.await(speculative.fiber) : Effect.never).pipe(
                Effect.map((exit) => ({ _tag: "SpeculativeCompleted" as const, exit })),
              ),
              speculativeGraceTimer
                ? Fiber.join(speculativeGraceTimer.fiber).pipe(
                    Effect.as({
                      _tag: "SpeculativeGraceElapsed" as const,
                      allowOffline: speculativeGraceTimer.allowOffline,
                    }),
                  )
                : Effect.never,
              // Silence alone never drops the live socket; after quickProbeTimeout,
              // keep an actively dialing spare running unless a returning direct
              // address proves a stranded spare should be replaced.
              onlySilence && speculative !== undefined
                ? Effect.sleep(Duration.nanos(remaining > 0n ? remaining : 0n)).pipe(
                    Effect.andThen(quickReturn),
                    Effect.as({ _tag: "SilenceElapsed" as const }),
                  )
                : Effect.sleep(Duration.nanos(remaining > 0n ? remaining : 0n)).pipe(
                    Effect.as({ _tag: "TimedOut" as const }),
                  ),
            ]);

            if (probeEvent._tag === "SilenceElapsed") {
              // A resume can dial once through an offline report. Keep that
              // attempt until the network returns or the resume times out.
              if (
                speculative?.allowOffline &&
                targetNetwork(yield* connectivity.status) === "offline"
              )
                continue;
              if (onlySilence) {
                nextQueued = { signal: { _tag: "Silent" }, epoch: signalEpoch };
                return undefined;
              }
              yield* discardSpare;
              yield* cancelGraceAndFrameWatcher;
              framesAtStart = yield* readInboundFrames;
              probeStartedAt = silenceCheckedAt;
              frameSeenSinceWake = false;
              speculativeStarted = false;
              checkingSilence = true;
              yield* armForSignal({ _tag: "Silent" });
              continue;
            }
            if (probeEvent._tag === "FrameArrived") {
              frameWatcher = undefined;
              if (!checkingSilence && lease.session.receivedAt !== undefined) {
                const lastReceived = yield* lease.session.receivedAt;
                const staleCutoff = probeStartedAt + STALE_WAKE_FRAME_WINDOW_NS;
                if (lastReceived <= staleCutoff) {
                  // An OS-buffered frame draining right after wake does not prove the socket
                  // is still live; keep watching for a frame past the stale window and leave
                  // any speculative replacement dial running.
                  framesAtStart = yield* readInboundFrames;
                  frameWatcher = yield* Effect.forkChild(
                    waitForInboundFrame(framesAtStart, staleCutoff),
                  );
                  continue;
                }
              }
              frameSeenSinceWake = true;
              yield* cancelGraceAndFrameWatcher;
              yield* discardSpare;
              continue;
            }
            if (probeEvent._tag === "SpeculativeGraceElapsed") {
              speculativeGraceTimer = undefined;
              yield* startSpeculativeDial(probeEvent.allowOffline);
              if (frameSeenSinceWake) {
                yield* cancelGraceAndFrameWatcher;
              }
              continue;
            }
            if (probeEvent._tag === "SpeculativeCompleted") {
              const completed = speculative!;
              if (Exit.isSuccess(probeEvent.exit)) {
                const candidate = probeEvent.exit.value;
                // Check candidate liveness first so any frame or probe answer arriving
                // during that async check still keeps the live socket right at handoff.
                const candidateClosed = yield* isSessionClosed(candidate.lease.session);
                const probeExit = probe?.pollUnsafe();
                const probeSucceeded = probeExit !== undefined && Exit.isSuccess(probeExit);
                const frameArrived =
                  !probeSucceeded && (frameSeenSinceWake || (yield* hasInboundFrameSinceStart));
                if (
                  probeSucceeded ||
                  frameArrived ||
                  candidateClosed ||
                  (!completed.allowOffline &&
                    targetNetwork(yield* connectivity.status) === "offline")
                ) {
                  yield* probeSucceeded || frameArrived ? discardSpare : cancelSpeculative;
                  if (probeSucceeded) {
                    probe = undefined;
                    yield* Ref.set(probeUnanswered, false);
                    yield* Ref.set(longResumeProbeUnanswered, false);
                    if (notifyVerifiedOnProbeSuccess) {
                      yield* PubSub.publish(leaseVerifiedPubSub, lease.session);
                      lastVerifiedNotified = true;
                    }
                    yield* markProbeVerified;
                    return undefined;
                  }
                  if (frameArrived) {
                    frameSeenSinceWake = true;
                    yield* cancelGraceAndFrameWatcher;
                  }
                  continue;
                }
                const replacement: SpeculativeReplacement = {
                  active: candidate,
                  scope: completed.scope,
                };
                const heardAt = yield* (
                  lease.session.silenceSince ??
                    lease.session.receivedAt ??
                    Effect.succeed(connectedAt)
                );
                yield* Effect.uninterruptible(
                  Effect.sync(() => {
                    adopted = onAdopt(replacement);
                    if (adopted) speculative = undefined;
                    if (adopted && checkingSilence && timings.silenceProbeAfterMs !== undefined)
                      silentTakeovers = takeoversInARow(heardAt) + 1;
                  }),
                );
                if (!adopted) return undefined;
                return {
                  _tag: "Adopted",
                  replacement,
                } as const satisfies MonitorLeaseResult;
              }
              yield* logUnexpectedFailure("attempt", probeEvent.exit.cause);
              yield* Effect.uninterruptible(
                SubscriptionRef.set(openingSession, Option.none()).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      speculative = undefined;
                    }),
                  ),
                  Effect.andThen(releaseLeaseScope(completed.scope, probeEvent.exit)),
                ),
              );
              continue;
            }
            if (probeEvent._tag === "TimedOut") {
              if (onlySilence) {
                yield* Ref.set(probeUnanswered, !(yield* hasInboundFrameSinceStart));
                return undefined;
              }
              if (toleratesMiss) {
                toleratesMiss = false;
                yield* Fiber.interrupt(probe!);
                probe = yield* Effect.forkScoped(timedProbe(lease));
                deadline = (yield* Clock.monotonicTimeNanos) + Duration.toNanosUnsafe(probeBudget);
                continue;
              }
              if (lease.session.receivedAt !== undefined) {
                const lastReceived = yield* lease.session.receivedAt;
                // Bytes since the wake: the answer may be waiting behind a transfer, so the
                // socket stays and subscriptions go on. The probe keeps running, because a
                // frame the system buffered during sleep can reach a busy app late, from a
                // socket that is dead: silence for a full budget still replaces it.
                const quietUntil =
                  lastReceived +
                  BigInt(
                    Math.max(
                      quickProbeMs,
                      Duration.toMillis(Duration.fromInputUnsafe(probeBudget)),
                    ),
                  ) *
                    1_000_000n;
                if (
                  lastReceived > probeStartedAt + STALE_WAKE_FRAME_WINDOW_NS &&
                  quietUntil > (yield* Clock.monotonicTimeNanos)
                ) {
                  if (notifyVerifiedOnProbeSuccess) {
                    notifyVerifiedOnProbeSuccess = false;
                    yield* PubSub.publish(leaseVerifiedPubSub, lease.session);
                    lastVerifiedNotified = true;
                  }
                  keptByTransfer = true;
                  deadline = quietUntil;
                  continue;
                }
              }
              if (longResume || shortProbe) {
                // A long resume already tried a fresh socket despite the offline
                // report. If neither answers, wait for a new path or an explicit retry.
                const triedOffline =
                  speculativeStarted && targetNetwork(yield* connectivity.status) === "offline";
                // It is the only try, so a probe sized to a fast link must not cut it short.
                if (triedOffline && speculative?.allowOffline) {
                  const dialUntil =
                    speculative.progress.lastReceived() + BigInt(quickProbeMs) * 1_000_000n;
                  if (dialUntil > (yield* Clock.monotonicTimeNanos)) {
                    deadline = dialUntil;
                    continue;
                  }
                }
                return {
                  _tag: "End",
                  resetRetry: !triedOffline,
                } as const satisfies MonitorLeaseResult;
              }
              return yield* new ConnectionTransientError({
                reason: "timeout",
                detail: `${target.label} did not respond to a connection health check.`,
              });
            }
            if (probeEvent._tag === "ProbeCompleted") {
              probe = undefined;
              if (Exit.isSuccess(probeEvent.exit)) {
                yield* discardSpare;
                yield* Ref.set(probeUnanswered, false);
                yield* Ref.set(longResumeProbeUnanswered, false);
                if (notifyVerifiedOnProbeSuccess) {
                  yield* PubSub.publish(leaseVerifiedPubSub, lease.session);
                  lastVerifiedNotified = true;
                }
                yield* markProbeVerified;
              }
              yield* probeEvent.exit;
              return undefined;
            }
            if (keptByTransfer) {
              nextQueued = { signal: probeEvent.signal, epoch: signalEpoch };
              return undefined;
            }
            if (isLongResume(probeEvent.signal)) yield* Ref.set(longResumeProbeUnanswered, true);
            const endDuringProbe = yield* connectedLeaseEnd(probeEvent.signal, lease);
            if (endDuringProbe !== undefined) {
              return {
                _tag: "End",
                resetRetry: endDuringProbe === "reset",
              } as const satisfies MonitorLeaseResult;
            }
            // A check asked for before the network changed says nothing about the new one.
            if (mayBringBetterRoute(probeEvent.signal)) yield* requestBetterRouteCheck;
            // A retry or an offline report during a desktop foreground probe wants
            // its quicker answer, so it shortens the running probe.
            const confirmedOffline =
              probeEvent.signal._tag === "NetworkChanged" &&
              targetNetwork(probeEvent.signal.network) === "offline";
            if (confirmedOffline) {
              if (!speculativeGraceTimer?.allowOffline) yield* cancelSpeculativeGrace;
              if (!speculative?.allowOffline) {
                yield* cancelSpeculative;
                speculativeStarted = false;
              }
            }
            const currentRoundTripMs = yield* measuredRoundTripMs(lease);
            const signalTimeout = probeTimeoutFor(probeEvent.signal, currentRoundTripMs);
            if (signalTimeout !== undefined) {
              onlySilence = false;
              const incomingRetry = probeEvent.signal._tag === "RetryRequested";
              const incomingNetwork =
                probeEvent.signal._tag === "NetworkChanged" ||
                isNetworkChangeProbe(probeEvent.signal);
              const incomingForeground = isForegroundProbe(probeEvent.signal);
              if (incomingRetry) explicitRetry = true;
              if (incomingRetry || incomingNetwork) {
                toleratesMiss = false;
              } else if (incomingForeground && !explicitRetry) {
                toleratesMiss = true;
              }
              if (shouldNotifyLeaseVerified(probeEvent.signal)) {
                notifyVerifiedOnProbeSuccess = true;
              }
              const freshLongResume = isLongResume(probeEvent.signal);
              const freshShortProbe = isShortResumeProbe(probeEvent.signal);
              const freshNetworkChange = isNetworkChangeProbe(probeEvent.signal);
              const nowMs = yield* Clock.currentTimeMillis;
              const inThisWake = (atMs: number | undefined) =>
                atMs !== undefined && nowMs >= atMs && nowMs - atMs < SAME_WAKE_MS;
              const newResumeWindow =
                freshNetworkChange ||
                (freshLongResume && !inThisWake(longResumeAtMs)) ||
                (freshShortProbe && !shortProbe && !longResume);
              if (newResumeWindow) {
                checkingSilence = false;
                framesAtStart = yield* readInboundFrames;
                probeStartedAt = yield* Clock.monotonicTimeNanos;
                frameSeenSinceWake = false;
                if (frameWatcher !== undefined) {
                  const watcher = frameWatcher;
                  frameWatcher = undefined;
                  yield* Fiber.interrupt(watcher);
                }
                if (freshNetworkChange) {
                  networkChangeProbe = true;
                  yield* cancelSpeculativeGrace;
                  yield* cancelSpeculative;
                  speculativeStarted = false;
                } else if (freshShortProbe && !freshLongResume && !longResume) {
                  shortProbe = true;
                  if (speculative === undefined) {
                    speculativeStarted = false;
                  }
                }
              }
              if (freshLongResume) {
                longResume = true;
                longResumeAtMs = nowMs;
                // Keep a spare that the same wake already started, and promote it so a wrong
                // offline report cannot cancel it. One dialed before the sleep is likely dead.
                if (speculative !== undefined && inThisWake(speculative.startedAtMs)) {
                  speculative.allowOffline = true;
                } else if (speculative !== undefined || newResumeWindow) {
                  yield* cancelSpeculative;
                  speculativeStarted = false;
                }
              } else if (freshShortProbe && !longResume && speculative === undefined) {
                speculativeStarted = false;
              }
              yield* armForSignal(probeEvent.signal);
              const now = yield* Clock.monotonicTimeNanos;
              const signalDeadline = now + Duration.toNanosUnsafe(signalTimeout);
              if (incomingForeground && !explicitRetry) {
                if (
                  Duration.toMillis(Duration.fromInputUnsafe(signalTimeout)) >
                  Duration.toMillis(Duration.fromInputUnsafe(probeBudget))
                ) {
                  probeBudget = signalTimeout;
                }
                const foregroundDeadline = now + Duration.toNanosUnsafe(signalTimeout);
                if (foregroundDeadline > deadline) deadline = foregroundDeadline;
              } else if (newResumeWindow || signalDeadline < deadline) {
                deadline = signalDeadline;
              }
            }
          }
        }).pipe(Effect.ensuring(cleanupProbeCycle));
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            probing = false;
          }),
        ),
      );
      if (probeOutcome !== undefined) {
        return probeOutcome;
      }
    }
  });

  // Whether the session that went live last runs over T3 Connect.
  let liveOverRelay = false;
  const runAttempt = Effect.fnUntraced(function* (
    attempt: number,
    nextGeneration: number,
    attemptEpoch: number,
    ignoreLongResumeSetup: boolean,
    lastFailure: ConnectionAttemptError | null,
    pendingRetry: Option.Option<PendingRetryTrace>,
    ignoreOffline: boolean,
    unreachableSince: number,
    adopted?: SpeculativeReplacement,
    releasePrevious?: Effect.Effect<void>,
  ) {
    let active: EstablishedLease;
    if (adopted !== undefined) {
      active = adopted.active;
    } else {
      const switchingTo = yield* Ref.get(preferredRouteId);
      yield* SubscriptionRef.set(prepared, Option.none());
      const synchronizedRoutes = yield* Ref.make(0);
      const progress = makeDialProgress();
      let redial: Deferred.Deferred<void> | undefined;
      const establishment = yield* Effect.raceAllFirst([
        waitForEstablishmentInterrupt(
          ignoreOffline,
          networkPathVersion,
          attemptEpoch,
          ignoreLongResumeSetup,
        ).pipe(
          Effect.map((interrupt): EstablishmentEvent => ({
            _tag: "Interrupted",
            resetRetry: interrupt !== "none",
            ...(interrupt === "long-resume" ? { longResume: true } : {}),
          })),
        ),
        Effect.exit(
          establishTracedConnection(
            attempt,
            nextGeneration,
            lastFailure,
            pendingRetry,
            synchronizedRoutes,
          ).pipe(Effect.provideService(RequestProgress, progress)),
        ).pipe(
          // A dial already under way may still get through.
          Effect.tap((exit) =>
            Exit.isFailure(exit) && redial !== undefined ? Deferred.await(redial) : Effect.void,
          ),
          Effect.map((exit): EstablishmentEvent => ({
            _tag: "Completed",
            exit,
          })),
        ),
        timings.redialAfterMs === undefined
          ? Effect.never
          : redialWhileSilent(
              { progress, sessions: synchronizingSessions },
              nextGeneration,
              timings.redialAfterMs,
              unreachableSince,
              (finished) => {
                redial = finished;
              },
            ).pipe(Effect.map((exit): EstablishmentEvent => ({ _tag: "Completed", exit }))),
        // Each route may use the full setup time before the next is tried, and
        // each route that reaches synchronizing adds its own snapshot budget, so
        // a route that fails late does not eat the next route's time.
        Effect.gen(function* () {
          const routes = connectionRoutes(yield* Ref.get(currentEntry));
          const startedAt = yield* Clock.monotonicTimeNanos;
          while (true) {
            const setupMs = Duration.toMillis(establishmentTimeout);
            const setup =
              BigInt(
                routes.reduce((sum, route) => {
                  const url = routeHttpBaseUrl(route);
                  return (
                    sum +
                    (url !== null && Option.isSome(networkTiming)
                      ? networkTiming.value.budget(url, setupMs)
                      : setupMs)
                  );
                }, 0),
              ) * 1_000_000n;
            const synchronized = BigInt(yield* Ref.get(synchronizedRoutes));
            let deadline =
              startedAt + setup + synchronized * Duration.toNanosUnsafe(synchronizationTimeout);
            const receivedAt = progress.lastReceived();
            if (receivedAt + setup > deadline) deadline = receivedAt + setup;
            for (const synchronizingSession of synchronizingSessions.values()) {
              if (synchronizingSession.rpcReceivedAt === undefined) continue;
              const progressDeadline =
                (yield* synchronizingSession.rpcReceivedAt) +
                Duration.toNanosUnsafe(synchronizationTimeout);
              if (progressDeadline > deadline) deadline = progressDeadline;
            }
            const totalDeadline = startedAt + BigInt(INITIAL_SYNCHRONIZATION_MAX_MS) * 1_000_000n;
            if (deadline > totalDeadline) deadline = totalDeadline;
            const remaining = deadline - (yield* Clock.monotonicTimeNanos);
            if (remaining <= 0n) {
              return { _tag: "TimedOut" } as const satisfies EstablishmentEvent;
            }
            yield* Effect.sleep(Duration.nanos(remaining));
          }
        }),
      ]);

      if (establishment._tag === "Interrupted") {
        return {
          _tag: "Interrupted",
          established: false,
          stable: false,
          resetRetry: establishment.resetRetry,
          ...(establishment.longResume ? { longResume: true } : {}),
        } satisfies AttemptOutcome;
      }
      const cooldownFailedPromotion = Effect.gen(function* () {
        // Only non-local promotions use this path. Tunnels are tried beside the live lease.
        if (Option.isSome(switchingTo)) yield* coolRoute(switchingTo.value);
      });
      if (establishment._tag === "TimedOut") {
        yield* cooldownFailedPromotion;
        const error = new ConnectionTransientError({
          reason: "timeout",
          detail: setupTimeoutDetail(),
        });
        if (activeRouteId !== null) yield* recordRouteFailure(activeRouteId, error);
        return {
          _tag: "Failure",
          established: false,
          stable: false,
          failure: {
            error,
            attemptSpan: Option.none(),
          },
        } satisfies AttemptOutcome;
      }
      if (Exit.isFailure(establishment.exit)) {
        yield* cooldownFailedPromotion;
        yield* logUnexpectedFailure("attempt", establishment.exit.cause);
        return failureFromCause(target, establishment.exit.cause, false, false);
      }

      active = establishment.exit.value;
      if (
        Option.isSome(switchingTo) &&
        connectionRouteId(active.lease.prepared.target) !== switchingTo.value
      ) {
        yield* cooldownFailedPromotion;
      }
    }
    const currentIntent = yield* Ref.get(intent);
    if (!currentIntent.desired || (currentIntent.network === "offline" && !ignoreOffline)) {
      return {
        _tag: "Interrupted",
        established: false,
        stable: false,
        resetRetry: false,
      } satisfies AttemptOutcome;
    }

    const connectedAt = yield* Clock.currentTimeMillis;
    // Each transport gets its own estimate. After a missed probe use the full
    // budget until a round trip is measured, since a fast handshake can hide a
    // slow link.
    probeRoundTripMs = undefined;
    handshakeRoundTripMs = undefined;
    if (!probeBudgetWidened) {
      if (active.lease.session.openDurationMs !== undefined) {
        handshakeRoundTripMs = yield* active.lease.session.openDurationMs;
      } else if (adopted === undefined && synchronizingSince !== undefined) {
        handshakeRoundTripMs =
          Number((yield* Clock.monotonicTimeNanos) - synchronizingSince) / 1_000_000;
      }
    }
    synchronizingSince = undefined;
    synchronizingSessions.clear();
    activeRouteId = connectionRouteId(active.lease.prepared.target);
    generation = nextGeneration;
    liveOverRelay = isRelayLease(active.lease);
    if (!liveOverRelay) {
      lastCooldownClearAtNanos = undefined;
    }
    yield* SubscriptionRef.set(prepared, Option.some(active.lease.prepared));
    yield* Ref.set(lastWakeAtNanos, undefined);
    answeredInVain.clear();
    quickLookUntil = 0n;
    const readyRouteKind = yield* routeKindFor(active.lease.prepared.target);
    markLoad("session.ready", {
      environment: target.environmentId.slice(0, 8),
      ...(active.lease.prepared.e2e === true ? { encrypted: true } : {}),
      ...(readyRouteKind === undefined ? {} : { routeKind: readyRouteKind }),
    });
    // Publish `session` BEFORE clearing `openingSession` so pipelined subscribers
    // merging both refs never observe a transient `None` and tear down/re-subscribe.
    yield* SubscriptionRef.set(session, Option.some(active.lease.session));
    yield* SubscriptionRef.set(openingSession, Option.none());
    // Whether this session's config is the server's own word (`sessionTrusted`). Only then may
    // it teach routes or introductions: an unencrypted T3 Connect session could otherwise plant
    // a "direct" address that later counts as trusted.
    const activeTargetId = connectionRouteId(active.lease.prepared.target);
    const activeRoute = (yield* currentRoutes).find(
      (route) => connectionRouteId(route.target) === activeTargetId,
    );
    const trusted = sessionTrusted(active.lease.prepared, activeRoute);
    // A promoted tunnel that keeps closing just after the switch is still
    // failing. Keep its expired deadline's miss count until it proves stable.
    const promotedTunnel =
      adopted !== undefined && activeRoute !== undefined && routeIsOnThisComputer(activeRoute);
    if (!promotedTunnel && routeCooldowns.get(activeTargetId)?.missesHere) {
      routeCooldowns.delete(activeTargetId);
    }
    // A returning tunnel and a wake-up spare can finish together. At most
    // one scope can pass to the next attempt; each loser closes its own.
    let pendingAdoption: SpeculativeReplacement | undefined;
    const onAdopt = (replacement: SpeculativeReplacement) => {
      if (pendingAdoption !== undefined) return false;
      pendingAdoption = replacement;
      return true;
    };
    const { request: requestBetterRouteCheck, watch } = yield* startBetterRouteChecks(
      active.lease,
      onAdopt,
    );
    if (options?.learnRoutes !== undefined && trusted) {
      const learn = options.learnRoutes;
      const snapshots =
        active.lease.session.configSnapshots ??
        Stream.fromEffect(
          active.lease.session.initialConfig.pipe(Effect.orElseSucceed(() => undefined)),
        );
      yield* snapshots.pipe(
        Stream.map((config) => config?.directEndpoints),
        Stream.changesWith((previous, next) => JSON.stringify(previous) === JSON.stringify(next)),
        Stream.runForEach((reported) =>
          learnRoutesFrom(learn, active.lease, reported, requestBetterRouteCheck),
        ),
        Effect.forkScoped,
      );
    }
    if (options?.learnIntroductions !== undefined) {
      const learn = options.learnIntroductions;
      const snapshots =
        active.lease.session.configSnapshots ??
        Stream.fromEffect(
          active.lease.session.initialConfig.pipe(Effect.orElseSucceed(() => undefined)),
        );
      yield* snapshots.pipe(
        Stream.filter((config) => config !== undefined),
        Stream.map((config) => config.introductions ?? []),
        Stream.changesWith(
          (previous, next) =>
            previous.length === next.length &&
            previous.every(
              (entry, index) =>
                entry.environmentId === next[index]?.environmentId &&
                entry.serverKey === next[index]?.serverKey &&
                entry.label === next[index]?.label,
            ),
        ),
        Stream.runForEach((introductions) => learn({ trusted, introductions })),
        Effect.forkScoped,
      );
    }
    if (releasePrevious !== undefined) {
      // It never outlives this lease, however that ends.
      yield* adopted?.previousMayAnswer
        ? Effect.sleep(LAST_ANSWERS_AFTER_SWITCH).pipe(
            Effect.ensuring(releasePrevious),
            Effect.forkScoped,
          )
        : releasePrevious;
    }
    yield* Effect.sync(() => {
      notifyEnvironmentConnected(target.environmentId, nextGeneration);
    });
    const encryption = connectionEncryption(active.lease.prepared);
    const leaseEpoch = ++signalEpoch;
    yield* setState({
      desired: true,
      network: currentIntent.network,
      phase: "connected",
      stage: null,
      attempt,
      generation: nextGeneration,
      lastFailure: null,
      retryAt: null,
      ...(encryption === undefined ? {} : { encryption }),
    });

    return yield* Effect.gen(function* () {
      const connectedExit = yield* Effect.raceFirst(
        active.lease.session.closed.pipe(
          Effect.mapError((error): TracedAttemptFailure => ({
            error,
            attemptSpan: active.attemptSpan,
          })),
        ),
        Effect.raceAllFirst([
          monitorConnectedLease(
            active.lease,
            nextGeneration,
            leaseEpoch,
            requestBetterRouteCheck,
            onAdopt,
            () => pendingAdoption !== undefined,
          ),
          showSilence(active.lease),
          watch,
        ]).pipe(
          Effect.mapError((error): TracedAttemptFailure => ({
            error,
            attemptSpan: active.attemptSpan,
          })),
        ),
      ).pipe(Effect.exit);
      const connectedForMs = (yield* Clock.currentTimeMillis) - connectedAt;
      // Not for a line that closes just after it opens: its address always answers, so looking
      // would skip the waits between tries.
      if (connectedForMs >= 2 * HEARTBEAT_GAP_MS) startQuickLooks();
      if (promotedTunnel && (pendingAdoption !== undefined || Exit.isSuccess(connectedExit))) {
        routeCooldowns.delete(activeTargetId);
      }
      if (pendingAdoption !== undefined) {
        const replacement = pendingAdoption;
        pendingAdoption = undefined;
        return {
          _tag: "Replaced",
          stable: connectedForMs >= BACKOFF_RESET_AFTER_MS,
          replacement,
        } satisfies AttemptOutcome;
      }
      if (Exit.isSuccess(connectedExit)) {
        if (connectedExit.value._tag === "Adopted") {
          return {
            _tag: "Replaced",
            stable: connectedForMs >= BACKOFF_RESET_AFTER_MS,
            replacement: connectedExit.value.replacement,
          } satisfies AttemptOutcome;
        }
        return {
          _tag: "Interrupted",
          established: true,
          stable: connectedForMs >= BACKOFF_RESET_AFTER_MS,
          resetRetry: connectedExit.value.resetRetry,
        } satisfies AttemptOutcome;
      }
      yield* logUnexpectedFailure("attempt", connectedExit.cause);
      // A computer can restart several times in a minute. Two heartbeat
      // intervals and an answered round trip distinguish a working direct
      // link from a socket that keeps closing just after it opens.
      const stable =
        connectedForMs >= BACKOFF_RESET_AFTER_MS ||
        (!liveOverRelay &&
          connectedForMs >= 2 * HEARTBEAT_GAP_MS &&
          (yield* measuredRoundTripMs(active.lease)) !== undefined);
      if (promotedTunnel) {
        if (stable) routeCooldowns.delete(activeTargetId);
        else yield* coolRoute(activeTargetId);
      }
      const outcome = failureFromCause(target, connectedExit.cause, true, stable);
      yield* recordRouteFailure(
        connectionRouteId(active.lease.prepared.target),
        outcome.failure.error,
      );
      // A live session ending is otherwise invisible in the client trace, so
      // record why, and how long it lasted, as its own root span.
      yield* Effect.void.pipe(
        Effect.withSpan("EnvironmentSupervisor.connectionLost", {
          root: true,
          attributes: {
            "environment.id": target.environmentId,
            "environment.label": target.label,
            "environment.target.kind": target._tag,
            "connection.connected_ms": connectedForMs,
            "connection.failure.reason": outcome.failure.error.reason,
            "connection.failure.detail": outcome.failure.error.detail,
          },
        }),
      );
      return outcome;
    }).pipe(
      Effect.ensuring(
        Effect.suspend(() => {
          const orphaned = pendingAdoption;
          pendingAdoption = undefined;
          return orphaned === undefined
            ? Effect.void
            : releaseLeaseScope(orphaned.scope, Exit.void);
        }),
      ),
    );
  });

  const waitForRetrySignal = Effect.fnUntraced(function* (delayMs: number) {
    const lookEvery = (everyMs: number, asks: (route: ConnectionRoute) => boolean) =>
      Effect.sleep(everyMs).pipe(
        Effect.andThen(isBackAtDirectAddress(asks)),
        Effect.repeat({ until: (back) => back }),
        Effect.as(false),
      );
    const hasRouteHere = connectionRoutes(yield* Ref.get(currentEntry)).some(routeIsOnThisComputer);
    return yield* Effect.raceAllFirst([
      Effect.sleep(delayMs).pipe(Effect.as(false)),
      ...(lookingQuickly() ? [quickReturn.pipe(Effect.as(false))] : []),
      timings.lookAgainAfterMs === undefined
        ? Effect.never
        : lookEvery(timings.lookAgainAfterMs, (route) => !routeIsOnThisComputer(route)),
      timings.lookAgainAfterMs === undefined || !hasRouteHere
        ? Effect.never
        : lookEvery(
            Math.min(Math.max(LOOK_HERE_MS, delayMs / 20), timings.lookAgainAfterMs),
            routeIsOnThisComputer,
          ),
      Effect.gen(function* () {
        for (;;) {
          const { signal: next } = yield* Queue.take(signals);
          switch (next._tag) {
            case "Wakeup":
              return ConnectionWakeups.resetsRetryBackoff(next.reason);
            case "ConnectRequested":
            case "DisconnectRequested":
            case "RetryRequested":
            case "NetworkChanged":
              return false;
            case "BetterRouteAvailable":
            case "Silent":
              break;
          }
        }
      }),
    ]);
  });

  // A better route only matters to a live session, so idle states ignore it.
  const waitForSignal = Queue.take(signals).pipe(
    Effect.repeat({ while: ({ signal }) => signal._tag === "BetterRouteAvailable" }),
    Effect.map(
      ({ signal }) =>
        signal._tag === "Wakeup" && ConnectionWakeups.resetsRetryBackoff(signal.reason),
    ),
  );

  const run = Effect.fnUntraced(
    function* () {
      let failureCount = 0;
      let latestFailure: ConnectionAttemptError | null = null;
      let pendingRetry = Option.none<PendingRetryTrace>();
      // When a stable direct session was last lost, while retries follow the outage.
      let outageStartedAt: number | undefined;
      // When T3 Connect first answered that the computer is away, while it keeps saying so.
      let awayBehindRelaySince: number | undefined;
      // With `redialAfterMs` they also follow one that began before the app connected.
      const followsFailedTries =
        timings.redialAfterMs !== undefined &&
        connectionRoutes(entry).some((route) => !routeUsesT3Connect(route));
      const resetRetryLadder = () => {
        failureCount = 0;
        pendingRetry = Option.none();
        if (followsFailedTries) outageStartedAt = undefined;
      };
      // Set after a long resume ends an attempt, or a session that missed its
      // probe. The fresh attempt
      // runs even while the network reports offline: the report is often wrong,
      // and the replaced session must not leave the client offline.
      let replacing = false;
      // A setup restarted by a long resume already runs on the resumed app path;
      // another resume from the same burst must not cancel it again.
      let ignoreLongResumeSetup = false;
      let handedOff:
        | { readonly replacement: SpeculativeReplacement; readonly previousScope: Scope.Closeable }
        | undefined;

      for (;;) {
        const adoption = handedOff;
        handedOff = undefined;
        const retryRequested = yield* Ref.getAndSet(resetRetryState, false);
        if (retryRequested) {
          resetRetryLadder();
          latestFailure = null;
        }
        const currentIntent = yield* Ref.get(intent);
        if (!currentIntent.desired) {
          if (adoption !== undefined) {
            yield* releaseLeaseScope(adoption.replacement.scope, Exit.void);
            yield* releaseLeaseScope(adoption.previousScope, Exit.void);
          }
          resetRetryLadder();
          latestFailure = null;
          yield* clearLease;
          yield* setState(availableState(currentIntent, generation));
          yield* waitForSignal;
          continue;
        }
        // The platform's offline report can stay wrong after the network is back,
        // so an explicit retry or a winning speculative replacement still proceeds.
        const ignoreOffline = replacing || retryRequested || adoption !== undefined;
        if (currentIntent.network === "offline" && !ignoreOffline) {
          yield* clearLease;
          yield* setState(offlineState(currentIntent, generation, failureCount + 1, latestFailure));
          const applicationActivated = yield* waitForSignal;
          if (applicationActivated) {
            resetRetryLadder();
          }
          continue;
        }

        const attempt = adoption !== undefined ? 1 : failureCount + 1;
        const nextGeneration = generation + 1;
        const attemptEpoch = ++signalEpoch;
        const scope =
          adoption !== undefined ? adoption.replacement.scope : yield* acquireLeaseScope;
        let previousReleased = false;
        const releasePrevious =
          adoption === undefined
            ? undefined
            : Effect.suspend(() => {
                if (previousReleased) return Effect.void;
                previousReleased = true;
                return forkReleaseLeaseScope(adoption.previousScope, Exit.void);
              });
        const attemptStartedAt = yield* Clock.currentTimeMillis;
        wokeDuringAttempt = false;
        const outcome: AttemptOutcome = yield* runAttempt(
          attempt,
          nextGeneration,
          attemptEpoch,
          ignoreLongResumeSetup,
          latestFailure,
          pendingRetry,
          ignoreOffline,
          outageStartedAt ?? attemptStartedAt,
          adoption?.replacement,
          releasePrevious,
        ).pipe(
          Scope.provide(scope),
          Effect.catchCause((cause) =>
            logUnexpectedFailure("attempt", cause).pipe(
              Effect.as(failureFromCause(target, cause, generation === nextGeneration, false)),
            ),
          ),
        );
        if (releasePrevious !== undefined) {
          yield* releasePrevious;
        }
        if (outcome._tag !== "Interrupted") ignoreLongResumeSetup = false;
        if (outcome._tag === "Replaced") {
          resetRetryLadder();
          latestFailure = null;
          yield* Ref.set(probeUnanswered, false);
          yield* Ref.set(longResumeProbeUnanswered, false);
          yield* Ref.set(lastWakeAtNanos, undefined);
          handedOff = { replacement: outcome.replacement, previousScope: scope };
          replacing = false;
          continue;
        }
        yield* clearLease;
        yield* releaseLeaseScope(scope, Exit.void);
        replacing = false;
        const wokeAt = yield* Ref.get(lastWakeAtNanos);
        const closedNearWake =
          outcome._tag === "Failure" &&
          outcome.established &&
          wokeAt !== undefined &&
          (yield* Clock.monotonicTimeNanos) - wokeAt <= POST_WAKE_FAST_RECONNECT_WINDOW_NS;
        if (closedNearWake) {
          yield* Ref.set(lastWakeAtNanos, undefined);
        }
        // Consumed on every iteration so a stale marker can never leak into a
        // later, unrelated failure.
        const failedProbe = (yield* Ref.getAndSet(probeUnanswered, false)) || closedNearWake;
        const failedLongResumeProbe = yield* Ref.getAndSet(longResumeProbeUnanswered, false);
        if (failedProbe) {
          // A socket idle in the background is usually killed by the OS rather
          // than running on a slow link; widening after a long resume or wake close
          // would pin every subsequent reopen to the full quick-probe ceiling (8 s on mobile).
          if (!failedLongResumeProbe && !closedNearWake) probeBudgetWidened = true;
          probeRoundTripMs = undefined;
          handshakeRoundTripMs = undefined;
        }
        if (outcome.established) {
          // A session came up, so earlier setup failures no longer describe it.
          // Losing this live socket is not a failed attempt at its replacement.
          latestFailure = null;
          if (outcome.stable) {
            resetRetryLadder();
          }
          awayBehindRelaySince = undefined;
          // A session that keeps dropping right after connecting climbs the ladder.
          outageStartedAt =
            outcome.stable && !liveOverRelay ? yield* Clock.currentTimeMillis : undefined;
        }
        if (outcome._tag === "Interrupted") {
          ignoreLongResumeSetup = outcome.longResume === true;
          if (outcome.resetRetry) {
            resetRetryLadder();
            replacing = true;
          }
          continue;
        }

        const attemptSpan: Option.Option<Tracer.Span> = outcome.failure.attemptSpan;
        const error: ConnectionAttemptError = outcome.failure.error;
        if (!outcome.established) {
          latestFailure = shownIdentityRefusal() ?? error;
        }
        // A refused identity stops only its own route; the others keep being retried.
        const otherRoutesRemain = (yield* currentRoutes).some(
          (route) => !heldRoutes.has(connectionRouteId(route.target)),
        );
        if (
          error._tag === "ConnectionBlockedError" &&
          !(isIdentityRefusal(error) && otherRoutesRemain)
        ) {
          const blockedIntent = yield* Ref.get(intent);
          yield* setState({
            desired: blockedIntent.desired,
            network: blockedIntent.network,
            phase: "blocked",
            stage: null,
            attempt,
            generation,
            lastFailure: outcome.established ? error : latestFailure,
            retryAt: null,
          });
          const applicationActivated = yield* waitForSignal;
          if (applicationActivated) {
            resetRetryLadder();
          }
          continue;
        }

        const lostStableDirectTransport =
          outcome.established && outcome.stable && !liveOverRelay && error.reason === "transport";
        if (failedProbe || lostStableDirectTransport) {
          // A failed probe or a dropped, previously stable direct socket gets one
          // prompt redial. A flapping connection then backs off, and ordinary
          // relay closes keep their jitter so clients do not all redial together.
          resetRetryLadder();
          replacing = failedLongResumeProbe;
          const nextIntent = yield* Ref.get(intent);
          if (nextIntent.desired && (nextIntent.network !== "offline" || replacing)) {
            yield* setState(connectingState(nextIntent, generation, 1, latestFailure));
          }
          continue;
        }

        if (wokeDuringAttempt && !outcome.established) resetRetryLadder();
        failureCount += 1;
        const failedAt = yield* Clock.currentTimeMillis;
        if (followsFailedTries && !outcome.established && !liveOverRelay) {
          outageStartedAt ??= attemptStartedAt;
        }
        awayBehindRelaySince = isComputerAwayBehindRelay(error)
          ? (awayBehindRelaySince ?? attemptStartedAt)
          : undefined;
        const awaySince = outageStartedAt ?? awayBehindRelaySince;
        const delayMs = retryDelayMs(
          failureCount - 1,
          yield* Random.next,
          awaySince === undefined
            ? timings.retryMaxDelayMs
            : outageRetryMaxDelayMs(failedAt - awaySince, timings.retryMaxDelayMs),
        );
        pendingRetry = Option.map(attemptSpan, (previousAttempt) => ({
          previousAttempt,
          failureCount,
          delayMs,
          reason: error.reason,
        }));
        const failedIntent = yield* Ref.get(intent);
        if (!failedIntent.desired || failedIntent.network === "offline") {
          continue;
        }
        yield* setState({
          desired: failedIntent.desired,
          network: failedIntent.network,
          phase: "backoff",
          stage: null,
          attempt,
          generation,
          lastFailure: latestFailure,
          retryAt: failedAt + delayMs,
        });
        const applicationActivated = yield* waitForRetrySignal(delayMs);
        if (applicationActivated) {
          resetRetryLadder();
        }
      }
    },
    Effect.ensuring(closeOwnedScopes.pipe(Effect.andThen(clearLease))),
  );

  // Registered before the fibers below so closing the scope interrupts them first.
  // A loop still running when the queue shuts down would report that as a failure.
  yield* Effect.addFinalizer(() =>
    Queue.shutdown(signals).pipe(
      Effect.andThen(PubSub.shutdown(leaseVerifiedPubSub)),
      Effect.andThen(driver.invalidatePrepared?.(target.environmentId) ?? Effect.void),
      Effect.andThen(clearLease),
      // A send can still wait here when re-pairing or a new route replaces this supervisor. No
      // session comes any more, so tell it to stop.
      Effect.andThen(Ref.get(intent)),
      Effect.flatMap((current) => setState(availableState(current, generation))),
    ),
  );
  // A defect in a background listener would otherwise end it for good, silently.
  // Untraced: a span here would stay open for the supervisor's whole lifetime.
  const keepRunning = Effect.fnUntraced(function* <A>(
    task: string,
    effect: Effect.Effect<A>,
    onRestart?: Effect.Effect<void>,
  ) {
    let current = effect;
    while (true) {
      const exit = yield* Effect.exit(current);
      if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return yield* exit;
      yield* Effect.logError("Connection supervisor task failed; restarting it.").pipe(
        Effect.annotateLogs({
          "environment.id": target.environmentId,
          "environment.label": target.label,
          task,
          ...safeErrorLogAttributes(exit.cause.reasons.find(Cause.isDieReason)?.defect),
        }),
      );
      yield* Effect.sleep(RETRY_BASE_DELAY_MS);
      current = onRestart ? onRestart.pipe(Effect.andThen(effect)) : effect;
    }
  });

  const applyNetwork = (network: NetworkStatus) =>
    Ref.modify(
      intent,
      (current): readonly ["unchanged" | "initial-discovery" | "changed", SupervisorIntent] => {
        const next = targetNetwork(network);
        if (current.network === next) {
          return ["unchanged", current];
        }
        const initialDiscovery =
          !hasKnownNetwork && current.network === "unknown" && next === "online";
        if (next !== "unknown") hasKnownNetwork = true;
        return [initialDiscovery ? "initial-discovery" : "changed", { ...current, network: next }];
      },
    ).pipe(
      Effect.flatMap((change) =>
        change === "unchanged"
          ? Effect.void
          : signal({
              _tag: "NetworkChanged",
              network,
              ...(change === "initial-discovery" ? { initialDiscovery: true } : {}),
            }),
      ),
    );
  // A restarted listener may have missed changes while it was down.
  yield* keepRunning(
    "network-listener",
    connectivity.changes.pipe(Stream.runForEach(applyNetwork)),
    connectivity.status.pipe(Effect.flatMap(applyNetwork)),
  ).pipe(Effect.forkScoped({ startImmediately: true }));
  yield* keepRunning(
    "wakeup-listener",
    wakeups.changes.pipe(
      Stream.runForEach((reason) =>
        Effect.gen(function* () {
          if (ConnectionWakeups.isApplicationActiveWakeup(reason)) {
            yield* Ref.set(lastWakeAtNanos, yield* Clock.monotonicTimeNanos);
          }
          yield* signal({ _tag: "Wakeup", reason });
        }),
      ),
    ),
  ).pipe(Effect.forkScoped({ startImmediately: true }));
  // A restarted loop has forgotten its retry ladder, so it waits out the
  // ladder's ceiling unless a signal cuts the wait short.
  yield* run().pipe(
    Effect.catchCause((cause) =>
      Effect.gen(function* () {
        yield* logUnexpectedFailure("loop", cause);
        const currentIntent = yield* Ref.get(intent);
        const lastFailure = unexpectedFailure(target).error;
        yield* setState(
          !currentIntent.desired
            ? availableState(currentIntent, generation)
            : currentIntent.network === "offline"
              ? offlineState(currentIntent, generation, 1, lastFailure)
              : {
                  desired: true,
                  network: currentIntent.network,
                  phase: "backoff",
                  stage: null,
                  attempt: 1,
                  generation,
                  lastFailure,
                  retryAt: (yield* Clock.currentTimeMillis) + timings.retryMaxDelayMs,
                },
        );
        yield* waitForRetrySignal(timings.retryMaxDelayMs);
      }),
    ),
    Effect.forever,
    Effect.forkScoped,
  );

  const connect = Ref.update(intent, (current) => ({
    ...current,
    desired: true,
  })).pipe(
    Effect.andThen(signal({ _tag: "ConnectRequested" })),
    Effect.withSpan("EnvironmentSupervisor.connect"),
  );

  const disconnect = Ref.update(intent, (current) => ({
    ...current,
    desired: false,
  })).pipe(
    Effect.andThen(signal({ _tag: "DisconnectRequested" })),
    Effect.withSpan("EnvironmentSupervisor.disconnect"),
  );

  const retryNow = Ref.set(resetRetryState, true).pipe(
    Effect.andThen(signal({ _tag: "RetryRequested" })),
    Effect.withSpan("EnvironmentSupervisor.retryNow"),
  );

  const updateEntry = (next: ConnectionCatalogEntry) =>
    Ref.getAndSet(currentEntry, next).pipe(
      Effect.map((previous) => {
        target = next.target;
        usesRelay = hasRelay(next);
        const routes = connectionRoutes(next);
        for (const route of connectionRoutes(previous)) {
          const id = connectionRouteId(route.target);
          const address = routeHttpBaseUrl(route);
          const stays = routes.some(
            (kept) => connectionRouteId(kept.target) === id && routeHttpBaseUrl(kept) === address,
          );
          if (stays) continue;
          // What was learned about an address says nothing about the one that replaced it.
          routeCooldowns.delete(id);
          identityRefusals.delete(id);
          heldRoutes.delete(id);
        }
      }),
    );

  return EnvironmentSupervisor.of({
    target,
    state,
    session,
    openingSession,
    leaseVerified: Stream.fromPubSub(leaseVerifiedPubSub),
    prepared,
    connect,
    disconnect,
    retryNow,
    updateEntry,
    ...(options?.isRemoved === undefined ? {} : { isRemoved: options.isRemoved }),
  });
});
