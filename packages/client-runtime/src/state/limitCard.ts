import {
  cursorUsageWindowDetails,
  displayLimitWindows,
  isUsageWindowAlmostOut,
  isUsageWindowLimited,
  type LimitAccount,
  type LimitPool,
  type LimitPoolWindow,
  mistralPayAsYouGoNotices,
  monthlyBudgetDetail,
  usedPercentLabel,
} from "@t3tools/shared/usageLimits";
import {
  bankedResetTip,
  borrowedPoolForecast,
  describeBankedResetTip,
  describeLimitForecast,
} from "@t3tools/shared/usageLimitForecast";

import { resetsInLabel } from "../limitsGlance.ts";
import { planVerdict } from "./usageContributors.ts";

/** An account's own name on its plan's card, or its place there: `Account 2`. */
export function limitAccountName(
  pool: Pick<LimitPool, "accounts" | "unread">,
  account: Pick<LimitAccount, "key" | "displayName">,
): string {
  const place = [...pool.accounts, ...pool.unread].findIndex(({ key }) => key === account.key);
  return account.displayName ?? `Account ${place + 1}`;
}

/** What a plan that read no numbers says in place of its bars. */
export function limitUnreadNotice(account: Pick<LimitAccount, "notice" | "limits">): string {
  const key = account.limits.requiredApiKey;
  return [
    account.notice,
    key
      ? `Add ${key} to this provider’s environment variables in web or desktop Settings.`
      : undefined,
  ]
    .filter(Boolean)
    .join(" ");
}

/** How far a bar is filled, 0..100: any use shows, and almost out is never drawn as out. */
export function limitBarFill(window: {
  readonly usedPercent: number;
  readonly limited?: boolean | undefined;
}): number {
  if (isUsageWindowLimited(window)) return 100;
  if (window.usedPercent <= 0) return 0;
  return Math.min(isUsageWindowAlmostOut(window) ? 99 : 100, Math.max(2, window.usedPercent));
}

/** One limit's words. `warning` is a shared pool's own forecast, which the verdict leaves out. */
function limitBar(driver: LimitPool["driver"], window: LimitPoolWindow, now: number) {
  const details = driver === "cursor" ? cursorUsageWindowDetails(window.id) : undefined;
  const shared = borrowedPoolForecast(driver, window, now);
  const meta = [resetsInLabel(window, now), details?.description ?? monthlyBudgetDetail(window)];
  return {
    key: `${window.kind}:${window.id}`,
    window,
    label: details?.label ?? window.label,
    used: usedPercentLabel(window),
    fill: limitBarFill(window),
    meta: meta.filter(Boolean).join(" · ") || null,
    warning: shared ? describeLimitForecast(shared, now) : null,
  };
}

/**
 * What a phone's card for one provider says: a sentence for each account that
 * needs action (else the most urgent account's), the banked resets worth using,
 * and each limit in the provider's own order.
 */
export function limitCard(pool: LimitPool, now: number, providerName: string) {
  const ranked = pool.accounts
    .map((account) => ({ account, verdict: planVerdict(account, now) }))
    .sort((left, right) => right.verdict.priority - left.verdict.priority);
  const flagged = ranked.filter(({ verdict }) => verdict.attention);
  const windows = displayLimitWindows(pool);
  return {
    /** Most urgent account first. */
    accounts: ranked.map(({ account }) => account),
    verdicts: (flagged.length > 0 ? flagged : ranked.slice(0, 1)).flatMap(({ account, verdict }) =>
      verdict.text
        ? [
            {
              key: account.key,
              attention: verdict.attention,
              text:
                pool.accounts.length > 1
                  ? `${limitAccountName(pool, account)}: ${verdict.text}`
                  : verdict.text,
            },
          ]
        : [],
    ),
    bankedResets: ranked.flatMap(({ account }) => {
      // An older reading stopped counting when it was read; its pace says nothing now.
      const tip = account.asOf === undefined ? bankedResetTip(account.limits, now) : null;
      // The verdict already carries the forecast, so only a reset to use now or before it expires.
      if (!tip || tip.kind === "notNeeded" || tip.kind === "atRunOut") return [];
      const name = account.displayName ?? pool.label ?? providerName;
      return [
        {
          account,
          /** Out with days to go: the line opens the account, where the reset is used. */
          spent: tip.kind === "now" && tip.out,
          text: describeBankedResetTip(tip, name, now),
        },
      ];
    }),
    billing: mistralPayAsYouGoNotices(windows),
    incidents: [
      ...new Map(
        [...pool.accounts, ...pool.unread].flatMap(({ incident }) =>
          incident === undefined ? [] : [[incident.url, incident] as const],
        ),
      ).values(),
    ],
    bars: windows.map((window) => limitBar(pool.driver, window, now)),
  };
}

/**
 * Whether a computer may still report limits: on its first connection, or
 * connected without its providers yet. A reconnect in backoff has failed
 * already and can retry forever.
 */
export function isAwaitingLimits(
  presentations: ReadonlyMap<
    string,
    { readonly serverConfig: object | null; readonly connection: { readonly phase: string } }
  >,
): boolean {
  return [...presentations.values()].some(
    ({ connection, serverConfig }) =>
      serverConfig === null &&
      (connection.phase === "connecting" || connection.phase === "connected"),
  );
}
