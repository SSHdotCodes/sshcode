import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import { EnvironmentId, type ServerConfig } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { AVAILABLE_CONNECTION_STATE, PrimaryConnectionTarget } from "../connection/model.ts";
import {
  createEnvironmentPresentationAtoms,
  createEnvironmentSummaryAtoms,
} from "./presentation.ts";
import type { EnvironmentCatalogState } from "./connections.ts";

const FIRST = EnvironmentId.make("first");
const SECOND = EnvironmentId.make("second");
function entry(environmentId: EnvironmentId, label = environmentId as string) {
  return {
    target: new PrimaryConnectionTarget({
      environmentId,
      label,
      httpBaseUrl: "https://example.test",
      wsBaseUrl: "wss://example.test",
    }),
    enabled: true,
    profile: Option.none(),
  };
}
function config(pullRequests = false, cwd = "/workspace"): ServerConfig {
  return {
    cwd,
    environment: { capabilities: { pullRequests }, platform: { machine: "desktop" } },
  } as ServerConfig;
}
function harness() {
  const catalog = Atom.make<EnvironmentCatalogState>({
    isReady: true,
    entries: new Map([
      [FIRST, entry(FIRST)],
      [SECOND, entry(SECOND)],
    ]),
  });
  const configs = Atom.family((_id: EnvironmentId) => Atom.make<ServerConfig | null>(config()));
  const state = Atom.make(AsyncResult.success(AVAILABLE_CONNECTION_STATE));
  const full = createEnvironmentPresentationAtoms({
    catalogValueAtom: catalog,
    stateAtom: () => state,
    serverConfigValueAtom: configs,
  });
  const summaries = createEnvironmentSummaryAtoms({
    catalogValueAtom: catalog,
    presentationAtom: full.presentationAtom,
  });
  return { catalog, configs, state, full, ...summaries, registry: AtomRegistry.make() };
}

