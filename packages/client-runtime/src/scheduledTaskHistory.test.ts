import { describe, expect, it } from "vite-plus/test";

import {
  emptyPlaceholdersLabel,
  scheduledTaskRunResult,
  webhookDeliveryTone,
  WEBHOOK_DELIVERY_OUTCOME_LABELS,
} from "./scheduledTaskHistory.ts";

describe("scheduledTaskRunResult", () => {
  it("shows what still needs an answer even if the agent already finished", () => {
    const done = { dispatchStatus: "dispatched", runStatus: "completed" } as const;
    expect(scheduledTaskRunResult({ ...done, needs: "input" })).toBe("Needs you");
    expect(scheduledTaskRunResult({ ...done, needs: "approval" })).toBe("Needs approval");
  });
  it("does not promise a separate answer to a routine the bot got as part of a note", () => {
    expect(
      scheduledTaskRunResult({ dispatchStatus: "dispatched", runStatus: null, heldByBot: true }),
    ).toBe("Held while the bot was paused");
  });
  it("says whether the run went out and how the agent finished", () => {
    expect(scheduledTaskRunResult({ dispatchStatus: "dispatched", runStatus: "completed" })).toBe(
      "Sent · completed",
    );
    expect(scheduledTaskRunResult({ dispatchStatus: "dispatched", runStatus: null })).toBe(
      "Sent · No agent outcome yet",
    );
  });

  it("promises no answer to a run that never went out", () => {
    const result = (dispatchStatus: "dispatching" | "failed" | "interrupted" | "skipped") =>
      scheduledTaskRunResult({ dispatchStatus, runStatus: null });
    expect(result("skipped")).toBe("Skipped");
    expect(result("failed")).toBe("Failed");
    expect(result("interrupted")).toBe("Interrupted");
    expect(result("dispatching")).toBe("Sending");
  });
});

describe("webhook deliveries", () => {
  it("does not count a queued request as a run before dispatch", () => {
    // The log already says accepted when the computer puts the request in its queue.
    expect(WEBHOOK_DELIVERY_OUTCOME_LABELS.accepted).toBe("Accepted");
    expect(WEBHOOK_DELIVERY_OUTCOME_LABELS.dispatch_failed).toBe("Could not send");
  });

  it("separates requests the task refused by rule from ones that broke", () => {
    expect(webhookDeliveryTone("accepted")).toBe("success");
    expect(webhookDeliveryTone("expired")).toBe("warning");
    expect(webhookDeliveryTone("rejected_signature")).toBe("error");
    expect(webhookDeliveryTone("dispatch_failed")).toBe("error");
  });

  it("counts placeholders the request left empty", () => {
    expect(emptyPlaceholdersLabel([])).toBeNull();
    expect(emptyPlaceholdersLabel(["body.a"])).toBe("1 empty placeholder");
    expect(emptyPlaceholdersLabel(["body.a", "query.b"])).toBe("2 empty placeholders");
  });
});
