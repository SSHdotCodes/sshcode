import { describe, expect, it } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import {
  hasOnlyAllowedKeys,
  isNonNegativeInt,
  isNullableTrimmedNonEmptyString,
  isPlainObject,
  isProviderInstanceId,
  isSafeInt,
  isTrimmedNonEmptyString,
  parseIsoUtc,
  parseNullableIsoUtc,
} from "./cache-decode-fast";

describe("isPlainObject", () => {
  it("returns true for plain objects", () => {
    expect(isPlainObject({})).toBe(true);
    expect(isPlainObject({ a: 1 })).toBe(true);
    expect(isPlainObject({ nested: { b: 2 } })).toBe(true);
  });

  it("returns false for null", () => {
    expect(isPlainObject(null)).toBe(false);
  });

  it("returns false for arrays", () => {
    expect(isPlainObject([])).toBe(false);
    expect(isPlainObject([1, 2, 3])).toBe(false);
  });

  it("returns false for primitives", () => {
    expect(isPlainObject("string")).toBe(false);
    expect(isPlainObject(123)).toBe(false);
    expect(isPlainObject(true)).toBe(false);
    expect(isPlainObject(undefined)).toBe(false);
  });

  it("returns false for functions", () => {
    expect(isPlainObject(() => {})).toBe(false);
  });
});

describe("isTrimmedNonEmptyString", () => {
  it("returns true for non-empty trimmed ASCII strings", () => {
    expect(isTrimmedNonEmptyString("hello")).toBe(true);
    expect(isTrimmedNonEmptyString("a")).toBe(true);
    expect(isTrimmedNonEmptyString("abc123")).toBe(true);
    expect(isTrimmedNonEmptyString("a b c")).toBe(true);
  });

  it("returns false for non-strings", () => {
    expect(isTrimmedNonEmptyString(null)).toBe(false);
    expect(isTrimmedNonEmptyString(undefined)).toBe(false);
    expect(isTrimmedNonEmptyString(123)).toBe(false);
    expect(isTrimmedNonEmptyString({})).toBe(false);
    expect(isTrimmedNonEmptyString([])).toBe(false);
  });

  it("returns false for empty string", () => {
    expect(isTrimmedNonEmptyString("")).toBe(false);
  });

  it("returns false for strings with leading whitespace", () => {
    expect(isTrimmedNonEmptyString(" hello")).toBe(false);
    expect(isTrimmedNonEmptyString("\thello")).toBe(false);
    expect(isTrimmedNonEmptyString("\nhello")).toBe(false);
    expect(isTrimmedNonEmptyString(" hello")).toBe(false);
  });

  it("returns false for strings with trailing whitespace", () => {
    expect(isTrimmedNonEmptyString("hello ")).toBe(false);
    expect(isTrimmedNonEmptyString("hello\t")).toBe(false);
    expect(isTrimmedNonEmptyString("hello\n")).toBe(false);
    expect(isTrimmedNonEmptyString("hello ")).toBe(false);
  });

  it("returns false for strings with both leading and trailing whitespace", () => {
    expect(isTrimmedNonEmptyString(" hello ")).toBe(false);
  });

  it("handles control characters at boundaries", () => {
    // char code 0-32 are control chars / whitespace
    expect(isTrimmedNonEmptyString("\x00hello")).toBe(false);
    expect(isTrimmedNonEmptyString("\x1fhello")).toBe(false);
    expect(isTrimmedNonEmptyString("hello\x00")).toBe(false);
    expect(isTrimmedNonEmptyString("hello\x1f")).toBe(false);
  });

  it("handles unicode strings correctly", () => {
    expect(isTrimmedNonEmptyString("héllo")).toBe(true);
    expect(isTrimmedNonEmptyString("日本語")).toBe(true);
    expect(isTrimmedNonEmptyString("🎉")).toBe(true);
  });

  it("returns false for unicode whitespace at boundaries", () => {
    // Non-breaking space (U+00A0) has char code 160 >= 127
    expect(isTrimmedNonEmptyString("\u00a0hello")).toBe(false);
    expect(isTrimmedNonEmptyString("hello\u00a0")).toBe(false);
    // Em space (U+2003)
    expect(isTrimmedNonEmptyString("\u2003hello")).toBe(false);
    expect(isTrimmedNonEmptyString("hello\u2003")).toBe(false);
  });

  it("respects maxLength parameter", () => {
    expect(isTrimmedNonEmptyString("hello", 5)).toBe(true);
    expect(isTrimmedNonEmptyString("hello", 4)).toBe(false);
    expect(isTrimmedNonEmptyString("hello", 10)).toBe(true);
    expect(isTrimmedNonEmptyString("hello", 0)).toBe(false);
  });

  it("handles single character strings", () => {
    expect(isTrimmedNonEmptyString("a")).toBe(true);
    expect(isTrimmedNonEmptyString(" ")).toBe(false);
    expect(isTrimmedNonEmptyString("\t")).toBe(false);
  });
});

