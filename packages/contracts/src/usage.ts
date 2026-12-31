/**
 * Usage reporting contract.
 *
 * Each environment scans native session files and databases, including work
 * driven outside SSHCode. Source status describes gaps in local coverage.
 *
 * Environments return pre-aggregated `(day, hourStart?, provider, model, sourcePath?)`
 * buckets. Raw transcript records never cross the wire.
 *
 * @module usage
 */
import * as Schema from "effect/Schema";

import { ForwardCompatibleArray, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { IsoDateTime, ThreadId } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

/**
 * Bumped whenever the shape of {@link UsageSummary} changes incompatibly. The
 * client renders partial coverage when an environment reports an older version
 * rather than failing the whole page.
 * Adding providers or other array-element variants is additive: unknown
 * entries are skipped on decode and do not require a version bump. So are
 * optional bucket fields, which older clients ignore.
 */
export const USAGE_CONTRACT_VERSION = 6 as const;

/**
 * Oldest {@link UsageSummary} version a current client will still merge.
 *
 * v5/v6 add providers and optional source attribution; v4 Claude/Codex
 * buckets remain valid in mixed-version environments.
 */
export const USAGE_MERGE_COMPATIBLE_SINCE = 4 as const;

export const UsageProviderKind = Schema.Literals([
  "claude",
  "codex",
  "grok",
  "cursor",
  "opencode",
  "antigravity",
  "pi",
  "muse",
  "vibe",
  "qwen-code",
  "kimi",
  "hermes",
  "devin",
]);
export type UsageProviderKind = typeof UsageProviderKind.Type;

/**
 * A calendar day in the reporting time zone, formatted `YYYY-MM-DD`.
 *
 * Days are bucketed server-side so that a turn always lands on the day the user
 * experienced it, not the UTC day.
 */
const USAGE_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const UsageDay = TrimmedNonEmptyString.check(Schema.isPattern(USAGE_DAY_PATTERN)).pipe(
  Schema.brand("UsageDay"),
);
export type UsageDay = typeof UsageDay.Type;

export const UsageResolution = Schema.Literals(["day", "hour"]);
export type UsageResolution = typeof UsageResolution.Type;

/**
 * Why a bucket's cost is what it is.
 *
 * - `providerReported` - the transcript carried an explicit cost figure.
 * - `modelPriced` - we used a custom price override or the LiteLLM rate table.
 * - `unpriced` - tokens are known, rates are not. Counted in totals, excluded
 *   from cost.
 */
export const UsageCostSource = Schema.Literals(["providerReported", "modelPriced", "unpriced"]);
export type UsageCostSource = typeof UsageCostSource.Type;

/**
 * Token counts for a bucket.
 *
 * `cachedInputTokens` and `cacheCreationTokens` are disjoint from
 * `uncachedInputTokens`; summing all three gives total input. `reasoningTokens`
 * is a *subset* of `outputTokens` (Codex reports it that way, and Anthropic
 * folds thinking into output), so it must never be added on top.
 */
export const UsageTokenTotals = Schema.Struct({
  uncachedInputTokens: NonNegativeInt,
  cachedInputTokens: NonNegativeInt,
  cacheCreationTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  reasoningTokens: NonNegativeInt,
});
export type UsageTokenTotals = typeof UsageTokenTotals.Type;

export const UsageResponseTiming = Schema.Struct({
  /** Output tokens of the responses whose duration was measured. */
  outputTokens: NonNegativeInt,
  /** Summed wall-clock seconds, request sent to response complete, for those responses. */
  seconds: Schema.Number,
  /** How many responses were timed. */
  responses: NonNegativeInt,
});
export type UsageResponseTiming = typeof UsageResponseTiming.Type;

/**
 * A bucket's cost split by token category, in USD. A provider-reported cost is
 * split in proportion to the model's list rates.
 */
export const UsageCategoryCost = Schema.Struct({
  input: Schema.Number,
  cacheRead: Schema.Number,
  cacheWrite: Schema.Number,
  output: Schema.Number,
});
export type UsageCategoryCost = typeof UsageCategoryCost.Type;

/**
 * One `(day, hourStart?, provider, model)` cell. `hourStart` is the UTC start
 * instant of a rolling bucket and is present only for hourly requests.
 *
 * `costUsd` is the raw API-equivalent cost of these tokens. It is not money
 * spent: subscription plans bill separately. `unpricedRecords` counts records
 * whose tokens are included in the token totals but which contributed nothing
 * to `costUsd`.
 */
export const UsageBucket = Schema.Struct({
  day: UsageDay,
  hourStart: Schema.optional(TrimmedNonEmptyString),
  provider: UsageProviderKind,
  model: TrimmedNonEmptyString,
  /** Source directory, so overlapping multi-home environments merge once per source. */
  sourcePath: Schema.optional(TrimmedNonEmptyString),
  /** Account that ran these records when a source is shared by several logins. */
  instanceId: Schema.optional(TrimmedNonEmptyString),
  totals: UsageTokenTotals,
  timing: Schema.optional(UsageResponseTiming),
  fastTiming: Schema.optional(UsageResponseTiming),
  costUsd: Schema.Number,
  /**
   * What the cached input would have cost at full input rates minus what it
   * actually cost. Requires the rate table, so it is computed alongside cost
   * rather than derived on the client.
   */
  cacheSavingsUsd: Schema.Number,
  /**
   * `costUsd` by token category. Cost with no known rates stays out of it, and
   * it is absent when nothing could be split or the server predates it.
   */
  categoryCostUsd: Schema.optional(UsageCategoryCost),
  /** Cost of fast and ultrafast requests. Absent when zero; the rest is standard. */
  fastCostUsd: Schema.optional(Schema.Number),
  ultrafastCostUsd: Schema.optional(Schema.Number),
  /** What fast and ultrafast requests cost above the standard rate. Absent when zero. */
  speedPremiumUsd: Schema.optional(Schema.Number),
  costSource: UsageCostSource,
  /** Distinct assistant responses, after de-duplication. */
  records: NonNegativeInt,
  unpricedRecords: NonNegativeInt,
  /** Distinct transcript sessions that contributed to this cell. */
  sessions: NonNegativeInt,
});
export type UsageBucket = typeof UsageBucket.Type;

/**
 * Identifies the physical transcript directory a source read from.
 *
 * Two environments on the same machine (worktree servers, for example) resolve
 * the same provider home and would otherwise double count. The client drops
 * duplicate fingerprints before merging.
 */
export const UsageSourceFingerprint = Schema.Struct({
  hostId: TrimmedNonEmptyString,
  provider: UsageProviderKind,
  resolvedHomePath: TrimmedNonEmptyString,
  /**
   * Filesystem identity of the transcript directory, as `device:inode`.
   *
   * Hostname and path alone are not enough: every Mac in a fleet resolves
   * `/Users/<user>/.claude`, so two machines that happen to share a hostname
   * would look like one source and have their usage silently dropped. The
   * device/inode pair is stable for two servers reading the same directory and
   * effectively never collides across machines. Empty when it cannot be read.
   */
  volumeId: Schema.String,
});
export type UsageSourceFingerprint = typeof UsageSourceFingerprint.Type;

export const UsageSourceStatus = Schema.Literals(["ok", "missing", "partial", "failed"]);
export type UsageSourceStatus = typeof UsageSourceStatus.Type;

export const UsageSource = Schema.Struct({
  fingerprint: UsageSourceFingerprint,
  /** Environment-local owner of this history; absent in older summaries. */
  instanceId: Schema.optional(TrimmedNonEmptyString),
  displayName: Schema.optional(TrimmedNonEmptyString),
  /** Account partitions of one physical source; their session counts may overlap. */
  instances: Schema.optional(
    Schema.Array(
      Schema.Struct({
        instanceId: TrimmedNonEmptyString,
        displayName: Schema.optional(TrimmedNonEmptyString),
        distinctSessions: NonNegativeInt,
      }),
    ),
  ),
  status: UsageSourceStatus,
  scannedFiles: NonNegativeInt,
  skippedFiles: NonNegativeInt,
  /** Records that parsed but carried no recognisable usage payload. */
  malformedRecords: NonNegativeInt,
  /**
   * Distinct transcript sessions seen under this directory. Buckets also carry
   * per-bucket session counts, but a session spans days and models, so summing
   * those overcounts; this is the figure clients should total.
   */
  distinctSessions: NonNegativeInt,
  message: Schema.NullOr(TrimmedNonEmptyString),
  /** An action the client can offer to make this source available. */
  action: Schema.optionalKey(Schema.Literal("enableCursorKeychain")),
  /**
   * Present when this source answered from its cache while a slow refresh (an
   * account API, for example) runs. Repeat the request with `awaitRefresh` to
   * get the refreshed source.
   */
  refreshing: Schema.optionalKey(Schema.Literal(true)),
});
export type UsageSource = typeof UsageSource.Type;

export const UsagePricingStatus = Schema.Literals(["fresh", "cached", "unavailable"]);
export type UsagePricingStatus = typeof UsagePricingStatus.Type;

/**
 * Provenance for the rate table, so the UI can be honest about how good the
 * cost figures are.
 */
export const UsagePricing = Schema.Struct({
  status: UsagePricingStatus,
  source: TrimmedNonEmptyString,
  fetchedAt: Schema.NullOr(Schema.String),
  knownModels: NonNegativeInt,
});
export type UsagePricing = typeof UsagePricing.Type;

export const UsageSummaryInput = Schema.Struct({
  /** Inclusive first day of the window, in `timeZone`. */
  sinceDay: UsageDay,
  /** Inclusive last day of the window, in `timeZone`. */
  untilDay: UsageDay,
  /**
   * IANA zone the client wants days bucketed in. An offset would be wrong for
   * any window that crosses a DST boundary.
   */
  timeZone: TrimmedNonEmptyString,
  /** Defaults to daily for older clients. */
  resolution: Schema.optional(UsageResolution),
  /** Inclusive UTC instant for an hourly rolling window. */
  sinceTime: Schema.optional(TrimmedNonEmptyString),
  /** Exclusive UTC instant for an hourly rolling window. */
  untilTime: Schema.optional(TrimmedNonEmptyString),
  /**
   * Wait for slow sources to finish refreshing instead of answering from their
   * cache. Clients send it as the follow-up to a summary with a `refreshing`
   * source. Older servers ignore it and always wait.
   */
  awaitRefresh: Schema.optional(Schema.Boolean),
});
export type UsageSummaryInput = typeof UsageSummaryInput.Type;

export const UsageSummary = Schema.Struct({
  contractVersion: Schema.Number,
  readAt: Schema.String,
  timeZone: TrimmedNonEmptyString,
  sinceDay: UsageDay,
  untilDay: UsageDay,
  buckets: ForwardCompatibleArray(UsageBucket),
  sources: ForwardCompatibleArray(UsageSource),
  pricing: UsagePricing,
  /** Wall-clock cost of the scan, surfaced in diagnostics. */
  scanDurationMs: NonNegativeInt,
});
export type UsageSummary = typeof UsageSummary.Type;

/** One plan may have several sign-ins on a computer. Null means the trailing week. */
export const UsageContributorsInput = Schema.Struct({
  instanceIds: Schema.Array(ProviderInstanceId).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(32),
  ),
  since: Schema.NullOr(IsoDateTime),
  /** Count only turns on these models, for a limit that covers one model family. */
  modelIds: Schema.optional(Schema.Array(Schema.String).check(Schema.isMaxLength(64))),
});
export type UsageContributorsInput = typeof UsageContributorsInput.Type;

