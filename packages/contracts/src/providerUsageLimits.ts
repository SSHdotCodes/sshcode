import * as Schema from "effect/Schema";

import {
  ForwardCompatibleArray,
  IsoDateTime,
  NonNegativeInt,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { UsageLimitSourceId } from "./usageLimitSourceId.ts";

/**
 * One rolling quota window a subscription provider reports for the signed-in
 * account, e.g. Claude's five-hour session or Codex's weekly allowance.
 *
 * `id` is stable per provider (`five_hour`, `seven_day_opus`, `primary`) so a
 * sparse turn-driven update lands on the same row a full probe produced.
 * `kind` only orders and labels the bar.
 */
export const ServerProviderUsageWindow = Schema.Struct({
  id: TrimmedNonEmptyString,
  kind: Schema.Literals(["session", "weekly", "monthly", "other"]),
  label: TrimmedNonEmptyString,
  /** When present, only these fully qualified model IDs share this limit. Empty means none. */
  modelIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  /** When present, only models from these provider IDs share this limit. Empty means none. */
  providerIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  usedPercent: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  /** Recorded use at the same point in the preceding seven-day window. */
  lastWeekUsedPercent: Schema.optional(
    Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  ),
  /** Recent measured rise, in percentage points per hour, when enough history exists. */
  recentPercentPerHour: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))),
  /** Live readings show no rise for at least 30 minutes. Omitted with insufficient history. */
  recentUsageFlat: Schema.optional(Schema.Literal(true)),
  /** Two adjacent half-hour samples normalized to percentage points per hour. */
  recentPaceComparison: Schema.optional(
    Schema.Struct({
      previous: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
      latest: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    }),
  ),
  /** Provider verdict, when known; a rounded 100% alone may still allow requests. */
  limited: Schema.optional(Schema.Boolean),
  resetsAt: Schema.optional(IsoDateTime),
  /** The provider said it will start this counter again before `resetsAt`, by about this time. */
  announcedResetAt: Schema.optionalKey(IsoDateTime),
  windowDurationMins: Schema.optional(NonNegativeInt),
  includedBudget: Schema.optional(
    Schema.Struct({
      amount: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
      currency: Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/u)),
    }),
  ),
  payAsYouGo: Schema.optional(Schema.Boolean),
  /** Display-only allowance for Usage. */
  informational: Schema.optional(Schema.Boolean),
  /**
   * When the counter started again from zero before its reset, for example after a banked
   * reset. What it reads now covers only the time since.
   */
  restartedAt: Schema.optional(IsoDateTime),
  /**
   * How many points this reading rose on each recent day (`YYYY-MM-DD`, the
   * server's local day), counted across resets. Set against the work done on
   * those days it says what one percent buys. The window's own start cannot:
   * providers reset a counter mid-window, and then a whole week of work looks
   * like it fitted in the little that has been used since. Present, even when
   * empty, on a server that counts.
   */
  dailyRise: Schema.optional(
    Schema.Array(
      Schema.Struct({
        day: Schema.String,
        percent: Schema.Number.check(Schema.isGreaterThanOrEqualTo(0)),
      }),
    ),
  ),
});
export type ServerProviderUsageWindow = typeof ServerProviderUsageWindow.Type;

/**
 * A provider's word that it will reset everyone's limits early. Kept after it came or was taken
 * back (`by` is then no later than `saidAt`), so the same post is not read as a new one.
 */
export const AnnouncedReset = Schema.Struct({
  by: IsoDateTime,
  saidAt: IsoDateTime,
  /** The post it was read in. */
  url: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(300))),
});
export type AnnouncedReset = typeof AnnouncedReset.Type;

/**
 * Reset credits a provider banks on the account. Codex grants these when it
 * has rate-limited the user unfairly; redeeming one clears the current
 * windows. Only present when the provider reports them at all.
 */
export const ServerProviderResetCredits = Schema.Struct({
  availableCount: NonNegativeInt,
  nextExpiresAt: Schema.optional(IsoDateTime),
  /** Pins hub redemption to the displayed credit, including retries from another client. */
  nextCreditId: Schema.optional(TrimmedNonEmptyString),
});
export type ServerProviderResetCredits = typeof ServerProviderResetCredits.Type;

/**
 * Remaining unit balance for providers that report a spendable balance instead
 * of percentage quota windows (for example ModelScope magicubes).
 */
