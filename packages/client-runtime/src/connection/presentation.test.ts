import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Option from "effect/Option";

import {
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
} from "./catalog.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  type PreparedConnection,
  RelayConnectionTarget,
  type SupervisorConnectionState,
} from "./model.ts";
import {
  RELAY_GATEWAY_TIMEOUT_MESSAGE,
  RELAY_OUTAGE_DIRECT_HINT,
  RELAY_UNAVAILABLE_TITLE,
} from "../relay/errorPresentation.ts";
import {
  connectionCatalogDisplayUrl,
  connectionEncryptionText,
  connectionOwnerAccess,
  connectionRecovery,
  environmentMcpUrl,
  connectionStatusText,
  connectionWorkStatus,
  connectionStatusTitle,
  presentEnvironmentConnection,
  presentConnectionState,
  routeInUseDisplayUrl,
} from "./presentation.ts";

const TARGET = new BearerConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Remote environment",
  connectionId: "connection-1",
});

const ENTRY: ConnectionCatalogEntry = {
  target: TARGET,
  profile: Option.some(
    new BearerConnectionProfile({
      connectionId: TARGET.connectionId,
      environmentId: TARGET.environmentId,
      label: TARGET.label,
      httpBaseUrl: "https://environment.example.test",
      wsBaseUrl: "wss://environment.example.test",
    }),
  ),
  enabled: true,
};

function supervisorState(overrides: Partial<SupervisorConnectionState>): SupervisorConnectionState {
  return {
    desired: true,
    network: "online",
    phase: "connecting",
    stage: "preparing",
    attempt: 1,
    generation: 0,
    lastFailure: null,
    routeFailures: new Map(),
    activeRouteId: null,
    retryAt: null,
    ...overrides,
  };
}

