import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionBlockedError,
  ConnectionTransientError,
  type SupervisorConnectionState,
} from "./model.ts";
import { observeConnection } from "./observation.ts";

it("tracks one outage across attempts and starts over after recovery and switch-off", () => {
  const registry = AtomRegistry.make();
  const state = Atom.make(AsyncResult.success(AVAILABLE_CONNECTION_STATE));
  const observation = observeConnection(state);
  const unmount = registry.mount(observation);
  const publish = (
    timestamp: number,
    phase: SupervisorConnectionState["phase"],
    lastFailure: SupervisorConnectionState["lastFailure"] = null,
  ) => {
    const next: SupervisorConnectionState = { ...AVAILABLE_CONNECTION_STATE, phase, lastFailure };
    registry.set(state, AsyncResult.success(next, { timestamp }));
    const { result, issue } = registry.get(observation);
    expect(result).toBe(registry.get(state));
    return issue;
  };
  const service = new ConnectionTransientError({
    reason: "relay-unavailable",
    source: "relay",
    detail: "HTTP 503",
  });
  const away = new ConnectionTransientError({
    reason: "endpoint-unavailable",
    source: "relay",
    relayCode: "environment_endpoint_unavailable",
    detail: "HTTP 503",
  });
  try {
    expect(publish(10, "connecting")).toBeNull();
    expect(publish(20, "backoff", service)).toEqual({ kind: "relay", since: 20 });
    expect(publish(30, "connecting", service)).toEqual({ kind: "relay", since: 20 });
    expect(publish(40, "backoff", away)).toEqual({ kind: "unreachable", since: 20 });
    const timedOut = new ConnectionTransientError({
      reason: "timeout",
      source: "relay",
      relayCode: "environment_endpoint_timed_out",
      detail: "The computer did not answer T3 Connect in time.",
    });
    expect(publish(45, "backoff", timedOut)).toEqual({ kind: "unreachable", since: 20 });
    expect(publish(50, "offline", service)).toEqual({ kind: "offline", since: 20 });
    expect(publish(60, "connected")).toBeNull();
    const expired = new ConnectionBlockedError({
      reason: "authentication",
      pairingExpired: true,
      detail: "Expired",
    });
    expect(publish(70, "blocked", expired)).toEqual({ kind: "expired", since: 70 });
    expect(publish(80, "available")).toBeNull();
    expect(publish(90, "backoff", away)).toEqual({ kind: "unreachable", since: 90 });
    const signInTimeout = new ConnectionTransientError({
      reason: "network",
      source: "cloud-session",
      detail: "T3 Connect did not answer in time.",
    });
    expect(publish(100, "backoff", signInTimeout)).toEqual({ kind: "relay", since: 90 });
    const computerTimeout = new ConnectionTransientError({
      reason: "timeout",
      source: "relay",
      relayCode: "environment_endpoint_timed_out",
      detail: "Computer did not answer.",
    });
    expect(publish(110, "backoff", computerTimeout)).toEqual({ kind: "unreachable", since: 90 });
  } finally {
    unmount();
    registry.dispose();
  }
});
