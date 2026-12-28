import {
  ConnectionTimings,
  INITIAL_SYNCHRONIZATION_MAX_MS,
  ROUTE_PREFERENCE_GRACE_MS,
  ROUTE_SYNCHRONIZATION_TIMEOUT,
} from "./timings.ts";
import * as Context from "effect/Context";
import * as Clock from "effect/Clock";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as HttpClient from "effect/http/HttpClient";

import type { ConnectionCatalogEntry, ConnectionRoute } from "./catalog.ts";
import type {
  ConnectionAttemptError,
  ConnectionAttemptStage,
  ConnectionTarget,
  PreparedConnection,
} from "./model.ts";
import {
  ConnectionTransientError,
  displayBaseUrl,
  isIdentityRefusal,
  plainConnection,
  withPlaintextOffer,
} from "./model.ts";
import { orchestrationProtocolCompatibilityError } from "./compatibility.ts";
import { environmentMismatchError, mapRemoteEnvironmentError } from "./errors.ts";
import * as ConnectionResolver from "./resolver.ts";
import {
  connectionRouteId,
  connectionRoutes,
  routeAuthenticatesByTlsDnsName,
  routeEntry,
  routeHttpBaseUrl,
} from "./routes.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as Persistence from "../platform/persistence.ts";
import * as RpcSession from "../rpc/session.ts";
import { RemoteEnvironmentAuthTimeoutError } from "../rpc/http.ts";
import {
  fetchRemoteEnvironmentDescriptor,
  RECENT_DESCRIPTOR_TTL_MS,
  RecentEnvironmentDescriptors,
} from "../environment/descriptor.ts";
import { NetworkTiming, RequestProgress, withReceiveIdleTimeout } from "./networkTiming.ts";
import { clearPlaintextChoice, E2eClient, e2eRoute, sessionModeRoute } from "../e2e/client.ts";

export type ConnectionDriverProgress =
  | {
      readonly stage: "preparing";
      readonly target?: ConnectionTarget;
    }
  | {
      readonly stage: "route-failed";
      readonly target: ConnectionTarget;
      readonly error: ConnectionAttemptError;
    }
  | {
      readonly stage: Exclude<ConnectionAttemptStage, "preparing">;
      readonly prepared: PreparedConnection;
      readonly session?: RpcSession.RpcSession;
    };

export interface EnvironmentConnectionLease {
  readonly prepared: PreparedConnection;
  readonly session: RpcSession.RpcSession;
}

/**
 * The result of an unauthenticated reachability check. T3 Connect and SSH
 * routes have no cheap check, so they are "unchecked".
 */
export type RouteCheck = "answered" | "silent" | "unchecked" | "mismatch";

/** How long a direct route has to answer before it is deprioritized, not discarded. */
const ROUTE_CHECK_TIMEOUT_MS = 2_500;

/** The host answered a header-authorized upgrade with a refusal, not a network failure. */
const isUpgradeRefusal = (prepared: PreparedConnection, error: ConnectionAttemptError) =>
  prepared.socketHeaders !== undefined &&
  error._tag === "ConnectionTransientError" &&
  (error.httpStatus === 401 || error.httpStatus === 403);

const socketCredential = (prepared: PreparedConnection) => {
  const authorization = prepared.httpAuthorization;
  if (authorization === null) return null;
  return authorization._tag === "Bearer" ? authorization.token : authorization.accessToken;
};

/**
 * How long a route authorized ahead stands in for authorizing it again: the
 * address was checked when it started, the same freshness the recent
 * descriptor cache allows before a credential goes there.
 */
export const PREPARED_AHEAD_TTL_MS = RECENT_DESCRIPTOR_TTL_MS;

export class ConnectionDriver extends Context.Service<
  ConnectionDriver,
  {
    readonly connect: (
      entry: ConnectionCatalogEntry,
      reportProgress: (progress: ConnectionDriverProgress) => Effect.Effect<void>,
    ) => Effect.Effect<EnvironmentConnectionLease, ConnectionAttemptError, Scope.Scope>;
    /** Whether a direct route answers as the entry's environment, without credentials. */
    readonly checkRoute: (
      entry: ConnectionCatalogEntry,
      route: ConnectionRoute,
    ) => Effect.Effect<RouteCheck>;
    /** Asks the host behind a live session to answer a fresh request on the session's own origin. */
    readonly checkHost?: (
      prepared: PreparedConnection,
      options?: { readonly timeoutMs?: number },
    ) => Effect.Effect<RouteCheck>;
    /**
     * Whether a direct route answers and accepts this client's credential,
     * without opening a socket. Switching to a route that fails this would
     * drop a working connection for nothing.
     */
    readonly preflight: (
      entry: ConnectionCatalogEntry,
      route: ConnectionRoute,
      reportFailure?: (error: ConnectionAttemptError) => Effect.Effect<void>,
    ) => Effect.Effect<boolean>;
    /**
     * Starts authorizing a route in the background, for a reconnect that may
     * follow shortly. A connect over that route within
     * {@link PREPARED_AHEAD_TTL_MS} uses it instead of authorizing again.
     */
    readonly prepareAhead?: (
      entry: ConnectionCatalogEntry,
      route: ConnectionRoute,
    ) => Effect.Effect<void>;
    /**
     * Discards cached preflight and prepare-ahead entries for an environment
     * after a network path change so a stale authorization is never dialed on
     * a different network.
     */
    readonly invalidatePrepared?: (
      environmentId: ConnectionCatalogEntry["target"]["environmentId"],
    ) => Effect.Effect<void>;
  }
