import { pseudoOrigin } from "@t3tools/shared/e2e/client/pseudoOrigin";
import { canonicalHostPort } from "@t3tools/shared/e2e/client/publicPolicy";
import { isPrivateNetworkHost, normalizeHostname } from "@t3tools/shared/hostClassification";
import {
  resolveOwnerE2eRoute,
  type E2eClientOptions,
  type E2eOutcome,
  type E2eWireSocket,
} from "@t3tools/shared/e2e/client/socket";
import { ClientTrustError, type ClientTrustStore } from "@t3tools/shared/e2e/client/trustStore";
import type { NoisePrimitives } from "@t3tools/shared/e2e/primitives";
import type { StreamClock, StreamTextCodec } from "@t3tools/shared/e2e/streams";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import type { ConnectionCatalogEntry, ConnectionRoute } from "../connection/catalog.ts";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  type ConnectionAttemptError,
  type PreparedConnection,
  type SessionModeLogin,
} from "../connection/model.ts";
import { routeHttpBaseUrl } from "../connection/routes.ts";
import { makeEnvironmentFetch, type EnvironmentFetch } from "./fetch.ts";
import { makeE2eSessionRegistry, type E2eSessionRegistry } from "./registry.ts";

export type { EnvironmentFetch, EnvironmentFetchInit } from "./fetch.ts";

/** What a platform supplies for encrypted connections: its key and pin store, crypto, socket. */
export interface E2ePlatform {
  readonly trust: ClientTrustStore;
  /** Undefined where the runtime lacks secure crypto (§13.1: blocked, never plaintext). */
  readonly primitives: NoisePrimitives | undefined;
  readonly enrolledAt: () => string;
  /** A binary WebSocket for `wss://<host>/api/e2e/ws`, e.g. `wireFromWebSocket(new WebSocket(url))`. */
  readonly openSocket: (url: string) => E2eWireSocket;
  readonly client: E2eClientOptions["client"];
  /**
   * Told on every encrypted connection, and when it changes during one, whether the computer
   * accepts only those. A refused login never says why, so a client that wants to explain one
   * has to remember this.
   */
  readonly onEncryptedOnly?: (environmentId: string, encryptedOnly: boolean) => void;
  readonly textCodec?: StreamTextCodec;
  /** Native inflate, held to the same limits. Defaults to `inflateRpcBounded`. */
  readonly inflateRpc?: E2eClientOptions["inflateRpc"];
  /** Defaults to `performance.now()` and `setTimeout`. */
  readonly clock?: StreamClock;
}

/**
 * Encrypted connections for this client. Absent, every connection is exactly today's. Present,
 * an environment with a stored pin is reached only through `/api/e2e/ws` on a non-loopback
 * route. One without a pin connects with its login as today, except where that login is the
 * T3 Connect one (T3 Connect and the direct routes learned over it): there it rides inside the
 * encrypted socket (`sessionModeConnection`).
 */
export class E2eClient extends Context.Service<
  E2eClient,
  {
    readonly platform: E2ePlatform;
    readonly clock: StreamClock;
    readonly sessions: E2eSessionRegistry;
    readonly sessionMode: SessionModeMemory;
    /** `fetch` that carries pseudo-origin URLs through their session (§8.3). */
    readonly fetch: EnvironmentFetch;
  }
>()("@t3tools/client-runtime/e2e/client/E2eClient") {}

const defaultClock: StreamClock = {
  now: () => performance.now(),
  schedule: (delay, run) => {
    // @effect-diagnostics-next-line globalTimers:off - The shared E2E state machine's clock is a synchronous callback API outside an Effect runtime.
    const timer = setTimeout(run, delay);
    return () => clearTimeout(timer);
  },
};

export const layer = (platform: E2ePlatform, fallbackFetch: typeof globalThis.fetch) =>
  Layer.sync(E2eClient, () => {
    const clock = platform.clock ?? defaultClock;
    const sessions = makeE2eSessionRegistry(clock);
    return E2eClient.of({
      platform,
      clock,
      sessions,
      sessionMode: makeSessionModeMemory(clock),
      fetch: makeEnvironmentFetch({ sessions, fetch: fallbackFetch }),
    });
  });

export type E2eRoute =
  | { readonly kind: "plain" }
  | { readonly kind: "encrypted"; readonly address: string };

