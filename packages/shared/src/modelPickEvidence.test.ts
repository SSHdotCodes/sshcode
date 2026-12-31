// @effect-diagnostics globalDate:off -- Fixed instants keep the fixtures the same in every zone.
import type { ServerProvider, SubagentRankingsSnapshot } from "@t3tools/contracts";
import type { ModelBenchmarkTable } from "./modelBenchmarks.ts";
import { pickBestModels } from "./modelPicks.ts";
import type { ModelTotals } from "./usageMerge.ts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildModelPicks,
  dayAt,
  describePick,
  describePlan,
  effortOfSelection,
  gradesFromSnapshots,
  limitsFromProviders,
  modelPickGuidance,
  pickBarShare,
  pickRank,
  pickRule,
  pickRouteIcon,
  picksBasis,
  pickValueText,
  editablePlanPrices,
  planPriceRows,
  plansFromProviders,
  routesFromCatalog,
  routesFromGrades,
  routesFromUsage,
} from "./modelPickEvidence.ts";

const NOW = Date.UTC(2026, 10, 10, 12);

// Invented models throughout: nothing here may depend on a real model's name.
const benchmarks: ModelBenchmarkTable = {
  asOf: "2026-11-10",
  metrics: { index: { label: "Index", version: "2", publisher: "Lab" } },
  models: [
    {
      id: "apex-2",
      label: "Apex 2",
      scores: { index: 80 },
      outputTokensPerSecond: 50,
      price: { inputPerMTok: 8, outputPerMTok: 40 },
    },
    {
      id: "solid-1",
      label: "Solid 1",
      scores: { index: 74 },
      outputTokensPerSecond: 90,
      price: { inputPerMTok: 2, outputPerMTok: 10 },
    },
    { id: "home-flash", label: "Home Flash", scores: { index: 66 } },
  ],
};

const model = (
  name: string,
  costUsd: number,
  outputTokens: number,
  overrides: Partial<ModelTotals> = {},
): ModelTotals => ({
  model: name,
  provider: "codex",
  instanceId: "codex",
  costUsd,
  totalTokens: outputTokens * 40,
  tokens: {
    uncachedInputTokens: outputTokens,
    cachedInputTokens: outputTokens * 38,
    cacheCreationTokens: 0,
    outputTokens,
    reasoningTokens: 0,
  },
  records: 400,
  unpricedRecords: 0,
  unpricedTokens: 0,
  costShare: 0,
  tokenShare: 0,
  ...overrides,
});

const label = (kind: string) => ({ codex: "Codex", opencode: "OpenCode" })[kind] ?? kind;

const provider = (instanceId: string, overrides: Record<string, unknown> = {}) =>
  ({
    instanceId,
    driver: "codex",
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "unknown" },
    models: [{ slug: "apex-2", name: "Apex Two", isCustom: false, capabilities: null }],
    ...overrides,
  }) as unknown as ServerProvider;

describe("routes", () => {
  it("builds one route per used model with its catalog name and price standing", () => {
    const routes = routesFromUsage(
      [model("apex-2", 400, 4_000_000), model("mystery", 0, 1_000_000, { unpricedRecords: 400 })],
      [provider("codex", { displayName: "Codex" })],
      label,
    );
    expect(routes[0]).toMatchObject({
      model: "apex-2",
      modelLabel: "Apex Two",
      routeLabel: "Codex",
      provider: "usage:codex",
      local: false,
      costKnown: true,
      responses: 400,
    });
    expect(routes[1]!.costKnown).toBe(false);
    expect(pickRouteIcon(routes[0]!)).toEqual({ usage: "codex" });
  });

  it("prorates a partial day", () => {
    const [route] = routesFromUsage([model("apex-2", 100, 1_000_000)], [], label, 0.25);
    expect(route!.costUsd).toBe(25);
    expect(route!.tokens.outputTokens).toBe(250_000);
  });

  it("adds graded models the usage window missed, on instances that still run", () => {
    const usage = routesFromUsage([model("apex-2", 400, 4_000_000)], [], label);
    const grades = [
      { instanceId: "codex", model: "apex-2", runs: 5, rated: 5, average: 9, completed: 5 },
      { instanceId: "codex", model: "solid-1", runs: 3, rated: 3, average: 8, completed: 3 },
      { instanceId: "gone", model: "solid-1", runs: 3, rated: 3, average: 8, completed: 3 },
      { instanceId: "off", model: "solid-1", runs: 3, rated: 3, average: 8, completed: 3 },
    ];
    const routes = routesFromGrades(
      grades,
      [provider("codex", { displayName: "Codex" }), provider("off", { enabled: false })],
      usage,
    );
    expect(routes).toHaveLength(1);
    expect(routes[0]).toMatchObject({
      model: "solid-1",
      instanceId: "codex",
      routeLabel: "Codex",
      provider: "driver:codex",
      costKnown: false,
      responses: 0,
    });
    expect(pickRouteIcon(routes[0]!)).toEqual({ driver: "codex" });
  });
});

describe("providers that cannot run work", () => {
  const broken: ReadonlyArray<readonly [string, Record<string, unknown>]> = [
    ["off", { enabled: false }],
    ["missing", { installed: false }],
    ["unavailable", { availability: "unavailable" }],
    ["signed-out", { auth: { status: "unauthenticated" } }],
    ["failing", { status: "error" }],
    // Its own check passes, but its last run ended signed out or out of credit
    // and nothing has worked since, however long ago that was.
    [
      "signed-out-run",
      {
        recentFailure: {
          kind: "authentication_error",
          message: "Signed out. Sign in again.",
          occurredAt: "2026-11-01T10:00:00.000Z",
          resetAt: "2026-11-01T11:00:00.000Z",
        },
      },
    ],
    [
      "out-of-credit",
      {
        recentFailure: {
          kind: "billing_error",
          outOfCredit: true,
          message: "Budget exhausted.",
          occurredAt: "2026-11-01T10:00:00.000Z",
        },
      },
    ],
  ];
  const models = [{ slug: "solid-1", name: "Solid", isCustom: false, capabilities: null }];
  const providers = [
    provider("codex", { models }),
    // A warning alone (not checked yet, sign-in unverified) still takes work.
    provider("unsure", { models, status: "warning" }),
    // So does one at its usage limit or with a passing provider error: neither
    // says anything lasting about the account.
    provider("limited", {
      models,
      recentFailure: {
        kind: "usage_limit",
        message: "You've hit your limit.",
        occurredAt: "2026-11-01T10:00:00.000Z",
        resetAt: "2999-01-01T00:00:00.000Z",
      },
    }),
    ...broken.map(([instanceId, overrides]) => provider(instanceId, { models, ...overrides })),
  ];
  const everywhere = ["codex", "unsure", "limited", ...broken.map(([instanceId]) => instanceId)];

  it("are no pick from the catalog", () => {
    expect(routesFromCatalog(providers, [], benchmarks).map((route) => route.instanceId)).toEqual([
      "codex",
      "unsure",
      "limited",
    ]);
  });

  it("are no pick from past usage, though usage outside the app still counts", () => {
    // Read from the provider's own logs: no app instance to check.
    const outside = model("solid-1", 10, 1_000_000);
    delete (outside as { instanceId?: string }).instanceId;
    const used = [
      ...everywhere.map((instanceId) => model("solid-1", 10, 1_000_000, { instanceId })),
      outside,
    ];
    expect(routesFromUsage(used, providers, label).map((route) => route.instanceId)).toEqual([
      "codex",
      "unsure",
      "limited",
      undefined,
    ]);
  });

  it("are no pick from graded subagent runs", () => {
    const grades = everywhere.map((instanceId) => ({
      instanceId,
      model: "solid-1",
      runs: 3,
      rated: 3,
      average: 8,
      completed: 3,
    }));
    expect(routesFromGrades(grades, providers, []).map((route) => route.instanceId)).toEqual([
      "codex",
      "unsure",
      "limited",
    ]);
  });
});

