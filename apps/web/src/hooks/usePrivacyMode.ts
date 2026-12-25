import { useCallback, useMemo } from "react";
import { privacyLabel } from "@t3tools/client-runtime/privacy";
import {
  clientSettingsHydrated,
  getClientSettings,
  useClientSettings,
  useClientSettingsHydrated,
} from "./useSettings";

export function usePrivacyMode() {
  const enabled = useClientSettings((settings) => settings.screenRecordingPrivacy);
  // Do not flash real names while a saved privacy preference is loading.
  return !useClientSettingsHydrated() || enabled;
}

export function usePrivacyLabel() {
  const enabled = usePrivacyMode();
  return useCallback(
    (kind: Parameters<typeof privacyLabel>[1], identity: string, label: string) =>
      privacyLabel(enabled, kind, identity, label),
    [enabled],
  );
}

/** The name this window may show right now, for a question or a message written outside a render. */
export function privateNameNow(
  kind: Parameters<typeof privacyLabel>[1],
  identity: string,
  label: string,
): string {
  const enabled = !clientSettingsHydrated() || getClientSettings().screenRecordingPrivacy;
  return privacyLabel(enabled, kind, identity, label);
}

/** The same computers under the names this window may show, for a picker or a list of them. */
export function usePrivateComputers<
  T extends { readonly environmentId: string; readonly label: string },
>(computers: ReadonlyArray<T>): ReadonlyArray<T> {
  const enabled = usePrivacyMode();
  return useMemo(
    () =>
      enabled
        ? computers.map((computer) => ({
            ...computer,
            label: privacyLabel(true, "Computer", computer.environmentId, computer.label),
          }))
        : computers,
    [computers, enabled],
  );
}
