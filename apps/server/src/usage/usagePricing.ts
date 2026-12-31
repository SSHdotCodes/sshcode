/**
 * Model rate lookup and cost arithmetic.
 *
 * Rates come from LiteLLM's `model_prices_and_context_window.json`, the same
 * table `ccusage` prices against. Everything here is pure: fetching and caching
 * the table lives in `UsageService`.
 *
 * @module usagePricing
 */
import type {
  UsageCategoryCost,
  UsageCostSource,
  UsageModelPriceOverride,
  UsageProviderKind,
} from "@t3tools/contracts";

import type { UsageRecord, UsageSpeed } from "@t3tools/provider-core/server/usage";

/** Token rates for one billing speed. All values are USD per token. */
export interface TokenRates {
  readonly inputCostPerToken: number;
  readonly outputCostPerToken: number;
  readonly cacheReadCostPerToken: number;
  readonly cacheCreationCostPerToken: number;
  /** Writing a cache entry kept for an hour. Absent where it is not priced apart. */
  readonly hourCacheCreationCostPerToken?: number;
}

/**
 * Standard rates, plus rates for each faster speed the model publishes. A
 * request at a speed with no published rates bills at the standard rates.
 */
interface SpeedRates extends TokenRates {
  /**
   * From LiteLLM's `provider_specific_entry.fast` multiple (Claude fast mode),
   * or else its `*_priority` rates (Codex `priority`).
   */
  readonly fast: TokenRates | null;
  /** From LiteLLM's `*_ultrafast` rates (Codex `ultrafast`). */
  readonly ultrafast: TokenRates | null;
}

/** What a whole request costs once its input is longer than `aboveTokens`. */
interface LongRequestRates extends SpeedRates {
  readonly aboveTokens: number;
}

/**
 * The subset of a LiteLLM entry we price against. LiteLLM also publishes
 * `*_flex` and `*_batches` variants. Transcripts don't record those, so we
 * don't price them.
 */
export interface ModelRate extends SpeedRates {
  /** From LiteLLM's `*_above_272k_tokens` rates and the like, longest first. */
  readonly long?: readonly LongRequestRates[];
}

export type RateTable = ReadonlyMap<string, ModelRate>;

/**
 * Custom IDs keep their case, provider prefix, and variant suffix. Custom rates
 * apply as entered, at every speed.
 */
export function createOverrideRateTable(
  overrides: Readonly<Record<string, UsageModelPriceOverride>>,
): RateTable {
  return new Map(
    Object.entries(overrides).map(([model, prices]) => [
      model.trim(),
      {
        inputCostPerToken: prices.inputCostPerMillionTokens / 1_000_000,
        outputCostPerToken: prices.outputCostPerMillionTokens / 1_000_000,
        cacheReadCostPerToken:
          (prices.cacheReadCostPerMillionTokens ?? prices.inputCostPerMillionTokens) / 1_000_000,
        cacheCreationCostPerToken:
          (prices.cacheWriteCostPerMillionTokens ?? prices.inputCostPerMillionTokens) / 1_000_000,
        fast: null,
        ultrafast: null,
      },
    ]),
  );
}

/** One raw LiteLLM entry. Field names carry a tier suffix, e.g. `_priority`. */
type LiteLlmEntry = Readonly<Record<string, unknown>>;

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Reads one rate set, `suffix` selecting a tier such as `_priority`. Returns
 * `null` without both an input and an output rate.
 *
 * Anthropic bills cache reads at a discount and cache writes at a premium.
 * When the standard tier omits them, cached input is priced as plain input
 * rather than as free. A faster tier that omits them keeps the standard tier's
 * cache-to-input ratio.
 */
function readTokenRates(
  entry: LiteLlmEntry,
  suffix: string,
  standard?: TokenRates,
): TokenRates | null {
  const input = finiteNumber(entry[`input_cost_per_token${suffix}`]);
  const output = finiteNumber(entry[`output_cost_per_token${suffix}`]);
  if (input === null || output === null) return null;
  const cacheRate = (name: string, field: "cacheReadCostPerToken" | "cacheCreationCostPerToken") =>
    finiteNumber(entry[`${name}${suffix}`]) ??
    (standard !== undefined && standard.inputCostPerToken > 0
      ? (standard[field] / standard.inputCostPerToken) * input
      : input);
  const hourCacheCreation =
    finiteNumber(entry[`cache_creation_input_token_cost_above_1hr${suffix}`]) ??
    (standard?.hourCacheCreationCostPerToken !== undefined && standard.inputCostPerToken > 0
      ? (standard.hourCacheCreationCostPerToken / standard.inputCostPerToken) * input
      : null);
  return {
    inputCostPerToken: input,
    outputCostPerToken: output,
    cacheReadCostPerToken: cacheRate("cache_read_input_token_cost", "cacheReadCostPerToken"),
    cacheCreationCostPerToken: cacheRate(
      "cache_creation_input_token_cost",
      "cacheCreationCostPerToken",
    ),
    ...(hourCacheCreation === null ? {} : { hourCacheCreationCostPerToken: hourCacheCreation }),
  };
}