>()("@t3tools/client-runtime/connection/driver/ConnectionDriver") {}

/**
 * Connects over an answering route without waiting for an unreachable preferred
 * address. Checks run together; a lower-priority answer gives earlier routes
 * 200 ms to answer too, then proceeds. Already answered routes retain their
 * preference order. A silent route is skipped on the first pass. A route
 * that fails to connect moves on to the next: a signed-out T3 Connect must
 * not hide a working LAN. Silent routes are tried last, since a check is not
 * proof.
 *
 * The reported error is an identity refusal when any route answered with a
 * different identity, so the person is told even while another route is
 * merely unreachable; the supervisor keeps retrying the other routes.
 * Otherwise it is a transient one when any route failed transiently, so the
 * supervisor keeps retrying a route that may come back; a blocked error is
 * reported only when every attempted route was blocked.
 */
export const connectOverRoutes = Effect.fn("ConnectionDriver.connectOverRoutes")(function* <R>(
  entry: ConnectionCatalogEntry,
  checkRoute: (route: ConnectionRoute) => Effect.Effect<RouteCheck>,
  connectRoute: (
    route: ConnectionRoute,
  ) => Effect.Effect<EnvironmentConnectionLease, ConnectionAttemptError, R | Scope.Scope>,
  reportFailure: (
    route: ConnectionRoute,
    error: ConnectionAttemptError,
  ) => Effect.Effect<void> = () => Effect.void,
  hedgeAfterMs?: number,
  lastGoodRouteId?: string,
) {
  const routes = connectionRoutes(entry);
  const lastGoodIndex =
    lastGoodRouteId === undefined
      ? -1
      : routes.findIndex((route) => connectionRouteId(route.target) === lastGoodRouteId);
  type RouteEvent =
    | { readonly stage: "checked"; readonly index: number; readonly check: RouteCheck }
    | {
        readonly stage: "completed";
        readonly index: number;
        readonly result: Exit.Exit<EnvironmentConnectionLease, ConnectionAttemptError>;
      }
    | { readonly stage: "hedge"; readonly index: number }
    | { readonly stage: "silent-hedge" }
    | { readonly stage: "preference-expired" };
  const completed = yield* Queue.unbounded<RouteEvent>();
  const attemptScope = yield* Scope.Scope;
  const clock = yield* Clock.Clock;
  const inheritedProgress = yield* RequestProgress;
  const activeRoutes = new Map<
    number,
    { readonly check: RouteCheck; lastReceived: () => bigint }
  >();
  const workers: Fiber.Fiber<unknown, unknown>[] = [];
  const ready = new Map<number, RouteCheck>();
  const checked = new Set<number>();
  const routeScopes = new Map<number, Scope.Closeable>();
  let winningIndex: number | undefined;
  let remainingChecks = routes.length === 1 ? 0 : routes.length;
  if (routes.length === 1) ready.set(0, "unchecked");
  for (let index = 0; index < remainingChecks; index++) {
    const route = routes[index]!;
    workers.push(
      yield* checkRoute(route).pipe(
        Effect.flatMap((check) => Queue.offer(completed, { stage: "checked", index, check })),
        Effect.forkChild,
      ),
    );
  }
  let transient: ConnectionAttemptError | undefined;
  let blocked: ConnectionAttemptError | undefined;
  let identityRefused: ConnectionAttemptError | undefined;
  // A LAN address and a tailnet address can both stop answering on a network change.
  // Leave room for a third route after both have stopped making progress.
  const maxActive = hedgeAfterMs === undefined ? 1 : 3;
  let mayStart = true;
  let mayStartSilent = false;
  let silentHedgeScheduled = false;
  let preferenceGrace: "unused" | "waiting" | "finished" = "unused";
  const acceptCheck = (event: Extract<RouteEvent, { stage: "checked" }>) => {
    remainingChecks--;
    checked.add(event.index);
    // An explicit environment identity mismatch is never eligible to dial.
    if (event.check !== "mismatch") {
      ready.set(event.index, event.check);
    }
  };
  const scheduleHedge = Effect.fnUntraced(function* (
    delayMs: number,
    event: Extract<RouteEvent, { stage: "hedge" | "silent-hedge" }>,
  ) {
    const delay = BigInt(delayMs) * 1_000_000n;
    const earliestAt = clock.monotonicTimeNanosUnsafe() + delay;
    workers.push(
      yield* Effect.gen(function* () {
        for (;;) {
          if (event.stage === "hedge" && !activeRoutes.has(event.index)) return;
          let targetAt = earliestAt;
          for (const route of activeRoutes.values()) {
            const candidate = route.lastReceived() + delay;
            if (candidate > targetAt) targetAt = candidate;
          }
          const remaining = targetAt - clock.monotonicTimeNanosUnsafe();
          if (remaining <= 0n) {
            yield* Queue.offer(completed, event);
            return;
          }
          yield* Effect.sleep(Duration.nanos(remaining));
        }
      }).pipe(Effect.forkChild({ startImmediately: true })),
    );
  });
  const start = Effect.fnUntraced(function* (index: number) {
    const check = ready.get(index) ?? "unchecked";
    let receivedAt = clock.monotonicTimeNanosUnsafe();
    const progress = {
      received: () => {
        receivedAt = clock.monotonicTimeNanosUnsafe();
        inheritedProgress?.received();
      },
      lastReceived: () => receivedAt,
    };
    activeRoutes.set(index, { check, lastReceived: progress.lastReceived });
    mayStart = false;
    if (check === "silent") mayStartSilent = false;
    ready.delete(index);
    const route = routes[index]!;
    const routeScope = yield* Scope.fork(attemptScope);
    routeScopes.set(index, routeScope);
    workers.push(
      yield* connectRoute(route).pipe(
        Scope.provide(routeScope),
        Effect.provideService(RequestProgress, progress),
        Effect.onExit((exit) =>
          Exit.isSuccess(exit) ? Effect.void : Scope.close(routeScope, exit),
        ),
        Effect.exit,
        Effect.flatMap((result) => Queue.offer(completed, { stage: "completed", index, result })),
        Effect.forkChild({ startImmediately: true }),
      ),
    );
    if (hedgeAfterMs !== undefined && (remainingChecks > 0 || ready.size > 0)) {
      yield* scheduleHedge(hedgeAfterMs, { stage: "hedge", index });
    }
  });
  return yield* Effect.gen(function* () {
    for (;;) {
      const eligible = [...ready.keys()].sort((a, b) => a - b);
      const preferredReady =
        eligible.find((index) => ready.get(index) !== "silent") ??
        (remainingChecks === 0 && (activeRoutes.size === 0 || mayStartSilent)
          ? eligible[0]
          : undefined);
      if (
        remainingChecks === 0 &&
        activeRoutes.size > 0 &&
        !mayStartSilent &&
        !silentHedgeScheduled &&
        hedgeAfterMs !== undefined &&
        eligible.length > 0 &&
        eligible.every((index) => ready.get(index) === "silent")
      ) {
        silentHedgeScheduled = true;
        yield* scheduleHedge(hedgeAfterMs, { stage: "silent-hedge" });
      }
      const lastGoodReady =
        lastGoodIndex !== -1 && ready.has(lastGoodIndex) && ready.get(lastGoodIndex) !== "silent"
          ? lastGoodIndex
          : undefined;
      // Prefer any higher-ranked route that already answered; otherwise start
      // the last known good route immediately without waiting on silent routes.
      const next =
        lastGoodReady !== undefined &&
        (preferredReady === undefined ||
          (preferredReady < lastGoodReady && ready.get(preferredReady) !== "answered"))
          ? lastGoodReady
          : preferredReady;
      if (mayStart && activeRoutes.size < maxActive && next !== undefined) {
        const awaitingPreferred =
          next !== lastGoodReady &&
          preferenceGrace !== "finished" &&
          routes.slice(0, next).some((_, index) => !checked.has(index));
        if (!awaitingPreferred) {
          preferenceGrace = "finished";
          yield* start(next);
        } else if (preferenceGrace === "unused") {
          preferenceGrace = "waiting";
          workers.push(
            yield* Effect.sleep(ROUTE_PREFERENCE_GRACE_MS).pipe(
              Effect.andThen(Queue.offer(completed, { stage: "preference-expired" })),
              Effect.forkChild({ startImmediately: true }),
            ),
          );
        }
      }
      if (remainingChecks === 0 && ready.size === 0 && activeRoutes.size === 0) {
        return yield* (
          identityRefused ??
            transient ??
            blocked ??
            new ConnectionTransientError({
              reason: "endpoint-unavailable",
              detail: `${entry.target.label} did not answer on any saved route.`,
            })
        );
      }
      const event = yield* Queue.take(completed);
      if (event.stage === "hedge") {
        if (activeRoutes.has(event.index)) mayStart = true;
        continue;
      }
      if (event.stage === "silent-hedge") {
        silentHedgeScheduled = false;
        if (activeRoutes.size > 0) {
          mayStartSilent = true;
          mayStart = true;
        }
        continue;
      }
      if (event.stage === "preference-expired") {
        preferenceGrace = "finished";
        continue;
      }
      if (event.stage === "checked") {
        acceptCheck(event);
        // When an unchecked fallback (e.g. relay) already started, immediately
        // race a higher-priority direct route as soon as it answers.
        if (
          event.check === "answered" &&
          hedgeAfterMs !== undefined &&
          activeRoutes.size < 2 &&
          [...activeRoutes.entries()].some(
            ([activeIndex, activeRoute]) =>
              activeRoute.check === "unchecked" && event.index < activeIndex,
          )
        ) {
          mayStart = true;
        }
        continue;
      }
      activeRoutes.delete(event.index);
      if (Exit.isSuccess(event.result)) {
        winningIndex = event.index;
        return event.result.value;
      }
      const failure = event.result.cause.reasons.find(Cause.isFailReason);
      if (failure === undefined) return yield* Effect.failCause(event.result.cause);
      const error = failure.error;
      yield* reportFailure(routes[event.index]!, error);
      if (error.reason === "unsupported") return yield* error;
      if (isIdentityRefusal(error)) identityRefused ??= error;
      else if (error._tag === "ConnectionTransientError") transient ??= error;
      else blocked ??= error;
      mayStart = true;
    }
  }).pipe(
    Effect.ensuring(
      Effect.gen(function* () {
        // Interrupt all losing checks and dials before waiting for their finalizers.
        yield* Fiber.interruptAll(workers);
        for (const [index, scope] of routeScopes) {
          if (index !== winningIndex) yield* Scope.close(scope, Exit.succeed(undefined));
        }
      }),
    ),
  );
});

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const timings = yield* ConnectionTimings;
  const resolver = yield* ConnectionResolver.ConnectionResolver;
  const sessions = yield* RpcSession.RpcSessionFactory;
  const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
  const httpClient = yield* HttpClient.HttpClient;
  const recentDescriptors = yield* Effect.serviceOption(RecentEnvironmentDescriptors);
  const networkTiming = yield* Effect.serviceOption(NetworkTiming);
  const cache = yield* Effect.serviceOption(Persistence.EnvironmentCacheStore);
  const e2e = yield* Effect.serviceOption(E2eClient);
  const upgradeHeaders = yield* RpcSession.WebSocketUpgradeHeaders;
  const headerSocketValidated = yield* RpcSession.HeaderSocketValidated;
  // Only TLS routes with a non-loopback DNS name (under upgrade-header auth) or E2E
  // session-mode direct routes (where Noise message 2 verifies the server key before
  // message 3 sends the credential) may skip `checkRoute`. Loopback, IP literals, and
  // plain HTTP routes always keep the credential-free descriptor check.
  const skipsDescriptorCheck = (route: ConnectionRoute) =>
    routeHttpBaseUrl(route) !== null &&
    ((upgradeHeaders && routeAuthenticatesByTlsDnsName(route)) ||
      (Option.isSome(e2e) && sessionModeRoute(e2e.value, route) === "direct"));
  // Last working route id per environment (null when checked and empty/cleared).
  const lastGoodRoutes = new Map<string, string | null>();
  // Route authorizations started ahead of a likely reconnect, scoped to their environment
  // and network path version so a network change invalidates cached routes immediately.
  const PREPARED_AHEAD_TTL_NANOS = BigInt(PREPARED_AHEAD_TTL_MS) * 1_000_000n;
  type PreparedAheadEntry =
    | {
        readonly environmentId: ConnectionCatalogEntry["target"]["environmentId"];
        readonly route: ConnectionRoute;
        readonly startedAtNanos: bigint;
        readonly pathVersion: number;
        readonly prepared: Fiber.Fiber<PreparedConnection, ConnectionAttemptError>;
      }
    | {
        readonly environmentId: ConnectionCatalogEntry["target"]["environmentId"];
        readonly route: ConnectionRoute;
        readonly startedAtNanos: bigint;
        readonly pathVersion: number;
        readonly ready: PreparedConnection;
      };
  const preparedAhead = new Map<string, PreparedAheadEntry>();
  const pathVersions = new Map<ConnectionCatalogEntry["target"]["environmentId"], number>();
  const currentPathVersion = (environmentId: ConnectionCatalogEntry["target"]["environmentId"]) =>
    pathVersions.get(environmentId) ?? 0;
  const prepareAheadKey = (entry: ConnectionCatalogEntry, route: ConnectionRoute) =>
    JSON.stringify([entry.target.environmentId, connectionRouteId(route.target)]);

  const interruptPreparedAhead = (previous: PreparedAheadEntry | undefined) =>
    previous !== undefined && "prepared" in previous
      ? Fiber.interrupt(previous.prepared)
      : Effect.void;

  const invalidatePrepared = Effect.fn("ConnectionDriver.invalidatePrepared")(function* (
    environmentId: ConnectionCatalogEntry["target"]["environmentId"],
  ) {
    pathVersions.set(environmentId, currentPathVersion(environmentId) + 1);
    const toInterrupt: PreparedAheadEntry[] = [];
    for (const [key, entry] of preparedAhead) {
      if (entry.environmentId === environmentId) {
        preparedAhead.delete(key);
        toInterrupt.push(entry);
      }
    }
    for (const entry of toInterrupt) {
      yield* interruptPreparedAhead(entry);
    }
  });

  const rememberPrepared = Effect.fnUntraced(function* (
    entry: ConnectionCatalogEntry,
    route: ConnectionRoute,
    ready: PreparedConnection,
    pathVersion: number,
  ) {
    if (currentPathVersion(entry.target.environmentId) !== pathVersion) return;
    const routeId = prepareAheadKey(entry, route);
    const previous = preparedAhead.get(routeId);
    const startedAtNanos = yield* Clock.monotonicTimeNanos;
    preparedAhead.set(routeId, {
      environmentId: entry.target.environmentId,
      route,
      startedAtNanos,
      pathVersion,
      ready,
    });
    yield* interruptPreparedAhead(previous);
  });

  const prepareAhead = Effect.fn("ConnectionDriver.prepareAhead")(function* (
    entry: ConnectionCatalogEntry,
    route: ConnectionRoute,
  ) {
    const routeId = prepareAheadKey(entry, route);
    const previous = preparedAhead.get(routeId);
    const startedAtNanos = yield* Clock.monotonicTimeNanos;
    const pathVersion = currentPathVersion(entry.target.environmentId);
    // Bounded by its own request timeouts; nothing waits on it unless a connect takes it.
    const prepared = yield* resolver.prepare(routeEntry(entry, route)).pipe(Effect.forkDetach);
    preparedAhead.set(routeId, {
      environmentId: entry.target.environmentId,
      route,
      startedAtNanos,
      pathVersion,
      prepared,
    });
    yield* interruptPreparedAhead(previous);
  });

  // The route's authorization started ahead, once, while it is fresh; otherwise a new one.
  const prepareRoute = Effect.fnUntraced(function* (
    entry: ConnectionCatalogEntry,
    route: ConnectionRoute,
    plaintext: boolean,
  ) {
    const routeId = prepareAheadKey(entry, route);
    const ahead = preparedAhead.get(routeId);
    preparedAhead.delete(routeId);
    // Plaintext retries and routes that skipped `checkRoute` never reuse an authorization
    // cached by an earlier preflight or prepare-ahead.
    if (plaintext || skipsDescriptorCheck(route)) {
      yield* interruptPreparedAhead(ahead);
      return yield* resolver.prepare(
        routeEntry(entry, route),
        plaintext ? { plaintext: true } : undefined,
      );
    }
    if (ahead !== undefined) {
      if (
        ahead.pathVersion === currentPathVersion(entry.target.environmentId) &&
        Equal.equals(ahead.route, route) &&
        (yield* Clock.monotonicTimeNanos) - ahead.startedAtNanos <= PREPARED_AHEAD_TTL_NANOS
      ) {
        if ("ready" in ahead) return ahead.ready;
        const exit = yield* Fiber.await(ahead.prepared);
        if (Exit.isSuccess(exit)) return exit.value;
      } else {
        yield* interruptPreparedAhead(ahead);
      }
    }
    return yield* resolver.prepare(routeEntry(entry, route));
  });

  const loadLastGoodRouteId = (
    environmentId: ConnectionCatalogEntry["target"]["environmentId"],
  ) => {
    if (lastGoodRoutes.has(environmentId)) {
      return Effect.succeed(lastGoodRoutes.get(environmentId) ?? undefined);
    }
    if (Option.isNone(cache) || cache.value.loadLastRoute === undefined) {
      return Effect.succeed(undefined);
    }
    return cache.value.loadLastRoute(environmentId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
      Effect.tap((routeId) =>
        Effect.sync(() => {
          if (!lastGoodRoutes.has(environmentId)) {
            lastGoodRoutes.set(environmentId, routeId ?? null);
          }
        }),
      ),
    );
  };

  const checkRoute = (
    entry: ConnectionCatalogEntry,
    route: ConnectionRoute,
    reportFailure: (error: ConnectionAttemptError) => Effect.Effect<void> = () => Effect.void,
  ) => {
    const httpBaseUrl = routeHttpBaseUrl(route);
    if (httpBaseUrl === null) return Effect.succeed<RouteCheck>("unchecked");
    const routeId = prepareAheadKey(entry, route);
    return Effect.gen(function* () {
      // A pinned environment's address gets only the encrypted socket, not even the public
      // descriptor (§13.1). Connecting reports any store failure.
      const encrypted = yield* e2eRoute(e2e, routeEntry(entry, route)).pipe(
        Effect.map((decision) => decision.kind === "encrypted"),
        Effect.orElseSucceed(() => true),
      );
      if (encrypted) return "unchecked" as RouteCheck;
      // A fresh, already-succeeded prepareAhead (same path version) already verified this route's
      // descriptor and minted its ticket, so skip a duplicate descriptor RTT. Preflighted entries
      // (`"ready" in ahead`) still re-verify the public descriptor so an address whose occupant
      // changed is never dialed with cached authorization.
      const ahead = preparedAhead.get(routeId);
      if (
        ahead !== undefined &&
        "prepared" in ahead &&
        ahead.pathVersion === currentPathVersion(entry.target.environmentId) &&
        Equal.equals(ahead.route, route) &&
        (yield* Clock.monotonicTimeNanos) - ahead.startedAtNanos <= PREPARED_AHEAD_TTL_NANOS
      ) {
        const polled = ahead.prepared.pollUnsafe();
        const readyValue =
          polled !== undefined && Exit.isSuccess(polled) ? polled.value : undefined;
        if (
          readyValue !== undefined &&
          readyValue.environmentId === entry.target.environmentId &&
          readyValue.httpBaseUrl === httpBaseUrl
        ) {
          return "answered" as RouteCheck;
        }
      }
      // The descriptor is public, so this sends no credential to whatever
      // answers at a saved LAN address on a different network.
      return yield* fetchRemoteEnvironmentDescriptor({
        httpBaseUrl,
        timeoutMs: ROUTE_CHECK_TIMEOUT_MS,
        connecting: "direct",
      }).pipe(
        Effect.timeoutOrElse({
          duration: ROUTE_CHECK_TIMEOUT_MS,
          orElse: () =>
            Effect.fail(new RemoteEnvironmentAuthTimeoutError(httpBaseUrl, ROUTE_CHECK_TIMEOUT_MS)),
        }),
        Effect.tap((descriptor) =>
          descriptor.environmentId === entry.target.environmentId &&
          Option.isSome(recentDescriptors)
            ? recentDescriptors.value.remember(httpBaseUrl, descriptor)
            : Effect.void,
        ),
        Effect.flatMap((descriptor) => {
          if (descriptor.environmentId === entry.target.environmentId) {
            return Effect.succeed<RouteCheck>("answered");
          }
          const stale = preparedAhead.get(routeId);
          preparedAhead.delete(routeId);
          return interruptPreparedAhead(stale).pipe(
            Effect.andThen(
              reportFailure(
                environmentMismatchError({
                  expected: entry.target.environmentId,
                  actual: descriptor.environmentId,
                }),
              ),
            ),
            Effect.as<RouteCheck>("mismatch"),
          );
        }),
        Effect.catch((error) =>
          reportFailure(mapRemoteEnvironmentError(error)).pipe(Effect.as<RouteCheck>("silent")),
        ),
      );
    }).pipe(
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.withSpan("ConnectionDriver.checkRoute", {
        attributes: { "connection.target.kind": route.target._tag },
      }),
    );
  };

  const checkHost = (
    connection: PreparedConnection,
    options?: { readonly timeoutMs?: number },
  ): Effect.Effect<RouteCheck> => {
    // Session mode keeps the public descriptor check of the login it carries.
    const prepared = plainConnection(connection);
    if (prepared.e2e === true) return Effect.succeed<RouteCheck>("unchecked");
    const totalTimeoutMs = options?.timeoutMs ?? ROUTE_CHECK_TIMEOUT_MS;
    return fetchRemoteEnvironmentDescriptor({
      httpBaseUrl: prepared.httpBaseUrl,
      timeoutMs: totalTimeoutMs,
      ...(options?.timeoutMs === undefined ? { connecting: "direct" } : {}),
    }).pipe(
      Effect.timeoutOrElse({
        duration: totalTimeoutMs,
        orElse: () =>
          Effect.fail(new RemoteEnvironmentAuthTimeoutError(prepared.httpBaseUrl, totalTimeoutMs)),
      }),
      Effect.tap((descriptor) =>
        descriptor.environmentId === prepared.environmentId && Option.isSome(recentDescriptors)
          ? recentDescriptors.value.remember(prepared.httpBaseUrl, descriptor)
          : Effect.void,
      ),
      Effect.map((descriptor): RouteCheck =>
        descriptor.environmentId === prepared.environmentId ? "answered" : "silent",
      ),
      Effect.catch(() => Effect.succeed<RouteCheck>("silent")),
      Effect.provideService(HttpClient.HttpClient, httpClient),
      Effect.withSpan("ConnectionDriver.checkHost", {
        attributes: { "connection.target.kind": prepared.target._tag },
      }),
    );
  };

  const connect = Effect.fn("ConnectionDriver.connect")(function* (
    entry: ConnectionCatalogEntry,
    reportProgress: (progress: ConnectionDriverProgress) => Effect.Effect<void>,
  ) {
    const target = entry.target;
    const routes = connectionRoutes(entry);
    yield* Effect.annotateCurrentSpan({
      "connection.environment.id": target.environmentId,
      "connection.target.kind": target._tag,
      "connection.route.count": routes.length,
    });
    yield* reportProgress({ stage: "preparing" });
    const lastGoodRouteId =
      routes.length > 1 ? yield* loadLastGoodRouteId(target.environmentId) : undefined;
    const openRoute = Effect.fnUntraced(function* (route: ConnectionRoute, plaintext = false) {
      const httpBaseUrl = routeHttpBaseUrl(route);
      const setupMs = Duration.toMillis(Duration.fromInputUnsafe(timings.establishmentTimeout));
      const setupBudget =
        httpBaseUrl !== null && Option.isSome(networkTiming)
          ? networkTiming.value.budget(httpBaseUrl, setupMs)
          : setupMs;
      yield* reportProgress({ stage: "preparing", target: route.target });
      const prepared = yield* prepareRoute(entry, route, plaintext).pipe((request) =>
        withReceiveIdleTimeout(httpBaseUrl ?? undefined, setupBudget, request, () =>
          Effect.fail(
            new ConnectionTransientError({
              reason: "timeout",
              detail: `${route.target.label} did not finish connection setup on this route.`,
            }),
          ),
        ),
      );
      yield* reportProgress({ stage: "opening", prepared });
      const socketScope = yield* Scope.fork(yield* Scope.Scope);
      const opened = yield* Effect.gen(function* () {
        const session = yield* sessions.connect(prepared).pipe((request) =>
          withReceiveIdleTimeout(httpBaseUrl ?? undefined, setupBudget, request, () =>
            Effect.fail(
              new ConnectionTransientError({
                reason: "timeout",
                detail: `${route.target.label} did not finish connection setup on this route.`,
              }),
            ),
          ),
        );
        yield* reportProgress({ stage: "synchronizing", prepared, session });
        const startedAt = yield* Clock.monotonicTimeNanos;
        const idleBudget = Duration.toNanosUnsafe(
          Duration.fromInputUnsafe(ROUTE_SYNCHRONIZATION_TIMEOUT),
        );
        yield* Effect.raceFirst(
          session.ready,
          Effect.gen(function* () {
            for (;;) {
              const receivedAt =
                session.rpcReceivedAt === undefined ? startedAt : yield* session.rpcReceivedAt;
              const idleDeadline = (receivedAt > startedAt ? receivedAt : startedAt) + idleBudget;
              const totalDeadline = startedAt + BigInt(INITIAL_SYNCHRONIZATION_MAX_MS) * 1_000_000n;
              const remaining =
                (idleDeadline < totalDeadline ? idleDeadline : totalDeadline) -
                (yield* Clock.monotonicTimeNanos);
              if (remaining <= 0n)
                return yield* new ConnectionTransientError({
                  reason: "timeout",
                  detail: `${route.target.label} did not deliver its initial configuration on this route.`,
                });
              yield* Effect.sleep(Duration.nanos(remaining));
            }
          }),
        );
        if (Option.isSome(e2e) && prepared.session !== undefined) {
          e2e.value.sessionMode.opened(prepared.environmentId);
          // The encrypted connection works again, so a choice to connect without it is
          // taken back: kept, it would drop to plaintext unseen the next time this one fails.
          // That holds for a choice made for another address of this environment too, such
          // as an older tunnel's.
          yield* clearPlaintextChoice(e2e.value, prepared.environmentId).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Could not clear the choice to connect without encryption.", {
                environmentId: prepared.environmentId,
                error,
              }),
            ),
          );
        }
        let ready = prepared;
        if (prepared.skipDescriptor === true && prepared.e2e !== true) {
          const config = yield* session.initialConfig;
          if (config.environment.orchestrationProtocolVersion !== undefined) {
            const compatibilityError = orchestrationProtocolCompatibilityError(config.environment);
            if (compatibilityError !== null) return yield* compatibilityError;
          }
          ready = {
            ...prepared,
            label: config.environment.label,
            descriptor: config.environment,
          };
        }
        return { prepared: ready, session } satisfies EnvironmentConnectionLease;
      }).pipe(Scope.provide(socketScope), Effect.result);
      if (Result.isFailure(opened)) yield* Scope.close(socketScope, Exit.void);
      return { prepared, opened };
    });
    const lease = yield* connectOverRoutes(
      entry,
      (route) =>
        skipsDescriptorCheck(route)
          ? Effect.succeed<RouteCheck>("unchecked")
          : checkRoute(entry, route, (error) =>
              reportProgress({ stage: "route-failed", target: route.target, error }),
            ),
      Effect.fnUntraced(function* (route) {
        let { prepared, opened } = yield* openRoute(route);
        // Session mode is this route's own login inside an encrypted socket. A socket that
        // cannot be made lets the login connect without it only where its user chose that, or
        // on a direct route whose server this device has never reached encrypted: every other
        // reason to connect without it may come from whoever carries the connection. A changed
        // server key stops here either way.
        const next =
          Result.isFailure(opened) && prepared.session !== undefined && Option.isSome(e2e)
            ? e2e.value.sessionMode.next(prepared.environmentId, displayBaseUrl(prepared))
            : "stop";
        const encryptedOnly =
          next !== "stop" &&
          prepared.plaintextChosen !== true &&
          prepared.plaintextFallback !== true;
        let plaintext = false;
        if (next !== "stop" && !encryptedOnly && Option.isSome(e2e)) {
          plaintext = true;
          ({ prepared, opened } = yield* openRoute(route, true));
          // Counted only when the retry really went without encryption: the server's key may
          // have been remembered meanwhile, and then the retry is encrypted again.
          if (next === "plaintext-counted" && Result.isSuccess(opened) && prepared.e2e !== true) {
            e2e.value.sessionMode.failed(prepared.environmentId);
          }
        }
        // A session-mode route's login is its unencrypted form's.
        const login = plainConnection(prepared);
        // A proxy that drops upgrade headers refuses a credential its ticket would carry.
        // The ticket retry also renews a credential the host refused for itself.
        if (
          Result.isFailure(opened) &&
          isUpgradeRefusal(prepared, opened.failure) &&
          remote.setUpgradeHeadersRefused !== undefined
        ) {
          const refused = prepared;
          const setRefused = remote.setUpgradeHeadersRefused;
          yield* setRefused(refused.httpBaseUrl, true);
          // Only the same credential accepted by ticket shows the headers were the problem.
          // A retry that fails or is interrupted shows nothing, so headers stay on.
          ({ prepared, opened } = yield* openRoute(route, plaintext).pipe(
            Effect.onExit((exit) =>
              Exit.isSuccess(exit) &&
              Result.isSuccess(exit.value.opened) &&
              socketCredential(exit.value.prepared) === socketCredential(refused)
                ? Effect.void
                : setRefused(refused.httpBaseUrl, false),
            ),
          ));
        } else if (
          Result.isFailure(opened) &&
          login.fromCachedRelayToken === true &&
          opened.failure.reason !== "unsupported" &&
          login.httpAuthorization?._tag === "Dpop" &&
          remote.evictCachedDpopToken !== undefined
        ) {
          // A cached relay token signed locally without contacting the endpoint may point to
          // a moved or dead tunnel; evict it and retry once with a fresh relay token.
          yield* remote.evictCachedDpopToken(
            prepared.environmentId,
            login.httpAuthorization.accessToken,
          );
          ({ prepared, opened } = yield* openRoute(route, plaintext));
        }
        if (Result.isFailure(opened)) {
          // The encrypted connection failed where the environment itself answers: nothing
          // connects in its place, and the failure says its user may choose to.
          const stillEncryptedOnly =
            encryptedOnly &&
            Option.isSome(e2e) &&
            e2e.value.sessionMode.next(prepared.environmentId, displayBaseUrl(prepared)) !== "stop";
          return yield* stillEncryptedOnly && (yield* checkHost(prepared)) === "answered"
            ? withPlaintextOffer(opened.failure)
            : opened.failure;
        }
        return opened.success;
      }),
      (route, error) => {
        const failedRouteId = connectionRouteId(route.target);
        if (lastGoodRoutes.get(target.environmentId) === failedRouteId) {
          lastGoodRoutes.set(target.environmentId, null);
        }
        return reportProgress({ stage: "route-failed", target: route.target, error });
      },
      timings.routeFallbackDelayMs,
      lastGoodRouteId,
    );
    // Persist launch hint and start token renewal only after this route wins selection.
    // A session-mode lease reports too: a launch hint saved for this route's plaintext socket
    // must not open that socket ahead of the encrypted one on the next start.
    if (lease.prepared.socketHeaders !== undefined || lease.prepared.session !== undefined) {
      yield* headerSocketValidated({
        prepared: lease.prepared,
        socketUrl: lease.session.socketUrl ?? lease.prepared.socketUrl,
      });
    }
    // In session mode the login lives beside the encrypted socket and still needs renewing.
    const plainLease = plainConnection(lease.prepared);
    const login = plainLease.httpAuthorization;
    if (login?._tag === "Dpop") {
      const directEndpoint =
        plainLease.target._tag === "BearerConnectionTarget" &&
        typeof plainLease.httpBaseUrl === "string" &&
        plainLease.httpBaseUrl.length > 0
          ? {
              httpBaseUrl: plainLease.httpBaseUrl,
              wsBaseUrl: plainLease.httpBaseUrl.replace(/^http/i, "ws"),
            }
          : undefined;
      yield* remote
        .renewDpopBeforeExpiry({
          expectedEnvironmentId: lease.prepared.environmentId,
          expiresAtEpochMs: login.expiresAtEpochMs,
          ...(directEndpoint === undefined ? {} : { directEndpoint }),
        })
        .pipe(
          Effect.catch((error) =>
            Effect.logWarning("Could not renew the connection's credential.", { error }),
          ),
          Effect.forkScoped({ startImmediately: true }),
        );
    }
    const winningRouteId = connectionRouteId(lease.prepared.target);
    const previousRouteId = lastGoodRoutes.get(target.environmentId);
    lastGoodRoutes.set(target.environmentId, winningRouteId);
    if (
      previousRouteId !== winningRouteId &&
      Option.isSome(cache) &&
      cache.value.saveLastRoute !== undefined
    ) {
      yield* cache.value
        .saveLastRoute(target.environmentId, winningRouteId)
        .pipe(Effect.ignore, Effect.forkScoped);
    }
    const refused = login?._tag === "Dpop" ? remote.directSignInRefused : undefined;
    if (refused === undefined) return lease;
    return {
      ...lease,
      session: {
        ...lease.session,
        closed: Effect.raceFirst(lease.session.closed, refused(lease.prepared.environmentId)),
      },
    };
  });

  const preflight = (
    entry: ConnectionCatalogEntry,
    route: ConnectionRoute,
    reportFailure: (error: ConnectionAttemptError) => Effect.Effect<void> = () => Effect.void,
  ) =>
    Effect.gen(function* () {
      const pathVersion = currentPathVersion(entry.target.environmentId);
      const check = yield* checkRoute(entry, route, reportFailure);
      if (check !== "answered") return false;
      if (currentPathVersion(entry.target.environmentId) !== pathVersion) return false;
      return yield* resolver.prepare(routeEntry(entry, route)).pipe(
        Effect.flatMap((ready) =>
          currentPathVersion(entry.target.environmentId) === pathVersion
            ? rememberPrepared(entry, route, ready, pathVersion).pipe(Effect.as(true))
            : Effect.succeed(false),
        ),
        Effect.catch((error) => reportFailure(error).pipe(Effect.as(false))),
      );
    }).pipe(Effect.withSpan("ConnectionDriver.preflight"));

  return ConnectionDriver.of({
    connect,
    checkRoute,
    checkHost,
    preflight,
    prepareAhead,
    invalidatePrepared,
  });
});

export const layer = Layer.effect(ConnectionDriver, make);
