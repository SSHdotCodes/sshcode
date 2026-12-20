import {
  connectionRecovery,
  type EnvironmentConnectionPresentation,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import { TriangleAlertIcon, WifiOffIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

/** Said under an offline notice: the timeline above still reads from the local cache. */
export const SAVED_MESSAGES_NOTE = "Showing saved messages";

/**
 * The composer notice for a chat whose environment is not live. A reconnect stays
 * neutral with the working spinner, an offline or stopped connection stays neutral
 * over the cached timeline, and amber is kept for a failure only the owner can fix.
 * The raw failure goes in the description, whose details popover holds it when clipped.
 */
export function environmentRecoveryBannerItem(input: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connection: EnvironmentConnectionPresentation;
  readonly onRetry: () => void;
  /** Further actions after the retry, such as disconnecting the server. */
  readonly extraActions?: ReactNode;
}): ComposerBannerStackItem | null {
  const recovery = connectionRecovery(input.connection, input.label);
  if (recovery === null) return null;
  const actions =
    recovery.action !== null || input.extraActions ? (
      <>
        {recovery.action !== null ? (
          <Button size="xs" variant="ghost" onClick={input.onRetry}>
            {recovery.action}
          </Button>
        ) : null}
        {input.extraActions}
      </>
    ) : undefined;
  return {
    id: `environment-unavailable:${input.environmentId}`,
    variant: recovery.kind === "failed" ? "warning" : "default",
    // A chat that cannot send stays in front of passive notices whatever its colour.
    priority: "urgent",
    icon:
      recovery.kind === "reconnecting" ? (
        <Spinner tone="muted" aria-hidden />
      ) : recovery.kind === "failed" ? (
        <TriangleAlertIcon />
      ) : (
        <WifiOffIcon />
      ),
    title: recovery.title,
    ...(recovery.detail !== null
      ? { description: recovery.detail }
      : recovery.kind === "offline"
        ? { description: SAVED_MESSAGES_NOTE }
        : {}),
    ...(actions === undefined ? {} : { actions }),
  };
}

/**
 * What a chat route shows in place of a chat it has never loaded while its environment
 * is unreachable. A quiet first connect usually lands within a moment, so it keeps the
 * frame empty rather than flashing a notice.
 */
export function EnvironmentRecoveryScreen(props: {
  readonly label: string;
  readonly connection: EnvironmentConnectionPresentation;
  readonly onRetry: () => void;
}) {
  const recovery = connectionRecovery(props.connection, props.label);
  if (recovery === null || (recovery.kind === "reconnecting" && recovery.action === null)) {
    return null;
  }
  // Update guidance is the next step itself; a raw failure stays in Connections.
  const note =
    recovery.kind === "failed" && recovery.action === null && recovery.detail !== null
      ? recovery.detail
      : props.connection.phase === "offline"
        ? "This chat opens when your network returns."
        : `This chat opens once ${props.label} is back.`;
  return (
    <div
      role="status"
      data-slot="environment-recovery"
      data-recovery={recovery.kind}
      className="flex h-full min-h-0 w-full flex-1 flex-col items-center justify-center gap-1.5 bg-background px-6 text-center"
    >
      <p
        className={cn(
          "max-w-md text-sm font-medium",
          recovery.kind === "failed" ? "text-warning-foreground" : "text-foreground",
        )}
      >
        {recovery.title}
      </p>
      <p className="max-w-md text-xs text-muted-foreground">{note}</p>
      {recovery.action !== null ? (
        <Button size="xs" variant="outline" className="mt-2" onClick={props.onRetry}>
          {recovery.action}
        </Button>
      ) : null}
    </div>
  );
}
