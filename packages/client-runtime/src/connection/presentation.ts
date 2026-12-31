import type { ServerConfig } from "@t3tools/contracts";
import * as Option from "effect/Option";

import type { ConnectionCatalogEntry } from "./catalog.ts";
import { isRelayOutageError } from "./errors.ts";
import {
  type ConnectionEncryption,
  type ConnectionTarget,
  isIdentityRefusal,
  plainConnection,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "./model.ts";
import { connectionRouteId, connectionRoutes, routeEntry, routeHttpBaseUrl } from "./routes.ts";
import { RELAY_OUTAGE_DIRECT_HINT, RELAY_UNAVAILABLE_TITLE } from "../relay/errorPresentation.ts";

export type EnvironmentConnectionPhase =
  | "available"
  | "offline"
  | "connecting"
  | "reconnecting"
  | "connected"
  | "error"
  | "unsupported";

/** Show connection state in place of cached active work until the session returns. */
export function connectionWorkStatus(
  phase: EnvironmentConnectionPhase | undefined,
  checking: boolean,
): "checking" | "connecting" | "reconnecting" | "offline" | null;
export function connectionWorkStatus(
  phase: EnvironmentConnectionPhase | undefined,
): "connecting" | "reconnecting" | "offline" | null;
export function connectionWorkStatus(
  phase: EnvironmentConnectionPhase | undefined,
  checking = false,
): "checking" | "connecting" | "reconnecting" | "offline" | null {
  if (phase === "connected" && checking) return "checking";
  if (phase === "connecting" || phase === "reconnecting") return phase;
  if (phase === "offline" || phase === "available" || phase === "error" || phase === "unsupported")
    return "offline";
  return null;
}

export const CHECKING_CONNECTION = "Checking connection…";

export function connectionWorkLabel(
  status: "checking" | "connecting" | "reconnecting" | "offline",
): string {
  if (status === "checking") return CHECKING_CONNECTION;
  return status === "connecting"
    ? "Connecting"
    : status === "reconnecting"
      ? "Reconnecting"
      : "Offline";
}

/**
 * `reconnecting` retries on its own, `offline` keeps cached content readable until the
 * network or a manual reconnect brings it back, and `failed` waits for the owner.
 */
export type ConnectionRecoveryKind = "reconnecting" | "offline" | "failed";

/** What a chat or environment pane says while its environment is not live. */
export interface ConnectionRecovery {
  readonly kind: ConnectionRecoveryKind;
  /** The one cause, as the notice's headline. */
  readonly title: string;
  /** Label for the surface's retry callback; null when the next step is waiting or outside the app. */
  readonly action: "Try again" | "Reconnect" | null;
  /** The raw failure or update guidance, for a secondary line or an existing disclosure. */
  readonly detail: string | null;
}

/** For a link to a chat on a computer this app has no connection to. */
export const UNKNOWN_COMPUTER = {
  title: "This chat is on a computer that isn't connected here",
  detail: "Add the computer to open the chat.",
  action: "Open Connections",
};

/**
 * Shared words for web and mobile connection notices, so a reconnect, an offline
 * device, and a stopped connection read the same on every surface.
 */
export function connectionRecovery(
  connection: Pick<EnvironmentConnectionPresentation, "phase" | "error" | "relayOutage">,
  environmentLabel: string,
): ConnectionRecovery | null {
  switch (connection.phase) {
    case "connected":
      return null;
    case "connecting":
    case "reconnecting":
      if (connection.relayOutage === true) {
        return {
          kind: "reconnecting",
          title: RELAY_UNAVAILABLE_TITLE,
          action: "Try again",
          detail:
            connection.error === null
              ? RELAY_OUTAGE_DIRECT_HINT
              : `${RELAY_OUTAGE_DIRECT_HINT} ${connection.error}`,
        };
      }
      return connection.error === null
        ? {
            kind: "reconnecting",
            title: `Reconnecting to ${environmentLabel}…`,
            action: null,
            detail: null,
          }
        : {
            kind: "reconnecting",
            title: `Can't reach ${environmentLabel}. Retrying…`,
            action: "Try again",
            detail: connection.error,
          };
    case "offline":
      // A manual retry ignores the device's offline signal, which can be wrong on VPNs.
      return { kind: "offline", title: "You're offline", action: "Try again", detail: null };
    case "available":
      return {
        kind: "offline",
        title: `${environmentLabel} is disconnected`,
        action: "Reconnect",
        detail: null,
      };
    case "error":
      return {
        kind: "failed",
        title: `Can't connect to ${environmentLabel}`,
        action: "Reconnect",
        detail: connection.error,
      };
    case "unsupported":
      return {
        kind: "failed",
        title: `Update needed to connect to ${environmentLabel}`,
        action: null,
        detail: connection.error,
      };
  }
}

export interface EnvironmentConnectionPresentation {
  readonly phase: EnvironmentConnectionPhase;
  readonly checking?: true;
  readonly error: string | null;
  readonly traceId: string | null;
  /**
   * Whether a live connection that a third party carries is encrypted end to end
   * ({@link connectionEncryptionText}). Absent while not connected and on other routes.
   */
  readonly encryption?: ConnectionEncryption;
  /**
   * The encrypted connection could not be made and nothing connected in its place: the user
   * may be offered `connectWithoutEncryption` (`state/connections.ts`).
   */
  readonly plaintextOffer?: true;
  /**
   * Connected over one route while another answered with a different identity: that refusal's
   * words, kept on show until the route connects or is removed.
   */
  readonly identityWarning?: string;
  /**
   * T3 Connect itself is not answering (504, 5xx, timeout, or unreachable) and no direct route
   * answered. Lets recovery copy tell the user that home Wi-Fi and Tailscale still work.
   */
  readonly relayOutage?: true;
}

export interface EnvironmentPresentation {
  readonly entry: ConnectionCatalogEntry;
  readonly connection: EnvironmentConnectionPresentation;
  /** True once this environment has connected at least once in this runtime. */
  readonly hasConnected?: true;
  readonly serverConfig: ServerConfig | null;
}

/**
 * A computer that did not answer, retried or not. It can stay that way for hours, so what is
 * gathered from every computer goes on without it.
 */
export function isOutOfReach(
  connection: Pick<EnvironmentConnectionPresentation, "phase" | "error">,
): boolean {
  return connection.phase !== "connected" && connection.error !== null;
}

export function presentConnectionState(
  state: SupervisorConnectionState,
): EnvironmentConnectionPresentation {
  const plaintextOffer =
    state.lastFailure?.plaintextOffer === true ? { plaintextOffer: true as const } : {};
  // A route that answered with a different identity reads as the single-route refusal does,
  // even while other routes are still being retried.
  if (
    (state.phase === "connecting" || state.phase === "backoff") &&
    isIdentityRefusal(state.lastFailure)
  ) {
    return {
      phase: "error",
      error: state.lastFailure.message,
      traceId: state.lastFailure.traceId ?? null,
      ...plaintextOffer,
    };
  }
  switch (state.phase) {
    case "available":
      return { phase: "available", error: null, traceId: null };
    case "offline":
      return { phase: "offline", error: null, traceId: null };
    case "connecting":
      return {
        phase: state.attempt <= 1 && state.lastFailure === null ? "connecting" : "reconnecting",
        error: state.lastFailure?.message ?? null,
        traceId: state.lastFailure?.traceId ?? null,
        ...(isRelayOutageError(state.lastFailure) ? { relayOutage: true as const } : {}),
        ...plaintextOffer,
      };
    case "connected": {
      const refusal = [...state.routeFailures.values()].find(isIdentityRefusal);
      return {
        phase: "connected",
        ...(state.checking ? { checking: true } : {}),
        error: null,
        traceId: null,
        ...(state.encryption === undefined ? {} : { encryption: state.encryption }),
        ...(refusal === undefined ? {} : { identityWarning: refusal.message }),
      };
    }
    case "backoff":
      return {
        phase: "reconnecting",
        error: state.lastFailure?.message ?? null,
        traceId: state.lastFailure?.traceId ?? null,
        ...(isRelayOutageError(state.lastFailure) ? { relayOutage: true as const } : {}),
        ...plaintextOffer,
      };
    case "blocked":
      return {
        phase: state.lastFailure?.reason === "unsupported" ? "unsupported" : "error",
        error: state.lastFailure?.message ?? null,
        traceId: state.lastFailure?.traceId ?? null,
        ...plaintextOffer,
      };
  }
}

/**
 * What owner-only actions (saving or releasing a key, adding this phone) a live connection's UI
 * offers. The server checks every such action itself; this only picks what to show.
 * - `owner`: the live connection said it has owner rights.
 * - `t3-connect`: a T3 Connect login the live connection has not called owner. A phone gets
 *   owner rights by adding its key on the Mac.
 * - `not-owner`: another login the live connection said has no owner rights.
 * - `unknown`: no live answer: not connected, or a server from before the flag.
 */
export type ConnectionOwnerAccess = "owner" | "t3-connect" | "not-owner" | "unknown";

/**
 * Reads the flag from the live session's own config, never a cached one: each connection gets
 * its own answer, and a cache may hold another connection's or an older server's.
 */
export function connectionOwnerAccess(
  liveConfig: Pick<ServerConfig, "environment"> | null,
  prepared: PreparedConnection | null,
): ConnectionOwnerAccess {
  const flag = liveConfig?.environment.capabilities.directOwnerConnection;
  if (flag === true) return "owner";
  // T3 Connect signs in with a DPoP access token; in session mode that login is the plain one.
  if (prepared !== null && plainConnection(prepared).httpAuthorization?._tag === "Dpop") {
    return "t3-connect";
  }
  return flag === false ? "not-owner" : "unknown";
}

/** The words for a live connection's encryption; null where the question does not come up. */
export function connectionEncryptionText(
  connection: Pick<EnvironmentConnectionPresentation, "encryption">,
): "Encrypted" | "Not encrypted" | null {
  if (connection.encryption === undefined) return null;
  return connection.encryption === "end-to-end" ? "Encrypted" : "Not encrypted";
}

export function connectionStatusText(connection: EnvironmentConnectionPresentation): string {
  switch (connection.phase) {
    case "available":
      return "Available";
    case "offline":
      return "Offline";
    case "connecting":
      return "Connecting...";
    case "reconnecting":
      return connection.error
        ? `Failed to connect. Reconnecting... Reason: ${connection.error}`
        : "Reconnecting...";
    case "connected":
      return connection.checking ? CHECKING_CONNECTION : "Connected";
    case "unsupported":
      return "Client not supported";
    case "error":
      return connection.error
        ? `Connection failed. Reason: ${connection.error}`
        : "Connection failed";
  }
}

export function connectionStatusTitle(connection: EnvironmentConnectionPresentation): string {
  if (connection.phase === "reconnecting" && connection.error) {
    return "Failed to connect. Reconnecting...";
  }
  return connectionStatusText({ ...connection, error: null });
}

export function presentEnvironmentConnection(
  state: SupervisorConnectionState,
): EnvironmentConnectionPresentation {
  return presentConnectionState(state);
}

/**
 * Prefer T3 Connect so hosted agents can reach the server. Otherwise use the connected
 * route, then the first route with an address. SSH forwards have no stable address.
 */
export function environmentMcpUrl(input: {
  readonly entry: ConnectionCatalogEntry;
  readonly relayHttpBaseUrl?: string | undefined;
  readonly connectedTarget?: ConnectionTarget | null | undefined;
}): string | null {
  const relayMcpUrl = input.relayHttpBaseUrl ? mcpUrlFromBase(input.relayHttpBaseUrl) : null;
  if (relayMcpUrl !== null) return relayMcpUrl;
  const connectedRouteId = input.connectedTarget ? connectionRouteId(input.connectedTarget) : null;
  const routes = connectionRoutes(input.entry);
  const connectedRoute = routes.find(
    (route) => connectionRouteId(route.target) === connectedRouteId,
  );
  for (const route of connectedRoute ? [connectedRoute, ...routes] : routes) {
    const httpBaseUrl = routeHttpBaseUrl(route);
    const mcpUrl = httpBaseUrl === null ? null : mcpUrlFromBase(httpBaseUrl);
    if (mcpUrl !== null) return mcpUrl;
  }
  return null;
}

function mcpUrlFromBase(httpBaseUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(httpBaseUrl);
  } catch {
    return null;
  }
  url.pathname = "/mcp";
  url.search = "";
  url.hash = "";
  return url.toString();
}

