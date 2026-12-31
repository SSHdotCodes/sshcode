// @effect-diagnostics globalDate:off -- Fixed test instants.
import { it } from "@effect/vitest";
import { describe, expect, vi } from "vite-plus/test";
import { ThreadId, ProviderInstanceId } from "@t3tools/contracts";
import { EMPTY_TOTALS, type UsageRecord } from "@t3tools/provider-core/server/usage";
import * as Effect from "effect/Effect";
import { aggregateThreadUsage, type UsageThreadBinding } from "./threadUsageAggregation.ts";

const now = Date.parse("2026-11-09T15:00:00Z");
const instance = ProviderInstanceId.make("codex");
const binding = (
  id: string,
  sessionId: string,
  parentThreadId: string | null = null,
): UsageThreadBinding => ({
  threadId: ThreadId.make(id),
  title: id,
  instanceId: instance,
  sessionId,
  parentThreadId: parentThreadId ? ThreadId.make(parentThreadId) : null,
});
const record = (
  sessionId: string,
  tokens: number,
  timestampMs = now,
  key = sessionId,
): UsageRecord => ({
  provider: "codex",
  sessionId,
  model: "test",
  timestampMs,
  totals: { ...EMPTY_TOTALS, uncachedInputTokens: tokens },
  speed: "standard",
  reportedCostUsd: null,
  dedupeKey: key,
});
const options = {
  threadId: ThreadId.make("chat"),
  now,
  timeZone: "America/New_York",
  weeklyStartMs: now - 7 * 86400000,
  weeklyEndMs: now + 1000,
  accountInstanceIds: [instance],
  rates: new Map([
    [
      "test",
      {
        inputCostPerToken: 1,
        outputCostPerToken: 2,
        cacheReadCostPerToken: 0.1,
        cacheCreationCostPerToken: 1,
        fast: null,
        ultrafast: null,
      },
    ],
  ]),
};

