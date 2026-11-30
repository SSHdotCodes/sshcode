import { concatBytes, utf8ToBytes } from "@noble/hashes/utils";

import { EMPTY } from "./constants.ts";
import { KEY_BYTES, type NoisePrimitives } from "./primitives.ts";

/** Origins of the desktop app's pages (§12). */
export const E2E_DESKTOP_ORIGINS: ReadonlyArray<string> = ["t3code://app", "t3code-dev://app"];

/**
 * The `Origin` phones send on every E2E socket, main sessions and enrollment (A-E10a ruling 2).
 * React Native on Android adds `https://<host>` when the caller gives none, so phones always
 * supply this. No browser page can have it as its origin (not http, https, file or null).
 */
export const E2E_PHONE_ORIGIN = "t3code-phone://app";

const BASE64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CHECK = CROCKFORD + "*~$=U";
const TOKEN_BYTES = 16;
const CODE_BYTES = 10;

export type EnrollmentSecret =
  | { readonly kind: "token"; readonly bytes: Uint8Array }
  | { readonly kind: "code"; readonly bytes: Uint8Array };

function encodeBits(bytes: Uint8Array, alphabet: string, width: number): string {
  let bits = 0;
  let buffer = 0;
  let encoded = "";
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= width) {
      bits -= width;
      encoded += alphabet[(buffer >>> bits) & ((1 << width) - 1)];
    }
  }
  if (bits > 0) encoded += alphabet[(buffer << (width - bits)) & ((1 << width) - 1)];
  return encoded;
}

function decodeBits(text: string, alphabet: string, width: number, length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  let offset = 0;
  let buffer = 0;
  let bits = 0;
  try {
    for (const character of text) {
      const digit = alphabet.indexOf(character);
      if (digit < 0) throw new Error("Invalid enrollment character");
      buffer = (buffer << width) | digit;
      bits += width;
      if (bits >= 8) {
        bits -= 8;
        bytes[offset++] = buffer >>> bits;
      }
    }
    if (offset !== length || (buffer & ((1 << bits) - 1)) !== 0) {
      throw new Error("Noncanonical enrollment secret");
    }
    return bytes;
  } catch (error) {
    bytes.fill(0);
    throw error;
  }
}

function checkCharacter(digits: string): string {
  let residue = 0;
  for (const digit of digits) residue = (residue * 32 + CROCKFORD.indexOf(digit)) % 37;
  return CHECK[residue]!;
}

export function encodeEnrollmentToken(bytes: Uint8Array): string {
  if (bytes.length !== TOKEN_BYTES) throw new Error("Invalid enrollment token length");
  return encodeBits(bytes, BASE64URL, 6);
}

export function parseEnrollmentToken(text: string): EnrollmentSecret {
  if (text.length !== 22) throw new Error("Invalid enrollment token length");
  return { kind: "token", bytes: decodeBits(text, BASE64URL, 6, TOKEN_BYTES) };
}

export function encodeEnrollmentCode(bytes: Uint8Array): string {
  if (bytes.length !== CODE_BYTES) throw new Error("Invalid enrollment code length");
  const digits = encodeBits(bytes, CROCKFORD, 5);
  return `${digits.slice(0, 4)}-${digits.slice(4, 8)}-${digits.slice(8, 12)}-${digits.slice(12)}-${checkCharacter(digits)}`;
}

export function parseEnrollmentCode(text: string): EnrollmentSecret {
  if (!/^(?:(?:[a-z0-9]{4}-){4}|[a-z0-9]{16})[a-z0-9*~$=](?![\s\S])/i.test(text)) {
    throw new Error("Invalid enrollment code format");
  }
  const normalized = text.replaceAll("-", "").toUpperCase();
  const digits = normalized.slice(0, 16);
  const bytes = decodeBits(digits, CROCKFORD, 5, CODE_BYTES);
  // This compares a public typo checksum, not a credential.
  if (checkCharacter(digits) !== normalized[16]) {
    bytes.fill(0);
    throw new Error("Invalid enrollment code checksum");
  }
  return { kind: "code", bytes };
}