function scaleTokenRates(rates: TokenRates, multiple: number): TokenRates {
  return {
    inputCostPerToken: rates.inputCostPerToken * multiple,
    outputCostPerToken: rates.outputCostPerToken * multiple,
    cacheReadCostPerToken: rates.cacheReadCostPerToken * multiple,
    cacheCreationCostPerToken: rates.cacheCreationCostPerToken * multiple,
    ...(rates.hourCacheCreationCostPerToken === undefined
      ? {}
      : { hourCacheCreationCostPerToken: rates.hourCacheCreationCostPerToken * multiple }),
  };
}

/** Reads `provider_specific_entry.fast`, e.g. `2` for Claude Opus 5.5. */
function fastMultiplier(entry: LiteLlmEntry): number | null {
  const specific = entry["provider_specific_entry"];
  if (typeof specific !== "object" || specific === null) return null;
  const fast = finiteNumber((specific as Record<string, unknown>)["fast"]);
  return fast !== null && fast > 0 ? fast : null;
}

function readSpeedRates(entry: LiteLlmEntry, suffix: string, base?: TokenRates): SpeedRates | null {
  const standard = readTokenRates(entry, suffix, base);
  if (standard === null) return null;
  const multiple = fastMultiplier(entry);
  return {
    ...standard,
    fast:
      multiple === null
        ? readTokenRates(entry, `${suffix}_priority`, standard)
        : scaleTokenRates(standard, multiple),
    ultrafast: readTokenRates(entry, `${suffix}_ultrafast`, standard),
  };
}

function readLongRequestRates(entry: LiteLlmEntry, base: TokenRates): readonly LongRequestRates[] {
  return Object.keys(entry)
    .flatMap((name) => {
      const thousands = /^input_cost_per_token_above_(\d+)k_tokens$/.exec(name)?.[1];
      if (thousands === undefined) return [];
      const rates = readSpeedRates(entry, `_above_${thousands}k_tokens`, base);
      return rates === null ? [] : [{ ...rates, aboveTokens: Number(thousands) * 1000 }];
    })
    .sort((a, b) => b.aboveTokens - a.aboveTokens);
}

/**
 * Projects the LiteLLM document into a rate table.
 *
 * Entries without both an input and an output rate are dropped: a half-priced
 * model would silently under-report cost, which is worse than reporting the
 * model as unpriced.
 *
 * Entries keep their full normalized key; a bare name is aliased only when no
 * canonical entry exists and every qualified entry has the same rate.
 */
/** LiteLLM's names for the makers' own APIs. Anthropic's and OpenAI's models carry no prefix there. */
const MAKER_ROUTES: ReadonlySet<string> = new Set([
  "dashscope",
  "deepseek",
  "gemini",
  "meta",
  "minimax",
  "mistral",
  "moonshot",
  "tencent",
  "xai",
  "zai",
]);

export function parseRateTable(document: unknown): RateTable {
  const table = new Map<string, ModelRate>();
  if (typeof document !== "object" || document === null) return table;

  const entries = document as Readonly<Record<string, unknown>>;
  for (const [name, listed] of Object.entries(entries)) {
    if (typeof listed !== "object" || listed === null) continue;
    // A renamed model only points at its new name.
    const { alias_of: alias } = listed as LiteLlmEntry;
    const raw =
      typeof alias === "string" && Object.hasOwn(entries, alias) ? entries[alias] : listed;
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as LiteLlmEntry;
    const rates = readSpeedRates(entry, "");
    if (rates === null) continue;

    const key = normalizeRateKey(name);
    if (key.length === 0) continue;
    const long = readLongRequestRates(entry, rates);
    table.set(key, long.length === 0 ? rates : { ...rates, long });
  }

  // `null` marks a bare name claimed at conflicting rates: no alias for it, unless its maker lists it.
  const aliasCandidates = new Map<string, ModelRate | null>();
  const makerRates = new Map<string, ModelRate>();
  for (const [key, rate] of table) {
    const alias = bareModelName(key);
    if (alias.length === 0 || alias === key || table.has(alias)) continue;
    if (MAKER_ROUTES.has(key.slice(0, -alias.length - 1))) makerRates.set(alias, rate);
    const held = aliasCandidates.get(alias);
    if (held === undefined) {
      aliasCandidates.set(alias, rate);
    } else if (held !== null) {
      aliasCandidates.set(alias, mergeAliasRate(held, rate));
    }
  }
  for (const [alias, agreed] of aliasCandidates) {
    const rate = agreed ?? makerRates.get(alias);
    if (rate !== undefined) table.set(alias, rate);
  }

  return table;
}

