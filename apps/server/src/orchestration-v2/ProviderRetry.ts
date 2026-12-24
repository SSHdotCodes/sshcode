import type {
  OrchestrationV2AutomaticProviderRetry,
  OrchestrationV2ProviderFailure,
} from "@t3tools/contracts";
import {
  isProviderBusyMessage,
  isProviderConnectionFailure,
} from "@t3tools/provider-core/server/failure";
import { automaticProviderRetryLimit } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";

const RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 120_000] as const;
const LONGEST_RETRY_DELAY_MS = 600_000;
const ACCOUNT_CODE =
  /auth|unauthoriz|forbidden|quota|credit|usage.?limit|billing|payment|api_error_(?:401|402|403)/iu;
const RATE_LIMIT_CODE = /rate.?limit|api_error_429|^429$/iu;
// A 429 is the provider's limit whatever its words ("Resource exhausted. Please try again
// later."). The harness has retried it already, so another turn only meets it again:
// on 2026-11-16 five retries of Vertex's 429 held a subagent for 15 minutes.
const LIMIT_MESSAGE =
  /\bHTTP 429\b|"code":\s*429\b|\bRESOURCE_EXHAUSTED\b|resource (?:has been )?exhausted/iu;

/** Only terminal provider failures opt in; tool failures never reach this policy. */
export function nextAutomaticProviderRetry(
  failure: OrchestrationV2ProviderFailure,
  previous: OrchestrationV2AutomaticProviderRetry | undefined,
  now: DateTime.Utc,
): OrchestrationV2AutomaticProviderRetry | undefined {
  const code = failure.code ?? "";
  const limited = RATE_LIMIT_CODE.test(code) || LIMIT_MESSAGE.test(failure.message);
  // An overloaded or briefly unavailable model passes in moments, and most harnesses
  // leave the retry flag unset for it. It is retried unless the provider ruled that out.
  const busy = failure.class === "provider_error" && isProviderBusyMessage(failure.message);
  const network =
    failure.class === "transport_error" &&
    isProviderConnectionFailure(failure.message, failure.code);
  if (
    (failure.class !== "provider_error" && failure.class !== "transport_error") ||
    // A provider's retry flag must never override an explicit account failure or a limit.
    (ACCOUNT_CODE.test(code) && !(network && /^auth[_-]refresh/iu.test(code))) ||
    /^api_error_(?:404|501)$/u.test(code) ||
    limited ||
    (busy ? failure.retryable === false : failure.retryable !== true)
  )
    return undefined;
  const completedRetries = previous?.attempt ?? 0;
  if (network) {
    const networkDeadline =
      previous?.networkDeadline ?? DateTime.formatIso(DateTime.add(now, { hours: 2 }));
    const deadline = Date.parse(networkDeadline);
    const delay =
      RETRY_DELAYS_MS[completedRetries] ??
      Math.min(LONGEST_RETRY_DELAY_MS, 240_000 * 2 ** (completedRetries - RETRY_DELAYS_MS.length));
    if (DateTime.toEpochMillis(now) >= deadline)
      return { attempt: completedRetries, status: "exhausted", scheduledAt: null, networkDeadline };
    return {
      attempt: completedRetries + 1,
      status: "scheduled",
      scheduledAt: DateTime.formatIso(
        DateTime.makeUnsafe(Math.min(deadline, DateTime.toEpochMillis(now) + delay)),
      ),
      networkDeadline,
    };
  }
  const limit = automaticProviderRetryLimit(code);
  if (completedRetries >= limit) {
    return { attempt: limit, status: "exhausted", scheduledAt: null };
  }
  return {
    attempt: completedRetries + 1,
    status: "scheduled",
    scheduledAt: DateTime.formatIso(
      DateTime.makeUnsafe(DateTime.toEpochMillis(now) + RETRY_DELAYS_MS[completedRetries]!),
    ),
  };
}

/** A retry scheduled for later than this was scheduled before the computer's clock went back. */
export const latestProviderRetryAt = (now: DateTime.Utc) =>
  DateTime.add(now, { milliseconds: LONGEST_RETRY_DELAY_MS });

export function isProviderRetryDue(scheduledAt: string, now: DateTime.Utc) {
  const at = Date.parse(scheduledAt);
  return (
    at <= DateTime.toEpochMillis(now) || at > DateTime.toEpochMillis(latestProviderRetryAt(now))
  );
}
