import * as DateTime from "effect/DateTime";

const BOUNDARY_WHITESPACE_RE = /^\s|\s$/;
const ISO_UTC_DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
/** Matches `ProviderInstanceId` / `slugSchema` in `@t3tools/contracts`. */
const PROVIDER_SLUG_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

/** Returns true when `value` is a non-null, non-array object record. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Matches `TrimmedNonEmptyString` without calling `trim()` on Hermes when the
 * string is already trimmed. Untrimmed strings return false so callers fall
 * back to Effect Schema for trimming.
 */
export function isTrimmedNonEmptyString(value: unknown, maxLength?: number): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  if (maxLength !== undefined && value.length > maxLength) return false;
  const first = value.charCodeAt(0);
  const last = value.charCodeAt(value.length - 1);
  if (first <= 32 || last <= 32) return false;
  if (first >= 127 || last >= 127) return !BOUNDARY_WHITESPACE_RE.test(value);
  return true;
}

export function isNullableTrimmedNonEmptyString(value: unknown): value is string | null {
  return value === null || isTrimmedNonEmptyString(value);
}

export function isProviderInstanceId(value: unknown): value is string {
  return typeof value === "string" && PROVIDER_SLUG_RE.test(value);
}

export function isSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

export function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Fast-path parser for canonical ISO-8601 UTC timestamps produced by Effect's
 * `DateTimeUtcFromString` encoder. Non-canonical strings return `undefined` so
 * callers fall back to Effect Schema.
 */
export function parseIsoUtc(value: unknown): DateTime.Utc | undefined {
  if (typeof value !== "string" || !ISO_UTC_DATE_TIME_RE.test(value)) return undefined;
  const epochMs = Date.parse(value);
  return Number.isNaN(epochMs) ? undefined : DateTime.makeUnsafe(epochMs);
}

/** Returns `null` for JSON null, a `DateTime.Utc` for valid ISO UTC, or `undefined` on mismatch. */
export function parseNullableIsoUtc(value: unknown): DateTime.Utc | null | undefined {
  if (value === null) return null;
  return parseIsoUtc(value);
}

/** Ensures every enumerable own key of `record` belongs to `allowedKeys`. */
export function hasOnlyAllowedKeys(
  record: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
): boolean {
  for (const key in record) {
    if (!allowedKeys.has(key)) return false;
  }
  return true;
}