const storeError = (error: unknown): ConnectionAttemptError =>
  error instanceof ClientTrustError && error.reason === "corrupt"
    ? new ConnectionBlockedError({
        reason: "configuration",
        detail:
          "This device's encryption keys can't be read. Forget this Mac and scan its code again.",
      })
    : new ConnectionTransientError({
        reason: "transport",
        detail: "This device's encryption keys can't be read right now.",
      });

/**
 * How `entry`'s single route is reached. Plain without the service, without a pin, on loopback
 * and over SSH (a loopback forward). With a pin: encrypted for a direct address. Over T3 Connect
 * the address comes only from the relay's environment list (`relayAddress`, A-E10a ruling 1):
 * never `connectEnvironment`, never a credential. The address is untrusted; a wrong one fails the
 * handshake against the pin.
 */
const PLAIN: E2eRoute = { kind: "plain" };

/** The tunnel address the relay's environment list holds for an environment, if any. */
export type RelayAddressLookup = (environmentId: string) => Effect.Effect<string | undefined>;

export function e2eRoute(
  service: Option.Option<E2eClient["Service"]>,
  entry: ConnectionCatalogEntry,
  relayAddress?: RelayAddressLookup,
): Effect.Effect<E2eRoute, ConnectionAttemptError> {
  // Without the service nothing runs at all, not even a span: today's path exactly.
  return Option.isNone(service)
    ? Effect.succeed(PLAIN)
    : routeWithPins(service.value, entry, relayAddress);
}

const routeWithPins = Effect.fn("clientRuntime.e2e.route")(function* (
  service: E2eClient["Service"],
  entry: ConnectionCatalogEntry,
  relayAddress: RelayAddressLookup | undefined,
) {
  const target = entry.target;
  if (target._tag === "SshConnectionTarget") return PLAIN;
  const pin = yield* Effect.tryPromise({
    try: () => service.platform.trust.readPin(target.environmentId),
    catch: storeError,
  });
  if (pin === undefined) return PLAIN;
  const relayed = target._tag === "RelayConnectionTarget";
  const address = relayed
    ? relayAddress === undefined
      ? undefined
      : yield* relayAddress(target.environmentId)
    : routeHttpBaseUrl({ target, profile: entry.profile });
  if (address === null || (address === undefined && relayAddress === undefined)) {
    return yield* new ConnectionBlockedError({
      reason: "configuration",
      detail: `${target.label} uses end-to-end encryption, which T3 Connect can't carry here.`,
    });
  }
  if (address === undefined) {
    // The next attempt asks again.
    return yield* new ConnectionTransientError({
      reason: "relay-unavailable",
      detail: `T3 Connect hasn't listed ${target.label} yet.`,
    });
  }
  let encrypted: boolean;
  try {
    encrypted = resolveOwnerE2eRoute(address).kind === "encrypted";
  } catch {
    return yield* new ConnectionBlockedError({
      reason: "configuration",
      detail: `${target.label} has an address this device can't use.`,
    });
  }
  // A relay route is never plaintext with a pin (plain would mean a credential exchange), and
  // the relay may not aim this device at its own network (M6).
  if (relayed && (!encrypted || !publicRelayAddress(address))) {
    return yield* new ConnectionBlockedError({
      reason: "configuration",
      detail: `T3 Connect gave ${target.label} an address this device can't use.`,
    });
  }
  return encrypted ? ({ kind: "encrypted", address } as E2eRoute) : PLAIN;
});

/**
 * A relay-listed address this device will dial: https, no credentials, and not loopback,
 * private, link-local or unspecified in any spelling (the shared host checks, plus IPv6 forms
 * that start with `::` such as IPv4-compatible `::7f00:1`).
 */
function publicRelayAddress(address: string): boolean {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  const host = url.hostname;
  return (
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !host.endsWith("..") &&
    !isPrivateNetworkHost(host) &&
    !normalizeHostname(host).startsWith("::")
  );
}

/** The prepared connection of an encrypted route: requests use the pseudo-origin (§8.4). */
export function e2ePreparedConnection(
  entry: ConnectionCatalogEntry,
  address: string,
): PreparedConnection {
  return {
    environmentId: entry.target.environmentId,
    label: entry.target.label,
    httpBaseUrl: pseudoOrigin(entry.target.environmentId),
    displayBaseUrl: address,
    socketUrl: address,
    httpAuthorization: null,
    target: entry.target,
    e2e: true,
  };
}

// --- Session mode ---------------------------------------------------------------------------

