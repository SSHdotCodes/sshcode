import * as DateTime from "effect/DateTime";
import {
  EnvironmentId,
  ProviderDriverKind,
  type ServerProviderUsageWindow,
  ProviderInstanceId,
  ThreadId,
  type UsageContributors,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import {
  planActivity,
  planActivityKey,
  planWorkScopes,
  planPace,
  planVerdict,
  planPaceLabel,
  planPointsLabel,
} from "./usageContributors.ts";

const mac = EnvironmentId.make("mac");
const workstation = EnvironmentId.make("workstation");
const instance = ProviderInstanceId.make("codex");
const now = Date.parse("2026-12-15T00:00:00.000Z");
const since = "2026-12-11T18:30:00.000Z";
const date = "2026-12-15T00:00:00.000Z";

it("deduplicates the same login on each machine and keeps the weekly reset instant", () => {
  const window = {
    id: "week",
    kind: "weekly" as const,
    label: "Weekly",
    usedPercent: 31,
    resetsAt: "2026-12-18T18:30:00.000Z",
  };
  const account = {
    sourceKeys: ["mac:codex", "mac:codex", "workstation:codex_work"],
    environments: [
      { environmentId: workstation, label: "Second" },
      { environmentId: mac, label: "First" },
    ],
    limits: { checkedAt: date, windows: [window] },
  };
  const key = planActivityKey(account, now);
  expect(JSON.parse(key!)).toEqual({
    since,
    sources: [
      { environmentId: mac, instanceIds: ["codex"] },
      { environmentId: workstation, instanceIds: ["codex_work"] },
    ],
  });
  expect(planActivityKey({ ...account, sourceKeys: [] }, now)).toBeNull();
  const specific = {
    ...account,
    limits: { ...account.limits, windows: [{ ...window, modelIds: ["special"] }] },
  };
  expect(JSON.parse(planActivityKey(specific, now)!)).toMatchObject({ since: null });
  expect(JSON.parse(planActivityKey({ ...account, asOf: now }, now)!)).toMatchObject({
    since: null,
  });
});

it("asks for the same week again when a reading's reset is off by a moment", () => {
  const at = (resetsAt: string, more: object = {}) => {
    const window = {
      id: "week",
      kind: "weekly" as const,
      label: "Weekly",
      usedPercent: 31,
      resetsAt,
      ...more,
    };
    const account = {
      sourceKeys: ["mac:claudeAgent"],
      environments: [{ environmentId: mac, label: "Mac" }],
      limits: { checkedAt: date, windows: [window] },
    };
    return [planActivityKey(account, now), planWorkScopes(account, now)[0]?.key];
  };
  // Claude's own check names the moment, its live events the full second, Codex is a second off.
  const first = at("2026-12-18T03:59:59.982Z");
  expect(at("2026-12-18T04:00:00.000Z")).toEqual(first);
  expect(at("2026-12-18T04:00:01.000Z")).toEqual(first);
  // Another week, or a count that began again, is other work.
  expect(at("2026-12-19T04:00:00.000Z")).not.toEqual(first);
  expect(at("2026-12-18T04:00:00.000Z", { restartedAt: "2026-12-13T10:00:00.000Z" })).not.toEqual(
    first,
  );
});

const report = (amount: number, subagent: boolean): UsageContributors => ({
  readAt: date,
  totalTokens: amount,
  cachedTokens: amount / 2,
  subagentTokens: subagent ? amount : 0,
  incompleteTurns: 0,
  chats: [
    { threadId: ThreadId.make("same-id"), title: "Work", lastAt: date, tokens: amount, subagent },
  ],
});
const active = {
  ...v2ThreadShell,
  providerInstanceId: instance,
  status: "running" as const,
  activityRunStatus: "running" as const,
};
const readings = [
  { environmentId: mac, instanceIds: [instance], connected: true, result: report(100, true) },
  {
    environmentId: workstation,
    instanceIds: [instance],
    connected: true,
    result: report(300, false),
  },
];

it("merges reported totals, keeps distinct chat links, and separates current work from past turns", () => {
  const summary = planActivity({ since, readings }, [
    { environmentId: mac, source: active },
    { environmentId: mac, source: { ...active, blockedOnThreadWait: true } },
    {
      environmentId: workstation,
      source: { ...active, providerInstanceId: ProviderInstanceId.make("other") },
    },
    { environmentId: workstation, source: { ...active, activityRunStatus: "waiting" } },
    { environmentId: workstation, source: { ...active, archivedAt: active.createdAt } },
  ]);
  expect(summary.volume).toBe("400 tokens");
  expect(summary.breakdown).toBe(
    "25% from subagents · 50% cached input · 200 uncached input and output",
  );
  expect(summary.leaders.map((c) => [c.environmentId, c.share])).toEqual([
    [workstation, "75%"],
    [mac, "25%"],
  ]);
  expect(summary.running.map((c) => c.environmentId)).toEqual([mac]);
  expect(summary.note).toBeNull();
});

it("never claims disconnected work is running or that unavailable history is zero", () => {
  const summary = planActivity(
    { since: null, readings: [{ ...readings[0]!, connected: false, result: "unavailable" }] },
    [{ environmentId: mac, source: active }],
  );
  expect(summary.volume).toBeNull();
  expect(summary.liveLabel).toBe("Live activity unavailable");
  expect(summary.note).toMatch(/couldn’t report/);
  expect(summary.running).toEqual([]);
  expect(
    planActivity(
      {
        since,
        readings: [{ ...readings[0]!, result: { ...report(100, true), incompleteTurns: 1 } }],
      },
      [],
    ).note,
  ).toMatch(/incomplete/);
});

it("only shows a meaningful pace comparison for current account-wide readings", () => {
  const week = { id: "w", kind: "weekly" as const, label: "Weekly", usedPercent: 80 };
  const pace = (previous: number, latest: number) => ({
    limits: { checkedAt: date, windows: [{ ...week, recentPaceComparison: { previous, latest } }] },
  });
  expect(planPace(pace(4, 16), now)[0]).toContain("Picking up");
  expect(planPace(pace(14, 6), now)[0]).toContain("Slowing");
  expect(planPace(pace(4, 6), now)[0]).toContain("Similar pace");
  expect(planPace(pace(12, 14), now + 700_000)).toEqual([]);
  expect(planPace({ ...pace(14, 2), asOf: now }, now)).toEqual([]);
  expect(
    planPace(
      {
        limits: {
          checkedAt: date,
          windows: [
            { ...week, recentUsageFlat: true, modelIds: ["other"] },
            { ...week, recentUsageFlat: true },
          ],
        },
      },
      now,
    ),
  ).toEqual(["Weekly · No rise in at least 30 min"]);
  const steady = {
    limits: {
      checkedAt: date,
      windows: [
        { ...week, id: "session", kind: "session", label: "Session", recentUsageFlat: true },
        { ...week, recentUsageFlat: true },
      ],
    },
  } as const;
  expect(planPace(steady, now)).toEqual(["Session and Weekly · No rise in at least 30 min"]);
  expect(planPace(steady, now, false)).toEqual([]);
});

it("keeps reported work visible and identifies an unavailable computer through privacy labels", () => {
  const summary = planActivity(
    {
      since,
      readings: [
        {
          ...readings[0]!,
          result: { ...report(300, false), lastSampleAt: date, incompleteTurns: 1 },
        },
        { ...readings[1]!, connected: false, result: "unavailable", issue: "Disconnected" },
      ],
    },
    [],
    {
      now,
      account: {
        limits: { checkedAt: date, windows: [] },
        environments: [{ environmentId: workstation, label: "Workstation" }],
      },
      privateLabel: (kind, id, label) =>
        label === "Workstation" && id === workstation ? kind + " 2" : "Unknown",
    },
  );
  expect(summary.volume).toBe("300 tokens");
  expect(summary.breakdown).toBe("50% cached input · 150 uncached input and output");
  expect(summary.period).toContain("Since weekly reset · ");
  expect(summary.note).toBe("Computer 2 · Disconnected\n1 turn has incomplete counts.");
  expect(summary.explanation).toMatch(/saved replies/);
  expect(summary.leaders[0]?.environmentId).toBe(mac);
});

describe("weekly plan points", () => {
  const minutesAgo = (minutes: number) =>
    DateTime.formatIso(DateTime.makeUnsafe(now - minutes * 60_000));
  const week = {
    id: "week",
    kind: "weekly" as const,
    label: "Weekly",
    usedPercent: 40,
    resetsAt: "2026-12-18T18:30:00.000Z",
    recentPercentPerHour: 6,
  };
  const plan = (window: Partial<typeof week> & Record<string, unknown> = {}, checkedAt = date) => ({
    now,
    privateLabel: (_kind: "Computer", _id: string, label: string) => label,
    account: {
      limits: { checkedAt, windows: [{ ...week, ...window }] },
      environments: [
        { environmentId: mac, label: "Mac" },
        { environmentId: workstation, label: "Workstation" },
      ],
    },
  });
  const chat = (id: string, tokens: number, cachedTokens: number, outputTokens: number) => ({
    threadId: ThreadId.make(id),
    title: id,
    lastAt: date,
    subagent: id.startsWith("sub"),
    tokens,
    cachedTokens,
    outputTokens,
  });
  const recent = (lastSampleAt: string, ...chats: ReturnType<typeof chat>[]) => ({
    since: minutesAgo(60),
    lastSampleAt,
    tokens: chats.reduce((sum, c) => sum + c.tokens, 0),
    cachedTokens: chats.reduce((sum, c) => sum + c.cachedTokens, 0),
    outputTokens: chats.reduce((sum, c) => sum + c.outputTokens, 0),
    chats: chats.map(({ threadId, tokens, cachedTokens, outputTokens }) => ({
      threadId,
      tokens,
      cachedTokens,
      outputTokens,
    })),
  });
  // Mac: one chat plus unlisted helper work. Workstation: a cache-heavy chat and two small ones.
  const macReport: UsageContributors = {
    readAt: date,
    totalTokens: 1100,
    cachedTokens: 0,
    outputTokens: 100,
    subagentTokens: 0,
    incompleteTurns: 0,
    chats: [chat("alpha", 1000, 0, 100)],
    recent: recent(minutesAgo(2), chat("alpha", 300, 0, 50)),
  };
  const workstationReport: UsageContributors = {
    readAt: date,
    totalTokens: 10_300,
    cachedTokens: 9000,
    outputTokens: 120,
    subagentTokens: 500,
    incompleteTurns: 0,
    chats: [
      chat("bravo", 10_000, 9000, 100),
      chat("charlie", 200, 0, 20),
      chat("delta", 100, 0, 0),
    ],
    recent: {
      ...recent(minutesAgo(1), chat("sub-scout", 500, 400, 10)),
      tokens: 1000,
      cachedTokens: 800,
      outputTokens: 20,
    },
  };
  const readingsFor = (macResult: Reading["result"], workstationResult: Reading["result"]) => [
    { environmentId: mac, instanceIds: [instance], connected: true, result: macResult },
    {
      environmentId: workstation,
      instanceIds: [instance],
      connected: true,
      result: workstationResult,
    },
  ];
  type Reading = Parameters<typeof planActivity>[0]["readings"][number];
  const shells = [
    { environmentId: mac, source: { ...active, id: ThreadId.make("alpha") } },
    {
      environmentId: workstation,
      source: {
        ...active,
        id: ThreadId.make("sub-scout"),
        lineage: {
          ...active.lineage,
          parentThreadId: ThreadId.make("bravo"),
          relationshipToParent: "subagent" as const,
        },
      },
    },
  ];
  const activity = (
    readings = readingsFor(macReport, workstationReport),
    window?: Parameters<typeof plan>[0],
    checkedAt?: string,
  ) => planActivity({ since, readings }, shells, plan(window, checkedAt));

  it("splits the one measured weekly reading across every computer's chats by token mix", () => {
    const { points, running } = activity();
    // Bravo holds 88% of the tokens, mostly cached reads, but not 88% of the points.
    expect(points).toMatchObject({
      used: 40,
      perHour: 6,
      withheld: null,
      paceWithheld: null,
      otherEstimatedPoints: 1.9,
    });
    expect(points?.leaders.map((c) => [c.environmentId, c.threadId, c.estimatedPoints])).toEqual([
      [workstation, "bravo", 22],
      [mac, "alpha", 13.4],
      [workstation, "charlie", 2.7],
    ]);
    // The pace splits by the last hour's work on both computers, finished turns included.
    expect(running.map((c) => [c.threadId, c.subagent, c.estimatedPointsPerHour])).toEqual([
      ["alpha", false, 3.5],
      ["sub-scout", true, 1.3],
    ]);
  });

  it("does not use a finished chat’s fresh reply to fill a missing running chat", () => {
    const finishedOnly = { ...macReport.recent!, chats: [] };
    const staleThread = recent(minutesAgo(1), chat("different-chat", 500, 25, 10));
    for (const earlier of [finishedOnly, staleThread]) {
      const incomplete = activity(
        readingsFor({ ...macReport, recent: earlier }, workstationReport),
      );
      expect(incomplete.points).toMatchObject({
        used: 40,
        perHour: 6,
        leaders: [],
        otherEstimatedPoints: null,
        withheld: "Waiting for saved replies from running chats.",
        paceWithheld: "Waiting for saved replies from running chats.",
      });
      expect(incomplete.running.map((chat) => chat.estimatedPointsPerHour)).toEqual([
        undefined,
        undefined,
      ]);
    }
  });

  it("distinguishes an older busy computer from one still collecting replies", () => {
    const legacy = {
      ...macReport,
      totalTokens: 0,
      outputTokens: undefined,
      recent: undefined,
      chats: [],
    };
    expect(activity(readingsFor(legacy, workstationReport)).points).toMatchObject({
      withheld: "Update SSHCode on every computer to estimate chats.",
      paceWithheld: "Update SSHCode on every computer to estimate running chats.",
    });
  });

  it("withholds estimates it cannot support and keeps the measured reading", () => {
    const missing = activity(readingsFor(macReport, "unavailable"));
    expect(missing.points).toMatchObject({
      used: 40,
      leaders: [],
      otherEstimatedPoints: null,
      withheld: "Not every computer reported.",
      paceWithheld: "Not every computer reported.",
    });
    expect(missing.running.map((c) => c.estimatedPointsPerHour)).toEqual([undefined, undefined]);

    const { outputTokens: _output, recent: _recent, ...older } = workstationReport;
    expect(activity(readingsFor(macReport, older)).points).toMatchObject({
      withheld: "Update SSHCode on every computer to estimate chats.",
      paceWithheld: "Update SSHCode on every computer to estimate running chats.",
    });
    expect(activity(undefined, { usedPercent: 2 }).points?.withheld).toMatch(/Too few points/);
    // Rise counted after the reset's own day beyond what the counter shows: it restarted.
    const restarted = {
      dailyRise: [
        { day: "2026-12-11", percent: 50 },
        { day: "2026-12-13", percent: 30 },
        { day: "2026-12-14", percent: 15 },
      ],
    };
    expect(activity(undefined, restarted).points?.withheld).toMatch(/restarted mid-week/);
    expect(
      activity(undefined, { dailyRise: restarted.dailyRise.slice(0, 2) }).points?.withheld,
    ).toBeNull();

    const lagging = activity(
      readingsFor(
        { ...macReport, recent: recent(minutesAgo(20), chat("alpha", 1, 0, 0)) },
        workstationReport,
      ),
    );
    expect(lagging.points?.paceWithheld).toMatch(/Waiting for saved replies/);
    expect(lagging.points?.leaders).toHaveLength(3);

    // Limits opened without a usage scan for hours: alpha is still running, but
    // no saved reply from the last hour reached its computer. Its work since the
    // scan is missing, so splitting the week would hand it to the other chats.
    const { lastSampleAt: _last, ...unsampled } = recent(minutesAgo(0));
    const stale = readingsFor({ ...macReport, recent: unsampled }, workstationReport);
    expect(activity(stale).points).toMatchObject({
      used: 40,
      leaders: [],
      otherEstimatedPoints: null,
      withheld: "Waiting for saved replies from running chats.",
      paceWithheld: "Waiting for saved replies from running chats.",
    });
    // Nothing running there: finished turns use final counts, so the split stands.
    expect(
      planActivity({ since, readings: stale }, shells.slice(1), plan()).points?.leaders,
    ).toHaveLength(3);
    const { recentPercentPerHour: _pace, ...unmeasured } = week;
    expect(
      planActivity({ since, readings: readingsFor(macReport, workstationReport) }, shells, {
        ...plan(),
        account: { ...plan().account, limits: { checkedAt: date, windows: [unmeasured] } },
      }).points?.paceWithheld,
    ).toBe("Measuring plan pace…");
    // A flat counter is a measurement: nothing running is spending.
    expect(
      activity(undefined, { recentUsageFlat: true }).running.map((c) => c.estimatedPointsPerHour),
    ).toEqual([0, 0]);

    expect(activity(undefined, undefined, minutesAgo(20)).points).toBeNull();
    expect(
      planActivity(
        { since: null, readings: readingsFor(macReport, workstationReport) },
        shells,
        plan(),
      ).points,
    ).toBeNull();
  });
});
describe("account headlines", () => {
  const iso = (offset: number) => DateTime.formatIso(DateTime.makeUnsafe(now + offset * 3_600_000));
  const week = {
    id: "weekly",
    kind: "weekly" as const,
    label: "Weekly",
    usedPercent: 40,
    resetsAt: iso(48),
    recentPercentPerHour: 0.5,
  };
  const account = {
    driver: ProviderDriverKind.make("claudeAgent"),
    limits: { checkedAt: date, windows: [week] },
  };
  const verdict = (...windows: ServerProviderUsageWindow[]) =>
    planVerdict({ ...account, limits: { checkedAt: date, windows } }, now);

  it("leads with a scoped limit without promising that a backup account will take over", () => {
    const fable = {
      ...week,
      label: "Weekly · Fable",
      id: "fable",
      modelIds: ["fable"],
      usedPercent: 100,
    };
    const result = verdict(week, fable);
    expect(result.attention).toBe(true);
    expect(result.text).toMatch(/^Fable is out until /);
    expect(result.text).not.toContain("Ultra");
    expect(result.priority).toBeGreaterThan(verdict(week).priority);
    expect(verdict(week, { ...fable, informational: true })).toEqual(verdict(week));
  });

  it("counts on a reset the provider announced, and says when in the words of the post", () => {
    const early = (announcedResetAt: string, more: Partial<ServerProviderUsageWindow> = {}) =>
      verdict({ ...week, announcedResetAt, ...more }).text;
    expect(early(iso(5))).toMatch(/^60% unused · early reset due by \d+(:\d\d)? [AP]M/);
    // Runs out in 15 hours, long before the week ends but after the early reset.
    const fast = { recentPercentPerHour: 4 };
    expect(verdict({ ...week, ...fast }).attention).toBe(true);
    expect(verdict({ ...week, ...fast, announcedResetAt: iso(5) }).attention).toBe(false);
    expect(early(iso(5), { usedPercent: 100, limited: true })).toMatch(
      /^Weekly limit reached until the early reset due by /,
    );
    expect(early(iso(-1))).toContain("early reset due any minute");
    expect(early(iso(-4))).toBe(verdict(week).text);
  });

  it("picks the earliest shortage, then expiring allowance, then ordinary accounts", () => {
    const normal = verdict(week);
    expect(normal.text).toContain("last until");
    const expiring = verdict({ ...week, resetsAt: iso(2), recentUsageFlat: true });
    expect(expiring.text).toContain("60% unused");
    expect(expiring.priority).toBeGreaterThan(normal.priority);
    const shortage = verdict(
      { ...week, resetsAt: iso(2), recentUsageFlat: true },
      {
        ...week,
        label: "Session",
        id: "session",
        kind: "session",
        usedPercent: 80,
        recentPercentPerHour: 20,
        resetsAt: iso(3),
        windowDurationMins: 300,
      },
    );
    expect(shortage.text).toContain("Session");
    expect(shortage.text).toContain("before reset");
    expect(shortage.priority).toBeGreaterThan(expiring.priority);
    expect(shortage.attention).toBe(true);
  });

  it("names a reset a week away by its date, for its weekday is today's too", () => {
    const { recentPercentPerHour: _pace, ...unmeasured } = week;
    const day = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
    const reset = { ...unmeasured, usedPercent: 1, resetsAt: iso(7 * 24 - 1) };
    expect(verdict(reset).text).toBe(
      `Weekly resets ${day.format(Date.parse(reset.resetsAt))}. Still measuring pace.`,
    );
    expect(verdict({ ...reset, resetsAt: iso(6 * 24 - 1) }).text).toMatch(
      /\([A-Z][a-z]{2} \d.* [AP]M\)\.$/,
    );
  });

  it("names the hour a reset means when Claude's own check gives it seconds early", () => {
    const hour = 3_600_000;
    const text = (early: number) =>
      verdict({ ...week, usedPercent: 100, resetsAt: iso(48 - early / hour) }).text;
    expect(text(2_000)).toBe(text(0));
    expect(text(57)).toBe(text(0));
  });

  it("does not spend stale readings or promise a reset without a clock", () => {
    const old = { ...account, limits: { ...account.limits, checkedAt: iso(-1) } };
    expect(planVerdict(old, now).text).toContain("Last known");
    expect(planVerdict({ ...account, asOf: now }, now).text).toContain("Last known");
    expect(
      planVerdict({ ...account, limits: { ...account.limits, refreshing: true } }, now).text,
    ).toContain("Checking");
    expect(verdict({ ...week, resetsAt: iso(-1) }).text).toContain("after reset");
    expect(verdict({ ...week, resetsAt: undefined, limited: true }).text).toEqual(
      "Weekly limit reached.",
    );
    expect(verdict({ ...week, usedPercent: 100, limited: false }).text).toContain("under 1%");
    expect(
      verdict({ ...week, usedPercent: 85, recentPercentPerHour: 23, recentUsageFlat: true })
        .attention,
    ).toBe(false);
  });

  it("keeps sub-point estimates distinct from a measured flat account", () => {
    expect(planPointsLabel(0.3)).toBe("about 0.3 points");
    expect(planPointsLabel(1)).toBe("about 1 point");
    expect(planPaceLabel(5.96)).toBe("about 6 points an hour");
    expect(planPaceLabel(0)).toBe("no measured increase");
    expect(planPaceLabel(Number.NaN)).not.toContain("NaN");
  });
});
