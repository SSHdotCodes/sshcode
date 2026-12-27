import type { WrappedReport } from "@t3tools/client-runtime/wrapped/report";
import { describe, expect, it } from "vite-plus/test";

import {
  LOOKS,
  type Rgb,
  shortNumber,
  wrappedClimbers,
  wrappedSlides,
  wrappedTotals,
} from "@t3tools/client-runtime/wrapped/story";
import { YearScene } from "./yearScene";

const dayOf = (date: string, turns: number, subagents = 0) => ({
  date,
  prompts: Math.ceil(turns / 3),
  turns,
  subagents,
  tokens: turns * 1_000_000,
  peak: Math.min(turns, 4),
});
const daily = [
  dayOf("2026-12-20", 10),
  dayOf("2026-12-21", 40, 12),
  dayOf("2026-12-22", 0),
  dayOf("2026-12-23", 90, 5),
  dayOf("2026-12-24", 20),
];
const model = (name: string, turns: number) => ({
  model: name.toLowerCase().replaceAll(" ", "-"),
  name,
  provider: "claudeAgent",
  turns,
  subagents: 0,
  tokens: 0,
  share: 0,
});
const report = {
  year: 2026,
  from: "2026-12-20",
  to: "2026-12-24",
  spanDays: 5,
  activeDays: 4,
  prompts: 55,
  fromPhone: 12,
  turns: 160,
  chats: 9,
  subagents: 17,
  tokens: 160_000_000,
  outputTokens: 2_400_000,
  agentHours: 200,
  daily,
  busiest: { date: "2026-12-23", turns: 90, subagents: 5, prompts: 30 },
  peak: { agents: 4, at: "2026-12-23T12:00:00.000Z" },
  longest: { hours: 2.44, at: "2026-12-21T12:00:00.000Z", model: "opus", name: "Opus" },
  hours: Array.from({ length: 24 }, (_, hour) => (hour === 14 ? 55 : 0)),
  nightShare: 0,
  topHour: 14,
  models: [model("Opus", 100), model("Sol", 60)],
  subagentModels: [],
  computers: [],
  streak: null,
} as unknown as WrappedReport;
const byId = (from: WrappedReport) =>
  new Map(wrappedSlides(from).map((slide) => [slide.id, slide]));

describe("the slides of a year", () => {
  it("tells the year's numbers in order, with the totals last", () => {
    const slides = wrappedSlides(report);
    expect(slides.map((slide) => slide.id)).toEqual([
      "open",
      "turns",
      "busiest",
      "subagents",
      "tokens",
      "together",
      "messages",
      "models",
      "hours",
      "end",
    ]);
    const slide = byId(report);
    expect(slide.get("open")?.below).toBe(
      "December 20 to December 24. Every peak is a day you worked.",
    );
    expect(slide.get("busiest")).toMatchObject({
      digits: "Dec 23",
      below: "90 turns on one Wednesday.",
      note: "30 messages from you, 5 subagents started",
    });
    expect(slide.get("subagents")?.below).toBe(
      "Every tree stands for one. December 21 planted the most: 12.",
    );
    expect(slide.get("messages")?.below).toBe(
      "Most of them around 2 PM. Every star is one, at the hour you sent it.",
    );
    expect(slide.get("hours")).toMatchObject({
      below: "That is 8 days of work in 5 days.",
      note: "The longest turn ran 2.4 hours: Opus, December 21",
    });
  });

  it("names the night only when much was written in it", () => {
    const night = byId({ ...report, nightShare: 0.44, prompts: 12_773 }).get("messages");
    expect(night?.below).toBe(
      "44% of them between 10 PM and 5 AM. Every star is ten, at the hour you sent them.",
    );
  });

  it("leaves out what a small year has nothing for", () => {
    const small = {
      ...report,
      subagents: 0,
      tokens: 0,
      agentHours: 0.4,
      peak: { agents: 1, at: "2026-12-23T12:00:00.000Z" },
      longest: null,
      models: [model("Opus", 160)],
      daily: daily.slice(0, 1),
      busiest: null,
    } as WrappedReport;
    expect(wrappedSlides(small).map((slide) => slide.id)).toEqual([
      "open",
      "turns",
      "messages",
      "end",
    ]);
    expect(wrappedTotals({ ...small, prompts: 1 })).toEqual([
      { label: "turns", value: "160" },
      { label: "message", value: "1" },
    ]);
  });

  it("gives the most used model the highest summit, all inside the picture", () => {
    const climbers = wrappedClimbers(report);
    expect(climbers.map((climber) => climber.name)).toEqual(["Opus", "Sol"]);
    expect(climbers[0]?.summit.height).toBe(1);
    expect(climbers[1]!.summit.height).toBeLessThan(1);
    for (const { summit } of climbers) {
      expect(summit.x).toBeGreaterThan(0);
      expect(summit.x).toBeLessThan(1);
    }
  });

  it.each([1, 3, 5])("keeps model names apart and in frame with %i summits", (count) => {
    const models = Array.from({ length: count }, (_, i) => model(`Model ${i}`, 10));
    const climbers = wrappedClimbers({ ...report, models });
    let right = 0;
    for (const { summit, labelWidth } of climbers) {
      expect(labelWidth).toBeGreaterThan(0);
      expect(summit.x - labelWidth / 2).toBeGreaterThan(right);
      right = summit.x + labelWidth / 2;
    }
    expect(right).toBeLessThanOrEqual(1);
  });

  it("shortens only numbers nobody reads out", () => {
    expect(
      [999, 8410, 2_400_000, 611_000_000, 155_100_000_000, 1_420_000_000_000].map(shortNumber),
    ).toEqual(["999", "8,410", "2.4 M", "611 M", "155 B", "1.4 T"]);
  });
});

describe("the mountains", () => {
  const scene = new YearScene(daily, report.hours);
  scene.resize(300, 200);
  const view = { ...byId(report).get("turns")!.view, day: 2, dayWidth: 50 };
  const isRock = (x: number, y: number) => {
    const at = (y * 300 + x) * 4;
    const color = [...scene.pixels.subarray(at, at + 3)];
    return LOOKS.day.rock.some((rock: Rgb) => rock.every((part, index) => part === color[index]));
  };
  const summit = (day: number) => {
    const x = 150 + (day - 2) * 50;
    for (let y = 0; y < 200; y++) if (isRock(x, y)) return y;
    return 200;
  };

  it("stand higher on a busier day", () => {
    scene.draw(LOOKS.day, view, 0);
    expect(summit(3)).toBeLessThan(summit(1));
    expect(summit(1)).toBeLessThan(summit(0));
    expect(summit(0)).toBeLessThan(200);
  });

  it("are drawn the same every time", () => {
    scene.draw(LOOKS.night, view, 0);
    const first = scene.pixels.slice();
    scene.draw(LOOKS.day, view, 0);
    scene.draw(LOOKS.night, view, 0);
    expect(Buffer.compare(Buffer.from(first), Buffer.from(scene.pixels))).toBe(0);
  });

  it("say how much of a number they would hide", () => {
    const stencil = { mask: new Uint8Array(400).fill(1), width: 20, height: 20 };
    expect(scene.hidden(stencil, 0.63, 0.2, view)).toBe(0);
    expect(scene.hidden(stencil, 0.63, 0.78, view)).toBe(1);
  });
});
