import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import type { ServerProvider } from "@t3tools/contracts";
import {
  describeExpiringAllowances,
  type ExpiringAllowance,
  expiringAllowances,
} from "@t3tools/shared/usageLimitForecast";
import * as Schema from "effect/Schema";
import { useEffect } from "react";

import { getLocalStorageItem, setLocalStorageItem } from "../hooks/useLocalStorage";
import { useNowMinuteValue } from "../hooks/useNowMinute";
import { usePrimarySettings } from "../hooks/useSettings";
import { primaryServerProvidersAtom } from "../state/server";
import { formatClockTime } from "../timestampFormat";
import { stackedThreadToast, toastManager } from "./ui/toast";
import { readUsagePagePreferences, saveUsagePagePreferences } from "./usage/usagePagePreferences";
import { isUsageProgramHidden } from "./usage/usageProviders";

const SEEN_KEY = "t3code:expiring-allowances-seen:v1";
const USAGE_PREFERENCES_KEY = "t3code:usage-page-preferences:v1";
/** When each noticed allowance is gone, by account and period. */
const Seen = Schema.Record(Schema.String, Schema.Number);
const CHECK_EVERY_MS = 10 * 60_000;

type Expiring = { readonly account: string; readonly allowance: ExpiringAllowance };

function findExpiring(
  providers: ReadonlyArray<ServerProvider>,
  now: number,
): ReadonlyMap<string, Expiring> {
  const hiddenProviders = new Set(readUsagePagePreferences().hiddenProviders);
  const enabledIds = new Set(
    providers.filter((provider) => provider.enabled).map((provider) => provider.instanceId),
  );
  const found = new Map<string, Expiring>();
  for (const provider of providers) {
    const limits = provider.usageLimits;
    if (!provider.enabled || provider.auth.status === "unauthenticated") continue;
    if (provider.hideLimitRing === true) continue;
    if (provider.backupFor !== undefined && enabledIds.has(provider.backupFor)) continue;
    if (isUsageProgramHidden(hiddenProviders, provider.driver)) continue;
    if (!limits || limits.unavailable) continue;
    const account = provider.displayName?.trim() || String(provider.driver);
    for (const allowance of expiringAllowances(provider.driver, limits, now))
      found.set(`${provider.instanceId}:${allowance.key}`, { account, allowance });
  }
  return found;
}

/**
 * The open notice: one for all accounts, so a night with several resets is one line each. With it
 * when each allowance in it is gone, by account and period.
 */
let shown: {
  readonly toastId: string;
  readonly text: string;
  readonly goneAt: ReadonlyMap<string, number>;
} | null = null;

/** Dismissed in this window, for when the storage takes nothing. */
const dismissed = new Map<string, number>();

function readSeen(now: number): Record<string, number> {
  let saved: Readonly<Record<string, number>> | null = null;
  try {
    saved = getLocalStorageItem(SEEN_KEY, Seen);
  } catch {
    // Unreadable: a notice too many is better than none again.
  }
  return Object.fromEntries(
    [...Object.entries(saved ?? {}), ...dismissed].filter(([, goneAt]) => goneAt > now),
  );
}

function markSeen(): void {
  if (shown === null) return;
  for (const [key, goneAt] of shown.goneAt) dismissed.set(key, goneAt);
  shown = null;
  try {
    setLocalStorageItem(SEEN_KEY, readSeen(Date.now()), Seen);
  } catch {
    // Storage is full or off: it comes back once after a restart.
  }
}

/**
 * Says once per period when paid allowance is about to go unused: much of a weekly or monthly
 * limit left hours before it resets, or a banked reset that expires. It stays until dismissed and
 * goes by itself once there is nothing left to lose.
 */
export function ExpiringAllowanceNotice() {
  const providers = useAtomValue(primaryServerProvidersAtom);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const navigate = useNavigate();
  const checkAt = useNowMinuteValue((now) => Math.floor(now / CHECK_EVERY_MS) * CHECK_EVERY_MS);
  useEffect(
    () => () => {
      if (shown) {
        toastManager.close(shown.toastId);
        shown = null;
      }
    },
    [],
  );
  useEffect(() => {
    const sync = () => {
      // Nothing loaded yet (first paint, reconnecting): leave an open notice alone.
      if (providers.length === 0) return;
      const now = Math.max(checkAt, Date.now());
      const seen = readSeen(now);
      const expiring = [...findExpiring(providers, now)].filter(([key]) => seen[key] === undefined);
      const words = describeExpiringAllowances(
        expiring.map(([, entry]) => entry),
        now,
        (ms) => formatClockTime(ms, timestampFormat),
      );
      if (words === null) {
        if (shown) toastManager.close(shown.toastId);
        shown = null;
        return;
      }
      const goneAt = new Map(expiring.map(([key, { allowance }]) => [key, allowance.at]));
      const text = `${words.title}\n${words.description}`;
      if (shown?.text === text) {
        shown = { ...shown, goneAt };
        return;
      }
      const toast = stackedThreadToast({
        type: "info",
        ...words,
        timeout: 0,
        actionProps: {
          children: "Open Limits",
          onClick: () => {
            if (shown) toastManager.close(shown.toastId);
            markSeen();
            saveUsagePagePreferences({ ...readUsagePagePreferences(), metric: "limits" });
            void navigate({ to: "/usage" });
          },
        },
        data: { onClose: markSeen },
      });
      if (shown) toastManager.update(shown.toastId, toast);
      shown = { toastId: shown?.toastId ?? toastManager.add(toast), text, goneAt };
    };
    sync();
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === SEEN_KEY || event.key === USAGE_PREFERENCES_KEY)
        sync();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [checkAt, navigate, providers, timestampFormat]);
  return null;
}
