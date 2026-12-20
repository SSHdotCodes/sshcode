import { resolveRemotePairingTarget } from "@t3tools/shared/remote";
import { describe, expect, it } from "vite-plus/test";

import {
  buildPairingUrl,
  extractPairingUrlFromQrPayload,
  PairingQrPayloadEmptyError,
  parsePairingUrl,
  readPastedAddress,
  readScannedPairingQr,
} from "./pairing";

describe("buildPairingUrl", () => {
  it("uses HTTP for a schemeless IP address", () => {
    expect(buildPairingUrl("192.168.1.100:3773", "pairing-token")).toBe(
      "http://192.168.1.100:3773/#token=pairing-token",
    );
  });

  it("keeps HTTPS as the default for a schemeless hostname", () => {
    expect(buildPairingUrl("remote.example.com", "pairing-token")).toBe(
      "https://remote.example.com/#token=pairing-token",
    );
  });

  it("preserves an explicit scheme for an IP address", () => {
    expect(buildPairingUrl("https://192.168.1.100:3773", "pairing-token")).toBe(
      "https://192.168.1.100:3773/#token=pairing-token",
    );
  });

  it("pairs with the displayed address even when its query names another host", () => {
    const pairingUrl = buildPairingUrl(
      "https://remote.example.com/?host=https%3A%2F%2Fother.example.com",
      "pairing-token",
    );

    expect(pairingUrl).toBe("https://remote.example.com/#token=pairing-token");
    expect(resolveRemotePairingTarget({ pairingUrl })).toEqual({
      credential: "pairing-token",
      httpBaseUrl: "https://remote.example.com/",
      wsBaseUrl: "wss://remote.example.com/",
    });
  });
});

describe("extractPairingUrlFromQrPayload", () => {
  it("trims raw pairing urls from qr payloads", () => {
    expect(
      extractPairingUrlFromQrPayload("  https://remote.example.com/pair#token=pairing-token  "),
    ).toBe("https://remote.example.com/pair#token=pairing-token");
  });

  it("unwraps mobile deep links that carry an encoded pairing url", () => {
    expect(
      extractPairingUrlFromQrPayload(
        "t3code://pair?pairingUrl=https%3A%2F%2Fremote.example.com%2Fpair%23token%3Dpairing-token",
      ),
    ).toBe("https://remote.example.com/pair#token=pairing-token");
  });

  it("rejects empty qr payloads", () => {
    expect(() => extractPairingUrlFromQrPayload("   ")).toThrowError(PairingQrPayloadEmptyError);
    expect(() => extractPairingUrlFromQrPayload("   ")).toThrowError(
      "Scanned QR code did not contain a pairing URL.",
    );
  });
});

describe("parsePairingUrl", () => {
  it("reads hosted pairing links into backend host fields", () => {
    expect(
      parsePairingUrl(
        "https://app.t3.codes/pair?host=https%3A%2F%2Fdesktop.tailnet.ts.net%2F#token=pairing-token",
      ),
    ).toEqual({
      host: "https://desktop.tailnet.ts.net",
      code: "pairing-token",
    });
  });
});

describe("readScannedPairingQr", () => {
  it("accepts a pairing code and fills the host and token", () => {
    expect(readScannedPairingQr("http://192.168.1.100:3773/#token=pairing-token")).toEqual({
      pairingUrl: "http://192.168.1.100:3773/#token=pairing-token",
      host: "http://192.168.1.100:3773",
      code: "pairing-token",
    });
  });

  it("rejects a QR code that is not a pairing code", () => {
    expect(() => readScannedPairingQr("https://example.com/menu")).toThrowError(
      PairingQrPayloadEmptyError,
    );
    expect(() => readScannedPairingQr("WIFI:S:Home;T:WPA;P:secret;;")).toThrowError(
      PairingQrPayloadEmptyError,
    );
  });

  it.each([
    "javascript://evil.example/#token=pairing-token",
    "file:///etc/passwd#token=pairing-token",
    "ftp://192.168.1.100/#token=pairing-token",
    "https://user:pass@remote.example.com/#token=pairing-token",
  ])("rejects non-HTTP(S) or credential-bearing QR pairing payload %s", (payload) => {
    expect(() => readScannedPairingQr(payload)).toThrowError(PairingQrPayloadEmptyError);
  });

  it("does not append a pairing code to a non-HTTP(S) scheme in buildPairingUrl", () => {
    expect(buildPairingUrl("javascript://evil.example/", "pairing-token")).toBe(
      "javascript://evil.example/",
    );
    expect(buildPairingUrl("file:///tmp/pair", "pairing-token")).toBe("file:///tmp/pair");
  });
});

