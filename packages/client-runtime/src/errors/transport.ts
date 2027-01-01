import { NETWORK_BLOCKING_HINT } from "./network.ts";
import { CONNECTION_DROPPED_MESSAGE } from "./plainFailure.ts";

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const TRANSPORT_ERROR_PATTERNS = [
  /\bSocketCloseError\b/i,
  /\bSocketOpenError\b/i,
  /\bSocket is not connected\b/i,
  /Unable to connect to the (?:SSHCode|T3) server WebSocket\./i,
  // The RPC session appends the network hint for relay connections. Any other
  // trailing text means a different error that the user should still see.
  new RegExp(
    `\\b(?:(?:is|was) not connected|disconnected|stopped responding|did not open)\\.(?: ${escapeRegExp(NETWORK_BLOCKING_HINT)})?$`,
    "i",
  ),
  /\bClientProtocolError\b/i,
  /\bRpcClientError\b/i,
  /\bping timeout\b/i,
  new RegExp(`^${escapeRegExp(CONNECTION_DROPPED_MESSAGE)}$`),
] as const;

/**
 * Check whether an error message originates from a transport-level connection
 * failure (socket close, socket open, ping timeout, etc.) rather than a
 * business-logic error.
 */
export function isTransportConnectionErrorMessage(message: string | null | undefined): boolean {
  if (typeof message !== "string") {
    return false;
  }

  const normalizedMessage = message.trim();
  if (normalizedMessage.length === 0) {
    return false;
  }

  return TRANSPORT_ERROR_PATTERNS.some((pattern) => pattern.test(normalizedMessage));
}

const NO_ANSWER = new Set([
  "ConnectionTransientError",
  "RpcClientError",
  "EnvironmentRpcUnavailableError",
  "EnvironmentNotRegisteredError",
  "SendTimeoutError",
]);
/**
 * Whether a request failed without the server's own answer, so it can have arrived all the same.
 * An answer's reason can also say "unavailable" or "timeout", so a tagged error goes by its tag.
 */
export function gotNoAnswer(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "_tag" in error)
    return NO_ANSWER.has(String(error._tag));
  return isTransportConnectionErrorMessage(error instanceof Error ? error.message : String(error));
}
