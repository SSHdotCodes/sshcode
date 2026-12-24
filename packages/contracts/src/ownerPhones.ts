import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * The owner's phone with full owner rights from anywhere (inside the encrypted
 * connection), one at a time. It is added with a one-time code shown on the computer and typed
 * on the phone; the phone sends only a proof bound to its own key.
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
  /** This computer gets its phone from the Mac: add or remove it there. */
  managedByMac: Schema.optionalKey(Schema.Boolean),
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

/** Syncs which phone key to trust, or null for none. Accepted only from a primary host's owner link. */
export const OwnerPhoneSyncInput = Schema.Struct({
  phone: Schema.NullOr(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{20,128}$/u))),
});
export type OwnerPhoneSyncInput = typeof OwnerPhoneSyncInput.Type;

export const OwnerPhoneSyncResult = Schema.Struct({
  changed: Schema.Boolean,
});
export type OwnerPhoneSyncResult = typeof OwnerPhoneSyncResult.Type;

export const EncryptedOnlyState = Schema.Literals(["off", "on", "locked"]);
export type EncryptedOnlyState = typeof EncryptedOnlyState.Type;

/** What turning on encrypted-only remote connections will stop right now on this computer. */
export const EncryptedOnlyImpact = Schema.Struct({
  otherSessions: Schema.Int,
  pairingLinks: Schema.Int,
  guestLinks: Schema.Int,
  remoteLinks: Schema.Int,
  unsignedWebhooks: Schema.Int,
  outsideAgents: Schema.Boolean,
  cloudSessions: Schema.Int,
});
export type EncryptedOnlyImpact = typeof EncryptedOnlyImpact.Type;

export const EncryptedOnlyStatusResult = Schema.Struct({
  state: EncryptedOnlyState,
  canEnable: Schema.Boolean,
  canManage: Schema.Boolean,
  available: Schema.Boolean,
  impact: EncryptedOnlyImpact,
});
export type EncryptedOnlyStatusResult = typeof EncryptedOnlyStatusResult.Type;

export const EncryptedOnlySetInput = Schema.Struct({
  action: Schema.Literals(["on", "off", "reset"]),
});
export type EncryptedOnlySetInput = typeof EncryptedOnlySetInput.Type;

export const EncryptedOnlySetResult = Schema.Struct({
  state: EncryptedOnlyState,
  canEnable: Schema.Boolean,
});
export type EncryptedOnlySetResult = typeof EncryptedOnlySetResult.Type;

export class OwnerPhoneError extends Schema.TaggedError<OwnerPhoneError>()("OwnerPhoneError", {
  message: Schema.String,
}) {}
