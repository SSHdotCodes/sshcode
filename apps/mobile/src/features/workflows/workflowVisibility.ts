import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { threadSearchMatchKey } from "@t3tools/client-runtime/state/thread-search";

/** Provenance survives run-history pruning. Normal-chat leads retain their source. */
export function isWorkflowThread(thread: Pick<EnvironmentThreadShell, "source">) {
  return String(thread.source.creationSource) === "workflows";
}

/**
 * A chat Workflows started that no other chat started: a run's lead. It lists like any chat,
 * as on the Mac; the agents under it stay out, like subagents.
 */
export function isWorkflowLeadThread(thread: Pick<EnvironmentThreadShell, "source" | "lineage">) {
  return isWorkflowThread(thread) && thread.lineage.parentThreadId === null;
}

/** A workflow chat kept out of chat lists: any but a run's lead. */
export function isHiddenWorkflowThread(thread: Pick<EnvironmentThreadShell, "source" | "lineage">) {
  return isWorkflowThread(thread) && !isWorkflowLeadThread(thread);
}

export function workflowListHiddenKeys(threads: readonly EnvironmentThreadShell[]) {
  const roots = new Set(
    threads
      .filter(isWorkflowThread)
      .map((thread) =>
        threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
      ),
  );
  return new Set(
    threads
      .filter(
        (thread) =>
          isHiddenWorkflowThread(thread) ||
          (thread.lineage.rootThreadId !== thread.id &&
            roots.has(
              threadSearchMatchKey({
                environmentId: thread.environmentId,
                threadId: thread.lineage.rootThreadId,
              }),
            )),
      )
      .map((thread) =>
        threadSearchMatchKey({ environmentId: thread.environmentId, threadId: thread.id }),
      ),
  );
}
