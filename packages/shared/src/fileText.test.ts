import { describe, expect, it } from "vite-plus/test";

import { decodeFileText } from "./fileText.ts";

const utf8 = (text: string) => new TextEncoder().encode(text);
/** One byte per letter, for text without signs from the upper half of Windows-1252. */
const latin1 = (text: string) => Uint8Array.from(text, (letter) => letter.charCodeAt(0));
const utf16 = (text: string, bigEndian = false) =>
  Uint8Array.from(
    Array.from("\uFEFF" + text, (letter) => letter.charCodeAt(0)).flatMap((code) =>
      bigEndian ? [code >> 8, code & 255] : [code & 255, code >> 8],
    ),
  );

describe("the text of a file", () => {
  it("is UTF-8 without a word about it", () => {
    expect(decodeFileText(utf8("Größe 👋\r\n"))).toEqual({ text: "Größe 👋\r\n" });
    expect(decodeFileText(new Uint8Array())).toEqual({ text: "" });
  });

  it("reads what Excel and older Windows programs write", () => {
    expect(decodeFileText(latin1("Name;Preis\r\nMüller;12,50 \x80\r\n"))).toEqual({
      text: "Name;Preis\r\nMüller;12,50 €\r\n",
      encoding: "Windows-1252",
    });
    for (const bigEndian of [false, true])
      expect(decodeFileText(utf16("Straße\r\n", bigEndian))).toEqual({
        text: "Straße\r\n",
        encoding: "UTF-16",
      });
  });

  it("keeps the umlauts of a log that has a broken byte", () => {
    const bytes = new Uint8Array([...utf8("übrig, größer\n"), 0xff, ...utf8("\nfertig\n")]);
    expect(decodeFileText(bytes)).toEqual({
      text: "übrig, größer\n\uFFFD\nfertig\n",
      encoding: "damaged UTF-8",
    });
  });

  it("takes nothing else for text", () => {
    expect(decodeFileText(new Uint8Array([65, 0, 66]))).toBeNull();
    expect(decodeFileText(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2]))).toBeNull();
    expect(decodeFileText(new Uint8Array([0xff, 0xfe, 65, 0, 0, 0]))).toBeNull();
    // An mp3 can start with the bytes that mark UTF-16.
    expect(decodeFileText(new Uint8Array([0xff, 0xfe, 0x00, 0xd8, 0x41, 0x00]))).toBeNull();
  });

  it("leaves out a letter cut in two by the limit, in every encoding", () => {
    expect(decodeFileText(utf8("aü").subarray(0, 2), true)).toEqual({ text: "a" });
    expect(decodeFileText(utf16("ab").subarray(0, 5), true)?.text).toBe("a");
    const log = new Uint8Array([...utf8("üöä"), 0xff, ...utf8("ü").subarray(0, 1)]);
    expect(decodeFileText(log, true)?.text).toBe("üöä\uFFFD");
  });
});
