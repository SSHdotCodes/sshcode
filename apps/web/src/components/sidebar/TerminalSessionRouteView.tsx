import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";

import { useEnvironment } from "../../state/environments";
import { environmentServerConfigsAtom } from "../../state/server";
import { useEnvironmentQuery } from "../../state/query";
import { claudeRcEnvironment } from "../../state/claudeRc";
import { Button } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { isElectron } from "../../env";
import { TerminalSessionChat } from "./TerminalSessionChat";
import { terminalHostPhase } from "@t3tools/client-runtime/terminal-sessions";

export function TerminalSessionRouteView(props: {
  readonly environmentId: EnvironmentId;
  readonly sessionId: string;
}) {
  const environment = useEnvironment(props.environmentId);
  const configs = useAtomValue(environmentServerConfigsAtom);
  const config = configs.get(props.environmentId);
  const host = terminalHostPhase({
    environmentId: environment?.environmentId ?? null,
    connected: environment?.connection.phase === "connected",
    connecting:
      environment?.connection.phase === "connecting" ||
      environment?.connection.phase === "reconnecting",
    configLoaded: config !== undefined,
    claudeRemoteControl: config?.environment.capabilities.claudeRemoteControl,
  });
  const navigate = useNavigate();
  const back = () => void navigate({ to: "/terminal" });
  return (
    <SidebarInset className="h-svh min-h-0 overflow-hidden md:h-dvh">
      {config?.environment.capabilities.claudeRemoteControl === true ? (
        <ReadyTerminalSession
          key={`${props.environmentId}:${props.sessionId}`}
          {...props}
          label={environment?.label ?? "Computer"}
          hostMessage={host.message}
          hostReady={host.phase === "ready"}
          onBack={back}
        />
      ) : (
        <>
          <WorkspacePageHeader electron={isElectron}>
            <h1 className="text-sm font-medium">Remote sessions</h1>
          </WorkspacePageHeader>
          <div className="m-auto flex flex-col items-center gap-3 p-4">
            <p role="status" className="text-sm text-muted-foreground">
              {host.message ?? "Connecting…"}
            </p>
            <Button variant="outline" size="sm" onClick={back}>
              Back to Remote sessions
            </Button>
          </div>
        </>
      )}
    </SidebarInset>
  );
}

function ReadyTerminalSession(props: {
  readonly environmentId: EnvironmentId;
  readonly sessionId: string;
  readonly label: string;
  readonly hostMessage: string | null;
  readonly hostReady: boolean;
  readonly onBack: () => void;
}) {
  const sessions = useEnvironmentQuery(
    claudeRcEnvironment.sessions({ environmentId: props.environmentId, input: {} }),
  );
  const session = sessions.data?.find((item) => item.id === props.sessionId) ?? {
    id: props.sessionId,
    title: "Terminal session",
    updatedAt: "",
    working: false,
  };
  return (
    <TerminalSessionChat
      environmentId={props.environmentId}
      session={session}
      machineLabel={props.label}
      onBack={props.onBack}
      hostMessage={props.hostMessage}
      hostReady={props.hostReady}
    />
  );
}
