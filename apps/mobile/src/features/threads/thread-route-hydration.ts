import {
  connectionRecovery,
  type EnvironmentConnectionPhase,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentShellStatus } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentThreadStatus } from "@t3tools/client-runtime/state/threads";

/**
 * Reports whether the route-local projections can still yield the requested
 * thread. Explicit terminal outcomes win over unrelated synchronization.
 */
export function threadRouteIsHydrating(input: {
  readonly isLoadingConnections: boolean;
  readonly connectionState: EnvironmentConnectionPhase;
  readonly shellStatus: EnvironmentShellStatus;
  readonly shellHasError: boolean;
  readonly detailStatus: EnvironmentThreadStatus;
  readonly detailHasError: boolean;
}): boolean {
  if (input.detailStatus === "deleted" || input.shellHasError || input.detailHasError) {
    return false;
  }
  if (input.isLoadingConnections) {
    return true;
  }
  if (
    input.connectionState === "available" ||
    input.connectionState === "offline" ||
    input.connectionState === "error"
  ) {
    return false;
  }
  return (
    input.connectionState === "connecting" ||
    input.connectionState === "reconnecting" ||
    input.shellStatus === "synchronizing" ||
    (input.connectionState === "connected" && input.shellStatus === "empty") ||
    input.detailStatus === "synchronizing" ||
    (input.connectionState === "connected" && input.detailStatus === "empty")
  );
}

const CHAT_NOT_ON_PHONE = {
  title: "Chat unavailable",
  detail: "This chat isn't on this phone yet. Pull down on Home to refresh.",
} as const;

/**
 * What the chat route says once a chat it has never loaded cannot open. An
 * unreachable environment names its cause in the words the chat's pill and the
 * web use; a live one means the chat has not reached this phone. A null label
 * means the retry cannot help, such as a version mismatch.
 */
export function threadUnavailablePresentation(input: {
  readonly environmentLabel: string | null;
  readonly runtime: {
    readonly resting?: boolean;
    readonly connectionState: EnvironmentConnectionPhase;
    readonly connectionError: string | null;
  } | null;
}): { readonly title: string; readonly detail: string; readonly actionLabel: string | null } {
  if (input.runtime === null) return { ...CHAT_NOT_ON_PHONE, actionLabel: "Manage environments" };
  const label = input.environmentLabel ?? "Environment";
  const recovery = connectionRecovery(
    { phase: input.runtime.connectionState, error: input.runtime.connectionError },
    label,
  );
  if (recovery === null) return { ...CHAT_NOT_ON_PHONE, actionLabel: "Reconnect environment" };
  return {
    title: recovery.title,
    detail:
      recovery.kind === "failed" && recovery.action === null && recovery.detail !== null
        ? recovery.detail
        : input.runtime.connectionState === "offline"
          ? "This chat opens when your network returns."
          : `This chat opens once ${label} is back.`,
    actionLabel: recovery.action,
  };
}
