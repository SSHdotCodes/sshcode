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
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  type ConnectionAttemptError,
  type ConnectionTarget,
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
  readonly textCodec?: StreamTextCodec;
  /** Defaults to `performance.now()` and `setTimeout`. */
  readonly clock?: StreamClock;
}

/**
 * Encrypted connections for this client. Absent, every connection is exactly today's. Present,
 * an environment with a stored pin is reached only through `/api/e2e/ws` on a non-loopback
 * route. One without a pin connects with its login as today, and on T3 Connect carries that
 * login inside the encrypted socket when the server takes it (`sessionModeConnection`).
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
    // Discovery refreshes on its own schedule; the next attempt reads it again.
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
 * What this run has learned about session mode, per environment. Memory only: what is kept
 * across runs is in the trust store, the server key it remembers and the user's choice to
 * connect without encryption.
 */
export function makeSessionModeMemory(clock: StreamClock) {
  const offered = new Map<string, boolean>();
  const failures = new Map<string, { count: number; restUntil: number }>();
  const outcomes = new Map<string, E2eOutcome>();
  const addresses = new Map<string, string>();
  const chosen = new Map<string, string>();
  return {
    /** The T3 Connect address this environment's login was last prepared for. */
    reached(environmentId: string, address: string): void {
      addresses.set(environmentId, address);
    },
    address: (environmentId: string) => addresses.get(environmentId),
    /**
     * The user's choice to connect without encryption, for a store that could not keep it: it
     * then holds for this run, so a broken store never leaves the choice out of reach.
     */
    choose(environmentId: string, hostPort: string | undefined): void {
      if (hostPort === undefined) chosen.delete(environmentId);
      else chosen.set(environmentId, hostPort);
    },
    chosen: (environmentId: string) => chosen.get(environmentId),
    /** A descriptor or `ServerConfig` just read from the environment. */
    learn(
      environmentId: string,
      descriptor: Pick<ExecutionEnvironmentDescriptor, "capabilities">,
    ): void {
      offered.set(environmentId, descriptor.capabilities.e2eSession === true);
    },
    /** Whether the server takes a login on the encrypted socket; undefined when not yet read. */
    offered: (environmentId: string) => offered.get(environmentId),
    /**
     * The encrypted socket could not be made, and the same login then connected without it.
     * Once is a bad moment; from the second time in a row session mode rests, so a path that
     * cannot carry it costs one failed attempt per rest and not one per reconnect.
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
    /** A session-mode connection is being prepared: what the last one did no longer applies. */
    preparing(environmentId: string): void {
      outcomes.delete(environmentId);
    },
    /** How this environment's session-mode socket ended. */
    ended(environmentId: string, outcome: E2eOutcome): void {
      outcomes.set(environmentId, outcome);
    },
    /** What follows a session-mode connection that failed before it was usable. */
    next: (environmentId: string) => afterSessionModeFailure(outcomes.get(environmentId)),
    forget(environmentId: string): void {
      offered.delete(environmentId);
      failures.delete(environmentId);
      outcomes.delete(environmentId);
      addresses.delete(environmentId);
      chosen.delete(environmentId);
    },
  };
}

export type SessionModeMemory = ReturnType<typeof makeSessionModeMemory>;

/**
 * What the connection does after a session-mode socket ended this way before it was usable,
 * when it may connect without encryption at all: on a first use, before any key is remembered,
 * or by its user's choice (`SessionModePin`). A remembered key with no such choice never does.
 * - `stop`: the server answered with a key other than the one remembered. Connecting in
 *   plaintext here would hand the login to whoever answered.
 * - `plaintext`: the login itself was refused, which says nothing about the encrypted path.
 * - `plaintext-counted`: anything else. The login connects as it did before session mode, and
 *   the failure counts toward resting (`SessionModeMemory.failed`).
 */
