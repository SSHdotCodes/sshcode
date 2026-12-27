import { useNavigate } from "@tanstack/react-router";
import type { ProviderInstanceId } from "@t3tools/contracts";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";

import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  sortProviderInstanceEntries,
} from "../../providerInstances";
import {
  getCustomModelOptionsByInstance,
  resolveAppModelSelectionState,
  selectsPlanAgent,
} from "../../modelSelection";
import { EMPTY_SERVER_PROVIDERS } from "../../state/server";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { ScopedSwitch } from "./ScopedSwitch";
import { useSettingsScope } from "./SettingsScopeContext";
import { SETTINGS_PICKER_TRIGGER_CLASSNAME, SettingsRow } from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";
import { useScopedWriterSwitch } from "./useScopedWriterSwitch";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

/**
 * The brief a chat carries when it moves to another model: on or off, and who
 * writes it. Off-switch on the writer row means the model being left writes it.
 */
export function HandoffBriefSettingsRows() {
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const navigate = useNavigate();
  const { environment, connectedEnvironments, target } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  const hasServerTargets = connectedEnvironments.length > 0;
  const serverProviders = environment?.serverConfig?.providers ?? EMPTY_SERVER_PROVIDERS;
  const mixedEnabled = useScopedSettingsMixed(["handoffBriefEnabled"]);
  const briefsOff = !settings.handoffBriefEnabled && !mixedEnabled;
  const mixedWriter = useScopedSettingsMixed(["handoffBriefModelSelection"]);

  const providers = serverProviders.filter((provider) => provider.supportsTextGeneration !== false);
  const instanceEntries = sortProviderInstanceEntries(
    applyProviderInstanceSettings(
      deriveProviderInstanceEntries(providers),
      settings,
      target?.projectId ?? null,
    ),
  );
  const disabledReason = useScopedModelDisabledReason(instanceEntries);
  const handoffSwitch = useScopedWriterSwitch(
    "handoffBriefModelSelection",
    "Handoff brief writer not saved",
    disabledReason,
  );
  const usesChosenWriter = settings.handoffBriefModelSelection !== null;
  const writerSelection = resolveAppModelSelectionState(
    {
      ...settings,
      textGenerationModelSelection:
        settings.handoffBriefModelSelection ?? settings.textGenerationModelSelection,
    },
    providers,
  );
  const writerEntry = instanceEntries.find(
    (entry) => entry.instanceId === writerSelection.instanceId,
  );
  const canChooseWriter = instanceEntries.some((entry) => entry.enabled && entry.isAvailable);
  const modelOptionsByInstance = getCustomModelOptionsByInstance(
    settings,
    providers,
    writerSelection.instanceId,
    writerSelection.model,
  );

  return (
    <>
      <SettingsRow
        serverScoped
        settingKeys={["handoffBriefEnabled"]}
        {...searchableSetting("handoff-brief")}
        description="When a chat moves to another model, a brief of the work so far goes with its history: the goal, what's done, what's next."
        control={
          <ScopedSwitch
            settingKeys={["handoffBriefEnabled"]}
            checked={settings.handoffBriefEnabled}
            onCheckedChange={(checked) => updateSettings({ handoffBriefEnabled: Boolean(checked) })}
            aria-label="Handoff brief"
          />
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["handoffBriefModelSelection"]}
        {...searchableSetting("handoff-brief-writer")}
        description={
          briefsOff
            ? "Turn on Handoff brief to choose a writer."
            : "The model you're leaving writes the brief unless you choose a writer."
        }
        control={
          briefsOff ? (
            <span className="text-xs text-muted-foreground">No brief, history only</span>
          ) : !hasServerTargets ? (
            <span className="text-xs text-muted-foreground">
              Connect a computer to choose who writes handoff briefs.
            </span>
          ) : (
            <div className="flex flex-wrap items-center justify-end gap-2">
              {(usesChosenWriter || mixedWriter) && canChooseWriter ? (
                <ProviderModelPicker
                  environmentId={environmentId}
                  activeInstanceId={writerSelection.instanceId}
                  model={writerSelection.model}
                  lockedProvider={null}
                  instanceEntries={instanceEntries}
                  modelOptionsByInstance={modelOptionsByInstance}
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  triggerAriaLabel="Handoff brief writer"
                  {...(mixedWriter ? { triggerLabel: "Mixed" } : {})}
                  {...(environmentId
                    ? {
                        onOpenProviderSetup: (instanceId: ProviderInstanceId) => {
                          void navigate({
                            to: "/settings/providers",
                            search: { environmentId, instanceId },
                          });
                        },
                      }
                    : {})}
                  getModelDisabledReason={disabledReason}
                  onInstanceModelChange={(instanceId, model) => {
                    const reason = disabledReason(instanceId, model);
                    if (reason) {
                      toastManager.add({
                        type: "error",
                        title: "Handoff brief writer not saved",
                        description: reason,
                      });
                      return;
                    }
                    updateSettings((current) => ({
                      handoffBriefModelSelection: pickModelSelection(
                        current.handoffBriefModelSelection,
                        instanceId,
                        model,
                      ),
                    }));
                  }}
                />
              ) : null}
              {usesChosenWriter && canChooseWriter && !mixedWriter && writerEntry ? (
                <TraitsPicker
                  provider={writerEntry.driverKind}
                  models={writerEntry.models}
                  model={writerSelection.model}
                  prompt=""
                  onPromptChange={() => {}}
                  modelOptions={writerSelection.options ?? []}
                  allowPromptInjectedEffort={false}
                  planModeEnabled={
                    settings.planModeEnabled || selectsPlanAgent(writerSelection.options)
                  }
                  triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                  onModelOptionsChange={(options) =>
                    updateSettings({
                      handoffBriefModelSelection: createModelSelection(
                        writerSelection.instanceId,
                        writerSelection.model,
                        options,
                      ),
                    })
                  }
                />
              ) : null}
              {!usesChosenWriter && !mixedWriter ? (
                <span className="text-xs text-muted-foreground">Model being left</span>
              ) : null}
              <Switch
                {...handoffSwitch}
                disabled={!usesChosenWriter && !canChooseWriter}
                aria-label="Choose the handoff brief writer"
              />
            </div>
          )
        }
      />
    </>
  );
}
