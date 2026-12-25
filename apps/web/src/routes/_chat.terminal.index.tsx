import { createFileRoute } from "@tanstack/react-router";
import { TerminalIcon } from "lucide-react";

import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { ListState } from "../components/ui/list-state";
import { SidebarInset } from "../components/ui/sidebar";
import { isElectron } from "../env";

export const Route = createFileRoute("/_chat/terminal/")({
  component: TerminalSessionsLanding,
});

function TerminalSessionsLanding() {
  return (
    <SidebarInset className="h-svh min-h-0 overflow-hidden md:h-dvh">
      <WorkspacePageHeader electron={isElectron}>
        <TerminalIcon className="size-4 text-muted-foreground" />
        <h1 className="text-sm font-medium">Remote sessions</h1>
      </WorkspacePageHeader>
      <div className="m-auto">
        <ListState
          align="center"
          title="No session open"
          description="Choose one in the sidebar."
        />
      </div>
    </SidebarInset>
  );
}
