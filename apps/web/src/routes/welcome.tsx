import { createFileRoute, redirect, useLocation, useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";

import { NoProjectsHero } from "../components/NoProjectsHero";
import { WelcomeWizard } from "../components/onboarding/WelcomeWizard";
import { useNavigateToMainApp } from "../components/sidebar/mainAppLocation";
import { useNewThreadHandler } from "../hooks/useHandleNewThread";

const decodeEnvironmentId = Schema.decodeOption(EnvironmentId);

/** Onboarding overlays the workspace. Visiting /welcome reopens setup. */
export const Route = createFileRoute("/welcome")({
  beforeLoad: ({ context }) => {
    const { authGateState } = context;
    if (authGateState.status !== "authenticated" && authGateState.status !== "hosted-static") {
      throw redirect({ to: "/pair", replace: true });
    }
  },
  component: WelcomeRouteView,
});

function WelcomeRouteView() {
  const { authGateState } = Route.useRouteContext();
  const router = useRouter();
  const returnToChat = useNavigateToMainApp({ replace: true });
  const hash = useLocation({ select: (location) => location.hash });
  const resumeEnvironmentId = hash.startsWith("agents:")
    ? Option.getOrUndefined(decodeEnvironmentId(hash.slice("agents:".length)))
    : undefined;
  // The root shell can remount this pending outlet after the location changes.
  // Never reopen setup while the destination route is still loading.
  const isWelcomeRoute = useLocation({ select: (location) => location.pathname === "/welcome" });
  const [dismissed, setDismissed] = useState(false);
  const openNewThread = useNewThreadHandler();
  // An authenticated gate means a primary server is serving this app —
  // desktop, `sshcode serve`, or a dev server — and that server is "this machine"
  // no matter what hostname the browser used. Only hosted-static has no
  // local server to offer.
  const localAvailable = authGateState.status === "authenticated";
  return (
    <>
      <NoProjectsHero />
      {isWelcomeRoute && !dismissed ? (
        <WelcomeWizard
          localAvailable={localAvailable}
          resumeEnvironmentId={resumeEnvironmentId}
          onDone={async (projectRef) => {
            const origin = router.state.location;
            if (origin.pathname !== "/welcome") return;
            setDismissed(true);
            if (projectRef !== undefined) {
              const opened = await openNewThread(projectRef, { replace: true }).catch(() => null);
              // The project can disappear while its settings load, or another chat can open.
              if (opened !== null || router.state.location !== origin) return;
            }
            // Home opens a fresh draft when the user has already typed a message.
            if (resumeEnvironmentId) await returnToChat();
            else await router.navigate({ to: "/", replace: true });
          }}
        />
      ) : null}
    </>
  );
}
