import type {
  ScheduledTaskRunRecord,
  ScheduledTaskWebhookDeliveryOutcome,
} from "@t3tools/contracts";

/** What became of one run of a scheduled task: whether it went out, then what the agent did. */
export function scheduledTaskRunResult(
  run: Pick<ScheduledTaskRunRecord, "dispatchStatus" | "runStatus">,
): string {
  const sent = run.dispatchStatus === "dispatched" ? "Sent" : run.dispatchStatus;
  return `${sent} · ${run.runStatus?.replaceAll("_", " ") ?? "No agent outcome yet"}`;
}

export const WEBHOOK_DELIVERY_OUTCOME_LABELS: Record<ScheduledTaskWebhookDeliveryOutcome, string> =
  {
    accepted: "Ran",
    dispatch_failed: "Run failed",
    rejected_signature: "Bad signature",
    disabled: "Task paused",
    rate_limited: "Rate limited",
    expired: "Too old",
  };

/** A request the task turned away by its own rules is a warning; one it could not run is an error. */
export function webhookDeliveryTone(
  outcome: ScheduledTaskWebhookDeliveryOutcome,
): "success" | "warning" | "error" {
  if (outcome === "accepted") return "success";
  return outcome === "disabled" || outcome === "rate_limited" || outcome === "expired"
    ? "warning"
    : "error";
}

/** Null when the request filled every placeholder in the task's prompt. */
export function emptyPlaceholdersLabel(missingFields: ReadonlyArray<string>): string | null {
  if (missingFields.length === 0) return null;
  return `${missingFields.length} empty placeholder${missingFields.length === 1 ? "" : "s"}`;
}
