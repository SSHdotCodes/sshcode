import { describe, expect, it } from "vite-plus/test";

import { makeStreamScrubber, scrubFrame, scrubHeaders } from "./DeviceHubTokenScrub.ts";

// Obviously fake, padded to the hub's 43-character token length.
const TOKEN = "test-hub-token-0001".padEnd(43, "0");
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const run = (chunks: ReadonlyArray<string>) => {
  const scrubber = makeStreamScrubber(TOKEN);
  const out = chunks.map((chunk) => decoder.decode(scrubber.push(encoder.encode(chunk))));
  return { joined: out.join("") + decoder.decode(scrubber.flush()), out };
};

describe("device hub token scrub", () => {
  it("masks the token wherever a stream splits it, leaving at most three characters", () => {
    const text = `a${TOKEN}b${TOKEN}`;
    for (let first = 0; first <= text.length; first++) {
      for (const second of [first, Math.min(text.length, first + 5), text.length]) {
        const { joined, out } = run([
          text.slice(0, first),
          text.slice(first, second),
          text.slice(second),
        ]);
        expect(joined.length).toBe(text.length);
        // At most the token's first three characters survive a split; no four in a row do.
        for (let at = 0; at + 4 <= TOKEN.length; at++) {
          expect(joined).not.toContain(TOKEN.slice(at, at + 4));
        }
        if (first === 0 && second === text.length) {
          expect(joined).toBe(`a${"x".repeat(TOKEN.length)}b${"x".repeat(TOKEN.length)}`);
        }
        // Whatever left before the next chunk arrived holds at most 3 token characters in a row.
        for (const piece of out) {
          for (let k = 4; k <= TOKEN.length; k++) {
            expect(piece.endsWith(TOKEN.slice(0, k)) && !piece.endsWith(TOKEN)).toBe(false);
          }
        }
      }
    }
  });

  it("never lets four token characters in a row through, however finely a stream is cut", () => {
    const text = `x${TOKEN}${TOKEN.slice(0, 20)}y${TOKEN}z`;
    let seed = 7;
    for (let round = 0; round < 500; round++) {
      const chunks: Array<string> = [];
      for (let at = 0; at < text.length;) {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        const size = seed % 6;
        chunks.push(text.slice(at, at + size));
        at += size;
      }
      const { joined } = run(chunks);
      expect(joined.length).toBe(text.length);
      for (let at = 0; at + 4 <= TOKEN.length; at++) {
        expect(joined).not.toContain(TOKEN.slice(at, at + 4));
      }
    }
  });

  it("holds nothing back from a stream that does not look like the token", () => {
    const scrubber = makeStreamScrubber(TOKEN);
    const chunk = encoder.encode(`frame ${TOKEN.slice(0, 3)}`);
    expect(decoder.decode(scrubber.push(chunk))).toBe(`frame ${TOKEN.slice(0, 3)}`);
    expect(scrubber.flush().length).toBe(0);
  });

  it("masks a partial token left at the end of a stream", () => {
    expect(run([`end ${TOKEN.slice(0, 10)}`]).joined).toBe(`end ${"x".repeat(10)}`);
  });

  it("masks frames and drops headers that carry the token", () => {
    expect(scrubFrame(TOKEN, `{"t":"${TOKEN}"}`)).toBe(`{"t":"${"x".repeat(TOKEN.length)}"}`);
    expect(decoder.decode(scrubFrame(TOKEN, encoder.encode(`[${TOKEN}]`)))).toBe(
      `[${"x".repeat(TOKEN.length)}]`,
    );
    const plain = encoder.encode("plain");
    expect(scrubFrame(TOKEN, plain)).toBe(plain);
    expect(
      scrubHeaders(TOKEN, { location: `/?token=${TOKEN}`, "x-ok": "1", cookie: `t=${TOKEN}` }),
    ).toEqual({ "x-ok": "1" });
  });
});
