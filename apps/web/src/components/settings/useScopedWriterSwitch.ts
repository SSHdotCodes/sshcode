import type { ModelSelection } from "@t3tools/contracts";
import { resolveSourceControlWriterModelSelection } from "@t3tools/shared/serverSettings";
import { getClientSettings, mergeEnvironmentSettings } from "../../hooks/useSettings";
import { resolveAppModelSelectionState } from "../../modelSelection";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
} from "../../providerInstances";
import { toastManager } from "../ui/toast";
import { useSettingsScope } from "./SettingsScopeContext";
import type { ScopedSettingsTarget } from "./scopedSettings";
import type { useScopedModelDisabledReason } from "./useScopedModelAvailability";
import { useUpdateScopedSettings } from "./useScopedSettings";

type WriterKey =
  | "sourceControlWriterModelSelection"
  | "reviewGuideModelSelection"
  | "handoffBriefModelSelection";

/**
 * Turning on a separate writer starts from each checkout's own model. A model pick is explicit.
 * A computer without a usable model stays off and is named, so it doesn't hold back the others.
 */
export function useScopedWriterSwitch(
  key: WriterKey,
  title: string,
  disabledReason: ReturnType<typeof useScopedModelDisabledReason>,
) {
  const { targets, connectedEnvironments } = useSettingsScope();
  const update = useUpdateScopedSettings();
  const enabled = targets.filter(({ settings }) => settings[key] !== null).length;
  return {
    mixed: enabled > 0 && enabled < targets.length,
    checked: enabled > 0 && enabled === targets.length,
    onCheckedChange(checked: boolean) {
      if (!checked) {
        update({ [key]: null });
        return;
      }
      const refused: string[] = [];
      const picks: Array<{ target: ScopedSettingsTarget; pick: ModelSelection }> = [];
      for (const target of targets) {
        if (target.settings[key] !== null) continue;
        const config = connectedEnvironments.find(
          (item) => item.environmentId === target.environmentId,
        )?.serverConfig;
        const providers = applyProviderInstanceSettings(
          deriveProviderInstanceEntries(config?.providers ?? []),
          target.settings,
          target.projectId,
        )
          .filter(
            (entry) =>
              entry.enabled && entry.isAvailable && entry.snapshot.supportsTextGeneration !== false,
          )
          .map((entry) => ({ ...entry.snapshot, enabled: true }));
        const pick = resolveAppModelSelectionState(
          {
            ...mergeEnvironmentSettings(target.settings, getClientSettings()),
            textGenerationModelSelection:
              key === "reviewGuideModelSelection"
                ? resolveSourceControlWriterModelSelection(
                    target.settings,
                    providers,
                    target.projectId,
                  )
                : target.settings.textGenerationModelSelection,
          },
          providers,
        );
        const reason = disabledReason(pick.instanceId, pick.model, target);
        if (reason) refused.push(reason);
        else picks.push({ target, pick });
      }
      if (picks.length === 0 && enabled > 0) {
        // On wherever it can be, so the only change left is off.
        update({ [key]: null });
        return;
      }
      if (refused.length > 0) {
        toastManager.add({
          type: picks.length > 0 ? "warning" : "error",
          title: picks.length > 0 ? "Not turned on everywhere" : title,
          description: [...new Set(refused)].join("\n"),
        });
      }
      if (picks.length === 0) return;
      update((_, { environmentId, projectId }) => {
        const choice = picks.find(
          ({ target }) => target.environmentId === environmentId && target.projectId === projectId,
        );
        return choice ? { [key]: choice.pick } : {};
      });
    },
  };
}