/** How long session mode rests once its socket keeps failing while the login itself connects. */
export const SESSION_MODE_REST_MS = 10 * 60_000;
/** The server's limit on a login inside message 3 is larger; this leaves room for the rest. */
const MAX_SESSION_CREDENTIAL_BYTES = 3072;

/**
 * What this run knows about session mode, per environment. Memory only: what is kept across
 * runs is in the trust store, the server key it remembers and the user's choice to connect
 * without encryption.
 */
export function makeSessionModeMemory(clock: StreamClock) {
  const failures = new Map<string, { count: number; restUntil: number }>();
  // By environment, then by address: routes of one environment race, and one route's end must
  // not decide what another does (a changed key on one address stops only that one).
  const outcomes = new Map<string, Map<string, E2eOutcome>>();
  const addresses = new Map<string, string>();
  // A hostPort: chosen this run. null: taken back this run, whatever the store still holds.
  // `stamp` is the decision's number, so only the store write of the latest one settles it.
  const chosen = new Map<string, { readonly hostPort: string | null; readonly stamp: number }>();
  let stamps = 0;
  // Store writes and deletes of one environment's choice run one after another, in decision order.
  const storeTurns = new Map<string, Semaphore.Semaphore>();
  return {
    /** The address this environment's session-mode login was last prepared for. */
    reached(environmentId: string, address: string): void {
      addresses.set(environmentId, address);
    },
    address: (environmentId: string) => addresses.get(environmentId),
    /**
     * The user's choice to connect without encryption (`undefined`: taken back), held for this
     * run until the store has it (`settled` with the returned stamp). A store that could not
     * keep a choice never puts it out of reach, and one that could not delete it never brings
     * it back.
     */
    choose(environmentId: string, hostPort: string | undefined): number {
      stamps += 1;
      chosen.set(environmentId, { hostPort: hostPort ?? null, stamp: stamps });
      return stamps;
    },
    chosen: (environmentId: string) => chosen.get(environmentId)?.hostPort ?? undefined,
    /** The choice was taken back this run; a copy the store could not delete does not count. */
    cleared: (environmentId: string) => chosen.get(environmentId)?.hostPort === null,
    /** The store now holds the decision `stamp`; a later decision stays held. */
    settled(environmentId: string, stamp: number): void {
      if (chosen.get(environmentId)?.stamp === stamp) chosen.delete(environmentId);
    },
    /** Runs `effect`, a store write or delete of this environment's choice, after the earlier ones. */
    inStoreTurn<A, E, R>(environmentId: string, effect: Effect.Effect<A, E, R>) {
      let turn = storeTurns.get(environmentId);
      if (turn === undefined) {
        turn = Semaphore.makeUnsafe(1);
        storeTurns.set(environmentId, turn);
      }
      return turn.withPermits(1)(effect);
    },
    /**
     * The encrypted socket could not be made, and the same login then connected without it by
     * its user's choice. Once is a bad moment; from the second time in a row session mode
     * rests, so a path that cannot carry it costs one failed attempt per rest and not one per
     * reconnect.
     */
    failed(environmentId: string): void {
      const count = (failures.get(environmentId)?.count ?? 0) + 1;
      failures.set(environmentId, {
        count,
        restUntil: count >= 2 ? clock.now() + SESSION_MODE_REST_MS : 0,
      });
    },
    opened(environmentId: string): void {
      failures.delete(environmentId);
    },
    resting(environmentId: string): boolean {
      const failure = failures.get(environmentId);
      return failure !== undefined && clock.now() < failure.restUntil;
    },
    /**
     * A session-mode connection to `address` is being prepared: what the last one there did no
     * longer applies.
     */
    preparing(environmentId: string, address: string): void {
      outcomes.get(environmentId)?.delete(address);
    },
    /** How this environment's session-mode socket to `address` ended. */
    ended(environmentId: string, address: string, outcome: E2eOutcome): void {
      let byAddress = outcomes.get(environmentId);
      if (byAddress === undefined) {
        byAddress = new Map();
        outcomes.set(environmentId, byAddress);
      }
      byAddress.set(address, outcome);
    },
    /** What follows a session-mode connection to `address` that failed before it was usable. */
    next: (environmentId: string, address: string) =>
      afterSessionModeFailure(outcomes.get(environmentId)?.get(address)),
    forget(environmentId: string): void {
      failures.delete(environmentId);
      outcomes.delete(environmentId);
      addresses.delete(environmentId);
      chosen.delete(environmentId);
    },
  };
}

