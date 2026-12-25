import { nodeNoisePrimitives as node } from "@t3tools/shared/e2e/node";
import { generateKeyPair } from "@t3tools/shared/e2e/primitives";
import { describe, expect, it } from "vite-plus/test";

import { expoNoisePrimitives, type ExpoNoiseAes } from "./noisePrimitives.ts";
import { createPhoneTrustStore } from "./secureStore.ts";

describe("review 1 reproductions: mobile ExpoCryptoAES and SecureStore contracts", () => {
  it("Android ExpoCryptoAES Record options (nonce, additionalData) require base64 strings, not Uint8Array", async () => {
    // Models expo-modules-core 58.0.11 Android RecordTypeConverter (CppType.READABLE_MAP ->
    // jsi::dynamicFromValue -> Dynamic -> ByteArrayTypeConverter `value as ByteArray` throws).
    // That is why expo-crypto/build/aes/index.js:45,52,64 encodes options.nonce and
    // options.additionalData as base64 strings while keeping top-level binary args as Uint8Array.
    const keys = new Map<object, Awaited<ReturnType<typeof node.importAeadKey>>>();
    const sealed = new Map<object, { nonce: Uint8Array; bytes: Uint8Array }>();

    function decodeAndroidRecordBinary(field: string, value: unknown): Uint8Array {
      if (typeof value !== "string") {
        throw new TypeError(
          `FieldCastException: Android ReadableMap cannot pass Uint8Array for Record field '${field}'`,
        );
      }
      return Uint8Array.from(Buffer.from(value, "base64"));
    }

    const androidAes: ExpoNoiseAes = {
      EncryptionKey: {
        async import(raw) {
          const handle = await node.importAeadKey(raw);
          const token = { release: () => handle.dispose?.() };
          keys.set(token, handle);
          return token;
        },
      },
      SealedData: {
        fromParts(nonce, ciphertextWithTag) {
          const box = {
            async ciphertext() {
              return Uint8Array.from(ciphertextWithTag);
            },
            release() {
              sealed.delete(box);
            },
          };
          sealed.set(box, {
            nonce: Uint8Array.from(nonce),
            bytes: Uint8Array.from(ciphertextWithTag),
          });
          return box;
        },
      },
      async encryptAsync(plaintext, key, options) {
        const nonce = decodeAndroidRecordBinary("nonce", options.nonce);
        const aad =
          options.additionalData !== undefined
            ? decodeAndroidRecordBinary("additionalData", options.additionalData)
            : new Uint8Array();
        const bytes = await keys.get(key)!.seal(nonce, aad, plaintext);
        const box = {
          async ciphertext() {
            return Uint8Array.from(bytes);
          },
          release() {
            sealed.delete(box);
          },
        };
        sealed.set(box, { nonce, bytes });
        return box;
      },
      async decryptAsync(box, key, options) {
        const entry = sealed.get(box)!;
        const aad =
          options?.additionalData !== undefined
            ? decodeAndroidRecordBinary("additionalData", options.additionalData)
            : new Uint8Array();
        return keys.get(key)!.open(entry.nonce, aad, entry.bytes);
      },
    };

    const provider = expoNoisePrimitives(androidAes, node.randomBytes);
    const rawKey = new Uint8Array(32).fill(7);
    const handle = await provider.importAeadKey(rawKey);
    try {
      const nonce = new Uint8Array(12);
      const aad = new Uint8Array([1, 2, 3]);
      const plaintext = new Uint8Array([4, 5, 6]);
      const ct = await handle.seal(nonce, aad, plaintext);
      const pt = await handle.open(nonce, aad, ct);
      expect(pt).toEqual(plaintext);
    } finally {
      handle.dispose?.();
    }
  });

  it("handles UTF-8 environment IDs (accepted by parseEnrollmentQr) under expo-secure-store key rules", async () => {
    const items = new Map<string, string>();
    // Exact validator from apps/mobile/node_modules/expo-secure-store/build/SecureStore.js:152.
    function ensureValidKey(key: string) {
      if (typeof key !== "string" || !/^[\w.-]+$/.test(key)) {
        throw new Error(
          'Invalid key provided to SecureStore. Keys must not be empty and contain only alphanumeric characters, ".", "-", and "_".',
        );
      }
    }
    const store = createPhoneTrustStore({
      AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 4,
      async getItemAsync(key) {
        ensureValidKey(key);
        return items.get(key) ?? null;
      },
      async setItemAsync(key, value) {
        ensureValidKey(key);
        items.set(key, value);
      },
      async deleteItemAsync(key) {
        ensureValidKey(key);
        items.delete(key);
      },
    });

    // enrollment.test.ts:126 specifically exercises "mac-α" as a valid QR environment ID.
    const staged = await store.prepareEnrollment("mac-α", () => generateKeyPair(node));
    staged.key.privateKey.fill(0);
    expect(staged.key.publicKey).toHaveLength(32);
  });
});
