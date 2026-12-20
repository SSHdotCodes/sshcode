import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * UI-safe metadata for one enrolled E2E device. Public keys and origins are
 * never sent over this contract; `kind` and `enrolledVia` stay plain strings so
 * older clients decode future values without new enum literals.
 */
export const E2eDeviceRecord = Schema.Struct({
  id: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  kind: Schema.String,
  enrolledAt: Schema.String,
  enrolledVia: Schema.String,
  current: Schema.optionalKey(Schema.Boolean),
});
export type E2eDeviceRecord = typeof E2eDeviceRecord.Type;

export const E2eDeviceListResult = Schema.Struct({
  devices: Schema.Array(E2eDeviceRecord),
});
export type E2eDeviceListResult = typeof E2eDeviceListResult.Type;

export const E2eDeviceRemoveInput = Schema.Struct({
  id: TrimmedNonEmptyString,
});
export type E2eDeviceRemoveInput = typeof E2eDeviceRemoveInput.Type;

export const E2eDeviceRemoveResult = Schema.Struct({
  removed: Schema.Boolean,
});
export type E2eDeviceRemoveResult = typeof E2eDeviceRemoveResult.Type;

export class E2eDeviceError extends Schema.TaggedError<E2eDeviceError>()("E2eDeviceError", {
  message: Schema.String,
}) {}

export function formatE2eDeviceKind(kind: string): string {
  switch (kind) {
    case "ios":
      return "iPhone";
    case "android":
      return "Android";
    case "desktop":
      return "Mac";
    case "web":
      return "Browser";
    case "server":
      return "Server";
    default:
      return kind;
  }
}

export function formatE2eDeviceEnrolledVia(enrolledVia: string): string {
  switch (enrolledVia) {
    case "qr":
      return "by QR code";
    case "typed":
      return "by typed code";
    case "key":
      return "by key";
    default:
      return enrolledVia;
  }
}

export function formatE2eDeviceSubline(
  device: Pick<E2eDeviceRecord, "kind" | "enrolledAt" | "enrolledVia">,
  formatDate: (iso: string) => string,
): string {
  return `${formatE2eDeviceKind(device.kind)} · Added ${formatDate(device.enrolledAt)} · ${formatE2eDeviceEnrolledVia(device.enrolledVia)}`;
}
