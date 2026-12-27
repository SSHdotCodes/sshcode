import { privateNameNow } from "../../hooks/usePrivacyMode";
import { AuthSettingsWriteScope } from "@t3tools/contracts";
import { useEnvironmentsWithScope } from "../../state/session";
import {
  requiredScopesForServerSettingsPatch,
  EnvironmentAuthorizationError,
} from "@t3tools/contracts";
import { readEnvironmentScope } from "../../state/session";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import {
  DEFAULT_SERVER_SETTINGS,
  type ProjectScopedServerSettingKey,
  type ServerSettings,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { useCallback, useMemo } from "react";

import { useSaveServerSettings } from "../../hooks/usePendingSettings";
import {
  mergeEnvironmentSettings,
  persistClientSettingsPatch,
  useClientSettings,
  useMigrateModelPreferences,
} from "../../hooks/useSettings";
import { toastManager } from "../ui/toast";
import { useOptionalSettingsScope, useSettingsScope } from "./SettingsScopeContext";
import {
  persistScopedSettingsPatch,
  planProjectOverridesClear,
  planScopedSettingsClear,
  planScopedSettingsPatch,
  scopedSettingsAreMixed,
  type ProjectOverrideEntry,
  type ScopedSettingsUpdate,
} from "./scopedSettings";

/**
 * Effective settings for the representative target: project overrides applied on top of its
 * environment. Without a connection, the ones it had last.
 */
export function useScopedSettings<T = UnifiedSettings>(
  selector?: (settings: UnifiedSettings) => T,
): T {
  const { target, lastKnownSettings } = useSettingsScope();
  const clientSettings = useClientSettings();
  const serverSettings = target?.settings ?? lastKnownSettings ?? DEFAULT_SERVER_SETTINGS;
  useMigrateModelPreferences(target?.environmentId ?? null, target?.settings ?? null);
  const settings = useMemo(
    () => mergeEnvironmentSettings(serverSettings, clientSettings),
    [clientSettings, serverSettings],
  );
  return useMemo(() => (selector ? selector(settings) : (settings as T)), [selector, settings]);
}

/**
 * The settings of every computer that "Restore device defaults" resets. A project keeps its own
 * and the computer's settings, so there only this device's settings count.
 */
export function useRestorableSettings(): readonly UnifiedSettings[] {
  const { scope, targets } = useSettingsScope();
  const clientSettings = useClientSettings();
  return useMemo(() => {
    const isProjectScope = scope.kind === "project" || scope.kind === "checkout";
    return isProjectScope || targets.length === 0
      ? [mergeEnvironmentSettings(DEFAULT_SERVER_SETTINGS, clientSettings)]
      : targets.map((target) => mergeEnvironmentSettings(target.settings, clientSettings));
  }, [clientSettings, scope.kind, targets]);
}

export function useScopedSettingsMixed(keys: readonly (keyof ServerSettings)[]): boolean {
  const { targets } = useSettingsScope();
  return scopedSettingsAreMixed(targets, keys);
}

function useRunScopedPlan() {
  const persistServer = useSaveServerSettings();
  return useCallback(
    (plan: ReturnType<typeof planScopedSettingsPatch>) => {
      if (plan.unavailableReason) {
        toastManager.add({
          type: "warning",
          title: "Setting not saved",
          description: plan.unavailableReason,
        });
        return;
      }
      void persistScopedSettingsPatch(
        plan,
        async (request) => {
          const missing = requiredScopesForServerSettingsPatch(request.input.patch).find(
            (scope) => !readEnvironmentScope(request.environmentId, scope),
          );
          if (missing)
            return AsyncResult.failure(
              Cause.fail(
                new EnvironmentAuthorizationError({
                  requiredScope: missing,
                  message: "This connection lacks permission to change these settings.",
                }),
              ),
            );
          return persistServer(request);
        },
        persistClientSettingsPatch,
      ).then(({ failedEnvironments, savedEnvironments, savedEnvironmentCount }) => {
        if (failedEnvironments.length === 0) return;
        const shown = (computer: { readonly environmentId: string; readonly label: string }) =>
          privateNameNow("Computer", computer.environmentId, computer.label);
        toastManager.add({
          type: "error",
          title:
            savedEnvironmentCount > 0 ? "Setting saved on some computers" : "Setting not saved",
          description: [
            ...failedEnvironments.map(
              (computer) => `Could not save on ${shown(computer)}: ${computer.message}`,
            ),
            ...(savedEnvironmentCount > 0
              ? [`Saved on ${savedEnvironments.map(shown).join(", ")}.`]
              : []),
          ].join("\n"),
        });
      });
    },
    [persistServer],
  );
}

export function useUpdateScopedSettings() {
  const { scope, environments } = useSettingsScope();
  const run = useRunScopedPlan();
  return useCallback(
    (update: ScopedSettingsUpdate) => {
      // The label only names the computer in the reason why nothing can be saved.
      const named =
        scope.kind === "environment"
          ? { ...scope, label: privateNameNow("Computer", scope.environmentId, scope.label) }
          : scope;
      run(planScopedSettingsPatch(named, environments, update));
    },
    [environments, run, scope],
  );
}

/**
 * Drop the project overrides for `keys` so the selected checkouts inherit
 * again. Rows also render outside the settings layout (provider cards,
 * dialogs), where there is no scope and nothing to clear.
 */
export function useClearScopedSettings() {
  const context = useOptionalSettingsScope();
  const run = useRunScopedPlan();
  return useCallback(
    (keys: readonly ProjectScopedServerSettingKey[]) => {
      if (context === null) return;
      run(planScopedSettingsClear(context.scope, context.environments, keys));
    },
    [context, run],
  );
}

/** Clear `keys` on specific project entries, from an environment scope's chain popover. */
export function useClearProjectOverrides() {
  const context = useOptionalSettingsScope();
  const run = useRunScopedPlan();
  return useCallback(
    (entries: readonly ProjectOverrideEntry[], keys: readonly ProjectScopedServerSettingKey[]) => {
      if (context === null) return;
      run(planProjectOverridesClear(context.environments, entries, keys));
    },
    [context, run],
  );
}

export function useScopedSettingsWriteAllowed() {
  const { connectedEnvironments } = useSettingsScope();
  const writable = useEnvironmentsWithScope(connectedEnvironments, AuthSettingsWriteScope);
  return (
    connectedEnvironments.length > 0 &&
    connectedEnvironments.every((target) => writable.has(target.environmentId))
  );
}
