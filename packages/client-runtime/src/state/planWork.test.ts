import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type ServerProviderUsageWindow,
  type UsageContributors,
  type UsageWorkItem,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { planWork } from "./planWork.ts";
import { planWorkScopes, type PlanReport } from "./usageContributors.ts";

const now = Date.parse("2026-12-23T12:00:00.000Z");
const mac = EnvironmentId.make("mac");
const tower = EnvironmentId.make("tower");
const account = ProviderInstanceId.make("antigravity");
const id = ThreadId.make;

const weekly = (over: Partial<ServerProviderUsageWindow> = {}): ServerProviderUsageWindow => ({
  id: "weekly",
  kind: "weekly",
  label: "Weekly",
  usedPercent: 60,
  windowDurationMins: 7 * 24 * 60,
  resetsAt: "2026-12-26T12:00:00.000Z",
  ...over,
});
const limits = (...windows: ServerProviderUsageWindow[]) => ({
  checkedAt: "2026-12-23T11:59:00.000Z",
  windows,
});
const used = (costUsd: number | undefined, tokens = 1_000) => ({
  tokens,
  cachedTokens: 0,
  outputTokens: 0,
  ...(costUsd === undefined ? {} : { costUsd }),
});
const item = (
  threadId: string,
  cost: number | undefined,
  over: Partial<UsageWorkItem> = {},
): UsageWorkItem => ({
  threadId: id(threadId),
  title: threadId,
  ...used(cost),
  lastAt: "2026-12-23T10:00:00.000Z",
  models: [{ model: "gemini-4-neon", ...used(cost) }],
  subagentCount: 0,
  subagents: [],
  ...over,
});
const report = (
  environmentId: EnvironmentId,
  total: number | undefined,
  items: readonly UsageWorkItem[],
  count = items.length,
): PlanReport => ({
  environmentId,
  instanceIds: [account],
  connected: true,
  result: {
    work: { total: used(total), count, items },
  } as unknown as UsageContributors,
});
const shell = (environmentId: EnvironmentId, threadId: string, title: string, root?: string) =>
  ({
    environmentId,
    source: {
      id: id(threadId),
      title,
      lineage: {
        rootThreadId: id(root ?? threadId),
        parentThreadId: root ? id(root) : null,
        relationshipToParent: root ? "subagent" : null,
      },
    },
  }) as Parameters<typeof planWork>[2][number];
const run = (
  readings: readonly PlanReport[],
  threads: Parameters<typeof planWork>[2] = [],
  window: ServerProviderUsageWindow | null = weekly(),
) =>
  planWork({ window }, { readings }, threads, {
    account: { limits: limits(...(window ? [window] : [])) },
    now,
  });

