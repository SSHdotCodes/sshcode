import {
  ProviderDriverKind,
  ProviderInstanceId,
  UsageLimitSourceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { unavailableGoogleLimits } from "@t3tools/shared/usageLimits";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { formatOutOfCredit } from "@t3tools/client-runtime/providerHealth";
import { accountUnavailable } from "../provider/accountAvailability.ts";
import { agentUsageLimits } from "./agentAnswers.ts";
import { collectUsageLimits, UsageLimitsResult } from "./OrchestratorUsageLimits.ts";

const decodeUsageLimits = Schema.decodeUnknownSync(UsageLimitsResult);

describe("usage limits report", () => {
  const checkedAt = "2026-11-10T12:00:00.000Z";
  const now = Date.parse(checkedAt);
  const window = {
    id: "seven_day",
    kind: "weekly",
    label: "Weekly Fable",
    usedPercent: 87,
    recentPercentPerHour: 13,
    resetsAt: "2026-11-11T12:00:00.000Z",
  } as const;
  const provider: ServerProvider = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: { checkedAt, windows: [window] },
  };

  it.each([
    [13, 60],
    [26, 30],
    [13 / 3, 180],
  ])("reports a run-out estimate at %s points per hour", (recentPercentPerHour, minutes) => {
    const result = collectUsageLimits(
      [{ ...provider, usageLimits: { checkedAt, windows: [{ ...window, recentPercentPerHour }] } }],
      [],
      now,
      {},
    );
    expect(result.providers[0]?.windows[0]).toMatchObject({ runOutInMinutes: minutes });
    expect(result.providers[0]?.windows[0]?.recentPercentPerHour).toBe(recentPercentPerHour);
    expect(result.providers[0]?.pace?.pointsPerHour).toBe(recentPercentPerHour);
    expect(result.providers[0]?.pace?.note).toContain(`runs out in ${minutes} min`);
  });

  it.each([
    { recentPercentPerHour: undefined },
    { recentPercentPerHour: 4 },
    { resetsAt: "2026-11-10T12:30:00.000Z" },
    { limited: true },
    { usedPercent: 100 },
  ])("omits run-out estimates without an active recent projection: %j", (overrides) => {
    expect(
      collectUsageLimits(
        [{ ...provider, usageLimits: { checkedAt, windows: [{ ...window, ...overrides }] } }],
        [],
        now,
        {},
      ).providers[0]?.windows[0]?.runOutInMinutes,
    ).toBeUndefined();
  });

  it("keeps forecast inputs out of the tool result after a flat interval", () => {
    const paused = {
      ...window,
      recentPercentPerHour: undefined,
      recentUsageFlat: true as const,
      lastWeekUsedPercent: 40,
    };
    const result = collectUsageLimits(
      [{ ...provider, usageLimits: { checkedAt, windows: [paused] } }],
      [],
      now,
      {},
    );
    expect(result.providers[0]?.windows[0]).not.toHaveProperty("recentUsageFlat");
    expect(result.providers[0]?.windows[0]).not.toHaveProperty("recentPaceComparison");
    expect(result.providers[0]?.windows[0]).not.toHaveProperty("dailyRise");
    expect(result.providers[0]?.windows[0]).not.toHaveProperty("lastWeekUsedPercent");
    expect(result.providers[0]?.windows[0]?.runOutInMinutes).toBeUndefined();
    expect(result.providers[0]?.pace).toBeUndefined();
  });

  it("does not present a stale estimate as current pace", () => {
    const row = collectUsageLimits([provider], [], now + 11 * 60_000, {}).providers[0];
    expect(row?.stale).toBe(true);
    expect(row?.windows[0]?.runOutInMinutes).toBeUndefined();
    expect(row?.windows[0]?.recentPercentPerHour).toBe(13);
    expect(row?.pace).toEqual({ note: "Stale reading; pace is not current." });
  });

  it("reports why native and hub Google plans have no windows, even after a day", () => {
    const driver = ProviderDriverKind.make("antigravity");
    const usageLimits = unavailableGoogleLimits(checkedAt);
    const report = collectUsageLimits(
      [{ ...provider, driver, instanceId: ProviderInstanceId.make("google_pro"), usageLimits }],
      [
        {
          id: UsageLimitSourceId.make("hub"),
          kind: "cliproxy",
          label: "Hub",
          checkedAt,
          accounts: [{ id: "Google Ultra", driver, usageLimits }],
        },
      ],
      now + 24 * 60 * 60_000,
      {},
    );
    for (const plan of [report.providers[0], report.sources[0]?.accounts[0]]) {
      expect(plan).toMatchObject({
        stale: false,
        windows: [],
        unavailable: {
          reason: "unsupported",
          message: "Google doesn't share limits with apps yet",
        },
      });
      expect(plan).not.toHaveProperty("pace");
    }
  });

  it("includes the estimate in extra usage source accounts too", () => {
    const result = collectUsageLimits(
      [],
      [
        {
          id: UsageLimitSourceId.make("hub"),
          kind: "cliproxy",
          label: "Hub",
          checkedAt,
          accounts: [
            { id: "a", driver: provider.driver, usageLimits: { checkedAt, windows: [window] } },
          ],
        },
      ],
      now,
      {},
    );
    expect(result.sources[0]?.accounts[0]?.windows[0]?.runOutInMinutes).toBe(60);
    expect(result.sources[0]?.accounts[0]?.pace).toMatchObject({
      label: "Weekly Fable",
      pointsPerHour: 13,
      runsOutAt: "2026-11-10T13:00:00.000Z",
    });
  });

  it("reports account failure even without a quota reading", () => {
    const report = collectUsageLimits(
      [
        {
          instanceId: ProviderInstanceId.make("kimi"),
          driver: ProviderDriverKind.make("acpRegistry"),
          enabled: true,
          installed: true,
          version: null,
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-11-08T12:00:00.000Z",
          models: [],
          slashCommands: [],
          skills: [],
          recentFailure: {
            kind: "billing_error",
            message: "Budget exhausted.",
            occurredAt: "2026-11-08T12:00:00.000Z",
            resetAt: "2026-11-08T18:00:00.000Z",
          },
        },
      ],
      [],
      Date.parse("2026-11-08T12:00:00.000Z"),
      {},
    );
    expect(report.providers[0]?.accountUnavailable).toEqual({
      reason: "Budget exhausted.",
      recheckAt: "2026-11-08T18:00:00.000Z",
    });
    expect(report.providers[0]?.windows).toEqual([]);
    const original = report.providers[0]!;
    const failure = {
      kind: "billing_error",
      outOfCredit: true,
      message: "Budget exhausted.",
      occurredAt: original.checkedAt!,
    } as const;
    const provider = {
      instanceId: original.providerInstanceId,
      driver: original.driver,
      enabled: true,
      checkedAt: original.checkedAt,
      recentFailure: failure,
    } as ServerProvider;
    expect(
      collectUsageLimits([provider], [], Date.parse("2030-01-01"), {}).providers[0]
        ?.accountUnavailable?.reason,
    ).toBe(formatOutOfCredit(failure, Date.parse("2030-01-01")));
    expect(accountUnavailable(provider, Date.parse("2030-01-01"))).toEqual({
      reason: formatOutOfCredit(failure, Date.parse("2030-01-01")),
    });
  });
  it("reports a confirmed sign-out with its sign-in command for as long as it stands", () => {
    const reason =
      "Signed out. Sign in again with `CLAUDE_CONFIG_DIR=/Users/me/.claude-work claude auth login`.";
    const provider: ServerProvider = {
      instanceId: ProviderInstanceId.make("claudeAgent_work"),
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Work",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-11-22T19:58:00.000Z",
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt: "2026-11-22T10:00:00.000Z",
        windows: [{ id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 40 }],
        unavailable: { reason: "probeFailed" },
      },
      // Confirmed by a limits read that failed too: no retry time.
      recentFailure: {
        kind: "authentication_error",
        message: reason,
        occurredAt: "2026-11-22T19:57:50.479Z",
      },
    };
    const nextDay = Date.parse("2026-11-23T19:57:50.479Z");
    expect(accountUnavailable(provider, nextDay)).toEqual({ reason });
    expect(
      collectUsageLimits([provider], [], nextDay, {}).providers[0]?.accountUnavailable,
    ).toEqual({ reason });
  });

  it("reports an unauthenticated provider with cached windows as unavailable and hides stale bars", () => {
    const signedOut: ServerProvider = {
      ...provider,
      auth: { status: "unauthenticated" },
      usageLimits: { checkedAt, windows: [window] },
    };
    const row = collectUsageLimits([signedOut], [], now, {}).providers[0];
    expect(row?.accountUnavailable).toEqual({ reason: "Provider is not authenticated." });
    expect(row?.windows).toEqual([]);
    expect(row?.stale).toBe(true);
    expect(row?.pace).toBeUndefined();
  });

  it.each([false, true])(
    "carries the %s provider verdict even when the used percentage rounds to 100",
    (limited) => {
      const checkedAt = "2026-10-27T12:00:00.000Z";
      const provider: ServerProvider = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt,
        models: [],
        slashCommands: [],
        skills: [],
        usageLimits: {
          checkedAt,
          windows: [
            { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 100, limited },
          ],
        },
      };
      const report = collectUsageLimits([provider], [], Date.parse(checkedAt), {});
      expect(report.providers[0]?.windows[0]).toMatchObject({ usedPercent: 100, limited });
    },
  );

  it("keeps the no-incident payload byte-identical and measures one incident's cost", () => {
    const baseline = collectUsageLimits([provider], [], now, {});
    const baselineJson = JSON.stringify(baseline);
    expect(baselineJson).toBe(
      JSON.stringify({
        createdAt: checkedAt,
        providers: [
          {
            providerInstanceId: "claudeAgent",
            driver: "claudeAgent",
            displayName: "claudeAgent",
            checkedAt,
            stale: false,
            windows: [
              {
                kind: "weekly",
                label: "Weekly Fable",
                usedPercent: 87,
                recentPercentPerHour: 13,
                resetsAt: "2026-11-11T12:00:00.000Z",
                runOutInMinutes: 60,
                recentPace: "+13/h, runs out 11-10 13:00Z",
              },
            ],
            pace: {
              note: "Weekly Fable: 13 percentage points/h, runs out in 60 min, before its reset.",
              label: "Weekly Fable",
              pointsPerHour: 13,
              runsOutAt: "2026-11-10T13:00:00.000Z",
            },
          },
        ],
        sources: [],
      }),
    );
    expect("incident" in baseline.providers[0]!).toBe(false);

    const withIncident = collectUsageLimits(
      [
        {
          ...provider,
          incident: {
            title: "STATUSPAGE_MARKER_DO_NOT_LEAK",
            since: "2026-11-10T20:35:00.000Z",
            url: "https://status.example/incident",
            impact: "major",
          },
        },
      ],
      [],
      now,
      {},
    );
    const note = withIncident.providers[0]?.incident;
    expect(note).toBe("major incident since Nov 10, 8:35 PM UTC");
    expect(JSON.stringify(withIncident)).not.toContain("STATUSPAGE_MARKER_DO_NOT_LEAK");
    const addedBytes =
      new TextEncoder().encode(JSON.stringify(withIncident)).length -
      new TextEncoder().encode(baselineJson).length;
    expect(addedBytes).toBe(
      new TextEncoder().encode(',"incident":').length +
        new TextEncoder().encode(JSON.stringify(note)).length,
    );
    expect(addedBytes).toBe(54);
  });

  it("keeps pace on the usage_limits contract", () => {
    const result = collectUsageLimits([provider], [], now, {});
    expect(decodeUsageLimits(result).providers[0]?.pace).toEqual(result.providers[0]?.pace);
  });

  it("projects exhaustion past three hours without a minute count", () => {
    const row = collectUsageLimits(
      [
        {
          ...provider,
          usageLimits: { checkedAt, windows: [{ ...window, recentPercentPerHour: 4 }] },
        },
      ],
      [],
      now,
      {},
    ).providers[0];
    expect(row?.windows[0]?.runOutInMinutes).toBeUndefined();
    expect(row?.pace).toEqual({
      note: "Weekly Fable: 4 percentage points/h, runs out before its reset.",
      label: "Weekly Fable",
      pointsPerHour: 4,
      runsOutAt: "2026-11-10T15:15:00.000Z",
    });
  });

  it.each([
    {
      name: "lands on the reset",
      resetsAt: "2026-11-10T13:00:00.000Z",
      runsOut: false,
    },
    {
      name: "lands one millisecond after the projected empty time",
      resetsAt: "2026-11-10T13:00:00.001Z",
      runsOut: true,
    },
  ])("treats a reset boundary as $name", ({ resetsAt, runsOut }) => {
    const pace = collectUsageLimits(
      [{ ...provider, usageLimits: { checkedAt, windows: [{ ...window, resetsAt }] } }],
      [],
      now,
      {},
    ).providers[0]?.pace;
    expect(pace?.runsOutAt).toBe(runsOut ? "2026-11-10T13:00:00.000Z" : undefined);
    expect(pace?.note).toContain(runsOut ? "runs out in 60 min" : "unused allowance expires");
    expect(pace?.note).not.toContain(runsOut ? "unused allowance" : "runs out");
  });

  it("calls a passed reset stale and drops its pace figures", () => {
    const row = collectUsageLimits(
      [
        {
          ...provider,
          usageLimits: {
            checkedAt,
            windows: [{ ...window, resetsAt: "2026-11-10T11:59:00.000Z" }],
          },
        },
      ],
      [],
      now,
      {},
    ).providers[0];
    expect(row?.stale).toBe(true);
    expect(row?.windows[0]?.runOutInMinutes).toBeUndefined();
    expect(row?.pace).toEqual({ note: "Stale reading; pace is not current." });
  });

  it("puts each limit's own pace in a few words, and none on a reading that is not current", () => {
    const words = (changes: Record<string, unknown>, limits: Record<string, unknown> = {}) =>
      collectUsageLimits(
        [
          {
            ...provider,
            usageLimits: { checkedAt, windows: [{ ...window, ...changes }], ...limits },
          } as ServerProvider,
        ],
        [],
        now,
        {},
      ).providers[0]?.windows[0]?.recentPace;
    expect(words({})).toBe("+13/h, runs out 11-10 13:00Z");
    // One that lasts to its reset has only a pace, however small.
    expect(words({ usedPercent: 10, recentPercentPerHour: 0.0432 })).toBe("+0.043/h");
    expect(words({ usedPercent: 10, recentPaceComparison: { previous: 4, latest: 16 } })).toBe(
      "+13/h, last hour +4/h then +16/h, runs out 11-10 18:55Z",
    );
    const reset = { resetsAt: "2026-11-10T14:00:00.000Z", recentPercentPerHour: undefined };
    expect(words({ ...reset, recentUsageFlat: true })).toBe("no rise in 30 min");
    expect(words({ ...reset })).toBeUndefined();
    expect(words({}, { refreshing: true })).toBeUndefined();
    expect(words({}, { checkedAt: "2026-11-10T01:00:00.000Z" })).toBeUndefined();
  });

  it("names session and weekly pace separately", () => {
    const pace = collectUsageLimits(
      [
        {
          ...provider,
          usageLimits: {
            checkedAt,
            windows: [
              {
                id: "five_hour",
                kind: "session" as const,
                label: "Session",
                usedPercent: 90,
                recentPercentPerHour: 20,
                resetsAt: "2026-11-10T18:00:00.000Z",
              },
              window,
            ],
          },
        },
      ],
      [],
      now,
      {},
    ).providers[0]?.pace;
    expect(pace).toMatchObject({
      label: "Session",
      pointsPerHour: 20,
      runsOutAt: "2026-11-10T12:30:00.000Z",
    });
    expect(pace?.note).toBe(
      "Session: 20 percentage points/h, runs out in 30 min, before its reset. Weekly Fable: 13 percentage points/h, runs out in 60 min, before its reset.",
    );
    expect(pace?.note).not.toContain("33");
    const capped = collectUsageLimits(
      [
        {
          ...provider,
          usageLimits: {
            checkedAt,
            windows: [1, 2, 3].map((index) => ({
              id: `extra-${index}`,
              kind: "weekly" as const,
              label: `Plan ${index}`,
              usedPercent: 80,
              recentPercentPerHour: index,
              resetsAt: "2026-11-12T12:00:00.000Z",
            })),
          },
        },
      ],
      [],
      now,
      {},
    ).providers[0]?.pace;
    expect(capped?.label).toBe("Plan 3");
    expect(capped?.pointsPerHour).toBe(3);
    expect(capped?.note).toContain("Plan 3:");
    expect(capped?.note).toContain("Plan 2:");
    expect(capped?.note).toContain("1 more window has measured pace.");
    expect(capped?.note).not.toContain("Plan 1:");
  });

  it("reports each plan and each matching account on its own", () => {
    const codex: ServerProvider = {
      ...provider,
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      displayName: "Codex",
      usageLimits: {
        checkedAt,
        windows: [{ ...window, label: "Weekly Codex", recentPercentPerHour: 5, usedPercent: 50 }],
      },
    };
    const report = collectUsageLimits(
      [provider, codex],
      [
        {
          id: UsageLimitSourceId.make("hub"),
          kind: "cliproxy",
          label: "Hub",
          checkedAt,
          accounts: [
            {
              id: "person@example.com",
              driver: provider.driver,
              email: "person@example.com",
              usageLimits: {
                checkedAt,
                credentialFingerprint: "fingerprint-secret",
                windows: [window],
                resetCredits: {
                  availableCount: 1,
                  nextExpiresAt: "2026-11-10T14:00:00.000Z",
                  nextCreditId: "credit-secret",
                },
              },
            },
            {
              id: "same-numbers",
              driver: provider.driver,
              usageLimits: {
                checkedAt,
                credentialFingerprint: "other-fingerprint",
                windows: [window],
              },
            },
          ],
        },
      ],
      now,
      {},
    );
    expect(report.providers.map((row) => row.pace?.label)).toEqual([
      "Weekly Fable",
      "Weekly Codex",
    ]);
    expect(report.providers[1]?.pace?.pointsPerHour).toBe(5);
    expect(report.sources[0]?.accounts).toHaveLength(2);
    expect(report.sources[0]?.accounts.map((account) => account.pace?.pointsPerHour)).toEqual([
      13, 13,
    ]);
    const leaked = JSON.stringify(report.sources[0]?.accounts);
    expect(leaked).not.toContain("person@example.com");
    expect(leaked).not.toContain("fingerprint-secret");
    expect(leaked).not.toContain("credit-secret");
    expect(leaked).not.toContain("switch");
  });

  it("says when a reading has no usable samples", () => {
    const limits = (windows: ServerProvider["usageLimits"]) =>
      collectUsageLimits([{ ...provider, usageLimits: windows }], [], now, {}).providers[0]?.pace;
    expect(
      limits({ checkedAt, windows: [{ ...window, recentPercentPerHour: undefined }] }),
    ).toBeUndefined();
    expect(
      limits({
        checkedAt,
        windows: [
          {
            ...window,
            recentPercentPerHour: undefined,
            recentPaceComparison: { previous: 0, latest: 0 },
          },
        ],
      }),
    ).toBeUndefined();
    expect(
      limits({
        checkedAt,
        windows: [{ ...window, id: "spent", usedPercent: 100, limited: true }],
      }),
    ).toBeUndefined();
  });

  it("quotes a half-hour comparison when an hour rate was not measured", () => {
    const pace = collectUsageLimits(
      [
        {
          ...provider,
          usageLimits: {
            checkedAt,
            windows: [
              {
                ...window,
                recentPercentPerHour: undefined,
                recentPaceComparison: { previous: 4, latest: 16 },
                modelIds: ["claude-opus-secret"],
              },
            ],
          },
        },
      ],
      [],
      now,
      {},
    ).providers[0]?.pace;
    expect(pace).toEqual({
      note: "Weekly Fable: Picking up, 4 → 16 percentage points/h.",
      label: "Weekly Fable",
    });
    expect(JSON.stringify(pace)).not.toContain("claude-opus-secret");
    const similar = collectUsageLimits(
      [
        {
          ...provider,
          usageLimits: {
            checkedAt,
            windows: [
              {
                ...window,
                recentPercentPerHour: undefined,
                recentPaceComparison: { previous: 4, latest: 6 },
              },
            ],
          },
        },
      ],
      [],
      now,
      {},
    ).providers[0]?.pace;
    expect(similar?.note).toBe("Weekly Fable: Similar pace, 4 → 6 percentage points/h.");
    expect(similar).not.toHaveProperty("pointsPerHour");
  });

  it("names a flat allowance that expires at a near reset", () => {
    const soon = collectUsageLimits(
      [
        {
          ...provider,
          usageLimits: {
            checkedAt,
            windows: [
              {
                ...window,
                recentPercentPerHour: undefined,
                recentUsageFlat: true,
                resetsAt: "2026-11-10T14:00:00.000Z",
              },
            ],
          },
        },
      ],
      [],
      now,
      {},
    ).providers[0]?.pace;
    expect(soon).toEqual({
      note: "Weekly Fable: no rise in at least 30 min, unused allowance expires at the reset.",
      label: "Weekly Fable",
      unusedExpiresAt: "2026-11-10T14:00:00.000Z",
    });
  });

  it.each([{ refreshing: true }, { unavailable: { reason: "probeFailed" } }] as const)(
    "a cached reading cannot predict exhaustion during a refresh or failure: %j",
    (probe) => {
      const result = collectUsageLimits(
        [{ ...provider, usageLimits: { checkedAt, windows: [window], ...probe } }],
        [],
        now,
        {},
      );
      const compact = agentUsageLimits(result).providers[0]!;
      expect.soft(compact.stale || compact.unavailable !== undefined).toBe(true);
      expect.soft(result.providers[0]?.windows[0]?.runOutInMinutes).toBeUndefined();
      expect(compact.windows.join(" ")).not.toContain("runs out");
    },
  );

  it("keeps near-100% usage warnings on a stale, refreshing, or failed reading while dropping only the forecast", () => {
    const nearFull = { ...window, usedPercent: 98.5, limited: false, recentPercentPerHour: 13 };
    const maxed = { ...window, usedPercent: 100, limited: true, recentPercentPerHour: 13 };
    for (const variant of [
      { checkedAt: "2026-11-10T10:00:00.000Z" }, // stale by age
      { checkedAt, refreshing: true as const },
      { checkedAt, unavailable: { reason: "probeFailed" as const } },
    ]) {
      const result = collectUsageLimits(
        [
          {
            ...provider,
            usageLimits: { ...variant, windows: [nearFull, maxed] },
          },
        ],
        [],
        now,
        {},
      );
      const compact = agentUsageLimits(result).providers[0]!;
      expect(result.providers[0]?.windows[0]?.runOutInMinutes).toBeUndefined();
      expect(compact.windows[0]).toContain("98.5% used");
      expect(compact.windows[0]).not.toContain("runs out");
      expect(compact.windows[1]).toContain("100% used, limited");
      expect(compact.windows[1]).not.toContain("runs out");
    }
  });

  it("withholds pace figures while a probe is in progress or failed", () => {
    const refreshing = collectUsageLimits(
      [
        {
          ...provider,
          usageLimits: { checkedAt, refreshing: true, windows: [window] },
        },
      ],
      [],
      now,
      {},
    ).providers[0];
    expect(refreshing?.windows[0]?.recentPercentPerHour).toBe(13);
    expect(refreshing?.pace).toEqual({ note: "Stale reading; pace is not current." });
    const failed = collectUsageLimits(
      [
        {
          ...provider,
          usageLimits: {
            checkedAt,
            windows: [window],
            unavailable: { reason: "probeFailed" },
          },
        },
      ],
      [],
      now,
      {},
    ).providers[0]?.pace;
    expect(failed).toEqual({ note: "Limits unavailable; pace is not current." });
  });

  it("mentions a banked reset only when it expires within 12 hours", () => {
    const soon = collectUsageLimits(
      [
        {
          ...provider,
          usageLimits: {
            checkedAt,
            windows: [{ ...window, recentPercentPerHour: undefined }],
            resetCredits: {
              availableCount: 2,
              nextExpiresAt: "2026-11-10T18:00:00.000Z",
              nextCreditId: "credit-secret",
            },
          },
        },
      ],
      [],
      now,
      {},
    ).providers[0]?.pace;
    expect(soon).toEqual({
      note: "2 unused banked resets expire soon.",
      unusedExpiresAt: "2026-11-10T18:00:00.000Z",
    });
    expect(JSON.stringify(soon)).not.toContain("credit-secret");
    const later = collectUsageLimits(
      [
        {
          ...provider,
          usageLimits: {
            checkedAt,
            windows: [{ ...window, recentPercentPerHour: undefined }],
            resetCredits: {
              availableCount: 1,
              nextExpiresAt: "2026-11-12T12:00:00.000Z",
            },
          },
        },
      ],
      [],
      now,
      {},
    ).providers[0]?.pace;
    expect(later).toBeUndefined();
  });

  it("offers no banked reset whose expiry has passed", () => {
    const offered = (nextExpiresAt: string) => {
      const usageLimits = {
        checkedAt,
        windows: [window],
        resetCredits: { availableCount: 1, nextExpiresAt },
      };
      return collectUsageLimits([{ ...provider, usageLimits }], [], now, {}).providers[0]
        ?.resetCredits;
    };
    expect(offered("2026-11-10T12:01:00.000Z")?.availableCount).toBe(1);
    expect(offered(checkedAt)).toBeUndefined();
  });
});
