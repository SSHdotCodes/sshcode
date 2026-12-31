import { afterEach, expect, it, vi } from "vite-plus/test";
import {
  openPauseQuestion,
  scheduledMessageInstant,
  scheduledMessageLocalDateTime,
  scheduledMessageUnavailableReason,
  schedulePauseLine,
  scheduledTaskRunAction,
} from "./scheduledMessage.ts";
import { TurnItemId, type ScheduledTask } from "@t3tools/contracts";

afterEach(() => vi.unstubAllEnvs());

it("converts the selected local time to an absolute instant in the device zone", () => {
  vi.stubEnv("TZ", "America/New_York");
  expect(scheduledMessageInstant("2027-01-15T09:30", 0)).toBe("2027-01-15T14:30:00.000Z");
  expect(scheduledMessageLocalDateTime("2027-01-15T14:30:00.000Z")).toBe("2027-01-15T09:30");
});
it("rejects past times, invalid dates and a skipped daylight-saving time", () => {
  vi.stubEnv("TZ", "America/New_York");
  expect(
    scheduledMessageInstant("2027-01-15T09:30", Date.parse("2027-01-15T14:30:00Z")),
  ).toBeNull();
  expect(scheduledMessageInstant("2027-02-30T09:30", 0)).toBeNull();
  expect(scheduledMessageInstant("2027-03-14T02:30", 0)).toBeNull();
  expect(scheduledMessageInstant("2027-03-14T03:30", 0)).toBe("2027-03-14T07:30:00.000Z");
});

it("takes a typed time that comes twice for the one still ahead", () => {
  vi.stubEnv("TZ", "America/New_York");
  const typed = (now: string, value = "2027-11-07T01:45") =>
    scheduledMessageInstant(value, Date.parse(now));
  // Clocks go back at 2:00, which is 06:00 UTC.
  expect(typed("2027-11-07T05:10:00Z")).toBe("2027-11-07T05:45:00.000Z");
  expect(typed("2027-11-07T05:50:00Z")).toBe("2027-11-07T06:45:00.000Z");
  expect(typed("2027-11-07T06:10:00Z")).toBe("2027-11-07T06:45:00.000Z");
  expect(typed("2027-11-07T06:45:00Z")).toBeNull();
  expect(typed("2027-11-07T06:10:00Z", "2027-11-07T00:45")).toBeNull();
  expect(typed("2027-03-14T07:10:00Z", "2027-03-14T01:45")).toBeNull();
  // Lord Howe Island turns its clocks by half an hour.
  vi.stubEnv("TZ", "Australia/Lord_Howe");
  expect(typed("2027-04-03T15:01:00Z", "2027-04-04T01:45")).toBe("2027-04-03T15:15:00.000Z");
});

it("requires an explicit capability from the destination environment", () => {
  expect(scheduledMessageUnavailableReason(undefined)).toBe(
    "Update SSHCode on this computer to schedule messages.",
  );
  expect(scheduledMessageUnavailableReason({})).toBe(
    "Update SSHCode on this computer to schedule messages.",
  );
  expect(scheduledMessageUnavailableReason({ scheduledMessages: false })).not.toBeNull();
  expect(scheduledMessageUnavailableReason({ scheduledMessages: true })).toBeNull();
});

it("offers a run by hand only where it does something", () => {
  const once = { type: "once" as const, runAt: "2027-01-15T14:30:00.000Z" };
  const action = (task: Partial<Parameters<typeof scheduledTaskRunAction>[0]>) =>
    scheduledTaskRunAction({ schedule: once, nextRunAt: null, lastRunStatus: "never", ...task });
  expect(action({ lastRunStatus: "succeeded" })).toEqual({ label: "Already sent", done: true });
  expect(action({ lastRunStatus: "succeeded", lastRunHeldByBot: true })).toEqual({
    label: "Held while the bot was paused",
    done: true,
  });
  expect(action({ lastRunStatus: "failed" })?.label).toBe("Send again");
  expect(action({ nextRunAt: once.runAt })?.label).toBe("Send now");
  expect(action({ schedule: { type: "interval", everyMs: 60_000 } })?.label).toBe("Run now");
  expect(
    action({ schedule: { type: "webhook", signature: null, maxDeliveryAgeMinutes: null } }),
  ).toBeNull();
});

it("asks whether to pause a schedule until it is answered, here or in Settings", () => {
  const id = TurnItemId.make("schedule-pause:run");
  const task = (fields: Partial<ScheduledTask>) =>
    ({ id: "task", enabled: true, pauseQuestion: { id }, ...fields }) as ScheduledTask;
  const line = (...tasks: ReadonlyArray<ScheduledTask>) => {
    const { label, actions } = schedulePauseLine({ id, message: "Pause it?" }, tasks);
    return [label, ...actions.map((action) => action.label)];
  };
  const asked = task({});
  expect(line(asked)).toEqual(["Pause it?", "Pause schedule", "Keep running"]);
  expect(openPauseQuestion(asked)).toEqual({ id });
  const paused = task({ enabled: false });
  expect(line(paused)).toEqual(["Schedule paused", "Resume"]);
  expect(openPauseQuestion(paused)).toBeUndefined();
  const kept = task({ pauseQuestion: { id, keepsRunning: true } });
  expect(line(kept)).toEqual(["Keeps running"]);
  expect(openPauseQuestion(kept)).toBeUndefined();
  // Another question's schedule, a deleted one, and a list still on its way: only the line.
  expect(line(task({ pauseQuestion: { id: TurnItemId.make("other") } }))).toEqual(["Pause it?"]);
  expect(line()).toEqual(["Pause it?"]);
});
