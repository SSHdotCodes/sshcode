import { describe, expect, it } from "vite-plus/test";

import {
  decodePairingServerKey,
  normalizeHostedPairingHost,
  RemoteBackendUrlInvalidError,
  RemoteBackendUrlMissingError,
  RemotePairingTokenMissingError,
  RemotePairingUrlInvalidError,
  resolveRemotePairingTarget,
  setPairingTokenOnUrl,
  stripPairingTokenFromUrl,
} from "./remote.ts";

/** A throwaway well-formed key: 32 bytes of 0x07, base64url. */
const SERVER_KEY = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc";

describe("remote", () => {
  it("derives backend urls and token from a pairing url", () => {
    expect(
      resolveRemotePairingTarget({
        pairingUrl: "https://remote.example.com/pair#token=pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("accepts pairing urls that still use a query token", () => {
    expect(
      resolveRemotePairingTarget({
        pairingUrl: "https://remote.example.com/pair?token=pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("derives backend urls from hosted app pairing links", () => {
    expect(
      resolveRemotePairingTarget({
        pairingUrl:
          "https://app.t3.codes/pair?host=https%3A%2F%2Fdesktop.tailnet.ts.net%3A44342%2F#token=pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://desktop.tailnet.ts.net:44342/",
      wsBaseUrl: "wss://desktop.tailnet.ts.net:44342/",
    });
  });

  it("derives backend urls from a host and pairing code", () => {
    expect(
      resolveRemotePairingTarget({
        host: "https://remote.example.com",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("treats a protocol-relative host as https", () => {
    expect(
      resolveRemotePairingTarget({
        host: "//remote.example.com",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("preserves the port when normalizing a protocol-relative host", () => {
    expect(
      resolveRemotePairingTarget({
        host: "//remote.example.com:3000",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com:3000/",
      wsBaseUrl: "wss://remote.example.com:3000/",
    });
  });

  it("normalizes a protocol-relative host from a hosted pairing link", () => {
    expect(
      resolveRemotePairingTarget({
        pairingUrl: "https://app.t3.codes/pair?host=%2F%2Fremote.example.com#token=pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });

  it("collapses extra leading slashes instead of producing an empty host", () => {
    expect(
      resolveRemotePairingTarget({
        host: "///example.com",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://example.com/",
      wsBaseUrl: "wss://example.com/",
    });
  });

  it("does not double-prepend https when the host already carries a scheme", () => {
    expect(
      resolveRemotePairingTarget({
        host: "//https://example.com",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://example.com/",
      wsBaseUrl: "wss://example.com/",
    });
  });

  it("preserves host ports when normalizing a bare host input", () => {
    expect(
      resolveRemotePairingTarget({
        host: "myserver.com:3000",
        pairingCode: "pairing-token",
      }),
    ).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://myserver.com:3000/",
      wsBaseUrl: "wss://myserver.com:3000/",
    });
  });

  it("rejects unsupported direct pairing URL protocols", () => {
    let pairingUrlError: unknown;
    try {
      resolveRemotePairingTarget({
        pairingUrl: "ftp://remote.example.com/pair#token=pairing-token",
      });
    } catch (cause) {
      pairingUrlError = cause;
    }

    expect(pairingUrlError).toBeInstanceOf(RemotePairingUrlInvalidError);
    expect(pairingUrlError).toMatchObject({ protocol: "ftp:" });
    expect((pairingUrlError as RemotePairingUrlInvalidError).cause).toBeUndefined();
  });

  it("rejects unsupported hosted pairing backend protocols", () => {
    let hostError: unknown;
    try {
      resolveRemotePairingTarget({
        pairingUrl:
          "https://app.t3.codes/pair?host=ftp%3A%2F%2Fremote.example.com#token=pairing-token",
      });
    } catch (cause) {
      hostError = cause;
    }

    expect(hostError).toBeInstanceOf(RemoteBackendUrlInvalidError);
    expect(hostError).toMatchObject({ source: "hosted-pairing-host", protocol: "ftp:" });
    expect((hostError as RemoteBackendUrlInvalidError).cause).toBeUndefined();
  });

  it("rejects unsupported direct host protocols", () => {
    let hostError: unknown;
    try {
      resolveRemotePairingTarget({
        host: "ftp://remote.example.com",
        pairingCode: "pairing-token",
      });
    } catch (cause) {
      hostError = cause;
    }

    expect(hostError).toBeInstanceOf(RemoteBackendUrlInvalidError);
    expect(hostError).toMatchObject({ source: "direct-host", protocol: "ftp:" });
    expect((hostError as RemoteBackendUrlInvalidError).cause).toBeUndefined();
  });

  it("uses distinct structural errors for missing pairing inputs", () => {
    expect(() => resolveRemotePairingTarget({})).toThrowError(RemoteBackendUrlMissingError);
    expect(() =>
      resolveRemotePairingTarget({ pairingUrl: "https://remote.example.com/pair" }),
    ).toThrowError(RemotePairingTokenMissingError);
    expect(() =>
      resolveRemotePairingTarget({
        host: "https://user:secret@remote.example.com/path?token=sensitive#fragment",
      }),
    ).toThrowError(
      expect.objectContaining({
        _tag: "RemotePairingCodeMissingError",
        host: "remote.example.com",
      }),
    );
  });

  it("preserves URL parsing causes with their input source", () => {
    let pairingUrlError: unknown;
    try {
      resolveRemotePairingTarget({ pairingUrl: "not a url" });
    } catch (cause) {
      pairingUrlError = cause;
    }
    expect(pairingUrlError).toBeInstanceOf(RemotePairingUrlInvalidError);
    expect((pairingUrlError as RemotePairingUrlInvalidError).cause).toBeInstanceOf(TypeError);

    let hostError: unknown;
    try {
      resolveRemotePairingTarget({ host: "https://[invalid", pairingCode: "pairing-token" });
    } catch (cause) {
      hostError = cause;
    }
    expect(hostError).toBeInstanceOf(RemoteBackendUrlInvalidError);
    expect(hostError).toMatchObject({ source: "direct-host" });
    expect((hostError as RemoteBackendUrlInvalidError).cause).toBeInstanceOf(TypeError);
  });

  describe("the server key in a pairing link", () => {
    it("round-trips through a link the server makes, direct and hosted", () => {
      const direct = setPairingTokenOnUrl(
        new URL("https://studio.lan.example.test/pair"),
        "pairing-token",
        SERVER_KEY,
      ).toString();
      expect(direct).toBe(
        `https://studio.lan.example.test/pair#token=pairing-token&sk=${SERVER_KEY}`,
      );
      expect(resolveRemotePairingTarget({ pairingUrl: direct })).toEqual({
        credential: "pairing-token",
        httpBaseUrl: "https://studio.lan.example.test/",
        wsBaseUrl: "wss://studio.lan.example.test/",
        serverKey: SERVER_KEY,
      });
      const hosted = setPairingTokenOnUrl(
        new URL("https://app.t3.codes/pair?host=https%3A%2F%2Fstudio.tail0000.ts.net%2F"),
        "pairing-token",
        SERVER_KEY,
      ).toString();
      expect(resolveRemotePairingTarget({ pairingUrl: hosted })).toMatchObject({
        httpBaseUrl: "https://studio.tail0000.ts.net/",
        serverKey: SERVER_KEY,
      });
    });

    it("a link without one is exactly as before", () => {
      expect(
        setPairingTokenOnUrl(new URL("https://studio.lan.example.test/pair"), "t").toString(),
      ).toBe("https://studio.lan.example.test/pair#token=t");
      expect(
        resolveRemotePairingTarget({ pairingUrl: "https://studio.lan.example.test/pair#token=t" }),
      ).not.toHaveProperty("serverKey");
    });

    it("rides with a host and code taken from a scanned link", () => {
      expect(
        resolveRemotePairingTarget({
          host: "studio.lan.example.test",
          pairingCode: "t",
          serverKey: SERVER_KEY,
        }),
      ).toMatchObject({ serverKey: SERVER_KEY });
    });

    it.each([
      ["too short", SERVER_KEY.slice(1)],
      ["padded", `${SERVER_KEY}=`],
      ["not canonical", `${SERVER_KEY.slice(0, 42)}d`],
      ["empty", ""],
      ["all zero", "A".repeat(43)],
      ["the point one", keyOf("01" + "00".repeat(31))],
      ["of order eight", keyOf("e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800")],
      ["p - 1", keyOf("ec" + "ff".repeat(30) + "7f")],
      ["p itself, not canonical", keyOf("ed" + "ff".repeat(30) + "7f")],
      ["with the top bit set", keyOf("07".repeat(31) + "87")],
    ])("attack: a damaged key (%s) fails the link instead of being dropped", (_, key) => {
      // Dropping it would turn a link meant to authenticate the server into one that trusts
      // whoever answers first, without a word.
      expect(() =>
        resolveRemotePairingTarget({
          pairingUrl: `https://studio.lan.example.test/pair#token=t&sk=${key}`,
        }),
      ).toThrow(RemotePairingUrlInvalidError);
      expect(() =>
        resolveRemotePairingTarget({
          host: "studio.lan.example.test",
          pairingCode: "t",
          serverKey: key,
        }),
      ).toThrow(RemotePairingUrlInvalidError);
      expect(() => decodePairingServerKey(key)).toThrow(
        "This pairing link's encryption key is damaged.",
      );
    });

    it.each([
      ["twice", `https://studio.lan.example.test/pair#token=t&sk=${SERVER_KEY}&sk=${SERVER_KEY}`],
      ["in the query", `https://studio.lan.example.test/pair?sk=${SERVER_KEY}#token=t`],
      [
        "in a hosted link's query",
        `https://app.t3.codes/pair?host=studio.lan.example.test&sk=${SERVER_KEY}#token=t`,
      ],
      [
        "twice in a hosted link",
        `https://app.t3.codes/pair?host=studio.lan.example.test#token=t&sk=${SERVER_KEY}&sk=${SERVER_KEY}`,
      ],
    ])("attack: a key %s fails the link", (_, pairingUrl) => {
      // The server makes one key, in the fragment. Any other shape was edited, and which copy
      // a reader takes would differ between readers.
      expect(() => resolveRemotePairingTarget({ pairingUrl })).toThrow(
        RemotePairingUrlInvalidError,
      );
    });

    it("a usable key decodes to its 32 bytes", () => {
      expect(decodePairingServerKey(SERVER_KEY)).toEqual(new Uint8Array(32).fill(7));
    });

    it("leaves the address bar without the code or the key", () => {
      const stripped = stripPairingTokenFromUrl(
        new URL(
          `https://studio.lan.example.test/pair?sk=x&token=y#token=t&sk=${SERVER_KEY}&next=1`,
        ),
      ).toString();
      expect(stripped).toBe("https://studio.lan.example.test/pair#next=1");
    });

    it("a link the server makes never keeps a key from the query", () => {
      expect(
        setPairingTokenOnUrl(
          new URL("https://studio.lan.example.test/pair?sk=planted"),
          "t",
          SERVER_KEY,
        ).toString(),
      ).toBe(`https://studio.lan.example.test/pair#token=t&sk=${SERVER_KEY}`);
    });
  });

  describe("hosted pairing host normalization", () => {
    it("normalizes hosts to origins and preserves non-default ports", () => {
      expect(normalizeHostedPairingHost("https://Backend.Example.com:443/path?x=1#y")).toEqual({
        ok: true,
        origin: "https://backend.example.com",
        isPrivateNetwork: false,
      });
      expect(normalizeHostedPairingHost("https://backend.example.com:8443/pair")).toEqual({
        ok: true,
        origin: "https://backend.example.com:8443",
        isPrivateNetwork: false,
      });
      expect(normalizeHostedPairingHost("100.64.1.2:3773")).toEqual({
        ok: true,
        origin: "https://100.64.1.2:3773",
        isPrivateNetwork: true,
      });
      expect(normalizeHostedPairingHost("http://127.0.0.1:3773/anything")).toEqual({
        ok: true,
        origin: "http://127.0.0.1:3773",
        isPrivateNetwork: true,
      });
      expect(normalizeHostedPairingHost("http://192.168.1.5:3773")).toEqual({
        ok: true,
        origin: "http://192.168.1.5:3773",
        isPrivateNetwork: true,
      });
    });

    it.each([
      "user@evil.example",
      "user:pass@evil.example",
      "https://trusted.example@evil.example",
      "https://:pass@evil.example",
      "https://@evil.example",
    ])("refuses userinfo in hosted pairing host: %s", (rawHost) => {
      expect(normalizeHostedPairingHost(rawHost)).toEqual({ ok: false, reason: "credentials" });
      expect(() =>
        resolveRemotePairingTarget({
          pairingUrl: `https://app.t3.codes/pair?host=${encodeURIComponent(rawHost)}#token=t`,
        }),
      ).toThrow(RemoteBackendUrlInvalidError);
    });

    it("refuses non-https hosts outside loopback and private networks", () => {
      expect(normalizeHostedPairingHost("http://public.example.com:3773")).toEqual({
        ok: false,
        reason: "insecure",
      });
      expect(normalizeHostedPairingHost("ws://8.8.8.8:3773")).toEqual({
        ok: false,
        reason: "insecure",
      });
    });
  });
});

/** Base64url of a 32-byte value given in hex, little-endian as keys are encoded. */
function keyOf(hex: string): string {
  return Buffer.from(hex, "hex").toString("base64url");
}
