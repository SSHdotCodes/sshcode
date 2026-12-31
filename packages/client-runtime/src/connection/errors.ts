import type { ClientConnectionMethod, EnvironmentId } from "@t3tools/contracts";
import type { RelayProtectedError } from "@t3tools/contracts/relay";
import type { ManagedRelayClientError } from "../relay/managedRelay.ts";
import {
  dpopFailureMessage,
  relayProtectedErrorMessage,
  relayRequestFailureDetail,
} from "../relay/errorPresentation.ts";
import type { RemoteEnvironmentAuthError } from "../authorization/remote.ts";
import { NETWORK_BLOCKING_HINT } from "../errors/network.ts";
import {
  ConnectionBlockedError,
  type ConnectionAttemptError,
  ConnectionTransientError,
} from "./model.ts";

/** What T3 Connect's edge answers when a computer's tunnel (530) or its server (502) is down. */
const COMPUTER_AWAY_STATUSES: ReadonlySet<number> = new Set([502, 530]);

/**
 * Whether T3 Connect itself answered and only the computer behind it is away, as while its server
 * restarts. A failure of T3 Connect hits every client at once; this one only the computer's own.
 */
export function isComputerAwayBehindRelay(error: ConnectionAttemptError): boolean {
  return (
    error._tag === "ConnectionTransientError" &&
    ((error.httpStatus !== undefined && COMPUTER_AWAY_STATUSES.has(error.httpStatus)) ||
      error.relayCode === "environment_endpoint_unavailable" ||
      error.relayReason === "managed_endpoint_allocation_not_ready")
  );
}

/**
 * Whether a failure came from T3 Connect itself not answering (504, 5xx, timeout, or
 * unreachable), rather than the user's computer being offline behind a working relay.
 */
export function isRelayOutageError(error: ConnectionAttemptError | null | undefined): boolean {
  if (error == null || error._tag !== "ConnectionTransientError") return false;
  // Reading the T3 Connect session failed before a request reached the computer.
  if (error.source === "cloud-session") return true;
  if (isComputerAwayBehindRelay(error)) return false;
  if (error.source !== "relay") return false;
  if (error.relayCode === "environment_endpoint_timed_out") return false;
  return error.reason === "relay-unavailable" || error.reason === "timeout";
}

// The ids below name what is missing where these are raised; a person reads only the words.
export function profileMissingError(_connectionId: string): ConnectionBlockedError {
  return new ConnectionBlockedError({
    reason: "configuration",
    detail: "The saved connection to this computer is gone. Add the computer again.",
  });
}

export function credentialMissingError(_connectionId: string): ConnectionBlockedError {
  return new ConnectionBlockedError({
    reason: "authentication",
    detail: "The saved sign-in to this computer is gone. Pair with it again.",
  });
}

export function environmentMismatchError(_ids: {
  readonly expected: EnvironmentId;
  readonly actual: EnvironmentId;
}): ConnectionBlockedError {
  return new ConnectionBlockedError({
    reason: "configuration",
    detail:
      "Another computer answers at this address. If you set SSHCode up anew on it, pair with it again.",
  });
}

function relayProtectedError(error: RelayProtectedError): ConnectionAttemptError {
  const metadata = {
    source: "relay" as const,
    relayCode: error.code,
    ...("reason" in error && error.reason !== undefined ? { relayReason: error.reason } : {}),
  };
  switch (error._tag) {
    case "RelayAuthInvalidError":
    case "RelayEnvironmentLinkProofExpiredError":
    case "RelayAgentActivityPublishProofExpiredError":
    case "RelayAgentActivityPublishProofInvalidError":
      return new ConnectionBlockedError({
        reason: "authentication",
        detail: relayProtectedErrorMessage(error),
        traceId: error.traceId,
        ...metadata,
      });
    case "RelayEnvironmentConnectNotAuthorizedError":
      // A host swapping in a new tunnel leaves its allocation unready until
      // the tunnel is up, and nothing on the client changes when it is.
      if (error.reason === "managed_endpoint_allocation_not_ready") {
        return new ConnectionTransientError({
          reason: "endpoint-unavailable",
          detail: relayProtectedErrorMessage(error),
          traceId: error.traceId,
          ...metadata,
        });
      }
      return new ConnectionBlockedError({
        reason: "permission",
        detail: relayProtectedErrorMessage(error),
        traceId: error.traceId,
        ...metadata,
      });
    case "RelayEnvironmentLinkProofInvalidError":
    case "RelayEnvironmentLinkLimitExceededError":
      return new ConnectionBlockedError({
        reason: "permission",
        detail: relayProtectedErrorMessage(error),
        traceId: error.traceId,
        ...metadata,
      });
    case "RelayEnvironmentEndpointTimedOutError":
      return new ConnectionTransientError({
        reason: "timeout",
        detail: relayProtectedErrorMessage(error),
        traceId: error.traceId,
        ...metadata,
      });
    case "RelayEnvironmentEndpointUnavailableError":
    case "RelayEnvironmentLinkUnavailableError":
      return new ConnectionTransientError({
        reason: "endpoint-unavailable",
        detail: relayProtectedErrorMessage(error),
        traceId: error.traceId,
        ...metadata,
      });
    case "RelayEnvironmentLinkFailedError":
    case "RelayInternalError":
      return new ConnectionTransientError({
        reason: "relay-unavailable",
        detail: relayProtectedErrorMessage(error),
        traceId: error.traceId,
        ...metadata,
      });
  }
}