/** The token mix of an amount whose `tokens` include its cached input and output. */
export interface UsageTokenMix {
  readonly tokens: number;
  readonly cachedTokens: number;
  readonly outputTokens: number;
}

/**
 * Relative plan cost of observed tokens, used only to split a measured plan
 * reading between chats. Claude and GPT list prices put cached input near a
 * tenth of fresh input and output at five to eight times it; this takes the
 * low end. It ignores the model, so cheap subagent models read high.
 */
export function usagePlanWeight({ tokens, cachedTokens, outputTokens }: UsageTokenMix): number {
  const fresh = Math.max(0, tokens - cachedTokens - outputTokens);
  return fresh + cachedTokens / 10 + outputTokens * 5;
}

const UsageWorkAmount = {
  tokens: NonNegativeInt,
  cachedTokens: NonNegativeInt,
  outputTokens: NonNegativeInt,
  /** At list prices. Absent when a model in the amount has no known price. */
  costUsd: Schema.optional(Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))),
};

/** A chat with everything its subagents used rolled into it. */
export const UsageWorkItem = Schema.Struct({
  threadId: ThreadId,
  title: Schema.String,
  /** The chat runs on another computer. This counts its subagents here; `title` is empty. */
  away: Schema.optional(Schema.Literal(true)),
  ...UsageWorkAmount,
  lastAt: IsoDateTime,
  /** Heaviest first. */
  models: Schema.Array(Schema.Struct({ model: Schema.String, ...UsageWorkAmount })),
  subagentCount: NonNegativeInt,
  /** The heaviest of them. */
  subagents: Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      title: Schema.String,
      ...UsageWorkAmount,
      lastAt: IsoDateTime,
      models: Schema.Array(Schema.String),
    }),
  ),
});
export type UsageWorkItem = typeof UsageWorkItem.Type;

