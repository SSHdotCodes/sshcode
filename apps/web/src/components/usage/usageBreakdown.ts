import type { UsageTokenTotals } from "@t3tools/contracts";
import {
  isModelCostUnknown,
  type CategoryCost,
  type InstanceTotals,
  type ModelTotals,
  type SpeedCost,
} from "@t3tools/shared/usageMerge";

import type { ShareSegment } from "./UsageShareBar";

export function sortModelsByTokens(models: readonly ModelTotals[]) {
  return models.toSorted(
    (left, right) => right.totalTokens - left.totalTokens || right.costUsd - left.costUsd,
  );
}

/** Largest first by the figure on show, so the list reads the same way as its numbers. */
export function sortInstances(
  instances: readonly InstanceTotals[],
  metric: "cost" | "tokens",
): readonly InstanceTotals[] {
  return instances.toSorted((left, right) =>
    metric === "tokens"
      ? right.totalTokens - left.totalTokens || right.costUsd - left.costUsd
      : right.costUsd - left.costUsd || right.totalTokens - left.totalTokens,
  );
}

/** Whether an account's dollars leave out more of its tokens than they cover. */
export function isMostlyUnpriced(models: readonly ModelTotals[]): boolean {
  const total = models.reduce((sum, model) => sum + model.totalTokens, 0);
  const unpriced = models.reduce((sum, model) => sum + model.unpricedTokens, 0);
  return unpriced > total / 2;
}

/**
 * A model's share of the selected metric, or `null` for a cost share of an
 * unknown cost. An unpriced model still has a real token share.
 */
export function modelShare(model: ModelTotals, metric: "cost" | "tokens"): number | null {
  if (metric === "tokens") return model.tokenShare;
  return isModelCostUnknown(model) ? null : model.costShare;
}

/**
 * Share of a model's input read from cache, or `null` without input. Cache
 * writes count as misses: that input was processed in full.
 */
export function cacheHitRate({ tokens }: ModelTotals): number | null {
  const input = tokens.uncachedInputTokens + tokens.cachedInputTokens + tokens.cacheCreationTokens;
  return input === 0 ? null : tokens.cachedInputTokens / input;
}

/** Effective USD per million priced tokens, or `null` when none were priced. */
export function costPerMillionTokens(model: ModelTotals): number | null {
  const pricedTokens = model.totalTokens - model.unpricedTokens;
  return pricedTokens <= 0 || isModelCostUnknown(model)
    ? null
    : (model.costUsd / pricedTokens) * 1_000_000;
}

/** A neutral step between background and foreground, so mixes never borrow a provider's color. */
const ink = (percent: number) =>
  `color-mix(in oklab, var(--foreground) ${percent}%, var(--background))`;

/** Adjacent segments stay above the 15 ΔE separation floor in both themes. */
const TYPE_COLORS = {
  input: ink(60),
  cacheRead: ink(30),
  cacheWrite: ink(72),
  output: ink(100),
  other: ink(44),
};

export function costTypeSegments(cost: CategoryCost): readonly ShareSegment[] {
  return [
    { label: "Input", value: cost.input, color: TYPE_COLORS.input },
    { label: "Cache read", value: cost.cacheRead, color: TYPE_COLORS.cacheRead },
    { label: "Cache write", value: cost.cacheWrite, color: TYPE_COLORS.cacheWrite },
    { label: "Output", value: cost.output, color: TYPE_COLORS.output },
    // Reported cost with no rates to split it, or from older servers. Below a
    // cent it is rounding, not usage.
    { label: "Other", value: cost.unsplit >= 0.005 ? cost.unsplit : 0, color: TYPE_COLORS.other },
  ];
}

export function tokenTypeSegments(
  tokens: Omit<UsageTokenTotals, "reasoningTokens">,
): readonly ShareSegment[] {
  return [
    { label: "Input", value: tokens.uncachedInputTokens, color: TYPE_COLORS.input },
    { label: "Cache read", value: tokens.cachedInputTokens, color: TYPE_COLORS.cacheRead },
    { label: "Cache write", value: tokens.cacheCreationTokens, color: TYPE_COLORS.cacheWrite },
    { label: "Output", value: tokens.outputTokens, color: TYPE_COLORS.output },
  ];
}

/** Speeds are ordered by price, so they brighten from standard to ultrafast. */
export function speedCostSegments(cost: SpeedCost): readonly ShareSegment[] {
  return [
    { label: "Standard", value: cost.standard, color: ink(34) },
    { label: "Fast", value: cost.fast, color: ink(66) },
    { label: "Ultrafast", value: cost.ultrafast, color: ink(100) },
  ];
}

/** A provider under this share of the page's total folds away once the list is long. */
export const SMALL_USAGE_SHARE = 0.01;
const FOLD_USAGE_ROWS_BEYOND = 6;

/**
 * Splits a long provider list into the rows worth reading and the small ones that fold behind
 * one line. A short list stays whole, and a single small row is not worth a fold. `share`
 * returns null for a row that must stay in view (still loading, or not a usage row).
 */
export function foldSmallUsageRows<Row>(
  rows: readonly Row[],
  share: (row: Row) => number | null,
): { readonly shown: readonly Row[]; readonly folded: readonly Row[] } {
  if (rows.length <= FOLD_USAGE_ROWS_BEYOND) return { shown: rows, folded: [] };
  const shown: Row[] = [];
  const folded: Row[] = [];
  for (const row of rows) {
    const value = share(row);
    (value !== null && value < SMALL_USAGE_SHARE ? folded : shown).push(row);
  }
  return folded.length < 2 ? { shown: rows, folded: [] } : { shown, folded };
}
