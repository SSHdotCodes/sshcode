import { displayThreadTitle } from "@t3tools/client-runtime/privacy";
import { foldSearchText } from "@t3tools/shared/path";
import type { ArchivedSnapshotEntry } from "@t3tools/client-runtime/state/threads";
import {
  scopeProject,
  scopeThreadShell,
  type EnvironmentProject,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { ProjectId, type EnvironmentId } from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as Order from "effect/Order";

import { scopedProjectKey } from "../../lib/scopedEntities";

export type ArchivedThreadSortOrder = "newest" | "oldest";

export interface ArchivedThreadGroup {
  readonly key: string;
  readonly project: EnvironmentProject;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
}

const REMOVED_PROJECT_ID = ProjectId.make("__removed_project__");

/** Keeps archived chats in sight after their project is gone, to open, bring back or delete. */
function removedProject(environmentId: EnvironmentId): EnvironmentProject {
  return {
    environmentId,
    id: REMOVED_PROJECT_ID,
    title: "Removed project",
    workspaceRoot: "",
    defaultModelSelection: null,
    scripts: [],
    createdAt: "",
    updatedAt: "",
  };
}

function archiveTimestamp(thread: EnvironmentThreadShell): number {
  const timestamp = Date.parse(thread.archivedAt ?? thread.updatedAt);
  return Number.isNaN(timestamp) ? 0 : timestamp;
}

function matchesTerms(values: ReadonlyArray<string | null>, terms: ReadonlyArray<string>): boolean {
  if (terms.length === 0) return true;
  const haystack = foldSearchText(
    values.filter((value): value is string => value !== null).join(" "),
  );
  return terms.every((term) => haystack.includes(term));
}

export function buildArchivedThreadGroups(input: {
  readonly snapshots: ReadonlyArray<ArchivedSnapshotEntry>;
  readonly environmentLabels: Readonly<Record<string, string>>;
  readonly environmentId: EnvironmentId | null;
  readonly searchQuery: string;
  readonly sortOrder: ArchivedThreadSortOrder;
}): ReadonlyArray<ArchivedThreadGroup> {
  const terms = foldSearchText(input.searchQuery.trim()).split(/\s+/).filter(Boolean);
  const groups: ArchivedThreadGroup[] = [];

  for (const entry of input.snapshots) {
    if (input.environmentId !== null && input.environmentId !== entry.environmentId) {
      continue;
    }

    const environmentLabel = input.environmentLabels[entry.environmentId] ?? null;
    const knownProjectIds = new Set(entry.snapshot.projects.map((project) => project.id));
    const threadsByProjectId = new Map<ProjectId, EnvironmentThreadShell[]>();
    for (const thread of entry.snapshot.threads) {
      if (thread.archivedAt === null) {
        continue;
      }
      const projectId = knownProjectIds.has(thread.projectId)
        ? thread.projectId
        : REMOVED_PROJECT_ID;
      const threads = threadsByProjectId.get(projectId) ?? [];
      threads.push(scopeThreadShell(entry.environmentId, thread));
      threadsByProjectId.set(projectId, threads);
    }

    const projects = entry.snapshot.projects.map((project) =>
      scopeProject(entry.environmentId, project),
    );
    for (const project of [...projects, removedProject(entry.environmentId)]) {
      const projectThreads = threadsByProjectId.get(project.id) ?? [];
      const groupMatches = matchesTerms(
        [project.title, project.workspaceRoot, environmentLabel],
        terms,
      );
      const matchingThreads = groupMatches
        ? projectThreads
        : projectThreads.filter((thread) => matchesTerms([thread.title, thread.branch], terms));

      if (matchingThreads.length === 0) {
        continue;
      }

      const timestampOrder = input.sortOrder === "newest" ? Order.flip(Order.Number) : Order.Number;
      groups.push({
        key: scopedProjectKey(project.environmentId, project.id),
        project,
        threads: Arr.sort(
          matchingThreads,
          Order.mapInput(
            Order.Struct({ timestamp: timestampOrder, title: Order.String, id: Order.String }),
            (thread: EnvironmentThreadShell) => ({
              timestamp: archiveTimestamp(thread),
              title: displayThreadTitle(thread.title),
              id: thread.id,
            }),
          ),
        ),
      });
    }
  }

  const timestampOrder = input.sortOrder === "newest" ? Order.flip(Order.Number) : Order.Number;
  return Arr.sort(
    groups,
    Order.mapInput(
      Order.Struct({ timestamp: timestampOrder, title: Order.String, key: Order.String }),
      (group: ArchivedThreadGroup) => ({
        timestamp: group.threads[0] ? archiveTimestamp(group.threads[0]) : 0,
        title: group.project.title,
        key: group.key,
      }),
    ),
  );
}
