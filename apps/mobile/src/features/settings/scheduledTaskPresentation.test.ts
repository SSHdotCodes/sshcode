import { describe, expect, it } from "vite-plus/test";
import {
  describeScheduledTask,
  formatNextScheduledTaskRun,
  formatScheduledTaskInterval,
} from "./scheduledTaskPresentation";

const MINUTE = 60_000;
const now = new Date(2026, 8, 17, 9).getTime();
const timeLabel = (date: Date) =>
  date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

describe("formatScheduledTaskInterval", () => {
  it.each([
    [1, "Every minute"],
    [15, "Every 15 minutes"],
    [60, "Every hour"],
    [90, "Every 1 hour 30 minutes"],
    [120, "Every 2 hours"],
    [1440, "Every day"],
    [1500, "Every 1 day 1 hour"],
    [2880, "Every 2 days"],
    [10080, "Every week"],
  ])("formats a %i-minute interval as %s", (minutes, expected) => {
    expect(formatScheduledTaskInterval(minutes * MINUTE)).toBe(expected);
  });

  it("retains precision for legacy sub-minute schedules", () => {
    expect(formatScheduledTaskInterval(30_000)).toBe("Every 30 seconds");
    expect(formatScheduledTaskInterval(90_000)).toBe("Every 1 minute 30 seconds");
  });
});

describe("formatNextScheduledTaskRun", () => {
  it.each([
    [30_000, "Next run in less than a minute"],
    [MINUTE, "Next run in 1 minute"],
    [15 * MINUTE, "Next run in 15 minutes"],
    [59 * MINUTE, "Next run in 59 minutes"],
    [59.5 * MINUTE, "Next run in 1 hour"],
    [150 * MINUTE, "Next run in 3 hours"],
    [60 * MINUTE, "Next run in 1 hour"],
    [120 * MINUTE, "Next run in 2 hours"],
    [0, "Next run due"],
    [-MINUTE, "Next run due"],
  ])("formats a nearby run %i ms away", (offset, expected) => {
    expect(formatNextScheduledTaskRun(new Date(now + offset).toISOString(), now)).toBe(expected);
  });

  it("uses tomorrow by calendar date, including runs just across midnight", () => {
    const current = new Date(2026, 8, 17, 23, 50);
    const next = new Date(2026, 8, 18, 0, 10);
    expect(formatNextScheduledTaskRun(next.toISOString(), current.getTime())).toBe(
      `Next run tomorrow at ${timeLabel(next)}`,
    );
  });

  it("uses the next weekday within a week", () => {
    const next = new Date(2026, 8, 21, 14, 30);
    expect(formatNextScheduledTaskRun(next.toISOString(), now)).toBe(
      `Next run next ${next.toLocaleDateString([], { weekday: "long" })} at ${timeLabel(next)}`,
    );
  });

  it("includes the date for more distant runs and the year only when necessary", () => {
    for (const next of [new Date(2026, 9, 5, 9), new Date(2027, 0, 1, 9)]) {
      const date = next.toLocaleDateString([], {
        month: "short",
        day: "numeric",
        ...(next.getFullYear() === 2026 ? {} : { year: "numeric" as const }),
      });
      expect(formatNextScheduledTaskRun(next.toISOString(), now)).toBe(
        `Next run ${date} at ${timeLabel(next)}`,
      );
    }
  });

  it("does not show an invalid date", () => {
    expect(formatNextScheduledTaskRun("invalid", now)).toBe("Next run unavailable");
  });
});

describe("describeScheduledTask", () => {
  const task = {
    schedule: { type: "interval" as const, everyMs: 15 * MINUTE },
    enabled: true,
    nextRunAt: new Date(now + 10 * MINUTE).toISOString(),
    lastRunStatus: "never" as const,
  };
  const at = new Date(2026, 8, 17, 8).toISOString();
  const describeAt = (over: Partial<Parameters<typeof describeScheduledTask>[0]>) =>
    describeScheduledTask({ ...task, ...over }, now, () => "8 AM");

  it("says when it runs and what comes next", () => {
    expect(describeAt({})).toBe("Every 15 minutes · Next run in 10 minutes");
    expect(describeAt({ lastRunStatus: "succeeded", lastRunHeldByBot: true })).toBe(
      "Every 15 minutes · Next run in 10 minutes · Held while the bot was paused",
    );
    expect(describeAt({ enabled: false })).toBe("Every 15 minutes · Paused");
    expect(describeAt({ nextRunAt: null })).toBe("Every 15 minutes · Not scheduled");
    expect(describeAt({ missedRunAt: at })).toBe(
      "Every 15 minutes · Next run in 10 minutes · Missed 8 AM",
    );
    expect(
      describeAt({
        schedule: { type: "webhook", signature: null, maxDeliveryAgeMinutes: null },
        nextRunAt: null,
      }),
    ).toBe("On webhook · Listening");
    expect(
      describeAt({
        schedule: { type: "fixed_time", timeOfDay: "09:05", weekdays: [1, 2, 3, 4, 5] },
        enabled: false,
      }),
    ).toBe(`Weekdays at ${timeLabel(new Date(2026, 0, 1, 9, 5))} · Paused`);
  });

  it("shows the selected days and overnight window in the computer's time", () => {
    const start = timeLabel(new Date(2026, 0, 1, 22));
    const end = timeLabel(new Date(2026, 0, 1, 2));
    expect(
      describeAt({
        schedule: { ...task.schedule, weekdays: [1, 5], hours: "22:00-02:00" },
      }),
    ).toBe(`Every 15 minutes · Mon, Fri · ${start}–${end} · Next run in 10 minutes`);
  });

  it("says a one-time task was sent, not paused", () => {
    const once = {
      schedule: { type: "once" as const, runAt: at },
      enabled: false,
      nextRunAt: null,
    };
    expect(describeAt({ ...once, lastRunStatus: "succeeded" })).toBe("Sent 8 AM");
    expect(describeAt({ ...once, lastRunStatus: "succeeded", lastRunHeldByBot: true })).toBe(
      "Held while the bot was paused · 8 AM",
    );
    expect(describeAt(once)).toBe("Paused before it ran · 8 AM");
    expect(describeAt({ ...once, lastRunStatus: "failed" })).toBe("Once · 8 AM · Paused");
    // A one-time task sent early via Send now is already finished and shows when it was sent.
    expect(
      describeAt({
        schedule: { type: "once", runAt: "2027-08-02T15:00:00.000Z" },
        enabled: true,
        nextRunAt: null,
        lastRunStatus: "succeeded",
        lastRunAt: at,
      }),
    ).toBe("Sent 8 AM");
  });
});
