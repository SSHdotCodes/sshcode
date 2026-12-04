/**
 * ML-KEM-768 (FIPS 203) for the hybrid handshake (`noise.ts`, `XXhfs`). The handshake mixes
 * its shared secret into the same key chain as X25519, so a session is safe while either holds.
 *
 * The initiator makes a key pair per handshake and sends the encapsulation key; the responder
 * encapsulates to it. This is the portable provider, pure JavaScript with no WebAssembly, for
 * browsers and Hermes; `node.ts` uses the runtime's own ML-KEM where it has one.
 */
import { ml_kem768 } from "@noble/post-quantum/ml-kem";

import type { NoisePrimitives } from "./primitives.ts";

export const KEM_PUBLIC_KEY_BYTES = 1184;
export const KEM_CIPHERTEXT_BYTES = 1088;
export const KEM_SECRET_BYTES = 32;

export interface KemKeyPair {
  /** The encapsulation key, as it goes on the wire. */
  readonly publicKey: Uint8Array;
  /** A ciphertext not made for this key yields an unrelated secret, never an error (FIPS 203). */
  readonly decapsulate: (ciphertext: Uint8Array) => Uint8Array;
  /** Clears the decapsulation key. */
  readonly dispose: () => void;
}

export interface NoiseKem {
  readonly generateKeyPair: () => KemKeyPair;
  /** Throws on a key of the wrong length or one that fails the FIPS 203 modulus check. */
  readonly encapsulate: (publicKey: Uint8Array) => {
    readonly ciphertext: Uint8Array;
    readonly sharedSecret: Uint8Array;
  };
}

const Q = 3329;
/** Three polynomials of 256 coefficients, 12 bits each; the last 32 bytes are a seed. */
const COEFFICIENT_BYTES = 1152;

/**
 * The FIPS 203 §7.2 input check for encapsulation: the right length, and every coefficient
 * below the modulus. The portable library leaves the second half to its caller.
 */
export function checkKemPublicKey(publicKey: Uint8Array): void {
  if (publicKey.length !== KEM_PUBLIC_KEY_BYTES) throw new Error("Invalid ML-KEM-768 public key");
  for (let at = 0; at < COEFFICIENT_BYTES; at += 3) {
    const middle = publicKey[at + 1]!;
    const first = publicKey[at]! | ((middle & 0x0f) << 8);
    const second = (middle >> 4) | (publicKey[at + 2]! << 4);
    if (first >= Q || second >= Q) throw new Error("Invalid ML-KEM-768 public key");
  }
}

export function checkKemCiphertext(ciphertext: Uint8Array): void {
  if (ciphertext.length !== KEM_CIPHERTEXT_BYTES) throw new Error("Invalid ML-KEM-768 ciphertext");
}

/**
 * Every random byte comes from `randomBytes`, the platform's own source: Hermes has no global
 * `crypto.getRandomValues` for the library to fall back on.
 */
export function nobleMlKem768(randomBytes: NoisePrimitives["randomBytes"]): NoiseKem {
  return {
    generateKeyPair() {
      const seed = randomBytes(64);
      let secretKey: Uint8Array;
      let publicKey: Uint8Array;
      try {
        ({ secretKey, publicKey } = ml_kem768.keygen(seed));
      } finally {
        seed.fill(0);
      }
      return {
        publicKey,
        decapsulate(ciphertext) {
          checkKemCiphertext(ciphertext);
          return ml_kem768.decapsulate(ciphertext, secretKey);
        },
        dispose: () => void secretKey.fill(0),
      };
    },
    encapsulate(publicKey) {
      checkKemPublicKey(publicKey);
      const message = randomBytes(32);
      try {
        const { cipherText, sharedSecret } = ml_kem768.encapsulate(publicKey, message);
        return { ciphertext: cipherText, sharedSecret };
      } finally {
        message.fill(0);
      }
    },
  };
}
