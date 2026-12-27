import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import {
  MIN_SCHEDULED_TASK_INTERVAL_MS,
  ScheduledTask,
  ScheduledTaskUpsertInput,
  ScheduledTaskListResult,
  ScheduledTaskSchedule,
  ScheduledTaskMcpUpsertSchedule,
  ScheduledTaskUpsertSchedule,
} from "./scheduledTask.ts";

const decodeSchedule = Schema.decodeUnknownSync(ScheduledTaskSchedule);
const decodeUpsertSchedule = Schema.decodeUnknownSync(ScheduledTaskUpsertSchedule);

describe("ScheduledTaskSchedule", () => {
  it("keeps legacy sub-minute persisted schedules readable", () => {
    expect(
      decodeSchedule({
        type: "interval",
        everyMs: MIN_SCHEDULED_TASK_INTERVAL_MS - 1,
      }),
    ).toEqual({
      type: "interval",
      everyMs: MIN_SCHEDULED_TASK_INTERVAL_MS - 1,
    });
  });

  it("still rejects corrupt non-positive persisted intervals", () => {
    expect(() => decodeSchedule({ type: "interval", everyMs: 0 })).toThrow();
  });
});

describe("ScheduledTaskUpsertSchedule", () => {
  it("accepts interval schedules at the one-minute minimum", () => {
    expect(
      decodeUpsertSchedule({
        type: "interval",
        everyMs: MIN_SCHEDULED_TASK_INTERVAL_MS,
      }),
    ).toEqual({
      type: "interval",
      everyMs: MIN_SCHEDULED_TASK_INTERVAL_MS,
    });
  });

  it("rejects interval schedules more frequent than once per minute", () => {
    expect(() =>
      decodeUpsertSchedule({
        type: "interval",
        everyMs: MIN_SCHEDULED_TASK_INTERVAL_MS - 1,
      }),
    ).toThrow();
  });
});

describe("one-shot schedules", () => {
  it("round trips a UTC instant and its draft workspace intent", () => {
    const schedule = { type: "once", runAt: "2027-01-15T14:30:00.000Z", prepareWorkspace: true };
    expect(decodeSchedule(schedule)).toEqual(schedule);
    expect(decodeUpsertSchedule(schedule)).toEqual(schedule);
  });
  it.each([
    "2027-01-15T14:30",
    "2027-01-15T14:30:00+05:00",
    "2027-02-30T14:30:00.000Z",
    "not a date",
  ])("rejects an ambiguous or invalid date %s", (runAt) => {
    expect(() => decodeUpsertSchedule({ type: "once", runAt })).toThrow();
  });
  it("says in words what a time looks like", () => {
    const refused = (schedule: unknown, words: string) =>
      expect(() => decodeUpsertSchedule(schedule)).toThrow(words);
    refused({ type: "once", runAt: "2027-01-15 14:30" }, "a UTC time such as 2027-01-15T14:30:00Z");
    refused({ type: "once", runAt: "2027-02-30T14:30:00Z" }, "a date that exists");
    refused({ type: "fixed_time", timeOfDay: "9am" }, "a 24-hour time such as 09:30");
  });
});

const decodeTask = Schema.decodeUnknownSync(ScheduledTask);
const decodeUpsert = Schema.decodeUnknownSync(ScheduledTaskUpsertInput);
const decodeList = Schema.decodeUnknownSync(ScheduledTaskListResult);

it.each([undefined, false, true])(
  "round trips task account pin %s on writes and client reads",
  (accountPinned) => {
    const input = {
      title: "Check",
      prompt: "Check progress",
      enabled: false,
      schedule: { type: "interval", everyMs: 60_000 },
      projectId: "project:test",
      threadId: null,
      workspaceStrategy: { type: "root" },
      modelSelection: { instanceId: "codex", model: "model" },
      runtimeMode: "full-access",
      interactionMode: "default",
      ...(accountPinned === undefined ? {} : { accountPinned }),
    };
    expect(decodeUpsert(input).accountPinned).toBe(accountPinned);
    const task = {
      ...input,
      id: "task:test",
      createdBy: "user",
      creationSource: "web",
      createdAt: "2026-11-17T12:00:00Z",
      updatedAt: "2026-11-17T12:00:00Z",
      nextRunAt: null,
      lastRunAt: null,
      lastRunStatus: "never",
      lastRunError: null,
      runCount: 0,
    };
    expect(decodeTask(task).accountPinned).toBe(accountPinned);
    expect(decodeList({ tasks: [task] }).tasks[0]?.accountPinned).toBe(accountPinned);
  },
);