export function generateEnrollmentToken(primitives: NoisePrimitives): string {
  const bytes = primitives.randomBytes(TOKEN_BYTES);
  try {
    return encodeEnrollmentToken(bytes);
  } finally {
    bytes.fill(0);
  }
}

export function generateEnrollmentCode(primitives: NoisePrimitives): string {
  const bytes = primitives.randomBytes(CODE_BYTES);
  try {
    return encodeEnrollmentCode(bytes);
  } finally {
    bytes.fill(0);
  }
}

export function deriveEnrollmentPsk(
  primitives: NoisePrimitives,
  secret: EnrollmentSecret,
  environmentId: string,
): Uint8Array {
  if (
    (secret.kind !== "token" && secret.kind !== "code") ||
    secret.bytes.length !== (secret.kind === "token" ? TOKEN_BYTES : CODE_BYTES) ||
    environmentId.length === 0
  ) {
    throw new Error("Invalid enrollment secret length");
  }
  return primitives.hkdf(
    secret.bytes,
    EMPTY,
    concatBytes(utf8ToBytes("t3-e2e/1 enroll psk"), utf8ToBytes(environmentId)),
    KEY_BYTES,
  );
}

export interface EnrollmentQr {
  readonly environmentId: string;
  readonly expectedRemoteStaticKey: Uint8Array;
  readonly secret: Extract<EnrollmentSecret, { kind: "token" }>;
  readonly hints: ReadonlyArray<{
    readonly kind: "tunnel" | "tailscale" | "lan";
    readonly host: string;
  }>;
}

/** Decode the scanner payload. Route hints remain untrusted and are never used as credentials. */
export function parseEnrollmentQr(text: string): EnrollmentQr {
  let bytes: Uint8Array | undefined;
  try {
    const prefix = "T3E2E1:";
    const maxBytes = 2 + 255 + KEY_BYTES + TOKEN_BYTES + 1 + 3 * (2 + 255);
    if (!text.startsWith(prefix) || text.length > prefix.length + Math.ceil((maxBytes * 8) / 5)) {
      throw new Error("Invalid QR encoding");
    }
    const encoded = text.slice(prefix.length);
    const length = Math.floor((encoded.length * 5) / 8);
    if (encoded.length !== Math.ceil((length * 8) / 5)) throw new Error("Invalid QR length");
    bytes = decodeBits(encoded, CROCKFORD, 5, length);
    let cursor = 0;
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const qr = bytes;
    function take(size: number) {
      if (size === 0 || cursor + size > qr.length) throw new Error("Invalid QR field");
      const start = cursor;
      cursor += size;
      return qr.subarray(start, cursor);
    }
    function byte() {
      return take(1)[0]!;
    }
    function string() {
      return decoder.decode(take(byte()));
    }
    if (byte() !== 1) throw new Error("Invalid QR version");
    const environmentId = string();
    const expectedRemoteStaticKey = take(KEY_BYTES);
    if (expectedRemoteStaticKey.every((part) => part === 0)) throw new Error("Invalid QR key");
    const secret = take(TOKEN_BYTES);
    const count = byte();
    if (count > 3) throw new Error("Invalid QR route count");
    const hints: Array<EnrollmentQr["hints"][number]> = [];
    for (let i = 0; i < count; i++) {
      const type = byte();
      const kind =
        type === 1 ? "tunnel" : type === 2 ? "tailscale" : type === 3 ? "lan" : undefined;
      const host = string();
      if (!kind || !/^[a-zA-Z0-9.:[\]-]{1,255}$/.test(host)) throw new Error("Invalid QR route");
      hints.push({ kind, host });
    }
    if (cursor !== qr.length) throw new Error("Invalid QR trailing data");
    return {
      environmentId,
      expectedRemoteStaticKey: Uint8Array.from(expectedRemoteStaticKey),
      secret: { kind: "token", bytes: Uint8Array.from(secret) },
      hints,
    };
  } catch {
    throw new Error("Invalid E2E enrollment QR");
  } finally {
    bytes?.fill(0);
  }
}
