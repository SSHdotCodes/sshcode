import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { buildDayActivity, createDayActivityReader, dayActivitySummary } from "./dayActivity.ts";

const DAY_START = Date.parse("2026-11-25T05:00:00.000Z");
const at = (hour: number, minute = 0) =>
  DateTime.formatIso(DateTime.makeUnsafe(DAY_START + hour * 3_600_000 + minute * 60_000));
const NOW = Date.parse(at(15, 30));

type Thread = Parameters<typeof buildDayActivity>[0][number];

function thread(patch: {
  createdAt?: string;
  wroteAt?: string | null;
  run?: [start: string, end: string | null];
  subagent?: boolean;
  working?: boolean;
  instance?: string;
}): Thread {
  return {
    environmentId: "mac",
    providerInstanceId: patch.instance ?? "claude",
    createdAt: patch.createdAt ?? at(-48),
    latestUserMessageAt: patch.wroteAt ?? null,
    lineage: { relationshipToParent: patch.subagent ? "subagent" : "root" },
    latestRun: patch.run
      ? { startedAt: patch.run[0], requestedAt: patch.run[0], completedAt: patch.run[1] }
      : null,
    runtime: patch.working
      ? { status: "running", providerInstanceId: patch.instance ?? "claude" }
      : null,
  } as unknown as Thread;
}

describe("buildDayActivity", () => {
  it("lights every hour a run spanned and counts chats apart from subagents", () => {
    const activity = buildDayActivity(
      [
        thread({ run: [at(9, 10), at(11, 5)] }),
        thread({ run: [at(10), at(10, 20)], subagent: true, instance: "codex" }),
        thread({ createdAt: at(2), wroteAt: at(10, 1) }),
        thread({ run: [at(-30), at(-29)] }),
      ],
      NOW,
      DAY_START,
    );
    expect(activity.levels.slice(0, 12)).toEqual([0, 0, 2, 0, 0, 0, 0, 0, 0, 2, 4, 2]);
    expect(activity).toMatchObject({
      currentHour: 15,
      chats: 2,
      subagents: 1,
      working: 0,
      leadSource: "mac:claude",
    });
  });

  it("runs a working chat up to now, and starts a run from yesterday at midnight", () => {
    const activity = buildDayActivity(
      [thread({ run: [at(14, 50), null], working: true }), thread({ run: [at(-2), at(1, 30)] })],
      NOW,
      DAY_START,
    );
    expect(activity.levels.map((level) => (level > 0 ? 1 : 0)).join("")).toBe(
      "110000000000001100000000",
    );
    expect(activity.working).toBe(1);
  });

  it("counts a chat made since the minute clock last ticked in the current hour", () => {
    // NOW is 15:30:00; the chat was made and ran at 15:30:40, before the next tick.
    const justNow = DateTime.formatIso(DateTime.makeUnsafe(NOW + 40_000));
    const activity = buildDayActivity(
      [thread({ createdAt: justNow, wroteAt: justNow, run: [justNow, justNow] })],
      NOW,
      DAY_START,
    );
    expect(activity.chats).toBe(1);
    expect(activity.levels[15]).toBeGreaterThan(0);
  });

  it("leaves out a chat nobody wrote in, like the one a new computer comes with", () => {
    const activity = buildDayActivity([thread({ createdAt: at(15) })], NOW, DAY_START);
    expect(dayActivitySummary(activity)).toBe("Nothing yet");
  });

  it("reads the same chat again when the minute passes or the shown day moves", () => {
    const working = thread({ run: [at(14, 50), null], working: true });
    const lit = (now: number, start: number) =>
      buildDayActivity([working], now, start).levels.flatMap((level, hour) =>
        level > 0 ? [hour] : [],
      );
    expect(lit(NOW, DAY_START)).toEqual([14, 15]);
    expect(lit(NOW, DAY_START)).toEqual([14, 15]);
    expect(lit(Date.parse(at(16, 1)), DAY_START)).toEqual([14, 15, 16]);
    expect(lit(NOW, Date.parse(at(10)))).toEqual([4, 5]);
  });

  it("leaves a subagent that only started, without running, out", () => {
    const activity = buildDayActivity(
      [thread({ createdAt: at(3), subagent: true })],
      NOW,
      DAY_START,
    );
    expect(activity.subagents).toBe(0);
    expect(dayActivitySummary(activity)).toBe("Nothing yet");
  });
});

describe("createDayActivityReader", () => {
  it("keeps its answer while updates change nothing about the day, and counts again when they do", () => {
    const read = createDayActivityReader();
    const other = thread({ run: [at(9), at(9, 30)] });
    const working = () => thread({ run: [at(14), null], working: true, subagent: true });
    const first = read([other, working()], NOW, DAY_START);
    expect(read([other, working()], NOW, DAY_START)).toBe(first);

    const changes: Array<[Thread[], number]> = [
      [[other, thread({ run: [at(14), at(15)], subagent: true })], NOW],
      [[other, thread({ run: [at(12), null], working: true, subagent: true })], NOW],
      [[other, thread({ run: [at(14), null], working: true })], NOW],
      [
        [other, thread({ run: [at(14), null], working: true, subagent: true, instance: "codex" })],
        NOW,
      ],
      [[other], NOW],
      [[other, working()], NOW + 3_600_000],
    ];
    for (const [threads, now] of changes) {
      read([other, working()], NOW, DAY_START);
      expect(read(threads, now, DAY_START)).toEqual(buildDayActivity(threads, now, DAY_START));
      expect(read(threads, now, DAY_START)).not.toEqual(first);
    }
  });
});

describe("dayActivitySummary", () => {
  it("names only what happened", () => {
    expect(dayActivitySummary({ chats: 1, subagents: 0 })).toBe("1 chat");
    expect(dayActivitySummary({ chats: 6, subagents: 14 })).toBe("6 chats · 14 subagents");
  });
});