function sameTokenRates(a: TokenRates | null, b: TokenRates | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.inputCostPerToken === b.inputCostPerToken &&
    a.outputCostPerToken === b.outputCostPerToken &&
    a.cacheReadCostPerToken === b.cacheReadCostPerToken &&
    a.cacheCreationCostPerToken === b.cacheCreationCostPerToken &&
    a.hourCacheCreationCostPerToken === b.hourCacheCreationCostPerToken
  );
}

// Resellers often omit speed and length tiers, so a missing tier fills from the other entry instead of conflicting.
function mergeAliasRate(a: ModelRate, b: ModelRate): ModelRate | null {
  const fast = a.fast ?? b.fast;
  const ultrafast = a.ultrafast ?? b.ultrafast;
  if (
    !sameTokenRates(a, b) ||
    !sameTokenRates(fast, b.fast ?? fast) ||
    !sameTokenRates(ultrafast, b.ultrafast ?? ultrafast)
  ) {
    return null;
  }
  const long = a.long ?? b.long;
  return { ...a, fast, ultrafast, ...(long === undefined ? {} : { long }) };
}

/** Providers whose records each hold one request. The others can add up a whole turn. */
const ONE_REQUEST_PER_RECORD: ReadonlySet<string> = new Set([
  "claude",
  "codex",
  "antigravity",
  "qwen-code",
] satisfies UsageProviderKind[]);

/** The rates for the length of the record's request, where the record tells it. */
function ratesForLength(rate: ModelRate, { provider, totals }: PricedRecord): SpeedRates {
  if (rate.long === undefined || provider === undefined || !ONE_REQUEST_PER_RECORD.has(provider))
    return rate;
  const input = totals.uncachedInputTokens + totals.cachedInputTokens + totals.cacheCreationTokens;
  return rate.long.find(({ aboveTokens }) => input > aboveTokens) ?? rate;
}

/** The rates a request at `speed` bills at. */
function ratesAt(rate: SpeedRates, speed: UsageSpeed): TokenRates {
  return (speed === "standard" ? null : rate[speed]) ?? rate;
}

function normalizeRateKey(model: string): string {
  return model.trim().toLowerCase();
}

function bareModelName(key: string): string {
  const slash = key.lastIndexOf("/");
  return slash === -1 ? key : key.slice(slash + 1);
}

/**
 * Drops a bracketed variant suffix such as `claude-fable-5-1[1m]`, which
 * Claude Code writes for the 1M context tier. The rate table only knows the
 * base name, and we price at the base tier anyway.
 */
function stripVariantSuffix(key: string): string {
  const bracket = key.indexOf("[");
  return bracket === -1 ? key : key.slice(0, bracket);
}

/** Devin and Antigravity write the effort behind the model: `claude-fable-5-2-high`. `-max` can be a model's own name. */
const EFFORT_SUFFIX = /-(?:minimal|low|medium|high|xhigh)$/u;

/** `gpt-6-2-astra` for `gpt-6.2-astra`. */
const withDottedVersion = (key: string) => key.replace(/(\d)-(\d)(?!\d)/u, "$1.$2");

/**
 * Models we never price, regardless of the table.
 *
 * `<synthetic>` marks locally generated messages that were never billed. Bare
 * family names ("opus", "sonnet") are genuinely ambiguous across generations,
 * so we report them as unpriced instead of guessing a generation.
 */
const UNPRICEABLE_MODELS = new Set([
  "<synthetic>",
  "synthetic",
  "opus",
  "sonnet",
  "haiku",
  "fable",
]);

/**
 * Lookups per table, by raw model name. A scan prices every record twice
 * against a few dozen models, and tables are never mutated once built.
 */
const resolvedRates = new WeakMap<RateTable, Map<string, ModelRate | null>>();

export function lookupRate(table: RateTable, model: string): ModelRate | null {
  let resolved = resolvedRates.get(table);
  if (resolved === undefined) {
    resolved = new Map();
    resolvedRates.set(table, resolved);
  }
  let rate = resolved.get(model);
  if (rate === undefined) {
    rate = resolveRate(table, model);
    resolved.set(model, rate);
  }
  return rate;
}

/** A priceable model the table has no rate for; a newer table may list it. */
export function isUnlistedModel(table: RateTable, model: string): boolean {
  const bareName = bareModelName(stripVariantSuffix(normalizeRateKey(model)));
  return (
    bareName.length > 0 && !UNPRICEABLE_MODELS.has(bareName) && lookupRate(table, model) === null
  );
}

