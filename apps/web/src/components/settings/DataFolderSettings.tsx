import { AuthOrchestrationOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";

import { usePrivacyLabel, usePrivateComputers } from "../../hooks/usePrivacyMode";
import { useRemoteOpenState } from "../../remoteOpen";
import { useEnvironmentScope } from "../../state/session";
import { shellEnvironment } from "../../state/shell";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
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
          control={<OpenFolderButton environmentId={environment.environmentId} folder={folder} />}
        />
      ))}
    </SettingsSection>
  );
}
