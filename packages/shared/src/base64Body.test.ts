// @effect-diagnostics nodeBuiltinImport:off - puts V8 in the state of a long-running process.
import * as NodeV8 from "node:v8";
import { expect, it } from "vite-plus/test";

// What V8 does by itself after compiling about 1 MB of patterns. Before the import, so that the
// module's own patterns are compiled this way.
NodeV8.setFlagsFromString("--no-regexp-optimization");
const { base64BodyEnd } = await import("./base64Body.ts");

it("reads a 14 MB image body in a process that has run for long", () => {
  const body = "A".repeat(14_000_000);
  expect(() => /^[A-Za-z0-9+/]+={0,2}$/.test(body)).toThrow(RangeError);
  expect(base64BodyEnd(`${body}==`)).toBe(body.length + 2);
  expect(base64BodyEnd(`${body}?`)).toBe(body.length);
});

it("ends at the first other character, after at most two `=`", () => {
  expect(base64BodyEnd("QUJD")).toBe(4);
  expect(base64BodyEnd("QQ===")).toBe(4);
  expect(base64BodyEnd("QU-_", 0)).toBe(2);
  expect(base64BodyEnd("QU-_", 0, true)).toBe(4);
  expect(base64BodyEnd("<QUI=>", 1)).toBe(5);
  expect(base64BodyEnd("==", 0)).toBe(0);
  expect(base64BodyEnd("", 0)).toBe(0);
});
