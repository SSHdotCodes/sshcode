import * as Effect from "effect/Effect";

import { layer as dpopCryptoLayer, loadOrCreateDpopProofKeyPair, sha256Sync } from "./dpop";

const PROOF_CONTEXT = "sshcode-owner-phone-v1:";
const BLOCK = 64;

/** Code as typed: case, spaces, dashes and look-alike letters don't matter. */
export const normalizePairingCode = (code: string): string =>
  code.toUpperCase().replace(/[\s-]/gu, "").replace(/O/gu, "0").replace(/[IL]/gu, "1");

function hmacSha256(key: Uint8Array, message: Uint8Array): Uint8Array {
  const block = key.length > BLOCK ? sha256Sync(key) : key;
  const inner = new Uint8Array(BLOCK + message.length);
  const outer = new Uint8Array(BLOCK + 32);
  for (let index = 0; index < BLOCK; index++) {
    const byte = block[index] ?? 0;
    inner[index] = byte ^ 0x36;
    outer[index] = byte ^ 0x5c;
  }
  inner.set(message, BLOCK);
  outer.set(sha256Sync(inner), BLOCK);
  return sha256Sync(outer);
}

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/gu, "-")
    .replace(/\//gu, "_")
    .replace(/=+$/u, "");

/**
 * What the phone sends to add itself: HMAC-SHA256 keyed by the code from the Mac,
 * over this phone's own T3 Connect key. A relay that reads it can't reuse it for
 * another key, and never sees the code.
 */
export function ownerPhonePairingProof(code: string, thumbprint: string): string {
  const encoder = new TextEncoder();
  return base64url(
    hmacSha256(
      encoder.encode(normalizePairingCode(code)),
      encoder.encode(PROOF_CONTEXT + thumbprint.trim()),
    ),
  );
}

/** How the Mac lists this phone (Settings › Connections › Your phones). */
export function ownerPhoneLabel(thumbprint: string): string {
  const digest = sha256Sync(new TextEncoder().encode(thumbprint));
  const hex = Array.from(digest.slice(0, 8), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `Phone ${hex.toUpperCase().match(/.{4}/gu)!.join("-")}`;
}

const thisPhoneKey = () =>
  Effect.runPromise(
    loadOrCreateDpopProofKeyPair().pipe(
      Effect.map((pair) => pair.thumbprint),
      Effect.provide(dpopCryptoLayer),
    ),
  );

/** The proof for this phone's own key. */
export const thisPhonePairingProof = async (code: string) =>
  ownerPhonePairingProof(code, await thisPhoneKey());

/** This phone's label, as the Mac lists it. */
export const thisPhoneLabel = async () => ownerPhoneLabel(await thisPhoneKey());