export type SessionModeMemory = ReturnType<typeof makeSessionModeMemory>;

/**
 * What the connection does after a session-mode socket ended this way before it was usable.
 * Connecting without encryption is only ever the user's choice (`SessionModePin`); without
 * one, anything but `stop` is an error that offers the choice.
 * - `stop`: the server answered with a key other than the one remembered (connecting in
 *   plaintext would hand the login to whoever answered), or refused the orchestration
 *   protocol (`protocol-incompatible`): on a first connection the carrier can say that, and
 *   plaintext would not change the protocol.
 * - `plaintext`: the login itself was refused, which says nothing about the encrypted path.
 * - `plaintext-counted`: anything else. The failure counts toward resting
 *   (`SessionModeMemory.failed`).
 */
export function afterSessionModeFailure(
  outcome: E2eOutcome | undefined,
): "stop" | "plaintext" | "plaintext-counted" {
  if (outcome?.state === "blocked") {
    if (outcome.reason === "identity-changed" || outcome.reason === "protocol-incompatible")
      return "stop";
    if (outcome.reason === "session-invalid") return "plaintext";
  }
  return "plaintext-counted";
}

const header = (headers: Readonly<Record<string, string>> | undefined, name: string) => {
  if (headers === undefined) return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) return value;
  }
  return undefined;
};

/** Makes the proof a session-mode login carries (`RemoteEnvironmentAuthorization`). */
export type SessionHandshakeProver = (input: {
  readonly url: string;
  readonly token: string;
  readonly handshake: string;
}) => Effect.Effect<string, ConnectionAttemptError>;

const DPOP_SCHEME = "DPoP ";
/** Room for the proof, which is made during the handshake. */
const SESSION_PROOF_BYTES = 1024;

/**
 * The login of a prepared plaintext connection as session mode carries it: its socket ticket,
 * or the access token of a platform that sends headers. The proof that connection made for its
 * `/ws` upgrade stays behind, and one that names the handshake takes its place: a proof the
 * other end could replay must never ride a socket whose other end is not yet known.
 */
function sessionLoginOf(
  plain: PreparedConnection,
  prove: SessionHandshakeProver,
): SessionModeLogin | undefined {
  let socket: URL;
  let route: ReturnType<typeof resolveOwnerE2eRoute>;
  try {
    socket = new URL(plain.socketUrl);
    route = resolveOwnerE2eRoute(plain.httpBaseUrl);
  } catch {
    return undefined;
  }
  if (route.kind !== "encrypted") return undefined;
  const authorization = header(plain.socketHeaders, "authorization");
  // The token the proof hashes. A login with neither is a cookie or a plain bearer token:
  // there is no key to prove, so nothing ties it to a handshake and it stays off this socket.
  const token =
    socket.searchParams.get("wsTicket") ??
    (authorization?.startsWith(DPOP_SCHEME)
      ? authorization.slice(DPOP_SCHEME.length).trim()
      : undefined);
  if (!token) return undefined;
  socket.searchParams.delete("dpop");
  const url = socket.pathname + socket.search;
  const size = url.length + (authorization?.length ?? 0) + SESSION_PROOF_BYTES;
  if (size > MAX_SESSION_CREDENTIAL_BYTES) return undefined;
  // The upgrade of the encrypted socket as the server sees it: what the proof names.
  const proofUrl = route.url.replace(/^ws/, "http");
  return {
    url,
    ...(authorization === undefined ? {} : { authorization }),
    prove: (handshake) => prove({ url: proofUrl, token, handshake }),
  };
}

/**
 * How session mode carries a route, on a client that can run the handshake. Undefined: the
 * route connects as it always has.
 * - `relay`: T3 Connect. It has no unencrypted form of its own (`sessionModeConnection`).
 * - `direct`: a LAN or tailnet address that signs in with the T3 Connect credential, as the
 *   routes learned over T3 Connect do. The server gives that login its owner rights only inside
 *   the encrypted socket, so the route uses it wherever the server has it.
 */
export const sessionModeRoute = (
  service: E2eClient["Service"],
  route: ConnectionRoute,
): "relay" | "direct" | undefined => {
  if (service.platform.primitives === undefined) return undefined;
  if (route.target._tag === "RelayConnectionTarget") return "relay";
  const profile = Option.getOrUndefined(route.profile);
  return route.target._tag === "BearerConnectionTarget" &&
    profile?._tag === "BearerConnectionProfile" &&
    profile.authorization === "t3-connect"
    ? "direct"
    : undefined;
};

