import { Outlet, createFileRoute, redirect, useParams } from "@tanstack/react-router";

import { ThreadLinkPrompt } from "../components/promptLinks/ThreadLinkPrompt";
import { resolveThreadRouteTarget } from "../threadRoutes";

function ChatRouteLayout() {
  // ChatSurfaceHost in the app shell renders both thread routes: the draft-to-thread
  // promotion and visits to other pages keep one ChatView mounted.
  const threadTarget = useParams({
    strict: false,
    select: (params) => resolveThreadRouteTarget(params),
  });
  return (
    <>
      {threadTarget?.kind === "server" ? (
        <ThreadLinkPrompt threadRef={threadTarget.threadRef} />
      ) : null}
      {threadTarget ? null : <Outlet />}
    </>
  );
}

export const Route = createFileRoute("/_chat")({
  beforeLoad: async ({ context }) => {
    if (
      context.authGateState.status !== "authenticated" &&
      context.authGateState.status !== "hosted-static"
    ) {
      throw redirect({ to: "/pair", replace: true });
    }
  },
  component: ChatRouteLayout,
});
