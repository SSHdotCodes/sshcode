import {
  connectionRecovery,
  UNKNOWN_COMPUTER,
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
 * A chat that is still loading, usually over before this fades in. One the server doesn't know
 * yet is asked for again for some seconds: it may have been made a moment ago somewhere else.
 */
export function LookingForChat() {
  return (
    <p
      role="status"
      data-slot="looking-for-chat"
      className="flex h-full min-h-0 w-full flex-1 items-center justify-center bg-background px-6 text-sm text-muted-foreground transition-opacity delay-1000 duration-150 starting:opacity-0"
    >
      Looking for this chat…
    </p>
  );
}

/**
 * What a chat route shows in place of a chat it has never loaded while its environment
 * is unreachable. A quiet first connect usually lands within a moment, so it says nothing
 * about the computer.
 */
export function EnvironmentRecoveryScreen(props: {
  readonly label: string;
  readonly connection: EnvironmentConnectionPresentation;
  readonly onRetry: () => void;
}) {
  const recovery = connectionRecovery(props.connection, props.label);
  if (recovery === null || (recovery.kind === "reconnecting" && recovery.action === null)) {
    return <LookingForChat />;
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

/**
 * A chat link to a computer this app has no connection to. It waits a moment before showing,
 * because computers can still be registering while the app starts.
 */
export function UnknownComputerScreen(props: { readonly onOpenConnections: () => void }) {
  return (
    <div
      role="status"
      data-slot="unknown-computer"
      className="flex h-full min-h-0 w-full flex-1 flex-col items-center justify-center gap-1.5 bg-background px-6 text-center transition-opacity delay-1000 duration-150 starting:opacity-0"
    >
      <p className="max-w-md text-sm font-medium text-foreground">{UNKNOWN_COMPUTER.title}</p>
      <p className="max-w-md text-xs text-muted-foreground">{UNKNOWN_COMPUTER.detail}</p>
      <Button size="xs" variant="outline" className="mt-2" onClick={props.onOpenConnections}>
        {UNKNOWN_COMPUTER.action}
      </Button>
    </div>
  );
}
