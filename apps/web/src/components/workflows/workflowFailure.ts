import { toastManager } from "../ui/toast";
import type { WorkflowResult } from "./useWorkflows";

export const CHECK_WORKFLOWS = "Check Workflows before trying again.";

/** User actions get one answer. Background saves have their own retry and status. */
export function reportWorkflowFailure(
  result: Extract<WorkflowResult<unknown>, { ok: false }>,
  title: string,
  /** The title without names, for a window that hides them. */
  hiddenTitle = title,
) {
  if (result.interrupted) {
    toastManager.add({
      type: "warning",
      title: "Could not confirm the change",
      description: CHECK_WORKFLOWS,
    });
    return;
  }
  toastManager.add({
    type: "error",
    title,
    description: result.issues[0]?.message ?? result.message,
    data: { whenNamesHidden: { title: hiddenTitle, description: "Error details hidden." } },
  });
}
