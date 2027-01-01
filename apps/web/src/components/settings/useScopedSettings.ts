import { AuthSettingsWriteScope } from "@t3tools/contracts";
import { useEnvironmentsWithScope } from "../../state/session";
import {
  requiredScopesForServerSettingsPatch,
  EnvironmentAuthorizationError,
} from "@t3tools/contracts";
import { readEnvironmentScope } from "../../state/session";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import {
  DEFAULT_SERVER_SETTINGS,
  type ProjectScopedServerSettingKey,
  type ServerSettings,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { settingsShowPatch } from "@t3tools/shared/serverSettings";
import { useCallback, useMemo } from "react";

import { useSaveServerSettings } from "../../hooks/usePendingSettings";
import {
  mergeEnvironmentSettings,
  persistClientSettingsPatch,
  useClientSettings,
  useMigrateModelPreferences,
} from "../../hooks/useSettings";
import { closeOnceSaved } from "../../lib/closeOnceSaved";
import { serverEnvironment } from "../../state/server";
import { settingSaveNotice } from "../../state/settingSaveNotice";
import { toastManager } from "../ui/toast";
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import { useOptionalSettingsScope, useSettingsScope } from "./SettingsScopeContext";
import {
  persistScopedSettingsPatch,
  planProjectOverridesClear,
  planScopedSettingsClear,
  planScopedSettingsPatch,
  scopedSettingsAreMixed,
  type ProjectOverrideEntry,
  type ScopedSettingsUpdate,
  type ScopedSettingsPatch,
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
    (
      plan: ReturnType<typeof planScopedSettingsPatch>,
      hiddenReason?: string | null,
      typed?: string,
    ) => {
      if (plan.unavailableReason) {
        toastManager.add({
          type: typed ? "error" : "warning",
          title: "Setting not saved",
          description: typed ? `${plan.unavailableReason}\n\n${typed}` : plan.unavailableReason,
          ...(typed ? { timeout: 0 } : {}),
          ...(hiddenReason || typed
            ? { data: { whenNamesHidden: { description: hiddenReason ?? plan.unavailableReason } } }
            : {}),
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
      ).then(({ failedEnvironments, savedEnvironments }) => {
        if (!failedEnvironments.length) return;
        const notice = settingSaveNotice(failedEnvironments, savedEnvironments);
        // Copy includes what was typed. The hidden description still shows only the outcome.
        const toastId = toastManager.add(
          typed
            ? { ...notice, description: `${notice.description}\n\n${typed}`, timeout: 0 }
            : notice,
        );
        // A refusal stays. Lost replies are settled once every such computer shows the text.
        if (!typed || failedEnvironments.some(({ message }) => message !== null)) return;
        const unconfirmed = new Set(failedEnvironments.map((computer) => computer.environmentId));
        const writes = plan.serverWrites.filter((write) => unconfirmed.has(write.environmentId));
        closeOnceSaved(
          toastId,
          Atom.make((get) =>
            writes.every(({ environmentId, patch }) => {
              const saved = get(serverEnvironment.settingsValueAtom(environmentId));
              return saved !== null && settingsShowPatch(saved, patch);
            }),
          ),
          (saved) => saved,
        );
      });
    },
    [persistServer],
  );
}

/** Opt in only for plain text that disappears when a save rolls back. */
export function useUpdateScopedSettings(
  keepText?: (patch: ScopedSettingsPatch) => string | undefined,
) {
  const { scope, environments } = useSettingsScope();
  const run = useRunScopedPlan();
  return useCallback(
    (update: ScopedSettingsUpdate) => {
      const plan = planScopedSettingsPatch(scope, environments, update);
      // The label only names the computer in the reason why nothing can be saved.
      const hiddenReason =
        plan.unavailableReason && scope.kind === "environment"
          ? planScopedSettingsPatch(
              { ...scope, label: privacyLabel(true, "Computer", scope.environmentId, scope.label) },
              environments,
              update,
            ).unavailableReason
          : null;
      run(plan, hiddenReason, typeof update === "function" ? undefined : keepText?.(update));
    },
    [environments, run, scope, keepText],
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