/** Turn totals include cached input. These are observed counts, not a provider's billing units. */
export const UsageContributors = Schema.Struct({
  readAt: IsoDateTime,
  /** Newest saved response used for a turn without an in-window final count. */
  lastSampleAt: Schema.optional(IsoDateTime),
  totalTokens: NonNegativeInt,
  cachedTokens: NonNegativeInt,
  /** Output within `totalTokens`. Absent from servers that predate plan points. */
  outputTokens: Schema.optional(NonNegativeInt),
  subagentTokens: NonNegativeInt,
  incompleteTurns: NonNegativeInt,
  /** Top chats by tokens, plus the top three by {@link usagePlanWeight}. */
  chats: Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      title: Schema.String,
      tokens: NonNegativeInt,
      /** Mix within `tokens`; both are absent from servers that predate plan points. */
      cachedTokens: Schema.optional(NonNegativeInt),
      outputTokens: Schema.optional(NonNegativeInt),
      subagent: Schema.Boolean,
      lastAt: IsoDateTime,
    }),
  ),
  /** The same usage by chat, subagents rolled up. Absent from older servers. */
  work: Schema.optional(
    Schema.Struct({
      /** Everything counted, deleted chats and SSHCode's own helpers included. */
      total: Schema.Struct(UsageWorkAmount),
      /** How many chats there are; `items` holds the heaviest. */
      count: NonNegativeInt,
      items: Schema.Array(UsageWorkItem),
    }),
  ),
  /**
   * Saved responses from `since`, the later of an hour before `readAt` and the
   * period start, finished turns included, so a measured plan pace can be split
   * between running chats. Saved responses trail the transcripts until the next
   * usage scan; `lastSampleAt` says how far. Absent from older servers.
   */
  recent: Schema.optional(
    Schema.Struct({
      since: IsoDateTime,
      lastSampleAt: Schema.optional(IsoDateTime),
      tokens: NonNegativeInt,
      cachedTokens: NonNegativeInt,
      outputTokens: NonNegativeInt,
      /** Chats with a running turn and saved responses in the span, heaviest 16. */
      chats: Schema.Array(
        Schema.Struct({
          threadId: ThreadId,
          tokens: NonNegativeInt,
          cachedTokens: NonNegativeInt,
          outputTokens: NonNegativeInt,
        }),
      ),
    }),
  ),
});
export type UsageContributors = typeof UsageContributors.Type;

