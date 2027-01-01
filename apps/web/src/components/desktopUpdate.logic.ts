import type {
  DesktopBridge,
  DesktopUpdateActionResult,
  DesktopUpdateCheckResult,
  DesktopUpdateState,
} from "@t3tools/contracts";

export type DesktopUpdateButtonAction = "download" | "install" | "none";

// SSHCode's public releases (the one-click updater installs these).
const DESKTOP_RELEASE_HISTORY_URL = "https://github.com/SSHdotCodes/sshcode/releases";
const DESKTOP_RELEASE_TAG_URL = `${DESKTOP_RELEASE_HISTORY_URL}/tag`;

/**
 * The main process fills `downloadedVersion` from the updater's `update-downloaded`
 * event, which is dispatched on its own fiber. A download RPC can therefore resolve
 * before that write lands, so fall back to the version the download was started for.
 */
export function getDesktopUpdateDownloadedVersion(state: DesktopUpdateState): string | null {
  return state.downloadedVersion ?? state.availableVersion;
}

/** Release notes for an exact downloaded build; nightly suffixes are part of the tag. */
export function getDesktopUpdateReleaseUrl(version: string | null): string | null {
  const normalizedVersion = version?.trim();
  if (!normalizedVersion) return null;
  return `${DESKTOP_RELEASE_TAG_URL}/v${encodeURIComponent(normalizedVersion)}`;
}

export function getDesktopUpdateReleaseHistoryUrl(): string {
  return DESKTOP_RELEASE_HISTORY_URL;
}

export function resolveDesktopUpdateButtonAction(
  state: DesktopUpdateState,
): DesktopUpdateButtonAction {
  if (
    state.downloadedVersion &&
    (state.status === "downloaded" ||
      (state.status === "error" &&
        (state.errorContext === null || state.errorContext === "install")))
  ) {
    return "install";
  }
  if (state.status === "available") {
    return "download";
  }
  if (state.status === "error") {
    if (state.errorContext === "download" && state.availableVersion) {
      return "download";
    }
  }
  return "none";
}

export function shouldShowArm64IntelBuildWarning(state: DesktopUpdateState | null): boolean {
  return state?.hostArch === "arm64" && state.appArch === "x64";
}

export function isDesktopUpdateButtonDisabled(state: DesktopUpdateState | null): boolean {
  return state?.status === "downloading";
}

export function getArm64IntelBuildWarningDescription(state: DesktopUpdateState): string {
  if (!shouldShowArm64IntelBuildWarning(state)) {
    return "This install is using the correct architecture.";
  }

  const action = resolveDesktopUpdateButtonAction(state);
  if (action === "download") {
    return "This Mac has Apple Silicon, but SSHCode is still running the Intel build under Rosetta. Download the available update to switch to the native Apple Silicon build.";
  }
  if (action === "install") {
    return "This Mac has Apple Silicon, but SSHCode is still running the Intel build under Rosetta. Restart to install the downloaded Apple Silicon build.";
  }
  return "This Mac has Apple Silicon, but SSHCode is still running the Intel build under Rosetta. The next app update will replace it with the native Apple Silicon build.";
}

const CHECKING_CHATS = "Checking for working chats";