export const ServerProviderUsageBalance = Schema.Struct({
  available: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  unit: TrimmedNonEmptyString,
  label: Schema.optional(TrimmedNonEmptyString),
});
export type ServerProviderUsageBalance = typeof ServerProviderUsageBalance.Type;

/**
 * Subscription usage the provider knows about the signed-in account.
 *
 * `unavailable` distinguishes an account that can never report windows (API
 * key, Bedrock) from a probe that failed this time, so clients can keep the
 * last good bars for the latter and clear them for the former.
 */
export const ServerProviderUsageLimits = Schema.Struct({
  checkedAt: IsoDateTime,
  windows: ForwardCompatibleArray(ServerProviderUsageWindow),
  /** Only until a check for an early reset succeeds or is switched off. */
  announcedResetCheckFailedAt: Schema.optionalKey(IsoDateTime),
  /** Remaining unit balance when the provider reports a balance instead of percentage windows. */
  balance: Schema.optional(ServerProviderUsageBalance),
  /** Saved windows served while the provider verifies its current limits. */
  refreshing: Schema.optionalKey(Schema.Boolean),
  /** Opaque credential identity when the provider does not report an account. */
  credentialFingerprint: Schema.optional(TrimmedNonEmptyString),
  resetCredits: Schema.optional(ServerProviderResetCredits),
  /** A provider environment variable needed before the plan's limits can be read. */
  requiredApiKey: Schema.optional(TrimmedNonEmptyString),
  /** Provider-owned usage settings when quota windows are not available to the client. */
  externalUsage: Schema.optional(
    Schema.Struct({
      label: TrimmedNonEmptyString,
      url: TrimmedNonEmptyString,
    }),
  ),
  unavailable: Schema.optional(
    Schema.Struct({
      reason: Schema.Literals(["unsupported", "probeFailed"]),
      message: Schema.optional(TrimmedNonEmptyString),
    }),
  ),
});
export type ServerProviderUsageLimits = typeof ServerProviderUsageLimits.Type;

/**
 * What is running on an account now and what that costs its limits, for choosing where new
 * sessions start. The last reading alone cannot show either: it is minutes old, and thirty
 * subagents started since then are not in it.
 */
export const ServerProviderAccountLoad = Schema.Struct({
  /**
   * Chats and subagents working on the account.
   */
  running: NonNegativeInt,
  /** The limits something is known about. One that is not listed is judged by its reading alone. */
  windows: Schema.Array(
    Schema.Struct({
      id: TrimmedNonEmptyString,
      /** Points an hour the work running now is expected to use. */
      percentPerHour: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
      /** Points an hour one more session adds, on a model of ordinary weight. */
      sessionPercentPerHour: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    }),
  ),
  /**
   * The account turned work away moments ago. New sessions go elsewhere until then, even once
   * other work on it answers again and `recentFailure` is gone.
   */
  refused: Schema.optional(
    Schema.Struct({
      kind: Schema.Literals(["limit", "failing", "sign-in"]),
      until: IsoDateTime,
      /** The refused models; absent means all of them. */
      modelIds: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
    }),
  ),
});
export type ServerProviderAccountLoad = typeof ServerProviderAccountLoad.Type;

/**
 * What an adapter reports when its runtime pushes a rate-limit update during
 * a turn. Sparse by contract: Claude's `rate_limit_event` names one window at
 * a time and Codex documents its notification as a partial. Windows merge by
 * `id` onto the instance's published snapshot; omitted windows are unchanged.
 */
export const ProviderUsageLimitsUpdate = Schema.Struct({
  windows: Schema.Array(ServerProviderUsageWindow),
});
export type ProviderUsageLimitsUpdate = typeof ProviderUsageLimitsUpdate.Type;

/**
 * One account a usage-limit source reports on. `driver` is the provider the
 * account belongs to, for the icon and colour clients already have; the
 * account itself is not something this environment can run turns on.
 */
export const UsageLimitSourceAccount = Schema.Struct({
  id: TrimmedNonEmptyString,
  driver: ProviderDriverKind,
  /** The signed-in address, when the source names one; clients blur it like provider auth. */
  email: Schema.optional(TrimmedNonEmptyString),
  /** Plan as the matching provider would label it (`ChatGPT Pro 20x Subscription`). */
  plan: Schema.optional(TrimmedNonEmptyString),
  /** The workspace the quota belongs to, when the source names one; see `ServerProviderAuth`. */
  workspaceId: Schema.optional(TrimmedNonEmptyString),
  usageLimits: ServerProviderUsageLimits,
});
export type UsageLimitSourceAccount = typeof UsageLimitSourceAccount.Type;