const ThreadUsageAmount = Schema.Struct({
  tokens: UsageTokenTotals,
  costUsd: Schema.Number,
  unpricedTokens: NonNegativeInt,
});

export const ThreadUsageInput = Schema.Struct({
  threadId: ThreadId,
  timeZone: TrimmedNonEmptyString,
  /**
   * Wait for an in-flight refresh to finish instead of answering from cached
   * scan data. Clients send it as the follow-up to a `refreshing` response.
   */
  awaitRefresh: Schema.optional(Schema.Boolean),
  /** Also answer `perSubagent`, which a long chat has a thousand rows of. */
  perSubagent: Schema.optional(Schema.Boolean),
});
export type ThreadUsageInput = typeof ThreadUsageInput.Type;

/** Observed transcript usage, including subagent descendants, at API-equivalent prices. */
export const ThreadUsage = Schema.Struct({
  readAt: Schema.String,
  allTime: ThreadUsageAmount,
  today: ThreadUsageAmount,
  compactions: Schema.Struct({
    count: NonNegativeInt,
    summarizedTokens: NonNegativeInt,
    unknownSizes: NonNegativeInt,
    last: Schema.NullOr(
      Schema.Struct({
        beforeTokens: Schema.NullOr(NonNegativeInt),
        afterTokens: Schema.NullOr(NonNegativeInt),
        at: Schema.String,
      }),
    ),
  }),
  subagentRuns: NonNegativeInt,
  subagents: Schema.Array(
    Schema.Struct({ model: Schema.String, runs: NonNegativeInt, tokens: NonNegativeInt }),
  ),
  /** Subagents that ran on another computer, whose use is in none of these numbers. */
  subagentsElsewhere: Schema.optionalKey(NonNegativeInt),
  /**
   * What each subagent of this chat used, with everything it started itself, by the subagent's
   * chat. One on another computer is missing: its transcripts are there.
   */
  perSubagent: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        threadId: ThreadId,
        costUsd: Schema.Number,
        unpricedTokens: NonNegativeInt,
      }),
    ),
  ),
  weeklyShare: Schema.NullOr(
    Schema.Struct({
      percent: Schema.Number,
      startsAt: Schema.String,
      endsAt: Schema.String,
      chats: Schema.Array(
        Schema.Struct({ threadId: ThreadId, title: Schema.String, percent: Schema.Number }),
      ),
      othersPercent: Schema.Number,
    }),
  ),
  /** Missing transcripts, ambiguous account ownership, or bounded projection coverage. */
  notes: Schema.Array(Schema.String),
  /**
   * Present when this chat's usage answered from cached scan data while a
   * refresh runs. Repeat the request with `awaitRefresh: true` for fresh totals.
   */
  refreshing: Schema.optionalKey(Schema.Literal(true)),
});
export type ThreadUsage = typeof ThreadUsage.Type;

