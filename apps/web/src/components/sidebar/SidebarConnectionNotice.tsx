import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import type { EnvironmentConnectionPresentation } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { ChevronRightIcon, UnplugIcon } from "lucide-react";

import { environmentCatalog } from "../../connection/catalog";
import { isElectron } from "../../env";
import { usePrivacyLabel } from "../../hooks/usePrivacyMode";
import { cn } from "../../lib/utils";
import { displayLabelsAtom } from "../../state/environmentLabels";
import { environmentSummaries, useConnectionIssue } from "../../state/presentation";
import { useTodayStartMs } from "../../hooks/useNowMinute";
import { primaryEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { serverEnvironment } from "../../state/server";
import { computerRecovery } from "../chat/EnvironmentRecovery";
import { formatConnectionTime } from "../settings/settingsTime";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { useSidebar } from "../ui/sidebar";

// Use the runtime's display delay so a brief reconnect never pushes the list footer up.
// First connections and planned restarts have their own UI, and a computer that is
// switched off stays quiet, also when its SSHCode is too old to connect.
type Unavailable = { id: EnvironmentId; connection: EnvironmentConnectionPresentation };

const unavailableAtom = Atom.make((get) => {
  const unavailable: Unavailable[] = [];
  const { entries } = get(environmentCatalog.catalogValueAtom);
  for (const [id, phase] of get(environmentSummaries.shownPhasesAtom)) {
    if (phase === "connected" || phase === "available" || phase === "connecting") continue;
    if (entries.get(id)?.enabled === false) continue;
    const connection = get(environmentSummaries.shownConnectionAtom(id));
    if (!connection || get(serverEnvironment.updateStateAtom(id)).status === "running") continue;
    unavailable.push({ id, connection });
  }
  return unavailable;
});

export function SidebarConnectionNotice() {
  const unavailable = useAtomValue(unavailableAtom);
  if (unavailable.length === 0) return null;
  return <ConnectionLink unavailable={unavailable} />;
}

function ConnectionLink({ unavailable }: { unavailable: readonly Unavailable[] }) {
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebar();
  const open = () => {
    if (isMobile) setOpenMobile(false);
    void navigate({ to: "/settings/connections" });
  };
  const { id, connection } = unavailable[0]!;
  const privateLabel = usePrivacyLabel();
  const labels = useAtomValue(displayLabelsAtom);
  const primaryId = useAtomValue(primaryEnvironmentIdAtom);
  const issue = useConnectionIssue(id);
  const today = useTodayStartMs(!!issue);
  const names = unavailable.map(({ id }) =>
    privateLabel("Computer", id, labels.get(id) ?? "Computer"),
  );
  const multiple = names.length > 1;
  const recovery = computerRecovery({
    label: names[0]!,
    connection,
    issue,
    local: isElectron && id === primaryId,
    onRetry: open,
    onOpenConnections: open,
  });
  const needsAction = multiple
    ? unavailable.some(
        ({ connection }) => connection.phase === "error" || connection.phase === "unsupported",
      )
    : recovery?.kind === "failed";
  const title = multiple ? `${names.length} computers unavailable` : recovery?.title;
  const note = multiple
    ? names.join(", ")
    : issue
      ? `Since ${formatConnectionTime(issue.since, today)}`
      : "Saved chats";
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            onClick={open}
            className="flex min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
          />
        }
      >
        <UnplugIcon
          aria-hidden
          className={cn("size-3.5 shrink-0", needsAction && "text-warning-foreground")}
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium text-sidebar-foreground">{title}</span>
          <span className="block truncate text-2xs">{note}</span>
        </span>
        <span className="sr-only">Open Connections</span>
        <ChevronRightIcon aria-hidden className="size-3.5 shrink-0" />
      </TooltipTrigger>
      <TooltipPopup side="top">
        {title} · {note} · Open Connections
      </TooltipPopup>
    </Tooltip>
  );
}