/**
 * The published state of one configured `usageLimitSources` entry. A source
 * that could not be read keeps `error` beside an empty account list rather
 * than vanishing, so the user can see it is configured but failing.
 */
export const UsageLimitSourceSnapshot = Schema.Struct({
  id: UsageLimitSourceId,
  kind: Schema.Literals(["cliproxy", "cloud"]),
  label: TrimmedNonEmptyString,
  checkedAt: IsoDateTime,
  accounts: ForwardCompatibleArray(UsageLimitSourceAccount),
  credits: Schema.optional(
    Schema.Struct({
      dollars: Schema.Number,
      defaultHours: Schema.Number,
      largeHours: Schema.Number,
      low: Schema.Boolean,
      periodEnd: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
  error: Schema.optional(TrimmedNonEmptyString),
});
export type UsageLimitSourceSnapshot = typeof UsageLimitSourceSnapshot.Type;

export const UsageLimitSourceSnapshots = ForwardCompatibleArray(UsageLimitSourceSnapshot);
export type UsageLimitSourceSnapshots = typeof UsageLimitSourceSnapshots.Type;

/**
 * Cloud storage the environment's machine can see. `usedBytes` is everything
 * counted against `totalBytes`, trash included. A failed read keeps the last
 * good numbers and their `checkedAt`, with `error` set.
 */
export const StorageUsageSnapshot = Schema.Struct({
  label: TrimmedNonEmptyString,
  totalBytes: NonNegativeInt,
  usedBytes: NonNegativeInt,
  trashedBytes: NonNegativeInt,
  checkedAt: IsoDateTime,
  error: Schema.optional(TrimmedNonEmptyString),
});
export type StorageUsageSnapshot = typeof StorageUsageSnapshot.Type;

export const UsageLimitSourceConsumeResetCreditInput = Schema.Struct({
  sourceId: UsageLimitSourceId,
  accountId: TrimmedNonEmptyString,
  creditId: TrimmedNonEmptyString,
});
export type UsageLimitSourceConsumeResetCreditInput =
  typeof UsageLimitSourceConsumeResetCreditInput.Type;

export const ProviderConsumeResetCreditInput = Schema.Union([
  Schema.Struct({ instanceId: ProviderInstanceId }),
  UsageLimitSourceConsumeResetCreditInput,
]);
export type ProviderConsumeResetCreditInput = typeof ProviderConsumeResetCreditInput.Type;

export class UsageLimitSourceError extends Schema.TaggedError<UsageLimitSourceError>()(
  "UsageLimitSourceError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

/** Mirrors Codex's own outcome set; other providers map onto it. */
export const ProviderConsumeResetCreditOutcome = Schema.Literals([
  "reset",
  "nothingToReset",
  "noCredit",
  "alreadyRedeemed",
]);
export type ProviderConsumeResetCreditOutcome = typeof ProviderConsumeResetCreditOutcome.Type;

export const ProviderConsumeResetCreditResult = Schema.Struct({
  outcome: ProviderConsumeResetCreditOutcome,
  /** Redemption succeeded, but a follow-up such as clearing the hub cooldown failed. */
  warning: Schema.optional(TrimmedNonEmptyString),
});
export type ProviderConsumeResetCreditResult = typeof ProviderConsumeResetCreditResult.Type;

/** A point-in-time view of one provider's limits, built for the /usage-limits panel. */
export const UsageLimitsReport = Schema.Struct({
  createdAt: IsoDateTime,
  accounts: Schema.Array(
    Schema.Struct({
      id: TrimmedNonEmptyString,
      driver: ProviderDriverKind,
      label: TrimmedNonEmptyString,
      plan: Schema.optional(TrimmedNonEmptyString),
      email: Schema.optional(TrimmedNonEmptyString),
      sourceLabel: Schema.optional(TrimmedNonEmptyString),
      instanceId: Schema.optional(ProviderInstanceId),
      resetCreditInput: Schema.optional(ProviderConsumeResetCreditInput),
      displayName: Schema.optional(Schema.String),
      accentColor: Schema.optional(Schema.String),
      limits: ServerProviderUsageLimits,
    }),
  ),
  notices: Schema.Array(Schema.String),
});
export type UsageLimitsReport = typeof UsageLimitsReport.Type;