describe("isNullableTrimmedNonEmptyString", () => {
  it("returns true for null", () => {
    expect(isNullableTrimmedNonEmptyString(null)).toBe(true);
  });

  it("returns true for valid trimmed strings", () => {
    expect(isNullableTrimmedNonEmptyString("hello")).toBe(true);
    expect(isNullableTrimmedNonEmptyString("a")).toBe(true);
  });

  it("returns false for invalid strings", () => {
    expect(isNullableTrimmedNonEmptyString("")).toBe(false);
    expect(isNullableTrimmedNonEmptyString(" hello")).toBe(false);
    expect(isNullableTrimmedNonEmptyString("hello ")).toBe(false);
  });

  it("returns false for non-strings and non-null", () => {
    expect(isNullableTrimmedNonEmptyString(undefined)).toBe(false);
    expect(isNullableTrimmedNonEmptyString(123)).toBe(false);
    expect(isNullableTrimmedNonEmptyString({})).toBe(false);
  });
});

describe("isProviderInstanceId", () => {
  it("returns true for valid provider instance IDs", () => {
    expect(isProviderInstanceId("codex")).toBe(true);
    expect(isProviderInstanceId("claude")).toBe(true);
    expect(isProviderInstanceId("my-provider")).toBe(true);
    expect(isProviderInstanceId("my_provider")).toBe(true);
    expect(isProviderInstanceId("a")).toBe(true);
    expect(isProviderInstanceId("A")).toBe(true);
    expect(isProviderInstanceId("a1")).toBe(true);
    expect(isProviderInstanceId("a-b_c")).toBe(true);
  });

  it("returns true for maximum length IDs (64 chars)", () => {
    const maxLength = "a".repeat(64);
    expect(isProviderInstanceId(maxLength)).toBe(true);
  });

  it("returns false for IDs exceeding maximum length", () => {
    const tooLong = "a".repeat(65);
    expect(isProviderInstanceId(tooLong)).toBe(false);
  });

  it("returns false for IDs starting with non-letter", () => {
    expect(isProviderInstanceId("1abc")).toBe(false);
    expect(isProviderInstanceId("-abc")).toBe(false);
    expect(isProviderInstanceId("_abc")).toBe(false);
    expect(isProviderInstanceId("")).toBe(false);
  });

  it("returns false for IDs with invalid characters", () => {
    expect(isProviderInstanceId("abc.def")).toBe(false);
    expect(isProviderInstanceId("abc def")).toBe(false);
    expect(isProviderInstanceId("abc@def")).toBe(false);
    expect(isProviderInstanceId("abc/def")).toBe(false);
  });

  it("returns false for non-strings", () => {
    expect(isProviderInstanceId(null)).toBe(false);
    expect(isProviderInstanceId(undefined)).toBe(false);
    expect(isProviderInstanceId(123)).toBe(false);
    expect(isProviderInstanceId({})).toBe(false);
  });
});

