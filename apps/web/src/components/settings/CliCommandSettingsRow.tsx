import { usePrivacyLabel } from "~/hooks/usePrivacyMode";
import type { DesktopCliCommandState } from "@t3tools/contracts";
import { useCallback, useEffect, useState } from "react";

import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";

/**
 * Settings › `sshcode` command: puts the desktop app's bundled CLI on PATH, or takes
 * it off again. Hidden where the desktop build has no launcher to install.
 */
export function CliCommandSettingsRow() {
  const label = usePrivacyLabel();
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge?.cliCommand;
  const [state, setState] = useState<DesktopCliCommandState | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    if (!bridge) return;
    let cancelled = false;
    void bridge
      .getState()
      .then((next) => {
        if (!cancelled) setState(next);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [bridge]);

  const change = useCallback(
    (action: "install" | "uninstall") => {
      if (!bridge || pending) return;
      setPending(true);
      void bridge[action]()
        .then(setState)
        .catch((error: unknown) => {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title:
                action === "install" ? "Could not install sshcode" : "Could not remove sshcode",
              data: {
                whenNamesHidden: { description: "Check the installation folder and try again." },
              },
              description: error instanceof Error ? error.message : "Something went wrong.",
            }),
          );
        })
        .finally(() => setPending(false));
    },
    [bridge, pending],
  );

  if (!bridge || !state?.supported) return null;
  const installed = state.installedPath !== null;
  const path = state.installedPath && label("File", state.installedPath, state.installedPath);
  const description = state.shadowedBy
    ? `Another sshcode at ${label("File", state.shadowedBy, state.shadowedBy)} runs first in a new terminal. Remove it to use SSHCode's.`
    : !installed
      ? "Run SSHCode's CLI as `sshcode` from any terminal."
      : state.onPath
        ? `Installed at ${path}. Open a new terminal to use it.`
        : `Installed at ${path}, which is not on your PATH yet. Add its folder to your PATH to run \`sshcode\`.`;

  return (
    <SettingsRow
      {...searchableSetting("cli-command")}
      description={description}
      control={
        <Button
          size="sm"
          variant="outline"
          disabled={pending}
          onClick={() => change(installed ? "uninstall" : "install")}
        >
          {installed ? "Remove" : "Install"}
        </Button>
      }
    />
  );
}
