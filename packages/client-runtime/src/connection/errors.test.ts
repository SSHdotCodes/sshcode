import { EnvironmentAuthInvalidError } from "@t3tools/contracts";
import {
  RelayAuthInvalidError,
  RelayEnvironmentConnectNotAuthorizedError,
  RelayEnvironmentEndpointTimedOutError,
} from "@t3tools/contracts/relay";
import { describe, expect, it } from "@effect/vitest";

import {
  isComputerAwayBehindRelay,
  isRelayOutageError,
  mapManagedRelayError,
  mapRemoteDpopEnvironmentError,
  mapRemoteEnvironmentError,
} from "./errors.ts";
import { DPOP_RETRY_HINT, DPOP_UNKNOWN_HINT } from "../relay/errorPresentation.ts";
import {
  ManagedRelayRequestFailedError,
  ManagedRelayRequestTimeoutError,
} from "../relay/managedRelay.ts";
import { NETWORK_BLOCKING_HINT } from "../errors/network.ts";
import {
  RemoteEnvironmentAuthFetchError,
  RemoteEnvironmentAuthTimeoutError,
  RemoteEnvironmentAuthUndeclaredStatusError,
} from "../rpc/http.ts";

describe("mapManagedRelayError", () => {
  it("keeps a timeout reported by the relay distinct from a local network failure", () => {
    const relayError = new RelayEnvironmentEndpointTimedOutError({
      code: "environment_endpoint_timed_out",
      traceId: "trace-server-timeout",
    });
    const mapped = mapManagedRelayError(
      new ManagedRelayRequestFailedError({
        action: "connect relay environment",
        cause: relayError,
        relayError,
      }),
    );
    expect(mapped).toMatchObject({
      reason: "timeout",
      detail: "The computer did not answer T3 Connect in time. Check that it is on and online.",
      traceId: "trace-server-timeout",
    });
  });

  it("retries a tunnel that is still being set up, and blocks other refusals", () => {
    const mapConnectRefusal = (reason: RelayEnvironmentConnectNotAuthorizedError["reason"]) => {
      const relayError = new RelayEnvironmentConnectNotAuthorizedError({
        code: "environment_connect_not_authorized",
        reason,
        traceId: "trace-connect-refused",
      });
      return mapManagedRelayError(
        new ManagedRelayRequestFailedError({
          action: "connect relay environment",
          cause: relayError,
          relayError,
        }),
      );
    };

    expect(mapConnectRefusal("managed_endpoint_allocation_not_ready")).toMatchObject({
      _tag: "ConnectionTransientError",
      reason: "endpoint-unavailable",
      detail: "The computer's T3 Connect tunnel is still being set up. Try again in a minute.",
      traceId: "trace-connect-refused",
    });
    expect(mapConnectRefusal("endpoint_provider_not_managed")).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "permission",
      detail: expect.stringContaining("turn T3 Connect on"),
    });
    expect(mapConnectRefusal(undefined)).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "permission",
    });
  });

  it("presents clock skew as one possible cause for a generic DPoP error", () => {
    const mapped = mapManagedRelayError(
      new ManagedRelayRequestFailedError({
        action: "connect relay environment",
        cause: new Error("request failed"),
        relayError: new RelayAuthInvalidError({
          code: "auth_invalid",
          reason: "invalid_dpop",
          traceId: "trace-1",
        }),
        traceId: "trace-1",
      }),
    );

    expect(mapped).toMatchObject({
      _tag: "ConnectionBlockedError",
      reason: "authentication",
      detail: `T3 Connect did not accept this device's sign-in. ${DPOP_UNKNOWN_HINT}`,
      traceId: "trace-1",
    });
  });

  it("uses a neutral hint when the relay identifies a non-clock DPoP error", () => {
    const mapped = mapManagedRelayError(
      new ManagedRelayRequestFailedError({
        action: "connect relay environment",
        cause: new Error("request failed"),
        relayError: new RelayAuthInvalidError({
          code: "auth_invalid",
          reason: "invalid_dpop",
          dpopFailureReason: "key_mismatch",
          traceId: "trace-1",
        }),
      }),
    );

    expect(mapped.message).toBe(
      `T3 Connect did not accept this device's sign-in. ${DPOP_RETRY_HINT}`,
    );
  });
});

