import { buildFileLinkParentSuffixByPath } from "@t3tools/shared/fileLinks";
import type { usePrivacyLabel } from "../../hooks/usePrivacyMode";
import type { EnvironmentPresentation } from "../../state/environments";
import type { ResolvedSettingsScope, SettingsScopeSearch } from "./settingsScope";

type ScopeEnvironment = Pick<EnvironmentPresentation, "environmentId" | "label" | "displayUrl">;

export function settingsScopeEnvironmentLabel(
  environment: ScopeEnvironment,
  environments: readonly ScopeEnvironment[],
) {
  const duplicate = environments.some(
    (other) =>
      other.environmentId !== environment.environmentId && other.label === environment.label,
  );
  return duplicate
    ? `${environment.label} · ${environment.displayUrl ?? environment.environmentId}`
    : environment.label;
}

/** Keep unique project names short. Two checkouts can share both a name and a folder name. */
export function settingsProjectLabels<
  T extends {
    readonly id: string;
    readonly title: string;
    readonly projectKey?: string;
    readonly displayName?: string;
    readonly workspaceRoot: string;
    readonly environmentId: ScopeEnvironment["environmentId"];
  },
>(
  projects: readonly T[],
  environments: readonly ScopeEnvironment[],
  privateLabel: ReturnType<typeof usePrivacyLabel>,
) {
  const pathOf = (project: T) => project.workspaceRoot.replaceAll("\\", "/").replace(/\/$/, "");
  const byName = new Map<string, T[]>();
  for (const project of projects) {
    const name = project.displayName ?? project.title;
    const matches = byName.get(name);
    if (matches) matches.push(project);
    else byName.set(name, [project]);
  }
  const labels = new Map<T, string>();
  for (const [name, matches] of byName) {
    const parents =
      matches.length > 1 ? buildFileLinkParentSuffixByPath(matches.map(pathOf)) : null;
    for (const project of matches) {
      let label = name;
      if (parents) {
        const path = pathOf(project);
        const folder = path.split("/").at(-1) || "/";
        const parent = parents.get(path);
        label += " · " + (parent ? parent + "/" + folder : folder);
        if (matches.some((other) => other !== project && pathOf(other) === path)) {
          const computer = environments.find(
            (entry) => entry.environmentId === project.environmentId,
          );
          label +=
            " · " +
            (computer
              ? settingsScopeEnvironmentLabel(computer, environments)
              : project.environmentId);
        }
      }
      labels.set(project, privateLabel("Project", project.projectKey ?? project.id, label));
    }
  }
  return labels;
}

/**
 * The switched-on computers a change made now does not reach, because they are away. One that is
 * still opening its first connection is not away yet, and one that is switched off was left out
 * on purpose.
 */
export function awayScopeEnvironments<
  T extends {
    readonly entry: { readonly enabled: boolean };
    readonly connection: Pick<EnvironmentPresentation["connection"], "phase">;
  },
>(environments: readonly T[]): readonly T[] {
  return environments.filter(
    ({ entry, connection }) =>
      entry.enabled && connection.phase !== "connected" && connection.phase !== "connecting",
  );
}

/**
 * The machines an "All environments" change reaches, for the scope sentence:
 * "Mac", "Mac and Workstation", "Mac, Workstation and Pi", "Mac, Workstation and 2 more".
 */
export function formatScopeMachineList(labels: readonly string[]): string {
  const [first, second] = labels;
  if (first === undefined) return "none connected";
  if (second === undefined) return first;
  if (labels.length <= 3) return `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;
  return `${first}, ${second} and ${labels.length - 2} more`;
}

export const ALL_ENVIRONMENTS_VALUE = "all";
export const ALL_PROJECTS_VALUE = "all";

/**
 * The environment axis: `all` or an environment id. A legacy checkout link
 * without `machine` still names one environment, which the resolver supplies.
 */
export function environmentAxisValue(
  search: SettingsScopeSearch,
  resolvedEnvironmentId?: string | null,
): string {
  return search.machine ?? resolvedEnvironmentId ?? ALL_ENVIRONMENTS_VALUE;
}

/** The project axis: `all` or a project key. */
export function projectAxisValue(search: SettingsScopeSearch): string {
  return search.project ?? ALL_PROJECTS_VALUE;
}

/** Choosing an environment keeps the project; a pre-existing checkout narrowing is dropped. */
export function selectEnvironmentAxis(
  search: SettingsScopeSearch,
  value: string,
): SettingsScopeSearch {
  const next: SettingsScopeSearch = {};
  if (search.project) next.project = search.project;
  if (value !== ALL_ENVIRONMENTS_VALUE) next.machine = value;
  return next;
}

/** Choosing a project keeps the environment axis. */
export function selectProjectAxis(search: SettingsScopeSearch, value: string): SettingsScopeSearch {
  const next: SettingsScopeSearch = {};
  if (value !== ALL_PROJECTS_VALUE) next.project = value;
  if (search.machine) next.machine = search.machine;
  return next;
}

/** Provider configuration always belongs to one environment, including project scopes. */
export function selectSingleEnvironmentScope(
  search: SettingsScopeSearch,
  scope: ResolvedSettingsScope,
  environments: readonly {
    readonly environmentId: EnvironmentPresentation["environmentId"];
    readonly connection: Pick<EnvironmentPresentation["connection"], "phase">;
  }[],
  primaryEnvironmentId: string | null,
): SettingsScopeSearch {
  if (search.machine || scope.kind === "unavailable") return search;
  const selectedIds = new Set(scope.environmentIds);
  const candidates = environments.filter((environment) =>
    selectedIds.has(environment.environmentId),
  );
  const selected =
    candidates.find((environment) => environment.environmentId === primaryEnvironmentId) ??
    candidates.find((environment) => environment.connection.phase === "connected") ??
    candidates[0];
  return selected ? { ...search, machine: selected.environmentId } : search;
}
