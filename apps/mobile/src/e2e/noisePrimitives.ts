import {
  checkedAeadKeyImporter,
  noblePrimitives,
  TAG_BYTES,
  type NoisePrimitives,
} from "@t3tools/shared/e2e/primitives";
import { nobleMlKem768 } from "@t3tools/shared/e2e/kem";
import * as Base64 from "effect/encoding/Base64";

interface NativeAesKey {
  release(): void;
}

interface NativeSealedData {
  ciphertext(options: { includeTag: true }): Promise<Uint8Array>;
  release(): void;
}

/** ExpoCryptoAES accepts binary arguments and base64 strings inside option records. */
export interface ExpoNoiseAes {
  readonly EncryptionKey: { import(bytes: Uint8Array): Promise<NativeAesKey> };
  readonly SealedData: {
    fromParts(
      nonce: Uint8Array,
      ciphertextWithTag: Uint8Array,
      tagLength: number,
    ): NativeSealedData;
  };
  encryptAsync(
    plaintext: Uint8Array,
    key: NativeAesKey,
    options: { nonce: string; additionalData?: string },
  ): Promise<NativeSealedData>;
  decryptAsync(
    sealed: NativeSealedData,
    key: NativeAesKey,
    options: { additionalData: string | undefined },
  ): Promise<Uint8Array>;
}

export function expoNoisePrimitives(
  aes: ExpoNoiseAes,
  randomBytes: NoisePrimitives["randomBytes"],
): NoisePrimitives {
  return {
    ...noblePrimitives,
    randomBytes,
    kem: nobleMlKem768(randomBytes),
    importAeadKey: checkedAeadKeyImporter(async (raw) => {
      const key = await aes.EncryptionKey.import(raw);
      return {
        async seal(nonce, aad, plaintext) {
          // Match Expo's JS wrapper. Android marshals nested options through ReadableMap.
          const iv = Base64.encode(nonce);
          const sealed = await aes.encryptAsync(plaintext, key, {
            nonce: iv,
            ...(aad.length === 0 ? {} : { additionalData: Base64.encode(aad) }),
          });
          try {
            return await sealed.ciphertext({ includeTag: true });
          } finally {
            sealed.release();
          }
        },
        async open(nonce, aad, ciphertext) {
          const sealed = aes.SealedData.fromParts(nonce, ciphertext, TAG_BYTES);
          try {
            return await aes.decryptAsync(sealed, key, {
              additionalData: aad.length === 0 ? undefined : Base64.encode(aad),
            });
          } finally {
            sealed.release();
          }
        },
        dispose() {
          try {
            key.release();
          } catch {
            // The handle is already detached from the Noise state.
          }
        },
      };
    }),
  };
}
