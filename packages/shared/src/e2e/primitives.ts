import { x25519 } from "@noble/curves/ed25519";
import { hkdf } from "@noble/hashes/hkdf";
import { sha256 } from "@noble/hashes/sha2";

import type { NoiseKem } from "./kem.ts";

export const KEY_BYTES = 32;
export const TAG_BYTES = 16;
const ZERO_KEY = new Uint8Array(KEY_BYTES);

export function checkX25519Secret(equal: NoisePrimitives["equal"], key: Uint8Array): void {
  if (key.length !== KEY_BYTES || equal(key, ZERO_KEY)) throw new Error("Invalid X25519 secret");
}

export interface X25519KeyPair {
  readonly privateKey: Uint8Array;
  readonly publicKey: Uint8Array;
}

type Aead = (
  nonce: Uint8Array,
  aad: Uint8Array,
  input: Uint8Array,
) => Uint8Array | Promise<Uint8Array>;

export interface AeadKey {
  readonly seal: Aead;
  readonly open: Aead;
  /** Must not throw. The core calls this only after operations on the handle have settled. */
  readonly dispose?: () => void;
}

type ImportAeadKey = (key: Uint8Array) => AeadKey | Promise<AeadKey>;

/**
 * Outputs are fresh buffers; providers must not modify inputs. Use a CSPRNG in production.
 * Every import returns a fresh, unshared handle with its own key material, without retaining the input.
 */
export interface NoisePrimitives {
  readonly randomBytes: (length: number) => Uint8Array;
  readonly publicKey: (privateKey: Uint8Array) => Uint8Array;
  readonly dh: (privateKey: Uint8Array, publicKey: Uint8Array) => Uint8Array;
  readonly hash: (input: Uint8Array) => Uint8Array;
  readonly hkdf: (
    ikm: Uint8Array,
    salt: Uint8Array,
    info: Uint8Array,
    length: number,
  ) => Uint8Array;
  readonly equal: (left: Uint8Array, right: Uint8Array) => boolean;
  readonly importAeadKey: ImportAeadKey;
  /** ML-KEM-768 for the hybrid handshake. Absent: only the X25519 handshake can run. */
  readonly kem?: NoiseKem;
}

export function checkAeadKeyLength(key: Uint8Array): void {
  if (key.length !== KEY_BYTES) throw new Error("AES-256-GCM requires a 32-byte key");
}

/** Takes ownership of a raw key and clears it as soon as import settles. */
export async function importOwnedAeadKey(
  primitives: NoisePrimitives,
  raw: Uint8Array,
): Promise<AeadKey> {
  try {
    checkAeadKeyLength(raw);
    return await primitives.importAeadKey(raw);
  } finally {
    raw.fill(0);
  }
}

/** Drop a terminal handle even if a provider violates the non-throwing disposal contract. */
export function disposeAeadKey(key: AeadKey | undefined): void {
  try {
    key?.dispose?.();
  } catch {
    // Cleanup must not prevent the other handles from being released.
  }
}

/**
 * Copies bytes into a fresh `Uint8Array<ArrayBuffer>` via `TypedArray.set` (native memcpy).
 * Avoids both `Uint8Array.from` (slow per-byte JS iterator on Hermes) and `.slice()`
 * (which returns a shared memory view on Node `Buffer` subclasses instead of copying).
 */
export function copyBytes(
  bytes: Uint8Array,
  start = 0,
  end = bytes.length,
): Uint8Array<ArrayBuffer> {
  const view = start === 0 && end === bytes.length ? bytes : bytes.subarray(start, end);
  const out = new Uint8Array(view.length);
  out.set(view);
  return out;
}

/** Share the AES-256-GCM parameter contract across runtime providers. */
export function checkedAeadKeyImporter(
  importKey: (key: Uint8Array<ArrayBuffer>) => AeadKey | Promise<AeadKey>,
): ImportAeadKey {
  return async (raw) => {
    checkAeadKeyLength(raw);
    const key = copyBytes(raw);
    try {
      let active: AeadKey | undefined = await importKey(key);
      function checked(decrypt: boolean): Aead {
        return (nonce, aad, input) => {
          if (!active) throw new Error("AEAD key disposed");
          if (nonce.length !== 12) throw new Error("AES-GCM requires a 12-byte nonce");
          if (decrypt && input.length < TAG_BYTES) throw new Error("Truncated AES-GCM ciphertext");
          return decrypt ? active.open(nonce, aad, input) : active.seal(nonce, aad, input);
        };
      }
      return {
        seal: checked(false),
        open: checked(true),
        dispose() {
          const handle = active;
          active = undefined;
          handle?.dispose?.();
        },
      };
    } finally {
      key.fill(0);
    }
  };
}

// No data-dependent exit for equal-length inputs. JS runtimes do not guarantee constant timing.
export function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) diff |= left[i]! ^ right[i]!;
  return diff === 0;
}

export const noblePrimitives = {
  publicKey: (privateKey) => {
    checkX25519Secret(equalBytes, privateKey);
    return x25519.getPublicKey(privateKey);
  },
  dh: (privateKey, publicKey) => {
    if (publicKey.length !== KEY_BYTES) throw new Error("Invalid X25519 public key");
    checkX25519Secret(equalBytes, privateKey);
    return x25519.getSharedSecret(privateKey, publicKey);
  },
  hash: sha256,
  hkdf: (ikm, salt, info, length) => hkdf(sha256, ikm, salt, info, length),
  equal: equalBytes,
} satisfies Omit<NoisePrimitives, "randomBytes" | "importAeadKey">;

export function generateKeyPair(primitives: NoisePrimitives): X25519KeyPair {
  const privateKey = primitives.randomBytes(KEY_BYTES);
  return { privateKey, publicKey: primitives.publicKey(privateKey) };
}