describe("connection presentation", () => {
  it("maps disconnected phases to clear cached-work labels", () => {
    expect(connectionWorkStatus("connecting")).toBe("connecting");
    expect(connectionWorkStatus("reconnecting")).toBe("reconnecting");
    expect(connectionWorkStatus("offline")).toBe("offline");
    expect(connectionWorkStatus("connected")).toBeNull();
    expect(connectionWorkStatus("connected", true)).toBe("checking");
    expect(connectionWorkStatus(undefined)).toBeNull();
  });

  it("labels a blocked protocol as unsupported", () => {
    const connection = presentConnectionState(
      supervisorState({
        phase: "blocked",
        lastFailure: new ConnectionBlockedError({
          reason: "unsupported",
          detail: "Update your app.",
        }),
      }),
    );
    expect(connection.phase).toBe("unsupported");
    expect(connection.error).toBe("Update your app.");
    expect(connectionStatusText(connection)).toBe("Client not supported");
  });

  it("preserves profile display information without exposing credentials", () => {
    expect(connectionCatalogDisplayUrl(ENTRY)).toBe("https://environment.example.test");
  });

  it("shows the address of the route in use, else the preferred route", () => {
    const route = (connectionId: string, httpBaseUrl: string): ConnectionRoute => ({
      target: new BearerConnectionTarget({ ...TARGET, connectionId }),
      profile: Option.some(
        new BearerConnectionProfile({
          connectionId,
          environmentId: TARGET.environmentId,
          label: TARGET.label,
          httpBaseUrl,
          wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
        }),
      ),
    });
    const lan = route("lan", "http://192.168.50.53:3773/");
    const tailnet = route("tailnet", "http://100.115.1.44:3773/");
    const relay = new RelayConnectionTarget({
      environmentId: TARGET.environmentId,
      label: TARGET.label,
    });
    const entry: ConnectionCatalogEntry = {
      ...ENTRY,
      target: lan.target,
      profile: lan.profile,
      alternateRoutes: [tailnet, { target: relay, profile: Option.none() }],
    };

    expect(routeInUseDisplayUrl(entry, tailnet.target)).toBe("http://100.115.1.44:3773/");
    // Not connected, or connected over a route that is no longer saved.
    expect(routeInUseDisplayUrl(entry, null)).toBe("http://192.168.50.53:3773/");
    expect(
      routeInUseDisplayUrl(entry, new BearerConnectionTarget({ ...TARGET, connectionId: "gone" })),
    ).toBe("http://192.168.50.53:3773/");
    // T3 Connect has no address, and another route's address must not stand in for it.
    expect(routeInUseDisplayUrl(entry, relay)).toBeNull();

    const saved = route("saved", "http://user:pass@192.168.50.60:3773/base?token=x#fragment");
    expect(routeInUseDisplayUrl({ ...entry, alternateRoutes: [saved] }, saved.target)).toBe(
      "http://192.168.50.60:3773/base",
    );
  });

  it("prefers T3 Connect for MCP, then the connected route", () => {
    const route = (connectionId: string, httpBaseUrl: string): ConnectionRoute => {
      const target = new BearerConnectionTarget({ ...TARGET, connectionId });
      return {
        target,
        profile: Option.some(
          new BearerConnectionProfile({
            connectionId,
            environmentId: TARGET.environmentId,
            label: TARGET.label,
            httpBaseUrl,
            wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
          }),
        ),
      };
    };
    const lan = route("lan", "http://192.168.50.53:3773/");
    const tailnet = route("tailnet", "http://100.115.1.44:3773/");
    const serve = route("serve", "https://machine.tailnet.ts.net/");
    const entry: ConnectionCatalogEntry = {
      ...ENTRY,
      target: lan.target,
      profile: lan.profile,
      alternateRoutes: [tailnet, serve],
    };

    expect(environmentMcpUrl({ entry, connectedTarget: tailnet.target })).toBe(
      "http://100.115.1.44:3773/mcp",
    );
    expect(
      environmentMcpUrl({
        entry,
        connectedTarget: lan.target,
        relayHttpBaseUrl: "https://tunnel.example.test/path?ignored=yes#fragment",
      }),
    ).toBe("https://tunnel.example.test/mcp");
    expect(
      environmentMcpUrl({ entry, connectedTarget: tailnet.target, relayHttpBaseUrl: "invalid" }),
    ).toBe("http://100.115.1.44:3773/mcp");
    // Not connected: the preferred route, plain http or not.
    expect(environmentMcpUrl({ entry })).toBe("http://192.168.50.53:3773/mcp");
  });

  it("passes over routes without an address of their own", () => {
    const relay = new RelayConnectionTarget({
      environmentId: TARGET.environmentId,
      label: TARGET.label,
    });
    const entry: ConnectionCatalogEntry = {
      ...ENTRY,
      target: relay,
      profile: Option.none(),
      alternateRoutes: [{ target: ENTRY.target, profile: ENTRY.profile }],
    };

    // Relay discovery has not reported the tunnel address yet.
    expect(environmentMcpUrl({ entry, connectedTarget: relay })).toBe(
      "https://environment.example.test/mcp",
    );
    expect(
      environmentMcpUrl({
        entry,
        connectedTarget: relay,
        relayHttpBaseUrl: "https://tunnel.example.test",
      }),
    ).toBe("https://tunnel.example.test/mcp");
  });

  it("distinguishes initial connection, reconnect, and retry errors", () => {
    expect(presentConnectionState(supervisorState({ phase: "connecting", attempt: 1 }))).toEqual({
      phase: "connecting",
      error: null,
      traceId: null,
    });
    expect(
      presentConnectionState(
        supervisorState({
          phase: "connecting",
          attempt: 2,
          lastFailure: new ConnectionTransientError({
            reason: "transport",
            detail: "Socket closed.",
            traceId: "trace-previous",
          }),
        }),
      ),
    ).toEqual({
      phase: "reconnecting",
      error: "Socket closed.",
      traceId: "trace-previous",
    });
    expect(
      presentConnectionState(
        supervisorState({
          phase: "backoff",
          attempt: 2,
          retryAt: 1,
          lastFailure: new ConnectionTransientError({
            reason: "transport",
            detail: "Disconnected.",
            traceId: "trace-1",
          }),
        }),
      ),
    ).toEqual({
      phase: "reconnecting",
      error: "Disconnected.",
      traceId: "trace-1",
    });
  });

  it("preserves the latest failure while the next attempt is active", () => {
    expect(
      presentEnvironmentConnection(
        supervisorState({
          phase: "connecting",
          stage: "opening",
          attempt: 2,
          lastFailure: new ConnectionTransientError({
            reason: "transport",
            detail: "Relay connection timed out.",
            traceId: "trace-retry",
          }),
        }),
      ),
    ).toEqual({
      phase: "reconnecting",
      error: "Relay connection timed out.",
      traceId: "trace-retry",
    });
  });

  it("combines reconnect progress with the latest failure", () => {
    const connection = {
      phase: "reconnecting",
      error: "Relay request timed out.",
      traceId: "trace-retry",
    } as const;
    expect(connectionStatusText(connection)).toBe(
      "Failed to connect. Reconnecting... Reason: Relay request timed out.",
    );
    expect(connectionStatusTitle(connection)).toBe("Failed to connect. Reconnecting...");
  });

  it("presents the supervisor's offline state without consulting shell state", () => {
    expect(
      presentEnvironmentConnection(
        supervisorState({
          network: "offline",
          phase: "offline",
          stage: null,
        }),
      ),
    ).toEqual({
      phase: "offline",
      error: null,
      traceId: null,
    });
  });

  it("names a silence check without offering to reconnect a live session", () => {
    const connection = presentConnectionState(
      supervisorState({
        phase: "connected",
        checking: true,
        generation: 1,
        stage: null,
      }),
    );
    expect(connectionStatusText(connection)).toBe("Checking connection…");
    expect(connectionStatusTitle(connection)).toBe("Checking connection…");
    expect(connectionRecovery(connection, "Studio")).toBeNull();
  });

  it("presents a connected supervisor snapshot as connected", () => {
    expect(
      presentEnvironmentConnection(
        supervisorState({
          phase: "connected",
          stage: null,
          generation: 1,
        }),
      ),
    ).toEqual({
      phase: "connected",
      error: null,
      traceId: null,
    });
  });

  it("says whether a live T3 Connect connection is encrypted, and offers the choice it failed for", () => {
    // Bug covered: nothing in the app told an encrypted connection from a plaintext one.
    const connected = (encryption?: SupervisorConnectionState["encryption"]) =>
      presentEnvironmentConnection(
        supervisorState({
          phase: "connected",
          stage: null,
          generation: 1,
          ...(encryption === undefined ? {} : { encryption }),
        }),
      );
    expect(connected("end-to-end")).toMatchObject({ phase: "connected", encryption: "end-to-end" });
    expect(connectionEncryptionText(connected("end-to-end"))).toBe("Encrypted");
    expect(connectionEncryptionText(connected("none"))).toBe("Not encrypted");
    expect(connectionEncryptionText(connected("none-chosen"))).toBe("Not encrypted");
    // A LAN, tailnet, SSH or local route: nobody else carries it, and nothing is said.
    expect(connectionEncryptionText(connected())).toBeNull();
    // The status words themselves stay as they were.
    expect(connectionStatusText(connected("none"))).toBe("Connected");

    const refused = new ConnectionTransientError({
      reason: "transport",
      detail: "Can't make an encrypted connection to Studio.",
      plaintextOffer: true,
    });
    expect(
      presentEnvironmentConnection(
        supervisorState({ phase: "backoff", stage: null, attempt: 2, lastFailure: refused }),
      ),
    ).toMatchObject({ phase: "reconnecting", plaintextOffer: true, error: refused.detail });
    // An ordinary failure offers nothing.
    expect(
      presentEnvironmentConnection(
        supervisorState({
          phase: "backoff",
          stage: null,
          attempt: 2,
          lastFailure: new ConnectionTransientError({ reason: "network", detail: "Offline." }),
        }),
      ).plaintextOffer,
    ).toBeUndefined();
  });

  it("shows an identity refusal on one route as the single-route refusal, retrying or not", () => {
    const refusal = new ConnectionBlockedError({
      reason: "configuration",
      identityChanged: true,
      detail: "Remote environment answered with a different identity.",
    });
    const expected = {
      phase: "error",
      error: refusal.message,
    };
    const single = presentConnectionState(
      supervisorState({ phase: "blocked", stage: null, lastFailure: refusal }),
    );
    expect(single).toMatchObject(expected);
    for (const retrying of [
      supervisorState({ phase: "backoff", stage: null, attempt: 3, lastFailure: refusal }),
      supervisorState({ phase: "connecting", stage: "opening", attempt: 4, lastFailure: refusal }),
    ]) {
      const presented = presentConnectionState(retrying);
      expect(presented).toMatchObject(expected);
      expect(connectionStatusText(presented)).toBe(connectionStatusText(single));
      expect(presentEnvironmentConnection(retrying)).toMatchObject(expected);
    }
  });

  it("keeps another route's identity refusal on show while connected", () => {
    const refusal = new ConnectionBlockedError({
      reason: "configuration",
      identityChanged: true,
      detail: "Remote environment answered with a different identity.",
    });
    const connected = presentConnectionState(
      supervisorState({
        phase: "connected",
        stage: null,
        routeFailures: new Map([["relay", refusal]]),
        activeRouteId: "connection-1",
      }),
    );
    expect(connected).toMatchObject({
      phase: "connected",
      error: null,
      identityWarning: refusal.message,
    });
    expect(connectionStatusText(connected)).toBe("Connected");
    expect(
      presentConnectionState(
        supervisorState({
          phase: "connected",
          stage: null,
          routeFailures: new Map([
            ["relay", new ConnectionBlockedError({ reason: "authentication", detail: "Sign in" })],
          ]),
        }),
      ).identityWarning,
    ).toBeUndefined();
  });

  it("preserves an explicitly available environment while offline", () => {
    expect(
      presentEnvironmentConnection(
        supervisorState({
          desired: false,
          network: "offline",
          phase: "available",
          stage: null,
          attempt: 0,
        }),
      ),
    ).toEqual({
      phase: "available",
      error: null,
      traceId: null,
    });
  });
});
describe("connection recovery notice", () => {
  const recover = (overrides: Partial<SupervisorConnectionState>) =>
    connectionRecovery(presentConnectionState(supervisorState(overrides)), "Mac mini");

  it("keeps a first attempt or quiet reconnect free of actions", () => {
    expect(recover({ phase: "connecting", attempt: 1 })).toEqual({
      kind: "reconnecting",
      title: "Reconnecting to Mac mini…",
      action: null,
      detail: null,
    });
  });

  it("names a failing reconnect and offers to skip the wait, keeping the raw cause secondary", () => {
    expect(
      recover({
        phase: "backoff",
        attempt: 3,
        lastFailure: new ConnectionTransientError({ reason: "timeout", detail: "ETIMEDOUT" }),
      }),
    ).toEqual({
      kind: "reconnecting",
      title: "Can't reach Mac mini. Retrying…",
      action: "Try again",
      detail: "ETIMEDOUT",
    });
  });

  it("reads an offline device and a stopped connection as cached, not failed", () => {
    expect(recover({ phase: "offline", network: "offline" })).toMatchObject({
      kind: "offline",
      title: "You're offline",
      action: "Try again",
    });
    expect(recover({ phase: "available", desired: false })).toMatchObject({
      kind: "offline",
      title: "Mac mini is disconnected",
      action: "Reconnect",
    });
  });

  it("marks only blocked connections as failed and never offers a retry that cannot help", () => {
    expect(
      recover({
        phase: "blocked",
        lastFailure: new ConnectionBlockedError({
          reason: "authentication",
          detail: "Pairing expired",
        }),
      }),
    ).toEqual({
      kind: "failed",
      title: "Can't connect to Mac mini",
      action: "Reconnect",
      detail: "Pairing expired",
    });
    expect(
      recover({
        phase: "blocked",
        lastFailure: new ConnectionBlockedError({
          reason: "unsupported",
          detail: "Update SSHCode on Mac mini to connect.",
        }),
      }),
    ).toEqual({
      kind: "failed",
      title: "Update needed to connect to Mac mini",
      action: null,
      detail: "Update SSHCode on Mac mini to connect.",
    });
  });

  it("has nothing to say for a live environment", () => {
    expect(recover({ phase: "connected" })).toBeNull();
  });

  it("names T3 Connect when the sign-in request fails before contacting the computer", () => {
    const failure = { reason: "network", detail: "T3 Connect did not answer in time." } as const;
    expect(
      recover({
        phase: "backoff",
        lastFailure: new ConnectionTransientError({ ...failure, source: "cloud-session" }),
      })?.title,
    ).toBe(RELAY_UNAVAILABLE_TITLE);
    expect(
      recover({ phase: "backoff", lastFailure: new ConnectionTransientError(failure) })?.title,
    ).toBe("Can't reach Mac mini. Retrying…");
  });

  it("says T3 Connect isn't answering with what still works when no direct address answers", () => {
    expect(
      recover({
        phase: "backoff",
        attempt: 2,
        lastFailure: new ConnectionTransientError({
          reason: "relay-unavailable",
          source: "relay",
          relayCode: "http_504",
          detail: RELAY_GATEWAY_TIMEOUT_MESSAGE,
        }),
      }),
    ).toEqual({
      kind: "reconnecting",
      title: RELAY_UNAVAILABLE_TITLE,
      action: "Try again",
      detail: `${RELAY_OUTAGE_DIRECT_HINT} ${RELAY_GATEWAY_TIMEOUT_MESSAGE}`,
    });
  });
});