export class UsageReadError extends Schema.TaggedError<UsageReadError>()("UsageReadError", {
  reason: Schema.Literals(["scanFailed", "invalidWindow"]),
  /** Stable, bounded description. The underlying failure travels in `cause`. */
  detail: TrimmedNonEmptyString,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

/** One Token use level for one harness: SSHCode's own text in front of the model per request. */
const AgentTokenCostLevel = Schema.Struct({
  /** Rules plus the tool list or discovery index the model reads up front, in UTF-8 bytes. */
  fixedTextBytes: NonNegativeInt,
  /** Tool schemas are not in that text: the agent loads one when it looks the tool up. */
  toolsLoadOnLookup: Schema.Boolean,
});

/** Settings > Agents cost line for one harness this server runs, at the current Subagents level. */
export const AgentTokenCostHarness = Schema.Struct({
  /** `AgentTokenHarness` key; a string so an older client skips a harness it does not know. */
  harness: TrimmedNonEmptyString,
  low: AgentTokenCostLevel,
  default: AgentTokenCostLevel,
  high: AgentTokenCostLevel,
  /** Provider turns on this harness in the last 7 days. */
  turns: NonNegativeInt,
  /** Median context size of those turns' last model request; absent without reported sizes. */
  typicalRequestTokens: Schema.optional(NonNegativeInt),
  /** What the measurement means when a harness's version or boundary changes it. */
  detail: Schema.optional(TrimmedNonEmptyString),
});
export type AgentTokenCostHarness = typeof AgentTokenCostHarness.Type;

export const AgentTokenCost = Schema.Struct({
  readAt: Schema.String,
  harnesses: Schema.Array(AgentTokenCostHarness),
});
export type AgentTokenCost = typeof AgentTokenCost.Type;
