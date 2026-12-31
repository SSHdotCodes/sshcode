import {
  PROVIDER_DISPLAY_NAMES,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { automaticProviderRetryPresentation } from "@t3tools/shared/orchestrationV2ThreadError";
import { turnWaitLabel, type TurnWait } from "@t3tools/shared/chatControls";
import { localDateTimeFormatter } from "@t3tools/shared/dayTime";

import { AGENT_TOKEN_HARNESS_LABELS } from "./agentBehavior.ts";

export type ClockTimeFormatter = (at: number) => string;

const viewerClock = localDateTimeFormatter(undefined, {
  hour: "numeric",
  minute: "2-digit",
});

/** Hours and minutes on the viewer's own clock, in the locale the device already uses. */
export function formatViewerClockTime(at: number): string {
  return viewerClock.format(at);
}

const AGENT_NAMES = new Set([
  ...Object.values(PROVIDER_DISPLAY_NAMES),
  ...Object.values(AGENT_TOKEN_HARNESS_LABELS),
  "The agent",
]);

/** How an agent's own program ended, without its exit code or signal. Null for other messages. */
export function agentExit(message: string): string | null {
  const exit =
    /^([\w -]{1,24}?)(?: process)? (?:was killed by signal \w+|exited unexpectedly(?: with code \d+)?|stopped unexpectedly \(out of memory\))\.$/u.exec(
      message,
    ) ??
    // What every agent that has no name of its own in the message says: Cursor, Grok, Antigravity.
    /^(The agent)'s program stopped unexpectedly(?: after signal \w+| with code \d+)?\. Try again to go on\.$/u.exec(
      message,
    );
  // A build or a test an agent talks about ends with these words too.
  if (!exit || !AGENT_NAMES.has(exit[1]!)) return null;
  return `${exit[1]} ${
    message.endsWith("(out of memory).") ? "ran out of memory" : "stopped unexpectedly"
  }.`;
}

/** A scheduled attempt can be waiting for connectivity after its due time. */
export function providerRetryLabel(
  at: string,
  now?: number,
  formatClockTime: ClockTimeFormatter = formatViewerClockTime,
  wait?: TurnWait | null,
) {
  if (wait?.connection) return turnWaitLabel(wait);
  const retryAt = Date.parse(at);
  return now !== undefined && retryAt > now
    ? "Trying again at " + formatClockTime(retryAt)
    : "Trying again";
}

/** What a provider error row says: its retries while they run, or what stopped the turn. */
export function providerErrorPresentation(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "error" }>,
  formatClockTime?: ClockTimeFormatter,
): { readonly label: string; readonly detail: string } {
  const automatic = automaticProviderRetryPresentation(item, formatClockTime);
  if (automatic !== null) return automatic;
  // Older Codex rows counted network-wait notifications past the retry limit.
  if (
    item.retry === undefined ||
    (item.retry.maxAttempts !== null && item.retry.attempt > item.retry.maxAttempts)
  ) {
    return {
      label:
        item.failure.class === "usage_limit"
          ? "Usage limit reached"
          : item.title?.trim() || "Provider error",
      detail: item.failure.message,
    };
  }
  const progress =
    item.retry.maxAttempts === null
      ? `${item.retry.attempt}`
      : `${item.retry.attempt}/${item.retry.maxAttempts}`;
  const label =
    item.status === "running"
      ? `Retrying provider (${progress})`
      : item.status === "completed"
        ? `Provider recovered (${progress} retries)`
        : item.status === "failed"
          ? `${item.failure.class === "usage_limit" ? "Usage limit reached" : "Provider error"} after ${progress} retries`
          : `Provider retry stopped (${progress})`;
  const retryDelay =
    item.status === "running" && item.retry.retryDelayMs !== null && item.retry.retryDelayMs > 0
      ? item.retry.retryDelayMs < 1_000
        ? ` Waiting ${item.retry.retryDelayMs}ms before retry.`
        : ` Waiting ${(item.retry.retryDelayMs / 1_000).toFixed(1).replace(/\.0$/u, "")}s before retry.`
      : "";
  return {
    label,
    detail: `${item.failure.message}${retryDelay}`,
  };
}

/** The heading of a failed turn's row. A usage limit says what ran out and when to try again. */
export function providerFailureLabel(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "error" }>,
  resetTime: string | null,
): string {
  if (item.failure.class !== "usage_limit") return providerErrorPresentation(item).label;
  const limit = item.failure.summary ?? item.failure.message;
  if (
    item.failure.resetAt &&
    item.completedAt &&
    Date.parse(item.failure.resetAt) <= DateTime.toEpochMillis(item.completedAt)
  )
    return limit;
  return resetTime ? `${limit} Try again after ${resetTime}.` : limit;
}

/**
 * The sentence below a failed turn's heading: SSHCode's short form where there is one. Null when
 * the heading already says what is wrong with the account and what helps.
 */
export function providerFailureText(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "error" }>,
  formatClockTime?: ClockTimeFormatter,
): string | null {
  const { failure } = item;
  if (failure.summary === undefined) return providerErrorPresentation(item, formatClockTime).detail;
  if (
    item.title?.trim() &&
    (failure.class === "billing_error" ||
      failure.class === "subscription_error" ||
      failure.class === "permission_error")
  )
    return null;
  return providerErrorPresentation(
    { ...item, failure: { ...failure, message: failure.summary } },
    formatClockTime,
  ).detail;
}

/** The agent's own error text, unless what the row already says holds all of it. */
export function providerErrorDetails(failure: OrchestrationV2ProviderFailure): string | undefined {
  return failure.summary === undefined || failure.summary.startsWith(failure.message)
    ? undefined
    : failure.message;
}
