import {
  WS_MESSAGE_MAX_COMPRESSED_BYTES,
  WS_MESSAGE_MAX_DECOMPRESSED_BYTES,
} from "@t3tools/contracts";
import { MAX_RECORD_DATA_BYTES, type RecordFrame } from "./records.ts";

export const Kind = {
  RPC: 1,
  CONTROL: 2,
  REQ_HEAD: 3,
  RES_HEAD: 4,
  BODY: 5,
  RESET: 6,
  CREDIT: 7,
  WS_CLOSE: 8,
} as const;

export const FIN = 1;
export const TEXT = 2;
export const DEFLATE = 4;
export const EOM = 8;
export const STREAM_LIMIT = 16;
export const LAST_STREAM_ID = 0x7fff_ffff;
export const STREAM_INITIAL_CREDIT = 256 * 1024;
export const STREAM_MAX_CREDIT = 1024 * 1024;
export const RPC_QUEUE_LIMIT = 4 * 1024 * 1024;
export const SOCKET_MESSAGE_LIMIT = 16 * 1024 * 1024;
export const MIN_COMPRESS_BYTES = 1024;

export type ResetReason = 1 | 2 | 3 | 4 | 5 | 6;
export type ControlMessage = { readonly t: string; readonly [key: string]: unknown };
export type HeadersOnWire = ReadonlyArray<readonly [string, string]>;

export interface RequestHead {
  readonly m: string;
  readonly p: string;
  readonly h: HeadersOnWire;
  readonly ws: boolean;
}

export interface ResponseHead {
  readonly s: number;
  readonly h?: HeadersOnWire;
  readonly z?: boolean;
  readonly ul?: number;
}

export interface StreamTextCodec {
  readonly encode: (text: string) => Uint8Array;
  /** Must reject invalid UTF-8, including an incomplete final code point. */
  readonly decode: (bytes: Uint8Array) => string;
}

export function defaultTextCodec(): StreamTextCodec {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  return { encode: (text) => encoder.encode(text), decode: (bytes) => decoder.decode(bytes) };
}

export function isP0(kind: number): boolean {
  return (
    kind === Kind.CONTROL || kind === Kind.CREDIT || kind === Kind.RESET || kind === Kind.WS_CLOSE
  );
}

export function checkRecordFlags(frame: RecordFrame, sender: "client" | "server"): void {
  const { kind, flags, streamId } = frame;
  switch (kind) {
    case Kind.RPC:
      if (
        streamId === 0 &&
        (flags & ~(FIN | TEXT | DEFLATE)) === 0 &&
        (sender === "server" || (flags & DEFLATE) === 0)
      )
        return;
      break;
    case Kind.CONTROL:
      if (streamId === 0 && flags === FIN) return;
      break;
    case Kind.REQ_HEAD:
    case Kind.RES_HEAD:
      if ((flags & ~FIN) === 0) return;
      break;
    case Kind.BODY:
      if ((flags & ~(FIN | TEXT | EOM)) === 0) return;
      break;
    case Kind.RESET:
    case Kind.CREDIT:
    case Kind.WS_CLOSE:
      if (flags === 0) return;
      break;
  }
  throw new Error("Invalid stream record flags or kind");
}

export function rpcByteLimit(sender: "client" | "server", deflate: boolean): number {
  if (sender === "client") return 16 * 1024 * 1024;
  return deflate ? WS_MESSAGE_MAX_COMPRESSED_BYTES : WS_MESSAGE_MAX_DECOMPRESSED_BYTES;
}

export function encodeJson(codec: StreamTextCodec, payload: object): Uint8Array {
  const data = codec.encode(JSON.stringify(payload));
  if (data.length > MAX_RECORD_DATA_BYTES) throw new Error("Stream JSON exceeds record limit");
  return data;
}