it("preserves confirmed pairing expiry on direct ticket authentication", () => {
  const error = new EnvironmentAuthInvalidError({
    code: "auth_invalid",
    reason: "invalid_credential",
    traceId: "test",
    pairingExpired: true,
  });
  expect(mapRemoteEnvironmentError(error)).toMatchObject({
    _tag: "ConnectionBlockedError",
    reason: "authentication",
    pairingExpired: true,
  });
  expect(mapRemoteEnvironmentError(error, "relay")).not.toHaveProperty("pairingExpired");
  expect(mapRemoteDpopEnvironmentError(error)).not.toHaveProperty("pairingExpired");
});

describe("mapRemoteDpopEnvironmentError", () => {
  it("keeps relay descriptor auth failures distinct from DPoP proof failures", () => {
    const error = new EnvironmentAuthInvalidError({
      code: "auth_invalid",
      reason: "invalid_credential",
      traceId: "trace-descriptor",
    });
    expect(mapRemoteEnvironmentError(error, "relay").message).toBe(
      "The sign-in to this computer is no longer valid.",
    );
    expect(mapRemoteDpopEnvironmentError(error).message).toBe(
      `The sign-in to this computer is no longer valid. ${DPOP_UNKNOWN_HINT}`,
    );
  });

  it.each([
    new RemoteEnvironmentAuthFetchError({
      message: "Failed to fetch remote environment endpoint.",
      cause: new TypeError("Failed to fetch"),
    }),
    new RemoteEnvironmentAuthTimeoutError("https://environment.example.test", 10_000),
  ])("suggests another network when the relay endpoint cannot be reached: $_tag", (error) => {
    const mapped = mapRemoteDpopEnvironmentError(error);
    expect(mapped).toMatchObject({
      _tag: "ConnectionTransientError",
      detail: `${error.message} ${NETWORK_BLOCKING_HINT}`,
    });
  });

  it.each([
    [530, "relay", true],
    [502, "relay", true],
    // T3 Connect itself is busy or down, which every client sees at once.
    [503, "relay", false],
    [429, "relay", false],
    [401, "relay", false],
  ] as const)(
    "reads HTTP %i over T3 Connect as a computer that is away: %s %s",
    (status, method, away) => {
      const error = new RemoteEnvironmentAuthUndeclaredStatusError(
        "https://environment.example.test/api/auth/websocket-ticket",
        status,
      );
      expect(isComputerAwayBehindRelay(mapRemoteEnvironmentError(error, method))).toBe(away);
    },
  );

  it("does not present a generic environment auth error as confirmed clock skew", () => {
    const mapped = mapRemoteDpopEnvironmentError(
      new EnvironmentAuthInvalidError({
        code: "auth_invalid",
        reason: "invalid_credential",
        traceId: "trace-1",
      }),
    );

    expect(mapped.message).toBe(
      `The sign-in to this computer is no longer valid. ${DPOP_UNKNOWN_HINT}`,
    );
  });

  it("uses a neutral hint for a non-clock DPoP error from a new server", () => {
    const mapped = mapRemoteDpopEnvironmentError(
      new EnvironmentAuthInvalidError({
        code: "auth_invalid",
        reason: "invalid_credential",
        dpopFailureReason: "key_mismatch",
        traceId: "trace-1",
      }),
    );

    expect(mapped.message).toBe(
      `The sign-in to this computer is no longer valid. ${DPOP_RETRY_HINT}`,
    );
  });

  it("classifies relay 504/timeout/transport failures as relay outages, not computer-away failures", () => {
    const gatewayTimeout = mapManagedRelayError(
      new ManagedRelayRequestFailedError({
        action: "connect relay environment",
        cause: new Error("504"),
        status: 504,
      }),
    );
    const clientTimeout = mapManagedRelayError(
      new ManagedRelayRequestTimeoutError({
        activity: "Relay environment connection",
        timeoutMs: 10_000,
        traceId: null,
      }),
    );
    const computerTimedOut = mapManagedRelayError(
      new ManagedRelayRequestFailedError({
        action: "connect relay environment",
        cause: new Error("timeout"),
        relayError: new RelayEnvironmentEndpointTimedOutError({
          code: "environment_endpoint_timed_out",
          traceId: "trace-host",
        }),
      }),
    );
    expect(isRelayOutageError(gatewayTimeout)).toBe(true);
    expect(isRelayOutageError(clientTimeout)).toBe(true);
    expect(isRelayOutageError(computerTimedOut)).toBe(false);
  });
});
