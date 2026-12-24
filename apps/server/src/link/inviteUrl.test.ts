import { describe, expect, it } from "vite-plus/test";

import { parseLinkInviteUrl, parseLinkOrigin } from "./inviteUrl.ts";

describe("parseLinkOrigin", () => {
  it("parses a valid https origin", () => {
    const result = parseLinkOrigin("https://example.com");
    expect(result).toEqual({
      origin: "https://example.com",
      host: "example.com",
      hostHeader: "example.com",
    });
  });

  it("parses origin with trailing slash", () => {
    const result = parseLinkOrigin("https://example.com/");
    expect(result).toEqual({
      origin: "https://example.com",
      host: "example.com",
      hostHeader: "example.com",
    });
  });

  it("lowercases the hostname", () => {
    const result = parseLinkOrigin("https://EXAMPLE.COM");
    expect(result?.hostHeader).toBe("example.com");
    expect(result?.host).toBe("example.com");
    expect(result?.origin).toBe("https://example.com");
  });

  it("handles IPv4 addresses", () => {
    const result = parseLinkOrigin("https://192.168.1.1");
    expect(result?.host).toBe("192.168.1.1");
    expect(result?.hostHeader).toBe("192.168.1.1");
  });

  it("handles IPv6 addresses with brackets", () => {
    const result = parseLinkOrigin("https://[::1]");
    expect(result?.host).toBe("::1");
    expect(result?.hostHeader).toBe("[::1]");
    expect(result?.origin).toBe("https://[::1]");
  });

  it("handles IPv6 addresses with port 443", () => {
    const result = parseLinkOrigin("https://[::1]:443");
    expect(result?.host).toBe("::1");
    expect(result?.hostHeader).toBe("[::1]");
  });

  it("rejects http scheme", () => {
    expect(parseLinkOrigin("http://example.com")).toBeUndefined();
  });

  it("rejects non-443 ports", () => {
    expect(parseLinkOrigin("https://example.com:8080")).toBeUndefined();
    expect(parseLinkOrigin("https://example.com:443")).toBeDefined();
  });

  it("rejects userinfo", () => {
    expect(parseLinkOrigin("https://user@example.com")).toBeUndefined();
    expect(parseLinkOrigin("https://user:pass@example.com")).toBeUndefined();
  });

  it("rejects paths", () => {
    expect(parseLinkOrigin("https://example.com/path")).toBeUndefined();
    expect(parseLinkOrigin("https://example.com/path?query")).toBeUndefined();
    expect(parseLinkOrigin("https://example.com#fragment")).toBeUndefined();
  });

  it("rejects empty string", () => {
    expect(parseLinkOrigin("")).toBeUndefined();
  });

  it("rejects strings with control characters", () => {
    expect(parseLinkOrigin("https://example.com\x00")).toBeUndefined();
    expect(parseLinkOrigin("https://example.com\x1f")).toBeUndefined();
  });

  it("rejects URLs with backslashes in authority", () => {
    expect(parseLinkOrigin("https://example\\com")).toBeUndefined();
  });

  it("trims whitespace", () => {
    const result = parseLinkOrigin("  https://example.com  ");
    expect(result?.host).toBe("example.com");
  });

  it("rejects malformed URLs", () => {
    expect(parseLinkOrigin("not-a-url")).toBeUndefined();
    expect(parseLinkOrigin("https://")).toBeUndefined();
    expect(parseLinkOrigin("ftp://example.com")).toBeUndefined();
  });
});

