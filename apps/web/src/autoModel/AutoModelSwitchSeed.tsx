import { useAtomValue } from "@effect/atom-react";
import { autoModelSwitchSeedPatch } from "@t3tools/client-runtime/state/shared-settings";
import { AuthSettingsWriteScope, type EnvironmentId } from "@t3tools/contracts";
import type { ClientSettings } from "@t3tools/contracts/settings";
import { useEffect, useMemo } from "react";

import { useClientSettings, useClientSettingsHydrated } from "../hooks/useSettings";
import { environmentServerConfigsAtom, serverEnvironment } from "../state/server";
import { useEnvironmentsWithScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";

const savedAutoModelEnabled = (settings: ClientSettings) => settings.autoModelEnabled;
const seeding = new Set<EnvironmentId>();

/**
 * Seeds each connected server's unset Auto switch from this device's own, once its settings load.
 * This device saves its defaults, so only an off switch counts as a choice. A server keeps the
 * first seed it gets; after that every device reads the server's switch.
 */
export function AutoModelSwitchSeed() {
  const configs = useAtomValue(environmentServerConfigsAtom);
  const hydrated = useClientSettingsHydrated();
  const saved = useClientSettings(savedAutoModelEnabled);
  const idsKey = [...configs.keys()].join("\n");
  const environments = useMemo(
    () => (idsKey ? idsKey.split("\n") : []).map((id) => ({ environmentId: id as EnvironmentId })),
    [idsKey],
  );
  const owners = useEnvironmentsWithScope(environments, AuthSettingsWriteScope);
  const seed = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  useEffect(() => {
    if (!hydrated) return;
    for (const [environmentId, config] of configs) {
      const patch = autoModelSwitchSeedPatch(config, saved ? undefined : false);
      if (!patch || !owners.has(environmentId) || seeding.has(environmentId)) continue;
      seeding.add(environmentId);
      void seed({ environmentId, input: { patch } }).finally(() => seeding.delete(environmentId));
    }
  }, [configs, hydrated, owners, saved, seed]);
  return null;
}
