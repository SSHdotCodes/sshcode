import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import type { ServerProviderResetCredits, ServerProviderUsageWindow } from "@t3tools/contracts";
import {
  bankedResetMomentText,
  bankedResetTip,
  LIMIT_WARNING_MIN_USED_PERCENT,
  limitPaceWarning,
  limitPeriodKey,
  recentUsageRunOut,
} from "@t3tools/shared/usageLimitForecast";
import { isUsageWindowLimited, usedPercentLabel } from "@t3tools/shared/usageLimits";
import { useEffect } from "react";

import { usePrimarySettings } from "../hooks/useSettings";
import { primaryServerProvidersAtom } from "../state/server";
import { formatClockTime } from "../timestampFormat";
import { toastManager } from "./ui/toast";
import { readUsagePagePreferences, saveUsagePagePreferences } from "./usage/usagePagePreferences";

/** One warning per limit period, for as long as this window stays open. */
const warned = new Set<string>();
/** The toast showing each window's warning, so later readings can update or close it. */
const shown = new Map<string, { readonly toastId: string; readonly resetKey: string }>();

function warningText(
  name: string,
  window: ServerProviderUsageWindow,
  resetCredits: ServerProviderResetCredits | undefined,
  now: number,
  timestampFormat: Parameters<typeof formatClockTime>[1],
  openLimits: () => void,
) {
  const runsOutAt = recentUsageRunOut(window, now);
  const pace = isUsageWindowLimited(window)
    ? "It is used up until it resets."
    : runsOutAt === null
      ? "At the last hour's pace it lasts until the reset."
      : `At the last hour's pace it runs out around ${formatClockTime(runsOutAt, timestampFormat)}.`;
  // The moment a banked reset pays off: this limit runs dry long before its own reset.
  const banked = bankedResetMomentText(bankedResetTip({ windows: [window], resetCredits }, now));
  return {
    title: `${name} \u00b7 ${window.label}: ${usedPercentLabel(window)}`,
    description: banked ? `${pace} ${banked}` : pace,
    actionProps: banked ? { children: "Open Limits", onClick: openLimits } : undefined,
  };
}

/** A limit just spent with a banked reset worth using: said once per period, like a pace warning. */
function bankedResetOutKey(
  window: ServerProviderUsageWindow,
  resetCredits: ServerProviderResetCredits | undefined,
  now: number,
): string | null {
  const tip = bankedResetTip({ windows: [window], resetCredits }, now);
  const resetKey = limitPeriodKey(window);
  return tip?.kind === "now" && tip.out && resetKey !== null ? `${resetKey}:banked` : null;
}

/**
 * Says so once when a limit is about to run out at the last hour's pace. The
 * average pace since a week opened hides a busy evening: 87% used with ten
 * hours to the reset read as fine an hour before the limit hit.
 *
 * The warning then stays until it is dismissed or stops being true: its numbers follow each new
 * reading, and it closes when the window resets, drops back below the warning level, or is no
 * longer reported. A pace that eases for a while does not close it.
 *
 * With a banked reset worth spending (the limit runs dry long before its own reset) the warning
 * says to use it, and a limit spent with days to go speaks once even without a pace warning.
 */
export function LimitPaceWarning() {
  const providers = useAtomValue(primaryServerProvidersAtom);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const navigate = useNavigate();
  useEffect(() => {
    const openLimits = () => {
      saveUsagePagePreferences({ ...readUsagePagePreferences(), metric: "limits" });
      void navigate({ to: "/usage" });
    };
    // Nothing loaded yet (first paint, reconnecting): leave open warnings alone.
    if (providers.length === 0) return;
    const now = Date.now();
    const kept = new Set<string>();
    for (const provider of providers) {
      if (!provider.enabled) continue;
      const prefix = `${provider.instanceId}:`;
      // A failed probe's older reading says nothing about the pace now.
      const windows = provider.usageLimits?.unavailable
        ? []
        : (provider.usageLimits?.windows ?? []);
      if (windows.length === 0) {
        // No reading for this provider right now says nothing about its warnings.
        for (const windowKey of shown.keys()) {
          if (windowKey.startsWith(prefix)) kept.add(windowKey);
        }
        continue;
      }
      const name = provider.displayName?.trim() || String(provider.driver);
      const resetCredits = provider.usageLimits?.resetCredits;
      const text = (window: ServerProviderUsageWindow) =>
        warningText(name, window, resetCredits, now, timestampFormat, openLimits);
      for (const window of windows) {
        const resetsAt = window.resetsAt === undefined ? Number.NaN : Date.parse(window.resetsAt);
        if (Number.isFinite(resetsAt) && resetsAt <= now) continue;
        const windowKey = `${prefix}${window.id}`;
        const open = shown.get(windowKey);
        if (
          open &&
          open.resetKey === limitPeriodKey(window) &&
          (isUsageWindowLimited(window) || window.usedPercent >= LIMIT_WARNING_MIN_USED_PERCENT)
        ) {
          kept.add(windowKey);
          toastManager.update(open.toastId, text(window));
          continue;
        }
        const resetKey =
          limitPaceWarning(window, now)?.resetKey ??
          bankedResetOutKey(window, resetCredits, now) ??
          null;
        if (resetKey === null) continue;
        const key = `${prefix}${resetKey}`;
        if (warned.has(key)) continue;
        warned.add(key);
        if (open) toastManager.close(open.toastId);
        kept.add(windowKey);
        const toastId = toastManager.add({
          type: "warning",
          ...text(window),
          timeout: 0,
          // Dismissed, it no longer stands for this window: a later run-out may speak again.
          data: {
            onClose: () => {
              if (shown.get(windowKey)?.toastId === toastId) shown.delete(windowKey);
            },
          },
        });
        shown.set(windowKey, { toastId, resetKey: limitPeriodKey(window) ?? resetKey });
      }
    }
    // A warning the newest reading no longer backs must not stay up.
    for (const [windowKey, open] of shown) {
      if (kept.has(windowKey)) continue;
      toastManager.close(open.toastId);
      shown.delete(windowKey);
    }
  }, [navigate, providers, timestampFormat]);
  return null;
}
