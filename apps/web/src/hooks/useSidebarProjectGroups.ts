import { useAtomValue } from "@effect/atom-react";
import { usePrivacyLabel } from "./usePrivacyMode";
import { useMemo, useState } from "react";

import { orderItemsByPreferredIds, sortSidebarV2ProjectGroups } from "../components/Sidebar.logic";
import { createKeeper } from "../lib/keepValue";
import { arrayElementsEqual } from "@t3tools/client-runtime/state/entities";
import { getProjectOrderKey, selectProjectGroupingSettings } from "../logicalProject";
import { buildSidebarProjectSnapshots } from "../sidebarProjectGrouping";
import { useEnvironmentIdentities, usePrimaryEnvironmentId } from "../state/environments";
import { useProjects } from "../state/entities";
import { environmentThreadShells } from "../state/threads";
import { legacyProjectCwdPreferenceKey, useUiStateStore } from "../uiStateStore";
import { useClientSettings } from "./useSettings";

/** The sidebar's project groups, in the order the sidebar shows them. */
export function useSidebarProjectGroups() {
  const projects = useProjects();
  const projectOrder = useUiStateStore((store) => store.projectOrder);
  const sortOrder = useClientSettings((s) => s.sidebarProjectSortOrder);
  const groupingSettings = useClientSettings(selectProjectGroupingSettings);
  const environments = useEnvironmentIdentities();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const orderedProjects = useMemo(
    () =>
      orderItemsByPreferredIds({
        items: projects,
        preferredIds: projectOrder,
        getId: getProjectOrderKey,
        getPreferenceIds: (project) => [
          getProjectOrderKey(project),
          legacyProjectCwdPreferenceKey(project.workspaceRoot),
        ],
      }),
    [projectOrder, projects],
  );
  const privateLabel = usePrivacyLabel();
  const unsortedGroups = useMemo(() => {
    const labels = new Map(
      environments.map(
        (environment) =>
          [
            environment.environmentId,
            privateLabel("Computer", environment.environmentId, environment.label),
          ] as const,
      ),
    );
    return buildSidebarProjectSnapshots({
      projects: sortOrder === "manual" ? orderedProjects : projects,
      groupScratchProjects: true,
      settings: groupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: (environmentId) => labels.get(environmentId) ?? null,
    });
  }, [
    environments,
    groupingSettings,
    orderedProjects,
    primaryEnvironmentId,
    privateLabel,
    projects,
    sortOrder,
  ]);
  // Compare the groups inside the subscription. A step of a running chat
  // changes its shell, but usually leaves the order of the projects alone.
  const [keepGroups] = useState(() => createKeeper<typeof unsortedGroups>(arrayElementsEqual));
  return useAtomValue(environmentThreadShells.topLevelThreadShellsAtom, (threads) => {
    if (sortOrder === "manual") return unsortedGroups;
    return keepGroups(sortSidebarV2ProjectGroups(unsortedGroups, threads, sortOrder));
  });
}
