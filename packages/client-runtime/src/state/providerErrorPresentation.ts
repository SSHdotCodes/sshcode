import type { OrchestrationV2TurnItem } from "@t3tools/contracts";
import { automaticProviderRetryPresentation } from "@t3tools/shared/orchestrationV2ThreadError";

/** What a provider error row says: its retries while they run, or what stopped the turn. */
export function providerErrorPresentation(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "error" }>,
): { readonly label: string; readonly detail: string } {
  const automatic = automaticProviderRetryPresentation(item);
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
        ? ` Retrying in ${item.retry.retryDelayMs}ms.`
        : ` Retrying in ${(item.retry.retryDelayMs / 1_000).toFixed(1).replace(/\.0$/u, "")}s.`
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
  return resetTime ? `${limit} Try again after ${resetTime}.` : limit;
}
