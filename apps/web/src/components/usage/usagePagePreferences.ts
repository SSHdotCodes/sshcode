import { EnvironmentId, UsageProviderKind } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { getLocalStorageItem, setLocalStorageItem } from "../../hooks/useLocalStorage";

const STORAGE_KEY = "t3code:usage-page-preferences:v1";
const UsagePagePreferencesSchema = Schema.Struct({
  metric: Schema.Literals(["cost", "tokens", "limits"]),
  windowDays: Schema.Literals([1, 7, 30, 90]),
  /** Providers filtered out of the page. Stored as hidden so new providers show by default. */
  hiddenProviders: Schema.optional(Schema.Array(UsageProviderKind)),
  /** The chosen computers. Absent or null means all, so new ones show by default. */
  environmentIds: Schema.optional(Schema.NullOr(Schema.Array(EnvironmentId))),
  /** What the breakdown lists. Absent means models. */
  breakdown: Schema.optional(Schema.Literals(["model", "time"])),
  /** Chart series. Absent means one line per provider. */
  chartSeries: Schema.optional(Schema.Literals(["provider", "total"])),
});
export type UsagePagePreferences = typeof UsagePagePreferencesSchema.Type;

// Limits is what most people open the page for (how much subscription quota is
// left, and when it resets), so it is the first-visit default; the last picked
// tab sticks after that.
const DEFAULT_PREFERENCES: UsagePagePreferences = { metric: "limits", windowDays: 30 };

export function readUsagePagePreferences(): UsagePagePreferences {
  try {
    const saved = getLocalStorageItem(STORAGE_KEY, UsagePagePreferencesSchema);
    if (saved === null) return DEFAULT_PREFERENCES;
    // Unchecking every computer is a step towards choosing one, not a page to come back to.
    return saved.environmentIds?.length === 0 ? { ...saved, environmentIds: null } : saved;
  } catch (error) {
    console.error("Could not read Usage page preferences.", error);
    return DEFAULT_PREFERENCES;
  }
}

export function saveUsagePagePreferences(preferences: UsagePagePreferences): void {
  try {
    setLocalStorageItem(STORAGE_KEY, preferences, UsagePagePreferencesSchema);
  } catch (error) {
    console.error("Could not save Usage page preferences.", error);
  }
}
