import { copyBytes, TAG_BYTES } from "./primitives.ts";

export const MAX_RECORD_DATA_BYTES = 16_384;
const HEADER_BYTES = 6;
const BLOCK_BYTES = 32;
const MAX_PADDED_BYTES = paddedSize(HEADER_BYTES + MAX_RECORD_DATA_BYTES + 1);
export const MIN_RECORD_BYTES = BLOCK_BYTES + TAG_BYTES;
export const MAX_RECORD_BYTES = MAX_PADDED_BYTES + TAG_BYTES;

export interface RecordFrame {
  readonly kind: number;
  readonly flags: number;
  readonly streamId: number;
  readonly data: Uint8Array;
}

function paddedSize(size: number): number {
  return Math.ceil(size / BLOCK_BYTES) * BLOCK_BYTES;
}

function checkHeader(kind: number, flags: number): void {
  if (
    !Number.isInteger(kind) ||
    kind < 1 ||
    kind > 8 ||
    !Number.isInteger(flags) ||
    flags < 0 ||
    flags > 0x0f
  ) {
    throw new Error("Invalid record kind or flags");
  }
}

/** Plaintext layout only. Stream semantics and kind-specific flags belong to the caller. */
export function encodeRecord(frame: RecordFrame): Uint8Array {
  checkHeader(frame.kind, frame.flags);
  if (
    !Number.isInteger(frame.streamId) ||
    frame.streamId < 0 ||
    frame.streamId > 0xffff_ffff ||
    frame.data.length > MAX_RECORD_DATA_BYTES
  ) {
    throw new Error("Invalid record stream ID or size");
  }
  const size = HEADER_BYTES + frame.data.length + 1;
  const bytes = new Uint8Array(paddedSize(size));
  bytes[0] = frame.kind;
  bytes[1] = frame.flags;
  new DataView(bytes.buffer).setUint32(2, frame.streamId);
  bytes.set(frame.data, HEADER_BYTES);
  bytes[bytes.length - 1] = bytes.length - size;
  return bytes;
}

export function decodeRecord(bytes: Uint8Array): RecordFrame {
  if (
    bytes.length < BLOCK_BYTES ||
    bytes.length > MAX_PADDED_BYTES ||
    bytes.length % BLOCK_BYTES !== 0
  ) {
    throw new Error("Invalid padded record size");
  }
  const kind = bytes[0]!;
  const flags = bytes[1]!;
  checkHeader(kind, flags);
  const pad = bytes[bytes.length - 1]!;
  const dataEnd = bytes.length - pad - 1;
  if (
    pad >= BLOCK_BYTES ||
    dataEnd < HEADER_BYTES ||
    dataEnd - HEADER_BYTES > MAX_RECORD_DATA_BYTES
  ) {
    throw new Error("Invalid record padding");
  }
  for (let i = dataEnd; i < bytes.length - 1; i++) {
    if (bytes[i] !== 0) throw new Error("Invalid record padding");
  }
  return {
    kind,
    flags,
    streamId: new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(2),
    data: copyBytes(bytes, HEADER_BYTES, dataEnd),
  };
}

function checkCiphertextSize(size: number): void {
  if (size < TAG_BYTES || size > MAX_RECORD_BYTES) throw new Error("Invalid encrypted record size");
}

// Structured SSHCode records are always padded; raw Noise payloads need not be.
export function checkPaddedCiphertext(bytes: Uint8Array): Uint8Array {
  if (
    bytes.length < MIN_RECORD_BYTES ||
    bytes.length > MAX_RECORD_BYTES ||
    (bytes.length - TAG_BYTES) % BLOCK_BYTES !== 0
  ) {
    throw new Error("Invalid padded ciphertext size");
  }
  return bytes;
}

/** Optional u16be stream framing (Noise §13). WebSocket messages do not use this prefix. */
export function prefixRecord(ciphertext: Uint8Array): Uint8Array {
  checkCiphertextSize(ciphertext.length);
  const bytes = new Uint8Array(2 + ciphertext.length);
  new DataView(bytes.buffer).setUint16(0, ciphertext.length);
  bytes.set(ciphertext, 2);
  return bytes;
}

/** Accepts exactly one complete length-prefixed ciphertext, without trailing bytes. */
export function unprefixRecord(bytes: Uint8Array): Uint8Array {
  checkCiphertextSize(bytes.length - 2);
  if (
    new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(0) !==
    bytes.length - 2
  ) {
    throw new Error("Invalid record length prefix");
  }
  return copyBytes(bytes, 2);
}
