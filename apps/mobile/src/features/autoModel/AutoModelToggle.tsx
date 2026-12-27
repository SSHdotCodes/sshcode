import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { autoModelAvailable } from "@t3tools/client-runtime/auto-model";
import { autoModelSwitchSeedPatch } from "@t3tools/client-runtime/state/shared-settings";
import { AuthSettingsWriteScope, type EnvironmentId, type ServerConfig } from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { AsyncResult } from "effect/reactivity";
import { useCallback, useEffect, useMemo } from "react";
import { Pressable, StyleSheet } from "react-native";

import { SymbolView } from "../../components/AppSymbol";
import { AppText as Text } from "../../components/AppText";
import { cn } from "../../lib/cn";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../state/preferences";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import {
  readEnvironmentScope,
  useEnvironmentScope,
  useEnvironmentsWithScope,
} from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { alertSettingsNotSaved } from "../settings/settingsNotSavedAlert";

const serverSwitch = (config: ServerConfig | null) =>
  autoModelAvailable(config) ? config?.settings.autoModelEnabled : false;

/**
 * The owner's Auto switch on this server once it holds one; before that, and on older servers,
 * this phone's own (on unless switched off). A flip reaches every server that holds the switch.
 */
export function useAutoModelEnabled(
  environmentId: EnvironmentId | null,
): readonly [boolean, (enabled: boolean) => void] {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const save = useAtomSet(updateMobilePreferencesAtom);
  const owner = useAtomValue(serverEnvironment.configValueAtom(environmentId), serverSwitch);
  const persist = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const enabled =
    owner ?? (AsyncResult.isSuccess(preferences) && preferences.value.autoModelEnabled !== false);
  const setEnabled = useCallback(
    (value: boolean) => {
      save({ autoModelEnabled: value });
      const writes = [...appAtomRegistry.get(environmentServerConfigsAtom)]
        .filter(
          ([id, config]) =>
            config.environment.capabilities.autoModelSwitch === true &&
            readEnvironmentScope(id, AuthSettingsWriteScope),
        )
        .map(async ([id, config]) => ({
          label: config.environment.label,
          result: await persist({
            environmentId: id,
            input: { patch: { autoModelEnabled: value } },
          }),
        }));
      void Promise.all(writes).then(alertSettingsNotSaved);
    },
    [persist, save],
  );
  return [enabled, setEnabled];
}

const seeding = new Set<EnvironmentId>();

/** Seeds each connected server's unset Auto switch from this phone's own choice, if it made one. */
export function AutoModelSwitchSeed() {
  const configs = useAtomValue(environmentServerConfigsAtom);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const idsKey = [...configs.keys()].join("\n");
  const environments = useMemo(
    () => (idsKey ? idsKey.split("\n") : []).map((id) => ({ environmentId: id as EnvironmentId })),
    [idsKey],
  );
  const owners = useEnvironmentsWithScope(environments, AuthSettingsWriteScope);
  const seed = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const saved = AsyncResult.isSuccess(preferences) ? preferences.value.autoModelEnabled : undefined;
  useEffect(() => {
    for (const [environmentId, config] of configs) {
      const patch = autoModelSwitchSeedPatch(config, saved);
      if (!patch || !owners.has(environmentId) || seeding.has(environmentId)) continue;
      seeding.add(environmentId);
      void seed({ environmentId, input: { patch } }).finally(() => seeding.delete(environmentId));
    }
  }, [configs, owners, saved, seed]);
  return null;
}

/** The model picker's compact switch for first-prompt suggestions. Only an owner sees it. */
export function AutoModelToggle({ environmentId }: { environmentId: EnvironmentId | null }) {
  const [enabled, setEnabled] = useAutoModelEnabled(environmentId);
  const owner = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const available = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    autoModelAvailable,
  );
  if (!owner || !available) return null;
  return (
    <Pressable
      accessibilityRole="switch"
      accessibilityLabel="Auto: suggest a model for a new chat's first message"
      accessibilityHint="Syncs everywhere"
      accessibilityState={{ checked: enabled }}
      hitSlop={8}
      className={cn(
        "h-7 shrink-0 flex-row items-center gap-1 rounded-full px-2.5",
        enabled ? "border-primary/40 bg-primary/12" : "border-border bg-transparent",
      )}
      style={{ borderWidth: StyleSheet.hairlineWidth }}
      onPress={() => {
        void Haptics.selectionAsync().catch(() => undefined);
        setEnabled(!enabled);
      }}
    >
      <SymbolView
        name="sparkles"
        size={12}
        tintColorClassName={enabled ? "accent-primary" : "accent-icon-muted"}
        type="monochrome"
      />
      <Text
        numberOfLines={1}
        className={cn(
          "text-[13px] font-t3-medium",
          enabled ? "text-primary" : "text-foreground-muted",
        )}
      >
        Auto
      </Text>
    </Pressable>
  );
}
