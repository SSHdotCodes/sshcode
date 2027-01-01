import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentPresentation,
  observeConnection,
} from "@t3tools/client-runtime/connection";
import {
  createEnvironmentPresentationAtoms,
  createEnvironmentSummaryAtoms,
} from "@t3tools/client-runtime/state/presentation";
import type { EnvironmentId, OrchestrationV2PendingBackgroundTask } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { serverEnvironment } from "./server";

const observations = Atom.family((id: EnvironmentId) =>
  observeConnection(environmentCatalog.stateAtom(id)),
);
const noIssue = Atom.make(null);

export function useConnectionIssue(id: EnvironmentId | null) {
  return useAtomValue(id === null ? noIssue : observations(id), (value) => value?.issue ?? null);
}

export const environmentPresentations = createEnvironmentPresentationAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  stateAtom: Atom.family((id: EnvironmentId) =>
    Atom.map(observations(id), (value) => value.result),
  ),
  serverConfigValueAtom: serverEnvironment.configValueAtom,
});

export const environmentSummaries = createEnvironmentSummaryAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  presentationAtom: environmentPresentations.presentationAtom,
});

const noRemoteWork = Atom.make(undefined);
export function useBackgroundComputerPhases(
  tasks: readonly OrchestrationV2PendingBackgroundTask[],
) {
  const remote = tasks.some((task) => task.kind === "subagent" && task.remoteEnvironmentId);
  return useAtomValue(remote ? environmentSummaries.shownPhasesAtom : noRemoteWork);
}

const EMPTY_ENVIRONMENT_PRESENTATION_ATOM = Atom.make<EnvironmentPresentation | null>(null).pipe(
  Atom.withLabel("web-environment-presentation:empty"),
);

/** One part of a computer's state, so a refresh of its limits or settings does not redraw the caller. */
export function useEnvironmentPresentationValue<A>(
  environmentId: EnvironmentId | null,
  select: (presentation: EnvironmentPresentation | null) => A,
): A {
  return useAtomValue(
    environmentId === null
      ? EMPTY_ENVIRONMENT_PRESENTATION_ATOM
      : environmentPresentations.presentationAtom(environmentId),
    select,
  );
}

export function useEnvironmentPresentation(environmentId: EnvironmentId | null) {
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const presentation = useAtomValue(
    environmentId === null
      ? EMPTY_ENVIRONMENT_PRESENTATION_ATOM
      : environmentPresentations.presentationAtom(environmentId),
  );
  return {
    isReady: catalog.isReady,
    presentation,
  };
}
