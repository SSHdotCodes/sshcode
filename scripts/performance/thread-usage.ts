// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- Standalone benchmark with synthetic usage only.
// Run node scripts/performance/thread-usage.ts to time the CPU work after the corpus is loaded.
import * as NodeAssert from "node:assert/strict";
import * as Effect from "effect/Effect";
import { aggregateThreadUsage } from "../../apps/server/src/usage/threadUsageAggregation.ts";
import { ProviderInstanceId, ThreadId } from "../../packages/contracts/src/index.ts";
import { EMPTY_TOTALS, type UsageRecord } from "../../packages/provider-core/src/server/usage.ts";

const now = 1_800_000_000_000;
const primary = ProviderInstanceId.make("account");
const copy = ProviderInstanceId.make("copy");
const separate = ProviderInstanceId.make("unrelated");

function fixture(sessions: number, events: number, weekly: boolean) {
  const bindings = Array.from({ length: sessions }, (_, index) => ({
    threadId: ThreadId.make(`thread-${index}`),
    title: `Chat ${index}`,
    parentThreadId: index === 1 ? ThreadId.make("thread-0") : null,
    instanceId: index % 4 === 3 ? separate : primary,
    sessionId: `session-${String(index).padStart(32, "0")}`,
  }));
  const files = bindings.map(({ sessionId }, index) => ({
    path: `/fixtures/session-${index}.jsonl`,
    records: Array.from({ length: events }, (_, event): UsageRecord => ({
      provider: "codex",
      sessionId,
      model: "fixture",
      timestampMs: now - (event % 10 === 0 ? 0 : 8 * 86_400_000),
      totals: { ...EMPTY_TOTALS, uncachedInputTokens: 100 },
      reportedCostUsd: 0.001,
      speed: "standard",
      dedupeKey: `event:${sessionId}:${event}`,
    })),
  }));
  return {
    now,
    threadId: bindings[0]!.threadId,
    timeZone: "America/New_York",
    weeklyStartMs: weekly ? now - 7 * 86_400_000 : null,
    weeklyEndMs: weekly ? now + 1_000 : null,
    accountInstanceIds: [primary, copy],
    bindings,
    sources: [
      { instanceId: primary, files: files.filter((_, i) => i % 4 !== 3) },
      { instanceId: copy, files: files.filter((_, i) => i % 10 === 0) },
      { instanceId: separate, files: files.filter((_, i) => i % 4 === 3) },
    ],
    rates: new Map(),
  };
}

for (const [sessions, events, weekly] of [
  [128, 64, true],
  [1_024, 128, true],
  [1_024, 128, false],
  [4_096, 32, true],
] as const) {
  const input = fixture(sessions, events, weekly);
  const ms: number[] = [];
  for (let i = -2; i < 15; i++) {
    const start = performance.now();
    const result = Effect.runSync(aggregateThreadUsage(input));
    const elapsed = performance.now() - start;
    NodeAssert.equal(result.allTime.tokens.uncachedInputTokens, 2 * events * 100);
    NodeAssert.equal(result.today.tokens.uncachedInputTokens, 2 * Math.ceil(events / 10) * 100);
    NodeAssert.equal(result.subagentRuns, 1);
    NodeAssert.equal(result.weeklyShare !== null, weekly);
    if (i >= 0) ms.push(Math.round(elapsed * 100) / 100);
  }
  ms.sort((a, b) => a - b);
  console.log(JSON.stringify({ sessions, events, weekly, p50: ms[7], p90: ms[13] }));
}
