import type { DesktopBridge, DesktopUpdateState } from "@t3tools/contracts";
import { ArrowRightIcon } from "lucide-react";

import {
  formatWorkingChats,
  getDesktopUpdateDownloadedVersion,
  getDesktopUpdateReleaseUrl,
} from "./desktopUpdate.logic";
import { toastManager } from "./ui/toast";
import { usePrivacyLabel } from "../hooks/usePrivacyMode";
import { useDesktopUpdateState } from "../state/desktopUpdate";
import { usePendingWorkflows } from "./workflows/pendingWorkflows";

type DesktopUpdateShell = Pick<DesktopBridge, "openExternal">;

export async function openDesktopUpdateReleaseNotes(
  shell: DesktopUpdateShell | undefined,
  releaseUrl: string,
): Promise<void> {
  try {
    if (shell && (await shell.openExternal(releaseUrl))) return;
  } catch {
    // Surface rejected IPC calls through the same user-visible fallback.
  }
  toastManager.add({ type: "error", title: "Could not open release notes" });
}

function ReleaseNotesLink({
  shell,
  releaseUrl,
}: {
  shell: DesktopUpdateShell;
  releaseUrl: string;
}) {
  return (
    <button
      className="ml-2 inline cursor-pointer text-muted-foreground underline decoration-dotted underline-offset-4 transition-colors hover:text-foreground"
      onClick={() => {
        void openDesktopUpdateReleaseNotes(shell, releaseUrl);
      }}
      type="button"
    >
      Read more
      <ArrowRightIcon
        aria-hidden
        className="ml-1 inline size-3 -rotate-45 align-[-0.125em]"
        strokeWidth={2.25}
      />
    </button>
  );
}

export function showDesktopUpdateDownloadedToast(
  shell: DesktopUpdateShell,
  state: DesktopUpdateState,
): void {
  const releaseUrl = getDesktopUpdateReleaseUrl(getDesktopUpdateDownloadedVersion(state));
  toastManager.add({
    type: "success",
    title: "Update downloaded",
    description: (
      <>
        Restart the app from the update button to install it.
        {releaseUrl ? <ReleaseNotesLink releaseUrl={releaseUrl} shell={shell} /> : null}
      </>
    ),
  });
}

/** The same drawing can stay unsaved past the deadline for working chats. */
export function useWorkflowUpdateWait(waiting: DesktopUpdateState["installWhenIdle"]) {
  const pending = usePendingWorkflows(waiting !== undefined);
  const label = usePrivacyLabel();
  if (typeof pending === "string")
    return `Waiting for the workflow "${label("Task", pending, pending)}" to save`;
  if (pending !== null) return `Waiting for ${pending} workflows to save`;
  if (waiting?.counting) return formatWorkingChats(waiting);
  // Another window can still be saving or slow to answer.
  return waiting?.working === 0 ? "Waiting for SSHCode to finish saving" : null;
}

function WaitingDescription({
  initial,
}: {
  initial: NonNullable<DesktopUpdateState["installWhenIdle"]>;
}) {
  const waiting = useDesktopUpdateState()?.installWhenIdle ?? initial;
  const saving = useWorkflowUpdateWait(waiting);
  return saving ?? `${formatWorkingChats(waiting)}, at most 30 minutes.`;
}

export function showDesktopUpdateWaitingToast(
  bridge: Pick<DesktopBridge, "cancelUpdateWhenIdle">,
  state: Pick<DesktopUpdateState, "installWhenIdle">,
): void {
  const { installWhenIdle } = state;
  if (installWhenIdle === undefined) return;
  const id = toastManager.add({
    type: "info",
    title: "Waiting to restart",
    description: <WaitingDescription initial={installWhenIdle} />,
    ...(bridge.cancelUpdateWhenIdle
      ? {
          actionProps: {
            children: "Cancel",
            onClick: () => {
              toastManager.close(id);
              void bridge.cancelUpdateWhenIdle?.().catch(() => undefined);
            },
          },
        }
      : {}),
  });
}
