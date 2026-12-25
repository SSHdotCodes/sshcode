import {
  type ConnectionAttemptError,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
  type NetworkStatus,
  type SupervisorConnectionState,
  connectionRouteId,
  connectionRouteKind,
  connectionRouteLabel,
  connectionRoutes,
  ENCRYPTED_ONLY_LABEL,
  ENCRYPTED_ONLY_WAY_BACK,
} from "@t3tools/client-runtime/connection";
import { relayOfflineReasonMessage } from "@t3tools/client-runtime/relay";
import type { RelayEnvironmentStatusResponse } from "@t3tools/contracts/relay";
import * as Option from "effect/Option";

export interface ConnectionRouteDiagnosis {
  readonly routeId: string;
  readonly label: string;
  readonly reason:
    | "pending"
    | "trying"
    | "lan-unreachable"
    | "tailscale-unreachable"
    | "vpn-unreachable"
    | "sign-in"
    | "relay-unreachable"
    | "mac-offline"
    | "authentication"
    | "encrypted-only"
    | "unavailable";
  readonly summary: string;
  readonly nextStep: string | null;
  readonly detail: string | null;
  readonly traceId: string | null;
}

/** The computer a diagnosis is about, as far as this phone knows it. */
export interface DiagnosedComputer {
  readonly name: string;
  /**
   * Whether it accepted only encrypted connections when this phone was last connected. A refusal
   * never gives that as its reason, so it is told from this.
   */
  readonly encryptedOnly?: boolean | undefined;
}

function signsInWithT3Connect(route: ConnectionRoute): boolean {
  const profile = Option.getOrUndefined(route.profile);
  return profile?._tag === "BearerConnectionProfile" && profile.authorization === "t3-connect";
}

export function diagnoseConnectionRoute(input: {
  readonly computer: DiagnosedComputer;
  readonly route: ConnectionRoute;
  readonly failure: ConnectionAttemptError | null;
  readonly trying: boolean;
  readonly relayStatus: RelayEnvironmentStatusResponse | null;
}): ConnectionRouteDiagnosis {
  const { route, failure, relayStatus } = input;
  const { name, encryptedOnly } = input.computer;
  const base = {
    routeId: connectionRouteId(route.target),
    label: connectionRouteLabel(route),
    detail: failure?.detail ?? null,
    traceId: failure?.traceId ?? null,
  };
  const kind = connectionRouteKind(route);
  if (
    failure?.reason === "authentication" &&
    (failure.source === "cloud-session" ||
      (failure.relayCode === "auth_invalid" &&
        (failure.relayReason === "missing_bearer" || failure.relayReason === "invalid_bearer")))
  ) {
    return {
      ...base,
      reason: "sign-in",
      summary: "T3 Connect needs you to sign in",
      nextStep: "Sign in to T3 Connect again in Settings.",
    };
  }
  if (
    (kind === "relay" && failure?.source === "relay" && failure?.relayCode === undefined) ||
    failure?.source === "cloud-session"
  ) {
    return {
      ...base,
      reason: "relay-unreachable",
      summary: "This iPhone can’t reach T3 Connect",
      nextStep: "Check your internet connection and allow cellular data for SSHCode, then retry.",
    };
  }
  if (
    kind === "relay" &&
    relayStatus?.status === "offline" &&
    failure?._tag !== "ConnectionBlockedError"
  ) {
    return {
      ...base,
      reason: "mac-offline",
      summary: `T3 Connect last reported ${name} offline`,
      nextStep: `Check that ${name} is on and SSHCode is running there, with T3 Connect turned on.`,
      detail:
        [
          ...new Set(
            [relayOfflineReasonMessage(relayStatus), relayStatus.error, base.detail].filter(
              Boolean,
            ),
          ),
        ].join(" ") || null,
      traceId: base.traceId ?? relayStatus.traceId ?? null,
    };
  }
  if (failure === null) {
    return {
      ...base,
      reason: input.trying ? "trying" : "pending",
      summary: input.trying ? "Trying this route…" : "Not tried yet",
      nextStep: null,
    };
  }
  if (failure._tag === "ConnectionBlockedError") {
    // The computer itself refused this phone's T3 Connect sign-in. A route paired by link has a
    // sign-in of its own, which a new link renews whatever the switch says.
    const refused =
      failure.reason === "authentication" &&
      failure.source === undefined &&
      (kind === "relay" || signsInWithT3Connect(route));
    if (refused && encryptedOnly === true) {
      return {
        ...base,
        reason: "encrypted-only",
        summary: `${name} doesn’t know this phone`,
        nextStep: null,
      };
    }
    return {
      ...base,
      reason: failure.reason === "authentication" ? "authentication" : "unavailable",
      summary:
        failure.reason === "authentication"
          ? "This iPhone could not be authorized"
          : "This route could not connect",
      nextStep:
        failure.reason === "authentication"
          ? refused && encryptedOnly === undefined
            ? `Check the error below, then reconnect. If it stays, “${ENCRYPTED_ONLY_LABEL}” may be on for ${name}. ${ENCRYPTED_ONLY_WAY_BACK}`
            : "Check the error below, then reconnect."
          : failure.reason === "unsupported"
            ? `Update SSHCode on ${name} and this iPhone.`
            : "Check this route in Settings on your Mac, then reconnect.",
    };
  }
  // A response from the computer or relay is not evidence of a missing Wi-Fi or VPN.
  const unreachable = ["network", "timeout", "transport", "endpoint-unavailable"].includes(
    failure.reason,
  );
  if (failure.source === undefined && unreachable) {
    if (kind === "lan") {
      return {
        ...base,
        reason: "lan-unreachable",
        summary: `${name} didn’t answer on the LAN route`,
        nextStep:
          "It may be asleep, on another Wi-Fi network, or its port may be blocked. Check SSHCode there, or try another route.",
      };
    }
    if (kind === "tailnet") {
      return {
        ...base,
        reason: "tailscale-unreachable",
        summary: `${name} didn’t answer on the Tailscale route`,
        nextStep:
          "It may be asleep, Tailscale may be off on either device, or its port may be blocked. Check both devices, or try T3 Connect.",
      };
    }
    if (kind === "vpn") {
      return {
        ...base,
        reason: "vpn-unreachable",
        summary: `${name}’s ${base.label === "Tailscale" ? "Tailscale" : "VPN"} address is unreachable`,
        nextStep:
          "It may be asleep, either device may be off the VPN, or its port may be blocked. Check both devices, or try another route.",
      };
    }
  }
  return {
    ...base,
    reason: "unavailable",
    summary: kind === "relay" ? "T3 Connect could not connect" : "This route could not connect",
    nextStep:
      kind === "relay"
        ? `Check the error below. Then check that SSHCode is running on ${name}, with T3 Connect turned on.`
        : `Make sure SSHCode is running on ${name}, then reconnect.`,
  };
}

