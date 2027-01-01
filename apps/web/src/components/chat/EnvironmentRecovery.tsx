import {
  type ConnectionIssue,
  connectionRecovery,
  UNKNOWN_COMPUTER,
  type EnvironmentConnectionPresentation,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";
import { TriangleAlertIcon, WifiOffIcon } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { useTodayStartMs } from "../../hooks/useNowMinute";
import { formatConnectionTime } from "../settings/settingsTime";
import { Button } from "../ui/button";
import { ComposerBanner } from "./ComposerBanner";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

type RecoveryInput = {
  readonly label: string;
  readonly connection: EnvironmentConnectionPresentation;
  /** Connections can update this computer even though it cannot open chats yet. */
  readonly serverUpdateRequired?: boolean;
  readonly issue?: ConnectionIssue | null;
  readonly local?: boolean;
  readonly hideDetails?: boolean;
  readonly onRetry: () => void;
  readonly onOpenConnections?: () => void;
};

/** Only suggest a new pairing when the computer specifically reported an expired one. */
export function computerRecovery(input: RecoveryInput) {
  const { label, onRetry, issue, onOpenConnections, connection } = input;
  const recovery = connectionRecovery(connection, label);
  if (!recovery) return null;
  const fallback = {
    ...recovery,
    detail: input.hideDetails ? null : recovery.detail,
    onPress: onRetry,
  };
  if (connection.phase === "unsupported" && input.serverUpdateRequired && onOpenConnections) {
    return {
      ...fallback,
      title: `Update SSHCode on ${label}`,
      detail: null,
      action: "Open Connections",
      onPress: onOpenConnections,
    };
  }
  if (connection.phase === "error" && onOpenConnections) {
    if (issue?.kind === "identity") {
      return {
        kind: "failed" as const,
        title: `${label} answered with a different identity`,
        action: "Open Connections",
        detail: "Check the route before reconnecting.",
        onPress: onOpenConnections,
      };
    }
    if (issue?.kind === "expired") {
      return {
        kind: "failed" as const,
        title: `Sign-in to ${label} expired`,
        action: "Open Connections",
        detail: "Use a new pairing link.",
        onPress: onOpenConnections,
      };
    }
    if (issue?.kind === "cloud-sign-in") {
      return {
        kind: "failed" as const,
        title: "Your T3 Connect sign-in changed",
        action: "Open Connections",
        detail: "Sign in to T3 Connect again.",
        onPress: onOpenConnections,
      };
    }
  }
  if (connection.phase === "offline" && issue) {
    return { ...fallback, title: "This device appears offline" };
  }
  // An update, switched-off computer or blocked sign-in needs its own action.
  if (recovery.kind !== "reconnecting") return fallback;
  if (!issue) return fallback;
  return {
    ...fallback,
    title: input.local
      ? "Can't reach SSHCode on this computer"
      : issue.kind === "relay"
        ? `Can't reach ${label} through T3 Connect`
        : `Can't reach ${label}`,
    action: "Try again",
    detail: null,
  };
}

/** Said under an offline notice: the timeline above still reads from the local cache. */
export const SAVED_MESSAGES_NOTE = "Showing saved messages";
/** Said instead when this chat was never opened here, so the timeline above is empty. */
const MISSING_MESSAGES_NOTE = "Messages load once connected";

/**
 * The composer notice for a chat whose environment is not live. A reconnect stays
 * neutral with the working spinner, an offline or stopped connection stays neutral
 * over the cached timeline, and amber is kept for a failure only the owner can fix.
 * Keep technical transport errors in Connections. A loaded chat can still show messages
 * and hold drafts. An unloaded chat below must never promise either.
 */
export function environmentRecoveryBannerItem(
  input: RecoveryInput & {
    readonly environmentId: EnvironmentId;
    readonly today?: number;
    readonly draftOnly?: boolean;
    readonly waitingToSend?: boolean;
    /** The chat is known from the list, but none of its messages are saved here. */
    readonly messagesMissing?: boolean;
    /** Further actions after the retry, such as disconnecting the server. */
    readonly extraActions?: ReactNode;
  },
): ComposerBannerStackItem | null {
  const recovery = computerRecovery(input);
  if (recovery === null) return null;
  const rawDetail = recovery.detail !== null && recovery.detail === input.connection.error;
  const saved =
    input.waitingToSend && recovery.kind !== "failed"
      ? "Waiting to send · Your draft stays here"
      : input.draftOnly || recovery.detail
        ? "Your draft stays here"
        : input.messagesMissing
          ? `${MISSING_MESSAGES_NOTE}. You can write a draft.`
          : "Read saved messages or write a draft.";
  const description = [
    input.issue && `Since ${formatConnectionTime(input.issue.since, input.today)}`,
    input.issue || input.draftOnly || input.waitingToSend
      ? saved
      : recovery.kind === "offline" && !recovery.detail
        ? input.messagesMissing
          ? MISSING_MESSAGES_NOTE
          : SAVED_MESSAGES_NOTE
        : null,
    recovery.detail,
  ]
    .filter(Boolean)
    .join(" · ");
  const actions =
    recovery.action !== null || input.extraActions ? (
      <>
        {recovery.action !== null ? (
          <Button size="xs" variant="ghost" onClick={recovery.onPress}>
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
        <ComposerBanner.Spinner />
      ) : recovery.kind === "failed" ? (
        <TriangleAlertIcon />
      ) : (
        <WifiOffIcon />
      ),
    title: recovery.title,
    wrapText: !!input.issue && !rawDetail,
    ...(description ? { description } : {}),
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
export function EnvironmentRecoveryScreen(props: RecoveryInput) {
  const today = useTodayStartMs(!!props.issue);
  const recovery = computerRecovery(props);
  if (recovery === null || (recovery.kind === "reconnecting" && recovery.action === null)) {
    return <LookingForChat />;
  }
  // A refusal means the computer answered. Waiting for it to return won't fix the sign-in.
  const note =
    props.connection.phase === "unsupported" &&
    props.serverUpdateRequired &&
    props.onOpenConnections
      ? MISSING_MESSAGES_NOTE
      : recovery.kind === "failed" && (props.issue || recovery.action === null)
        ? (recovery.detail ?? "Check this computer in Connections.")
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
      <p className="max-w-md text-xs wrap-anywhere text-muted-foreground">
        {props.issue && `Since ${formatConnectionTime(props.issue.since, today)} · `}
        {note}
      </p>
      {recovery.action !== null ? (
        <Button size="xs" variant="outline" className="mt-2" onClick={recovery.onPress}>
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