describe("connection owner access", () => {
  const live = (directOwnerConnection: boolean | undefined) => ({
    environment: {
      environmentId: TARGET.environmentId,
      label: TARGET.label,
      platform: { os: "darwin" as const, arch: "arm64" as const },
      serverVersion: "0.0.0-test",
      capabilities: {
        repositoryIdentity: true,
        ...(directOwnerConnection === undefined ? {} : { directOwnerConnection }),
      },
    },
  });
  const base = {
    environmentId: TARGET.environmentId,
    label: TARGET.label,
    httpBaseUrl: "https://environment.example.test",
    socketUrl: "wss://environment.example.test/ws",
  };
  const t3Connect = {
    ...base,
    httpAuthorization: { _tag: "Dpop", accessToken: "access", expiresAtEpochMs: 1 },
    target: TARGET,
  } satisfies PreparedConnection;
  const relay = {
    ...t3Connect,
    target: new RelayConnectionTarget({ environmentId: TARGET.environmentId, label: "Relay" }),
  } satisfies PreparedConnection;
  // Session mode: the T3 Connect login rides inside the encrypted socket.
  const sessionMode = {
    ...base,
    httpBaseUrl: "https://environment-1.e2e.invalid",
    httpAuthorization: null,
    target: TARGET,
    e2e: true,
    plain: t3Connect,
  } satisfies PreparedConnection;
  const paired = {
    ...base,
    httpAuthorization: { _tag: "Bearer", token: "paired" },
    target: TARGET,
  } satisfies PreparedConnection;
  // An enrolled device key: encrypted, with no login of its own.
  const deviceKeyed = {
    ...base,
    httpAuthorization: null,
    target: TARGET,
    e2e: true,
  } satisfies PreparedConnection;

  it("offers adding the phone to any T3 Connect login the live connection has not called owner", () => {
    for (const prepared of [t3Connect, relay, sessionMode]) {
      expect(connectionOwnerAccess(live(false), prepared)).toBe("t3-connect");
      expect(connectionOwnerAccess(live(undefined), prepared)).toBe("t3-connect");
      expect(connectionOwnerAccess(null, prepared)).toBe("t3-connect");
      expect(connectionOwnerAccess(live(true), prepared)).toBe("owner");
    }
  });

  it("is owner only on the live connection's own yes", () => {
    for (const prepared of [paired, deviceKeyed, null]) {
      expect(connectionOwnerAccess(live(true), prepared)).toBe("owner");
      expect(connectionOwnerAccess(live(false), prepared)).toBe("not-owner");
      expect(connectionOwnerAccess(live(undefined), prepared)).toBe("unknown");
      expect(connectionOwnerAccess(null, prepared)).toBe("unknown");
    }
  });
});
