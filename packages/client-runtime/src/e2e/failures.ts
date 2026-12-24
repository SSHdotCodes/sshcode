import type { E2eOutcome } from "@t3tools/shared/e2e/client/socket";

import {
  ConnectionBlockedError,
  ConnectionTransientError,
  type ConnectionAttemptError,
} from "../connection/model.ts";

const INTERFERENCE = " Something on the network is interfering with the encrypted connection.";

/**
 * The connection error for how an encrypted connection ended (§5.6, §13.1), or null when it
 * was stopped locally or the route is loopback. Blocked states use `configuration`, never
 * `authentication`: they must not prompt a sign-in or start credential retries.
 */
export function e2eConnectionError(
  outcome: E2eOutcome,
  label: string,
  /** `login`: a session-mode connection, which has a login and no enrolled key to scan for. */
  options: { readonly login?: boolean } = {},
): ConnectionAttemptError | null {
  switch (outcome.state) {
    case "stopped":
    case "loopback":
      return null;
    case "transient": {
      const hint = outcome.interference ? INTERFERENCE : "";
      switch (outcome.reason) {
        case "unreachable":
          return new ConnectionTransientError({
            reason: "endpoint-unavailable",
            detail: `Can't make an encrypted connection to ${label}. It may need an SSHCode update, or the network is blocking it.${hint}`,
          });
        case "server-error":
        case "shutdown":
          return new ConnectionTransientError({
            reason: "remote-unavailable",
            detail: `${label} closed the encrypted connection.${hint}`,
          });
        case "store-unavailable":
          return new ConnectionTransientError({
            reason: "transport",
            detail: `This device's encryption keys can't be read right now.${hint}`,
          });
        case "trust-changed":
          return new ConnectionTransientError({
            reason: "transport",
            detail: `The saved identity of ${label} changed on this device.${hint}`,
          });
        case "message-2":
        case "ready":
        case "session":
          return new ConnectionTransientError({
            reason: "transport",
            detail: `The encrypted connection to ${label} was interrupted.${hint}`,
          });
      }
      break;
    }
    case "blocked": {
      const blocked = (detail: string) =>
        new ConnectionBlockedError({ reason: "configuration", detail });
      switch (outcome.reason) {
        case "protocol-incompatible":
          // Session mode: on a first connection whoever answered may be the carrier, so the
          // words are ours and the environment stays on, its other routes still racing.
          if (options.login)
            return blocked(
              `${label} and this device run SSHCode versions that can't work together. Update SSHCode on both, then try again.`,
            );
          return new ConnectionBlockedError({
            reason: "unsupported",
            detail: outcome.message ?? `Update SSHCode on ${label} to connect.`,
          });
        case "enrollment-required":
          return blocked("Scan this Mac's code to connect.");
        case "enrollment-expired":
          return blocked(`The code expired. Show a new code on ${label} and try again.`);
        case "identity-changed":
          return new ConnectionBlockedError({
            reason: "configuration",
            identityChanged: true,
            detail: options.login
              ? `${label} answered with a different identity. If it was reset on purpose, remove this computer from this device, then add it again.`
              : `${label} answered with a different identity. If it was reset on purpose, forget this Mac and scan its code again.`,
          });
        case "session-invalid":
          // The login was refused, as a 401 on the plain socket: renewing it is the way on.
          return new ConnectionTransientError({
            reason: "remote-unavailable",
            detail: `${label} did not accept this device's sign-in.`,
          });
        case "insecure-context":
          return blocked(
            "Open SSHCode on this Mac, use the SSHCode app, or use a web app this Mac allows.",
          );
        case "store-corrupt":
          return blocked(
            `This device's encryption keys can't be read. Forget ${label} and scan its code again.`,
          );
        case "client-metadata-invalid":
          return blocked(`This device's connection details are too large to send to ${label}.`);
        case "device-unknown":
          // Session mode: a server with the encrypted socket from before it took logins there,
          // or a carrier saying so. Not "unsupported": that disables the environment and stops
          // its other routes, and the carrier could send it; this keeps the user's choice in reach.
          return options.login
            ? blocked(
                `${label} doesn't take this device's sign-in on its encrypted connection. It needs an SSHCode update.`,
              )
            : blocked(`${label} doesn't know this device. Scan the Mac's code to add it.`);
        case "device-removed":
          return blocked(`${label} doesn't know this device. Scan the Mac's code to add it.`);
        case "web-origin-not-allowed":
          return blocked(
            `${label} doesn't allow web browsers from this site. Allow it on the Mac in Settings › Connections.`,
          );
      }
    }
  }
  return null;
}
