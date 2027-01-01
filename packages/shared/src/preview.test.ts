import { describe, expect, it } from "vite-plus/test";

import {
  isLoopbackHost,
  newPreviewTabId,
  normalizePreviewUrl,
  PreviewUrlNormalizationError,
  resolveAddressBarInput,
} from "./preview.ts";

describe("resolveAddressBarInput", () => {
  it("opens what users type as addresses", () => {
    expect(resolveAddressBarInput("localhost:5173")).toBe("http://localhost:5173/");
    expect(resolveAddressBarInput("127.0.0.1:3000/path")).toBe("http://127.0.0.1:3000/path");
    expect(resolveAddressBarInput("my-box.tailnet.ts.net")).toBe("https://my-box.tailnet.ts.net/");
    expect(resolveAddressBarInput("cnn.com")).toBe("https://cnn.com/");
    expect(resolveAddressBarInput("devbox:8080")).toBe("http://devbox:8080/");
    expect(resolveAddressBarInput(" https://example.com/a b ")).toBe("https://example.com/a%20b");
    expect(resolveAddressBarInput("example.com:8080")).toBe("https://example.com:8080/");
    expect(resolveAddressBarInput("[::1]:3000")).toBe("http://[::1]:3000/");
    expect(resolveAddressBarInput("192.168.1.5:3000")).toBe("http://192.168.1.5:3000/");
  });

  it.each([
    "3.14",
    "1.2.3-beta",
    "0.8.0",
    "1.2.3-rc.1",
    "1.2.3+build",
    "library@1.2.3",
    // After a package name even 10.x is a version, not a private address.
    "pnpm@10.4.1",
  ])("searches for a bare version or decimal %s", (text) => {
    expect(resolveAddressBarInput(text)).toBe(
      `https://duckduckgo.com/?q=${encodeURIComponent(text)}`,
    );
  });

  it.each([
    ["127.1", "http://127.0.0.1/"],
    ["10.0.1", "http://10.0.0.1/"],
    ["127.1/notes?day=1", "http://127.0.0.1/notes?day=1"],
    ["1.2.3:8080", "https://1.2.0.3:8080/"],
    ["1.2.3/view", "https://1.2.0.3/view"],
    ["1.2-beta.example", "https://1.2-beta.example/"],
    ["1.2.3-beta/view", "https://1.2.3-beta/view"],
  ])("keeps the address %s out of search", (address, url) => {
    expect(resolveAddressBarInput(address)).toBe(url);
  });

  it("searches for text that is not an address", () => {
    expect(resolveAddressBarInput("weather")).toBe("https://duckduckgo.com/?q=weather");
    expect(resolveAddressBarInput("how to center a div")).toBe(
      "https://duckduckgo.com/?q=how%20to%20center%20a%20div",
    );
    expect(resolveAddressBarInput("what is cnn.com")).toBe(
      "https://duckduckgo.com/?q=what%20is%20cnn.com",
    );
    expect(resolveAddressBarInput("what is https://example.com")).toBe(
      "https://duckduckgo.com/?q=what%20is%20https%3A%2F%2Fexample.com",
    );
    expect(resolveAddressBarInput("what is 10:30")).toBe(
      "https://duckduckgo.com/?q=what%20is%2010%3A30",
    );
    // The URL parser would read these as 2.0.0.5 and 1.2.0.3.
    expect(resolveAddressBarInput("2.5")).toBe("https://duckduckgo.com/?q=2.5");
    expect(resolveAddressBarInput("1.2.3")).toBe("https://duckduckgo.com/?q=1.2.3");
    expect(resolveAddressBarInput("note: buy milk")).toBe(
      "https://duckduckgo.com/?q=note%3A%20buy%20milk",
    );
  });

  it("still rejects empty input and unsupported schemes", () => {
    expect(() => resolveAddressBarInput("  ")).toThrow(PreviewUrlNormalizationError);
    expect(() => resolveAddressBarInput("ftp://example.com")).toThrow(PreviewUrlNormalizationError);
    expect(() => resolveAddressBarInput("mailto:alice@example.com")).toThrow(
      PreviewUrlNormalizationError,
    );
    expect(() => resolveAddressBarInput("data:text/plain,hello")).toThrow(
      PreviewUrlNormalizationError,
    );
    // A known scheme with a numeric payload is not a host and port.
    for (const input of ["ftp:21", "tel:5551234"]) {
      expect(() => resolveAddressBarInput(input)).toThrow(PreviewUrlNormalizationError);
    }
    expect(resolveAddressBarInput("devbox:8080")).toBe("http://devbox:8080/");
  });
});