describe("catalog", () => {
  it("adds benchmarked models from connected providers, most likely route first", () => {
    const models = (...slugs: string[]) =>
      slugs.map((slug) => ({
        slug,
        name: slug.toUpperCase(),
        isCustom: false,
        capabilities: null,
      }));
    const usage = routesFromUsage([model("apex-2", 400, 4_000_000)], [], label);
    const routes = routesFromCatalog(
      [
        provider("metered", { models: models("solid-1", "unknown-model") }),
        provider("codex", {
          models: [...models("apex-2", "solid-1"), { ...models("apex-2-old")[0], isLegacy: true }],
          usageLimits: {
            checkedAt: "x",
            windows: [{ id: "w", kind: "weekly", label: "W", usedPercent: 1 }],
          },
        }),
        provider("off", { enabled: false, models: models("solid-1") }),
        provider("missing", { installed: false, models: models("solid-1") }),
        // An aggregator lists everything; that is not the same as being able to run it.
        provider("aggregator", {
          models: Array.from({ length: 80 }, (_, index) => models(`solid-1-v${index}`)[0]),
        }),
      ],
      usage,
      benchmarks,
    );
    expect(routes.map((route) => [route.instanceId, route.model, route.local])).toEqual([
      ["codex", "solid-1", false],
      ["metered", "solid-1", false],
    ]);
    expect(routes[0]).toMatchObject({ modelLabel: "SOLID-1", provider: "driver:codex" });
    expect(routes[0]).not.toHaveProperty("order");
  });
});

describe("evidence", () => {
  it("reads grades only from snapshots that carry figures", () => {
    const snapshot = {
      models: [
        {
          instanceId: "codex",
          model: "apex-2",
          family: "apex",
          yourRuns: "",
          byKind: [],
          stats: { runs: 4, rated: 3, average: 8.5, completed: 4 },
        },
        { instanceId: "codex", model: "old-server", family: "x", yourRuns: "", byKind: [] },
        {
          instanceId: "codex",
          model: "ungraded",
          family: "x",
          yourRuns: "",
          byKind: [],
          stats: { runs: 2, rated: 0, completed: 2 },
        },
      ],
      thumbs: [],
    } as unknown as SubagentRankingsSnapshot;
    expect(gradesFromSnapshots([snapshot, null])).toEqual([
      { instanceId: "codex", model: "apex-2", runs: 4, rated: 3, average: 8.5, completed: 4 },
      { instanceId: "codex", model: "ungraded", runs: 2, rated: 0, completed: 2 },
    ]);
  });

  it("adds up two computers that know each other's runs without counting one twice", () => {
    const seenFrom = (here: number, all: number) =>
      ({
        models: [
          {
            instanceId: "codex",
            model: "apex-2",
            family: "gpt",
            yourRuns: "",
            byKind: [],
            stats: { runs: all, rated: all, average: 8, completed: all },
            statsHere: { runs: here, rated: here, average: 8, completed: here },
          },
        ],
        thumbs: [],
      }) as unknown as SubagentRankingsSnapshot;
    const counted = (...snapshots: ReadonlyArray<SubagentRankingsSnapshot | null>) =>
      gradesFromSnapshots(snapshots).map(({ runs }) => runs);
    expect(counted(seenFrom(3, 5), seenFrom(2, 5))).toEqual([3, 2]);
    // One computer alone stands for both.
    expect(counted(seenFrom(3, 5), null)).toEqual([5]);
    expect(counted(seenFrom(5, 5), seenFrom(0, 5))).toEqual([5]);
  });

  it("turns provider limit windows into instants and durations", () => {
    const limits = limitsFromProviders([
      provider("codex", {
        usageLimits: {
          checkedAt: "2026-11-10T12:00:00.000Z",
          windows: [
            {
              id: "primary",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 19,
              resetsAt: "2026-11-17T06:00:00.000Z",
              windowDurationMins: 10080,
            },
            {
              id: "other",
              kind: "weekly",
              label: "Other",
              usedPercent: 5,
              modelIds: ["opencode/a"],
              providerIds: ["opencode"],
              dailyRise: [{ day: "2026-11-09", percent: 12 }],
            },
          ],
        },
      }),
      provider("api", {
        usageLimits: { checkedAt: "x", windows: [], unavailable: { reason: "unsupported" } },
      }),
      provider("off", {
        enabled: false,
        usageLimits: {
          checkedAt: "x",
          windows: [{ id: "w", kind: "weekly", label: "W", usedPercent: 1 }],
        },
      }),
    ]);
    expect(limits).toEqual([
      {
        instanceId: "codex",
        id: "primary",
        label: "Weekly",
        kind: "weekly",
        usedPercent: 19,
        resetsAtMs: Date.UTC(2026, 10, 17, 6),
        durationMs: 7 * 24 * 60 * 60 * 1000,
      },
      {
        instanceId: "codex",
        id: "other",
        label: "Other",
        kind: "weekly",
        usedPercent: 5,
        modelIds: ["opencode/a"],
        providerIds: ["opencode"],
        dailyRise: [{ day: "2026-11-09", percent: 12 }],
      },
    ]);
  });

  it("leaves out allowances a provider only shows, and Cursor's sum of its two pools", () => {
    const window = (id: string, label: string, more = {}) => ({
      id,
      kind: "monthly",
      label,
      usedPercent: 100,
      ...more,
    });
    const limits = limitsFromProviders([
      provider("vibe", {
        driver: "acpRegistry",
        usageLimits: {
          checkedAt: "2026-11-10T12:00:00.000Z",
          windows: [window("vibe", "Vibe & Studio"), window("api", "API", { informational: true })],
        },
      }),
      provider("cursor", {
        driver: "cursor",
        usageLimits: {
          checkedAt: "2026-11-10T12:00:00.000Z",
          windows: [
            window("totalPercentUsed", "Overall"),
            window("autoPercentUsed", "Cursor Models"),
            window("apiPercentUsed", "Other Models"),
          ],
        },
      }),
    ]);
    expect(limits.map((limit) => limit.id)).toEqual(["vibe", "autoPercentUsed", "apiPercentUsed"]);
  });

  it("finds the local day an instant falls on and how much of it is left", () => {
    // 7 AM Eastern on Nov 4 is noon UTC.
    const start = dayAt(Date.UTC(2026, 10, 4, 12), "America/New_York");
    expect(start.day).toBe("2026-11-04");
    expect(start.remainingShare).toBeCloseTo(17 / 24, 10);
    // The same instant is already the next day in Auckland.
    expect(dayAt(Date.UTC(2026, 10, 4, 12), "Pacific/Auckland").day).toBe("2026-11-05");
  });
});

