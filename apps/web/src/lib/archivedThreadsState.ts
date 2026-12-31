import { useAtomValue } from "@effect/atom-react";
import {
  type ArchivedSnapshotEntry,
  createArchivedThreadSnapshotsAtomFamily,
  makeArchivedThreadsEnvironmentKey,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId } from "@t3tools/contracts";
import { useCallback, useMemo } from "react";

import { orchestrationEnvironment } from "../state/orchestration";
import { environmentPresentations } from "../state/presentation";
import { environmentShell } from "../state/shell";
import { appAtomRegistry } from "../rpc/atomRegistry";

function archivedSnapshotAtom(environmentId: EnvironmentId) {
  return orchestrationEnvironment.archivedShellSnapshot({
    environmentId,
    input: {},
  });
}

const archivedSnapshotsAtom = createArchivedThreadSnapshotsAtomFamily({
  getSnapshotAtom: archivedSnapshotAtom,
  getShellStateAtom: environmentShell.stateValueAtom,
  getPresentationAtom: environmentPresentations.presentationAtom,
  labelPrefix: "web:archived-thread-snapshots",
});

export function refreshArchivedThreadsForEnvironment(environmentId: EnvironmentId): void {
  appAtomRegistry.refresh(archivedSnapshotAtom(environmentId));
}

export function useArchivedThreadSnapshots(environmentIds: ReadonlyArray<EnvironmentId>): {
  readonly snapshots: ReadonlyArray<ArchivedSnapshotEntry>;
  readonly error: string | null;
  readonly failedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly isLoading: boolean;
  readonly refresh: () => void;
} {
  const environmentKey = useMemo(
    () => makeArchivedThreadsEnvironmentKey(environmentIds),
    [environmentIds],
  );
  const result = useAtomValue(archivedSnapshotsAtom(environmentKey));
  const refresh = useCallback(() => {
    for (const environmentId of environmentIds) {
      appAtomRegistry.refresh(archivedSnapshotAtom(environmentId));
    }
  }, [environmentIds]);

  return {
    ...result,
    refresh,
  };
}

export interface ArchivedThreadGroup<
  TProject extends { readonly title: string; readonly workspaceRoot?: string | null },
  TThread extends { readonly title: string; readonly environmentId: EnvironmentId },
> {
  readonly project: TProject;
  readonly threads: ReadonlyArray<TThread>;
}

/**
 * Filters archived thread groups by case-insensitive whitespace-separated terms across
 * thread title, project title, workspace path, computer name and their displayed labels.
 */
export function filterArchivedThreadGroups<
  TProject extends { readonly title: string; readonly workspaceRoot?: string | null },
  TThread extends { readonly title: string; readonly environmentId: EnvironmentId },
>(
  groups: ReadonlyArray<ArchivedThreadGroup<TProject, TThread>>,
  query: string,
  environmentLabels: ReadonlyMap<EnvironmentId, string>,
  displayed?: {
    project: (project: TProject) => string;
    thread: (thread: TThread) => string;
  },
): ReadonlyArray<ArchivedThreadGroup<TProject, TThread>> {
  const terms = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((term) => term.length > 0);
  if (terms.length === 0) return groups;
  return groups.flatMap((group) => {
    const projectHaystack =
      `${group.project.title} ${group.project.workspaceRoot ?? ""} ${displayed?.project(group.project) ?? ""}`.toLowerCase();
    const matching = group.threads.filter((thread) => {
      const envLabel = environmentLabels.get(thread.environmentId) ?? thread.environmentId;
      const haystack =
        `${thread.title} ${projectHaystack} ${envLabel} ${displayed?.thread(thread) ?? ""}`.toLowerCase();
      return terms.every((term) => haystack.includes(term));
    });
    return matching.length > 0 ? [{ project: group.project, threads: matching }] : [];
  });
}
