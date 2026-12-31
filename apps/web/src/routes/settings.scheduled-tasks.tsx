import { createFileRoute, useLocation } from "@tanstack/react-router";
import { validateScheduledTasksSearch } from "../components/settings/settingsScopeNavigation";

import { ScheduledTasksSettings } from "../components/settings/ScheduledTasksSettings";

function SettingsScheduledTasksRoute() {
  const target = Route.useSearch();
  const repeatedMessageId = useLocation({ select: (location) => location.state.repeatedMessageId });
  return <ScheduledTasksSettings {...target} repeatedMessageId={repeatedMessageId} />;
}

export const Route = createFileRoute("/settings/scheduled-tasks")({
  validateSearch: validateScheduledTasksSearch,
  component: SettingsScheduledTasksRoute,
});
