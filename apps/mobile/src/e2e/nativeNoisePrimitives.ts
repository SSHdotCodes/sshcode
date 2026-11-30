import { requireNativeModule } from "expo";

import { expoNoisePrimitives, type ExpoNoiseAes } from "./noisePrimitives.ts";

/** Load the native modules directly to avoid Expo's remote-debugger random fallback. */
export function phoneNoisePrimitives() {
  const aes = requireNativeModule<ExpoNoiseAes>("ExpoCryptoAES");
  const crypto = requireNativeModule<{ getRandomValues(bytes: Uint8Array): void }>("ExpoCrypto");
  return expoNoisePrimitives(aes, (length) => {
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    return bytes;
  });
}