/**
 * What this device holds about a route's encryption before it connects.
 * - `route`: how session mode carries it ({@link sessionModeRoute}); absent where it does not.
 * - `remembered`, on a direct route: this device has connected to the server encrypted before
 *   (it remembers the server's key, or its store cannot say). From then on the route is
 *   encrypted or an error, as T3 Connect always is.
 * - `chosenHostPort`: the address (`hostname:port`) its user chose to reach without encryption
 *   when the encrypted connection cannot be made. It is the one way to plaintext on such a
 *   route. A direct route's address is known before it connects, so there it is set only when
 *   the choice was made for that address.
 */
export interface SessionModePin {
  readonly route?: "relay" | "direct";
  readonly remembered?: true;
  readonly chosenHostPort?: string;
}

const NO_PIN: SessionModePin = {};

/** Reads a route's {@link SessionModePin}; a route session mode does not carry has none. */
export const sessionModePin = Effect.fn("clientRuntime.e2e.sessionModePin")(function* (
  service: E2eClient["Service"],
  route: ConnectionRoute,
) {
  const kind = sessionModeRoute(service, route);
  if (kind === undefined) return NO_PIN;
  const environmentId = route.target.environmentId;
  const trust = service.platform.trust;
  const [chosen, remembered] = yield* Effect.all(
    [
      service.sessionMode.cleared(environmentId)
        ? // Taken back, but the store kept its copy: try the delete again, and the copy loses.
          clearPlaintextChoice(service, environmentId).pipe(Effect.ignore, Effect.as(undefined))
        : Effect.tryPromise(() => trust.readPlaintextChoice(environmentId)).pipe(
            Effect.map((choice) => choice?.hostPort),
            Effect.orElseSucceed(() => undefined),
            Effect.map((stored) => stored ?? service.sessionMode.chosen(environmentId)),
          ),
      kind === "relay"
        ? Effect.succeed(false)
        : Effect.tryPromise(() => trust.readServerKey(environmentId)).pipe(
            Effect.map((key) => key !== undefined),
            // A store that cannot be read may hold a key, so it counts as holding one: the
            // encrypted socket reads it again and reports what is wrong.
            Effect.orElseSucceed(() => true),
          ),
    ],
    { concurrency: 2 },
  );
  const address = routeHttpBaseUrl(route);
  const chosenHostPort =
    kind === "direct" &&
    (address === null || chosen === undefined || chosen !== plaintextChoiceHostPort(address))
      ? undefined
      : chosen;
  return {
    route: kind,
    ...(remembered ? { remembered: true as const } : {}),
    ...(chosenHostPort === undefined ? {} : { chosenHostPort }),
  } satisfies SessionModePin;
});

/**
 * Takes back an environment's choice to connect without encryption, whatever address it was
 * made for. The decision holds for this run even when the store cannot delete its copy, and
 * the next connection tries that delete again.
 */
export const clearPlaintextChoice = (service: E2eClient["Service"], environmentId: string) =>
  service.sessionMode.inStoreTurn(
    environmentId,
    Effect.sync(() => service.sessionMode.choose(environmentId, undefined)).pipe(
      Effect.tap(() =>
        Effect.tryPromise(() => service.platform.trust.clearPlaintextChoice(environmentId)),
      ),
      Effect.tap((stamp) => Effect.sync(() => service.sessionMode.settled(environmentId, stamp))),
      Effect.asVoid,
    ),
  );

/**
 * Keeps the user's choice to connect `environmentId` without encryption at `hostPort`. It holds
 * for this run at once, and still holds when the store cannot keep it; a later decision (an
 * encrypted connection taking it back) is never overwritten by this write finishing late.
 */
export const rememberPlaintextChoice = (
  service: E2eClient["Service"],
  environmentId: string,
  choice: { readonly hostPort: string; readonly chosenAt: string },
) =>
  service.sessionMode.inStoreTurn(
    environmentId,
    Effect.sync(() => service.sessionMode.choose(environmentId, choice.hostPort)).pipe(
      Effect.tap(() =>
        Effect.tryPromise(() =>
          service.platform.trust.setPlaintextChoice(environmentId, { v: 1, ...choice }),
        ),
      ),
      Effect.tap((stamp) => Effect.sync(() => service.sessionMode.settled(environmentId, stamp))),
      Effect.asVoid,
    ),
  );

