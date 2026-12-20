import { useAtomValue } from "@effect/atom-react";
import type { MacAppId, MacAppStatus } from "@t3tools/contracts";
import { useCallback } from "react";

import { usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { shellEnvironment } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";

const UNAVAILABLE = { status: null, open: () => {} } as const;

export interface MacAppHandle {
  /** Installed on the Mac SSHCode runs on and openable from this device; null otherwise. */
  readonly status: MacAppStatus | null;
  /** Opens the app on that Mac, or brings it to the front, the way the Dock does. */
  readonly open: () => void;
}

/** A Mac app (Skydive) on the Mac this SSHCode runs on, for owner devices only. */
export function useMacApp(app: MacAppId): MacAppHandle {
  const environmentId = usePrimaryEnvironmentId();
  const allowed = useAtomValue(shellEnvironment.openMacApp.permissionAtom(environmentId));
  const usable = allowed && environmentId !== null;
  const status = useEnvironmentQuery(
    usable ? shellEnvironment.macAppStatus({ environmentId, input: { app } }) : null,
  );
  const openApp = useAtomCommand(shellEnvironment.openMacApp, `open ${app}`);
  const open = useCallback(() => {
    if (environmentId === null) return;
    void openApp({ environmentId, input: { app } });
  }, [app, environmentId, openApp]);
  if (!usable || !status.data?.installed) return UNAVAILABLE;
  return { status: status.data, open };
}
