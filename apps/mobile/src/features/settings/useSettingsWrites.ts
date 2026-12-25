import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type ProjectScopedServerSettingKey,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { useRef, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  planMobileScopedSettingsClear,
  planMobileScopedSettingsPatch,
  previewMobileScopedSettingsWrites,
  type ScopedMobileSettingsTarget,
} from "./settings-scoped-server";
import { alertSettingsNotSaved } from "./settingsNotSavedAlert";

/** Saves settings on every target. The choice shows at once, until the last computer answers. */
export function useSettingsWrites(
  targets: readonly ScopedMobileSettingsTarget[],
  projectSelected: boolean,
) {
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "environment settings update",
  });
  const inFlight = useRef(false);
  const [preview, setPreview] = useState<readonly ScopedMobileSettingsTarget[] | null>(null);

  const save = async (
    writes: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly patch: ServerSettingsPatch;
    }>,
  ) => {
    if (
      inFlight.current ||
      writes.length === 0 ||
      !targets.every((target) =>
        readEnvironmentScope(target.environment.environmentId, AuthSettingsWriteScope),
      )
    )
      return;
    inFlight.current = true;
    setPreview(previewMobileScopedSettingsWrites(targets, writes));
    try {
      const labels = new Map(
        targets.map(({ environment }) => [environment.environmentId, environment.label]),
      );
      alertSettingsNotSaved(
        await Promise.all(
          writes.map(async ({ environmentId, patch }) => ({
            label: labels.get(environmentId) ?? "This computer",
            result: await updateSettings({ environmentId, input: { patch } }),
          })),
        ),
      );
    } finally {
      inFlight.current = false;
      setPreview(null);
    }
  };

  return {
    /** The targets as they read with the choice being saved. */
    displayTargets: preview ?? targets,
    saving: preview !== null,
    write: (patch: ServerSettingsPatch) =>
      void save(planMobileScopedSettingsPatch(targets, projectSelected, patch)),
    clearProjectOverrides: (keys: readonly ProjectScopedServerSettingKey[]) =>
      void save(planMobileScopedSettingsClear(targets, keys)),
  };
}
