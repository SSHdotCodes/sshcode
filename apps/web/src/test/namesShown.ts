import type * as PrivacyMode from "~/hooks/usePrivacyMode";

/**
 * Stands in for `hooks/usePrivacyMode` in tests that are not about hidden names. The real one
 * hides every name until the saved settings are loaded, which such a test never does:
 * `vi.mock("~/hooks/usePrivacyMode", () => import("~/test/namesShown"))`.
 */
const realName: typeof PrivacyMode.privateNameNow = (_kind, _identity, label) => label;

export const usePrivacyMode: typeof PrivacyMode.usePrivacyMode = () => false;
export const usePrivacyLabel: typeof PrivacyMode.usePrivacyLabel = () => realName;
export const usePrivateComputers: typeof PrivacyMode.usePrivateComputers = (computers) => computers;
export const privateNameNow = realName;
