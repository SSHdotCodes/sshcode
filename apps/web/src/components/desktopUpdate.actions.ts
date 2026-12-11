import type {
  DesktopBridge,
  DesktopUpdateActionResult,
  DesktopUpdateState,
} from "@t3tools/contracts";

import { ensureLocalApi } from "~/localApi";
import {
  getDesktopUpdateActionError,
  getDesktopUpdateCheckError,
  getDesktopUpdateInstallConfirmationMessage,
  installDesktopUpdate,
  shouldToastDesktopUpdateActionResult,
  type DesktopUpdateButtonAction,
} from "./desktopUpdate.logic";
import {
  showDesktopUpdateDownloadedToast,
  showDesktopUpdateWaitingToast,
} from "./desktopUpdate.toast";
import { stackedThreadToast, toastManager } from "./ui/toast";

export type ReportLocalUpdateError = (title: string, description: string) => void;

export const toastLocalUpdateError: ReportLocalUpdateError = (title, description) => {
  toastManager.add(stackedThreadToast({ type: "error", title, description }));
};

/** Downloads this app's update. Resolves true when it is ready to install;
    failures go to `reportError` (a toast by default) and resolve false. */
export async function downloadLocalUpdate(
  bridge: DesktopBridge,
  {
    notifyDownloaded,
    reportError = toastLocalUpdateError,
  }: { readonly notifyDownloaded: boolean; readonly reportError?: ReportLocalUpdateError },
): Promise<boolean> {
  try {
    const result = await bridge.downloadUpdate();
    if (result.completed && notifyDownloaded) {
      showDesktopUpdateDownloadedToast(bridge, result.state);
    }
    const actionError = shouldToastDesktopUpdateActionResult(result)
      ? getDesktopUpdateActionError(result)
      : null;
    if (actionError) reportError("Could not download update", actionError);
    return result.completed;
  } catch (error) {
    reportError(
      "Could not start update download",
      error instanceof Error ? error.message : "An unexpected error occurred.",
    );
    return false;
  }
}

/** Installs this app's downloaded update, which relaunches the app. Resolves
    true when the relaunch, or the wait for working chats before it, is under
    way. Failures go to `reportError` (a toast by default). A refused install
    (the download is not marked ready yet) leaves the restart to the user. */
export async function installLocalUpdate(
  bridge: DesktopBridge,
  reportError: ReportLocalUpdateError = toastLocalUpdateError,
  install: () => Promise<DesktopUpdateActionResult> = () => bridge.installUpdate(),
): Promise<boolean> {
  try {
    const result = await install();
    if (!result.accepted) {
      showDesktopUpdateDownloadedToast(bridge, result.state);
      return false;
    }
    const actionError = shouldToastDesktopUpdateActionResult(result)
      ? getDesktopUpdateActionError(result)
      : null;
    if (!actionError) {
      showDesktopUpdateWaitingToast(bridge, result.state);
      return true;
    }
    reportError("Could not install update", actionError);
    return false;
  } catch (error) {
    reportError(
      "Could not install update",
      error instanceof Error ? error.message : "An unexpected error occurred.",
    );
    return false;
  }
}

export async function performDesktopUpdateAction({
  bridge,
  state,
  action,
}: {
  readonly bridge: DesktopBridge;
  readonly state: DesktopUpdateState;
  readonly action: DesktopUpdateButtonAction;
}): Promise<void> {
  if (action === "download") {
    await downloadLocalUpdate(bridge, { notifyDownloaded: true });
    return;
  }

  if (action === "install") {
    let confirmed = false;
    try {
      confirmed = await ensureLocalApi().dialogs.confirm(
        getDesktopUpdateInstallConfirmationMessage(state, {
          waitsForIdle: bridge.installUpdateWhenIdle !== undefined,
        }),
      );
    } catch (error) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: "Could not confirm update",
          description: error instanceof Error ? error.message : "Update confirmation failed.",
        }),
      );
      return;
    }
    if (!confirmed) return;
    await installLocalUpdate(bridge, toastLocalUpdateError, () =>
      installDesktopUpdate(bridge, state),
    );
    return;
  }

  try {
    const result = await bridge.checkForUpdate();
    const checkError = getDesktopUpdateCheckError(result);
    if (!checkError) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: "Could not check for updates",
        description: checkError,
      }),
    );
  } catch (error) {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: "Could not check for updates",
        description: error instanceof Error ? error.message : "Update check failed.",
      }),
    );
  }
}
