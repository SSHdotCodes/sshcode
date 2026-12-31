import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type StorageUse,
} from "@t3tools/contracts";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { formatStorageBytes } from "@t3tools/shared/storageUsage";
import { useLayoutEffect, useRef, useState } from "react";

import { usePrivacyLabel, usePrivateComputers } from "../../hooks/usePrivacyMode";
import { useRemoteOpenState } from "../../remoteOpen";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { shellEnvironment } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button, InlineButton } from "../ui/button";
import { toastManager } from "../ui/toast";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";

/** The folder two levels above the shortcuts file, which every server names. */
export function dataFolder(keybindingsConfigPath: string | undefined): string | null {
  return /^(.+)[\\/][^\\/]+[\\/][^\\/]+$/.exec(keybindingsConfigPath ?? "")?.[1] ?? null;
}

function OpenFolderButton({
  environmentId,
  folder,
}: {
  readonly environmentId: EnvironmentId;
  readonly folder: string;
}) {
  const allowed = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  // On another computer the folder would open where nobody sees it.
  const here = useRemoteOpenState(environmentId).mode === "local-exec";
  const open = useAtomCommand(shellEnvironment.openInEditor, { reportFailure: false });
  if (!allowed || !here) return null;
  return (
    <Button
      size="sm"
      variant="outline"
      onClick={() =>
        void open({ environmentId, input: { cwd: folder, editor: "file-manager" } }).then(
          (result) => {
            if (result._tag === "Failure" && !isAtomCommandInterrupted(result))
              toastManager.add({ type: "error", title: "Could not open the folder" });
          },
        )
      }
    >
      Open folder
    </Button>
  );
}

/** Where the phone is warned too: writes soon fail below it. */
const LOW_DISK_BYTES = 5 * 1024 ** 3;
const NOT_WORTH_NAMING_BYTES = 1024 * 1024;

function sizes(parts: StorageUse["parts"], os: string) {
  return parts
    .filter(({ bytes }) => bytes === null || bytes >= NOT_WORTH_NAMING_BYTES)
    .map(({ name, bytes }) =>
      bytes === null ? `${name}: not measured` : `${name} ${formatStorageBytes(bytes, os)}`,
    )
    .join(" · ");
}

/** How full the disk is and what SSHCode has on it. Folders are measured only on a click. */
function SpaceUsed({
  environmentId,
  os,
}: {
  readonly environmentId: EnvironmentId;
  readonly os: string;
}) {
  const quick = useEnvironmentQuery(serverEnvironment.storageUse({ environmentId, input: {} }));
  const measure = useAtomCommand(serverEnvironment.measureStorageUse, { reportFailure: false });
  const [measured, setMeasured] = useState<StorageUse | "working" | "failed" | null>(null);
  const pending = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => pending.current?.abort(), []);
  const use = measured !== null && typeof measured === "object" ? measured : quick.data;
  if (!use) return quick.error ? "The free space could not be read." : "Reading the free space…";
  const free =
    use.freeBytes === null || use.totalBytes === null
      ? null
      : `${formatStorageBytes(use.freeBytes, os)} of ${formatStorageBytes(use.totalBytes, os)} free on this disk.`;
  return (
    <span className="wrap-anywhere">
      <span
        className={
          use.freeBytes !== null && use.freeBytes < LOW_DISK_BYTES
            ? "text-warning-foreground"
            : "text-foreground"
        }
      >
        {free}
      </span>{" "}
      {sizes(use.parts, os)}
      {typeof measured === "object" && measured !== null ? null : (
        <>
          {" · "}
          {measured === "working" ? (
            "Measuring the folders… This can take a minute or two."
          ) : (
            <InlineButton
              onClick={() => {
                if (pending.current) return;
                const controller = new AbortController();
                pending.current = controller;
                setMeasured("working");
                void measure({
                  environmentId,
                  input: { measure: true, signal: controller.signal },
                }).then((result) => {
                  pending.current = null;
                  if (!controller.signal.aborted)
                    setMeasured(result._tag === "Success" ? result.value : "failed");
                });
              }}
            >
              {measured === "failed"
                ? "Could not measure. Try again"
                : "Measure worktrees and files"}
            </InlineButton>
          )}
        </>
      )}
    </span>
  );
}

/** Someone removing the app must be able to see first that whole projects can live in here. */
export function DataFolderSettings() {
  const environments = usePrivateComputers(useSettingsScope().connectedEnvironments);
  const privateLabel = usePrivacyLabel();
  const folders = environments.flatMap((environment) => {
    const folder = dataFolder(environment.serverConfig?.keybindingsConfigPath);
    return folder === null ? [] : [{ environment, folder }];
  });
  if (folders.length === 0) return null;
  return (
    <SettingsSection id="storage-data" title="Data folder">
      {folders.map(({ environment, folder }, index) => (
        <SettingsRow
          id={index === 0 ? searchableSetting("storage-data-folder").id : undefined}
          key={environment.environmentId}
          title={folders.length > 1 ? environment.label : "Where your data is"}
          description={
            <>
              <span className="block wrap-anywhere select-text">
                {privateLabel("Folder", folder, folder)}
              </span>
              Holds chats, settings, projects made by name and files of chats without a project. It
              stays when you remove the app. Deleting it deletes them all.
            </>
          }
          status={
            environment.serverConfig?.environment.capabilities.storageUse ? (
              <SpaceUsed
                environmentId={environment.environmentId}
                os={environment.serverConfig.environment.platform.os}
              />
            ) : undefined
          }
          control={<OpenFolderButton environmentId={environment.environmentId} folder={folder} />}
        />
      ))}
    </SettingsSection>
  );
}
