import type { ModelCompaction } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { compactionLabel } from "./modelCompaction.ts";

describe("compactionLabel", () => {
  it("labels compaction as off", () => {
    expect(compactionLabel({ kind: "off" })).toBe("auto-compact off");
  });

  it("formats budgets and windows", () => {
    expect(compactionLabel({ kind: "budget", tokens: 2_000_000 })).toBe("2M compact budget");
    expect(compactionLabel({ kind: "budget", tokens: 500_000 })).toBe("500k compact budget");
    expect(compactionLabel({ kind: "budget", tokens: 500 })).toBe("500 compact budget");
    expect(compactionLabel({ kind: "budget", tokens: 12_345 })).toBe("12,345 compact budget");
    expect(compactionLabel({ kind: "window", tokens: 200_000 })).toBe("200k compact window");
  });

  it("formats body compaction as new tokens after the turn", () => {
    expect(compactionLabel({ kind: "body", tokens: 1000 })).toBe("compacts after 1k new tokens");
    expect(compactionLabel({ kind: "body", tokens: 1_000_000 })).toBe(
      "compacts after 1M new tokens",
    );
  });

  it("rounds estimates to k once they reach 10,000 tokens", () => {
    expect(compactionLabel({ kind: "estimate", tokens: 10_500 })).toBe("compacts at ~11k");
    expect(compactionLabel({ kind: "estimate", tokens: 10_000 })).toBe("compacts at ~10k");
    expect(compactionLabel({ kind: "estimate", tokens: 9_999 })).toBe("compacts at ~9,999");
    expect(compactionLabel({ kind: "estimate", tokens: 2_000_000 })).toBe("compacts at ~2M");
  });

  it("uses the binary 512k threshold for limits", () => {
    expect(compactionLabel({ kind: "limit", tokens: 512 * 1024 })).toBe("compacts at 512k");
    expect(compactionLabel({ kind: "limit", tokens: 200_000 })).toBe("compacts at 200k");
    expect(compactionLabel({ kind: "limit", tokens: 1_000_000 })).toBe("compacts at 1M");
  });

  it("accepts every compaction kind as a contract value", () => {
    const kinds: Array<ModelCompaction> = [
      { kind: "off" },
      { kind: "budget", tokens: 1000 },
      { kind: "window", tokens: 1000 },
      { kind: "body", tokens: 1000 },
      { kind: "estimate", tokens: 1000 },
      { kind: "limit", tokens: 1000 },
    ];
    for (const compact of kinds) {
      expect(typeof compactionLabel(compact)).toBe("string");
    }
  });
});
