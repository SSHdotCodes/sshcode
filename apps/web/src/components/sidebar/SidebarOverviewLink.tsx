import { Link, useLocation } from "@tanstack/react-router";

import { useOverviewEnabled } from "../../hooks/useOverview";
import { HarnessMascot } from "../HarnessMascot";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem, useSidebar } from "../ui/sidebar";

/** Overview runs on Claude, so it wears Clawd. Hidden while the prototype is off. */
export function SidebarOverviewLink() {
  const pathname = useLocation({ select: (location) => location.pathname });
  const { isMobile, setOpenMobile } = useSidebar();
  const [enabled] = useOverviewEnabled();
  if (!enabled) return null;
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarMenuButton
          isActive={pathname === "/overview"}
          render={<Link to="/overview" />}
          onClick={() => {
            if (isMobile) setOpenMobile(false);
          }}
        >
          {/* Grey like the one-colour icons of Notes and Workflows, darkening the way they do
              on hover and while Overview is open. A colour crab read as the selected row. */}
          <span className="inline-flex shrink-0 opacity-70 grayscale transition-opacity in-[a:hover]:opacity-100 in-data-[active=true]:opacity-100 motion-reduce:transition-none">
            <HarnessMascot driver="claudeAgent" size={16} still />
          </span>
          <span>Overview</span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
