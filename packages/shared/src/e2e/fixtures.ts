import { hmac } from "@noble/hashes/hmac";
import { sha256 } from "@noble/hashes/sha2";
import { concatBytes } from "@noble/hashes/utils";

import type { NoiseHandshake } from "./noise.ts";
import {
  checkedAeadKeyImporter,
  noblePrimitives,
  TAG_BYTES,
  type NoisePrimitives,
} from "./primitives.ts";

export async function readyHandshake(handshake: NoiseHandshake) {
  const completion = await handshake.finish();
  if (completion.state !== "ready") throw new Error("Expected ready Noise handshake");
  return completion.result;
}

export async function sealWithRawKey(
  provider: NoisePrimitives,
  raw: Uint8Array,
  nonce: Uint8Array,
  aad: Uint8Array,
  bytes: Uint8Array,
) {
  const key = await provider.importAeadKey(raw);
  try {
    return await key.seal(nonce, aad, bytes);
  } finally {
    key.dispose?.();
  }
}

/** Deterministic, synchronous and deliberately not AES-GCM. Tests only. */
export function fakeNoisePrimitives(seed: number): NoisePrimitives {
  let state = seed;
  const tag = (key: Uint8Array, nonce: Uint8Array, aad: Uint8Array, data: Uint8Array) =>
    hmac(sha256, key, concatBytes(Uint8Array.of(1), nonce, sha256(aad), data)).subarray(
      0,
      TAG_BYTES,
    );
  const xor = (key: Uint8Array, nonce: Uint8Array, bytes: Uint8Array) => {
    const mask = hmac(sha256, key, concatBytes(Uint8Array.of(0), nonce));
    return bytes.map((byte, i) => byte ^ mask[i % mask.length]!);
  };
  return {
    ...noblePrimitives,
    randomBytes: (length) =>
      Uint8Array.from({ length }, () => {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return state & 0xff;
      }),
    importAeadKey: checkedAeadKeyImporter((raw) => {
      const key = Uint8Array.from(raw);
      return {
        seal: (nonce, aad, plain) => {
          const data = xor(key, nonce, plain);
          return concatBytes(data, tag(key, nonce, aad, data));
        },
        open: (nonce, aad, sealed) => {
          const data = sealed.subarray(0, -TAG_BYTES);
          if (!noblePrimitives.equal(sealed.subarray(-TAG_BYTES), tag(key, nonce, aad, data))) {
            throw new Error("Fake AEAD tag mismatch");
          }
          return xor(key, nonce, data);
        },
        dispose: () => {
          key.fill(0);
        },
      };
    }),
  };
}
