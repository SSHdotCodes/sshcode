import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * The owner's phones with full owner rights from anywhere (inside the encrypted
 * connection). A phone is added with a one-time code shown on the Mac and typed on
 * the phone; the phone sends only a proof bound to its own key.
 */
export const OwnerPhoneRecord = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  trustedAt: Schema.String,
});
export type OwnerPhoneRecord = typeof OwnerPhoneRecord.Type;

export const OwnerPhonePairingCode = Schema.Struct({
  code: TrimmedNonEmptyString,
  expiresAt: Schema.String,
});
export type OwnerPhonePairingCode = typeof OwnerPhonePairingCode.Type;

export const OwnerPhoneListResult = Schema.Struct({
  phones: Schema.Array(OwnerPhoneRecord),
  pairing: Schema.optionalKey(OwnerPhonePairingCode),
});
export type OwnerPhoneListResult = typeof OwnerPhoneListResult.Type;

export const OwnerPhoneRemoveInput = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
});
export type OwnerPhoneRemoveInput = typeof OwnerPhoneRemoveInput.Type;

export const OwnerPhoneRemoveResult = Schema.Struct({
  removed: Schema.Boolean,
});
export type OwnerPhoneRemoveResult = typeof OwnerPhoneRemoveResult.Type;

export const OwnerPhoneClaimInput = Schema.Struct({
  proof: TrimmedNonEmptyString.check(Schema.isMaxLength(128)),
});
export type OwnerPhoneClaimInput = typeof OwnerPhoneClaimInput.Type;

export const OwnerPhoneClaimResult = Schema.Struct({
  result: Schema.Literals(["trusted", "no-code", "wrong-code", "save-failed"]),
});
export type OwnerPhoneClaimResult = typeof OwnerPhoneClaimResult.Type;

export class OwnerPhoneError extends Schema.TaggedError<OwnerPhoneError>()("OwnerPhoneError", {
  message: Schema.String,
}) {}