export function connectionCatalogDisplayUrl(entry: ConnectionCatalogEntry): string | null {
  switch (entry.target._tag) {
    case "PrimaryConnectionTarget":
      return entry.target.httpBaseUrl;
    case "RelayConnectionTarget":
      return null;
    case "BearerConnectionTarget":
      return Option.isSome(entry.profile) && entry.profile.value._tag === "BearerConnectionProfile"
        ? entry.profile.value.httpBaseUrl
        : null;
    case "SshConnectionTarget":
      return Option.isSome(entry.profile) && entry.profile.value._tag === "SshConnectionProfile"
        ? `${entry.profile.value.target.username}@${entry.profile.value.target.hostname}`
        : null;
  }
}

/**
 * The address a connection header shows: the route in use, or the preferred route while
 * none is. T3 Connect has no address of its own, and no other route stands in for it.
 * Credentials, queries and fragments in a saved URL are never shown.
 */
export function routeInUseDisplayUrl(
  entry: ConnectionCatalogEntry,
  activeTarget: ConnectionTarget | null,
): string | null {
  if (activeTarget?._tag === "RelayConnectionTarget") return null;
  const routes = connectionRoutes(entry);
  const activeId = activeTarget === null ? null : connectionRouteId(activeTarget);
  const route =
    routes.find((candidate) => connectionRouteId(candidate.target) === activeId) ?? routes[0]!;
  const address = connectionCatalogDisplayUrl(routeEntry(entry, route));
  if (address === null || route.target._tag === "SshConnectionTarget") return address;
  try {
    const url = new URL(address);
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return null;
  }
}
