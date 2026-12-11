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
  RelayConnectionTarget,
  type SupervisorConnectionState,
} from "./model.ts";
import {
  connectionCatalogDisplayUrl,
  connectionEncryptionText,
  environmentMcpUrl,
  connectionStatusText,
  connectionWorkStatus,
  connectionStatusTitle,
  presentEnvironmentConnection,
  presentConnectionState,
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
    const lan = route("lan", "http://192.168.4.53:3773/");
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
    expect(environmentMcpUrl({ entry })).toBe("http://192.168.4.53:3773/mcp");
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
