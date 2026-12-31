import {
  resolveEnvironmentMachineKind,
  type EnvironmentMachineKind,
  type EnvironmentId,
  type ServerConfig,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { AVAILABLE_CONNECTION_STATE, type SupervisorConnectionState } from "../connection/model.ts";
import {
  connectionCatalogDisplayUrl,
  presentEnvironmentConnection,
  type EnvironmentConnectionPhase,
  type EnvironmentConnectionPresentation,
  type EnvironmentPresentation,
} from "../connection/presentation.ts";
import { createDelayedStatus } from "../delayedStatus.ts";
import type { EnvironmentCatalogState } from "./connections.ts";
import { hasRelayRoute } from "../connection/routes.ts";

function sameConnection(
  left: EnvironmentConnectionPresentation,
  right: EnvironmentConnectionPresentation,
): boolean {
  const keys = Object.keys(right) as ReadonlyArray<keyof EnvironmentConnectionPresentation>;
  return (
    keys.length === Object.keys(left).length &&
    keys.every((key) => Object.is(left[key], right[key]))
  );
}

function mapsEqual<K, V>(left: ReadonlyMap<K, V>, right: ReadonlyMap<K, V>): boolean {
  if (left.size !== right.size) {
    return false;
  }
  for (const [key, value] of left) {
    if (right.get(key) !== value) {
      return false;
    }
  }
  return true;
}

export function createEnvironmentPresentationAtoms<E>(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly stateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, E>>;
  /** Authoritative live server config, including streamed provider/settings updates. */
  readonly serverConfigValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
}) {
  const presentationAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const entry = get(input.catalogValueAtom).entries.get(environmentId);
      if (entry === undefined) {
        return null;
      }
      const state = Option.getOrElse(
        AsyncResult.value(get(input.stateAtom(environmentId))),
        () => AVAILABLE_CONNECTION_STATE,
      );
      const serverConfig = get(input.serverConfigValueAtom(environmentId));
      const connection: EnvironmentConnectionPresentation =
        entry.unsupportedReason === undefined
          ? presentEnvironmentConnection(state)
          : { phase: "unsupported", error: entry.unsupportedReason, traceId: null };
      const before = Option.getOrNull(get.self<EnvironmentPresentation | null>())?.connection;
      return {
        entry,
        // Kept as it was through refreshes of limits and settings, for those who read only this.
        connection:
          before !== undefined && sameConnection(before, connection) ? before : connection,
        ...(state.hasConnected === true ? { hasConnected: true as const } : {}),
        serverConfig,
      } satisfies EnvironmentPresentation;
    }).pipe(Atom.withLabel(`environment-presentation:${environmentId}`)),
  );

  let previous: ReadonlyMap<EnvironmentId, EnvironmentPresentation> = new Map();
  const presentationsAtom = Atom.make((get) => {
    const next = new Map<EnvironmentId, EnvironmentPresentation>();
    for (const environmentId of get(input.catalogValueAtom).entries.keys()) {
      const presentation = get(presentationAtom(environmentId));
      if (presentation !== null) {
        next.set(environmentId, presentation);
      }
    }
    if (mapsEqual(previous, next)) {
      return previous;
    }
    previous = next;
    return previous;
  }).pipe(Atom.withLabel("environment-presentations"));

  return {
    presentationAtom,
    presentationsAtom,
  };
}

export interface EnvironmentConnectionSummary {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly displayUrl: string;
  readonly isRelayManaged: boolean;
  readonly isEnabled: boolean;
  readonly hasConnected?: boolean;
  readonly connectionState: EnvironmentConnectionPhase;
  readonly connectionError: string | null;
  readonly connectionErrorTraceId: string | null;
}

export function projectEnvironmentConnectionSummary(
  environmentId: EnvironmentId,
  environment: EnvironmentPresentation,
): EnvironmentConnectionSummary {
  return {
    environmentId,
    environmentLabel: environment.entry.target.label,
    displayUrl: connectionCatalogDisplayUrl(environment.entry) ?? "",
    isRelayManaged: hasRelayRoute(environment.entry),
    isEnabled: environment.entry.enabled,
    connectionState: environment.connection.phase,
    ...(environment.hasConnected ? { hasConnected: true } : {}),
    connectionError: environment.connection.error,
    connectionErrorTraceId: environment.connection.traceId,
  };
}

/** How long a dropped connection may take to return before a client says that it is gone. */
const DROP_SHOW_DELAY_MS = 2_000;

/**
 * The connection phase to show, not to act on: a drop that recovers within two seconds stays
 * "connected". Sends, retries and permissions read the real phase.
 */
function createShownPhaseAtom(
  presentationAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentPresentation | null>,
) {
  return Atom.family((environmentId: EnvironmentId) =>
    Atom.make<EnvironmentConnectionPhase | null>((get) => {
      let phase: EnvironmentConnectionPhase | null = null;
      // Opened during a drop: the connection was up, so the drop still gets its two seconds.
      let wasConnected = get.once(presentationAtom(environmentId))?.hasConnected === true;
      let lasting = false;
      const dropped = () =>
        wasConnected && (phase === "connecting" || phase === "reconnecting" || phase === "offline");
      const shown = () => (dropped() && !lasting ? "connected" : phase);
      const drop = createDelayedStatus<true>((status) => {
        lasting = status !== null;
        get.setSelf(shown());
      }, DROP_SHOW_DELAY_MS);
      get.addFinalizer(drop.dispose);
      const read = (presentation: EnvironmentPresentation | null) => {
        phase = presentation?.connection.phase ?? null;
        if (phase === "connected") wasConnected = true;
        else if (!dropped()) wasConnected = false;
        // Already said to be silent, a drop is no news and needs no wait of its own.
        const troubled = dropped() || presentation?.connection.checking === true;
        drop.update(troubled ? "dropped" : "steady", troubled ? true : null);
      };
      get.subscribe(presentationAtom(environmentId), (presentation) => {
        read(presentation);
        get.setSelf(shown());
      });
      read(get.once(presentationAtom(environmentId)));
      return shown();
    }).pipe(Atom.withLabel(`environment-shown-phase:${environmentId}`)),
  );
}