describe("chat usage attribution", () => {
  it.effect("deduplicates, includes descendants once, and splits today in the viewer zone", () =>
    Effect.gen(function* () {
      const result = yield* aggregateThreadUsage({
        ...options,
        bindings: [binding("chat", "main"), binding("child", "child", "chat")],
        sources: [
          {
            instanceId: instance,
            files: [
              {
                path: "/main",
                records: [record("main", 100, now - 12 * 3600000), record("main", 200, now, "new")],
              },
              { path: "/copy", records: [record("main", 200, now, "new")] },
              { path: "/child", records: [record("child", 50)] },
            ],
          },
        ],
      });
      expect(result.allTime.tokens.uncachedInputTokens).toBe(350);
      expect(result.today.tokens.uncachedInputTokens).toBe(250);
      expect(result.subagents).toEqual([{ model: "test", runs: 1, tokens: 50 }]);
      expect(result.weeklyShare?.percent).toBe(100);
    }),
  );
  it.effect("says what each subagent used, with everything under it, and nothing of the lead", () =>
    Effect.gen(function* () {
      const bindings = [
        binding("chat", "main"),
        binding("child", "child", "chat"),
        binding("child", "child-resumed", "chat"),
        binding("nested", "nested", "child"),
        binding("deeper", "deeper", "nested"),
        binding("sibling", "sibling", "chat"),
        binding("other", "other"),
      ];
      const usage = (threadId: string) =>
        aggregateThreadUsage({
          ...options,
          threadId: ThreadId.make(threadId),
          bindings,
          sources: [
            {
              instanceId: instance,
              files: [
                { path: "/main", records: [record("main", 1000)] },
                { path: "/child", records: [record("child", 1)] },
                { path: "/child-resumed", records: [record("child-resumed", 2)] },
                { path: "/nested", records: [record("nested", 4)] },
                { path: "/deeper", records: [record("deeper", 8)] },
                { path: "/sibling", records: [record("sibling", 16)] },
                { path: "/other", records: [record("other", 32)] },
              ],
            },
          ],
        });
      const lead = yield* usage("chat");
      expect(lead.perSubagent).toEqual([
        { threadId: "child", costUsd: 15, unpricedTokens: 0 },
        { threadId: "sibling", costUsd: 16, unpricedTokens: 0 },
      ]);
      expect(lead.allTime.costUsd).toBe(1031);
      // Opened itself, the subagent leads what is under it.
      expect((yield* usage("child")).perSubagent).toEqual([
        { threadId: "nested", costUsd: 12, unpricedTokens: 0 },
      ]);
    }),
  );
  it.effect("prices only records contributing to the chat or the account's weekly share", () =>
    Effect.gen(function* () {
      const priceOverrides = new Map(options.rates);
      const rateLookup = vi.spyOn(priceOverrides, "get");
      const old = now - 8 * 86400000;
      const otherAccount = ProviderInstanceId.make("codex-other");
      const result = yield* aggregateThreadUsage({
        ...options,
        priceOverrides,
        bindings: [binding("chat", "main"), binding("other", "other")],
        sources: [
          {
            instanceId: instance,
            files: [
              {
                path: "/account",
                records: [
                  record("main", 2, old, "main-old"),
                  record("main", 3, now, "main-now"),
                  record("unmapped", 6),
                  ...Array.from({ length: 128 }, (_, index) =>
                    record("other", 100, old, String(index)),
                  ),
                ],
              },
            ],
          },
          {
            instanceId: otherAccount,
            files: [{ path: "/other-account", records: [record("other", 100)] }],
          },
        ],
      });
      expect(result.allTime.costUsd).toBe(5);
      expect(result.today.costUsd).toBe(3);
      expect(result.weeklyShare?.percent).toBeCloseTo((3 / 9) * 100);
      // This chat's record counts once for the chat and once for the week, which other chats reuse.
      expect(rateLookup).toHaveBeenCalledTimes(4);
    }),
  );

  it.effect("counts a copied rollout once across two homes for the same account", () =>
    Effect.gen(function* () {
      const alternate = ProviderInstanceId.make("codex-alternate");
      const occurrences = [
        record("main", 100, now, "event:1"),
        record("main", 100, now, "event:2"),
      ];
      const result = yield* aggregateThreadUsage({
        ...options,
        accountInstanceIds: [instance, alternate],
        bindings: [binding("chat", "main"), binding("child", "independent", "chat")],
        sources: [
          {
            instanceId: instance,
            files: [
              { path: "/old/rollout", records: occurrences },
              { path: "/old/independent", records: [record("independent", 50, now, "event:1")] },
            ],
          },
          { instanceId: alternate, files: [{ path: "/new/rollout", records: occurrences }] },
        ],
      });
      expect(result.allTime.tokens.uncachedInputTokens).toBe(250);
      expect(result.allTime.costUsd).toBe(250);
    }),
  );
  it.effect(
    "keeps the first copy across weekly windows without merging providers or unkeyed events",
    () =>
      Effect.gen(function* () {
        const alternate = ProviderInstanceId.make("second-home");
        const unkeyed = { ...record("main", 10), dedupeKey: null };
        const result = yield* aggregateThreadUsage({
          ...options,
          accountInstanceIds: [instance, alternate],
          bindings: [binding("chat", "main")],
          sources: [
            {
              instanceId: instance,
              files: [{ path: "/old", records: [record("main", 100, now - 8 * 86400000, "a:b")] }],
            },
            {
              instanceId: alternate,
              files: [
                {
                  path: "/new",
                  records: [
                    record("main", 100, now, "a:b"),
                    { ...record("main", 30, now, "a:b"), provider: "claude" },
                    unkeyed,
                    unkeyed,
                    record("elsewhere", 50, now, "a:b"),
                  ],
                },
              ],
            },
          ],
        });
        expect(result.allTime.costUsd).toBe(150);
        expect(result.today.costUsd).toBe(50);
        expect(result.weeklyShare?.percent).toBe(50);
      }),
  );
  it.effect("uses exact weekly boundaries and keeps unmapped sessions in others", () =>
    Effect.gen(function* () {
      const result = yield* aggregateThreadUsage({
        ...options,
        weeklyStartMs: now,
        bindings: [binding("chat", "main"), binding("other", "other")],
        sources: [
          {
            instanceId: instance,
            files: [
              {
                path: "/sessions",
                records: [
                  record("main", 100, now - 1, "old"),
                  record("main", 100),
                  record("other", 200),
                  record("external", 100),
                ],
              },
            ],
          },
        ],
      });
      expect(result.weeklyShare?.percent).toBe(25);
      expect(result.weeklyShare?.chats.map((chat) => chat.title)).toEqual(["other", "chat"]);
      expect(result.weeklyShare?.othersPercent).toBe(25);
    }),
  );
  it.effect("maps native sidechains, reports unpriced tokens, and does not mix accounts", () =>
    Effect.gen(function* () {
      const native = { ...record("native", 40), model: "unknown" };
      const result = yield* aggregateThreadUsage({
        ...options,
        bindings: [binding("chat", "main")],
        sources: [
          {
            instanceId: instance,
            files: [
              {
                path: "/main",
                records: [record("main", 100)],
                details: [
                  { kind: "subagent" as const, sessionId: "native", parentSessionId: "main" },
                ],
              },
              { path: "/native", records: [native] },
            ],
          },
          {
            instanceId: ProviderInstanceId.make("work"),
            files: [{ path: "/work", records: [record("main", 900, now, "work")] }],
          },
        ],
      });
      expect(result.allTime.tokens.uncachedInputTokens).toBe(140);
      expect(result.allTime.unpricedTokens).toBe(40);
      expect(result.subagents).toEqual([{ model: "unknown", runs: 1, tokens: 40 }]);
    }),
  );
  it.effect("counts compactions once and preserves unknown sizes", () =>
    Effect.gen(function* () {
      const detail = {
        kind: "compaction" as const,
        sessionId: "main",
        timestampMs: now,
        beforeTokens: 167000,
        afterTokens: null,
      };
      const result = yield* aggregateThreadUsage({
        ...options,
        bindings: [binding("chat", "main")],
        sources: [
          {
            instanceId: instance,
            files: [
              { path: "/a", records: [record("main", 100)], details: [detail] },
              { path: "/copy", records: [], details: [detail] },
            ],
          },
        ],
      });
      expect(result.compactions).toEqual({
        count: 1,
        summarizedTokens: 167000,
        unknownSizes: 0,
        last: { beforeTokens: 167000, afterTokens: null, at: "2026-11-09T15:00:00.000Z" },
      });
    }),
  );
});

