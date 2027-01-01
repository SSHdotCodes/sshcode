import { describe, expect, it } from "vite-plus/test";

import { HEATMAP_WEEKS, buildHomeInsights, busiestHour, localDayOrdinal } from "./homeInsightsData";

const NOW = new Date(2026, 10, 20, 15, 30).getTime();

function chat(
  id: string,
  created: Date,
  options: { harness?: string; subagent?: boolean; empty?: boolean; environment?: string } = {},
) {
  return {
    id,
    environmentId: options.environment ?? "mac",
    createdAt: created.toISOString(),
    deletedAt: null,
    visibleItemCount: options.empty ? 0 : 3,
    lineage: { relationshipToParent: options.subagent ? "subagent" : null },
    harness: options.harness ?? "claude",
  } as never;
}

const harnessOf = (thread: { harness?: string }) => thread.harness ?? "claude";

describe("buildHomeInsights", () => {
  it("counts today, the week, the month and the streak from top-level chats only", () => {
    const threads = [
      chat("a", new Date(2026, 10, 20, 9)),
      chat("b", new Date(2026, 10, 20, 22), { harness: "codex" }),
      chat("c", new Date(2026, 10, 19, 23)),
      chat("d", new Date(2026, 10, 18, 1)),
      // A gap on the 17th ends the streak.
      chat("e", new Date(2026, 10, 16, 12)),
      chat("f", new Date(2026, 10, 10, 12)),
      chat("g", new Date(2026, 9, 5, 12), { harness: "codex" }),
      chat("sub", new Date(2026, 10, 20, 10), { subagent: true }),
      chat("blank", new Date(2026, 10, 20, 11), { empty: true }),
      // The same chat seen twice counts once.
      chat("a", new Date(2026, 10, 20, 9)),
    ];
    const insights = buildHomeInsights(threads, harnessOf as never, NOW);
    expect(insights.today).toBe(2);
    expect(insights.week).toEqual({ chats: 5, previous: 1 });
    expect(insights.streak).toBe(3);
    expect(insights.month.chats).toBe(6);
    expect(insights.month.previous).toBe(1);
    expect(insights.pace.current).toHaveLength(20);
    expect(insights.pace.current.at(-1)).toBe(6);
    expect(insights.pace.month).toBe("Nov");
    expect(insights.pace.previousMonth).toBe("Oct");
    expect(insights.harnesses).toEqual([
      { key: "claude", count: 5 },
      { key: "codex", count: 1 },
    ]);
    expect(insights.hours[9]).toBe(1);
    expect(insights.hours[22]).toBe(1);
    // Two chats started at noon (the 10th and the 16th).
    expect(busiestHour(insights.hours)).toBe(12);
  });

  it("lays out whole weeks ending with this one, with each day's harness mix", () => {
    const insights = buildHomeInsights(
      [
        chat("a", new Date(2026, 10, 20, 9)),
        chat("b", new Date(2026, 10, 20, 10), { harness: "codex" }),
        chat("c", new Date(2026, 10, 20, 11), { harness: "codex" }),
      ],
      harnessOf as never,
      NOW,
    );
    expect(insights.days).toHaveLength(HEATMAP_WEEKS * 7);
    // Sunday first: the 20th of November 2026 is a Friday, so Saturday is still to come.
    const today = insights.days.find((day) => day.ordinal === localDayOrdinal(NOW))!;
    expect(insights.days.indexOf(today) % 7).toBe(5);
    expect(insights.days.at(-1)!.future).toBe(true);
    expect(today.mix).toEqual([
      { key: "codex", count: 2 },
      { key: "claude", count: 1 },
    ]);
    expect(today.level).toBe(1);
    expect(insights.total).toBe(3);
    expect(insights.activeDays).toBe(1);
  });

  it("keeps a streak alive through a today without chats yet", () => {
    const insights = buildHomeInsights(
      [chat("a", new Date(2026, 10, 19, 9)), chat("b", new Date(2026, 10, 18, 9))],
      harnessOf as never,
      NOW,
    );
    expect(insights.today).toBe(0);
    expect(insights.streak).toBe(2);
  });

  it("keeps a streak when the first Sunday in January moves a week off the chart", () => {
    const saturday = new Date(2027, 0, 2, 12);
    const sunday = new Date(2027, 0, 3, 12);
    const threads = Array.from({ length: 190 }, (_, i) =>
      chat(String(i), new Date(2027, 0, 2 - i, 9), { environment: i % 2 ? "one" : "two" }),
    );
    expect(buildHomeInsights(threads, harnessOf as never, +saturday).streak).toBe(190);
    const morning = buildHomeInsights(threads, harnessOf as never, +sunday);
    expect(morning.streak).toBe(190);
    expect(morning.today).toBe(0);
    expect(morning.activeDays).toBe((HEATMAP_WEEKS - 1) * 7);
    const later = buildHomeInsights([...threads, chat("new", sunday)], harnessOf as never, +sunday);
    expect(later.streak).toBe(191);
    expect(later.total).toBe(morning.activeDays + 1);
    expect(later.month).toEqual({ chats: 3, previous: 3 });
  });
});
