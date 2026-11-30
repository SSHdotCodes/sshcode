import { describe, expect, it } from "vite-plus/test";

import { E2E_DESKTOP_ORIGINS, E2E_PHONE_ORIGIN } from "../enrollment.ts";
import {
  phoneWireSocket,
  type ReactNativeWebSocketConstructor,
  type StandardWebSocket,
} from "./rpcSocket.ts";

/**
 * React Native 0.88's two native socket paths, as their sources build the upgrade request's
 * headers: Android (`WebSocketModule.kt` connect) adds `origin: https://<host>[:port]` unless a
 * caller header named origin (any case) is present; iOS (`RCTWebSocketModule.mm` connect) sets
 * only the caller's headers. Whether SocketRocket adds its own on iOS is checked on a real
 * socket with the phone benchmark piece (B1).
 */
function reactNativeSocket(os: "ios" | "android") {
  const sent: Array<{ readonly url: string; readonly headers: Record<string, string> }> = [];
  class FakeWebSocket implements StandardWebSocket {
    binaryType = "blob";
    constructor(
      url: string,
      _protocols?: undefined,
      options?: { readonly headers?: Readonly<Record<string, string>> },
    ) {
      const headers: Record<string, string> = { ...options?.headers };
      if (os === "android" && !Object.keys(headers).some((k) => k.toLowerCase() === "origin")) {
        const parsed = new URL(url);
        headers.origin = `https://${parsed.host}`;
      }
      sent.push({ url, headers });
    }
    addEventListener() {}
    removeEventListener() {}
    send() {}
    close() {}
  }
  return { WebSocket: FakeWebSocket, sent };
}

describe("phone E2E socket Origin (A-E10a ruling 2)", () => {
  it("the constant is a scheme no browser page can have as its origin", () => {
    const scheme = new URL(E2E_PHONE_ORIGIN).protocol;
    expect(["http:", "https:", "file:", "null:", "blob:", "data:"]).not.toContain(scheme);
    expect(E2E_PHONE_ORIGIN).not.toBe("null");
    expect(E2E_DESKTOP_ORIGINS).not.toContain(E2E_PHONE_ORIGIN);
  });

  it.each(["ios", "android"] as const)(
    "%s: every E2E socket sends exactly the phone Origin",
    (os) => {
      // Bug covered: Android's default `https://<host>` Origin, which the server refuses for phones.
      const native = reactNativeSocket(os);
      const wire = phoneWireSocket(
        native.WebSocket as unknown as ReactNativeWebSocketConstructor,
        "wss://studio.example.test/api/e2e/ws",
      );
      expect(native.sent).toEqual([
        {
          url: "wss://studio.example.test/api/e2e/ws",
          headers: { origin: E2E_PHONE_ORIGIN },
        },
      ]);
      wire.close();
    },
  );

  it("android without the phone options would send a web Origin (why phones always supply one)", () => {
    const native = reactNativeSocket("android");
    const socket = new native.WebSocket("wss://studio.example.test/api/e2e/ws");
    expect(socket.binaryType).toBe("blob");
    expect(native.sent[0]!.headers).toEqual({ origin: "https://studio.example.test" });
  });
});