describe("planWork", () => {
  it("splits the limit's own reading by price, with the rest named", () => {
    const work = run([report(mac, 100, [item("lead", 60), item("small", 30)], 5)]);
    expect(work.ofLimit).toBe(true);
    expect(work.rows.map(({ title, value }) => [title, value])).toEqual([
      ["lead", "36%"],
      ["small", "18%"],
    ]);
    expect(work.rest).toEqual({ label: "3 smaller chats and deleted ones", value: "6%" });
  });

  it("counts subagents on another computer under the chat that sent them", () => {
    const away = item("mac-subagent", 40, {
      away: true,
      title: "",
      subagentCount: 2,
      subagents: [
        {
          threadId: id("tower-1"),
          title: "Far work",
          ...used(40),
          lastAt: "2026-12-23T11:00:00.000Z",
          models: ["gemini-4-neon"],
        },
      ],
    });
    const work = run(
      [report(mac, 20, [item("lead", 20, { subagentCount: 1 })]), report(tower, 40, [away])],
      // The chat that sent it is a subagent itself; the user knows the chat above it.
      [shell(mac, "lead", "Lead"), shell(mac, "mac-subagent", "Child", "lead")],
    );
    expect(work.rows).toHaveLength(1);
    expect(work.rows[0]).toMatchObject({
      environmentId: mac,
      threadId: "lead",
      title: "Lead",
      value: "60%",
      subagentCount: 3,
      subagents: [{ environmentId: tower, threadId: "tower-1", value: "40%" }],
    });
  });

  it("counts a subagent's own subagents on another computer under the chat, also once it finished", () => {
    const sent = (threadId: string, cost: number) => ({
      threadId: id(threadId),
      title: threadId,
      ...used(cost),
      lastAt: "2026-12-23T11:00:00.000Z",
      models: [],
    });
    const away = (lead: string, subagent: string, cost: number) =>
      item(lead, cost, {
        away: true,
        title: "",
        subagentCount: 1,
        subagents: [sent(subagent, cost)],
      });
    const placed = (readings: readonly PlanReport[], threads?: Parameters<typeof planWork>[2]) =>
      run(readings, threads).rows.map(({ threadId, title, value, subagents }) => [
        threadId,
        title,
        value,
        subagents.map((subagent) => subagent.threadId),
      ]);
    const lead = item("lead", 20, {
      title: "Lead",
      subagentCount: 1,
      subagents: [sent("mac-subagent", 5)],
    });
    // The chat list no longer has the finished subagent in between.
    expect(
      placed(
        [report(mac, 20, [lead]), report(tower, 40, [away("mac-subagent", "tower-1", 40)])],
        [shell(mac, "lead", "Lead")],
      ),
    ).toEqual([["lead", "Lead", "60%", ["tower-1", "mac-subagent"]]]);
    // From the Mac to the tower and back again.
    const there = [
      report(mac, 50, [item("lead", 20, { title: "Lead" }), away("tower-1", "mac-2", 30)]),
      report(tower, 10, [away("lead", "tower-1", 10)]),
    ];
    const all = [["lead", "Lead", "60%", ["mac-2", "tower-1"]]];
    expect(placed(there)).toEqual(all);
    const running = shell(tower, "tower-1", "Far work", "lead");
    const { lineage } = running.source;
    expect(
      placed(there, [
        shell(mac, "lead", "Lead"),
        // The computer it runs on knows the chat above it only as its parent.
        {
          ...running,
          source: {
            ...running.source,
            lineage: { ...lineage, rootThreadId: id("tower-1"), parentEnvironmentId: mac },
          },
        },
      ]),
    ).toEqual(all);
  });

  it("shares by token mix when a model has no price", () => {
    const work = run([
      report(mac, undefined, [
        item("priced", 500, { ...used(500, 1_000) }),
        item("unpriced", undefined, { ...used(undefined, 3_000) }),
      ]),
    ]);
    // The recorded total here is 1,000 tokens, so only the order is meaningful.
    expect(work.rows.map(({ title }) => title)).toEqual(["unpriced", "priced"]);
  });

  it("shows shares of the work it can see while a computer is missing", () => {
    const work = run([
      report(mac, 100, [item("lead", 100)]),
      { environmentId: tower, instanceIds: [account], connected: false, result: "unavailable" },
    ]);
    expect(work.ofLimit).toBe(false);
    expect(work.rows[0]?.value).toBe("100%");
    expect(work.note).toContain("Not every computer reported");
  });

  it("lists each day since the reset, and leaves out use before it on the first", () => {
    const window = weekly({
      usedPercent: 12,
      dailyRise: [
        { day: "2026-12-19", percent: 9 },
        { day: "2026-12-21", percent: 7 },
        { day: "2026-12-23", percent: 3 },
      ],
    });
    const { days } = run([report(mac, 1, [item("lead", 1)])], [], window);
    expect(days.map(({ percent }) => percent)).toEqual([2, 0, 7, 0, 3]);
    expect(days.at(-1)?.day).toBe("2026-12-23");
  });

  it("lists the day clocks go forward, also when the week began just before its midnight", async () => {
    vi.stubEnv("TZ", "America/New_York");
    vi.resetModules();
    try {
      // The module's formatters take the zone when it loads.
      const { planWork: inNewYork } = await import("./planWork.ts");
      const window = weekly({
        usedPercent: 12,
        resetsAt: "2026-03-15T00:30:00-04:00",
        dailyRise: [{ day: "2026-03-08", percent: 9 }],
      });
      const { days } = inNewYork(
        { window },
        { readings: [report(mac, 1, [item("lead", 1)])] },
        [],
        { account: { limits: limits(window) }, now: Date.parse("2026-03-11T12:00:00-04:00") },
      );
      expect(days.map(({ day }) => day)).toEqual([
        "2026-03-07",
        "2026-03-08",
        "2026-03-09",
        "2026-03-10",
        "2026-03-11",
      ]);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("names the days right after the device travelled", () => {
    vi.stubEnv("TZ", "Pacific/Kiritimati");
    try {
      const window = weekly({
        usedPercent: 4,
        dailyRise: [
          { day: "2026-12-22", percent: 3 },
          { day: "2026-12-23", percent: 1 },
        ],
      });
      const { days } = run([report(mac, 1, [item("lead", 1)])], [], window);
      // It is already the 24th there.
      expect(days.slice(-3).map(({ day, label }) => [day, label])).toEqual([
        ["2026-12-22", "Tue"],
        ["2026-12-23", "Wed"],
        ["2026-12-24", "Thu"],
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("shows the days before counting began as one, so the bars add up to the limit", () => {
    const daysOf = (...dailyRise: { day: string; percent: number }[]) =>
      run([report(mac, 1, [item("lead", 1)])], [], weekly({ usedPercent: 66, dailyRise })).days.map(
        ({ label, percent }) => [label, percent],
      );
    expect(daysOf({ day: "2026-12-22", percent: 3 }, { day: "2026-12-23", percent: 1 })).toEqual([
      ["Sat–Mon", 62],
      ["Tue", 3],
      ["Wed", 1],
    ]);
    // Counted last week too: what is missing fell in a gap no day can be named for.
    expect(
      daysOf({ day: "2026-12-10", percent: 9 }, { day: "2026-12-22", percent: 3 }).map(
        ([, percent]) => percent,
      ),
    ).toEqual([0, 0, 0, 3, 0]);
    expect(daysOf({ day: "2026-12-10", percent: 9 })).toEqual([]);
  });

  it("says a running chat is still to be counted instead of that nothing worked", () => {
    const lead = shell(mac, "lead", "Lead");
    const running = {
      ...lead,
      source: { ...lead.source, providerInstanceId: account, status: "running" },
    } as typeof lead;
    expect(run([report(mac, 0, [])], [running]).empty).toContain("running chat shows here");
    expect(run([report(mac, 0, [])], [lead]).empty).toContain("recorded since the reset");
    expect(run([report(mac, 0, [])], [lead], null).empty).toContain("in the last 7 days");
  });
});

describe("planWorkScopes", () => {
  const plan = (...windows: ServerProviderUsageWindow[]) => ({
    sourceKeys: ["mac:antigravity"],
    environments: [{ environmentId: mac, label: "Mac" }],
    limits: limits(...windows),
  });
  const scopes = (...windows: ServerProviderUsageWindow[]) =>
    planWorkScopes(plan(...windows) as Parameters<typeof planWorkScopes>[0], now).map(
      ({ key, label }) => ({ label, ...JSON.parse(key) }),
    );

  it("uses the plan's one weekly limit, from a restart when it had one", () => {
    expect(
      scopes(
        weekly({ restartedAt: "2026-12-21T08:00:00.000Z" }),
        weekly({ id: "fable", label: "Weekly · Fable", modelIds: ["fable"] }),
      ),
    ).toEqual([expect.objectContaining({ label: null, since: "2026-12-21T08:00:00.000Z" })]);
  });

  it("lists each model family on its own when the plan has no common limit", () => {
    expect(
      scopes(
        weekly({ id: "a", label: "Claude & GPT · Weekly", usedPercent: 7, modelIds: ["opus"] }),
        weekly({ id: "b", label: "Gemini · Weekly", modelIds: ["gemini-4-neon"] }),
        weekly({ id: "c", label: "Idle · Weekly", usedPercent: 0, modelIds: ["idle"] }),
      ),
    ).toEqual([
      expect.objectContaining({ label: "Gemini", modelIds: ["gemini-4-neon"] }),
      expect.objectContaining({ label: "Claude & GPT", modelIds: ["opus"] }),
    ]);
  });

  it("falls back to the last seven days", () => {
    expect(scopes()).toEqual([expect.objectContaining({ label: null, since: null })]);
  });
});