describe("the server key in a scanned pairing code", () => {
  // A throwaway well-formed key: 32 bytes of 0x07.
  const KEY = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc";

  it("survives the split into host and code and the form's rebuilt link", () => {
    // Bug covered: the form rebuilt the link from its host and code fields only, so the key the
    // Mac put in its code never reached the pairing and the first connection trusted anyone.
    const scanned = readScannedPairingQr(
      `https://studio.lan.example.test:3773/pair#token=pairing-token&sk=${KEY}`,
    );
    expect(scanned).toMatchObject({ code: "pairing-token", serverKey: KEY });
    const submitted = buildPairingUrl(scanned.host, scanned.code, scanned.serverKey);
    expect(resolveRemotePairingTarget({ pairingUrl: submitted })).toMatchObject({
      credential: "pairing-token",
      serverKey: KEY,
    });
  });

  it("reads it from a hosted pairing link too", () => {
    expect(
      parsePairingUrl(
        `https://app.t3.codes/pair?host=https%3A%2F%2Fstudio.tail0000.ts.net%2F#token=t&sk=${KEY}`,
      ),
    ).toMatchObject({ host: "https://studio.tail0000.ts.net", code: "t", serverKey: KEY });
  });

  it.each([
    ["direct, damaged", "https://studio.lan.example.test/pair#token=t&sk=AAAA"],
    ["direct, unusable", `https://studio.lan.example.test/pair#token=t&sk=${"A".repeat(43)}`],
    ["direct, repeated", `https://studio.lan.example.test/pair#token=t&sk=${KEY}&sk=${KEY}`],
    ["direct, in the query", `https://studio.lan.example.test/pair?sk=${KEY}#token=t`],
    ["hosted, damaged", "https://app.t3.codes/pair?host=studio.tail0000.ts.net#token=t&sk=AAAA"],
    [
      "hosted, in the query",
      `https://app.t3.codes/pair?host=studio.tail0000.ts.net&sk=${KEY}#token=t`,
    ],
  ])("attack: a %s key fails the link with a clear message, never pairs without it", (_, link) => {
    // Bug covered: a malformed key read as no key, and the form rebuilt the link without it,
    // so a tampered code paired trusting whoever answered first.
    const damaged = "This pairing link's encryption key is damaged.";
    expect(() => parsePairingUrl(link)).toThrow(damaged);
    expect(() => readScannedPairingQr(link)).toThrow(damaged);
    expect(() => resolveRemotePairingTarget({ pairingUrl: link })).toThrow(damaged);
  });

  describe("a link pasted into Address", () => {
    // Bug covered: a link pasted into Address while Code held text was rebuilt around that
    // code, and its key was dropped: the pairing then trusted whoever answered first.
    const link = `https://studio.lan.example.test:3773/pair#token=pairing-token&sk=${KEY}`;
    const damagedLink = "https://studio.lan.example.test:3773/pair#token=pairing-token&sk=AAAA";
    const submitted = (code: string, value: string) => {
      // As the form does: the pasted text's fields, or the text as typed beside `code`.
      let fields: ReturnType<typeof readPastedAddress> = null;
      try {
        fields = readPastedAddress(value);
      } catch {
        fields = null;
      }
      return fields
        ? buildPairingUrl(fields.host, fields.code, fields.serverKey)
        : buildPairingUrl(value, code);
    };

    it.each([
      ["empty", ""],
      ["not empty", "typed-earlier"],
    ])("with Code %s, a valid link keeps its code and key", (_, code) => {
      expect(readPastedAddress(link)).toMatchObject({ code: "pairing-token", serverKey: KEY });
      expect(resolveRemotePairingTarget({ pairingUrl: submitted(code, link) })).toMatchObject({
        credential: "pairing-token",
        serverKey: KEY,
      });
    });

    it.each([
      ["empty", ""],
      ["not empty", "typed-earlier"],
    ])("with Code %s, a damaged key is refused, never dropped", (_, code) => {
      const damaged = "This pairing link's encryption key is damaged.";
      expect(() => readPastedAddress(damagedLink)).toThrow(damaged);
      expect(() =>
        resolveRemotePairingTarget({ pairingUrl: submitted(code, damagedLink) }),
      ).toThrow(damaged);
    });

    it.each([
      ["its key in the query", `https://studio.lan.example.test:3773/pair?token=t&sk=${KEY}`],
      ["a damaged key in the query", "https://studio.lan.example.test:3773/pair?token=t&sk=AAAA"],
      ["only a key, in the query", `https://studio.lan.example.test:3773/pair?sk=${KEY}`],
      ["no scheme and an IP address", `192.168.1.10:3773/pair#token=t&sk=${KEY}`],
      ["no scheme and a hostname", `studio.lan.example.test/pair#token=t&sk=${KEY}`],
      ["no scheme and a damaged key", "studio.lan.example.test/pair#token=t&sk=AAAA"],
      ["no scheme, a port and a damaged key", "studio.lan.example.test:3773/pair#token=t&sk=AAAA"],
    ])("attack: with Code filled, a link with %s is refused, never rebuilt", (_, value) => {
      // Bug covered: the form only knew a link by a `#token`/`#sk` it could parse as a URL. A
      // link without a scheme, or with its key in the query, was rebuilt around the typed code
      // and lost its key, so the pairing trusted whoever answered first.
      const pairingUrl = submitted("typed-earlier", value);
      expect(pairingUrl).not.toContain("typed-earlier");
      expect(() => resolveRemotePairingTarget({ pairingUrl })).toThrow();
    });

    it("with Code filled, a link with no scheme but a port never pairs without its key", () => {
      // `host:3773/...` parses as a URL whose scheme is the host name. Whatever the form makes
      // of it, the outcome is a refusal or a pairing that still carries the link's own key.
      const pairingUrl = submitted(
        "typed-earlier",
        `studio.lan.example.test:3773/pair#token=t&sk=${KEY}`,
      );
      expect(pairingUrl).not.toContain("typed-earlier");
      let paired: ReturnType<typeof resolveRemotePairingTarget> | null = null;
      try {
        paired = resolveRemotePairingTarget({ pairingUrl });
      } catch {
        paired = null;
      }
      if (paired !== null) expect(paired).toMatchObject({ credential: "t", serverKey: KEY });
    });

    it("a typed code still pairs with a plain address, with or without a path", () => {
      expect(buildPairingUrl("studio.lan.example.test:3773", "typed")).toBe(
        "https://studio.lan.example.test:3773/#token=typed",
      );
      expect(buildPairingUrl("https://studio.lan.example.test/pair?x=1", "typed")).toBe(
        "https://studio.lan.example.test/pair#token=typed",
      );
    });

    it("a plain address stays as typed", () => {
      expect(readPastedAddress("studio.lan.example.test:3773")).toBeNull();
      expect(readPastedAddress("https://studio.lan.example.test:3773/")).toBeNull();
    });
  });

  it("a code from an older Mac has none, and the link is as before", () => {
    const scanned = readScannedPairingQr("https://studio.lan.example.test/pair#token=t");
    expect(scanned).not.toHaveProperty("serverKey");
    expect(buildPairingUrl(scanned.host, scanned.code, scanned.serverKey)).toBe(
      "https://studio.lan.example.test/#token=t",
    );
  });
});
