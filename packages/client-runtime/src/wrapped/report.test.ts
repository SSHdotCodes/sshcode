import { EnvironmentId, type WrappedYear } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { wrappedReport, type WrappedPart } from "./report.ts";

const day = (date: string, prompts: number, turns = 0, subagents = 0, tokens = 0, peak = 0) => ({
  date,
  prompts,
  turns,
  subagents,
  tokens,
  peak,
});

const part = (label: string, year: Partial<WrappedYear> = {}): WrappedPart => ({
  environmentId: EnvironmentId.make(label),
  label,
  os: "darwin",
  year: {
    year: 2026,
    timeZone: "UTC",
    firstDay: year.days?.[0]?.date ?? null,
    days: [],
    hours: Array.from({ length: 24 }, () => 0),
    fromPhone: 0,
    chats: 0,
    models: [],
    outputTokens: 0,
    agentHours: 0,
    peak: null,
    longest: null,
    ...year,
  },
});

const christmas = Date.parse("2026-12-25T12:00:00Z");
const hours = (counts: Record<number, number>) =>
  Array.from({ length: 24 }, (_, hour) => counts[hour] ?? 0);

describe("wrappedReport", () => {
  it("tells an empty year, and no computer at all", () => {
    for (const parts of [[], [part("Mac")]]) {
      const report = wrappedReport(parts, christmas);
      expect(report).toMatchObject({
        year: 2026,
        from: "2026-12-25",
        to: "2026-12-25",
        spanDays: 0,
        activeDays: 0,
        prompts: 0,
        daily: [],
        busiest: null,
        peak: null,
        longest: null,
        streak: null,
        nightShare: 0,
        models: [],
      });
      expect(report.hours).toHaveLength(24);
    }
  });

  it("tells a year of one day", () => {
    const report = wrappedReport(
      [part("Mac", { days: [day("2026-12-25", 2, 3, 1, 10, 2)], hours: hours({ 23: 1, 9: 1 }) })],
      christmas,
    );
    expect(report).toMatchObject({
      from: "2026-12-25",
      to: "2026-12-25",
      spanDays: 1,
      activeDays: 1,
      busiest: { date: "2026-12-25", turns: 3, subagents: 1, prompts: 2 },
      streak: { days: 1, from: "2026-12-25", to: "2026-12-25" },
      nightShare: 0.5,
      topHour: 9,
    });
  });

  it("fills a gap with zeros, goes on to today and breaks the streak", () => {
    const report = wrappedReport(
      [
        part("Mac", {
          days: [
            day("2026-12-18", 1, 5),
            day("2026-12-19", 1, 9),
            day("2026-12-20", 0, 9),
            day("2026-12-22", 3, 1),
          ],
        }),
      ],
      christmas,
    );
    expect(report.daily.map(({ date, turns }) => [date.slice(8), turns])).toEqual([
      ["18", 5],
      ["19", 9],
      ["20", 9],
      ["21", 0],
      ["22", 1],
      ["23", 0],
      ["24", 0],
      ["25", 0],
    ]);
    expect(report.spanDays).toBe(8);
    expect(report.activeDays).toBe(4);
    // As many turns as the day after, but the person wrote on this one.
    expect(report.busiest?.date).toBe("2026-12-19");
    expect(report.streak).toEqual({ days: 2, from: "2026-12-18", to: "2026-12-19" });
  });

  it("holds all 366 days of a leap year, and stops at its end", () => {
    const report = wrappedReport(
      [part("Mac", { year: 2028, days: [day("2028-01-01", 1), day("2028-12-31", 1)] })],
      Date.parse("2029-01-20T00:00:00Z"),
    );
    expect(report.daily).toHaveLength(366);
    expect(report.to).toBe("2028-12-31");
    expect(report.daily.map(({ date }) => date)).toContain("2028-02-29");
  });

  it("puts two computers together", () => {
    const start = Date.parse("2026-12-24T23:50:00Z") / 1000;
    const report = wrappedReport(
      [
        part("Mac", {
          days: [day("2026-12-24", 4, 10, 2, 100, 3)],
          hours: hours({ 10: 4 }),
          fromPhone: 1,
          chats: 2,
          agentHours: 5,
          outputTokens: 7,
          peak: { agents: 3, at: "2026-12-24T09:00:00.000Z" },
          longest: { hours: 2, at: "2026-12-24T09:00:00.000Z", model: "gpt-6.1-sol" },
          spans: { from: start - 7200, steps: "0UUU60DDD7140UU1200DD" },
        }),
        part("Tower", {
          days: [day("2026-12-24", 1, 20, 0, 50, 2), day("2026-12-25", 1, 10, 1, 50, 2)],
          hours: hours({ 10: 1, 11: 1 }),
          chats: 1,
          agentHours: 1,
          outputTokens: 1,
          peak: { agents: 2, at: "2026-12-24T23:55:00.000Z" },
          longest: { hours: 3, at: "2026-12-25T01:00:00.000Z", model: "claude-opus-5-5" },
          spans: { from: start + 300, steps: "0UU600DD" },
        }),
      ],
      christmas,
    );
    expect(report).toMatchObject({
      prompts: 6,
      fromPhone: 1,
      chats: 3,
      turns: 40,
      subagents: 3,
      tokens: 200,
      outputTokens: 8,
      agentHours: 6,
      // Neither computer alone had four, and 3 + 2 never happened at once.
      peak: { agents: 4, at: "2026-12-24T23:55:00.000Z" },
      longest: { hours: 3, model: "claude-opus-5-5", name: "Claude Opus 5.5" },
      topHour: 10,
    });
    expect(report.daily.map(({ peak }) => peak)).toEqual([4, 4]);
    expect(report.computers.map(({ label, turns, share }) => [label, turns, share])).toEqual([
      ["Tower", 30, 0.75],
      ["Mac", 10, 0.25],
    ]);
  });

  it("names models as the app does and counts one model once, whoever ran it", () => {
    const use = (model: string, provider: string, turns: number, subagents: number) => ({
      model,
      provider,
      turns,
      subagents,
      tokens: turns,
    });
    const report = wrappedReport(
      [
        part("Mac", {
          models: [
            use("gpt-6.1-sol", "codex", 6, 0),
            use("claude-opus-5-5", "claudeAgent", 5, 3),
            use("qwen4-max(openai)", "acpRegistry:qwen-code", 1, 0),
          ],
        }),
        part("Tower", {
          models: [
            use("gpt-6.1-sol", "codex", 1, 0),
            use("anthropic/claude-opus-5-5", "opencode", 3, 0),
            use("opencode-go/qwen4-max", "opencode", 0, 1),
          ],
        }),
      ],
      christmas,
      (provider, model) =>
        provider === "codex" && model === "gpt-6.1-sol" ? "GPT-6.1 Sol" : undefined,
    );
    expect(report.models.map(({ name, provider, turns }) => [name, provider, turns])).toEqual([
      ["Claude Opus 5.5", "claudeAgent", 8],
      ["GPT-6.1 Sol", "codex", 7],
      ["Qwen4 Max", "acpRegistry:qwen-code", 1],
    ]);
    expect(report.models[0]!.share).toBe(0.5);
    expect(
      report.subagentModels.map(({ name, subagents, share }) => [name, subagents, share]),
    ).toEqual([
      ["Claude Opus 5.5", 3, 0.75],
      ["Qwen4 Max", 1, 0.25],
    ]);
  });
});