describe("buildModelPicks", () => {
  const bucket = (day: string, name: string, costUsd: number, outputTokens: number) => ({
    day,
    provider: "codex" as const,
    model: name,
    totals: {
      uncachedInputTokens: outputTokens,
      cachedInputTokens: outputTokens * 38,
      cacheCreationTokens: 0,
      outputTokens,
      reasoningTokens: 0,
    },
    costUsd,
    cacheSavingsUsd: 0,
    costSource: "providerReported" as const,
    records: 400,
    unpricedRecords: 0,
    sessions: 1,
  });
  const environment = (
    buckets: ReadonlyArray<ReturnType<typeof bucket> & Pick<ModelTotals, "timing">>,
    source = { provider: "codex", instanceId: "codex", displayName: "Codex" },
  ) =>
    ({
      environmentId: "env",
      label: "Mac",
      summary: {
        contractVersion: 6,
        readAt: "2026-11-10T12:00:00.000Z",
        timeZone: "UTC",
        sinceDay: "2026-10-12",
        untilDay: "2026-11-10",
        buckets: buckets.map((entry) => ({ ...entry, provider: source.provider })),
        sources: [
          {
            fingerprint: {
              hostId: "mac",
              provider: source.provider,
              resolvedHomePath: "/home/.codex",
              volumeId: "vol-mac",
            },
            status: "ok",
            scannedFiles: 1,
            skippedFiles: 0,
            distinctSessions: 1,
            instanceId: source.instanceId,
            displayName: source.displayName,
          },
        ],
        pricing: { status: "fresh", source: "test" },
      },
    }) as never;

  it.each([
    ["oauth-personal", "subscription"],
    ["oauth-business", "subscription"],
    ["gemini-api-key", "metered"],
  ])("ranks Google models without quota windows for %s", (type, billing) => {
    const picks = buildModelPicks({
      environments: [],
      contractVersion: 6,
      providers: [
        provider("google", {
          driver: "antigravity",
          auth: { status: "authenticated", type },
        }),
      ],
      snapshots: [],
      table: benchmarks,
      effort: undefined,
      providerLabel: label,
      planPrices: {},
      timeZone: "UTC",
      now: NOW,
    });
    const candidate = picks.picks.quality.winner;
    expect(candidate).toMatchObject({ billing, route: { instanceId: "google" } });
    expect(candidate?.limit).toBeUndefined();
    if (billing === "subscription") expect(candidate?.paidPerMOutput).toBeUndefined();
  });

  it.each([
    ["acpRegistry", "general:weekly", "Weekly"],
    ["cursor", "apiPercentUsed", "Other Models"],
    ["acpRegistry", "vibe", "Vibe & Studio"],
  ])("knows a plan on %s is used up by its %s limit", (driver, id, limit) => {
    const picks = buildModelPicks({
      environments: [],
      contractVersion: 6,
      providers: [
        provider("plan", {
          driver,
          usageLimits: {
            checkedAt: "2026-11-10T12:00:00.000Z",
            windows: [{ id, kind: "weekly", label: limit, usedPercent: 100 }],
          },
        }),
      ],
      snapshots: [],
      table: benchmarks,
      effort: undefined,
      providerLabel: label,
      planPrices: {},
      timeZone: "UTC",
      now: NOW,
    });
    expect(picks.candidates[0]).toMatchObject({
      billing: "subscription",
      limit: { label: limit, remainingPercent: 0 },
    });
    expect(picks.picks.frugal.winner).toBeNull();
  });

  it.each([
    ["hidden", { hiddenModels: ["apex-2"] }],
    [
      "gone",
      {
        models: [
          {
            slug: "apex-2",
            name: "Apex Two",
            isCustom: false,
            capabilities: null,
            unavailableReason: "no longer offered",
          },
        ],
      },
    ],
  ])("still offers a model %s on one computer that another one can start", (_why, onMac) => {
    const account = { auth: { status: "authenticated", email: "me@example.com" } };
    const picks = (usage: ReadonlyArray<ReturnType<typeof environment>>) =>
      buildModelPicks({
        environments: usage,
        contractVersion: 6,
        providers: [
          { ...provider("codex", { ...account, ...onMac }), environmentId: "mac" as never },
          { ...provider("codex", account), environmentId: "tower" as never },
        ],
        snapshots: [],
        table: benchmarks,
        effort: undefined,
        providerLabel: label,
        planPrices: {},
        timeZone: "UTC",
        now: NOW,
      }).candidates.map((candidate) => [candidate.key, candidate.route.environmentId]);
    expect(picks([])).toEqual([["apex-2", "tower"]]);
    const ranOnMac = environment([bucket("2026-11-08", "apex-2", 60, 4_000_000)]);
    expect(picks([{ ...(ranOnMac as object), environmentId: "mac" } as never])).toEqual([
      ["apex-2", "tower"],
    ]);
  });

  it.each(["apex-2-20261017", "apex"])("keeps a hidden model hidden when it ran as %s", (ran) => {
    const picks = (hiddenModels: ReadonlyArray<string>) =>
      buildModelPicks({
        environments: [environment([bucket("2026-11-08", ran, 60, 4_000_000)])],
        contractVersion: 6,
        providers: [
          {
            ...provider("codex", {
              models: [
                {
                  slug: "apex-2",
                  name: "Apex Two",
                  aliases: ["apex"],
                  isCustom: false,
                  capabilities: null,
                },
              ],
            }),
            hiddenModels,
          },
        ],
        snapshots: [],
        table: benchmarks,
        effort: undefined,
        providerLabel: label,
        planPrices: {},
        timeZone: "UTC",
        now: NOW,
      }).candidates.length;
    expect(picks([])).toBeGreaterThan(0);
    expect(picks(["apex-2"])).toBe(0);
  });

  it("keeps a plan's last reading while a check of it fails", () => {
    const build = (unavailable?: { reason: string }) =>
      buildModelPicks({
        environments: [environment([bucket("2026-11-08", "solid-1", 60, 4_000_000)])],
        contractVersion: 6,
        providers: [
          provider("codex", {
            driver: "opencode",
            models: [{ slug: "solid-1", name: "Solid 1", isCustom: false, capabilities: null }],
            usageLimits: {
              checkedAt: "2026-11-10T12:00:00.000Z",
              windows: [
                { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 97 },
                { id: "go_weekly", kind: "weekly", label: "Go · Weekly", usedPercent: 10 },
              ],
              ...(unavailable ? { unavailable } : {}),
            },
          }),
        ],
        snapshots: [],
        table: benchmarks,
        effort: undefined,
        providerLabel: label,
        planPrices: {},
        timeZone: "UTC",
        now: NOW,
      });
    const read = build();
    expect(read.candidates[0]?.limit?.remainingPercent).toBe(3);
    expect(read.plans[0]).toMatchObject({ label: "OpenCode Go", monthlyUsd: 10 });
    expect(build({ reason: "probeFailed" })).toEqual(read);
    // An account that cannot report limits has none, whatever was once saved for it.
    expect(build({ reason: "unsupported" }).candidates[0]?.limit).toBeUndefined();
  });

  it("keeps past Google usage in plan totals after the catalog retires a family", () => {
    const history = environment([bucket("2026-11-08", "apex-2-high", 300, 3_000_000)]);
    const rank = (models: ReadonlyArray<Record<string, unknown>>) =>
      buildModelPicks({
        environments: [history],
        contractVersion: 6,
        providers: [provider("codex", { driver: "antigravity", models })],
        snapshots: [],
        table: benchmarks,
        effort: undefined,
        planPrices: { codex: 20 },
        providerLabel: label,
        timeZone: "UTC",
        now: NOW,
      });
    const current = { slug: "apex-2", name: "Apex", isCustom: false, capabilities: null };
    expect(rank([current]).picks.quality.winner?.label).toBe("Apex 2");
    for (const catalog of [
      [],
      [{ ...current, isLegacy: true }],
      [{ ...current, unavailableReason: "Retired" }],
    ]) {
      const result = rank(catalog);
      expect(result.picks.quality.winner).toBeNull();
      expect(result.plans[0]?.usedUsd).toBe(300);
    }
  });

  it("joins usage, catalog, grades and limits into the four picks", () => {
    // The week's limit opened at noon UTC on Nov 7; usage before that must not price it.
    const weekStart = Date.UTC(2026, 10, 7, 12);
    const picks = buildModelPicks({
      environments: [
        environment([
          bucket("2026-11-01", "apex-2", 300, 3_000_000),
          bucket("2026-11-08", "apex-2", 100, 1_000_000),
          bucket("2026-11-08", "solid-1", 20, 600_000),
        ]),
      ],
      contractVersion: 6,
      providers: [
        provider("codex", {
          displayName: "Codex",
          models: [
            { slug: "apex-2", name: "Apex Two", isCustom: false, capabilities: null },
            { slug: "solid-1", name: "Solid One", isCustom: false, capabilities: null },
          ],
          usageLimits: {
            checkedAt: "2026-11-10T12:00:00.000Z",
            windows: [
              {
                id: "primary",
                kind: "weekly",
                label: "Weekly",
                usedPercent: 40,
                resetsAt: new Date(weekStart + 7 * 24 * 60 * 60 * 1000).toISOString(),
                windowDurationMins: 10080,
              },
            ],
          },
        }),
      ],
      snapshots: [],
      table: benchmarks,
      effort: undefined,
      providerLabel: label,
      timeZone: "UTC",
      now: NOW,
    });
    expect(picks.picks.quality.winner?.label).toBe("Apex 2");
    expect(picks.picks.frugal.winner?.label).toBe("Solid 1");
    const apex = picks.candidates.find((candidate) => candidate.key === "apex-2")!;
    expect(apex.costPerMOutput).toBeCloseTo(100, 5);
    // Since the window opened: $100 + $20 for 40%, so $3 a percent and $180 left.
    expect(apex.limit?.remainingUsd).toBeCloseTo(180, 5);
    expect(apex.limit?.percentPerMOutput).toBeCloseTo(100 / 3, 5);
    expect(apex.route).toMatchObject({ modelLabel: "Apex Two", routeLabel: "Codex" });
  });

  it("prices a limit by the days it was seen rising, not by when its window opened", () => {
    const picks = buildModelPicks({
      environments: [
        environment([
          bucket("2026-11-01", "apex-2", 300, 3_000_000),
          bucket("2026-11-08", "apex-2", 100, 1_000_000),
          bucket("2026-11-08", "solid-1", 20, 600_000),
        ]),
      ],
      contractVersion: 6,
      providers: [
        provider("codex", {
          displayName: "Codex",
          models: [{ slug: "apex-2", name: "Apex Two", isCustom: false, capabilities: null }],
          usageLimits: {
            checkedAt: "2026-11-10T12:00:00.000Z",
            windows: [
              {
                id: "primary",
                kind: "weekly",
                label: "Weekly",
                // Just reset: the window itself says almost nothing.
                usedPercent: 3,
                resetsAt: "2026-11-17T06:00:00.000Z",
                windowDurationMins: 10080,
                dailyRise: [
                  // Older than the usage on hand: left out, with no work to set against it.
                  { day: "2026-10-01", percent: 50 },
                  { day: "2026-11-08", percent: 40 },
                ],
              },
            ],
          },
        }),
      ],
      snapshots: [],
      table: benchmarks,
      effort: undefined,
      providerLabel: label,
      timeZone: "UTC",
      now: NOW,
    });
    const apex = picks.candidates.find((candidate) => candidate.key === "apex-2")!;
    // Nov 8 on: $100 + $20 for 40 points, so $3 a point and $291 for the 97% left.
    expect(apex.limit?.remainingUsd).toBeCloseTo(291, 5);
    expect(apex.limit?.percentPerMOutput).toBeCloseTo(100 / 3, 5);
  });

  it.each(["codex", "codex_work"])(
    "uses the freshest subscription reading across machines (local id %s)",
    (freshId) => {
      const login = (
        instanceId: string,
        environmentId: string,
        usedPercent: number,
        checkedAt: string,
      ) =>
        provider(instanceId, {
          environmentId,
          auth: { status: "authenticated", email: "same@example.test" },
          usageLimits: {
            checkedAt,
            windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent }],
          },
        });
      const stale = login("codex_work", "a", 100, "2026-11-10T10:00:00Z");
      const fresh = login(freshId, "b", 10, "2026-11-10T12:00:00Z");
      for (const providers of [
        [stale, fresh],
        [fresh, stale],
      ]) {
        const picks = buildModelPicks({
          environments: [],
          contractVersion: 6,
          providers,
          snapshots: [],
          table: benchmarks,
          effort: undefined,
          providerLabel: label,
          timeZone: "UTC",
          now: NOW,
        });
        expect(picks.candidates[0]?.limit?.remainingPercent).toBe(90);
        expect(picks.picks.frugal.winner).not.toBeNull();
      }
    },
  );

  it.each([true, false])(
    "keeps machine-local instance ids distinct (known identities: %s)",
    (identified) => {
      const login = (environmentId: string, slug: string, usedPercent: number) =>
        provider("codex", {
          environmentId,
          auth: {
            status: "authenticated",
            ...(identified ? { email: `${environmentId}@example.test` } : {}),
          },
          models: [{ slug, name: slug, isCustom: false, capabilities: null }],
          usageLimits: {
            checkedAt: "2026-11-10T12:00:00Z",
            windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent }],
          },
        });
      const providers = [login("a", "apex-2", 100), login("b", "solid-1", 10)];
      const picks = buildModelPicks({
        environments: [],
        contractVersion: 6,
        providers,
        snapshots: [],
        table: benchmarks,
        effort: undefined,
        providerLabel: label,
        timeZone: "UTC",
        now: NOW,
      });
      expect(
        picks.candidates.find((candidate) => candidate.key === "apex-2")?.limit?.remainingPercent,
      ).toBe(0);
      expect(
        picks.candidates.find((candidate) => candidate.key === "solid-1")?.limit?.remainingPercent,
      ).toBe(90);
      expect(picks.picks.frugal.winner?.key).toBe("solid-1");
    },
  );

  describe("a newer version of a model", () => {
    const week = 7 * 24 * 60 * 60 * 1000;
    const weekly = (usedPercent: number) => ({
      checkedAt: "2026-11-10T12:00:00.000Z",
      windows: [
        {
          id: "primary",
          kind: "weekly",
          label: "Weekly",
          usedPercent,
          resetsAt: new Date(Date.UTC(2026, 10, 7, 12) + week).toISOString(),
          windowDurationMins: 10080,
        },
      ],
    });
    // The catalog writes names its own way ("Apex-3"); the table has only the older one.
    const versions = [
      { slug: "apex-3", name: "Apex-3", isCustom: false, capabilities: null },
      { slug: "apex-2", name: "Apex-2", isCustom: false, capabilities: null },
    ];
    const account = (instanceId: string, name: string, plan: string, usedPercent: number) =>
      provider(instanceId, {
        displayName: name,
        auth: { status: "authenticated", label: plan },
        continuation: { groupKey: "codex:home:/home/.codex" },
        models: versions,
        usageLimits: weekly(usedPercent),
      });
    const build = (overrides: Partial<Parameters<typeof buildModelPicks>[0]> = {}) =>
      buildModelPicks({
        environments: [environment([bucket("2026-11-08", "apex-2", 400, 4_000_000)])],
        contractVersion: 6,
        providers: [
          account("codex", "Club 10x", "Club 10x", 40),
          account("codex_b", "Club 20x", "Club 20x", 2),
        ],
        snapshots: [],
        table: benchmarks,
        effort: undefined,
        balanceAccounts: () => true,
        planPrices: { codex: 100, codex_b: 200 },
        providerLabel: label,
        timeZone: "UTC",
        now: NOW,
        ...overrides,
      });

    it("excludes a release on all routes without removing its plan usage or retiring its predecessor", () => {
      const providers = [
        account("codex", "Club", "Club", 30),
        provider("relay", { models: [{ ...versions[0], slug: "vendor/apex-3:free" }] }),
      ];
      const guidance = modelPickGuidance([
        undefined,
        { leaveOut: ["apex-3"], leaveOutRoutes: [], byWork: [] },
      ]);
      const picks = build({ providers, ...guidance });
      expect(picks.candidates.map((candidate) => candidate.key)).toEqual(["apex-2"]);
      for (const pick of Object.values(picks.picks)) {
        expect(pick.ranked.map((candidate) => candidate.key)).toEqual(["apex-2"]);
      }
      expect(picks.plans[0]?.usedUsd).toBe(400);
      expect(build({ providers, ...modelPickGuidance([undefined]) })).toEqual(build({ providers }));
    });

    it("checks the account, hidden ids, and both kinds of training before ranking a route", () => {
      const guidance = modelPickGuidance([
        { leaveOut: [], leaveOutRoutes: [{ instanceId: "codex", model: "apex-2" }], byWork: [] },
      ]);
      const original = provider("codex");
      const sibling = provider("other");
      const training = (currentValue: boolean) =>
        provider("other", {
          models: [
            {
              ...versions[1],
              capabilities: {
                optionDescriptors: [{ type: "boolean", trainsOnContent: true, currentValue }],
              },
            },
          ],
        });
      const rank = (second: typeof sibling) =>
        build({ providers: [original, second], ...guidance }).picks.quality.winner;
      expect(rank(sibling)?.route.instanceId).toBe("other");
      expect(rank({ ...sibling, trainsOnContent: true })).toBeNull();
      expect(rank(training(true))).toBeNull();
      expect(rank(training(false))?.route.instanceId).toBe("other");
      expect(
        build({ providers: [training(true)], environments: [] }).picks.quality.winner?.route
          .instanceId,
      ).toBe("other");
    });

    it("catches an excluded model in saved aliases, dated usage, and grades without a current listing", () => {
      const guidance = modelPickGuidance([
        { leaveOut: ["apex-2"], leaveOutRoutes: [], byWork: [] },
      ]);
      const providers = [
        provider("codex", { models: [{ ...versions[1], aliases: ["nickname"] }] }),
      ];
      for (const model of [
        "nickname",
        "apex-2-20261010",
        "lab/apex-2:free",
        "apex-2-high",
        "custom:relay:apex-2-fast",
      ]) {
        const picks = build({
          providers,
          ...guidance,
          environments: [environment([bucket("2026-11-08", model, 400, 4_000_000)])],
          snapshots: [
            {
              models: [
                {
                  instanceId: "codex",
                  model,
                  stats: { runs: 1, rated: 1, average: 9, completed: 1 },
                },
              ],
            } as never,
          ],
        });
        expect(picks.candidates, model).toEqual([]);
      }
    });

    it("counts only the most frequent work on this release across computers and names the measured sample", () => {
      const choices = (model: string, work: string, count: number) => ({ model, work, count });
      const report = (...byWork: ReturnType<typeof choices>[]) => ({
        byWork,
        leaveOut: [],
        leaveOutRoutes: [],
      });
      const picked = (reports: ReturnType<typeof report>[]) =>
        build({
          ...modelPickGuidance(reports),
          providers: [
            provider("codex", {
              models: [...versions, { ...versions[0], slug: "home-flash", name: "Home Flash" }],
            }),
          ],
          environments: [
            environment([
              {
                ...bucket("2026-11-09", "apex-3", 30, 600_000),
                timing: { outputTokens: 400_000, seconds: 8000, responses: 412 },
              },
            ]),
          ],
        });
      const old = report(choices("apex-2", "coding", 300));
      const current = report(
        choices("vendor/apex-3:free", "design work", 42),
        choices("apex-3", "research", 55),
      );
      const picks = picked([old, current, report(choices("apex-3", "design work", 42))]);
      const plain = picked([old]);
      for (const pick of Object.values(picks.picks)) {
        const description = describePick(pick, picks)!;
        expect(description.lines[0]).toBe("Auto chose it 84 times for design work");
        const original = describePick(plain.picks[pick.kind], plain)!;
        expect(original.lines.join(" ")).not.toContain("Auto");
        expect(description.lines.length).toBeLessThanOrEqual(original.lines.length);
        if (pick.kind === "speed")
          expect(description.headline.unit).toContain("measured over 412 of your answers");
      }
      const rare = picked([report(choices("apex-3", "research", 1))]);
      expect(describePick(rare.picks.quality, rare)?.lines[0]).toBe(
        "Auto chose it once for research",
      );
      expect(pickRule("speed")).toContain("80%");
    });

    it("leaves an old release out even when no account lists both releases", () => {
      const providers = [
        provider("codex", { models: [versions[1]] }),
        provider("codex_b", { models: [versions[0]] }),
      ];
      const table = {
        ...benchmarks,
        models: [
          ...benchmarks.models,
          { id: "apex-3", label: "Apex 3", scores: { index: 78 }, outputTokensPerSecond: 49 },
        ],
      };
      const picks = build({ providers, table });
      expect(picks.candidates.map((candidate) => candidate.key)).toEqual(["apex-3"]);
      expect(picks.candidates[0]?.route.instanceId).toBe("codex_b");
      expect(
        build({ providers: [providers[0]!, { ...providers[1]!, hiddenModels: ["apex-3"] }], table })
          .picks.quality.winner?.key,
      ).toBe("apex-2");
    });

    it("retires gateway aliases that the public figures resolve to an older release", () => {
      const picks = build({
        providers: [
          provider("codex", { models: versions }),
          provider("relay", { models: [{ ...versions[1], slug: "vendor/apex-2-fast" }] }),
        ],
      });
      expect(picks.candidates.map((candidate) => candidate.key)).toEqual(["apex-3"]);
    });

    it("does not revive an old version only past usage still lists", () => {
      const picks = build({ providers: [provider("codex", { models: [versions[0]] })] });
      expect(picks.candidates.map((candidate) => candidate.key)).not.toContain("apex-2");
    });

    it("does not retire a release on the strength of a hidden upgrade", () => {
      const providers = [{ ...account("codex", "Club", "Club", 30), hiddenModels: ["apex-3"] }];
      expect(build({ providers }).picks.quality.winner?.key).toBe("apex-2");
    });

    it("takes over the older one's usage and, until it is measured, its figures", () => {
      const picks = build({ balanceAccounts: () => false });
      expect(picks.candidates.map((candidate) => candidate.key)).not.toContain("apex-2");
      const apex = picks.candidates.find((candidate) => candidate.key === "apex-3")!;
      expect(apex).toMatchObject({ label: "Apex 3", figuresFrom: "Apex 2", used: true });
      expect(apex.route).toMatchObject({
        model: "apex-3",
        modelLabel: "Apex-3",
        instanceId: "codex",
      });
      // Only the older model was measured: $400 for 4M output tokens.
      expect(apex).toMatchObject({ costBasis: "other" });
      expect(apex.costPerMOutput).toBeCloseTo(100, 5);
      expect(picks.picks.quality.winner?.label).toBe("Apex 3");
      expect(describePick(picks.picks.quality, picks)?.lines).toContain(
        "Scored as Apex 2 until its own figures are published",
      );
    });

    it("never calls the older release's timings the user's measurements of its successor", () => {
      const timing = { outputTokens: 100_000, seconds: 600, responses: 100 };
      const older = { ...bucket("2026-11-08", "apex-2", 400, 4_000_000), timing };
      const newer = {
        ...bucket("2026-11-09", "apex-3", 100, 500_000),
        timing: { ...timing, responses: 50 },
      };
      const ranked = (buckets: (typeof older)[]) =>
        build({
          balanceAccounts: () => false,
          environments: [environment(buckets)],
        }).picks.speed.winner?.speed;
      expect(ranked([older])?.basis).not.toBe("yours");
      expect(ranked([older, newer])).toMatchObject({ basis: "yours", responses: 50 });
    });

    it("predicts a visible account even when the hidden account has more room or more history", () => {
      const first = account("codex", "10x", "ChatGPT Pro 10x Subscription", 40);
      const second = account("codex_b", "20x", "ChatGPT Pro 20x Subscription", 2);
      const hide = (entry: typeof first) => ({ ...entry, hiddenModels: ["apex-3"] });
      const route = (providers: Parameters<typeof buildModelPicks>[0]["providers"]) =>
        build({ providers }).candidates.find((candidate) => candidate.key === "apex-3")?.route
          .instanceId;
      expect(route([first, hide(second)])).toBe(first.instanceId);
      expect(route([hide(first), second])).toBe(second.instanceId);
      expect(route([hide(first), hide(second)])).toBeUndefined();
    });

    it("does not borrow a sibling plan’s usage when a new chat starts on an unused account", () => {
      const alone = build({ balanceAccounts: () => false }).candidates.find(
        (candidate) => candidate.key === "apex-3",
      )!;
      const apex = build().candidates.find((candidate) => candidate.key === "apex-3")!;
      // Club 20x has nearly all of twice the allowance left, so new chats go there.
      expect(apex.route).toMatchObject({ instanceId: "codex_b", routeLabel: "Club 20x" });
      expect(apex.limit?.remainingPercent).toBe(98);
      expect(alone.plan?.usedUsd).toBe(400);
      expect(apex.plan).toMatchObject({ label: "Club 20x", monthlyUsd: 200, usedUsd: 0 });
      expect(apex.paidPerMOutput).toBeUndefined();
      expect(alone.paidPerMOutput).toBeCloseTo(25, 5);
    });

    it("is not a pick through a gateway that lists only the older one", () => {
      const picks = build({
        environments: [],
        providers: [
          account("codex", "Club 10x", "Club 10x", 40),
          provider("relay", {
            driver: "opencode",
            displayName: "Relay",
            models: [{ slug: "lab/apex-2", name: "Apex-2", isCustom: false, capabilities: null }],
          }),
        ],
      });
      expect(picks.candidates.map((candidate) => candidate.route.model)).toEqual(["apex-3"]);
    });

    it("still counts the older one's work against the limit it used up", () => {
      const limits = {
        checkedAt: "2026-11-10T12:00:00.000Z",
        windows: [
          {
            id: "primary",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 40,
            windowDurationMins: 10080,
            dailyRise: [{ day: "2026-11-08", percent: 40 }],
          },
        ],
      };
      // Club 10x offers only the new version by now; another account still lists both.
      const club = provider("codex", {
        displayName: "Club 10x",
        models: [versions[0]],
        usageLimits: limits,
      });
      const alone = build({ providers: [club] });
      const beside = build({ providers: [club, provider("relay", { models: versions })] });
      // $400 for 40 points: $1,000 a week.
      expect(alone.plans[0]?.limitMonthlyUsd).toBeCloseTo((1_000 * 30.4375) / 7, 0);
      expect(beside.plans.find((plan) => plan.instanceId === "codex")?.limitMonthlyUsd).toBe(
        alone.plans[0]?.limitMonthlyUsd,
      );
    });

    it("counts work a plan did on an older version, or before it was signed out, as work it had room for", () => {
      const limits = {
        checkedAt: "2026-11-10T12:00:00.000Z",
        windows: [
          {
            id: "primary",
            kind: "weekly",
            label: "Weekly",
            usedPercent: 40,
            windowDurationMins: 10080,
            dailyRise: [{ day: "2026-11-08", percent: 40 }],
          },
        ],
      };
      const capacity = (club: Record<string, unknown>, beside = {}) => {
        const { plans } = build({
          environments: [
            environment([
              // $8,000 in the month, of which the days the limit was seen rising hold $400.
              bucket("2026-10-20", "apex-2", 7_600, 4_000_000),
              bucket("2026-11-08", "apex-2", 400, 4_000_000),
            ]),
          ],
          providers: [
            provider("codex", { displayName: "Club 10x", usageLimits: limits, ...club }),
            provider("relay", { models: versions, ...beside }),
          ],
        });
        const plan = plans.find((entry) => entry.instanceId === "codex")!;
        return [Math.round(plan.usedUsd), Math.round(plan.monthlyCapacityUsd ?? 0)];
      };
      const older = [{ slug: "apex-2", name: "Apex-2", isCustom: false, capabilities: null }];
      // Its limits add up to about $4,348 a month, yet it did $8,000 of work.
      expect(capacity({ models: older }, { models: older })).toEqual([8_000, 8_000]);
      expect(capacity({ models: older })).toEqual([8_000, 8_000]);
      expect(capacity({ models: older, auth: { status: "unauthenticated" } })).toEqual([
        8_000, 8_000,
      ]);
    });

    it("stays a pick where both versions end in the same tag", () => {
      const picks = build({
        environments: [],
        providers: [
          provider("relay", {
            driver: "opencode",
            displayName: "Relay",
            models: ["lab/apex-3:latest", "lab/apex-2:latest"].map((slug) => ({
              slug,
              name: slug,
              isCustom: false,
              capabilities: null,
            })),
          }),
        ],
      });
      expect(picks.candidates.map((candidate) => candidate.route.model)).toEqual([
        "lab/apex-3:latest",
      ]);
    });

    it("borrows the older one's scores while its own row has none yet", () => {
      // The table lists the new release (its price, its speed) before anyone has scored it.
      const picks = build({
        balanceAccounts: () => false,
        table: {
          ...benchmarks,
          models: [
            ...benchmarks.models,
            { id: "apex-3", label: "Apex 3", scores: {}, outputTokensPerSecond: 77 },
          ],
        },
      });
      const apex = picks.candidates.find((candidate) => candidate.key === "apex-3")!;
      const older = benchmarks.models.find((model) => model.id === "apex-2")!;
      expect(apex.figuresFrom).toBe("Apex 2");
      expect(apex.benchmarkQuality).toBeDefined();
      expect(apex.headlineBenchmark?.value).toBe(Object.values(older.scores)[0]);
      expect(picks.picks.quality.winner?.label).toBe("Apex 3");
      expect(picks.candidates.filter((candidate) => candidate.key === "apex-3")).toHaveLength(1);
    });

    it("keeps its own row once the table has one", () => {
      const picks = build({
        table: {
          ...benchmarks,
          models: [...benchmarks.models, { id: "apex-3", label: "Apex 3", scores: { index: 90 } }],
        },
      });
      const apex = picks.candidates.find((candidate) => candidate.key === "apex-3")!;
      expect(apex.figuresFrom).toBeUndefined();
      expect(apex.headlineBenchmark?.value).toBe(90);
    });
  });

  it("leaves out providers the page has hidden", () => {
    const picks = buildModelPicks({
      environments: [environment([bucket("2026-11-08", "apex-2", 100, 1_000_000)])],
      contractVersion: 6,
      hiddenProviders: new Set(["codex"]),
      providers: [],
      snapshots: [],
      table: benchmarks,
      effort: undefined,
      providerLabel: label,
      timeZone: "UTC",
      now: NOW,
    });
    expect(picks.candidates).toEqual([]);
  });

  it("reads the effort from a saved model selection", () => {
    expect(effortOfSelection({ options: [{ id: "effort", value: "xhigh" }] })).toBe("xhigh");
    expect(effortOfSelection({ options: [{ id: "reasoningEffort", value: "high" }] })).toBe("high");
    expect(effortOfSelection({ options: [{ id: "thought_level", value: "high" }] })).toBe("high");
    expect(effortOfSelection({ options: [{ id: "thinking_level", value: "medium" }] })).toBe(
      "medium",
    );
    expect(effortOfSelection({ options: [{ id: "variant", value: "max" }] })).toBe("max");
    expect(effortOfSelection({ options: [{ id: "fastMode", value: true }] })).toBeUndefined();
    expect(effortOfSelection(null)).toBeUndefined();
  });
});

