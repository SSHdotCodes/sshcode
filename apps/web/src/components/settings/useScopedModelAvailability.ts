import { usePrivateComputers } from "../../hooks/usePrivacyMode";
import type { ProviderInstanceId } from "@t3tools/contracts";
import { useCallback } from "react";

import { mergeEnvironmentSettings, useClientSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import type { ScopedSettingsTarget } from "./scopedSettings";
import { useSettingsScope } from "./SettingsScopeContext";

/**
 * A model choice fans out to every selected target, so it must exist on all
 * of them. Returns the reason a (instance, model) pair cannot be applied, or
 * null when every target can honor it. The representative's entries decide
 * which driver the instance id names. An automatically chosen writer uses
 * only its own target and its local provider.
 */
export function useScopedModelDisabledReason(entries: readonly ProviderInstanceEntry[]) {
  const { targets, connectedEnvironments } = useSettingsScope();
  const settings = useClientSettings();
  const environments = usePrivateComputers(connectedEnvironments);
  return useCallback(
    (
      instanceId: ProviderInstanceId,
      model: string,
      target?: ScopedSettingsTarget,
    ): string | null => {
      const sourceEntry = entries.find((entry) => entry.instanceId === instanceId);
      for (const candidate of target ? [target] : targets) {
        const environment = environments.find(
          (entry) => entry.environmentId === candidate.environmentId,
        );
        const config = environment?.serverConfig;
        if (!config) continue;
        const entry = applyProviderInstanceSettings(
          deriveProviderInstanceEntries(config.providers),
          candidate.settings,
          candidate.projectId,
        ).find((option) => option.instanceId === instanceId);
        const options = getCustomModelOptionsByInstance(
          mergeEnvironmentSettings(candidate.settings, settings),
          config.providers,
        ).get(instanceId);
        if (
          !entry?.enabled ||
          !entry.isAvailable ||
          (!target && entry.driverKind !== sourceEntry?.driverKind) ||
          !options?.some((option) => option.slug === model && !option.isUnavailable)
        ) {
          return `This model is unavailable on ${environment?.label ?? "a selected computer"}. Select that computer to choose its model separately.`;
        }
      }
      return null;
    },
    [entries, environments, settings, targets],
  );
}
