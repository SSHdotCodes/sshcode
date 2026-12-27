import { Link, useLocation } from "@tanstack/react-router";
import { ListChecksIcon, WorkflowIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useOverviewEnabled } from "../../hooks/useOverview";
import { cn } from "../../lib/utils";
import { HarnessMascot } from "../HarnessMascot";
import { useSidebar } from "../ui/sidebar";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useWorkflowsBeta } from "../workflows/workflowsBeta";

/**
 * Overview, Notes and Workflows as one row of quiet buttons over the chat list. A sidebar
 * too narrow for every label keeps the icons and drops labels from the right (container
 * widths below). Overview and Workflows show only while their feature is on.
 */
export function SidebarQuickLinks() {
  const pathname = useLocation({ select: (location) => location.pathname });
  const [overviewEnabled] = useOverviewEnabled();
  const workflowsEnabled = useWorkflowsBeta();
  return (
    <nav aria-label="Pages" className="@container mt-1.5">
      <div className="flex min-w-0 items-center gap-0.5">
        {overviewEnabled ? (
          <QuickLink
            to="/overview"
            label="Overview"
            isActive={pathname === "/overview"}
            labelClassName="@max-[9.5rem]:sr-only"
            icon={
              // Grey like the one-colour icons beside it, darkening on hover and while open.
              <span className="inline-flex shrink-0 opacity-70 grayscale transition-opacity in-[a:hover]:opacity-100 in-data-[active=true]:opacity-100 motion-reduce:transition-none">
                <HarnessMascot driver="claudeAgent" size={14} still />
              </span>
            }
          />
        ) : null}
        <QuickLink
          to="/notes"
          label="Notes"
          isActive={pathname === "/notes"}
          labelClassName="@max-[12rem]:sr-only"
          icon={<ListChecksIcon aria-hidden className="size-3.5 shrink-0" />}
        />
        {workflowsEnabled ? (
          <QuickLink
            to="/workflows"
            label="Workflows"
            isActive={pathname.startsWith("/workflows")}
            labelClassName="@max-[16.5rem]:sr-only"
            icon={<WorkflowIcon aria-hidden className="size-3.5 shrink-0" />}
          />
        ) : null}
      </div>
    </nav>
  );
}

function QuickLink({
  to,
  label,
  icon,
  isActive,
  labelClassName,
}: {
  to: "/overview" | "/notes" | "/workflows";
  label: string;
  icon: ReactNode;
  isActive: boolean;
  /** Hides the label (still read by screen readers) below a container width. */
  labelClassName: string;
}) {
  const { isMobile, setOpenMobile } = useSidebar();
  const link = (
    <Link
      to={to}
      data-active={isActive}
      aria-current={isActive ? "page" : undefined}
      onClick={() => {
        if (isMobile) setOpenMobile(false);
      }}
      className={cn(
        "flex h-7 min-w-0 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring motion-reduce:transition-none",
        isActive
          ? "bg-sidebar-row-active text-sidebar-foreground"
          : "text-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
      )}
    >
      {icon}
      <span className={cn("truncate", labelClassName)}>{label}</span>
    </Link>
  );
  return (
    <Tooltip>
      <TooltipTrigger render={link} />
      <TooltipPopup>{label}</TooltipPopup>
    </Tooltip>
  );
}
