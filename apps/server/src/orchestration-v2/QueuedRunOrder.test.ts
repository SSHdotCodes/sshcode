import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  needsQueuedMessagesForNotice,
  queuedRunsInDeliveryOrder,
  queuedSendNotice,
} from "./QueuedRunOrder.ts";

const at = (time: string) => DateTime.makeUnsafe(`2026-01-01T${time}Z`);
const delegatedCompletion = {
  generation: 1,
  parentRunId: "run:parent",
  taskIds: ["task:child"],
};

const notification = {
  source: { kind: "background_task" },
  outcome: "updated",
  summary: "Background activity updated",
};

describe("queued run delivery order", () => {
  it.each([
    ["completions", { delegatedCompletion }],
    ["wake notifications", { notification }],
  ])("delivers %s and queued messages in request order, keeping manual queue order", (_, kind) => {
    const projection = {
      messages: [
        { id: "message:old" },
        { id: "message:moved" },
        { id: "message:earlier-automatic", ...kind },
        { id: "message:later-automatic", ...kind },
      ],
      runs: [
        {
          id: "run:old",
          ordinal: 3,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:old",
        },
        {
          id: "run:moved",
          ordinal: 4,
          queuePosition: 1,
          requestedAt: at("10:02:00"),
          status: "queued",
          userMessageId: "message:moved",
        },
        {
          id: "run:earlier-automatic",
          ordinal: 2,
          queuePosition: 3,
          requestedAt: at("09:59:00"),
          status: "queued",
          userMessageId: "message:earlier-automatic",
        },
        {
          id: "run:later-automatic",
          ordinal: 5,
          queuePosition: 4,
          requestedAt: at("10:03:00"),
          status: "queued",
          userMessageId: "message:later-automatic",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:earlier-automatic",
      "run:moved",
      "run:old",
      "run:later-automatic",
    ]);
  });

  it("keeps request order for a wake saved behind a later completion", () => {
    // Positions an older server saved after moving the message to the end of the queue: it put
    // completions first and counted the wake as a message.
    const projection = {
      messages: [
        { id: "message:wake", notification },
        { id: "message:user" },
        { id: "message:completion", delegatedCompletion },
      ],
      runs: [
        {
          id: "run:wake",
          ordinal: 1,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:wake",
        },
        {
          id: "run:user",
          ordinal: 2,
          queuePosition: 3,
          requestedAt: at("10:01:00"),
          status: "queued",
          userMessageId: "message:user",
        },
        {
          id: "run:completion",
          ordinal: 3,
          queuePosition: 1,
          requestedAt: at("10:02:00"),
          status: "queued",
          userMessageId: "message:completion",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:wake",
      "run:user",
      "run:completion",
    ]);
  });

  it("keeps a requeued wake ahead of the later wakes it was placed before", () => {
    const projection = {
      messages: [
        { id: "message:requeued", notification },
        { id: "message:waiting", notification },
      ],
      runs: [
        {
          id: "run:waiting",
          ordinal: 1,
          queuePosition: 2,
          requestedAt: at("10:00:00"),
          status: "queued",
          userMessageId: "message:waiting",
        },
        {
          id: "run:requeued",
          ordinal: 2,
          queuePosition: 1,
          requestedAt: at("10:05:00"),
          status: "queued",
          userMessageId: "message:requeued",
        },
      ],
    } as never;

    expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
      "run:requeued",
      "run:waiting",
    ]);
  });
});

it("lets no later wake pass the messages behind a steer that came back", () => {
  const queued = (id: string, ordinal: number, queuePosition: number, time: string) => ({
    id: `run:${id}`,
    ordinal,
    queuePosition,
    requestedAt: at(time),
    status: "queued",
    userMessageId: `message:${id}`,
  });
  const projection = {
    messages: [
      { id: "message:refused" },
      { id: "message:second" },
      { id: "message:wake", delegatedCompletion },
    ],
    runs: [
      queued("second", 2, 4_000_000, "10:01:00"),
      queued("wake", 3, 6_000_000, "10:02:00"),
      // It was first in line, steered, and got its place back when the turn refused it.
      queued("refused", 4, 2_000_000, "10:05:00"),
    ],
  } as never;

  expect(queuedRunsInDeliveryOrder(projection).map((run) => run.id)).toEqual([
    "run:refused",
    "run:second",
    "run:wake",
  ]);
});

it("reports the actual queue ahead of a send, including a moved message and a held run", () => {
  const runs = [
    { id: "done", status: "completed", requestedAt: at("07:00:00") },
    { id: "active", status: "running", requestedAt: at("08:00:00") },
    { id: "behind", status: "queued", queuePosition: 7, requestedAt: at("08:40:00") },
    { id: "old", status: "queued", queuePosition: 5, requestedAt: at("09:00:00"), queueHeld: true },
    { id: "first", status: "queued", queuePosition: 4, requestedAt: at("09:10:00") },
    { id: "mine", status: "queued", queuePosition: 6, requestedAt: at("11:30:00") },
  ] as unknown as Parameters<typeof queuedSendNotice>[0];
  expect(needsQueuedMessagesForNotice(runs, runs[5]!)).toBe(true);
  expect(
    needsQueuedMessagesForNotice(
      runs.filter((run) => run.queuePosition !== 7),
      runs[5]!,
    ),
  ).toBe(false);
  expect(queuedSendNotice(runs, runs[5]!, at("11:30:00"), [])).toBe(
    "1 active, 2 queued ahead (oldest 150m). Queue held.",
  );
});

it("keeps Send now first and uses the same order for a replayed send receipt", () => {
  const projection = {
    messages: [{ id: "user" }, { id: "wake", notification }, { id: "next" }],
    runs: [
      {
        id: "wake",
        userMessageId: "wake",
        ordinal: 1,
        queuePosition: 1,
        requestedAt: at("10:02:00"),
        status: "queued",
      },
      {
        id: "user",
        userMessageId: "user",
        ordinal: 2,
        queuePosition: 2,
        requestedAt: at("10:01:00"),
        status: "queued",
      },
      {
        id: "next",
        userMessageId: "next",
        ordinal: 3,
        queuePosition: 3,
        requestedAt: at("10:03:00"),
        status: "queued",
        sendNext: true,
      },
    ],
  } as unknown as Parameters<typeof queuedRunsInDeliveryOrder>[0];
  const run = projection.runs[1]!;
  expect(queuedRunsInDeliveryOrder(projection).map((item) => item.id)).toEqual([
    "next",
    "user",
    "wake",
  ]);
  expect(needsQueuedMessagesForNotice(projection.runs, run)).toBe(true);
  expect(queuedSendNotice(projection.runs, run, at("10:04:00"), projection.messages)).toBe(
    "1 queued ahead (oldest 1m).",
  );
});