it("reads schedules with, without and with a newer server's pause question", () => {
  const task = {
    id: "task:test",
    title: "Check",
    prompt: "Check progress",
    enabled: true,
    schedule: { type: "interval", everyMs: 60_000 },
    projectId: "project:test",
    threadId: null,
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: "codex", model: "model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    createdBy: "user",
    creationSource: "web",
    createdAt: "2026-11-17T12:00:00Z",
    updatedAt: "2026-11-17T12:00:00Z",
    nextRunAt: null,
    lastRunAt: null,
    lastRunStatus: "never",
    lastRunError: null,
    runCount: 0,
  };
  expect(decodeTask(task).pauseQuestion).toBeUndefined();
  const pauseQuestion = { id: "schedule-pause:run", keepsRunning: true };
  expect(decodeTask({ ...task, pauseQuestion }).pauseQuestion).toEqual(pauseQuestion);
  expect(
    decodeTask({ ...task, pauseQuestion: { ...pauseQuestion, later: 1 } }).pauseQuestion,
  ).toEqual(pauseQuestion);
});

describe("webhook schedules", () => {
  it.each([undefined, false, true])(
    "round trips optional showUnsignedRequestParts=%s on reads and writes",
    (showUnsignedRequestParts) => {
      const readSchedule = {
        type: "webhook",
        signature: null,
        ...(showUnsignedRequestParts === undefined ? {} : { showUnsignedRequestParts }),
      };
      const writeSchedule = {
        type: "webhook",
        ...(showUnsignedRequestParts === undefined ? {} : { showUnsignedRequestParts }),
      };
      const decodedRead = decodeSchedule(readSchedule);
      const decodedWrite = decodeUpsertSchedule(writeSchedule);
      expect(decodedRead.type === "webhook" ? decodedRead.showUnsignedRequestParts : null).toBe(
        showUnsignedRequestParts,
      );
      expect(decodedWrite.type === "webhook" ? decodedWrite.showUnsignedRequestParts : null).toBe(
        showUnsignedRequestParts,
      );
    },
  );
});

it("round trips fixed-time catch-up as an optional boolean for the app and tools", () => {
  const daily = { type: "fixed_time", timeOfDay: "09:00" };
  const older = Schema.decodeUnknownSync(
    Schema.Struct({ type: Schema.Literal("fixed_time"), timeOfDay: Schema.String }),
  );
  for (const decode of [
    decodeSchedule,
    decodeUpsertSchedule,
    Schema.decodeUnknownSync(ScheduledTaskMcpUpsertSchedule),
  ]) {
    expect(decode(daily)).toEqual(daily);
    for (const runMissed of [true, false]) {
      const saved = decode({ ...daily, runMissed });
      expect(saved).toEqual({ ...daily, runMissed });
      expect(older(saved)).toEqual(daily);
    }
    expect(() => decode({ ...daily, runMissed: "true" })).toThrow();
  }
});

it("reads interval days and hours and refuses invalid windows", () => {
  const interval = { type: "interval", everyMs: 900_000 };
  for (const decode of [
    decodeSchedule,
    decodeUpsertSchedule,
    Schema.decodeUnknownSync(ScheduledTaskMcpUpsertSchedule),
  ]) {
    const night = { ...interval, weekdays: [0, 2], hours: "22:00-03:00" };
    expect(decode(night)).toEqual(night);
    expect(decode({ ...interval, hours: null })).toEqual({ ...interval, hours: null });
    for (const hours of [
      "",
      "09:00",
      "8:00-09:00",
      "10:00-24:00",
      "10:60-13:00",
      "09:00-09:00",
      "01:22-9:00-",
    ])
      expect(() => decode({ ...interval, hours })).toThrow();
    expect(() => decode({ ...interval, weekdays: [7] })).toThrow();
  }
});
