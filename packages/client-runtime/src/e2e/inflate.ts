import { Inflate } from "fflate";

import { inflateRawBounded } from "../rpc/messageCompression.ts";

/** Largest `ul` the server may announce on a `z: true` response (§8.3). */
export const MAX_Z_BODY_BYTES = 32 * 1024 * 1024;
const MAX_STEP_OUTPUT = 64 * 1024;
// Raw DEFLATE expands at most about 1032x: 63 input bytes stay under 64 KiB of output.
const STEP_INPUT = 63;

/** The E2E session's `inflateRpc`: the plaintext socket's bounded inflate, returning bytes. */
export function inflateRpcBounded(compressed: Uint8Array, maxOutputBytes: number): Uint8Array {
  if (compressed.byteLength === 0) throw new Error("Empty compressed RPC message");
  const parts: Uint8Array[] = [];
  let size = 0;
  let ended = false;
  inflateRawBounded(
    compressed,
    maxOutputBytes,
    (part, final) => {
      parts.push(part);
      size += part.byteLength;
      ended ||= final;
    },
    "RPC message",
  );
  if (!ended) throw new Error("Compressed RPC message ended early");
  const out = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/** fflate keeps no public end-of-stream signal; its state marks the final block done. */
interface InflateState {
  readonly s?: { readonly f?: number; readonly l?: unknown; readonly p?: number };
  readonly p?: Uint8Array;
}

/**
 * A `z: true` body (§8.3, A-E6.3): one raw-DEFLATE stream that must inflate to exactly `ul`
 * bytes. Output comes in steps of at most 64 KiB. Fails past `ul`, short of it at `finish`,
 * on corrupt input, and on bytes after the stream's end.
 */
export function createBodyInflater(ul: number) {
  if (!Number.isSafeInteger(ul) || ul < 0 || ul > MAX_Z_BODY_BYTES) {
    throw new Error("Invalid uncompressed length");
  }
  let produced = 0;
  let out: Uint8Array[] = [];
  const inflater = new Inflate((part) => {
    produced += part.byteLength;
    if (produced > ul) throw new Error("Compressed body exceeds its length");
    for (let offset = 0; offset < part.byteLength; offset += MAX_STEP_OUTPUT) {
      out.push(part.slice(offset, offset + MAX_STEP_OUTPUT));
    }
  });
  const state = inflater as unknown as InflateState;
  const streamEnded = () => state.s?.f === 1 && !state.s.l;
  const checkTrailing = () => {
    // After the final block, pending input past the last partially read byte is extra input.
    const pending = (state.p?.length ?? 0) - ((state.s?.p ?? 0) > 0 ? 1 : 0);
    if (streamEnded() && pending > 0) {
      throw new Error("Bytes after the compressed body");
    }
  };
  const take = () => {
    const parts = out;
    out = [];
    return parts;
  };
  return {
    push(chunk: Uint8Array): Uint8Array[] {
      for (let offset = 0; offset < chunk.byteLength; offset += STEP_INPUT) {
        if (streamEnded()) throw new Error("Bytes after the compressed body");
        inflater.push(chunk.subarray(offset, offset + STEP_INPUT), false);
        checkTrailing();
      }
      return take();
    },
    finish(): Uint8Array[] {
      inflater.push(new Uint8Array(0), true);
      checkTrailing();
      if (!streamEnded() || produced !== ul) throw new Error("Compressed body is incomplete");
      return take();
    },
  };
}
