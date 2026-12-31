import { ScheduledTaskId, type ScheduledTask } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { groupThreadAutomations, threadAutomationStatus } from "./threadAutomations.logic";

const now = Date.parse("2026-12-16T03:00:00Z");
const at = (hours: number) => new Date(now + hours * 3_600_000).toISOString();

function task(title: string, overrides: Partial<ScheduledTask> = {}): ScheduledTask {
  return {
    id: ScheduledTaskId.make(title),
    title,
    enabled: true,
    schedule: { type: "daily", timeOfDay: "05:00" },
    nextRunAt: at(2),
    lastRunAt: null,
    lastRunStatus: "never",
    lastRunError: null,
    updatedAt: at(-48),
    ...overrides,
  } as ScheduledTask;
}
const once = (title: string, runInHours: number, overrides: Partial<ScheduledTask> = {}) =>
  task(title, {
    schedule: { type: "once", runAt: at(runInHours) },
    nextRunAt: runInHours > 0 ? at(runInHours) : null,
    ...overrides,
  });
const titles = (tasks: ReadonlyArray<ScheduledTask>) => tasks.map((entry) => entry.title);

describe("a chat's automations", () => {
  it("shows only the next event and folds the later and finished ones", () => {
    // The owner's overnight chat: three one-time check-ins, a daily build, a finished renewal.
    const groups = groupThreadAutomations(
      [
        once("Morning summary", 6.75),
        once("3815 readiness", 4.25),
        once("Overnight Astra", 1.25),
        task("Daily build", { nextRunAt: at(2), lastRunStatus: "succeeded", lastRunAt: at(-22) }),
        once("Renew iPhone profile", -3, { lastRunStatus: "succeeded", lastRunAt: at(-3) }),
      ],
      now,
    );
    expect(titles(groups.shown)).toEqual(["Overnight Astra"]);
    expect(titles(groups.folded)).toEqual([
      "Daily build",
      "3815 readiness",
      "Morning summary",
      "Renew iPhone profile",
    ]);
    expect(groups.foldLabel).toBe("Other scheduled tasks");
  });

  it("keeps a failed run and a running task in view ahead of the next event", () => {
    const groups = groupThreadAutomations(
      [
        task("Next", { nextRunAt: at(1) }),
        task("Running", { lastRunStatus: "running" }),
        // A failed one-time task is not finished: it may need a rerun.
        once("Failed", -2, { lastRunStatus: "failed", lastRunAt: at(-2) }),
        task("Later", { nextRunAt: at(9) }),
        task("Paused", { enabled: false }),
      ],
      now,
    );
    expect(titles(groups.shown)).toEqual(["Failed", "Running", "Next"]);
    expect(titles(groups.folded)).toEqual(["Later", "Paused"]);
  });

  it("does not fold a single remaining row", () => {
    const groups = groupThreadAutomations(
      [task("Next", { nextRunAt: at(1) }), task("Paused", { enabled: false })],
      now,
    );
    expect(titles(groups.shown)).toEqual(["Next", "Paused"]);
    expect(groups.folded).toEqual([]);
  });

  it("keeps finished one-time tasks behind the fold, newest first", () => {
    const groups = groupThreadAutomations(
      [
        once("Older", -30, { lastRunStatus: "succeeded", lastRunAt: at(-30) }),
        once("Newer", -3, { lastRunStatus: "succeeded", lastRunAt: at(-3) }),
      ],
      now,
    );
    expect(groups.shown).toEqual([]);
    expect(titles(groups.folded)).toEqual(["Newer", "Older"]);
    expect(groups.foldLabel).toBe("Finished");
  });

  it("ends a row with its state, in amber only when the owner must act", () => {
    expect(threadAutomationStatus(task("Next", { nextRunAt: at(2) }), now)).toEqual({
      label: "in 2h",
      tone: "quiet",
    });
    expect(threadAutomationStatus(task("Failed", { lastRunStatus: "failed" }), now)).toEqual({
      label: "Failed",
      tone: "attention",
    });
    expect(threadAutomationStatus(task("Running", { lastRunStatus: "running" }), now).tone).toBe(
      "working",
    );
    expect(threadAutomationStatus(task("Paused", { enabled: false }), now).label).toBe("Paused");
    expect(
      threadAutomationStatus(once("Done", -3, { lastRunStatus: "succeeded" }), now).label,
    ).toBe("Done");
  });

  it("shows Held for a one-time routine that waited for a bot", () => {
    const held = once("Check", -1, { lastRunStatus: "succeeded", lastRunHeldByBot: true });
    expect(threadAutomationStatus(held, now).label).toBe("Held");
  });

  it("distinguishes an expired pause from a delivered one-time message", () => {
    expect(threadAutomationStatus(once("Missed", -1, { enabled: false }), now).label).toBe(
      "Not sent",
    );
  });

  it("keeps an overdue time distinct from the last delivery while the computer is away", () => {
    const last = { lastRunStatus: "succeeded", lastRunAt: at(-1) } as const;
    expect(threadAutomationStatus(task("Truck", { ...last, nextRunAt: at(0) }), now).label).toBe(
      "Due now",
    );
    expect(threadAutomationStatus(task("Truck", { ...last, nextRunAt: at(-0.5) }), now).label).toBe(
      "Due 30m ago",
    );
  });
});
