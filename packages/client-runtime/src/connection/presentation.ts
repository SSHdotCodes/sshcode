import type { ServerConfig } from "@t3tools/contracts";
import * as Option from "effect/Option";

import type { ConnectionCatalogEntry } from "./catalog.ts";
import {
  type ConnectionEncryption,
  type ConnectionTarget,
  isIdentityRefusal,
  type SupervisorConnectionState,
} from "./model.ts";
import { connectionRouteId, connectionRoutes, routeHttpBaseUrl } from "./routes.ts";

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
): "connecting" | "reconnecting" | "offline" | null {
  if (phase === "connecting" || phase === "reconnecting") return phase;
  if (phase === "offline" || phase === "available" || phase === "error" || phase === "unsupported")
    return "offline";
  return null;
}

export function connectionWorkLabel(status: "connecting" | "reconnecting" | "offline"): string {
  return status === "connecting"
    ? "Connecting"
    : status === "reconnecting"
      ? "Reconnecting"
      : "Offline";
}

export interface EnvironmentConnectionPresentation {
  readonly phase: EnvironmentConnectionPhase;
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
}

export interface EnvironmentPresentation {
  readonly entry: ConnectionCatalogEntry;
  readonly connection: EnvironmentConnectionPresentation;
  readonly serverConfig: ServerConfig | null;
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
        ...plaintextOffer,
      };
    case "connected": {
      const refusal = [...state.routeFailures.values()].find(isIdentityRefusal);
      return {
        phase: "connected",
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
      return "Connected";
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