describe("isSafeInt", () => {
  it("returns true for safe integers", () => {
    expect(isSafeInt(0)).toBe(true);
    expect(isSafeInt(1)).toBe(true);
    expect(isSafeInt(-1)).toBe(true);
    expect(isSafeInt(42)).toBe(true);
    expect(isSafeInt(Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(isSafeInt(Number.MIN_SAFE_INTEGER)).toBe(true);
  });

  it("returns false for non-integers", () => {
    expect(isSafeInt(1.5)).toBe(false);
    expect(isSafeInt(0.1)).toBe(false);
    expect(isSafeInt(-1.5)).toBe(false);
  });

  it("returns false for unsafe integers", () => {
    expect(isSafeInt(Number.MAX_SAFE_INTEGER + 1)).toBe(false);
    expect(isSafeInt(Number.MIN_SAFE_INTEGER - 1)).toBe(false);
  });

  it("returns false for non-numbers", () => {
    expect(isSafeInt("42")).toBe(false);
    expect(isSafeInt(null)).toBe(false);
    expect(isSafeInt(undefined)).toBe(false);
    expect(isSafeInt({})).toBe(false);
    expect(isSafeInt(NaN)).toBe(false);
    expect(isSafeInt(Infinity)).toBe(false);
    expect(isSafeInt(-Infinity)).toBe(false);
  });
});

describe("isNonNegativeInt", () => {
  it("returns true for non-negative safe integers", () => {
    expect(isNonNegativeInt(0)).toBe(true);
    expect(isNonNegativeInt(1)).toBe(true);
    expect(isNonNegativeInt(42)).toBe(true);
    expect(isNonNegativeInt(Number.MAX_SAFE_INTEGER)).toBe(true);
  });

  it("returns false for negative integers", () => {
    expect(isNonNegativeInt(-1)).toBe(false);
    expect(isNonNegativeInt(-42)).toBe(false);
    expect(isNonNegativeInt(Number.MIN_SAFE_INTEGER)).toBe(false);
  });

  it("returns false for non-integers", () => {
    expect(isNonNegativeInt(1.5)).toBe(false);
    expect(isNonNegativeInt(0.1)).toBe(false);
    expect(isNonNegativeInt(-1.5)).toBe(false);
  });

  it("returns false for unsafe integers", () => {
    expect(isNonNegativeInt(Number.MAX_SAFE_INTEGER + 1)).toBe(false);
  });

  it("returns false for non-numbers", () => {
    expect(isNonNegativeInt("42")).toBe(false);
    expect(isNonNegativeInt(null)).toBe(false);
    expect(isNonNegativeInt(undefined)).toBe(false);
    expect(isNonNegativeInt(NaN)).toBe(false);
    expect(isNonNegativeInt(Infinity)).toBe(false);
  });
});

describe("parseIsoUtc", () => {
  it("parses valid ISO UTC timestamps", () => {
    const result = parseIsoUtc("2026-01-15T10:30:00Z");
    expect(result).toBeDefined();
    expect(result!.epochMilliseconds).toBe(Date.parse("2026-01-15T10:30:00Z"));
  });

  it("parses ISO UTC timestamps with milliseconds", () => {
    const result = parseIsoUtc("2026-01-15T10:30:00.123Z");
    expect(result).toBeDefined();
    expect(result!.epochMilliseconds).toBe(Date.parse("2026-01-15T10:30:00.123Z"));
  });

  it("parses ISO UTC timestamps with microseconds", () => {
    const result = parseIsoUtc("2026-01-15T10:30:00.123456Z");
    expect(result).toBeDefined();
    expect(result!.epochMilliseconds).toBe(Date.parse("2026-01-15T10:30:00.123456Z"));
  });

  it("returns undefined for non-strings", () => {
    expect(parseIsoUtc(null)).toBeUndefined();
    expect(parseIsoUtc(undefined)).toBeUndefined();
    expect(parseIsoUtc(123)).toBeUndefined();
    expect(parseIsoUtc({})).toBeUndefined();
  });

  it("returns undefined for non-canonical ISO formats", () => {
    expect(parseIsoUtc("2026-01-15")).toBeUndefined();
    expect(parseIsoUtc("2026-01-15T10:30:00")).toBeUndefined();
    expect(parseIsoUtc("2026-01-15 10:30:00Z")).toBeUndefined();
    expect(parseIsoUtc("2026-01-15T10:30:00+00:00")).toBeUndefined();
    expect(parseIsoUtc("2026-01-15T10:30:00.123+00:00")).toBeUndefined();
  });

  it("returns undefined for invalid dates that match the regex", () => {
    // Regex matches but Date.parse returns NaN
    expect(parseIsoUtc("2026-13-45T25:70:90Z")).toBeUndefined();
  });

  it("returns undefined for empty string", () => {
    expect(parseIsoUtc("")).toBeUndefined();
  });
});

describe("parseNullableIsoUtc", () => {
  it("returns null for null", () => {
    expect(parseNullableIsoUtc(null)).toBeNull();
  });

  it("returns a DateTime for valid ISO UTC", () => {
    const result = parseNullableIsoUtc("2026-01-15T10:30:00Z");
    expect(result).toBeDefined();
    expect(result).not.toBeNull();
    expect((result as DateTime.Utc).epochMilliseconds).toBe(Date.parse("2026-01-15T10:30:00Z"));
  });

  it("returns undefined for invalid strings", () => {
    expect(parseNullableIsoUtc("not a date")).toBeUndefined();
    expect(parseNullableIsoUtc("2026-01-15")).toBeUndefined();
  });

  it("returns undefined for non-strings (except null)", () => {
    expect(parseNullableIsoUtc(undefined)).toBeUndefined();
    expect(parseNullableIsoUtc(123)).toBeUndefined();
    expect(parseNullableIsoUtc({})).toBeUndefined();
  });
});

describe("hasOnlyAllowedKeys", () => {
  it("returns true for empty record", () => {
    expect(hasOnlyAllowedKeys({}, new Set(["a", "b"]))).toBe(true);
  });

  it("returns true when all keys are allowed", () => {
    expect(hasOnlyAllowedKeys({ a: 1, b: 2 }, new Set(["a", "b"]))).toBe(true);
    expect(hasOnlyAllowedKeys({ a: 1 }, new Set(["a", "b", "c"]))).toBe(true);
  });

  it("returns false when a key is not allowed", () => {
    expect(hasOnlyAllowedKeys({ a: 1, c: 2 }, new Set(["a", "b"]))).toBe(false);
    expect(hasOnlyAllowedKeys({ x: 1 }, new Set(["a", "b"]))).toBe(false);
  });

  it("handles inherited keys correctly (for...in includes them)", () => {
    const proto = { inherited: 1 };
    const obj = Object.create(proto);
    obj.own = 2;
    expect(hasOnlyAllowedKeys(obj, new Set(["own"]))).toBe(false);
    expect(hasOnlyAllowedKeys(obj, new Set(["own", "inherited"]))).toBe(true);
  });

  it("handles symbol keys (not iterated by for...in)", () => {
    const sym = Symbol("test");
    const obj = { [sym]: 1, a: 2 };
    expect(hasOnlyAllowedKeys(obj, new Set(["a"]))).toBe(true);
  });
});
