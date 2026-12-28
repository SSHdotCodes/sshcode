import type { DpopFailureReason } from "@t3tools/contracts";
import type { RelayEnvironmentStatusResponse, RelayProtectedError } from "@t3tools/contracts/relay";

export const DPOP_CLOCK_HINT =
  "Check that both devices set their date and time automatically, then try again.";

/** Older servers omit the DPoP category, but newer servers can also omit it for
 * a credential failure that happens after proof verification. */
export const DPOP_UNKNOWN_HINT =
  "Try again. If it still fails, check that both devices set their date and time automatically.";

export const DPOP_RETRY_HINT =
  "Try again. If it keeps failing, copy the trace ID when you report it.";

function dpopFailureHint(reason: DpopFailureReason | undefined): string {
  if (reason === "time_window") return DPOP_CLOCK_HINT;
  if (reason === undefined) return DPOP_UNKNOWN_HINT;
  return DPOP_RETRY_HINT;
}

export function dpopFailureMessage(message: string, reason: DpopFailureReason | undefined): string {
  return `${message} ${dpopFailureHint(reason)}`;
}

export function relayProtectedErrorMessage(error: RelayProtectedError): string {
  switch (error._tag) {
    case "RelayAuthInvalidError":
      switch (error.reason) {
        case "missing_bearer":
        case "invalid_bearer":
          return "Your T3 Connect sign-in is no longer valid. Sign in again.";
        case "invalid_dpop":
          return dpopFailureMessage(
            "T3 Connect did not accept this device's sign-in.",
            error.dpopFailureReason,
          );
        case "not_authorized":
          return "Your T3 Connect account is not allowed to do this.";
      }
    case "RelayEnvironmentLinkProofExpiredError":
      return "Linking this computer took too long. Try again.";
    case "RelayEnvironmentLinkProofInvalidError":
      return "T3 Connect could not confirm this computer. Link it again on that computer.";
    case "RelayEnvironmentConnectNotAuthorizedError":
      // "Not authorized" covers non-auth causes too; surface the reason so a
      // missing link does not read as a credential problem.
      if (error.reason === "environment_link_not_found") {
        return "This computer is not linked to T3 Connect any more. Link it again on that computer.";
      }
      if (error.reason === "managed_endpoint_allocation_not_ready") {
        return "The computer's T3 Connect tunnel is still being set up. Try again in a minute.";
      }
      if (error.reason === "endpoint_provider_not_managed") {
        return "This computer is linked only to publish agent activity, so it cannot accept connections. On that computer, open Settings > Connections and turn T3 Connect on.";
      }
      return "T3 Connect does not let you connect to this computer. Link it again on that computer.";
    case "RelayEnvironmentEndpointUnavailableError":
      return "T3 Connect could not reach the computer. Check that it is on and online.";
    case "RelayEnvironmentEndpointTimedOutError":
      return "The computer did not answer T3 Connect in time. Check that it is on and online.";
    case "RelayEnvironmentLinkFailedError":
      return "T3 Connect could not link the computer. Try again.";
    case "RelayEnvironmentLinkUnavailableError":
      return "T3 Connect cannot set up a tunnel right now. Try again in a few minutes.";
    case "RelayEnvironmentLinkLimitExceededError":
      return `This account already has its maximum of ${error.maxTunnels} computers on T3 Connect. Unlink one to make room.`;
    case "RelayAgentActivityPublishProofExpiredError":
      return "T3 Connect did not take this computer's activity: it arrived too late.";
    case "RelayAgentActivityPublishProofInvalidError":
      return "T3 Connect did not take this computer's activity. Link the computer again.";
    case "RelayInternalError":
      return "T3 Connect has a problem of its own. Try again in a few minutes.";
  }
}

// The relay cuts off a request it cannot finish in time with a 504 that no
// endpoint declares, so the client sees only the status.
export const RELAY_GATEWAY_TIMEOUT_MESSAGE =
  "T3 Connect took too long to answer (HTTP 504). Try again in a few minutes. If it keeps failing, copy the trace ID when you report it.";

/** Headline when T3 Connect itself is unreachable or timing out and no direct route answered. */
export const RELAY_UNAVAILABLE_TITLE = "T3 Connect isn't answering";

/** What still works during a T3 Connect outage. Shown on every device, so it names the one it is true for. */
export const RELAY_OUTAGE_DIRECT_HINT =
  "A phone added under Your phones still connects on your home Wi-Fi or Tailscale.";

/**
 * User-facing detail for a failed relay request: the relay's typed error, or
 * the HTTP status when the relay sent a response the contract does not declare.
 * Null when the request got no response.
 */
export function relayRequestFailureDetail(error: {
  readonly relayError?: RelayProtectedError | undefined;
  readonly status?: number | undefined;
}): string | null {
  if (error.relayError) return relayProtectedErrorMessage(error.relayError);
  if (error.status === 504) return RELAY_GATEWAY_TIMEOUT_MESSAGE;
  if (error.status !== undefined)
    return `T3 Connect answered with an error (HTTP ${error.status}). Try again in a few minutes.`;
  return null;
}

// A host with a current build gets a new tunnel on its own within minutes of
// coming back, which clears this reason. While it is still reported, the host
// is either still off or running a build too old to do that.
export const RELAY_TUNNEL_RELEASED_MESSAGE =
  "Offline for a while, so its T3 Connect tunnel was removed. Start SSHCode on that computer and update it to the latest version to reconnect.";

/** User-facing text for an offline status, or null when the relay gave no known reason. */
export function relayOfflineReasonMessage(
  status: Pick<RelayEnvironmentStatusResponse, "offlineReason">,
): string | null {
  switch (status.offlineReason) {
    case "tunnel_released":
      return RELAY_TUNNEL_RELEASED_MESSAGE;
    case undefined:
      return null;
  }
}