export function mapManagedRelayError(error: ManagedRelayClientError): ConnectionAttemptError {
  switch (error._tag) {
    case "ManagedRelayRequestFailedError":
      if (error.relayError) {
        return relayProtectedError(error.relayError);
      }
      return new ConnectionTransientError({
        reason: "relay-unavailable",
        source: "relay",
        detail: relayRequestFailureDetail(error) ?? error.message,
        ...(error.status === undefined ? {} : { relayCode: `http_${error.status}` }),
        ...(error.traceId ? { traceId: error.traceId } : {}),
      });
    case "ManagedRelayRequestTimeoutError":
      return new ConnectionTransientError({
        reason: "timeout",
        source: "relay",
        detail: error.message,
        ...(error.traceId ? { traceId: error.traceId } : {}),
      });
    case "ManagedRelayUrlInvalidError":
      return new ConnectionBlockedError({
        reason: "configuration",
        detail: error.message,
      });
    case "ManagedRelayAccessTokenScopesUnexpectedError":
      return new ConnectionBlockedError({
        reason: "permission",
        detail: error.message,
      });
    case "ManagedRelayDpopKeyLoadError":
    case "ManagedRelayTokenProofCreationError":
    case "ManagedRelayRequestProofCreationError":
      return new ConnectionBlockedError({
        reason: "authentication",
        detail: error.message,
      });
  }
}

export function mapRemoteEnvironmentError(
  error: RemoteEnvironmentAuthError,
  connectionMethod: ClientConnectionMethod = "direct",
): ConnectionAttemptError {
  const networkHint = connectionMethod === "relay" ? ` ${NETWORK_BLOCKING_HINT}` : "";
  switch (error._tag) {
    case "EnvironmentAuthInvalidError":
      return new ConnectionBlockedError({
        reason: "authentication",
        ...(connectionMethod === "direct" && error.pairingExpired === true
          ? { pairingExpired: true, detail: "The saved pairing has expired." }
          : { detail: "The sign-in to this computer is no longer valid." }),
        traceId: error.traceId,
      });
    case "EnvironmentScopeRequiredError":
    case "EnvironmentOperationForbiddenError":
      return new ConnectionBlockedError({
        reason: "permission",
        detail: "The sign-in to this computer does not allow this.",
        traceId: error.traceId,
      });
    case "EnvironmentRequestInvalidError":
      return new ConnectionBlockedError({
        reason: "configuration",
        detail: "This computer refused the sign-in.",
        traceId: error.traceId,
      });
    case "EnvironmentResourceNotFoundError":
      // Not expected during connection authorization, but the shared request
      // error type now includes it (used by resource fetches like the thread
      // snapshot). Treat it as a configuration issue with the endpoint.
      return new ConnectionBlockedError({
        reason: "configuration",
        detail: "This computer's address could not be found.",
        traceId: error.traceId,
      });
    case "RemoteEnvironmentAuthTimeoutError":
      return new ConnectionTransientError({
        reason: "timeout",
        detail: `${error.message}${networkHint}`,
      });
    case "RemoteEnvironmentAuthFetchError":
      return new ConnectionTransientError({
        reason: "network",
        detail: `${error.message}${networkHint}`,
      });
    case "EnvironmentInternalError":
      return new ConnectionTransientError({
        reason: "remote-unavailable",
        detail: "This computer could not authorize the connection.",
        traceId: error.traceId,
      });
    case "RemoteEnvironmentAuthInvalidJsonError":
    case "RemoteEnvironmentAuthUndeclaredStatusError":
      return new ConnectionTransientError({
        reason: "remote-unavailable",
        detail: error.message,
        ...(connectionMethod === "relay" &&
        "status" in error &&
        COMPUTER_AWAY_STATUSES.has(error.status)
          ? { httpStatus: error.status }
          : {}),
      });
  }
}

/**
 * Map an environment error from a request that used DPoP authentication. An
 * older environment server reports a DPoP clock failure as the same generic
 * invalid-credential response as other failures, so keep the compatibility
 * hint cautious when the server omits the category. Newer servers can identify
 * clock and non-clock proof failures precisely.
 */
export function mapRemoteDpopEnvironmentError(
  error: RemoteEnvironmentAuthError,
): ConnectionAttemptError {
  if (error._tag === "EnvironmentAuthInvalidError" && error.reason === "invalid_credential") {
    return new ConnectionBlockedError({
      reason: "authentication",
      detail: dpopFailureMessage(
        "The sign-in to this computer is no longer valid.",
        error.dpopFailureReason,
      ),
      traceId: error.traceId,
    });
  }
  return mapRemoteEnvironmentError(error, "relay");
}