export function connectionDoctorPresentation(input: {
  readonly computer: DiagnosedComputer;
  readonly entry: ConnectionCatalogEntry;
  readonly state: SupervisorConnectionState;
  readonly network: NetworkStatus;
  readonly relayStatus: RelayEnvironmentStatusResponse | null;
}) {
  const { phase } = input.state;
  if (!input.entry.enabled || phase === "connected") return null;
  const offline = input.network === "offline";
  const { name } = input.computer;
  const routes = connectionRoutes(input.entry).map((route) =>
    diagnoseConnectionRoute({
      computer: input.computer,
      route,
      failure: input.state.routeFailures.get(connectionRouteId(route.target)) ?? null,
      trying: !offline && input.state.activeRouteId === connectionRouteId(route.target),
      relayStatus: input.relayStatus,
    }),
  );
  if (offline) {
    return {
      summary: "No internet connection on this iPhone",
      nextStep: "Turn on cellular data or connect to Wi-Fi, then retry.",
      routes,
    };
  }
  // The same for every route, so it is said once.
  if (routes.some((route) => route.reason === "encrypted-only")) {
    return {
      summary: `${name} only allows encrypted connections`,
      nextStep: `It doesn’t know this phone. ${ENCRYPTED_ONLY_WAY_BACK}`,
      routes,
    };
  }
  return {
    summary: `Can’t reach ${name}`,
    nextStep: "Routes are tried automatically. Check the last result for each route below.",
    routes,
  };
}

export function connectionDetailsPresentation(input: {
  readonly entry: ConnectionCatalogEntry;
  readonly state: SupervisorConnectionState;
}) {
  const { state } = input;
  const stages = {
    preparing: "Preparing connection",
    opening: "Opening connection",
    synchronizing: "Loading initial configuration",
  };
  const phases = {
    available: "Disconnected",
    connected: "Connected",
    connecting: "Connecting",
    backoff: "Waiting to retry",
    offline: "Device reports offline",
    blocked: "Connection needs attention",
  };
  const active = connectionRoutes(input.entry).find(
    (route) => connectionRouteId(route.target) === state.activeRouteId,
  );
  return {
    stage: state.stage === null ? phases[state.phase] : stages[state.stage],
    activeRoute: active === undefined ? null : connectionRouteLabel(active),
    retryAt: state.retryAt,
  };
}
