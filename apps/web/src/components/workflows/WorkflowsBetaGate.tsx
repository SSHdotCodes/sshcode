import { useNavigate } from "@tanstack/react-router";
import type { EnvironmentId } from "@t3tools/contracts";
import { WorkflowIcon } from "lucide-react";
import type { ReactNode } from "react";

import { isElectron } from "../../env";
import { useEnvironments, usePrimaryEnvironmentPending } from "../../state/environments";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Button } from "../ui/button";
import { ListState } from "../ui/list-state";
import { PanelLoading } from "../ui/panel-loading";
import { SidebarInset } from "../ui/sidebar";
import { useWorkflowsBeta } from "./workflowsBeta";

/**
 * Workflows pages render only with the Beta on; a stale link explains how to turn it on. Only a
 * computer that has answered can say that it is off.
 */
export function WorkflowsBetaGate({
  children,
  environmentId,
}: {
  readonly children: ReactNode;
  readonly environmentId?: EnvironmentId;
}) {
  const enabled = useWorkflowsBeta(environmentId);
  const { environments, isReady } = useEnvironments();
  const primaryPending = usePrimaryEnvironmentPending();
  const navigate = useNavigate();
  const computers = environments.filter(
    (entry) => environmentId === undefined || entry.environmentId === environmentId,
  );
  const answered = computers.some((entry) => entry.serverConfig !== null);
  // A reconnect can go on for ever, so only a first connection is waited for.
  const loading =
    computers.length === 0
      ? !isReady || primaryPending
      : computers.some(
          ({ connection, serverConfig }) =>
            serverConfig === null &&
            (connection.phase === "connecting" || connection.phase === "connected"),
        );
  if (enabled)
    return <SidebarInset className="h-dvh min-h-0 overflow-hidden">{children}</SidebarInset>;
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden">
      <WorkspacePageHeader electron={isElectron}>
        <WorkflowIcon className="size-4 text-muted-foreground" />
        <h1 className="text-sm font-medium">Workflows</h1>
      </WorkspacePageHeader>
      {loading ? (
        <PanelLoading label="Loading workflows…" toolbar={false} />
      ) : (
        <div className="m-auto">
          {answered ? (
            <ListState
              align="center"
              title="Workflows beta is turned off"
              description="Turn on Workflows in Beta settings to draw and run multi-agent teams."
            >
              <Button
                variant="outline"
                size="sm"
                onClick={() => void navigate({ to: "/settings/general", hash: "beta" })}
              >
                Open Beta settings
              </Button>
            </ListState>
          ) : (
            <ListState
              align="center"
              title="No connected computer"
              description="Connect to a computer with Workflows enabled to draw and run multi-agent teams."
            />
          )}
        </div>
      )}
    </SidebarInset>
  );
}