/** The `hostname:port` a choice to connect without encryption is bound to, if `address` has one. */
export const plaintextChoiceHostPort = (address: string) => {
  try {
    return canonicalHostPort(address);
  } catch {
    return undefined;
  }
};

/** The failure of a route that connects encrypted and cannot, with the choice left to its user. */
export const encryptedOnlyError = (label: string) =>
  new ConnectionTransientError({
    reason: "transport",
    detail: `Can't make an encrypted connection to ${label}. Something between this device and it may be interfering.`,
    plaintextOffer: true,
  });

/**
 * Session mode: end-to-end encryption for a client that has enrolled nothing. The route is
 * authorized exactly as before, and the login that authorization produced goes inside the
 * encrypted socket's handshake instead of onto a `/ws` upgrade. Returns that encrypted
 * connection, or `plain` to connect without it.
 *
 * On T3 Connect, where a third party carries the traffic, it is the only way to connect: first
 * use or not, whatever the descriptor says. Everything that could say otherwise (a descriptor
 * without `e2eSession`, a refused or cut socket, a refused login) reaches this device through
 * the carrier, so none of it decides. A socket that cannot be made fails with
 * {@link encryptedOnlyError}; `plain` comes back only for the address the user chose, and then
 * only as the fallback or while session mode rests.
 *
 * On a direct route that signs in with the T3 Connect credential (`pin.route` "direct") the
 * same holds once this device has connected to the server encrypted (`pin.remembered`). Before
 * that, the server's own descriptor decides: a server that offers `e2eSession` gets the
 * encrypted socket, and a socket that cannot be made connects as the route did before
 * (`plaintextFallback`). A route that ran encrypted never drops to plaintext by itself.
 *
 * Whom it trusts: the server key this device remembers, from an earlier connection or from the
 * Mac's pairing link (`rememberPairedServerKey`). With none, the first `ready` sets it, which
 * stops a carrier that reads, but not one that answers in the server's place on that first
 * connection. An enrolled device with require mode is the strict form.
 */
export const sessionModeConnection = Effect.fn("clientRuntime.e2e.sessionMode")(function* (
  service: E2eClient["Service"],
  plain: PreparedConnection,
  prove: SessionHandshakeProver | undefined,
  pin: SessionModePin,
  fallback = false,
) {
  const environmentId = plain.environmentId;
  if (plain.e2e === true || pin.route === undefined) return plain;
  const relayed = pin.route === "relay";
  // A direct route whose server this device has never reached encrypted, which may connect
  // without it as it always has.
  const firstUse = !relayed && pin.remembered !== true;
  if (firstUse && plain.descriptor?.capabilities.e2eSession !== true) return plain;
  service.sessionMode.reached(environmentId, plain.httpBaseUrl);
  const chosen =
    pin.chosenHostPort !== undefined &&
    pin.chosenHostPort === plaintextChoiceHostPort(plain.httpBaseUrl);
  const unencrypted: PreparedConnection = chosen ? { ...plain, plaintextChosen: true } : plain;
  const mayFallBack = chosen || firstUse;
  if (mayFallBack && (fallback || service.sessionMode.resting(environmentId))) return unencrypted;
  // A direct route's address is its own, saved or learned on a trusted session; only the
  // relay's comes from someone else (`publicRelayAddress`).
  const session =
    prove === undefined || (relayed && !publicRelayAddress(plain.httpBaseUrl))
      ? undefined
      : sessionLoginOf(plain, prove);
  // No login this socket can carry, or another environment already holds this one's
  // pseudo-origin label on this device.
  if (session === undefined || !service.sessions.connecting(environmentId)) {
    if (!mayFallBack) return yield* encryptedOnlyError(plain.label);
    return unencrypted;
  }
  service.sessionMode.preparing(environmentId, plain.httpBaseUrl);
  return {
    environmentId,
    label: plain.label,
    httpBaseUrl: pseudoOrigin(environmentId),
    displayBaseUrl: plain.httpBaseUrl,
    socketUrl: plain.httpBaseUrl,
    httpAuthorization: null,
    target: plain.target,
    ...(plain.descriptor === undefined ? {} : { descriptor: plain.descriptor }),
    e2e: true,
    session,
    plain: unencrypted,
    ...(chosen ? { plaintextChosen: true as const } : {}),
    ...(firstUse ? { plaintextFallback: true as const } : {}),
  } satisfies PreparedConnection;
});
