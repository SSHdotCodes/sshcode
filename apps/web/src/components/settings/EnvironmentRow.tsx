import { usePrivacyLabel, usePrivacyMode } from "~/hooks/usePrivacyMode";
import {
  type ConnectionRoute,
  type ConnectionTarget,
  connectionRouteKind,
  connectionRouteId,
  connectionRouteLabel,
  connectionRoutes,
} from "@t3tools/client-runtime/connection";
import type {
  DesktopSshEnvironmentTarget,
  EnvironmentId,
  EnvironmentMachineKind,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import type { EnvironmentPresentation } from "~/state/environments";
import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";

export function formatDesktopSshTarget(target: DesktopSshEnvironmentTarget): string {
  const authority = target.username ? `${target.username}@${target.hostname}` : target.hostname;
  return target.port ? `${authority}:${target.port}` : authority;
}

/** A saved address alone does not tell us which network answered. */
export function routeName(route: ConnectionRoute) {
  switch (connectionRouteKind(route)) {
    case "lan":
      return "Local network";
    case "public":
      return "Direct link";
    case "ssh":
      return "SSH";
    default:
      return connectionRouteLabel(route);
  }
}

export function connectedRouteLabel(
  environment: EnvironmentPresentation,
  active: ConnectionTarget | null,
) {
  if (environment.connection.phase !== "connected" || !active) return null;
  const match = connectionRoutes(environment.entry).find(
    (route) => connectionRouteId(route.target) === connectionRouteId(active),
  );
  return match ? routeName(match) : null;
}

/** Lists that configure a computer regardless of its current connection. */
export function environmentTransportLabel(environment: EnvironmentPresentation): string {
  const { entry } = environment;
  if (entry.target._tag === "PrimaryConnectionTarget") return "This computer";
  const routes = connectionRoutes(entry);
  if (routes.length > 1) return `${routes.length} routes`;
  if (environment.relayManaged) return "T3 Connect";
  if (isDesktopLocalConnectionTarget(entry.target)) return "WSL";
  if (
    entry.target._tag === "SshConnectionTarget" &&
    Option.isSome(entry.profile) &&
    entry.profile.value._tag === "SshConnectionProfile"
  ) {
    return `SSH ${formatDesktopSshTarget(entry.profile.value.target)}`;
  }
  return environment.displayUrl ?? "Remote link";
}

/**
 * One machine in a grouped settings list: icon, name, a single subtitle line,
 * and controls on the right. Every environment list on the Connections page
 * uses this so the lists share one rhythm.
 */
export function EnvironmentRow({
  kind,
  environmentId,
  label,
  subtitle,
  links,
  below,
  detail,
  dimmed = false,
  className,
  children,
}: {
  readonly kind: EnvironmentMachineKind;
  readonly environmentId: EnvironmentId;
  /** The real name; the row hides it while names are hidden. */
  readonly label: string;
  readonly subtitle: ReactNode;
  readonly links?: ReactNode;
  /** Extra content under the subtitle, such as update progress. */
  readonly below?: ReactNode;
  /** Expanded content under the whole row, aligned with the label, such as its routes. */
  readonly detail?: ReactNode;
  readonly dimmed?: boolean;
  readonly className?: string;
  readonly children?: ReactNode;
}) {
  const privateLabel = usePrivacyLabel();
  const privacy = usePrivacyMode();
  return (
    <div
      className={cn(
        "grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 px-3 py-2.5 sm:px-4",
        links && "@min-[40rem]/computers:grid-cols-[auto_minmax(0,1fr)_auto_auto]",
        dimmed && "opacity-60",
        className,
      )}
    >
      <EnvironmentMachineIcon aria-hidden kind={kind} className="size-4 text-muted-foreground" />
      <div className="min-w-0">
        <p className="truncate text-sm font-medium text-foreground">
          {privateLabel("Computer", environmentId, label)}
        </p>
        <div className="truncate text-xs text-muted-foreground">
          {privacy ? "Connection details hidden" : subtitle}
        </div>
        {below}
      </div>
      {links && (
        <div className="col-span-2 col-start-2 row-start-2 flex flex-wrap items-center gap-x-3 gap-y-1 pt-1 @min-[40rem]/computers:col-span-1 @min-[40rem]/computers:col-start-3 @min-[40rem]/computers:row-start-1 @min-[40rem]/computers:pt-0">
          {privacy ? null : links}
        </div>
      )}
      <div className="col-start-[-2] row-start-1 flex shrink-0 items-center gap-1">{children}</div>
      {detail ? <div className="col-start-2 col-end-[-1] min-w-0">{detail}</div> : null}
    </div>
  );
}
