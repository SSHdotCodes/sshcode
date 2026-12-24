import { describe, expect, it, vi } from "vite-plus/test";

import { phoneE2ePlatform, type PhoneE2eNatives } from "./platform.ts";

const trust = {} as ReturnType<PhoneE2eNatives["trust"]>;
const primitives = {} as ReturnType<PhoneE2eNatives["primitives"]>;

function natives(overrides: Partial<PhoneE2eNatives> = {}) {
  const sockets: Array<{ url: string; headers: unknown }> = [];
  class FakeWebSocket {
    binaryType = "";
    constructor(url: string, _protocols: undefined, options: { readonly headers: object }) {
      sockets.push({ url, headers: options.headers });
    }
    addEventListener() {}
    removeEventListener() {}
    send() {}
    close() {}
  }
  return {
    sockets,
    input: {
      trust: () => trust,
      primitives: () => primitives,
      WebSocket: FakeWebSocket as unknown as PhoneE2eNatives["WebSocket"],
      appVersion: "1.2.3",
      os: "ios",
      ...overrides,
    } satisfies PhoneE2eNatives,
  };
}

describe("the phone's E2E platform", () => {
  it("opens the encrypted socket with the phone origin and says what it is", () => {
    const n = natives();
    const platform = phoneE2ePlatform(n.input)!;
    expect(platform.trust).toBe(trust);
    expect(platform.primitives).toBe(primitives);
    expect(platform.client).toEqual({ surface: "mobile", appVersion: "1.2.3", os: "iOS" });
    platform.openSocket("wss://tunnel.example.test/api/e2e/ws");
    // React Native on Android adds its own Origin unless one is given; the server expects this.
    expect(n.sockets).toEqual([
      { url: "wss://tunnel.example.test/api/e2e/ws", headers: { origin: "t3code-phone://app" } },
    ]);
  });

  it("prefers the native binary WebSocket opener when available", () => {
    const nativeOpen = vi.fn(() => ({
      listen: () => () => {},
      send: () => {},
      close: () => {},
    }));
    const n = natives({ openNativeSocket: nativeOpen });
    const platform = phoneE2ePlatform(n.input)!;
    platform.openSocket("wss://tunnel.example.test/api/e2e/ws");
    expect(nativeOpen).toHaveBeenCalledExactlyOnceWith("wss://tunnel.example.test/api/e2e/ws");
    expect(n.sockets).toEqual([]);
  });

  it("a build without the native crypto module keeps the client and encrypts nothing", () => {
    // An older native binary running newer JavaScript must connect as it did.
    const missing = vi.fn(() => {
      throw new Error("Cannot find native module 'ExpoCryptoAES'");
    });
    const platform = phoneE2ePlatform(natives({ primitives: missing }).input)!;
    expect(missing).toHaveBeenCalledOnce();
    expect(platform.primitives).toBeUndefined();
    expect(platform.trust).toBe(trust);
  });

  it("a build that cannot keep keys has no E2E client at all", () => {
    const platform = phoneE2ePlatform(
      natives({
        trust: () => {
          throw new Error("Cannot find native module 'ExpoSecureStore'");
        },
      }).input,
    );
    expect(platform).toBeUndefined();
  });
});