function resolveRate(table: RateTable, model: string): ModelRate | null {
  const key = stripVariantSuffix(normalizeRateKey(model));
  const bareName = bareModelName(key);
  if (bareName.length === 0 || UNPRICEABLE_MODELS.has(bareName)) return null;
  const base = key.replace(EFFORT_SUFFIX, "");
  if (UNPRICEABLE_MODELS.has(base)) return null;
  return table.get(key) ?? table.get(base) ?? table.get(withDottedVersion(base)) ?? null;
}

/** The parts of a transcript record that decide its price. */
export type PricedRecord = Pick<
  UsageRecord,
  "model" | "rateModel" | "totals" | "hourCacheCreationTokens" | "speed" | "reportedCostUsd"
> &
  // Left out for tokens added up over several requests.
  Partial<Pick<UsageRecord, "provider">>;

export interface PricedUsage {
  readonly costUsd: number;
  readonly costSource: UsageCostSource;
  /** `costUsd` by token category, or `null` when no rates are known to split it. */
  readonly categoryCostUsd: UsageCategoryCost | null;
  /** What `costUsd` exceeds the same tokens at standard rates. `0` without rates. */
  readonly speedPremiumUsd: number;
}

function costByCategory(
  { totals, hourCacheCreationTokens = 0 }: Pick<PricedRecord, "totals" | "hourCacheCreationTokens">,
  rates: TokenRates,
): UsageCategoryCost {
  return {
    input: totals.uncachedInputTokens * rates.inputCostPerToken,
    cacheRead: totals.cachedInputTokens * rates.cacheReadCostPerToken,
    cacheWrite:
      (totals.cacheCreationTokens - hourCacheCreationTokens) * rates.cacheCreationCostPerToken +
      hourCacheCreationTokens *
        (rates.hourCacheCreationCostPerToken ?? rates.cacheCreationCostPerToken),
    output: totals.outputTokens * rates.outputCostPerToken,
  };
}

function sumCategories(cost: UsageCategoryCost): number {
  return cost.input + cost.cacheRead + cost.cacheWrite + cost.output;
}

/**
 * Prices one record's tokens.
 *
 * A provider-reported cost is kept as is, and split by category and speed in
 * proportion to the model's list rates when those are known.
 *
 * `reasoningTokens` is intentionally not charged separately: it is already
 * counted inside `outputTokens`.
 */
export function priceUsage(
  table: RateTable,
  record: PricedRecord,
  overrides?: RateTable,
): PricedUsage {
  const { model, reportedCostUsd } = record;
  const override = record.provider === "hermes" ? undefined : overrides?.get(model.trim());
  const reported =
    override === undefined && reportedCostUsd !== null && Number.isFinite(reportedCostUsd)
      ? reportedCostUsd
      : null;
  const unsplit = (costUsd: number, costSource: UsageCostSource): PricedUsage => ({
    costUsd,
    costSource,
    categoryCostUsd: null,
    speedPremiumUsd: 0,
  });
  // Hermes can use the same model via a local server, a subscription or a paid API.
  if (record.provider === "hermes" && reported === null) return unsplit(0, "unpriced");
  const listed = override ?? lookupRate(table, record.rateModel ?? model);
  if (listed === null) {
    return reported === null ? unsplit(0, "unpriced") : unsplit(reported, "providerReported");
  }

  const rate = ratesForLength(listed, record);
  const listCost = costByCategory(record, ratesAt(rate, record.speed));
  const listCostUsd = sumCategories(listCost);
  if (reported !== null && listCostUsd <= 0) return unsplit(reported, "providerReported");
  const premiumUsd =
    record.speed === "standard" ? 0 : listCostUsd - sumCategories(costByCategory(record, rate));
  const scale = reported === null ? 1 : reported / listCostUsd;
  return {
    costUsd: reported ?? listCostUsd,
    costSource: reported === null ? "modelPriced" : "providerReported",
    categoryCostUsd: {
      input: listCost.input * scale,
      cacheRead: listCost.cacheRead * scale,
      cacheWrite: listCost.cacheWrite * scale,
      output: listCost.output * scale,
    },
    speedPremiumUsd: premiumUsd * scale,
  };
}

/**
 * What the cached input would have cost at full input rates, minus what it
 * actually cost. Drives the "cache savings" figure.
 */
export function cacheSavingsUsd(
  table: RateTable,
  record: PricedRecord,
  overrides?: RateTable,
): number {
  if (record.provider === "hermes") return 0;
  const rate =
    overrides?.get(record.model.trim()) ?? lookupRate(table, record.rateModel ?? record.model);
  if (rate === null) return 0;
  const rates = ratesAt(ratesForLength(rate, record), record.speed);
  return record.totals.cachedInputTokens * (rates.inputCostPerToken - rates.cacheReadCostPerToken);
}
