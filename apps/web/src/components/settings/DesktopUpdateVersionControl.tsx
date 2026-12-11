import type { DesktopUpdateState } from "@t3tools/contracts";
import { useCallback, useState } from "react";

import { performDesktopUpdateAction } from "../desktopUpdate.actions";
import {
  getDesktopUpdateDownloadedVersion,
  resolveDesktopUpdateButtonAction,
} from "../desktopUpdate.logic";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

function versionLabel(
  version: string | null,
  withVersion: (version: string) => string,
  fallback: string,
) {
  return version === null || version.trim().length === 0 ? fallback : withVersion(version);
}

function isNotAppliedUpdate(state: DesktopUpdateState): boolean {
  return (
    state.notAppliedVersion !== undefined &&
    (state.status === "available" || state.status === "downloaded") &&
    getDesktopUpdateDownloadedVersion(state) === state.notAppliedVersion
  );
}

function visibleUpdaterError(state: DesktopUpdateState): string | null {
  if (state.status !== "error" && state.errorContext === null && !isNotAppliedUpdate(state)) {
    return null;
  }

  const message = state.message?.trim();
  if (message) return message;
  if (isNotAppliedUpdate(state)) {
    return `Update ${state.notAppliedVersion} did not apply.`;
  }
  if (state.errorContext === "download") return "Download failed.";
  if (state.errorContext === "install") return "Install failed.";
  return "Update check failed.";
}

export function DesktopUpdateVersionControl({ state }: { readonly state: DesktopUpdateState }) {
  const [isActionPending, setIsActionPending] = useState(false);
  const action = resolveDesktopUpdateButtonAction(state);

  const runAction = useCallback(() => {
    const bridge = window.desktopBridge;
    if (!bridge || isActionPending) return;
    setIsActionPending(true);
    void performDesktopUpdateAction({ bridge, state, action }).finally(() =>
      setIsActionPending(false),
    );
  }, [action, isActionPending, state]);

  const error = visibleUpdaterError(state);
  if (error !== null) {
    return (
      <div className="flex min-w-0 flex-col items-end gap-1.5">
        <Tooltip>
          <TooltipTrigger render={<span className="max-w-56 truncate text-xs text-destructive" />}>
            {error}
          </TooltipTrigger>
          <TooltipPopup side="top" className="max-w-80 whitespace-normal">
            {error}
          </TooltipPopup>
        </Tooltip>
        <Button size="sm" variant="outline" disabled={isActionPending} onClick={runAction}>
          Try again
        </Button>
      </div>
    );
  }

  if (state.status === "available") {
    return (
      <>
        <span className="text-xs text-muted-foreground">
          {versionLabel(
            state.availableVersion,
            (version) => `Update ${version} available`,
            "Update available",
          )}
        </span>
        <Button size="sm" variant="outline" disabled={isActionPending} onClick={runAction}>
          Download
        </Button>
      </>
    );
  }

  if (state.status === "downloading") {
    return (
      <span className="text-xs text-muted-foreground">
        {versionLabel(
          state.availableVersion ?? state.downloadedVersion,
          (version) => `Downloading ${version}…`,
          "Downloading update…",
        )}
      </span>
    );
  }

  if (state.status === "downloaded") {
    return (
      <Button size="sm" variant="outline" disabled={isActionPending} onClick={runAction}>
        {versionLabel(
          getDesktopUpdateDownloadedVersion(state),
          (version) => `Restart to install ${version}`,
          "Restart to install",
        )}
      </Button>
    );
  }

  if (state.status === "checking" || state.status === "idle") {
    return <span className="text-xs text-muted-foreground">Checking for updates…</span>;
  }

  if (state.status === "up-to-date") {
    return <span className="text-xs text-muted-foreground">Up to date</span>;
  }

  if (state.status === "disabled") {
    return <span className="text-xs text-muted-foreground">Updates unavailable</span>;
  }

  return null;
}
