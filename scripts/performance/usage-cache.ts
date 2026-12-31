// @effect-diagnostics nodeBuiltinImport:off -- Standalone synthetic cache benchmark.
// Run node scripts/performance/usage-cache.ts. No real provider homes or network access.
import * as NodeAssert from "node:assert/strict";
import * as Effect from "effect/Effect";
import {
  type ScanCache,
  decodeScanCache,
  makeScanCacheWriter,
  mergeCachedFile,
} from "../../apps/server/src/usage/usageScanCache.ts";
import { TEST_FORMAT_MAP } from "../../apps/server/src/usage/usageTestFormats.ts";
import { EMPTY_TOTALS } from "../../packages/provider-core/src/server/usage.ts";

const saved: ScanCache = new Map();
for (let file = 0; file < 2_048; file++) {
  const sessionId = String(file).padStart(32, "0");
  saved.set(`/fixture/${sessionId}.jsonl`, {
    provider: "claude",
    mtimeMs: 1_800_000_000_000,
    size: 20_000,
    position: { resumeOffset: 10_000, guardLength: 64, guardHash: 100, state: null },
    tailRecords: [],
    records: Array.from({ length: 64 }, (_, i) => ({
      provider: "claude",
      sessionId,
      model: "fixture",
      timestampMs: 1_800_000_000_000 + i,
      dedupeKey: `event:${sessionId}:${i}`,
      totals: { ...EMPTY_TOTALS, uncachedInputTokens: 20 },
      speed: "standard",
      reportedCostUsd: null,
    })),
  });
}

const { bytes } = await Effect.runPromise(makeScanCacheWriter()(saved, { sources: {} }));
const raw = Buffer.from(bytes).toString();
for (const scenario of ["unchanged", "mixed", "newer on disk"]) {
  // Parse the target independently, so equal keys need not share a representation.
  const current = decodeScanCache(JSON.parse(raw), TEST_FORMAT_MAP);
  NodeAssert.equal(current.size, saved.size);
  let i = 0;
  for (const [path, entry] of current) {
    i++;
    if (scenario === "newer on disk" || (scenario === "mixed" && i % 31 === 0))
      current.set(path, { ...entry, mtimeMs: entry.mtimeMs - 1 });
    else if (scenario === "mixed" && i % 30 === 0)
      current.set(path, { ...entry, mtimeMs: entry.mtimeMs + 1, records: entry.records.slice(1) });
  }
  // Every file in this fixture already has an in-memory entry.
  const reconcile = (merge: boolean) => {
    const result = new Map(current);
    const decoded = decodeScanCache(
      JSON.parse(raw),
      TEST_FORMAT_MAP,
      merge ? { mergingInto: result } : undefined,
    );
    for (const [path, entry] of decoded)
      result.set(path, mergeCachedFile(result.get(path)!, entry));
    return result;
  };
  NodeAssert.deepStrictEqual(reconcile(true), reconcile(false));
  const results = [[], []] as [number[], number[]];
  for (let i = -2; i < 11; i++) {
    for (const merge of i % 2 === 0 ? [false, true] : [true, false]) {
      const start = performance.now();
      const merged = reconcile(merge);
      const elapsed = performance.now() - start;
      NodeAssert.equal(merged.size, current.size);
      if (i >= 0) results[Number(merge)]!.push(elapsed);
    }
  }
  for (const [i, times] of results.entries()) {
    times.sort((a, b) => a - b);
    const ms = (p: number) => Number(times[Math.ceil(times.length * p) - 1]!.toFixed(2));
    process.stdout.write(
      JSON.stringify({
        scenario,
        mode: i === 0 ? "full decode" : "skip covered files",
        n: times.length,
        p50Ms: ms(0.5),
        p90Ms: ms(0.9),
      }) + "\n",
    );
  }
}
