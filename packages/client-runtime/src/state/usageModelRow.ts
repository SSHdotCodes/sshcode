import { formatPercent, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { isModelCostUnknown, type ModelTotals } from "@t3tools/shared/usageMerge";

type UsageMetric = "cost" | "tokens";

/** Largest first by the chosen figure; the other one settles a tie, as between unpriced models. */
export function rankUsageModels(
  models: readonly ModelTotals[],
  metric: UsageMetric,
): readonly ModelTotals[] {
  // .sort() on a copy, not .toSorted(): Hermes doesn't ship the ES2023 method.
  return [...models].sort((a, b) =>
    metric === "cost"
      ? b.costUsd - a.costUsd || b.totalTokens - a.totalTokens
      : b.totalTokens - a.totalTokens || b.costUsd - a.costUsd,
  );
}

/** One "By model" row's words. A model with no known rates is never shown as costing $0. */
export function usageModelRow(model: ModelTotals, metric: UsageMetric) {
  const unpriced = isModelCostUnknown(model);
  const tokens = formatTokens(model.totalTokens);
  return {
    account: model.instanceId === undefined ? null : (model.displayName ?? model.instanceId),
    value: metric === "tokens" ? tokens : unpriced ? "Unpriced" : formatUsd(model.costUsd),
    detail:
      metric === "tokens"
        ? `${formatPercent(model.tokenShare)} of tokens · ${
            unpriced ? "no known rates" : formatUsd(model.costUsd)
          }`
        : `${unpriced ? "no known rates" : `${formatPercent(model.costShare)} of cost`} · ${tokens} tokens`,
  };
}
