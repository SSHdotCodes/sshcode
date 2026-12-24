import type { ModelSelection, ProviderInstanceId } from "@t3tools/contracts";

/** The menu entry, the same on the Mac and the phone. */
export const RESTART_AGENT_LABEL = "Restart agent";
/** Said once the server took the stop. A stop that fails after that shows in the chat. */
export const RESTART_AGENT_DONE = {
  title: "The agent will restart",
  description: "Your next message restarts the agent and keeps this conversation.",
} as const;

/**
 * Stopping the provider process keeps the conversation: the next message spawns a
 * fresh one that resumes it and reloads skills, plugins and MCP servers. The fresh
 * workspace scan updates the composer's slash menu; without the chat's project
 * there is no folder to scan.
 */
export function restartAgentSteps(
  thread: {
    readonly runtime: { readonly providerInstanceId?: ProviderInstanceId | undefined } | null;
    readonly modelSelection: Pick<ModelSelection, "instanceId">;
    readonly worktreePath: string | null;
  },
  project: { readonly workspaceRoot: string } | null | undefined,
) {
  return {
    stop: thread.runtime !== null,
    refresh: project
      ? {
          instanceId: thread.runtime?.providerInstanceId ?? thread.modelSelection.instanceId,
          cwd: thread.worktreePath ?? project.workspaceRoot,
          fresh: true as const,
        }
      : null,
  };
}