const STILL_CONNECTED: EnvironmentConnectionPresentation = {
  phase: "connected",
  error: null,
  traceId: null,
};

// Keep list membership and connection chrome independent of provider/config refreshes.
export function createEnvironmentSummaryAtoms(input: {
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly presentationAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<EnvironmentPresentation | null>;
}) {
  const shownPhaseAtom = createShownPhaseAtom(input.presentationAtom);
  /** The whole connection by the same rule, for screens that also name the cause. */
  const shownConnectionAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const connection = get(input.presentationAtom(environmentId))?.connection ?? null;
      return connection !== null && get(shownPhaseAtom(environmentId)) === "connected"
        ? STILL_CONNECTED
        : connection;
    }).pipe(Atom.withLabel(`environment-shown-connection:${environmentId}`)),
  );
  const environmentIdsAtom = Atom.make((get) => {
    const next = [...get(input.catalogValueAtom).entries.keys()];
    const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentId>>());
    return previous !== null &&
      previous.length === next.length &&
      next.every((id, index) => id === previous[index])
      ? previous
      : next;
  });
  const identitiesAtom = Atom.make((get) => {
    const next = [...get(input.catalogValueAtom).entries].map(([environmentId, entry]) => ({
      environmentId,
      label: entry.target.label,
    }));
    const previous = Option.getOrNull(
      get.self<ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }>>(),
    );
    return previous !== null &&
      previous.length === next.length &&
      next.every(
        (value, index) =>
          value.environmentId === previous[index]?.environmentId &&
          value.label === previous[index]?.label,
      )
      ? previous
      : next;
  });
  const environmentAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const presentation = get(input.presentationAtom(environmentId));
      if (presentation === null) return null;
      const next = projectEnvironmentConnectionSummary(environmentId, presentation);
      const previous = Option.getOrNull(get.self<EnvironmentConnectionSummary | null>());
      // Provider refreshes and transport heartbeats do not change connection UI.
      if (
        previous !== null &&
        previous.environmentId === next.environmentId &&
        previous.environmentLabel === next.environmentLabel &&
        previous.displayUrl === next.displayUrl &&
        previous.isRelayManaged === next.isRelayManaged &&
        previous.isEnabled === next.isEnabled &&
        previous.connectionState === next.connectionState &&
        previous.hasConnected === next.hasConnected &&
        previous.connectionError === next.connectionError &&
        previous.connectionErrorTraceId === next.connectionErrorTraceId
      )
        return previous;
      return next;
    }),
  );
  const environmentsAtom = Atom.make((get) => {
    const next: Array<EnvironmentConnectionSummary> = [];
    for (const environmentId of get(input.catalogValueAtom).entries.keys()) {
      const environment = get(environmentAtom(environmentId));
      if (environment !== null) next.push(environment);
    }
    const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentConnectionSummary>>());
    return previous !== null &&
      previous.length === next.length &&
      next.every((value, index) => value === previous[index])
      ? previous
      : next;
  }).pipe(Atom.withLabel("environment-connection-summaries"));
  const connectedEnvironmentIdsAtom = Atom.make((get) => {
    const next = get(environmentIdsAtom).filter(
      (id) => get(environmentAtom(id))?.connectionState === "connected",
    );
    const previous = Option.getOrNull(get.self<ReadonlyArray<EnvironmentId>>());
    return previous !== null &&
      previous.length === next.length &&
      next.every((id, index) => id === previous[index])
      ? previous
      : next;
  });
  const machineByIdAtom = Atom.make((get) => {
    const next = new Map(
      get(environmentIdsAtom).map(
        (environmentId) =>
          [
            environmentId,
            resolveEnvironmentMachineKind(
              get(input.presentationAtom(environmentId))?.serverConfig ?? null,
            ),
          ] as const,
      ),
    );
    const previous = Option.getOrNull(
      get.self<ReadonlyMap<EnvironmentId, EnvironmentMachineKind>>(),
    );
    return previous !== null && mapsEqual(previous, next) ? previous : next;
  });
  const shownPhasesAtom = Atom.make((get) => {
    const next = new Map<EnvironmentId, EnvironmentConnectionPhase>();
    for (const environmentId of get(environmentIdsAtom)) {
      const phase = get(shownPhaseAtom(environmentId));
      if (phase !== null) next.set(environmentId, phase);
    }
    const previous = Option.getOrNull(
      get.self<ReadonlyMap<EnvironmentId, EnvironmentConnectionPhase>>(),
    );
    return previous !== null && mapsEqual(previous, next) ? previous : next;
  });
  const pullRequestsSupportedAtom = Atom.make((get) =>
    get(environmentIdsAtom).some(
      (environmentId) =>
        get(input.presentationAtom(environmentId))?.serverConfig?.environment.capabilities
          .pullRequests === true,
    ),
  );
  return {
    environmentIdsAtom,
    connectedEnvironmentIdsAtom,
    identitiesAtom,
    environmentsAtom,
    machineByIdAtom,
    pullRequestsSupportedAtom,
    shownPhaseAtom,
    shownPhasesAtom,
    shownConnectionAtom,
  };
}
