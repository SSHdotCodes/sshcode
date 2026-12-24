/**
 * The phone's side of end-to-end encryption: where its keys live, its crypto and its socket.
 * The native parts are passed in, so this file loads no native module itself.
 */
import type { E2ePlatform } from "@t3tools/client-runtime/e2e/client";
import {
  phoneWireSocket,
  type ReactNativeWebSocketConstructor,
} from "@t3tools/shared/e2e/client/rpcSocket";
import type { E2eWireSocket } from "@t3tools/shared/e2e/client/socket";
import type { NoisePrimitives } from "@t3tools/shared/e2e/primitives";

export interface PhoneE2eNatives {
  /** The Keychain or Keystore store. Throws where SecureStore is missing from the build. */
  readonly trust: () => E2ePlatform["trust"];
  /** Native AES-GCM and randomness. Throws where the crypto module is missing from the build. */
  readonly primitives: () => NoisePrimitives;
  /** Optional native binary WebSocket opener (iOS URLSessionWebSocketTask); skips RN base64. */
  readonly openNativeSocket?: ((url: string) => E2eWireSocket) | undefined;
  readonly WebSocket: ReactNativeWebSocketConstructor;
  readonly appVersion: string | undefined;
  readonly os: "ios" | "android" | string;
}

/**
 * Undefined where this build cannot keep keys: every connection is then made as before. With
 * keys but no native crypto the client is present and no route is encrypted, which is also
 * "as before" for a phone that has enrolled nothing.
 */
export function phoneE2ePlatform(natives: PhoneE2eNatives): E2ePlatform | undefined {
  let trust: E2ePlatform["trust"];
  try {
    trust = natives.trust();
  } catch {
    return undefined;
  }
  let primitives: NoisePrimitives | undefined;
  try {
    primitives = natives.primitives();
  } catch {
    primitives = undefined;
  }
  const os = natives.os === "ios" ? "iOS" : natives.os === "android" ? "Android" : undefined;
  return {
    trust,
    primitives,
    enrolledAt: () => new Date().toISOString(),
    openSocket: (url) => natives.openNativeSocket?.(url) ?? phoneWireSocket(natives.WebSocket, url),
    client: {
      surface: "mobile",
      appVersion: natives.appVersion ?? "unknown",
      ...(os === undefined ? {} : { os }),
    },
  };
}