export function getDesktopUpdateButtonTooltip(
  state: DesktopUpdateState,
  workflowWait?: string | null,
): string {
  if (workflowWait) return `${workflowWait}. Click to restart now.`;
  if (state.installWhenIdle?.counting) return `${CHECKING_CHATS}. Click to restart now.`;
  if (
    state.notAppliedVersion !== undefined &&
    (state.status === "available" || state.status === "downloaded") &&
    getDesktopUpdateDownloadedVersion(state) === state.notAppliedVersion
  ) {
    return `Update ${state.notAppliedVersion} did not apply. Click to try again.`;
  }
  if (
    (state.status === "available" || state.status === "error") &&
    state.errorContext === "download" &&
    state.availableVersion
  ) {
    return `Download failed for ${state.availableVersion}. Click to try again.`;
  }
  if (
    (state.status === "downloaded" || state.status === "error") &&
    state.errorContext === "install" &&
    state.downloadedVersion
  ) {
    return `Install failed for ${state.downloadedVersion}. Click to try again.`;
  }
  if (state.status === "available") {
    return `Update ${state.availableVersion ?? "available"} ready to download`;
  }
  if (state.status === "downloading") {
    const progress =
      typeof state.downloadPercent === "number" ? ` (${Math.floor(state.downloadPercent)}%)` : "";
    return `Downloading update${progress}`;
  }
  if (state.installWhenIdle !== undefined) {
    return `Update ${state.downloadedVersion ?? "ready"} installs when chats finish (${state.installWhenIdle.working} working). Click to restart now.`;
  }
  if (state.status === "downloaded") {
    return `Update ${state.downloadedVersion ?? state.availableVersion ?? "ready"} downloaded. Click to restart and install.`;
  }
  if (state.status === "error") {
    if (state.downloadedVersion) {
      return `Update ${state.downloadedVersion} downloaded. Click to restart and install.`;
    }
    return state.message ?? "Update failed";
  }
  return "Up to date";
}

export const formatWorkingChats = ({
  working,
  counting,
}: NonNullable<DesktopUpdateState["installWhenIdle"]>) =>
  counting ? CHECKING_CHATS : `${working} ${working === 1 ? "chat" : "chats"} working`;

/**
 * Confirms an install. A shell that can wait for idle chats waits for them;
 * once it waits, confirming means restarting now.
 */
export function getDesktopUpdateInstallConfirmationMessage(
  state: Pick<DesktopUpdateState, "availableVersion" | "downloadedVersion" | "installWhenIdle">,
  options: { readonly waitsForIdle?: boolean } = {},
): string {
  const version = state.downloadedVersion ?? state.availableVersion;
  const named = version ? ` ${version}` : "";
  if (state.installWhenIdle !== undefined) {
    const { working, counting } = state.installWhenIdle;
    if (counting)
      return `Restart SSHCode now to install${named}?\n\nAny working chats will be interrupted.`;
    if (working === 0) return `Restart SSHCode now to install${named}?`;
    return `Restart SSHCode now to install${named}?\n\n${working} working ${working === 1 ? "chat" : "chats"} will be interrupted.`;
  }
  return options.waitsForIdle
    ? `Install update${named} and restart SSHCode?\n\nIf agents are working, SSHCode waits for them to finish, up to 30 minutes.`
    : `Install update${named} and restart SSHCode?\n\nAny running tasks will be interrupted. Make sure you're ready before continuing.`;
}

/** Restarts now while an install already waits for idle chats; otherwise waits for them when the shell can. */
export function installDesktopUpdate(
  bridge: Pick<DesktopBridge, "installUpdate" | "installUpdateWhenIdle">,
  state: Pick<DesktopUpdateState, "installWhenIdle"> | null,
): Promise<DesktopUpdateActionResult> {
  return state?.installWhenIdle === undefined && bridge.installUpdateWhenIdle
    ? bridge.installUpdateWhenIdle()
    : bridge.installUpdate();
}

export function getDesktopUpdateActionError(result: DesktopUpdateActionResult): string | null {
  if (!result.accepted || result.completed) return null;
  if (typeof result.state.message !== "string") return null;
  const message = result.state.message.trim();
  return message.length > 0 ? message : null;
}

export function getDesktopUpdateCheckError(result: DesktopUpdateCheckResult): string | null {
  const message = typeof result.state.message === "string" ? result.state.message.trim() : "";
  if (!result.checked) {
    return message.length > 0 ? message : "Automatic updates are not available in this build.";
  }
  if (result.state.status === "error") {
    return message.length > 0 ? message : "Update check failed.";
  }
  return null;
}

export function shouldToastDesktopUpdateActionResult(result: DesktopUpdateActionResult): boolean {
  return getDesktopUpdateActionError(result) !== null;
}

export function canCheckForUpdate(state: DesktopUpdateState | null): boolean {
  if (!state || !state.enabled) return false;
  return (
    state.status !== "checking" && state.status !== "downloading" && state.status !== "disabled"
  );
}
