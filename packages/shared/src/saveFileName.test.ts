import { describe, expect, it } from "vite-plus/test";

import { saveFileName } from "./saveFileName.ts";

describe("saveFileName", () => {
  it.each([
    ["Umsatz 2026.xlsx", "Umsatz 2026.xlsx"],
    ["résumé 👩‍💻 日本.docx", "résumé 👩‍💻 日本.docx"],
    [".env", ".env"],
    ["Makefile", "Makefile"],
    ['a"b\r\nSet-Cookie: x=1.zip', "a_b__Set-Cookie_ x=1.zip"],
    ["line\u2028break.txt", "line_break.txt"],
    ["..\\..\\boot.ini", ".._.._boot.ini"],
    ["bad\ud800name.pdf", "bad_name.pdf"],
    ["  spaced.txt  ", "spaced.txt"],
    ["", "file"],
    ["..", "file"],
    ["\u202e", "file"],
  ])("%j becomes %j", (name, saved) => {
    expect(saveFileName(name)).toBe(saved);
  });

  it("shows the ending the file has", () => {
    // Shown as "invoiceexe.xlsx" by a system that honors the mark.
    expect(saveFileName("invoice\u202excslx.exe")).toBe("invoice_xcslx.exe");
    expect(saveFileName(`report.xlsx${" ".repeat(200)}.exe`)).toBe("report.xlsx .exe");
    expect(saveFileName(`report.xlsx${"\u00a0".repeat(200)}.exe`)).toBe("report.xlsx .exe");
  });

  it("keeps the ending of a name that is too long, and whole characters", () => {
    const saved = saveFileName(`${"語".repeat(200)}.xlsx`);
    expect(new TextEncoder().encode(saved).byteLength).toBeLessThanOrEqual(255);
    expect(saved).toMatch(/^語+\.xlsx$/);
  });

  it("never produces an all-dot or trailing-space name after truncation", () => {
    expect(saveFileName(`${".".repeat(255)}${"a".repeat(20)}`)).toBe("file");
    expect(saveFileName(`${"_".repeat(255)}${"a".repeat(20)}`)).toBe("file");
    const trailingSpace = saveFileName(`${"a".repeat(254)} ${"b".repeat(20)}`);
    expect(new TextEncoder().encode(trailingSpace).byteLength).toBeLessThanOrEqual(255);
    expect(trailingSpace.endsWith(" ")).toBe(false);
    const trailingSpaceBeforeExt = saveFileName(`${"a".repeat(249)} ${"b".repeat(20)}.xlsx`);
    expect(new TextEncoder().encode(trailingSpaceBeforeExt).byteLength).toBeLessThanOrEqual(255);
    expect(trailingSpaceBeforeExt).toBe(`${"a".repeat(249)}.xlsx`);
  });
});
