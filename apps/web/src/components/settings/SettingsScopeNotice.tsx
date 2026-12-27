import { usePrivacyLabel } from "../../hooks/usePrivacyMode";
import { Button } from "../ui/button";
import { Alert, AlertAction, AlertDescription } from "../ui/alert";
import { SettingsPageContainer } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";
import { useEnvironments } from "../../state/environments";
import { ChevronRightIcon } from "lucide-react";
import { ProjectFavicon } from "../ProjectFavicon";
import { projectGroupsSpanEnvironments } from "../../sidebarProjectGrouping";
import { settingsScopeEnvironmentLabel } from "./settingsScopeAxis";
import type { SettingsScopeSearch } from "./settingsScope";
import { useSettingsProjectGroups } from "./useSettingsProjectGroups";
import { useLocation, useNavigate } from "@tanstack/react-router";
import type { EnvironmentId } from "@t3tools/contracts";

/** Offer an explicit target change when a category has no settings at this scope. */
export function SettingsScopeNotice({
  children,
  target,
  targetId,
  eligibleEnvironmentIds,
}: {
  children: string;
  target: "environment" | "all" | "project" | "checkout";
  targetId?: string;
  eligibleEnvironmentIds?: readonly EnvironmentId[];
}) {
  const { selectScope, search } = useSettingsScope();
  const navigate = useNavigate({ from: "/settings" });
  const pathname = useLocation({ select: (location) => location.pathname });
  const { environments } = useEnvironments();
  const groups = useSettingsProjectGroups();
  const privateLabel = usePrivacyLabel();
  const choose = (next: SettingsScopeSearch) => {
    if (targetId) void navigate({ to: pathname, search: () => next, hash: targetId });
    else selectScope(next);
  };
  if (target === "project" || target === "checkout") {
    const showComputer = target === "checkout" || projectGroupsSpanEnvironments(groups);
    const rows =
      target === "project"
        ? groups.map((group) => ({
            group,
            members: group.memberProjects,
            next: { project: group.projectKey },
          }))
        : groups
            .filter((group) => !search.project || group.projectKey === search.project)
            .flatMap((group) =>
              group.memberProjects.map((member) => ({
                group,
                members: [member],
                next: {
                  project: group.projectKey,
                  machine: member.environmentId,
                  checkout: member.physicalProjectKey,
                },
              })),
            );
    return (
      <SettingsPageContainer>
        <section className="@container">
          <div role="status" className="px-3 pb-3 sm:px-4">
            <h2 className="text-sm font-medium">
              {target === "project" ? "Choose a project" : "Choose a checkout"}
              <span className="ml-2 text-xs font-normal tabular-nums text-muted-foreground">
                {rows.length}
              </span>
            </h2>
            <p className="mt-1 text-xs text-muted-foreground">{children}</p>
          </div>
          {rows.length > 0 ? (
            <ul className="divide-y divide-border/60 border-y border-border/60">
              {rows.map(({ group, members, next }) => (
                <li key={JSON.stringify(next)}>
                  <button
                    type="button"
                    onClick={() => choose(next)}
                    className="group flex min-h-12 w-full items-center gap-3 px-3 py-2 text-left outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-4"
                  >
                    <ProjectFavicon project={group} className="size-5 shrink-0" />
                    <span className="grid min-w-0 flex-1 items-center gap-x-4 gap-y-0.5 wrap-anywhere @2xl:grid-cols-[36%_1fr]">
                      <span className="text-sm font-medium">
                        {privateLabel("Project", group.projectKey, group.displayName)}
                      </span>
                      <span className="grid gap-1 text-xs text-muted-foreground">
                        {members.map((member) => {
                          const computer = environments.find(
                            (entry) => entry.environmentId === member.environmentId,
                          );
                          return (
                            <span
                              key={member.physicalProjectKey}
                              className="flex items-baseline justify-between gap-3"
                            >
                              <span>
                                {privateLabel("Folder", member.workspaceRoot, member.workspaceRoot)}
                              </span>
                              {showComputer ? (
                                <span className="max-w-[40%] shrink-0 text-right">
                                  {privateLabel(
                                    "Computer",
                                    member.environmentId,
                                    computer
                                      ? settingsScopeEnvironmentLabel(computer, environments)
                                      : (member.environmentLabel ?? "Computer"),
                                  )}
                                </span>
                              ) : null}
                            </span>
                          );
                        })}
                      </span>
                    </span>
                    <ChevronRightIcon
                      aria-hidden
                      className="size-3.5 shrink-0 text-muted-foreground group-hover:text-foreground"
                    />
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      </SettingsPageContainer>
    );
  }
  const choices: { label: string; search: SettingsScopeSearch }[] =
    target === "environment"
      ? environments
          .filter(
            (entry) =>
              eligibleEnvironmentIds === undefined ||
              eligibleEnvironmentIds.includes(entry.environmentId),
          )
          .map((entry) => ({
            label: privateLabel(
              "Computer",
              entry.environmentId,
              environments.some(
                (other) =>
                  other.environmentId !== entry.environmentId && other.label === entry.label,
              )
                ? `${entry.label} · ${entry.displayUrl || entry.environmentId}`
                : entry.label,
            ),
            search: { machine: entry.environmentId },
          }))
      : [
          {
            label: "Open all computers",
            // An empty search keeps the current selection through retainSettingsScope.
            search: { project: undefined, machine: undefined, checkout: undefined },
          },
        ];
  return (
    <SettingsPageContainer>
      <Alert role="status">
        <AlertDescription>
          <p>{children}</p>
          <AlertAction className="flex-wrap">
            {choices.map((choice) => (
              <Button
                key={JSON.stringify(choice.search)}
                size="sm-multiline"
                variant="outline"
                className="max-w-full break-all text-left"
                onClick={() => choose(choice.search)}
              >
                {choice.label}
              </Button>
            ))}
          </AlertAction>
        </AlertDescription>
      </Alert>
    </SettingsPageContainer>
  );
}
