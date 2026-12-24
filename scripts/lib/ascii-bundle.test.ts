import { describe, expect, it } from "vite-plus/test";

import { asciiBundle, inlineRawText, toAscii } from "./ascii-bundle.ts";

const run = (code: string): unknown => new Function(`return (${code});`)();

describe("ascii bundle", () => {
  it.each([
    ["a string", '"naïve — 😀"'],
    ["a template", "`a — ${1 + 1} “b”`"],
    ["an escaped character", "`\\— \\\\— \\\\\\—`"],
    ["a comment", '/* — */ "x"'],
    ["a property name", "({ größe: 2 }).größe"],
    ["a pattern", '"a—b…c".replace(/[—…]/g, "-")'],
    ["an escaped pattern", '"a—b".replace(/\\—/, "-")'],
    ["a unicode pattern", '"a😀b".replace(/[😀]/u, "-")'],
  ])("reads the same after %s is written in ASCII", (_name, code) => {
    const ascii = toAscii(code);
    expect(ascii).not.toMatch(/[^\0-\x7f]/);
    expect(run(ascii)).toBe(run(code));
  });

  it("keeps raw text the same", () => {
    const code = "String.raw`a\\n—${1}“b” \\d`";
    const inlined = inlineRawText(code, "a.ts")!;
    const ascii = toAscii(inlined);
    expect(ascii).not.toMatch(/[^\0-\x7f]/);
    expect(run(ascii)).toBe(run(code));
    expect(run(ascii)).toBe("a\\n—1“b” \\d");
  });

  it("leaves modules without such raw text alone", () => {
    expect(inlineRawText("const a = `—`; sql`select 1`;", "a.ts")).toBeUndefined();
    expect(inlineRawText("String.raw`plain`;", "a.ts")).toBeUndefined();
  });

  it("stops the build when another tag would see different text", () => {
    expect(() => inlineRawText("sql`select '—'`;", "query.ts")).toThrow("query.ts");
  });

  it("rewrites chunks and leaves assets alone", () => {
    const bundle = {
      "a.mjs": { type: "chunk" as const, code: '"—"' },
      "a.mjs.map": { type: "asset" as const, source: "—" },
    };
    asciiBundle().generateBundle({}, bundle);
    expect(bundle["a.mjs"].code).toBe('"\\u2014"');
    expect(bundle["a.mjs.map"].source).toBe("—");
  });
});