describe("parseLinkInviteUrl", () => {
  it("parses a valid invite URL", () => {
    const result = parseLinkInviteUrl("https://example.com/link#v=1&s=secret123");
    expect(result).toEqual({
      origin: "https://example.com",
      host: "example.com",
      hostHeader: "example.com",
      version: 1,
      secret: "secret123",
    });
  });

  it("rejects invite URL with URL-encoded whitespace in secret", () => {
    // %20 decodes to a space, which is rejected by SECRET_WHITESPACE_RE
    expect(parseLinkInviteUrl("https://example.com/link#v=1&s=my%20secret")).toBeUndefined();
  });

  it("rejects URLs without fragment", () => {
    expect(parseLinkInviteUrl("https://example.com/link")).toBeUndefined();
  });

  it("rejects URLs with wrong path", () => {
    expect(parseLinkInviteUrl("https://example.com/other#v=1&s=secret")).toBeUndefined();
    expect(parseLinkInviteUrl("https://example.com/link/extra#v=1&s=secret")).toBeUndefined();
    expect(parseLinkInviteUrl("https://example.com/link/?v=1&s=secret")).toBeUndefined();
  });

  it("rejects URLs with query string", () => {
    expect(parseLinkInviteUrl("https://example.com/link?foo=bar#v=1&s=secret")).toBeUndefined();
  });

  it("rejects missing version", () => {
    expect(parseLinkInviteUrl("https://example.com/link#s=secret")).toBeUndefined();
  });

  it("rejects wrong version", () => {
    expect(parseLinkInviteUrl("https://example.com/link#v=2&s=secret")).toBeUndefined();
  });

  it("rejects missing secret", () => {
    expect(parseLinkInviteUrl("https://example.com/link#v=1")).toBeUndefined();
  });

  it("rejects empty secret", () => {
    expect(parseLinkInviteUrl("https://example.com/link#v=1&s=")).toBeUndefined();
  });

  it("rejects secret with whitespace", () => {
    expect(parseLinkInviteUrl("https://example.com/link#v=1&s=my secret")).toBeUndefined();
    expect(parseLinkInviteUrl("https://example.com/link#v=1&s=my%20secret")).toBeUndefined();
    expect(parseLinkInviteUrl("https://example.com/link#v=1&s=my%09secret")).toBeUndefined();
  });

  it("rejects secret with control characters", () => {
    expect(parseLinkInviteUrl("https://example.com/link#v=1&s=secret\x00")).toBeUndefined();
  });

  it("rejects secret exceeding max length (512)", () => {
    const longSecret = "a".repeat(513);
    expect(parseLinkInviteUrl(`https://example.com/link#v=1&s=${longSecret}`)).toBeUndefined();
    const maxSecret = "a".repeat(512);
    expect(parseLinkInviteUrl(`https://example.com/link#v=1&s=${maxSecret}`)).toBeDefined();
  });

  it("rejects duplicate version parameter", () => {
    expect(parseLinkInviteUrl("https://example.com/link#v=1&v=1&s=secret")).toBeUndefined();
  });

  it("rejects duplicate secret parameter", () => {
    expect(parseLinkInviteUrl("https://example.com/link#v=1&s=a&s=b")).toBeUndefined();
  });

  it("rejects unknown fragment parameters", () => {
    expect(parseLinkInviteUrl("https://example.com/link#v=1&s=secret&x=1")).toBeUndefined();
  });

  it("rejects fragment parts without equals sign", () => {
    expect(parseLinkInviteUrl("https://example.com/link#v=1&s&secret")).toBeUndefined();
  });

  it("handles IPv6 in invite URL", () => {
    const result = parseLinkInviteUrl("https://[::1]/link#v=1&s=secret");
    expect(result?.host).toBe("::1");
    expect(result?.hostHeader).toBe("[::1]");
  });

  it("rejects http scheme in invite URL", () => {
    expect(parseLinkInviteUrl("http://example.com/link#v=1&s=secret")).toBeUndefined();
  });

  it("rejects non-443 port in invite URL", () => {
    expect(parseLinkInviteUrl("https://example.com:8080/link#v=1&s=secret")).toBeUndefined();
  });

  it("rejects userinfo in invite URL", () => {
    expect(parseLinkInviteUrl("https://user@example.com/link#v=1&s=secret")).toBeUndefined();
  });

  it("handles parameter order variations", () => {
    const result1 = parseLinkInviteUrl("https://example.com/link#s=secret&v=1");
    expect(result1?.secret).toBe("secret");
    expect(result1?.version).toBe(1);

    const result2 = parseLinkInviteUrl("https://example.com/link#v=1&s=secret");
    expect(result2?.secret).toBe("secret");
    expect(result2?.version).toBe(1);
  });

  it("handles unicode in secret", () => {
    const result = parseLinkInviteUrl("https://example.com/link#v=1&s=秘密キー");
    expect(result?.secret).toBe("秘密キー");
  });

  it("handles unicode in secret with URL encoding", () => {
    const result = parseLinkInviteUrl(
      "https://example.com/link#v=1&s=%E7%A7%98%E5%AF%86%E3%82%AD%E3%83%BC",
    );
    expect(result?.secret).toBe("秘密キー");
  });

  it("rejects malformed percent-encoding in secret", () => {
    expect(parseLinkInviteUrl("https://example.com/link#v=1&s=%ZZ")).toBeUndefined();
    expect(parseLinkInviteUrl("https://example.com/link#v=1&s=%")).toBeUndefined();
  });
});
