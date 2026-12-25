import { createFileRoute } from "@tanstack/react-router";

import { TeamPage } from "../components/team/TeamPage";
import { resolveThreadRouteRef } from "../threadRoutes";

// Not `$environmentId/$threadId`: the chat layout shows a chat for any route with those two.
function TeamRoute() {
  const { leadEnvironmentId, leadThreadId } = Route.useParams();
  const ref = resolveThreadRouteRef({ environmentId: leadEnvironmentId, threadId: leadThreadId });
  return ref === null ? null : (
    <TeamPage key={ref.threadId} environmentId={ref.environmentId} threadId={ref.threadId} />
  );
}

export const Route = createFileRoute("/_chat/team/$leadEnvironmentId/$leadThreadId")({
  component: TeamRoute,
});
