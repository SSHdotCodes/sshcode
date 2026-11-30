import { pseudoOrigin } from "@t3tools/shared/e2e/client/pseudoOrigin";
import { isPrivateNetworkHost, normalizeHostname } from "@t3tools/shared/hostClassification";
import {
  resolveOwnerE2eRoute,
  type E2eClientOptions,
  type E2eWireSocket,
} from "@t3tools/shared/e2e/client/socket";
import { ClientTrustError, type ClientTrustStore } from "@t3tools/shared/e2e/client/trustStore";
import type { NoisePrimitives } from "@t3tools/shared/e2e/primitives";
import type { StreamClock, StreamTextCodec } from "@t3tools/shared/e2e/streams";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import {
  ConnectionBlockedError,
  ConnectionTransientError,
  type ConnectionAttemptError,
  type PreparedConnection,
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
 * route; one without a pin still connects as today (the switch is a later piece).
 */
export class E2eClient extends Context.Service<
  E2eClient,
  {
    readonly platform: E2ePlatform;
    readonly clock: StreamClock;
    readonly sessions: E2eSessionRegistry;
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