describe("environment summary subscriptions", () => {
  it("publishes full config updates without notifying membership, labels, connections or capability consumers", () => {
    const h = harness();
    h.registry.get(h.full.presentationsAtom);
    h.registry.get(h.environmentIdsAtom);
    h.registry.get(h.identitiesAtom);
    h.registry.get(h.environmentsAtom);
    h.registry.get(h.pullRequestsSupportedAtom);
    h.registry.get(h.machineByIdAtom);
    const counts = { full: 0, ids: 0, labels: 0, connections: 0, capability: 0, machines: 0 };
    const stops = [
      h.registry.subscribe(h.machineByIdAtom, () => counts.machines++),
      h.registry.subscribe(h.full.presentationsAtom, () => counts.full++),
      h.registry.subscribe(h.environmentIdsAtom, () => counts.ids++),
      h.registry.subscribe(h.identitiesAtom, () => counts.labels++),
      h.registry.subscribe(h.environmentsAtom, () => counts.connections++),
      h.registry.subscribe(h.pullRequestsSupportedAtom, () => counts.capability++),
    ];
    const initialIds = h.registry.get(h.environmentIdsAtom);
    const initialLabels = h.registry.get(h.identitiesAtom);
    try {
      for (let i = 0; i < 20; i++) {
        const next = config(false, `/workspace-${i}`);
        h.registry.set(h.configs(FIRST), next);
        expect(h.registry.get(h.full.presentationsAtom).get(FIRST)?.serverConfig).toBe(next);
        expect(h.registry.get(h.environmentIdsAtom)).toBe(initialIds);
        expect(h.registry.get(h.identitiesAtom)).toBe(initialLabels);
        h.registry.get(h.environmentsAtom);
        expect(h.registry.get(h.machineByIdAtom).get(FIRST)).toBe("desktop");
        expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(false);
      }
      expect(counts).toEqual({
        full: 20,
        ids: 0,
        labels: 0,
        connections: 0,
        capability: 0,
        machines: 0,
      });
      h.registry.set(h.catalog, {
        isReady: true,
        entries: new Map([
          [FIRST, entry(FIRST, "Renamed")],
          [SECOND, entry(SECOND)],
        ]),
      });
      expect(h.registry.get(h.identitiesAtom)[0]?.label).toBe("Renamed");
      expect(h.registry.get(h.environmentIdsAtom)).toBe(initialIds);
      expect(h.registry.get(h.environmentsAtom)[0]?.environmentLabel).toBe("Renamed");
      expect(counts.labels).toBe(1);
      expect(counts.ids).toBe(0);
    } finally {
      stops.forEach((stop) => stop());
      h.registry.dispose();
    }
  });

  it("keeps the connection the same object through config refreshes", () => {
    const h = harness();
    const atom = h.full.presentationAtom(FIRST);
    const stop = h.registry.subscribe(atom, () => {});
    try {
      const before = h.registry.get(atom)?.connection;
      h.registry.set(h.configs(FIRST), config(false, "/elsewhere"));
      expect(h.registry.get(atom)?.serverConfig?.cwd).toBe("/elsewhere");
      expect(h.registry.get(atom)?.connection).toBe(before);
      h.registry.set(
        h.state,
        AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE, phase: "offline" }),
      );
      expect(h.registry.get(atom)?.connection.phase).toBe("offline");
    } finally {
      stop();
      h.registry.dispose();
    }
  });

  it("keeps connected search targets stable through config refreshes and updates them on disconnect", () => {
    const h = harness();
    let changes = 0;
    const stop = h.registry.subscribe(h.connectedEnvironmentIdsAtom, () => changes++);
    try {
      expect(h.registry.get(h.connectedEnvironmentIdsAtom)).toEqual([]);
      h.registry.set(
        h.state,
        AsyncResult.success({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected",
          generation: 1,
        }),
      );
      const connected = h.registry.get(h.connectedEnvironmentIdsAtom);
      expect(connected).toEqual([FIRST, SECOND]);
      const connectionChanges = changes;
      expect(connectionChanges).toBeGreaterThan(0);
      for (let index = 0; index < 20; index++) {
        h.registry.set(h.configs(FIRST), config(false, `/workspace-${index}`));
        expect(h.registry.get(h.connectedEnvironmentIdsAtom)).toBe(connected);
      }
      expect(changes).toBe(connectionChanges);
      h.registry.set(h.state, AsyncResult.success(AVAILABLE_CONNECTION_STATE));
      expect(h.registry.get(h.connectedEnvironmentIdsAtom)).toEqual([]);
      expect(changes).toBeGreaterThan(connectionChanges);
    } finally {
      stop();
      h.registry.dispose();
    }
  });

  it("updates machine icons and preserves cached icons for disabled environments", () => {
    const h = harness();
    try {
      expect(h.registry.get(h.machineByIdAtom).get(FIRST)).toBe("desktop");
      h.registry.set(h.configs(FIRST), {
        ...config(),
        settings: { environmentIcon: "laptop" },
      } as ServerConfig);
      expect(h.registry.get(h.machineByIdAtom).get(FIRST)).toBe("laptop");
      h.registry.set(h.catalog, {
        isReady: true,
        entries: new Map([[FIRST, { ...entry(FIRST), enabled: false }]]),
      });
      expect(h.registry.get(h.machineByIdAtom)).toEqual(new Map([[FIRST, "laptop"]]));
      h.registry.set(h.configs(FIRST), null);
      expect(h.registry.get(h.machineByIdAtom).get(FIRST)).toBe("server");
    } finally {
      h.registry.dispose();
    }
  });

  it("tracks capabilities across environments, config loss and removal", () => {
    const h = harness();
    const stop = h.registry.subscribe(h.pullRequestsSupportedAtom, () => {});
    try {
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(false);
      h.registry.set(h.configs(FIRST), config(true));
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(true);
      // The first true result short-circuits: the second must be read when the first stops supporting it.
      h.registry.set(h.configs(SECOND), config(true));
      h.registry.set(h.configs(FIRST), null);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(true);
      h.registry.set(h.catalog, { isReady: true, entries: new Map([[FIRST, entry(FIRST)]]) });
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(false);
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([FIRST]);
      expect(h.registry.get(h.identitiesAtom)).toEqual([{ environmentId: FIRST, label: "first" }]);
      h.registry.set(h.catalog, {
        isReady: true,
        entries: new Map([
          [SECOND, entry(SECOND)],
          [FIRST, entry(FIRST)],
        ]),
      });
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([SECOND, FIRST]);
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(true);
      h.registry.set(h.configs(SECOND), config(false));
      expect(h.registry.get(h.pullRequestsSupportedAtom)).toBe(false);
      h.registry.set(h.catalog, { isReady: true, entries: new Map() });
      expect(h.registry.get(h.environmentIdsAtom)).toEqual([]);
      expect(h.registry.get(h.identitiesAtom)).toEqual([]);
      expect(h.registry.get(h.environmentsAtom)).toEqual([]);
    } finally {
      stop();
      h.registry.dispose();
    }
  });
});

