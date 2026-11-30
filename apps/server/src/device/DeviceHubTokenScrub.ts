/**
 * Keeps the device hub's session token out of everything the proxy returns.
 *
 * The proxy allows only routes known not to carry the token, so this is the
 * second line: a hub update that starts echoing it somewhere is masked here,
 * not handed to a read-only client. Bodies are scanned as they stream, without
 * buffering, so device video keeps its latency.
 */

/** A match may only cross a chunk edge with this many bytes already sent: at most 18 of 256 bits. */
const MAX_UNMASKED_EDGE = 3;

const maskAll = (work: Buffer, needle: Buffer, from: number) => {
  for (let at = work.indexOf(needle); at !== -1; at = work.indexOf(needle, at + 1)) {
    work.fill(0x78, Math.max(at, from), at + needle.length);
  }
};

/** Masks the token in one whole message, such as a WebSocket frame. */
export const scrubFrame = <A extends string | Uint8Array>(token: string, frame: A): A => {
  if (typeof frame === "string") {
    return (frame.includes(token) ? frame.replaceAll(token, "x".repeat(token.length)) : frame) as A;
  }
  const bytes = Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength);
  if (bytes.indexOf(token) === -1) return frame;
  const copy = Buffer.from(bytes);
  maskAll(copy, Buffer.from(token), 0);
  return new Uint8Array(copy.buffer, copy.byteOffset, copy.byteLength) as A;
};

/**
 * A stateful masker for a byte stream. `push` returns what may be sent now;
 * `flush` returns what is left at the end. Only a chunk ending in four or more
 * bytes of the token's start is held back, and masked if the token does not
 * follow; random media does that about once in 2^32 chunk ends.
 */
export const makeStreamScrubber = (token: string) => {
  const needle = Buffer.from(token);
  let sentTail: Buffer = Buffer.alloc(0);
  let held: Buffer = Buffer.alloc(0);
  const push = (chunk: Uint8Array): Uint8Array => {
    const work = Buffer.concat([sentTail, held, chunk]);
    maskAll(work, needle, sentTail.length);
    // The longest start of the token the bytes end with, counting bytes already
    // sent; once it reaches four characters, its unsent part waits for more.
    let hold = 0;
    for (let k = Math.min(needle.length - 1, work.length); k > MAX_UNMASKED_EDGE; k--) {
      if (work.subarray(work.length - k).equals(needle.subarray(0, k))) {
        hold = Math.min(k, work.length - sentTail.length);
        break;
      }
    }
    // A held start of the token that did not go on to complete is masked too.
    if (held.length > 0 && !(hold > 0 && work.length - hold <= sentTail.length)) {
      work.fill(0x78, sentTail.length, sentTail.length + held.length);
    }
    const out = work.subarray(sentTail.length, work.length - hold);
    held = Buffer.from(work.subarray(work.length - hold));
    sentTail = Buffer.from(
      work.subarray(Math.max(0, work.length - hold - MAX_UNMASKED_EDGE), work.length - hold),
    );
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
  };
  // A held partial token is masked, never sent.
  const flush = (): Uint8Array => new Uint8Array(Buffer.alloc(held.length, 0x78));
  return { push, flush };
};

/** Response headers without any whose value carries the token, redirects included. */
export const scrubHeaders = (token: string, headers: Record<string, string>) =>
  Object.fromEntries(Object.entries(headers).filter(([, value]) => !value.includes(token)));
