import { privacyLabel } from "@t3tools/client-runtime/privacy";
import { usePrivateComputers, usePrivacyLabel, usePrivacyMode } from "../../hooks/usePrivacyMode";
import { DeviceToolVersions } from "../device/DeviceToolVersions";
import { AuthSettingsWriteScope } from "@t3tools/contracts";
import { readEnvironmentScope, useEnvironmentScope } from "../../state/session";
import { Tooltip, TooltipTrigger, TooltipPopup } from "../ui/tooltip";
import { AppleIcon, AndroidIcon } from "../Icons";
import { Spinner } from "../ui/spinner";
import type { EnvironmentId, SshDeviceHostConfig } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { randomUUID } from "../../lib/utils";
import { useState } from "react";
import { deviceEnvironment, useDeviceState } from "../../state/device";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { MoreVertical, PlusIcon } from "lucide-react";
import { Menu, MenuTrigger, MenuPopup, MenuItem } from "../ui/menu";
import { SettingsRow } from "./settingsLayout";

import { useSettingsScope } from "./SettingsScopeContext";
import { toastManager } from "../ui/toast";
import { requestConfirmDialog } from "../../confirmDialog";
import { failedComputers, updateDeviceHosts } from "./deviceHostsSettings.logic";
import { DeviceHostEditor } from "./DeviceHostEditor";
import { useHostConnectionChecks } from "./useHostConnectionChecks";
import { deviceHostConnectionKey } from "./deviceHostConnectionChecks";

