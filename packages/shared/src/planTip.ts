import type { ServerProvider } from "@t3tools/contracts";

import {
  type AccountSelection,
  accountPool,
  afterReset,
  pickAccountForNewSession,
  usageWindowsForModel,
} from "./accountBalance.ts";
import { isUsageWindowLimited, remainingPercent } from "./usageLimits.ts";

export interface PlanTip {
  readonly fromInstanceId: string;
  readonly toInstanceId: string;
  readonly reason: "limit-reached" | "more-room";
  readonly windowLabel: string;
  readonly fromRemainingPercent: number;
  readonly toRemainingPercent: number;
}

/** How much of an account's tightest limit is left for a model; null when it reports none. */
export function planHeadroom(provider: ServerProvider, model: string, now?: number) {
  // A tip to switch plans waits for a current reading.
  if (provider.usageLimits?.unavailable) return null;
  let tightest: { remaining: number; label: string } | null = null;
  for (const raw of usageWindowsForModel(provider, model)) {
    const window = now === undefined ? raw : afterReset(raw, now);
    const remaining = isUsageWindowLimited(window) ? 0 : remainingPercent(window);
    if (tightest === null || remaining < tightest.remaining) {
      tightest = { remaining, label: window.label };
    }
  }
  return tightest;
}

/**
 * Suggest a roomier account that can continue this chat; never change its route.
 *
 * With `newSession` (default when `options` is passed, for a chat not sent yet) the tip has
 * to agree with where new sessions start: none while that is the chat's own account, and
 * otherwise that account. An account with little left can still be the right start when its
 * unused share expires within hours, and a tip to leave it would contradict the app's own choice.
 */
export function betterPlanTip(
  providers: ReadonlyArray<ServerProvider>,
  selection: AccountSelection,
  options?: { readonly now?: number | undefined; readonly newSession?: boolean | undefined },
): PlanTip | null {
  const checkNewSession = options?.now !== undefined && options.newSession !== false;
  const requireContinuation = !checkNewSession;
  const [from, ...others] = accountPool(providers, selection, undefined, { requireContinuation });
  if (from?.instanceId !== selection.instanceId) return null;
  const now = options?.now;
  const pick =
    checkNewSession && now !== undefined
      ? pickAccountForNewSession(providers, selection, { now })
      : undefined;
  if (pick && pick.instanceId === selection.instanceId) return null;
  const siblings = pick
    ? others.filter((provider) => provider.instanceId === pick.instanceId)
    : others;
  const current = planHeadroom(from, selection.model, now);
  if (current === null || current.remaining > 20) return null;

  let best: { provider: ServerProvider; remaining: number } | null = null;
  for (const provider of siblings) {
    const candidate = planHeadroom(provider, selection.model, now);
    if (candidate !== null && (best === null || candidate.remaining > best.remaining)) {
      best = { provider, remaining: candidate.remaining };
    }
  }
  if (best === null) return null;
  const reason =
    current.remaining === 0 && best.remaining > 0
      ? "limit-reached"
      : best.remaining >= current.remaining + 30
        ? "more-room"
        : null;
  return reason === null
    ? null
    : {
        fromInstanceId: from.instanceId,
        toInstanceId: best.provider.instanceId,
        reason,
        windowLabel: current.label,
        fromRemainingPercent: current.remaining,
        toRemainingPercent: best.remaining,
      };
}
