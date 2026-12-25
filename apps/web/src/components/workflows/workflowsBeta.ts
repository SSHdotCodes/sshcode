import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { environmentPresentations } from "../../state/presentation";

/** Global navigation shows the feature when any connected environment enables it. */
export function useWorkflowsBeta(environmentId?: EnvironmentId): boolean {
  return useAtomValue(environmentPresentations.presentationsAtom, (presentations) =>
    environmentId === undefined
      ? [...presentations.values()].some(
          (presentation) => presentation.serverConfig?.settings.workflowsBeta === true,
        )
      : presentations.get(environmentId)?.serverConfig?.settings.workflowsBeta === true,
  );
}
