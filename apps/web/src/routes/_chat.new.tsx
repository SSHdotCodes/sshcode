import { questPanelRole } from "../questBridge";
import { parseNewThreadLink } from "@t3tools/shared/promptLinks";
import { createFileRoute, useLocation } from "@tanstack/react-router";
import { useMemo } from "react";

import { IndexDraftLanding } from "./_chat.index";
import { NewThreadLinkView } from "../components/promptLinks/NewThreadLinkView";
import { ListState } from "../components/ui/list-state";
import { SidebarInset } from "../components/ui/sidebar";

// The query is read raw: the router's own search parsing turns `prompt=123` into a number.
function NewThreadLinkRoute() {
  const search = useLocation({ select: (location) => location.searchStr });
  const parsed = useMemo(() => parseNewThreadLink(search), [search]);
  if (
    questPanelRole() === "new" &&
    !new URLSearchParams(search).has("prompt") &&
    !new URLSearchParams(search).has("pr")
  ) {
    return <IndexDraftLanding />;
  }
  if (!parsed.ok) {
    return (
      <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
        <div className="m-auto">
          <ListState align="center" title="Could not open the link" description={parsed.error} />
        </div>
      </SidebarInset>
    );
  }
  return <NewThreadLinkView key={search} link={parsed.value} />;
}

export const Route = createFileRoute("/_chat/new")({
  component: NewThreadLinkRoute,
});