it.effect("counts app-owned subagent turns as runs even when they reuse one native session", () =>
  Effect.gen(function* () {
    const result = yield* aggregateThreadUsage({
      ...options,
      bindings: [binding("chat", "main"), binding("child", "child", "chat")],
      sources: [
        { instanceId: instance, files: [{ path: "/child", records: [record("child", 50)] }] },
      ],
      appSubagentRuns: [
        { id: "run1", threadId: ThreadId.make("child"), model: "test" },
        { id: "run2", threadId: ThreadId.make("child"), model: "test" },
      ],
    });
    expect(result.subagentRuns).toBe(2);
    expect(result.subagents).toEqual([{ model: "test", runs: 2, tokens: 50 }]);
  }),
);

it.effect("counts the native compacted record and its completion notification once", () =>
  Effect.gen(function* () {
    const result = yield* aggregateThreadUsage({
      ...options,
      bindings: [binding("chat", "main")],
      sources: [
        {
          instanceId: instance,
          files: [
            {
              path: "/s",
              records: [record("main", 1)],
              details: [
                {
                  kind: "compaction",
                  sessionId: "main",
                  timestampMs: now - 1,
                  beforeTokens: null,
                  afterTokens: null,
                  origin: "boundary",
                },
                {
                  kind: "compaction",
                  sessionId: "main",
                  timestampMs: now,
                  beforeTokens: null,
                  afterTokens: null,
                  origin: "notification",
                },
              ],
            },
          ],
        },
      ],
    });
    expect(result.compactions.count).toBe(1);
  }),
);