describe("newPreviewTabId", () => {
  it("returns a unique tab id every call", () => {
    const a = newPreviewTabId();
    const b = newPreviewTabId();
    expect(a).not.toBe(b);
    expect(a.startsWith("tab_")).toBe(true);
  });
});

describe("isLoopbackHost", () => {
  it.each(["localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]"])("%s is loopback", (host) => {
    expect(isLoopbackHost(host)).toBe(true);
  });

  it.each(["example.com", "192.168.1.10", "10.0.0.1", ""])("%s is not loopback", (host) => {
    expect(isLoopbackHost(host)).toBe(false);
  });
});

describe("normalizePreviewUrl", () => {
  it("treats bare loopback hosts as http", () => {
    expect(normalizePreviewUrl("localhost:5173")).toBe("http://localhost:5173/");
    expect(normalizePreviewUrl("127.0.0.1:3000")).toBe("http://127.0.0.1:3000/");
  });

  it("treats bare public hosts as https", () => {
    expect(normalizePreviewUrl("example.com")).toBe("https://example.com/");
  });

  it.each([
    ["192.168.1.20:3000/app", "http://192.168.1.20:3000/app"],
    ["100.100.1.2:3000", "http://100.100.1.2:3000/"],
    ["my_service:3000", "http://my_service:3000/"],
    ["my_app.local:3000", "http://my_app.local:3000/"],
    ["[fd00::5]:3000", "http://[fd00::5]:3000/"],
    // `tailscale serve` answers MagicDNS names with a real certificate.
    ["my-box.tailnet.ts.net:8080", "https://my-box.tailnet.ts.net:8080/"],
    ["192.168.1.1:443", "https://192.168.1.1/"],
    ["nas.local:8443/login", "https://nas.local:8443/login"],
    ["8.8.8.8:3000", "https://8.8.8.8:3000/"],
  ])("reads %s from the own network as %s", (typed, url) => {
    expect(normalizePreviewUrl(typed)).toBe(url);
  });

  it("respects explicit schemes", () => {
    expect(normalizePreviewUrl("https://localhost:5173")).toBe("https://localhost:5173/");
    expect(normalizePreviewUrl("http://example.com/path?q=1")).toBe("http://example.com/path?q=1");
  });

  it("rejects empty input", () => {
    try {
      normalizePreviewUrl("   ");
      expect.unreachable("expected URL normalization to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(PreviewUrlNormalizationError);
      expect(error).toMatchObject({ inputLength: 3, reason: "empty" });
      expect(error).not.toHaveProperty("rawUrl");
      expect("cause" in (error as object)).toBe(false);
    }
  });

  it("rejects unsupported protocols", () => {
    try {
      normalizePreviewUrl("ftp://example.com");
      expect.unreachable("expected URL normalization to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(PreviewUrlNormalizationError);
      expect(error).toMatchObject({
        inputLength: "ftp://example.com".length,
        reason: "unsupported-protocol",
        protocol: "ftp:",
      });
    }
  });

  it("rejects unparseable input without retaining credentials or tokens", () => {
    const rawUrl = "https://user:password@example.com:bad/path?access_token=secret#fragment";
    try {
      normalizePreviewUrl(rawUrl);
      expect.unreachable("expected URL normalization to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(PreviewUrlNormalizationError);
      expect(error).toMatchObject({
        inputLength: rawUrl.length,
        reason: "parse",
        protocol: "https:",
      });
      expect(error).not.toHaveProperty("rawUrl");
      expect((error as PreviewUrlNormalizationError).cause).toBeInstanceOf(Error);
      expect((error as PreviewUrlNormalizationError).message).not.toContain(
        ((error as PreviewUrlNormalizationError).cause as Error).message,
      );
      expect((error as PreviewUrlNormalizationError).message).not.toMatch(
        /user|password|access_token|secret|fragment/,
      );
    }
  });
});