export function DeviceHostsSettings(props: { environmentId: EnvironmentId | null }) {
  const settingsScope = useSettingsScope();
  const { scope } = settingsScope;
  const label = usePrivacyLabel();
  const environments = usePrivateComputers(settingsScope.environments);
  const connectedEnvironments = usePrivateComputers(settingsScope.connectedEnvironments);
  const canConfigure = useEnvironmentScope(props.environmentId, AuthSettingsWriteScope);
  const projectScope = scope.kind === "project" || scope.kind === "checkout";
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [editing, setEditing] = useState<{
    host: SshDeviceHostConfig;
    isNew: boolean;
    lists: ReadonlyMap<EnvironmentId, readonly SshDeviceHostConfig[] | undefined>;
  } | null>(null);
  const openEditor = (host: SshDeviceHostConfig, isNew: boolean) =>
    setEditing({
      host,
      isNew,
      lists: new Map(
        environments.map((env) => [env.environmentId, env.serverConfig?.settings.deviceHosts]),
      ),
    });
  const [busy, setBusy] = useState(false);
  const targets = environments.map((environment) => ({
    environmentId: environment.environmentId,
    label: environment.label,
    connected: environment.connection.phase === "connected",
  }));
  const { checks, testConnection } = useHostConnectionChecks(targets);
  const save = async (host: SshDeviceHostConfig, remove = false) => {
    if (!props.environmentId || projectScope) return;
    const original = !remove && editing && !editing.isNew ? editing.host : undefined;
    setBusy(true);
    try {
      const results = await Promise.allSettled(
        environments.map(async (environment) => {
          if (environment.connection.phase !== "connected" || !environment.serverConfig) {
            throw new Error("Computer disconnected");
          }
          if (!readEnvironmentScope(environment.environmentId, AuthSettingsWriteScope)) {
            throw new Error("This connection cannot change device settings.");
          }
          const expectedDeviceHosts =
            editing?.lists.get(environment.environmentId) ??
            environment.serverConfig.settings.deviceHosts;
          const deviceHosts = updateDeviceHosts(expectedDeviceHosts, host, remove, original);
          if (deviceHosts === expectedDeviceHosts) return AsyncResult.success(undefined);
          return update({
            environmentId: environment.environmentId,
            input: { patch: { expectedDeviceHosts, deviceHosts } },
          });
        }),
      );
      const failed = failedComputers(environments, results);
      if (failed.length === 0) {
        setEditing(null);
      } else {
        toastManager.add({
          type: "error",
          title: "Device hosts not saved on all computers",
          description: failed.join("\n"),
          data: {
            whenNamesHidden: {
              description: `${failed.length} of ${targets.length} computers failed.`,
            },
          },
        });
      }
    } finally {
      setBusy(false);
    }
  };
  // One Remove reaches every selected computer, whichever name it stands under.
  const removeHost = async (host: SshDeviceHostConfig) => {
    const from = environments.map((environment) => environment.label).join(", ");
    const message = `Remove ${label("Computer", host.id, host.label)}?\nIts simulators and emulators are no longer available on ${from}.`;
    const confirmed =
      (await requestConfirmDialog(message, { variant: "destructive" })) ?? window.confirm(message);
    if (confirmed) await save(host, true);
  };
  return (
    <SettingsRow
      id="device-hosts"
      title="Device hosts"
      serverScoped
      settingKeys={["deviceHosts"]}
      description="Add computers that have simulators or emulators. The selected computers connect to them over SSH and set up the device tools."
      control={
        <Button
          size="sm"
          variant="outline"
          disabled={
            !canConfigure || projectScope || busy || !props.environmentId || editing !== null
          }
          onClick={() => openEditor({ id: randomUUID(), label: "", target: "" }, true)}
        >
          <PlusIcon className="size-3.5" /> Add host
        </Button>
      }
    >
      <div className="mt-2.5 pb-2">
        {!props.environmentId ? (
          <p className="rounded-lg border border-border/50 bg-muted/20 px-3 py-2.5 text-xs text-muted-foreground">
            Connect a selected computer to manage device hosts.
          </p>
        ) : (
          <>
            {connectedEnvironments.map((environment) => (
              <div key={environment.environmentId}>
                {connectedEnvironments.length > 1 ? (
                  <p className="pt-3 pb-1 text-xs font-medium text-muted-foreground">
                    {environment.label}
                  </p>
                ) : null}
                <DeviceHostList
                  environmentLabel={environment.label}
                  environmentId={environment.environmentId}
                  hosts={environment.serverConfig?.settings.deviceHosts ?? []}
                  busy={!canConfigure || projectScope || busy}
                  checks={checks}
                  testConnection={async (host) => {
                    const results = await testConnection(host);
                    if (!results) return;
                    const failed = targets.filter(
                      (target) => results[target.environmentId]?.status === "failed",
                    );
                    const name = privacyLabel(true, "Computer", host.id, host.label);
                    toastManager.add({
                      data: {
                        whenNamesHidden: {
                          title: failed.length
                            ? `${name}: ${failed.length} of ${targets.length} computers failed`
                            : `${name}: connection checks passed`,
                          ...(failed.length
                            ? {
                                description: `Could not connect from ${failed.map((target) => privacyLabel(true, "Computer", target.environmentId, target.label)).join(", ")}.`,
                              }
                            : {}),
                        },
                      },
                      type: failed.length ? "error" : "success",
                      title: failed.length
                        ? `${host.label}: ${failed.length} of ${targets.length} computers failed`
                        : `${host.label}: connection checks passed`,
                      description: failed.length
                        ? `Could not connect from ${failed.map((target) => target.label).join(", ")}.`
                        : "Connected or already available locally on each selected computer.",
                    });
                    return results;
                  }}
                  onEdit={(host) => openEditor(host, false)}
                  onRemove={(host) => void removeHost(host)}
                />
              </div>
            ))}
            {editing ? (
              <DeviceHostEditor
                key={editing.host.id}
                host={editing.host}
                isNew={editing.isNew}
                targets={targets}
                busy={busy}
                onSave={(host) => void save(host)}
                onClose={() => setEditing(null)}
              />
            ) : null}
          </>
        )}
      </div>
    </SettingsRow>
  );
}