it.effect("counts a native subagent that spawned before emitting any usage", () =>
  Effect.gen(function* () {
    const result = yield* aggregateThreadUsage({
      ...options,
      bindings: [binding("chat", "main")],
      sources: [
        {
          instanceId: instance,
          files: [
            {
              path: "/child",
              records: [],
              details: [{ kind: "subagent", sessionId: "native", parentSessionId: "main" }],
            },
          ],
        },
      ],
    });
    expect(result.subagentRuns).toBe(1);
    expect(result.subagents).toEqual([{ model: "Unknown model", runs: 1, tokens: 0 }]);
  }),
);

it.effect("keeps the selected child chat visible in a disjoint weekly breakdown", () =>
  Effect.gen(function* () {
    const result = yield* aggregateThreadUsage({
      ...options,
      threadId: ThreadId.make("child"),
      bindings: [binding("chat", "main"), binding("child", "child", "chat")],
      sources: [
        {
          instanceId: instance,
          files: [{ path: "/s", records: [record("main", 100), record("child", 50)] }],
        },
      ],
    });
    expect(result.weeklyShare?.percent).toBeCloseTo(100 / 3);
    expect(
      result.weeklyShare?.chats.find((chat) => chat.threadId === "child")?.percent,
    ).toBeCloseTo(100 / 3);
    expect(result.weeklyShare?.othersPercent).toBeCloseTo(0);
  }),
);

it.effect("counts Claude messages copied across resumed and forked sessions once", () =>
  Effect.gen(function* () {
    const claudeInstance = ProviderInstanceId.make("claudeAgent");
    const claudeBinding = (id: string, sessionId: string): UsageThreadBinding => ({
      threadId: ThreadId.make(id),
      title: id,
      instanceId: claudeInstance,
      sessionId,
      parentThreadId: null,
    });
    const claudeRecord = (sessionId: string, tokens: number, key: string): UsageRecord => ({
      provider: "claude",
      sessionId,
      model: "test",
      timestampMs: now,
      totals: { ...EMPTY_TOTALS, uncachedInputTokens: tokens },
      speed: "standard",
      reportedCostUsd: null,
      dedupeKey: key,
    });
    const result = yield* aggregateThreadUsage({
      ...options,
      accountInstanceIds: [claudeInstance],
      bindings: [
        claudeBinding("chat", "sess-1"),
        claudeBinding("chat", "sess-2"),
        claudeBinding("fork", "sess-fork"),
      ],
      sources: [
        {
          instanceId: claudeInstance,
          files: [
            { path: "/sess-1.jsonl", records: [claudeRecord("sess-1", 100, "msg_1:req_1")] },
            {
              path: "/sess-2.jsonl",
              records: [
                claudeRecord("sess-2", 100, "msg_1:req_1"),
                claudeRecord("sess-2", 50, "msg_2:req_2"),
              ],
            },
            {
              path: "/sess-fork.jsonl",
              records: [
                claudeRecord("sess-fork", 100, "msg_1:req_1"),
                claudeRecord("sess-fork", 150, "msg_3:req_3"),
              ],
            },
          ],
        },
      ],
    });
    // chat owns msg_1 (100) + msg_2 (50) = 150; fork adds only msg_3 (150); account weekly total = 300.
    expect(result.allTime.tokens.uncachedInputTokens).toBe(150);
    expect(result.today.tokens.uncachedInputTokens).toBe(150);
    expect(result.weeklyShare?.percent).toBeCloseTo(50);
  }),
);
