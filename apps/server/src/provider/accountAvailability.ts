import { formatOutOfCredit } from "@t3tools/client-runtime/providerHealth";
import {
  activeProviderFailure,
  isProviderAvailable,
  rememberedAccountFailure,
  type ServerProvider,
} from "@t3tools/contracts";
import { providerAccountFailureReason } from "@t3tools/provider-core/server/failure";
import { afterReset, usageWindowsForModel } from "@t3tools/shared/accountBalance";
import { isUsageWindowLimited } from "@t3tools/shared/usageLimits";
import * as DateTime from "effect/DateTime";

/**
 * Without a model, only failures covering the whole account apply. Out of credit, or
 * signed out with a limits read that failed too (no retry time), it stands until fixed.
 */
export function accountUnavailable(provider: ServerProvider, now: number, model?: string) {
  const failure = activeProviderFailure(provider, now, model);
  if (
    !failure ||
    (failure.kind !== "usage_limit" && providerAccountFailureReason(failure.kind) === undefined)
  )
    return undefined;
  if (failure.outOfCredit) return { reason: formatOutOfCredit(failure, now) };
  if (failure.kind === "authentication_error" && failure.resetAt === undefined)
    return { reason: failure.message };
  const recheckAt =
    failure.resetAt ??
    DateTime.formatIso(
      DateTime.makeUnsafe(
        Date.parse(failure.occurredAt) + (failure.kind === "usage_limit" ? 5 : 60) * 60_000,
      ),
    );
  if (Date.parse(recheckAt) <= now) return undefined;
  return {
    reason: failure.kind === "usage_limit" ? "Usage limit reached." : failure.message,
    recheckAt,
  };
}

/** A refusal that lasts longer than this is about the week, not a five-hour window. */
const WEEKLY_REFUSAL_MS = 6 * 60 * 60_000;

/** The week's limit for this model is used up, by its reading or by a refusal newer than it. */
function weeklyUsedUp(provider: ServerProvider, now: number, model: string | undefined) {
  const windows = (
    model === undefined
      ? (provider.usageLimits?.windows ?? [])
      : usageWindowsForModel(provider, model)
  ).filter((window) => window.kind === "weekly" && !window.informational);
  if (windows.some((window) => isUsageWindowLimited(afterReset(window, now)))) return true;
  const failure = activeProviderFailure(provider, now, model);
  if (failure?.kind !== "usage_limit" || failure.resetAt === undefined) return false;
  const refusedAt = Date.parse(failure.occurredAt);
  const readAt = Date.parse(provider.usageLimits?.checkedAt ?? "");
  return (
    Date.parse(failure.resetAt) - refusedAt > WEEKLY_REFUSAL_MS &&
    !(windows.length > 0 && readAt > refusedAt)
  );
}

/**
 * Why a backup account (`backupFor`) is held back from subagents now, or undefined once the
 * account it backs up is really out: used up for the week, out of credit, signed out, switched
 * off, not installed or without this model. A check that is running or failed once, or a
 * five-hour limit, holds it: those pass, and the backup's own week is short.
 */
export function heldAsBackup(
  provider: ServerProvider,
  providers: ReadonlyArray<ServerProvider>,
  now: number,
  model?: string,
): string | undefined {
  if (provider.backupFor === undefined) return undefined;
  const primary = providers.find((p) => p.instanceId === provider.backupFor);
  if (
    primary === undefined ||
    !primary.enabled ||
    !isProviderAvailable(primary) ||
    primary.status === "disabled" ||
    primary.auth.status === "unauthenticated" ||
    (!primary.installed && primary.status !== "warning" && !primary.refreshing) ||
    (model !== undefined &&
      primary.status === "ready" &&
      !primary.refreshing &&
      !primary.modelsIncomplete &&
      primary.models.length > 0 &&
      !primary.models.some((m) => m.slug === model)) ||
    rememberedAccountFailure(primary) !== null ||
    activeProviderFailure(primary, now, model)?.kind === "subscription_error" ||
    weeklyUsedUp(primary, now, model)
  )
    return undefined;
  const name = primary.displayName ?? primary.instanceId;
  return `Backup for ${name}: subagents use ${provider.displayName ?? provider.instanceId} only after ${name}'s weekly limit runs out. Use ${primary.instanceId}.`;
}
