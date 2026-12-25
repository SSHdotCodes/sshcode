import * as Schema from "effect/Schema";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const HarnessModelDefaults = Schema.Struct({
  model: Schema.optional(TrimmedNonEmptyString),
  options: Schema.optional(Schema.Record(TrimmedNonEmptyString, TrimmedNonEmptyString)),
});
export type HarnessModelDefaults = typeof HarnessModelDefaults.Type;

// The pairing script uses the same allowlists. These are catalog ids and
// effort levels, never arbitrary provider options or CLI fragments.
export const EFFORT_MODEL_ID =
  /^(?!constructor$|prototype$|.*:\/\/|(?:sk-|ghp_|github_pat_)[a-zA-Z0-9_-]{14})[a-zA-Z0-9][a-zA-Z0-9_.:+/@-]{0,191}$/;
export const EFFORT_LEVEL =
  /^(?:off|none|minimal|low|medium|high|xhigh|max|ultra|persistent|auto|default|extra_high|very_high|on|enabled|disabled|adaptive|thinking|instant|deep|normal|standard|maximal|extreme)$/;
export const PersonalEffort = Schema.Struct({
  // A reset also needs a timestamp so an older computer can't undo it.
  value: Schema.NullOr(Schema.String.check(Schema.isPattern(EFFORT_LEVEL))),
  pickedAt: Schema.Int.check(Schema.isGreaterThan(0)),
});
export type PersonalEffort = typeof PersonalEffort.Type;

export const HarnessDefaultsState = Schema.Struct({
  modelEfforts: Schema.optionalKey(
    Schema.Record(Schema.String.check(Schema.isPattern(EFFORT_MODEL_ID)), PersonalEffort),
  ),
  defaultHarness: Schema.optional(ProviderInstanceId),
  harnesses: Schema.Record(ProviderInstanceId, HarnessModelDefaults),
});
export type HarnessDefaultsState = typeof HarnessDefaultsState.Type;

/** Null clears a choice; omitted fields leave other devices' choices intact. */
export const HarnessDefaultsPatch = Schema.Struct({
  defaultHarness: Schema.optional(Schema.NullOr(ProviderInstanceId)),
  harnesses: Schema.optional(
    Schema.Record(
      ProviderInstanceId,
      Schema.NullOr(
        Schema.Struct({
          model: Schema.optional(Schema.NullOr(TrimmedNonEmptyString)),
          options: Schema.optional(
            Schema.Record(TrimmedNonEmptyString, Schema.NullOr(TrimmedNonEmptyString)),
          ),
        }),
      ),
    ),
  ),
});
export type HarnessDefaultsPatch = typeof HarnessDefaultsPatch.Type;

export class HarnessDefaultsError extends Schema.TaggedError<HarnessDefaultsError>()(
  "HarnessDefaultsError",
  {
    operation: Schema.Literals(["read", "decode", "write"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return this.operation === "write"
      ? "The harness defaults could not be saved. Check that the disk is not full, then try again."
      : "The harness defaults could not be read. Try again.";
  }
}
