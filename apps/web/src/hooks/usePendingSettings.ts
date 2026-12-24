import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ServerSettings, ServerSettingsPatch } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { use, useCallback, useMemo } from "react";

import {
  pendingSettingsAtom,
  saveShowingPending,
  withPendingSettings,
} from "~/state/pendingSettings";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";

/** Saves server settings and shows the edit until the server confirms or refuses it. */
export function useSaveServerSettings() {
  const registry = use(RegistryContext);
  const save = useAtomCommand(serverEnvironment.updateSettings, {
    label: "server settings update",
    reportFailure: false,
  });
  return useCallback(
    (request: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly patch: ServerSettingsPatch };
    }) =>
      saveShowingPending(registry, {
        environmentId: request.environmentId,
        patch: request.input.patch,
        settingsAtom: serverEnvironment.settingsValueAtom(request.environmentId),
        save: () => save(request),
      }),
    [registry, save],
  );
}

/** The same computers, each with this window's unconfirmed edits in its settings. */
export function useWithPendingSettings<
  C extends { readonly settings: ServerSettings },
  E extends { readonly environmentId: EnvironmentId; readonly serverConfig: C | null },
>(environments: ReadonlyArray<E & { readonly serverConfig: C | null }>): ReadonlyArray<E> {
  return useAtomValue(
    useMemo(
      () =>
        Atom.make((get): ReadonlyArray<E> => {
          let edited = false;
          const next = environments.map((environment): E => {
            const pending = get(pendingSettingsAtom(environment.environmentId));
            if (pending.length === 0 || environment.serverConfig === null) return environment;
            edited = true;
            return {
              ...environment,
              serverConfig: {
                ...environment.serverConfig,
                settings: withPendingSettings(environment.serverConfig.settings, pending),
              },
            };
          });
          return edited ? next : environments;
        }),
      [environments],
    ),
  );
}
