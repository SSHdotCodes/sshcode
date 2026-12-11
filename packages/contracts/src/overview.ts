import * as Schema from "effect/Schema";

import { RunId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { isModelManagerThreadId } from "./modelManager.ts";

/**
 * Overview is a read-only chat that tells the user what is going on across
 * all their chats. Its threads are ordinary threads whose ids carry this
 * prefix, so the server and every client recognise them without stored state.
 */
export const OVERVIEW_THREAD_ID_PREFIX = "overview-";

export const OVERVIEW_THREAD_TITLE = "Overview";

export function isOverviewThreadId(threadId: string): boolean {
  return threadId.startsWith(OVERVIEW_THREAD_ID_PREFIX);
}

/** App-owned assistants have their own UI rather than ordinary chat entries. */
export function isHelperThreadId(threadId: string): boolean {
  return isOverviewThreadId(threadId) || isModelManagerThreadId(threadId);
}

/** An offer is data in the Overview conversation until the owner confirms it. */
export const OVERVIEW_OFFER_ACTION_TOOL = "overview_offer_action";
export const OverviewAction = Schema.Literals(["send", "stop", "retry", "open"]);
export const OverviewOfferActionInput = Schema.Struct({
  threadId: ThreadId,
  action: OverviewAction,
  text: Schema.optional(Schema.String.check(Schema.isMaxLength(2_000))),
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(48)),
});
export type OverviewOfferActionInput = typeof OverviewOfferActionInput.Type;

export const OverviewActionOffer = OverviewOfferActionInput.mapFields((fields) => ({
  ...fields,
  title: Schema.String,
  runId: Schema.optional(RunId),
}));
export type OverviewActionOffer = typeof OverviewActionOffer.Type;

export const OverviewSummaryInput = Schema.Struct({
  force: Schema.optionalKey(Schema.Boolean),
  /** Wait for a generation another call already started. */
  wait: Schema.optionalKey(Schema.Boolean),
});
export type OverviewSummaryInput = typeof OverviewSummaryInput.Type;

export const OverviewSummary = Schema.Struct({
  text: Schema.NullOr(Schema.String),
  generatedAt: Schema.NullOr(Schema.Number),
  generating: Schema.Boolean,
  failed: Schema.Boolean,
});
export type OverviewSummary = typeof OverviewSummary.Type;
