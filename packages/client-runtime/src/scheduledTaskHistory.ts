import type {
  ScheduledTaskRunRecord,
  ScheduledTaskWebhookDeliveryOutcome,
} from "@t3tools/contracts";

export const HELD_BOT_ROUTINE = "Held while the bot was paused";

const RUN_DISPATCH_LABELS: Record<ScheduledTaskRunRecord["dispatchStatus"], string> = {
  dispatching: "Sending",
  dispatched: "Sent",
  failed: "Failed",
  interrupted: "Interrupted",
  skipped: "Skipped",
};

/**
 * What became of one run of a scheduled task: whether it went out, then what the agent did. No
 * agent answers a run that never went out.
 */
export function scheduledTaskRunResult(
  run: Pick<ScheduledTaskRunRecord, "dispatchStatus" | "runStatus" | "heldByBot" | "needs">,
): string {
  if (run.heldByBot) return HELD_BOT_ROUTINE;
  if (run.needs) return run.needs === "approval" ? "Needs approval" : "Needs you";
  const outcome =
    run.runStatus?.replaceAll("_", " ") ??
    (run.dispatchStatus === "dispatched" ? "No agent outcome yet" : null);
  const sent = RUN_DISPATCH_LABELS[run.dispatchStatus];
  return outcome === null ? sent : `${sent} · ${outcome}`;
}

export const WEBHOOK_DELIVERY_OUTCOME_LABELS: Record<ScheduledTaskWebhookDeliveryOutcome, string> =
  {
    accepted: "Accepted",
    dispatch_failed: "Could not send",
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