describe("plans", () => {
  const weekly = { id: "primary", kind: "weekly", label: "Weekly", usedPercent: 10 };
  const providers = [
    provider("codex", {
      displayName: "Codex",
      auth: { status: "authenticated", label: "ChatGPT Pro 10x Subscription" },
      usageLimits: { checkedAt: "2026-11-10T12:00:00.000Z", windows: [weekly] },
    }),
    provider("grok_build", {
      driver: "grok",
      displayName: "Grok Build",
      auth: { status: "authenticated", label: "Grok account" },
      usageLimits: { checkedAt: "2026-11-10T12:00:00.000Z", windows: [weekly] },
    }),
    provider("opencode", {
      driver: "opencode",
      displayName: "OpenCode",
      auth: { status: "authenticated" },
      usageLimits: {
        checkedAt: "2026-11-10T12:00:00.000Z",
        windows: [{ ...weekly, id: "go_weekly", label: "Go · Weekly" }],
      },
    }),
    provider("api", {
      driver: "claudeAgent",
      displayName: "Claude API",
      auth: { status: "authenticated", label: "Claude API Key" },
    }),
    provider("off", { enabled: false, displayName: "Off" }),
  ];

  it("lists each cloud instance with its plan and list price, priced ones first", () => {
    expect(planPriceRows(providers)).toEqual([
      {
        instanceId: "codex",
        label: "Codex",
        planLabel: "ChatGPT Pro 10x",
        listUsd: 100,
        hasLimits: true,
      },
      {
        instanceId: "opencode",
        label: "OpenCode",
        planLabel: "OpenCode Go",
        listUsd: 10,
        includedMonthlyUsd: 60,
        providerIds: ["opencode-go"],
        hasLimits: true,
      },
      { instanceId: "grok_build", label: "Grok Build", planLabel: "Grok Build", hasLimits: true },
      { instanceId: "api", label: "Claude API", planLabel: "Claude API", hasLimits: false },
    ]);
  });

  it("names two accounts of one provider by their own names", () => {
    const account = (instanceId: string, displayName: string, label: string) =>
      provider(instanceId, {
        displayName,
        continuation: { groupKey: "codex:home:/synthetic/.codex" },
        auth: { status: "authenticated", label },
        usageLimits: { checkedAt: "2026-11-10T12:00:00.000Z", windows: [weekly] },
      });
    const rows = planPriceRows([
      account("codex", "Home", "ChatGPT Pro 10x Subscription"),
      account("codex_work", "Work", "ChatGPT Pro 20x Subscription"),
      // Alone in its group, an instance keeps its plan's name.
      provider("codex_other", {
        displayName: "Work",
        continuation: { groupKey: "codex:home:/elsewhere" },
        auth: { status: "authenticated", label: "ChatGPT Plus Subscription" },
      }),
    ]);
    expect(rows.map((row) => [row.instanceId, row.planLabel, row.listUsd])).toEqual([
      ["codex", "Home", 100],
      ["codex_work", "Work", 200],
      ["codex_other", "ChatGPT Plus", 20],
    ]);
  });

  it("keeps an account's own name when another machine lists it alone", () => {
    const account = (instanceId: string, displayName: string, label: string, home: string) =>
      provider(instanceId, {
        displayName,
        continuation: { groupKey: `codex:home:${home}` },
        auth: { status: "authenticated", label },
      });
    const rows = planPriceRows([
      // A second machine comes first in the list: the same login, alone, under the brand name.
      account("codex", "Codex", "ChatGPT Pro 10x Subscription", "/remote/.codex"),
      account("codex", "Home", "ChatGPT Pro 10x Subscription", "/synthetic/.codex"),
      account("codex_work", "Work", "ChatGPT Pro 20x Subscription", "/synthetic/.codex"),
    ]);
    expect(rows.map((row) => [row.instanceId, row.label, row.planLabel])).toEqual([
      ["codex", "Home", "Home"],
      ["codex_work", "Work", "Work"],
    ]);
  });

  it("lists a login another machine cannot name under the account its id names", () => {
    const account = (
      environmentId: string,
      instanceId: string,
      displayName: string,
      email: string | undefined,
    ) =>
      ({
        ...provider(instanceId, {
          displayName,
          continuation: { groupKey: "claude:home:/synthetic/.claude" },
          auth: {
            status: "authenticated",
            label: "Claude Ultra Subscription",
            ...(email === undefined ? {} : { email }),
          },
        }),
        environmentId,
      }) as never;
    const rows = planPriceRows([
      account("mac", "claudeAgent", "Max 1", "one@example.com"),
      account("mac", "claudeAgent_work", "Max 2", "two@example.com"),
      // A second machine signed in with a token: no email to match on.
      account("remote", "claudeAgent", "Max 1", undefined),
    ]);
    // Apart, the one plan would be listed, and paid, twice.
    expect(rows.map((row) => row.label)).toEqual(["Max 1", "Max 2"]);
  });

  it("finds the price the user gave an account under any computer's name for it", () => {
    const account = (environmentId: string, instanceId: string) => ({
      ...provider(instanceId, {
        auth: {
          status: "authenticated",
          email: "one@example.com",
          label: "ChatGPT Pro 10x Subscription",
        },
      }),
      environmentId: environmentId as never,
      accountKey: "codex:one@example.com",
    });
    const providers = [account("mac", "codex"), account("tower", "codex_two")];
    for (const listed of [providers, providers.toReversed()])
      for (const id of ["codex", "codex_two"])
        expect(plansFromProviders(listed, { [id]: 80 })).toMatchObject([{ monthlyUsd: 80 }]);
  });

  it("asks once what an account costs, whatever each computer calls it", () => {
    const account = (environmentId: string, instanceId: string, email: string | undefined) => ({
      ...provider(instanceId, {
        auth: {
          status: "authenticated",
          label: "ChatGPT Pro 10x Subscription",
          ...(email === undefined ? {} : { email }),
        },
      }),
      environmentId: environmentId as never,
    });
    const rows = editablePlanPrices(
      [
        account("mac", "codex", "one@example.com"),
        account("tower", "codex_two", "one@example.com"),
        // Nothing says whose these are: they share the price kept under their one name.
        account("mac", "grok", undefined),
        account("tower", "grok", undefined),
      ],
      { codex_two: 80 },
    );
    expect(rows.map((row) => [row.instanceId, row.yourUsd, row.otherNames])).toEqual([
      ["codex", 80, ["codex_two"]],
      ["grok", undefined, []],
    ]);
  });

  it("lets the user's own price win, and price a plan the table does not know", () => {
    const plans = plansFromProviders(providers, { codex: 120, grok_build: 30 });
    expect(plans).toEqual([
      { instanceId: "codex", label: "ChatGPT Pro 10x", monthlyUsd: 120 },
      { instanceId: "grok_build", label: "Grok Build", monthlyUsd: 30 },
      {
        instanceId: "opencode",
        label: "OpenCode Go",
        monthlyUsd: 10,
        includedMonthlyUsd: 60,
        providerIds: ["opencode-go"],
      },
    ]);
    // Without their price, a plan the table does not know has none.
    expect(plansFromProviders(providers).map((plan) => plan.instanceId)).toEqual([
      "codex",
      "opencode",
    ]);
  });
});

