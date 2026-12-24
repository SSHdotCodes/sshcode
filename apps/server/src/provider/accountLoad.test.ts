import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { pickAccountForNewSession } from "@t3tools/shared/accountBalance";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  accountLoadMoved,
  makeAccountLoadTracker,
  roundedAccountLoad,
  usualSessionPercentPerHour,
} from "./accountLoad.ts";

const START = Date.parse("2026-12-23T12:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const iso = (at: number) => DateTime.formatIso(DateTime.makeUnsafe(at));
const opus = "claude-opus-5-6";
const fable = "claude-fable-5-2";
const id = ProviderInstanceId.make("claudeAgent");

const weekly = (more: Partial<ServerProviderUsageWindow> = {}): ServerProviderUsageWindow => ({
  id: "weekly",
  kind: "weekly",
  label: "Weekly",
  usedPercent: 40,
  windowDurationMins: 10_080,
  ...more,
});

const provider = (
  readAt: number,
  windows: ReadonlyArray<ServerProviderUsageWindow>,
  more: Partial<ServerProvider> = {},
): ServerProvider => ({
  instanceId: id,
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated", label: "Claude Ultra Subscription" },
  checkedAt: iso(readAt),
  models: [opus, fable].map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
  slashCommands: [],
  skills: [],
  usageLimits: { checkedAt: iso(readAt), windows },
  ...more,
});
const runs = (count: number, model = opus, name = "run") =>
  Array.from({ length: count }, (_, index) => ({
    runId: `${name}-${index}`,
    instanceId: id,
    model,
  }));

describe("makeAccountLoadTracker", () => {
  it("knows nothing about an idle account that was never measured", () => {
    const tracker = makeAccountLoadTracker(START);
    tracker.running([], START);
    expect(tracker.loadOf(provider(START, [weekly()]), START)).toBeUndefined();
    // Published figures from before do not outlive that.
    const published = { running: 9, windows: [] };
    expect(
      tracker.withLoad({ ...provider(START, [weekly()]), accountLoad: published }, START),
    ).not.toHaveProperty("accountLoad");
  });

  it("counts a pick from the moment it is made, and its run in its place", () => {
    const tracker = makeAccountLoadTracker(START);
    const running = (now: number) => tracker.loadOf(provider(START, [weekly()]), now)?.running ?? 0;
    tracker.running(runs(2), START);
    tracker.starting(id, opus, START + 1_000);
    tracker.starting(id, opus, START + 1_000);
    expect(running(START + 1_000)).toBe(4);
    // One of the two shows up, then the other.
    tracker.running(runs(3), START + 5_000);
    expect(running(START + 5_000)).toBe(4);
    tracker.running(runs(4), START + 10_000);
    expect(running(START + 10_000)).toBe(4);
    tracker.running(runs(1), START + 15_000);
    expect(running(START + 15_000)).toBe(1);
    // A pick that never becomes a run is forgotten.
    tracker.starting(id, opus, START + 20_000);
    tracker.running(runs(1), START + 20_000 + 2 * MINUTE);
    expect(running(START + 20_000 + 2 * MINUTE)).toBe(1);
  });

  it("adds to the measured pace what started since, and takes off what stopped", () => {
    const at = START + 2 * HOUR;
    const perHour = (before: number, after: number, pace: number) => {
      const tracker = makeAccountLoadTracker(START);
      tracker.running(runs(before), START);
      tracker.running(runs(after), at);
      return tracker.loadOf(provider(at, [weekly({ recentPercentPerHour: pace })]), at + MINUTE)!
        .windows[0]!.percentPerHour;
    };
    expect(perHour(10, 10, 5)).toBeCloseTo(5);
    expect(perHour(10, 30, 5)).toBeCloseTo(15);
    expect(perHour(10, 0, 5)).toBeCloseTo(0);
    // The other computer's ten points an hour stay.
    expect(perHour(10, 0, 15)).toBeCloseTo(10);
  });

  it("counts a storm the next reading has only begun to show", () => {
    const tracker = makeAccountLoadTracker(START);
    const at = START + 2 * HOUR;
    tracker.running(runs(30), at);
    // Five minutes in, the pace over the last hour is a twelfth of what now runs.
    const read = at + 5 * MINUTE;
    const load = tracker.loadOf(provider(read, [weekly({ recentPercentPerHour: 1.25 })]), read)!;
    expect(load.windows[0]!.percentPerHour).toBeCloseTo(15);
  });

  it("only counts sessions on models a limit covers, Fable twice", () => {
    const tracker = makeAccountLoadTracker(START);
    tracker.running([...runs(4), ...runs(3, fable, "fable")], START);
    const load = tracker.loadOf(
      provider(START, [weekly(), weekly({ id: "fable", label: "Weekly · Fable" })]),
      START,
    )!;
    expect(load.running).toBe(7);
    expect(load.windows.map((window) => window.percentPerHour)).toEqual([5, 3]);
  });

  it("learns what a session of this account uses, within reason", () => {
    const learned = (pace: number, sessions: number) => {
      const tracker = makeAccountLoadTracker(START);
      tracker.running(runs(sessions), START);
      let at = START;
      for (let read = 1; read <= 24; read++) {
        at = START + read * 5 * MINUTE;
        tracker.observe([provider(at, [weekly({ recentPercentPerHour: pace })])], at);
      }
      return tracker.loadOf(provider(at, [weekly({ recentPercentPerHour: pace })]), at)!.windows[0]!
        .sessionPercentPerHour;
    };
    expect(learned(20, 20)).toBeGreaterThan(0.95);
    expect(learned(4, 20)).toBeLessThan(0.22);
    // One session next to a busy other computer: capped at four times the usual half point.
    expect(learned(40, 1)).toBe(2);
  });

  it("keeps a refusal for as long as it holds, after other work on the account answers", () => {
    const tracker = makeAccountLoadTracker(START);
    const refused = (now: number, readAt = START) =>
      tracker.loadOf(provider(readAt, [weekly()]), now)?.refused?.kind;
    const failing = (kind: "usage_limit" | "provider_error", at: number, resetAt: number) =>
      provider(START, [weekly()], {
        recentFailure: { kind, message: "No.", occurredAt: iso(at), resetAt: iso(resetAt) },
      });
    const healthy = (readAt = START) => provider(readAt, [weekly()]);

    const at = START + MINUTE;
    expect(tracker.observe([failing("provider_error", at, at + 5 * MINUTE)], at)).toBe(true);
    expect(tracker.observe([healthy()], at + 2_000)).toBe(false);
    expect(refused(at + 2 * MINUTE)).toBe("failing");
    // The same trouble again moments later is no news to anyone.
    expect(
      tracker.observe([failing("provider_error", at + 5_000, at + 6 * MINUTE)], at + 5_000),
    ).toBe(false);
    expect(refused(at + 4 * MINUTE)).toBeUndefined();

    const limit = START + 10 * MINUTE;
    tracker.observe([failing("usage_limit", limit, limit + 3 * HOUR)], limit);
    tracker.observe([healthy()], limit + 2_000);
    expect(refused(limit + 2 * HOUR)).toBe("limit");
    // An overload in between does not end it early.
    tracker.observe(
      [failing("provider_error", limit + MINUTE, limit + 6 * MINUTE)],
      limit + MINUTE,
    );
    expect(refused(limit + 2 * HOUR)).toBe("limit");
    // A reading taken since then knows better.
    expect(tracker.observe([healthy(limit + 5 * MINUTE)], limit + 5 * MINUTE)).toBe(true);
    expect(refused(limit + 6 * MINUTE, limit + 5 * MINUTE)).toBeUndefined();
  });

  it("sends one session first to an account that refused while its reading shows room", () => {
    const tracker = makeAccountLoadTracker(START);
    const shown = (now: number) => tracker.loadOf(provider(now, [weekly()]), now)?.refused?.kind;
    const observe = (now: number, refusedAt?: number, resetAt?: number) =>
      tracker.observe(
        [
          provider(
            now,
            [weekly()],
            refusedAt === undefined
              ? {}
              : {
                  recentFailure: {
                    kind: "usage_limit",
                    message: "No.",
                    occurredAt: iso(refusedAt),
                    ...(resetAt === undefined ? {} : { resetAt: iso(resetAt) }),
                  },
                },
          ),
        ],
        now,
      );
    // It holds twice as long each time the first try after it is refused too.
    let at = START;
    for (const hold of [5, 10, 20, 40, 60, 60]) {
      observe(at, at);
      observe(at + 1_000, at + 1_000);
      const over = at + 1_000 + hold * MINUTE;
      observe(over - 2_000, at + 1_000);
      expect(shown(over - 2_000)).toBe("limit");
      observe(over, at + 1_000);
      // The account still shows its last failure, which is no new one.
      observe(over + 1, at + 1_000);
      expect(shown(over)).toBeUndefined();
      tracker.starting(id, opus, over);
      expect(shown(over)).toBe("limit");
      at = over + MINUTE;
    }
    // One that is not turned away clears it for all, and the next refusal starts small again.
    expect(observe(at + MINUTE)).toBe(false);
    expect(observe(at + 2 * MINUTE)).toBe(true);
    tracker.starting(id, opus, at + 2 * MINUTE);
    expect(shown(at + 2 * MINUTE)).toBeUndefined();
    at += 10 * MINUTE;
    observe(at, at);
    observe(at + 5 * MINUTE, at);
    expect(shown(at + 5 * MINUTE)).toBeUndefined();

    // A reset the provider named brings a new allowance: nothing to try first.
    at += 10 * MINUTE;
    observe(at, at, at + HOUR);
    observe(at + HOUR);
    tracker.starting(id, opus, at + HOUR);
    expect(shown(at + HOUR)).toBeUndefined();
    // Nor after one its next reading shows as used up, with other work still answering.
    at += 2 * HOUR;
    observe(at, at, at + 3 * HOUR);
    const usedUp = weekly({ usedPercent: 100, limited: true });
    tracker.observe([provider(at + 5 * MINUTE, [usedUp])], at + 5 * MINUTE);
    tracker.starting(id, opus, at + 3 * HOUR);
    expect(shown(at + 3 * HOUR)).toBeUndefined();
  });

  it("goes on with the session costs an earlier start learned", () => {
    const first = makeAccountLoadTracker(START);
    first.running(runs(20), START);
    let now = START;
    for (let count = 1; count <= 24; count++) {
      now = START + count * 5 * MINUTE;
      first.observe([provider(now, [weekly({ recentPercentPerHour: 20 })])], now);
    }
    const cost = (tracker: ReturnType<typeof makeAccountLoadTracker>) => {
      tracker.running(runs(1), now);
      return tracker.loadOf(provider(now, [weekly()]), now)!.windows[0]!.sessionPercentPerHour;
    };
    const costs = first.learnedCosts();
    expect(cost(makeAccountLoadTracker(now, costs))).toBeCloseTo(cost(first));
    expect(cost(makeAccountLoadTracker(now))).toBe(0.5);
    // Nothing is kept of an account that ran nothing.
    const idle = makeAccountLoadTracker(START);
    idle.observe([provider(now, [weekly({ recentPercentPerHour: 20 })])], now);
    expect(idle.learnedCosts()).toEqual({});
  });
});

it("expects more of a small plan from each session", () => {
  const on = (label: string, driver = "codex") =>
    usualSessionPercentPerHour(
      provider(START, [], {
        driver: ProviderDriverKind.make(driver),
        auth: { status: "authenticated", label },
      }),
      weekly(),
    );
  expect(on("ChatGPT Pro 20x Subscription")).toBe(0.5);
  expect(on("ChatGPT Pro 10x Subscription")).toBe(1);
  expect(on("Something new", "grok")).toBe(1);
});

it("republishes a load only when it changes a pick or a sentence", () => {
  const load = (running: number, percentPerHour: number, sessionPercentPerHour = 0.5) =>
    roundedAccountLoad({
      running,
      windows: [{ id: "weekly", percentPerHour, sessionPercentPerHour }],
    });
  expect(load(3, 7.1234).windows[0]?.percentPerHour).toBe(7.1);
  expect(accountLoadMoved(undefined, undefined)).toBe(false);
  expect(accountLoadMoved(undefined, load(1, 1))).toBe(true);
  expect(accountLoadMoved(load(40, 20), load(43, 22))).toBe(false);
  expect(accountLoadMoved(load(40, 20), load(50, 20))).toBe(true);
  expect(accountLoadMoved(load(40, 20), load(40, 26))).toBe(true);
  expect(accountLoadMoved(load(1, 0.5), load(0, 0.5))).toBe(true);
  expect(
    accountLoadMoved(load(1, 1), {
      ...load(1, 1),
      refused: { kind: "failing", until: iso(START) },
    }),
  ).toBe(true);
});

it("does not dump 60 subagents in 1 minute onto an account with an old reading", () => {
  const now = START + 3 * HOUR;
  const tracker = makeAccountLoadTracker(START);
  const freshId = ProviderInstanceId.make("claude_fresh");
  const staleId = ProviderInstanceId.make("claude_stale");
  const fresh = provider(
    now,
    [
      {
        id: "five_hour",
        kind: "session",
        label: "Session",
        usedPercent: 20,
        windowDurationMins: 300,
        resetsAt: iso(now + 4 * HOUR),
      },
      weekly({ usedPercent: 20, resetsAt: iso(now + 100 * HOUR) }),
    ],
    {
      instanceId: freshId,
      displayName: "Max 1",
      continuation: { groupKey: "claudeAgent:shared" },
    },
  );
  // Stale failed probe: its 5-hour session window expired and was dropped, leaving only a 3h-old
  // weekly reading that looks emptier than Max 1.
  const stale = provider(START, [weekly({ usedPercent: 5, resetsAt: iso(now + 100 * HOUR) })], {
    instanceId: staleId,
    displayName: "Max 2",
    continuation: { groupKey: "claudeAgent:shared" },
    usageLimits: {
      checkedAt: iso(START),
      windows: [weekly({ usedPercent: 5, resetsAt: iso(now + 100 * HOUR) })],
      unavailable: { reason: "probeFailed" },
    },
  });
  const counts = new Map<string, number>([
    [freshId, 0],
    [staleId, 0],
  ]);
  for (let i = 0; i < 60; i++) {
    const at = now + i * 1_000;
    const candidates = [tracker.withLoad(fresh, at), tracker.withLoad(stale, at)];
    const chosen =
      pickAccountForNewSession(candidates, { instanceId: staleId, model: opus }, { now: at })
        ?.instanceId ?? staleId;
    counts.set(chosen, (counts.get(chosen) ?? 0) + 1);
    tracker.starting(ProviderInstanceId.make(chosen), opus, at);
  }
  // Fresh account leads the burst, and once both turn tight, work splits instead of piling onto stale.
  expect(counts.get(freshId)!).toBeGreaterThanOrEqual(20);
  expect(counts.get(staleId)!).toBeLessThanOrEqual(36);
});