describe("shown connection phase", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const at = (phase: "connected" | "connecting" | "backoff") =>
    AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE, desired: true, phase });

  it("hides a drop that recovers within two seconds and shows one that lasts", () => {
    vi.useFakeTimers();
    const h = harness();
    const seen: Array<string | null> = [];
    const stop = h.registry.subscribe(
      h.shownPhaseAtom(FIRST),
      (phase) => {
        seen.push(phase);
      },
      { immediate: true },
    );
    try {
      // The first connection was never up, so it is not hidden.
      h.registry.set(h.state, at("connecting"));
      h.registry.set(h.state, at("connected"));
      expect(seen).toEqual(["available", "connecting", "connected"]);

      h.registry.set(h.state, at("backoff"));
      vi.advanceTimersByTime(1_200);
      h.registry.set(h.state, at("connecting"));
      vi.advanceTimersByTime(700);
      // Anything that acts on the connection still sees that it is gone.
      expect(h.registry.get(h.connectedEnvironmentIdsAtom)).toEqual([]);
      expect(h.registry.get(h.shownPhasesAtom).get(FIRST)).toBe("connected");
      h.registry.set(h.state, at("connected"));
      vi.advanceTimersByTime(5_000);
      expect(seen).toHaveLength(3);

      // A new attempt does not restart the wait.
      h.registry.set(h.state, at("backoff"));
      vi.advanceTimersByTime(1_500);
      h.registry.set(h.state, at("connecting"));
      vi.advanceTimersByTime(500);
      expect(seen.at(-1)).not.toBe("connected");
      h.registry.set(h.state, at("connected"));
      expect(seen.at(-1)).toBe("connected");
    } finally {
      stop();
      h.registry.dispose();
    }
  });

  it("shows the drop at once when a silent connection was being checked before it", () => {
    vi.useFakeTimers();
    const h = harness();
    const seen: Array<string | null> = [];
    const checking = (silent: boolean) =>
      AsyncResult.success({
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        phase: "connected" as const,
        checking: silent,
      });
    h.registry.set(h.state, at("connected"));
    const stop = h.registry.subscribe(h.shownPhaseAtom(FIRST), (phase) => void seen.push(phase), {
      immediate: true,
    });
    try {
      h.registry.set(h.state, checking(true));
      vi.advanceTimersByTime(5_000);
      expect(seen).toEqual(["connected"]);
      h.registry.set(h.state, at("backoff"));
      expect(seen).toEqual(["connected", "reconnecting"]);
      // A silence that ended is no part of a later drop.
      h.registry.set(h.state, checking(true));
      vi.advanceTimersByTime(5_000);
      h.registry.set(h.state, checking(false));
      vi.advanceTimersByTime(5_000);
      h.registry.set(h.state, at("backoff"));
      expect(seen.at(-1)).toBe("connected");
    } finally {
      stop();
      h.registry.dispose();
    }
  });

  it("hides a drop under two seconds even when a subscriber mounts mid-drop after an earlier connection", () => {
    vi.useFakeTimers();
    const h = harness();
    h.registry.set(
      h.state,
      AsyncResult.success({
        ...AVAILABLE_CONNECTION_STATE,
        desired: true,
        hasConnected: true,
        phase: "backoff",
      }),
    );
    const seen: Array<string | null> = [];
    const stop = h.registry.subscribe(
      h.shownPhaseAtom(FIRST),
      (phase) => {
        seen.push(phase);
      },
      { immediate: true },
    );
    try {
      expect(seen).toEqual(["connected"]);
      vi.advanceTimersByTime(1_900);
      expect(seen).toEqual(["connected"]);
      vi.advanceTimersByTime(100);
      expect(seen).toEqual(["connected", "reconnecting"]);
    } finally {
      stop();
      h.registry.dispose();
    }
  });

  it("gives a screen the cause of a drop only once the drop is shown", () => {
    vi.useFakeTimers();
    const h = harness();
    h.registry.set(h.state, at("connected"));
    const seen: Array<string | null | undefined> = [];
    const stop = h.registry.subscribe(
      h.shownConnectionAtom(FIRST),
      (connection) => {
        seen.push(connection?.phase);
      },
      { immediate: true },
    );
    try {
      h.registry.set(h.state, at("backoff"));
      vi.advanceTimersByTime(1_200);
      h.registry.set(h.state, at("connecting"));
      h.registry.set(h.state, at("connected"));
      expect(seen).toEqual(["connected"]);

      h.registry.set(h.state, at("backoff"));
      vi.advanceTimersByTime(2_000);
      expect(seen).toEqual(["connected", "reconnecting"]);
      h.registry.set(h.state, at("connected"));
      expect(seen.at(-1)).toBe("connected");
    } finally {
      stop();
      h.registry.dispose();
    }
  });

  it.each(["available", "blocked"] as const)(
    "shows a connection started again after it was %s, instead of calling it connected",
    (stopped) => {
      vi.useFakeTimers();
      const h = harness();
      const to = (phase: "available" | "blocked" | "connecting" | "connected") =>
        h.registry.set(
          h.state,
          AsyncResult.success({
            ...AVAILABLE_CONNECTION_STATE,
            desired: phase !== "available",
            hasConnected: true,
            phase,
          }),
        );
      const seen: Array<string | null> = [];
      to("connected");
      const stop = h.registry.subscribe(
        h.shownPhaseAtom(FIRST),
        (phase) => {
          seen.push(phase);
        },
        { immediate: true },
      );
      try {
        to(stopped);
        to("connecting");
        expect(seen).toHaveLength(3);
        expect(seen.at(-1)).not.toBe("connected");
      } finally {
        stop();
        h.registry.dispose();
      }
    },
  );
});
