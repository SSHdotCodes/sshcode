/**
 * This client's side of end-to-end encryption: where its keys live, its crypto and its socket.
 * Provided once in the app runtime, so the connection layer and `environmentFetch` share one
 * set of sessions. The desktop renderer is this same code.
 */
import {
  createBrowserTrustStore,
  createUnavailableTrustStore,
} from "@t3tools/client-runtime/e2e/browserStore";
import { E2eClient, layer as layerE2eClient } from "@t3tools/client-runtime/e2e/client";
import type { E2ePlatform } from "@t3tools/client-runtime/e2e/client";
import { wireFromWebSocket } from "@t3tools/shared/e2e/client/rpcSocket";
import type { NoisePrimitives } from "@t3tools/shared/e2e/primitives";
import { webCryptoNoisePrimitives } from "@t3tools/shared/e2e/webCrypto";
import * as Layer from "effect/Layer";

function primitives(): NoisePrimitives | undefined {
  try {
    return webCryptoNoisePrimitives();
  } catch {
    // Not a secure context (plain http on a LAN address): no encrypted connections here.
    return undefined;
  }
}

function currentCodeOrigin(
  location: Pick<Location, "origin" | "protocol" | "host"> | undefined,
): string | undefined {
  if (!location) return undefined;
  if (location.protocol === "t3code:" || location.protocol === "t3code-dev:") {
    return location.host ? `${location.protocol}//${location.host}` : undefined;
  }
  const origin = location.origin;
  return typeof origin === "string" &&
    origin.length > 0 &&
    origin !== "null" &&
    origin.length <= 255
    ? origin
    : undefined;
}

/**
 * The browser's platform. Where it cannot keep keys (no IndexedDB, Web Locks or
 * BroadcastChannel) its store holds nothing and it has no primitives: direct routes connect as
 * before, and T3 Connect, which this browser cannot encrypt, is refused with that reason.
 */
export function browserE2ePlatform(input: {
  readonly desktop: boolean;
  readonly appVersion: string;
  readonly codeOrigin?: string;
}): E2ePlatform {
  let trust: E2ePlatform["trust"] | undefined;
  try {
    trust = createBrowserTrustStore();
  } catch {
    trust = undefined;
  }
  const codeOrigin =
    input.codeOrigin ??
    currentCodeOrigin(typeof window === "undefined" ? undefined : window.location);
  return {
    trust: trust ?? createUnavailableTrustStore(),
    primitives: trust === undefined ? undefined : primitives(),
    enrolledAt: () => new Date().toISOString(),
    // oxlint-disable-next-line t3code/no-plaintext-environment-io -- This is the encrypted socket itself.
    openSocket: (url) => wireFromWebSocket(new WebSocket(url)),
    client: {
      surface: input.desktop ? "desktop" : "web",
      appVersion: input.appVersion,
      ...(codeOrigin === undefined ? {} : { codeOrigin }),
    },
  };
}

/** `fallbackFetch` serves every URL that is not an encrypted environment's. */
export function layer(
  platform: E2ePlatform | undefined,
  fallbackFetch: typeof globalThis.fetch,
): Layer.Layer<E2eClient> | Layer.Layer<never> {
  return platform === undefined ? Layer.empty : layerE2eClient(platform, fallbackFetch);
}