export function decodeJson(codec: StreamTextCodec, data: Uint8Array): unknown {
  return JSON.parse(codec.decode(data));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHeaders(value: unknown): value is HeadersOnWire {
  return (
    Array.isArray(value) &&
    value.every(
      (pair: unknown) =>
        Array.isArray(pair) &&
        pair.length === 2 &&
        typeof pair[0] === "string" &&
        typeof pair[1] === "string",
    )
  );
}

export function isRequestHead(value: unknown): value is RequestHead {
  return (
    isObject(value) &&
    typeof value.m === "string" &&
    typeof value.p === "string" &&
    isHeaders(value.h) &&
    typeof value.ws === "boolean"
  );
}

export function isResponseHead(value: unknown): value is ResponseHead {
  return (
    isObject(value) &&
    typeof value.s === "number" &&
    Number.isInteger(value.s) &&
    value.s >= 100 &&
    value.s <= 599 &&
    (value.h === undefined || isHeaders(value.h)) &&
    (value.z === undefined || typeof value.z === "boolean") &&
    (value.ul === undefined || typeof value.ul === "number")
  );
}

export function isControl(
  value: unknown,
  channel: boolean,
  sender: "client" | "server",
): value is ControlMessage {
  if (!isObject(value) || typeof value.t !== "string" || value.t.length === 0) return false;
  if (value.t === "ping" || value.t === "pong") {
    return (
      channel &&
      typeof value.n === "number" &&
      Number.isInteger(value.n) &&
      value.n >= 0 &&
      value.n <= 0xffff_ffff
    );
  }
  return !channel || (sender === "server" && (value.t === "ready" || value.t === "close"));
}

export function validResetReason(value: number): value is ResetReason {
  return Number.isInteger(value) && value >= 1 && value <= 6;
}

export function creditData(increment: number): Uint8Array {
  const data = new Uint8Array(4);
  new DataView(data.buffer).setUint32(0, increment);
  return data;
}

export function readCredit(data: Uint8Array): number {
  return data.length === 4 ? new DataView(data.buffer, data.byteOffset, 4).getUint32(0) : 0;
}

export function closeData(codec: StreamTextCodec, code: number, reason: string): Uint8Array {
  const text = codec.encode(reason);
  if (!Number.isInteger(code) || code < 0 || code > 0xffff || text.length > 123) {
    throw new Error("Invalid socket close code or reason");
  }
  const data = new Uint8Array(2 + text.length);
  new DataView(data.buffer).setUint16(0, code);
  data.set(text, 2);
  return data;
}

export function readClose(codec: StreamTextCodec, data: Uint8Array) {
  if (data.length < 2 || data.length > 125) throw new Error("Invalid socket close length");
  return {
    code: new DataView(data.buffer, data.byteOffset, data.length).getUint16(0),
    reason: codec.decode(data.subarray(2)),
  };
}

/** Pack small fragments into slabs, so a byte cap also bounds fragment bookkeeping. */
export class MessageParts {
  readonly flags: number;
  readonly #slabs: Uint8Array[] = [];
  #size = 0;

  constructor(flags: number) {
    this.flags = flags;
  }

  get size() {
    return this.#size;
  }

  append(part: Uint8Array, limit: number): boolean {
    if (this.#size + part.length > limit) return false;
    let offset = 0;
    while (offset < part.length) {
      const skip = this.#size % MAX_RECORD_DATA_BYTES;
      if (skip === 0) {
        this.#slabs.push(new Uint8Array(Math.min(MAX_RECORD_DATA_BYTES, limit - this.#size)));
      }
      const slab = this.#slabs[this.#slabs.length - 1]!;
      const length = Math.min(slab.length - skip, part.length - offset);
      slab.set(part.subarray(offset, offset + length), skip);
      this.#size += length;
      offset += length;
    }
    return true;
  }

  take(): Uint8Array {
    const output = new Uint8Array(this.#size);
    let offset = 0;
    for (const slab of this.#slabs) {
      const used = Math.min(slab.length, output.length - offset);
      output.set(slab.subarray(0, used), offset);
      offset += used;
    }
    this.#slabs.length = 0;
    return output;
  }
}
