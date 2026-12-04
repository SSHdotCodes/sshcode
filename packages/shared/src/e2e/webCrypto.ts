import { nobleMlKem768 } from "./kem.ts";
import {
  checkedAeadKeyImporter,
  noblePrimitives,
  TAG_BYTES,
  type NoisePrimitives,
} from "./primitives.ts";

export class WebCryptoUnavailable extends Error {
  constructor() {
    super("WebCrypto SubtleCrypto is unavailable; a secure context is required");
  }
}

/** The default works in browser and Electron renderer secure contexts. */
export function webCryptoNoisePrimitives(crypto: Crypto = globalThis.crypto): NoisePrimitives {
  const subtle = crypto?.subtle;
  if (!subtle || typeof crypto.getRandomValues !== "function") throw new WebCryptoUnavailable();

  const randomBytes: NoisePrimitives["randomBytes"] = (size) =>
    crypto.getRandomValues(new Uint8Array(size));
  return {
    ...noblePrimitives,
    randomBytes,
    kem: nobleMlKem768(randomBytes),
    importAeadKey: checkedAeadKeyImporter(async (raw) => {
      const key = await subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
      function crypt(writing: boolean) {
        return async (nonce: Uint8Array, aad: Uint8Array, input: Uint8Array) => {
          const algorithm = {
            name: "AES-GCM",
            iv: Uint8Array.from(nonce),
            additionalData: Uint8Array.from(aad),
            tagLength: TAG_BYTES * 8,
          };
          const bytes = Uint8Array.from(input);
          try {
            const result = writing
              ? await subtle.encrypt(algorithm, key, bytes)
              : await subtle.decrypt(algorithm, key, bytes);
            return new Uint8Array(result);
          } finally {
            bytes.fill(0);
          }
        };
      }
      return { seal: crypt(true), open: crypt(false) };
    }),
  };
}