describe("wording", () => {
  const routes = routesFromUsage(
    [model("apex-2", 400, 4_000_000), model("solid-1", 90, 3_000_000, { instanceId: "two" })],
    [],
    label,
  );
  const picks = pickBestModels({
    routes,
    grades: [{ instanceId: "codex", model: "apex-2", runs: 6, rated: 6, average: 9, completed: 6 }],
    limits: [
      {
        instanceId: "two",
        id: "primary",
        label: "Weekly",
        kind: "weekly",
        usedPercent: 40,
        resetsAtMs: NOW + 3 * 24 * 60 * 60 * 1000,
        durationMs: 7 * 24 * 60 * 60 * 1000,
      },
    ],
    benchmarks,
    usageSince: () => routes,
    now: NOW,
  });

  it("distinguishes exact ties from rounded near ties and keeps their ranks stable", () => {
    const tied = (ids: string[]) =>
      pickBestModels({
        routes: ids.map((id) => ({ ...routes[0]!, model: id })),
        grades: [],
        limits: [],
        now: NOW,
        benchmarks: {
          ...benchmarks,
          models: ids.map((id) => ({ id, label: id, scores: { index: id === "c" ? 59.99 : 60 } })),
        },
      });
    for (const order of [
      ["c", "b", "a"],
      ["b", "a", "c"],
    ]) {
      const result = tied(order);
      const pick = result.picks.quality;
      expect(pick.ranked.map((c, i) => [c.key, pickRank(pick, i)])).toEqual([
        ["a", 1],
        ["b", 1],
        ["c", 3],
      ]);
      expect(describePick(pick, result)?.lines).toContain("b ties for the top quality score");
      expect(pickValueText("quality", pick.ranked[1]!, pick)).toBe("Tied");
      expect(pickValueText("quality", pick.ranked[2]!, pick)).toBe(">99.9%");
    }
  });

  it("describes the quality pick by its benchmark and the user's grades", () => {
    const description = describePick(picks.picks.quality, picks)!;
    expect(description.title).toBe("Quality");
    expect(description.headline).toMatchObject({ text: "80", unit: "Index" });
    expect(description.lines).toEqual([
      "9.0/10 across 6 rated tasks",
      "Solid 1 has 93% of the top quality score",
    ]);
  });

  it("describes the value pick against the best model's cost", () => {
    const description = describePick(picks.picks.value, picks)!;
    expect(picks.picks.value.winner?.label).toBe("Solid 1");
    expect(description.headline.text).toBe("$30.00");
    // It has a limit but no known price, so it is still counted at the API price.
    expect(description.headline.unit).toBe(
      "per 1M output tokens with their context, at API prices",
    );
    expect(description.lines).toEqual([
      "Highest quality per estimated dollar, assuming typical task length",
      "93% of the top quality score · Apex 2 costs ~3.3× as much per output token including input",
      "Plan price or coverage unknown. Showing the API estimate.",
      "1M output tokens uses about 13% of your Weekly limit, 60% left",
    ]);
    expect(pickValueText("value", picks.picks.value.ranked[1]!)).toBe("$100/M");
  });

  it("words a plan's model by what the plan costs, beside the API price", () => {
    const onPlan = pickBestModels({
      routes,
      grades: [],
      limits: [
        {
          instanceId: "two",
          id: "primary",
          label: "Weekly",
          kind: "weekly",
          usedPercent: 40,
          resetsAtMs: NOW + 3 * 24 * 60 * 60 * 1000,
          durationMs: 7 * 24 * 60 * 60 * 1000,
        },
      ],
      plans: [{ instanceId: "two", label: "Two Pro", monthlyUsd: 20 }],
      benchmarks,
      usageSince: () => routes,
      now: NOW,
    });
    // $90 bought 40% of a week: $225 a week, about $978 a month, for $20.
    const description = describePick(onPlan.picks.value, onPlan)!;
    expect(onPlan.picks.value.winner?.label).toBe("Solid 1");
    expect(description.headline).toMatchObject({
      text: "$6.67",
      unit: "per 1M output tokens including input · estimated from Two Pro’s 30-day usage",
    });
    expect(description.lines).toEqual([
      "Highest quality per estimated dollar, assuming typical task length",
      "93% of the top quality score · Apex 2 costs ~15× as much per output token including input",
      "$20.00/month allocated over $90.00 of priced work. Model rate from recorded usage.",
      "1M output tokens uses about 13% of your Weekly limit, 60% left",
    ]);
    expect(pickValueText("value", onPlan.picks.value.ranked[0]!)).toBe("$6.67/M");
    expect(pickValueText("value", onPlan.picks.value.ranked[1]!)).toBe("$100/M");
    const plan = onPlan.plans.find((entry) => entry.instanceId === "two")!;
    expect(describePlan(plan)).toMatchObject({
      instanceId: "two",
      label: "Two Pro",
      price: "$20/mo",
      used: "$90.00 of work at API prices in 30 days",
      usedTimes: "4.5× its price",
      capacity: "room for about $978 a month (49× its price)",
    });
    expect(describePlan(plan).usedShare).toBeCloseTo(90 / 978.35, 3);
  });

  it("distinguishes unidentifiable gateway usage from a measured zero", () => {
    expect(
      describePlan({
        instanceId: "gateway",
        label: "Go",
        usedUsd: 0,
        hasLimits: true,
        scopedUsage: true,
      }).used,
    ).toBe("No priced usage identified this plan in 30 days");
  });

  it("counts a plan's work on models without an API price in tokens, never as $0", () => {
    expect(
      describePlan({
        instanceId: "devin",
        label: "Devin",
        monthlyUsd: 200,
        usedUsd: 0,
        unpricedTokens: 150_600_000,
        hasLimits: false,
      }),
    ).toMatchObject({
      used: "151M tokens in 30 days (its models have no API price)",
      usedTimes: null,
    });
    expect(
      describePlan({
        instanceId: "mixed",
        label: "Mixed",
        monthlyUsd: 20,
        usedUsd: 40,
        unpricedTokens: 2_500_000,
        hasLimits: false,
      }).used,
    ).toBe("$40.00 of work at API prices in 30 days, plus 2.50M tokens with no API price");
  });

  it("words a plan nobody has priced yet", () => {
    expect(describePlan(picks.plans.find((entry) => entry.instanceId === "two")!)).toMatchObject({
      price: null,
      usedTimes: null,
      capacity: "room for about $978 a month",
    });
  });

  it("words a plan that did more than its limits now add up to", () => {
    const description = describePlan({
      instanceId: "codex",
      label: "Big Plan",
      monthlyUsd: 100,
      usedUsd: 3234,
      monthlyCapacityUsd: 3234,
      capacityBasis: "used",
      limitMonthlyUsd: 1665,
      hasLimits: true,
    });
    expect(description).toMatchObject({
      used: "$3,234 of work at API prices in 30 days",
      usedTimes: "32× its price",
      capacity: "more than its limits now allow in a month (about $1,665)",
      usedShare: 1,
    });
  });

  it("words the runners-up of each pick against the winner", () => {
    const quality = picks.picks.quality;
    expect(pickValueText("quality", quality.ranked[1]!, quality)).toMatch(/^\d+%$/);
    expect(pickValueText("quality", quality.ranked[1]!)).toMatch(/^\d+$/);
  });

  it("words speed as how much sooner the same work is done", () => {
    const timed = pickBestModels({
      routes: routes.slice(0, 2),
      grades: [],
      limits: [],
      benchmarks: {
        ...benchmarks,
        models: benchmarks.models.map((row) =>
          row.id === "apex-2"
            ? { ...row, outputTokensPerTask: 100_000 }
            : row.id === "solid-1"
              ? { ...row, outputTokensPerTask: 45_000 }
              : row,
        ),
      },
      now: NOW,
    });
    // Apex: 100,000 tokens at 50 a second is 2,000 s. Solid: 45,000 at 90 is 500 s.
    const description = describePick(timed.picks.speed, timed)!;
    expect(timed.picks.speed.winner?.label).toBe("Solid 1");
    expect(description.headline).toMatchObject({
      text: "4.0×",
      unit: "as fast as Apex 2 at generating benchmark output (estimated)",
    });
    expect(description.lines).toEqual([
      "90 tokens a second in public benchmarks",
      "Spends 45% of the tokens Apex 2 does on the same benchmark tasks",
      "93% of the top quality score",
    ]);
    expect(pickValueText("speed", timed.picks.speed.ranked[1]!, timed.picks.speed)).toBe(
      "4.0× as long · Public",
    );
    expect(pickBarShare("speed", timed.picks.speed.ranked[1]!, timed.picks.speed)).toBeCloseTo(
      0.25,
      5,
    );
  });

  it("never calls the winner slower than a model without a task size", () => {
    const timing = (rate: number) => ({
      responses: 200,
      outputTokens: 1_000 * rate,
      seconds: 1_000,
    });
    const timed = pickBestModels({
      routes: [
        { ...routes[0]!, timing: timing(114) },
        { ...routes[1]!, timing: timing(57) },
      ],
      grades: [],
      limits: [],
      benchmarks: {
        ...benchmarks,
        models: benchmarks.models.map((row) =>
          row.id === "solid-1" ? { ...row, outputTokensPerTask: 24_000 } : row,
        ),
      },
      now: NOW,
    });
    expect(timed.picks.speed.winner?.label).toBe("Solid 1");
    expect(describePick(timed.picks.speed, timed)!.lines).toEqual([
      "Measured over 200 of your answers",
      "Finishes the same benchmark work soonest (estimated), at 93% of the top quality score",
    ]);
  });

  it("names the user's sample and labels even a faster public runner-up", () => {
    const timed = pickBestModels({
      routes: [
        { ...routes[0]!, timing: { responses: 412, outputTokens: 400_000, seconds: 8_000 } },
        routes[1]!,
      ],
      grades: [],
      limits: [],
      benchmarks,
      now: NOW,
    });
    const speed = timed.picks.speed;
    expect(speed.winner?.label).toBe("Apex 2");
    expect(describePick(speed, timed)?.lines[0]).toMatch(/measured over 412 of your answers/i);
    expect(pickValueText("speed", speed.ranked[1]!, speed)).toContain("Public");
  });

  it("says when speed is a public figure", () => {
    const description = describePick(picks.picks.speed, picks)!;
    expect(description.headline).toMatchObject({ text: "90", unit: "output tokens per second" });
    expect(description.badge).toBeNull();
    expect(description.lines).toEqual([
      "Public benchmark throughput",
      "1.8× Apex 2's speed, at 93% of the top quality score",
    ]);
  });

  it("describes a subscription model by its cost and how fast it uses the limit", () => {
    const cloudOnly = pickBestModels({
      routes: routes.slice(0, 2),
      grades: [],
      limits: [
        {
          instanceId: "two",
          id: "primary",
          label: "Weekly",
          kind: "weekly",
          usedPercent: 40,
          resetsAtMs: NOW + 3 * 24 * 60 * 60 * 1000,
          durationMs: 7 * 24 * 60 * 60 * 1000,
        },
      ],
      benchmarks,
      usageSince: () => routes,
      now: NOW,
    });
    const pick = cloudOnly.picks.frugal;
    const description = describePick(pick, cloudOnly)!;
    expect(pick.winner?.label).toBe("Solid 1");
    expect(description.headline).toMatchObject({
      text: "$30.00",
      unit: "per 1M output tokens with their context, at API prices",
    });
    // $90 bought 40% of the week: a percent is $2.25, so $30 of work is about 13%.
    expect(description.lines).toEqual([
      "Lowest estimated cost for comparable work",
      "93% of the top quality score · Apex 2 costs ~3.3× as much per output token including input",
      "1M output tokens uses about 13% of your Weekly limit, 60% left",
      "Plan price or coverage unknown. Showing the API estimate.",
    ]);
    expect(pickBarShare("frugal", pick.ranked[1]!, pick)).toBeCloseTo(0.3, 5);
  });

  it("names the effort a benchmark score was measured at", () => {
    const atEffort = pickBestModels({
      routes: routes.slice(0, 1),
      grades: [],
      limits: [],
      benchmarks: {
        ...benchmarks,
        models: benchmarks.models.map((row) =>
          row.id === "apex-2"
            ? { ...row, scores: { index: 71 }, scoreEfforts: { index: "xhigh" } }
            : row,
        ),
      },
      now: NOW,
    });
    expect(describePick(atEffort.picks.quality, atEffort)!.headline).toMatchObject({
      text: "71",
      unit: "Index, xhigh effort",
    });
  });

  it("names what the picks rest on", () => {
    expect(picksBasis(picks, benchmarks)).toBe(
      "2 models scored · your last 30 days of usage · 6 rated subagent tasks · public benchmarks from Nov 10",
    );
  });

  it("has nothing to say without a winner", () => {
    const empty = pickBestModels({ routes: [], grades: [], limits: [], benchmarks, now: NOW });
    expect(describePick(empty.picks.quality, empty)).toBeNull();
  });
});
