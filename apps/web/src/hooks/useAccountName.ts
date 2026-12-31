import type { ProviderDriverKind } from "@t3tools/contracts";
import { privateAccountLabel } from "@t3tools/client-runtime/account-privacy";
import { useCallback } from "react";
import { usePrivacyMode } from "./usePrivacyMode";

/** An account's or route's name, with what a person called it replaced while names are hidden. */
export function useAccountName() {
  const hidden = usePrivacyMode();
  return useCallback(
    (instanceId: string, label: string, driver?: ProviderDriverKind) =>
      privateAccountLabel(hidden, instanceId, label, driver),
    [hidden],
  );
}
