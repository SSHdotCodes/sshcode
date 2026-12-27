import type { EnvironmentId, WorkflowDefinition } from "@t3tools/contracts";
import { forgetKeptState } from "../../hooks/useKeptState";

/** Only a complete list can retire proposals, including those still being drawn. */
export function forgetMissingWorkflowProposals(
  environmentId: EnvironmentId,
  workflows: ReadonlyArray<WorkflowDefinition>,
) {
  const prefixes = [`workflow-compiling:${environmentId}:`, `workflow-proposal:${environmentId}:`];
  forgetKeptState((key) => {
    const prefix = prefixes.find((start) => key.startsWith(start));
    if (prefix === undefined) return false;
    const id = key.slice(prefix.length);
    return !workflows.some((workflow) => workflow.id === id);
  });
}
