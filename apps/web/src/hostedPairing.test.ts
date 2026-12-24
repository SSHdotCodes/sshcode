import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  buildHostedChannelSelectionUrl,
  buildHostedPairingUrl,
  clearOpenedHostedPairingRequest,
  openedHostedPairingRequest,
  isHostedStaticApp,
  readHostedPairingRequest,
} from "./hostedPairing";

describe("hostedPairing", () => {
  afterEach(() => {
    clearOpenedHostedPairingRequest();
    vi.unstubAllEnvs();
  });

  it("reads hosted pairing host as a normalized origin with non-default ports preserved", () => {
    const url = new URL("https://app.t3.codes/pair?host=100.64.1.2:3773&token=ABCD1234");

    expect(readHostedPairingRequest(url)).toEqual({
      host: "https://100.64.1.2:3773",
      token: "ABCD1234",
      label: "",
    });

    const withPathAndUpper = new URL(
      "https://app.t3.codes/pair?host=https%3A%2F%2FMy-Mac.Example.com%3A8443%2Ffake%3Fq%3D1#token=ABCD1234",
    );
    expect(readHostedPairingRequest(withPathAndUpper)).toEqual({
      host: "https://my-mac.example.com:8443",
      token: "ABCD1234",
      label: "",
    });
  });

  it("refuses hosted pairing hosts with username/password or non-https public addresses", () => {
    expect(
      readHostedPairingRequest(
        new URL(
          "https://app.t3.codes/pair?host=https%3A%2F%2Fmy-mac.local%40evil.example%3A8443#token=ABCD1234",
        ),
      ),
    ).toEqual({
      host: "",
      token: "ABCD1234",
      label: "",
      hostError: "credentials",
    });

    expect(
      readHostedPairingRequest(
        new URL(
          "https://app.t3.codes/pair?host=http%3A%2F%2Fpublic.example.com%3A3773#token=ABCD1234",
        ),
      ),
    ).toEqual({
      host: "",
      token: "ABCD1234",
      label: "",
      hostError: "insecure",
    });

    // Loopback and private networks remain allowed over http.
    expect(
      readHostedPairingRequest(
        new URL("https://app.t3.codes/pair?host=http%3A%2F%2F192.168.1.20%3A3773#token=ABCD1234"),
      ),
    ).toEqual({
      host: "http://192.168.1.20:3773",
      token: "ABCD1234",
      label: "",
    });
  });

  it("prefers hash tokens so generated hosted links do not put credentials in search params", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "https://preview.t3.codes");

    const url = new URL(
      buildHostedPairingUrl({
        host: "https://backend.example.com:3773",
        token: "pairing-token",
        label: "Workstation",
      }),
    );

    expect(url.origin).toBe("https://preview.t3.codes");
    expect(url.pathname).toBe("/pair");
    expect(url.searchParams.get("host")).toBe("https://backend.example.com:3773");
    expect(url.searchParams.get("label")).toBe("Workstation");
    expect(url.searchParams.has("token")).toBe(false);
    expect(url.hash).toBe("#token=pairing-token");
  });

  it("round-trips the server key in the fragment, and older links have none", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "https://preview.t3.codes");
    // A throwaway 32-byte value, not a real server key.
    const serverKey = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc";

    const url = new URL(
      buildHostedPairingUrl({
        host: "https://backend.example.com",
        token: "pairing-token",
        serverKey,
      }),
    );

    expect(url.search).not.toContain(serverKey);
    expect(readHostedPairingRequest(url)?.serverKey).toBe(serverKey);
    expect(
      readHostedPairingRequest(
        new URL("https://app.t3.codes/pair?host=backend.example.com#token=pairing-token"),
      ),
    ).not.toHaveProperty("serverKey");
  });

  it.each([
    ["damaged", "#token=pairing-token&sk=AAAA", ""],
    ["unusable (all zero)", `#token=pairing-token&sk=${"A".repeat(43)}`, ""],
    [
      "repeated",
      "#token=pairing-token&sk=BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc&sk=BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc",
      "",
    ],
    ["in the query", "#token=pairing-token", "&sk=BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc"],
  ])("attack: a %s key marks the request so it never pairs without it", (_, hash, query) => {
    const request = readHostedPairingRequest(
      new URL(`https://app.t3.codes/pair?host=backend.example.com${query}${hash}`),
    );
    expect(request).toMatchObject({ token: "pairing-token", serverKeyDamaged: true });
    expect(request).not.toHaveProperty("serverKey");
  });

  it("builds hosted channel selection URLs through the configured router origin", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "https://app.t3.codes");

    const url = new URL(
      buildHostedChannelSelectionUrl({
        channel: "nightly",
      }),
    );

    expect(url.origin).toBe("https://app.t3.codes");
    expect(url.pathname).toBe("/__t3code/channel");
    expect(url.searchParams.get("channel")).toBe("nightly");
    expect(url.searchParams.has("next")).toBe(false);
  });

  it("keeps the link a page was opened with until it is explicitly cleared", () => {
    const opened = new URL("https://app.t3.codes/pair?host=backend.example.com#token=ABCD1234");
    const request = openedHostedPairingRequest(opened);
    expect(request?.token).toBe("ABCD1234");
    opened.hash = "";
    expect(openedHostedPairingRequest(opened)).toBe(request);

    clearOpenedHostedPairingRequest();
    expect(openedHostedPairingRequest(opened)).toBeNull();
  });

  it("ignores incomplete hosted pairing requests", () => {
    expect(
      readHostedPairingRequest(new URL("https://app.t3.codes/pair?host=backend.example.com")),
    ).toBeNull();
    expect(
      readHostedPairingRequest(new URL("https://app.t3.codes/pair?token=ABCD1234")),
    ).toBeNull();
  });

  it("detects the hosted static app only when no backend URL is configured", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "https://preview.t3.codes");
    vi.stubEnv("VITE_HTTP_URL", "");
    vi.stubEnv("VITE_WS_URL", "");

    expect(isHostedStaticApp(new URL("https://preview.t3.codes/"))).toBe(true);
    expect(isHostedStaticApp(new URL("https://preview.t3.codes/pair"))).toBe(true);
    expect(isHostedStaticApp(new URL("https://backend.example.com/"))).toBe(false);

    vi.stubEnv("VITE_HTTP_URL", "https://backend.example.com");
    expect(isHostedStaticApp(new URL("https://preview.t3.codes/"))).toBe(false);
  });

  it("detects hosted channel aliases as static apps", () => {
    vi.stubEnv("VITE_HOSTED_APP_URL", "https://app.t3.codes");
    vi.stubEnv("VITE_HOSTED_APP_CHANNEL", "nightly");
    vi.stubEnv("VITE_HTTP_URL", "");
    vi.stubEnv("VITE_WS_URL", "");

    expect(isHostedStaticApp(new URL("https://nightly.app.t3.codes/"))).toBe(true);

    vi.stubEnv("VITE_HTTP_URL", "https://backend.example.com");
    expect(isHostedStaticApp(new URL("https://nightly.app.t3.codes/"))).toBe(false);
  });
});
