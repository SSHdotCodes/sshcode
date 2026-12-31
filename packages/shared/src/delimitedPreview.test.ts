import { describe, expect, it } from "vite-plus/test";
import { filePreviewDelimiter, parseDelimitedPreview } from "./delimitedPreview.ts";

describe("delimited file previews", () => {
  it("recognizes an Excel-labeled CSV without treating a workbook as text", () => {
    const mimeType = "application/vnd.ms-excel";
    expect(filePreviewDelimiter({ name: "report.CSV", mimeType })).toBe(",");
    expect(filePreviewDelimiter({ name: "report.xls", mimeType })).toBeNull();
  });

  it("accepts application/csv for .csv files", () => {
    const mimeType = "application/csv; charset=utf-8";
    expect(filePreviewDelimiter({ name: "data.csv", mimeType })).toBe(",");
    expect(filePreviewDelimiter({ name: "data.tsv", mimeType })).toBeNull();
  });

  it("respects a specific MIME type before the extension", () => {
    expect(filePreviewDelimiter({ name: "data.CSV", mimeType: "text/plain" })).toBe(",");
    expect(filePreviewDelimiter({ name: "data.csv", mimeType: "application/pdf" })).toBeNull();
  });
  it("preserves quoted separators, escaped quotes, blank cells and line breaks", () => {
    expect(
      parseDelimitedPreview('\ufeffname,notes,empty\r\n"A, B","say ""hi""\nagain",\r\n', ","),
    ).toEqual({
      rows: [
        ["name", "notes", "empty"],
        ["A, B", 'say "hi"\nagain', ""],
      ],
      truncated: false,
    });
    expect(parseDelimitedPreview("one\ttwo\n\tthree", "\t").rows).toEqual([
      ["one", "two"],
      ["", "three"],
    ]);
  });
  it("parts a .csv from a country with a decimal comma at its semicolons", () => {
    expect(parseDelimitedPreview("Name;Preis\r\nMüller;12,50\r\n", ",").rows).toEqual([
      ["Name", "Preis"],
      ["Müller", "12,50"],
    ]);
    expect(parseDelimitedPreview('\ufeff"Ort, Land";Preis\nKöln;3', ",").rows).toEqual([
      ["Ort, Land", "Preis"],
      ["Köln", "3"],
    ]);
    expect(parseDelimitedPreview("Name;Preis, netto;Menge\nA;1,5;2", ",").rows).toEqual([
      ["Name", "Preis, netto", "Menge"],
      ["A", "1,5", "2"],
    ]);
    expect(parseDelimitedPreview("a\tb\n1\t2,5", ",").rows).toEqual([
      ["a", "b"],
      ["1", "2,5"],
    ]);
  });
  it("follows Excel's own word about the delimiter, and leaves it out of the table", () => {
    expect(parseDelimitedPreview("sep=;\r\na,b;c\r\n1;2", ",").rows).toEqual([
      ["a,b", "c"],
      ["1", "2"],
    ]);
  });
  it("keeps commas when a name has a semicolon, and a single column whole", () => {
    expect(parseDelimitedPreview("name; first,city\nA; B,C", ",").rows).toEqual([
      ["name; first", "city"],
      ["A; B", "C"],
    ]);
    expect(parseDelimitedPreview("name\na;b", ",").rows).toEqual([["name"], ["a;b"]]);
    expect(parseDelimitedPreview("a;b\tc", "\t").rows).toEqual([["a;b", "c"]]);
  });
  describe.each([",", "\t"] as const)("with delimiter %j", (delimiter) => {
    it("preserves a final quoted empty record without requiring a line ending", () => {
      for (const ending of ["", "\n", "\r\n"]) {
        expect(parseDelimitedPreview(`name\r\nAlice\r\n""${ending}`, delimiter)).toEqual({
          rows: [["name"], ["Alice"], [""]],
          truncated: false,
        });
      }
      expect(parseDelimitedPreview('""', delimiter)).toEqual({
        rows: [[""]],
        truncated: false,
      });
    });
    it("does not invent records for empty input or a trailing line ending", () => {
      for (const prefix of ["", "\ufeff"]) {
        expect(parseDelimitedPreview(prefix, delimiter).rows).toEqual([]);
        expect(parseDelimitedPreview(`${prefix}name\r\n`, delimiter).rows).toEqual([["name"]]);
        expect(parseDelimitedPreview(`${prefix}""`, delimiter).rows).toEqual([[""]]);
      }
    });
    it("keeps a quoted empty record at the row limit", () => {
      const text = `${"name\n".repeat(99)}""`;
      const preview = parseDelimitedPreview(text, delimiter);
      expect(preview.rows).toHaveLength(100);
      expect(preview.rows.at(-1)).toEqual([""]);
      expect(preview.truncated).toBe(false);
      expect(parseDelimitedPreview(`${text}\nextra`, delimiter).truncated).toBe(true);
    });
  });
  it("bounds rows, columns and cell length and reports partial content", () => {
    const table = parseDelimitedPreview(
      Array.from({ length: 101 }, () =>
        Array.from({ length: 31 }, () => "x".repeat(2001)).join(","),
      ).join("\n"),
      ",",
    );
    expect(table.truncated).toBe(true);
    expect(table.rows).toHaveLength(100);
    expect(table.rows[0]).toHaveLength(30);
    expect(table.rows[0]?.[0]).toHaveLength(2000);
    expect(parseDelimitedPreview('a,"unfinished', ",").truncated).toBe(true);
    expect(parseDelimitedPreview("a\n".repeat(150), ",", 120).rows).toHaveLength(120);
    expect(parseDelimitedPreview("a\n".repeat(150), ",", 150).truncated).toBe(false);
  });
});
