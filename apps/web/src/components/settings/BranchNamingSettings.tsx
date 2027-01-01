import { BranchNamingMode, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";

import { usePrivacyLabel, usePrivacyMode } from "../../hooks/usePrivacyMode";
import { copyHiddenField } from "../../lib/copyHiddenField";
import { DraftInput } from "../ui/draft-input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { DraftTextarea } from "./DraftTextarea";
import { SettingsRow, SettingResetButton } from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";
import { BRANCH_NAMING_MODE_LABELS } from "./settingValueLabels";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

export function BranchNamingSettings() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings(
    (patch) => patch.branchNameInstructions ?? patch.branchNamePrefix,
  );
  const modeMixed = useScopedSettingsMixed(["branchNamingMode"]);
  const prefixMixed = useScopedSettingsMixed(["branchNamePrefix"]);
  const instructionsMixed = useScopedSettingsMixed(["branchNameInstructions"]);
  const label = usePrivacyLabel();
  // The app's own prefix names nobody.
  const hidePrefix =
    usePrivacyMode() &&
    !prefixMixed &&
    !!settings.branchNamePrefix &&
    settings.branchNamePrefix !== DEFAULT_SERVER_SETTINGS.branchNamePrefix;

  return (
    <>
      <SettingsRow
        serverScoped
        settingKeys={["branchNamingMode"]}
        {...searchableSetting("worktree-branch-naming")}
        description="Choose how new worktree branches are named from your first message."
        status={
          !modeMixed && settings.branchNamingMode === "semantic"
            ? "The model chooses a prefix that describes the work, such as feat/add-search, fix/login-timeout, or refactor/auth."
            : undefined
        }
        resetAction={
          settings.branchNamingMode !== DEFAULT_SERVER_SETTINGS.branchNamingMode || modeMixed ? (
            <SettingResetButton
              label="branch naming"
              onClick={() =>
                updateSettings({ branchNamingMode: DEFAULT_SERVER_SETTINGS.branchNamingMode })
              }
            />
          ) : null
        }
        control={
          <Select
            value={modeMixed ? null : settings.branchNamingMode}
            onValueChange={(value) => {
              if (BranchNamingMode.literals.includes(value as BranchNamingMode)) {
                updateSettings({ branchNamingMode: value as BranchNamingMode });
              }
            }}
          >
            <SelectTrigger size="sm" aria-label="Worktree branch naming">
              <SelectValue>
                {(value: BranchNamingMode | null) =>
                  value === null ? "Mixed" : BRANCH_NAMING_MODE_LABELS[value]
                }
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {BranchNamingMode.literals.map((mode) => (
                <SelectItem key={mode} value={mode}>
                  {BRANCH_NAMING_MODE_LABELS[mode]}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      {!modeMixed && settings.branchNamingMode === "static" ? (
        <SettingsRow
          serverScoped
          settingKeys={["branchNamePrefix"]}
          title="Branch prefix"
          description="For example, t3 or t3/ produces t3/add-search. Leave empty for no prefix."
          resetAction={
            prefixMixed ||
            settings.branchNamePrefix !== DEFAULT_SERVER_SETTINGS.branchNamePrefix ? (
              <SettingResetButton
                label="branch prefix"
                onClick={() =>
                  updateSettings({ branchNamePrefix: DEFAULT_SERVER_SETTINGS.branchNamePrefix })
                }
              />
            ) : null
          }
          control={
            <DraftInput
              aria-label="Branch prefix"
              autoCapitalize="none"
              spellCheck={false}
              placeholder={prefixMixed ? "Mixed" : "No prefix"}
              readOnly={hidePrefix}
              onCopy={copyHiddenField(hidePrefix, settings.branchNamePrefix)}
              value={
                hidePrefix
                  ? label("Branch", settings.branchNamePrefix, settings.branchNamePrefix)
                  : prefixMixed
                    ? ""
                    : settings.branchNamePrefix
              }
              onCommit={(next) => updateSettings({ branchNamePrefix: next.trim() })}
            />
          }
        />
      ) : null}
      {!modeMixed && settings.branchNamingMode === "custom" ? (
        <SettingsRow
          serverScoped
          settingKeys={["branchNameInstructions"]}
          title="Branch naming instructions"
          description="Appended to the naming prompt. The model returns the complete branch name; no prefix or suffix is added."
          resetAction={
            instructionsMixed || settings.branchNameInstructions !== "" ? (
              <SettingResetButton
                label="branch naming instructions"
                onClick={() => updateSettings({ branchNameInstructions: "" })}
              />
            ) : null
          }
        >
          <div className="mt-3 max-w-2xl pb-3.5">
            <DraftTextarea
              aria-label="Branch naming instructions"
              rows={4}
              value={instructionsMixed ? "" : settings.branchNameInstructions}
              placeholder={
                instructionsMixed
                  ? "Mixed. Enter instructions to apply to all selected targets."
                  : "Use julius/ followed by the issue ID and a short description."
              }
              onCommit={(next) => updateSettings({ branchNameInstructions: next.trim() })}
            />
          </div>
        </SettingsRow>
      ) : null}
    </>
  );
}
