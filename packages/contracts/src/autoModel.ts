import * as Schema from "effect/Schema";
import { ThreadId, IsoDateTime } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { AutoModelRoute } from "./orchestrationV2.ts";

const AutoModelPicks = Schema.Struct({
  leaveOut: Schema.Array(Schema.String),
  leaveOutRoutes: Schema.Array(AutoModelRoute),
  /** Original picks for chats and subagents, by the kind of work Auto named. */
  byWork: Schema.Array(
    Schema.Struct({ model: Schema.String, work: Schema.String, count: Schema.Int }),
  ),
});

/** How Auto's picks went in the chats started since a moment, such as the start of the month. */
export const AutoModelReport = Schema.Struct({
  picks: Schema.Int,
  /** Chats still on Auto's pick, or on the stronger model Auto offered later. */
  kept: Schema.Int,
  /** The kinds of work whose pick was changed most, in the words of `AutoModelWhy.work`. */
  mostChanged: Schema.Array(Schema.String),
  /** Requested by Usage. Absent on earlier servers and without Auto. */
  modelPicks: Schema.optionalKey(AutoModelPicks),
});
export type AutoModelReport = typeof AutoModelReport.Type;

export const AutoTaskKind = Schema.Literals([
  "design",
  "engineering",
  "video",
  "writing",
  "research",
  "chores",
  "general",
]);
export type AutoTaskKind = typeof AutoTaskKind.Type;

// Only counts cross back to the signed-in owner. No examples, titles,
// thread ids or learning data go to an outside decision model.
export const AutoModelPreference = Schema.Struct({
  task: AutoTaskKind,
  instanceId: Schema.String,
  model: Schema.String,
  starts: Schema.Int,
  overrides: Schema.Int,
  accepts: Schema.Int,
  declined: Schema.Int,
});
export type AutoModelPreference = typeof AutoModelPreference.Type;

/** First-message outcome only. Prompt contents never travel with this record. */
export const AutoModelFeedback = Schema.Struct({
  threadId: ThreadId,
  task: Schema.optionalKey(AutoTaskKind),
  at: IsoDateTime,
  suggestedTier: Schema.NullOr(Schema.Literals(["fast", "big"])),
  confidence: Schema.NullOr(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 }))),
  suggestedModel: Schema.NullOr(ModelSelection),
  shown: Schema.Boolean,
  manualPick: Schema.optionalKey(Schema.Boolean),
  accepted: Schema.Boolean,
  chosenModel: ModelSelection,
});
export type AutoModelFeedback = typeof AutoModelFeedback.Type;

/** A new chat's first message, for the decision model the server asks. Never stored. */
export const AutoModelDecisionInput = Schema.Struct({
  personalize: Schema.optionalKey(Schema.Boolean),
  text: Schema.String.check(Schema.isMaxLength(4000)),
  attachmentCount: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1000 })),
});
export type AutoModelDecisionInput = typeof AutoModelDecisionInput.Type;

/** How likely a quick model is enough for the message, 0 to 1, and which model said so. */
export const AutoModelDecision = Schema.Struct({
  quick: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  model: Schema.String,
});
export type AutoModelDecision = typeof AutoModelDecision.Type;
/** The local preferences also work when the external decision is disabled. */
export const AutoModelAdvice = Schema.Union([
  Schema.Struct({
    ...AutoModelDecision.fields,
    preferences: Schema.optionalKey(Schema.Array(AutoModelPreference)),
  }),
  Schema.Struct({
    quick: Schema.Null,
    model: Schema.Null,
    preferences: Schema.Array(AutoModelPreference),
  }),
]);
export type AutoModelAdvice = typeof AutoModelAdvice.Type;
