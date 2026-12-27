import type {
  OrchestrationV2AutomaticProviderRetry,
  OrchestrationV2ProviderFailure,
} from "@t3tools/contracts";
import type { ServerSettingsService } from "../serverSettings.ts";
import { InternetReach, ProviderReach } from "../provider/internetReach.ts";
import {
  isProviderAnswerCutOff,
  isProviderBusyMessage,
  makeProviderFailure,
  isProviderConnectionFailure,
} from "@t3tools/provider-core/server/failure";
import { automaticProviderRetryLimit } from "@t3tools/shared/orchestrationV2ThreadError";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

/** Save the preference with the failure. The scheduler still checks the current choice. */
export const rememberLimitPreference = (
  failure: OrchestrationV2ProviderFailure,
  settings: ServerSettingsService["Service"]["getSettings"],
) =>
  failure.class === "usage_limit" && failure.resetAt
    ? settings.pipe(
        Effect.map(({ autoResumeLimitedThreads }) =>
          autoResumeLimitedThreads ? { autoResumeAtLimit: true as const } : {},
        ),
        Effect.orElseSucceed(() => ({})),
      )
    : Effect.succeed({});

export const NETWORK_RETRY_WINDOW = { hours: 2 } as const;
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
      previous?.networkDeadline ?? DateTime.formatIso(DateTime.add(now, NETWORK_RETRY_WINDOW));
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

// Instance ids carry an account suffix (claudeAgent_work, codex_work, antigravity_pro).
export function providerHost(instanceId: string) {
  if (instanceId.startsWith("claude")) return "api.anthropic.com";
  if (instanceId.startsWith("codex")) return "chatgpt.com";
  if (instanceId.startsWith("antigravity")) return "cloudcode-pa.googleapis.com";
  if (instanceId.startsWith("grok")) return "cli-chat-proxy.grok.com";
  if (instanceId.includes("mistral")) return "api.mistral.ai";
  return "one.one.one.one";
}

/**
 * Whether a run's provider can be reached, as far as this computer can tell. A network can block
 * the hosts the general check asks and still let this one through. Undefined when nothing here can tell.
 */
export const makeReachesProvider = Effect.gen(function* () {
  const internet = Option.getOrUndefined(yield* Effect.serviceOption(InternetReach));
  const provider = Option.getOrUndefined(yield* Effect.serviceOption(ProviderReach));
  return (instanceId: string): Effect.Effect<boolean> | undefined =>
    internet === undefined
      ? undefined
      : provider === undefined
        ? internet
        : internet.pipe(
            Effect.flatMap((up) =>
              up ? Effect.succeed(true) : provider(providerHost(instanceId)),
            ),
          );
});

/**
 * The harness can give up (including setting retryable=false) on the very stream an
 * outage cut. Only override its timeout for a connection problem, never a rejection.
 * A confirmed outage starts a fresh wait, even after five ordinary provider retries.
 */
export const retryAfterProviderFailure = Effect.fnUntraced(function* (
  failure: OrchestrationV2ProviderFailure,
  previous: OrchestrationV2AutomaticProviderRetry | undefined,
  now: DateTime.Utc,
  internetReachable: Effect.Effect<boolean> | undefined,
  harnessTimedOut: boolean,
) {
  const normal = nextAutomaticProviderRetry(failure, previous, now);
  if (
    internetReachable === undefined ||
    (failure.class !== "transport_error" && failure.class !== "provider_error") ||
    (!isProviderConnectionFailure(failure.message, failure.code) &&
      !isProviderAnswerCutOff(failure.message, failure.code))
  )
    return normal;

  // Re-apply the account, model, request and HTTP checks without the harness's timeout flag.
  if (failure.retryable === false && !harnessTimedOut) return normal;
  const checked = makeProviderFailure({
    class: failure.class,
    message: failure.message,
    code: failure.code,
    retryable: true,
  });
  if (nextAutomaticProviderRetry(checked, undefined, now) === undefined) return normal;
  if (yield* internetReachable) {
    // A short outage may be over by the time the harness gives up. Keep
    // the usual retry limits for streams that still end with internet access.
    return normal ?? nextAutomaticProviderRetry(checked, previous, now);
  }
  return {
    attempt: 1,
    status: "scheduled" as const,
    scheduledAt: DateTime.formatIso(DateTime.add(now, { milliseconds: RETRY_DELAYS_MS[0] })),
    networkDeadline: DateTime.formatIso(DateTime.add(now, NETWORK_RETRY_WINDOW)),
  };
});

/** Keep the original backoff, but don't charge the time a due retry waited for connectivity. */
export function startedProviderRetry(
  retry: OrchestrationV2AutomaticProviderRetry,
  now: DateTime.Utc,
) {
  const late =
    retry.scheduledAt === null ? 0 : DateTime.toEpochMillis(now) - Date.parse(retry.scheduledAt);
  return {
    ...retry,
    ...(retry.networkDeadline !== undefined && late > 0
      ? {
          networkDeadline: DateTime.formatIso(
            DateTime.makeUnsafe(Date.parse(retry.networkDeadline) + late),
          ),
        }
      : {}),
    status: "started" as const,
    scheduledAt: null,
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
