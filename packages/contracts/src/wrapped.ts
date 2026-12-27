import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

/** "SSHCode Wrapped": one computer's year in numbers, and all computers together. */

export const WrappedReadInput = Schema.Struct({
  year: Schema.Int.check(Schema.isBetween({ minimum: 2000, maximum: 9998 })),
  /** IANA name. Days and hours are the person's local ones. */
  timeZone: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
});
export type WrappedReadInput = typeof WrappedReadInput.Type;

const Amount = Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0));

/** A local day with something on it: `2026-10-15`. */
export const WrappedDay = Schema.Struct({
  date: Schema.String,
  /** Messages the person wrote. */
  prompts: NonNegativeInt,
  /** Turns that began this day, subagents' included. */
  turns: NonNegativeInt,
  /** Subagents that began this day. */
  subagents: NonNegativeInt,
  /** Tokens read (cached ones too) and written by this day's turns. */
  tokens: Amount,
  /** Most agents working in the same moment. */
  peak: NonNegativeInt,
});
export type WrappedDay = typeof WrappedDay.Type;

export const WrappedModel = Schema.Struct({
  /** The id the provider knows it by. */
  model: Schema.String,
  /** The program: a driver (`claudeAgent`), or `acpRegistry:<agent>` for a registry agent. */
  provider: Schema.String,
  turns: NonNegativeInt,
  subagents: NonNegativeInt,
  tokens: Amount,
});
export type WrappedModel = typeof WrappedModel.Type;

export const WrappedPeak = Schema.Struct({ agents: NonNegativeInt, at: Schema.String });
export type WrappedPeak = typeof WrappedPeak.Type;

export const WrappedLongest = Schema.Struct({
  hours: Amount,
  /** When it began. */
  at: Schema.String,
  model: Schema.String,
});
export type WrappedLongest = typeof WrappedLongest.Type;

/**
 * When agents began and stopped working, so several computers' most-at-once can be found in the
 * same moment. `steps` is a list of seconds since the step before (the first since `from`), each
 * followed by one `U` per agent that began and one `D` per agent that stopped: `0U42UU7D`.
 */
export const WrappedSpans = Schema.Struct({
  /** Seconds since 1970. */
  from: NonNegativeInt,
  steps: Schema.String,
});
export type WrappedSpans = typeof WrappedSpans.Type;

/** One computer's year. Numbers and model ids only: no titles, names, folders or text. */
export const WrappedYear = Schema.Struct({
  year: Schema.Int,
  /** The zone its days and hours are in. */
  timeZone: Schema.String,
  firstDay: Schema.NullOr(Schema.String),
  /** Oldest first, only days with something. */
  days: Schema.Array(WrappedDay),
  /** The person's messages by local hour, 24 of them. */
  hours: Schema.Array(NonNegativeInt),
  /** Of the messages, how many were sent from the phone. */
  fromPhone: NonNegativeInt,
  /** Chats the person wrote in, without subagents' chats. */
  chats: NonNegativeInt,
  models: Schema.Array(WrappedModel),
  outputTokens: Amount,
  /** All turns' working time together. */
  agentHours: Amount,
  peak: Schema.NullOr(WrappedPeak),
  longest: Schema.NullOr(WrappedLongest),
  spans: Schema.optional(WrappedSpans),
});
export type WrappedYear = typeof WrappedYear.Type;

export class WrappedReadError extends Schema.TaggedError<WrappedReadError>()("WrappedReadError", {
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.reason;
  }
}
