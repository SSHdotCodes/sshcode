import type { ModelTotals } from "@t3tools/shared/usageMerge";
import { describe, expect, it } from "vite-plus/test";

import { rankUsageModels, usageModelRow } from "./usageModelRow.ts";

const model = (patch: Partial<ModelTotals>): ModelTotals =>
  ({
    provider: "claude",
    model: "claude-opus",
    costUsd: 0,
    totalTokens: 0,
    records: 2,
    unpricedRecords: 0,
    costShare: 0,
    tokenShare: 0,
    ...patch,
  }) as ModelTotals;

describe("usageModelRow", () => {
  it("never calls a model with no known rates free", () => {
    const local = model({ totalTokens: 1_200_000, unpricedRecords: 2, tokenShare: 0.4 });
    expect(usageModelRow(local, "cost")).toEqual({
      account: null,
      value: "Unpriced",
      detail: "no known rates · 1.20M tokens",
    });
    expect(usageModelRow(local, "tokens").detail).toBe("40.0% of tokens · no known rates");
  });

  it("names the account when the same model ran on several", () => {
    expect(usageModelRow(model({ instanceId: "work", displayName: "Work" }), "cost").account).toBe(
      "Work",
    );
    expect(usageModelRow(model({ instanceId: "work" }), "cost").account).toBe("work");
  });

  it("ranks unpriced models by their tokens", () => {
    const rows = [
      model({ model: "small", totalTokens: 5 }),
      model({ model: "large", totalTokens: 9 }),
      model({ model: "paid", costUsd: 1 }),
    ];
    expect(rankUsageModels(rows, "cost").map((row) => row.model)).toEqual([
      "paid",
      "large",
      "small",
    ]);
  });
});
