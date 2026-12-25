import {
  AVAILABLE_CONNECTION_STATE,
  connectionProjectionPhase,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import {
  createEnvironmentShellAtoms,
  createEnvironmentSnapshotAtom,
  createShellEnvironmentAtoms,
  type EnvironmentShellState,
} from "@t3tools/client-runtime/state/shell";
import {
  type EnvironmentCatalogState,
  enabledEnvironmentIds,
} from "@t3tools/client-runtime/state/connections";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { isHostedStaticApp } from "../hostedPairing";
import { primaryEnvironmentPendingAtom } from "./primaryEnvironment";

export const shellEnvironment = createShellEnvironmentAtoms(connectionAtomRuntime);
export const environmentShell = createEnvironmentShellAtoms(connectionAtomRuntime);
export const environmentSnapshotAtom = createEnvironmentSnapshotAtom(environmentShell.stateAtom);

/** Whether every machine's chat list has arrived, or is known not to come for now. */
export function createAllEnvironmentShellsBootstrappedAtom(input: {
  readonly catalogAtom: Atom.Atom<AsyncResult.AsyncResult<EnvironmentCatalogState, unknown>>;
  readonly shellStateValueAtom: (environmentId: EnvironmentId) => Atom.Atom<EnvironmentShellState>;
  readonly connectionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, unknown>>;
  /** Saved machines load before this one registers: until then the lists cannot be complete. */
  readonly primaryPendingAtom: Atom.Atom<boolean>;
}) {
  return Atom.make((get) => {
    const catalog = AsyncResult.value(get(input.catalogAtom));
    if (Option.isNone(catalog) || !catalog.value.isReady || get(input.primaryPendingAtom)) {
      return false;
    }
    for (const environmentId of enabledEnvironmentIds(catalog.value)) {
      if (Option.isSome(get(input.shellStateValueAtom(environmentId)).snapshot)) {
        continue;
      }
      const connection = Option.getOrElse(
        AsyncResult.value(get(input.connectionStateAtom(environmentId))),
        () => AVAILABLE_CONNECTION_STATE,
      );
      if (connectionProjectionPhase(connection) !== "disconnected") {
        return false;
      }
      // A retrying environment is only transiently disconnected; give it its
      // first retries before letting the landing settle without its snapshot.
      if (connection.phase === "backoff" && connection.desired && connection.attempt <= 2) {
        return false;
      }
    }
    return true;
  }).pipe(Atom.withLabel("web-all-environment-shells-bootstrapped"));
}

export const allEnvironmentShellsBootstrappedAtom = createAllEnvironmentShellsBootstrappedAtom({
  catalogAtom: environmentCatalog.catalogAtom,
  shellStateValueAtom: environmentShell.stateValueAtom,
  connectionStateAtom: environmentCatalog.stateAtom,
  primaryPendingAtom: primaryEnvironmentPendingAtom,
});

export const environmentShellLoadedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    Option.isSome(get(environmentShell.stateValueAtom(environmentId)).snapshot),
  ).pipe(Atom.withLabel(`web-shell-loaded:${environmentId}`)),
);

/**
 * The persisted catalog can emit before platform discovery registers the primary environment.
 * Neither that gap nor an empty catalog proves a project is absent.
 */
function catalogIsComplete(
  catalog: EnvironmentCatalogState,
  requiresPrimaryEnvironment: boolean,
): boolean {
  if (!catalog.isReady || catalog.entries.size === 0) return false;
  return (
    !requiresPrimaryEnvironment ||
    Array.from(catalog.entries.values()).some(
      (entry) => entry.target._tag === "PrimaryConnectionTarget",
    )
  );
}

/**
 * Every enabled machine has sent its live projects or has settled offline. Prompt links wait for
 * it before they decide a repository is missing: one offline machine must not hold a link
 * forever. A machine that has not started connecting yet is "available", not offline.
 */
export const allReachableShellsLiveAtom = Atom.make((get) => {
  const catalog = get(environmentCatalog.catalogValueAtom);
  if (!catalogIsComplete(catalog, !isHostedStaticApp())) return false;
  for (const environmentId of enabledEnvironmentIds(catalog)) {
    const shell = get(environmentShell.stateValueAtom(environmentId));
    if (shell.status === "live" && Option.isSome(shell.snapshot)) continue;
    const state = AsyncResult.value(get(environmentCatalog.stateAtom(environmentId)));
    if (Option.isNone(state)) return false;
    const connection = state.value;
    const settledOffline =
      connection.phase === "offline" ||
      connection.phase === "blocked" ||
      (connection.phase === "backoff" && connection.attempt > 2);
    if (!settledOffline) return false;
  }
  return true;
}).pipe(Atom.withLabel("web-all-reachable-shells-live"));