export function afterSessionModeFailure(
  outcome: E2eOutcome | undefined,
): "stop" | "plaintext" | "plaintext-counted" {
  if (outcome?.state === "blocked") {
    if (outcome.reason === "identity-changed") return "stop";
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
 * What this device holds about a T3 Connect environment's encryption before it connects.
 * - `remembered`: an earlier connection was encrypted and its server key is kept. From then on
 *   the route has no unencrypted form of its own, whatever a descriptor, a failed socket or a
 *   refused login says: all of those reach this device through the carrier.
 * - `chosenHostPort`: the address (`hostname:port`) its user chose to reach without encryption
 *   when the encrypted connection cannot be made. It is the one way past `remembered`.
 */
export interface SessionModePin {
  readonly remembered: boolean;
  readonly chosenHostPort?: string;
}

const NO_PIN: SessionModePin = { remembered: false };

/** Reads an environment's {@link SessionModePin}; a route T3 Connect does not carry has none. */
export const sessionModePin = Effect.fn("clientRuntime.e2e.sessionModePin")(function* (
  service: E2eClient["Service"],
  target: ConnectionTarget,
) {
  if (target._tag !== "RelayConnectionTarget" || service.platform.primitives === undefined) {
    return NO_PIN;
  }
  const environmentId = target.environmentId;
  const trust = service.platform.trust;
  const [remembered, stored] = yield* Effect.all(
    [
      // A store that cannot be read may hold a key, so it counts as holding one: the encrypted
      // socket reads it again and reports what is wrong, and nothing connects unencrypted
      // meanwhile.
      Effect.tryPromise(() => trust.readServerKey(environmentId)).pipe(
        Effect.map((key) => key !== undefined),
        Effect.orElseSucceed(() => true),
      ),
      Effect.tryPromise(() => trust.readPlaintextChoice(environmentId)).pipe(
        Effect.map((choice) => choice?.hostPort),
        Effect.orElseSucceed(() => undefined),
      ),
    ],
    { concurrency: 2 },
  );
  if (!remembered) return NO_PIN;
  const chosenHostPort = stored ?? service.sessionMode.chosen(environmentId);
  return chosenHostPort === undefined ? { remembered } : { remembered, chosenHostPort };
});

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
 * It applies to T3 Connect, where a third party carries the traffic. Before this device has
 * connected encrypted (`pin.remembered` false) it is opportunistic: used when the server's
 * descriptor offers it, and a socket that cannot be made connects as before (the driver's
 * retry asks with `fallback`). Once a key is remembered, the route is encrypted or it fails
 * with {@link encryptedOnlyError}; `plain` comes back only for the address the user chose, and
 * then only as the fallback or while session mode rests.
 *
 * This is trust on first use through the carrier: it stops a carrier that reads, and after the
 * first connection one that tries to move the client to plaintext, not one that answers in the
 * server's place on that first connection. An enrolled device with require mode is the strict
 * form.
 */
export const sessionModeConnection = Effect.fn("clientRuntime.e2e.sessionMode")(function* (
  service: E2eClient["Service"],
  plain: PreparedConnection,
  prove: SessionHandshakeProver | undefined,
  pin: SessionModePin,
  fallback = false,
) {
  const environmentId = plain.environmentId;
  if (plain.target._tag !== "RelayConnectionTarget" || plain.e2e === true) return plain;
  if (service.platform.primitives === undefined) return plain;
  service.sessionMode.reached(environmentId, plain.httpBaseUrl);
  if (plain.descriptor !== undefined) service.sessionMode.learn(environmentId, plain.descriptor);
  const chosen =
    pin.chosenHostPort !== undefined &&
    pin.chosenHostPort === plaintextChoiceHostPort(plain.httpBaseUrl);
  const unencrypted: PreparedConnection = chosen ? { ...plain, plaintextChosen: true } : plain;
  // Without a remembered key the descriptor decides, and a server that does not offer session
  // mode connects at once. With one, nothing the carrier delivers decides.
  if (!pin.remembered) {
    if (fallback || service.sessionMode.offered(environmentId) !== true) return unencrypted;
  } else if (fallback && chosen) {
    return unencrypted;
  }
  if ((!pin.remembered || chosen) && service.sessionMode.resting(environmentId)) {
    return unencrypted;
  }
  const session =
    prove === undefined || !publicRelayAddress(plain.httpBaseUrl)
      ? undefined
      : sessionLoginOf(plain, prove);
  // No login this socket can carry, or another environment already holds this one's
  // pseudo-origin label on this device.
  if (session === undefined || !service.sessions.connecting(environmentId)) {
    if (pin.remembered && !chosen) return yield* encryptedOnlyError(plain.label);
    return unencrypted;
  }
  service.sessionMode.preparing(environmentId);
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
    ...(pin.remembered ? { keyRemembered: true as const } : {}),
    ...(chosen ? { plaintextChosen: true as const } : {}),
  } satisfies PreparedConnection;
});
