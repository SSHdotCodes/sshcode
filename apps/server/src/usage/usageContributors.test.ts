import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import { EMPTY_TOTALS, type UsageRecord } from "@t3tools/provider-core/server/usage";
import {
  aggregateContributors,
  contributorSamples,
  type ContributorTurn,
} from "./usageContributors.ts";

const at = (time: string) => Date.parse(`2026-08-01T${time}:00.000Z`);
const iso = (time: string) => DateTime.formatIso(DateTime.makeUnsafe(at(time)));
const now = at("12:00");
const from = at("00:00");
const providers = new Map([["codex", "codex" as const]]);

const turn = (
  threadId: string,
  start: string,
  end: string | null,
  counts: Partial<Pick<ContributorTurn, "tokens" | "cached" | "output" | "complete">> = {},
): ContributorTurn => ({
  threadId,
  title: threadId,
  subagent: threadId.startsWith("sub") ? 1 : 0,
  driver: "codex",
  sessionId: threadId,
  start: iso(start),
  end: end && iso(end),
  complete: end ? 1 : 0,
  tokens: 0,
  cached: 0,
  output: 0,
  ...counts,
});

const reply = (sessionId: string, time: string, input: number, cached: number, output: number) =>
  ({
    provider: "codex",
    sessionId,
    timestampMs: at(time),
    model: "gpt-test",
    totals: {
      ...EMPTY_TOTALS,
      uncachedInputTokens: input,
      cachedInputTokens: cached,
      outputTokens: output,
    },
    reportedCostUsd: null,
    speed: "standard",
    dedupeKey: `${sessionId}:${time}`,
  }) satisfies UsageRecord;

const read = (turns: readonly ContributorTurn[], records: readonly UsageRecord[][]) => {
  const activity = contributorSamples(turns, from, now, providers);
  const seen = new Set<string>();
  for (const file of records)
    activity.collect("codex", file, (record) => {
      if (seen.has(record.dedupeKey!)) return false;
      seen.add(record.dedupeKey!);
      return true;
    });
  return {
    activity,
    result: aggregateContributors(
      turns,
      activity,
      DateTime.formatIso(DateTime.makeUnsafe(from)),
      iso("12:00"),
    ),
  };
};

describe("plan contributors", () => {
  it("splits the last hour's saved replies between running chats beside finished work", () => {
    const running = turn("main", "10:00", null);
    const finished = turn("sub-worker", "11:00", "11:20", {
      tokens: 1000,
      cached: 800,
      output: 50,
    });
    const helper = turn("overview-1", "11:30", null);
    const file = [
      reply("main", "10:30", 500, 0, 10),
      reply("main", "11:30", 100, 900, 20),
      reply("sub-worker", "11:10", 100, 800, 50),
      reply("overview-1", "11:40", 10, 0, 0),
    ];
    // The moved copy of a transcript counts once.
    const { activity, result } = read([running, finished, helper], [file, file]);
    expect(activity.oldestUseful).toBe(at("09:59"));
    expect(result).toMatchObject({
      totalTokens: 510 + 1020 + 1000 + 10,
      cachedTokens: 900 + 800,
      outputTokens: 10 + 20 + 50,
    });
    expect(result.chats.map((c) => [c.threadId, c.tokens, c.cachedTokens, c.outputTokens])).toEqual(
      [
        ["main", 1530, 900, 30],
        ["sub-worker", 1000, 800, 50],
      ],
    );
    // Finished turns and helpers stay in the hour's total; only running chats are listed.
    expect(result.recent).toEqual({
      since: iso("11:00"),
      lastSampleAt: iso("11:40"),
      tokens: 1020 + 950 + 10,
      cachedTokens: 1700,
      outputTokens: 70,
      chats: [{ threadId: "main", tokens: 1020, cachedTokens: 900, outputTokens: 20 }],
    });
  });

  it("keeps the heaviest plan weight even when token order would drop it", () => {
    const cacheHeavy = Array.from({ length: 9 }, (_, index) =>
      turn(`cache-${index}`, "01:00", "02:00", { tokens: 10_000, cached: 9_900, output: 10 }),
    );
    const outputHeavy = turn("writer", "01:00", "02:00", {
      tokens: 2_000,
      cached: 0,
      output: 1_000,
    });
    const { activity, result } = read([...cacheHeavy, outputHeavy], []);
    // Nothing ran in the last hour and every count is final: no transcript lookup.
    expect(activity.oldestUseful).toBeUndefined();
    expect(result.chats).toHaveLength(9);
    expect(result.chats.at(-1)?.threadId).toBe("writer");
    expect(result.recent).toEqual({
      since: iso("11:00"),
      tokens: 0,
      cachedTokens: 0,
      outputTokens: 0,
      chats: [],
    });
  });

  it("rolls subagents into the chat they worked for, by price when every model has one", () => {
    const done = (tokens: number, output = 0) => ({ tokens, output, cached: 0 });
    const turns: ContributorTurn[] = [
      { ...turn("lead", "01:00", "02:00", done(1_000)), model: "big" },
      {
        ...turn("sub-a", "02:00", "03:00", done(2_000)),
        model: "small",
        rootId: "lead",
        rootTitle: "Lead",
      },
      // Sent by a chat on another computer: this server only knows its id.
      { ...turn("sub-far", "03:00", "04:00", done(300)), model: "big", awayParentId: "elsewhere" },
      {
        ...turn("sub-of-far", "03:00", "04:00", done(200)),
        model: "big",
        rootId: "sub-far",
        awayParentId: "elsewhere",
      },
      { ...turn("gone", "03:00", "04:00", done(4_000)), model: "small", deleted: 1 },
    ];
    const priced = (prices: Record<string, number>) =>
      aggregateContributors(
        turns,
        contributorSamples(turns, from, now, providers),
        iso("00:00"),
        iso("12:00"),
        ({ model }, mix) =>
          prices[model!] === undefined ? undefined : mix.tokens * prices[model!]!,
      ).work!;
    const work = priced({ big: 10, small: 1 });
    expect(work.total).toMatchObject({ tokens: 7_500, costUsd: 21_000 });
    expect(work.count).toBe(2);
    expect(work.items[0]).toMatchObject({
      threadId: "lead",
      tokens: 3_000,
      costUsd: 12_000,
      lastAt: iso("03:00"),
      subagentCount: 1,
      models: [
        { model: "big", tokens: 1_000 },
        { model: "small", tokens: 2_000 },
      ],
      subagents: [{ threadId: "sub-a", tokens: 2_000, models: ["small"] }],
    });
    expect(work.items[1]).toMatchObject({
      threadId: "elsewhere",
      away: true,
      title: "",
      tokens: 500,
      subagentCount: 2,
      subagents: [{ threadId: "sub-far" }, { threadId: "sub-of-far" }],
    });
    // One model without a price leaves the amounts it is part of without one.
    const partly = priced({ big: 10 });
    expect(partly.total.costUsd).toBeUndefined();
    expect(partly.items.find((item) => item.threadId === "lead")?.costUsd).toBeUndefined();
  });
});
