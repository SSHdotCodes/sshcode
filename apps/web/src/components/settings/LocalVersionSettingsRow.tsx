import { usePrivacyMode } from "../../hooks/usePrivacyMode";
import type { EnvironmentId, ServerConfig } from "@t3tools/contracts";
import type { ServerUpdateState } from "@t3tools/client-runtime/state/server";

import { useDesktopUpdateState } from "~/state/desktopUpdate";
import {
  resolveServerConfigVersionMismatch,
  resolveServerSelfUpdateCapability,
  supportsDesktopAppUpdate,
  supportsServerUpdateThreadContinuation,
} from "~/versionSkew";
import { ServerUpdateAction, ServerUpdateProgress } from "../ServerUpdateAction";
import { DesktopUpdateVersionControl } from "./DesktopUpdateVersionControl";
import { SettingsRow } from "./settingsLayout";

export function LocalVersionSettingsRow({
  environmentId,
  serverConfig,
  serverLabel,
  displayUrl,
  serverUpdateState,
}: {
  readonly environmentId: EnvironmentId;
  readonly serverConfig: Pick<ServerConfig, "environment"> | null;
  readonly serverLabel: string;
  readonly displayUrl: string | null;
  readonly serverUpdateState: ServerUpdateState;
}) {
  const hideNames = usePrivacyMode();
  const versionMismatch = resolveServerConfigVersionMismatch(serverConfig);
  const desktopUpdateState = useDesktopUpdateState();
  const desktopManaged = typeof window !== "undefined" && window.desktopBridge !== undefined;
  // Builds without an update feed (development, private builds) report "disabled": they keep
  // the server-version row below instead of claiming updates are unavailable.
  const desktopControl =
    desktopManaged && desktopUpdateState !== null && desktopUpdateState.status !== "disabled" ? (
      <DesktopUpdateVersionControl state={desktopUpdateState} />
    ) : null;
  const serverControl =
    versionMismatch && serverUpdateState.status !== "running" ? (
      <ServerUpdateAction
        size="sm"
        environmentId={environmentId}
        serverLabel={serverLabel}
        selfUpdate={resolveServerSelfUpdateCapability(serverConfig)}
        installation={serverConfig?.environment.capabilities.serverInstallation}
        desktopAppUpdate={supportsDesktopAppUpdate(serverConfig)}
        threadContinuation={supportsServerUpdateThreadContinuation(serverConfig)}
        targetVersion={versionMismatch.clientVersion}
        label={
          serverUpdateState.status === "failed"
            ? "Try again"
            : `Update to ${versionMismatch.clientVersion}`
        }
      />
    ) : serverUpdateState.status === "idle" && serverConfig ? (
      <span className="text-xs text-muted-foreground">Up to date</span>
    ) : undefined;

  return (
    <SettingsRow
      title="Version"
      description={
        serverUpdateState.status !== "idle" ? (
          <ServerUpdateProgress state={serverUpdateState} />
        ) : (
          [serverConfig?.environment.serverVersion ?? null, hideNames ? null : displayUrl]
            .filter((value): value is string => value !== null)
            .join(" · ") || "Loading…"
        )
      }
      // Until the desktop updater's state arrives, show nothing rather than a guess.
      control={
        desktopManaged && desktopUpdateState === null ? null : (desktopControl ?? serverControl)
      }
    />
  );
}