function DeviceHostList({
  environmentLabel,
  environmentId,
  hosts,
  busy,
  onEdit,
  onRemove,
  checks,
  testConnection,
}: {
  environmentLabel: string;
  environmentId: EnvironmentId;
  hosts: ReadonlyArray<SshDeviceHostConfig>;
  busy: boolean;
  onEdit: (host: SshDeviceHostConfig) => void;
  onRemove: (host: SshDeviceHostConfig) => void;
  checks: ReturnType<typeof useHostConnectionChecks>["checks"];
  testConnection: ReturnType<typeof useHostConnectionChecks>["testConnection"];
}) {
  const label = usePrivacyLabel();
  const hidden = usePrivacyMode();
  const { state } = useDeviceState(environmentId);
  const retry = useAtomCommand(deviceEnvironment.list);
  const [retrying, setRetrying] = useState<string | null>(null);
  return (
    <>
      {hosts.length === 0 ? (
        <p className="rounded-lg border border-border/50 bg-muted/20 px-3 py-2.5 text-xs text-muted-foreground">
          No remote device hosts added yet.
        </p>
      ) : null}
      {hosts.map((host) => {
        const name = label("Computer", host.id, host.label);
        const status = state.hostStatuses[host.id];
        const check = checks[deviceHostConnectionKey(host)]?.[environmentId];
        const platforms =
          (check?.status === "connected" ? check.platforms : undefined) ??
          state.hosts.find((value) => value.id === host.id)?.platforms ??
          [];
        const progress =
          check?.status === "pending"
            ? "Checking connection…"
            : status?.status === "installing"
              ? "Installing device support…"
              : status?.status === "starting"
                ? "Connecting…"
                : null;
        const error =
          check?.status === "failed"
            ? check.error
            : check?.status === "local"
              ? undefined
              : status?.status === "failed"
                ? status.detail
                : undefined;
        return (
          <div
            key={host.id}
            className="flex min-h-12 items-center gap-2 border-t border-border/50 py-2.5"
          >
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-2">
                <p className="truncate text-sm font-medium">{name}</p>
                {platforms
                  .filter((platform) => platform.available)
                  .map((platform) => (
                    <Tooltip key={platform.platform}>
                      <TooltipTrigger
                        render={
                          <span
                            tabIndex={0}
                            role="img"
                            aria-label={
                              platform.platform === "ios" ? "iOS available" : "Android available"
                            }
                            className="shrink-0 text-muted-foreground"
                          />
                        }
                      >
                        {platform.platform === "ios" ? (
                          // The Apple mark is bottom-heavy; lift it so it does not dip under the label.
                          <AppleIcon className="size-3.5 -translate-y-px" />
                        ) : (
                          <AndroidIcon className="size-3.5" />
                        )}
                      </TooltipTrigger>
                      <TooltipPopup>
                        {platform.platform === "ios" ? "iOS available" : "Android available"}
                      </TooltipPopup>
                    </Tooltip>
                  ))}
              </div>
              <p className="truncate text-xs text-muted-foreground">
                {label("Site", host.target, host.target)}
              </p>
              <DeviceToolVersions
                owner={environmentLabel}
                error={
                  hidden
                    ? undefined
                    : state.hosts.find((value) => value.id === host.id)?.toolInspectionError
                }
                tools={
                  state.hosts.find((value) => value.id === host.id)?.tools ??
                  (check?.status === "connected" ? check.tools : undefined)
                }
              />
              {check?.status === "local" ? (
                <p className="mt-1 text-xs text-muted-foreground">Already available locally</p>
              ) : null}
              {error ? (
                <div className="mt-1" role="status">
                  <details className="text-xs text-destructive">
                    <summary>Connection failed</summary>
                    {!hidden && <p className="mt-1 whitespace-pre-wrap break-words">{error}</p>}
                  </details>
                </div>
              ) : null}
            </div>
            {progress ? (
              <span
                role="status"
                className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
              >
                <Spinner size="xs" />
                {progress}
              </span>
            ) : null}
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    size="icon-sm"
                    variant="ghost-muted"
                    disabled={busy}
                    aria-label={name + " options"}
                  />
                }
              >
                <MoreVertical />
              </MenuTrigger>
              <MenuPopup align="end">
                <MenuItem
                  onClick={() => {
                    onEdit(host);
                  }}
                >
                  Edit
                </MenuItem>
                <MenuItem variant="destructive" onClick={() => onRemove(host)}>
                  Remove
                </MenuItem>
              </MenuPopup>
            </Menu>
            {status?.status === "failed" &&
            state.supportsHostRetry &&
            state.hostStatus !== "disabled" ? (
              <Button
                size="sm"
                variant="outline"
                disabled={busy || retrying !== null}
                onClick={() => {
                  setRetrying(host.id);
                  void retry({ environmentId, input: { retryHostId: host.id } }).finally(() =>
                    setRetrying(null),
                  );
                }}
              >
                {retrying === host.id ? "Trying again…" : "Try again"}
              </Button>
            ) : (
              <Button
                size="sm"
                variant="outline"
                disabled={busy || progress !== null}
                onClick={() => void testConnection(host)}
              >
                Test connection
              </Button>
            )}
          </div>
        );
      })}
    </>
  );
}
