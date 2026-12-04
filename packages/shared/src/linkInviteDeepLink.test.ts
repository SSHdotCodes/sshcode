import { describe, expect, it } from "vite-plus/test";

import {
  buildRemoteLinkInviteDeepLink,
  isRemoteLinkInviteDeepLink,
  parseRemoteLinkInviteDeepLink,
  redactRemoteLinkInviteUrl,
} from "./linkInviteDeepLink.ts";

describe("linkInviteDeepLink", () => {
  it("builds and round-trips canonical deep links with the secret strictly in the fragment", () => {
    const invite = "https://Share.Example.Test:443/link#v=1&s=ABCDEFGHJKLM";
    const deep = buildRemoteLinkInviteDeepLink(invite);
    expect(deep).toBe("sshcode://link/share.example.test#v=1&s=ABCDEFGHJKLM");
    expect(deep?.includes("?")).toBe(false);

    expect(isRemoteLinkInviteDeepLink(deep!)).toBe(true);
    expect(isRemoteLinkInviteDeepLink(invite)).toBe(false);

    const parsed = parseRemoteLinkInviteDeepLink(deep!);
    expect(parsed).toEqual({
      inviteUrl: "https://share.example.test/link#v=1&s=ABCDEFGHJKLM",
      origin: "https://share.example.test",
      host: "share.example.test",
      hostHeader: "share.example.test",
      version: 1,
      secret: "ABCDEFGHJKLM",
    });

    const parsedDirect = parseRemoteLinkInviteDeepLink(invite);
    expect(parsedDirect).toEqual(parsed);
  });

  it("supports dev and preview schemes and IPv6 hosts", () => {
    expect(
      parseRemoteLinkInviteDeepLink("sshcode-dev://link/box.example.dev#v=1&s=SECRET123"),
    ).toMatchObject({
      inviteUrl: "https://box.example.dev/link#v=1&s=SECRET123",
      host: "box.example.dev",
      secret: "SECRET123",
    });
    expect(
      parseRemoteLinkInviteDeepLink("sshcode-preview://link/%5B2001:db8::1%5D#v=1&s=SECRET123"),
    ).toMatchObject({
      inviteUrl: "https://[2001:db8::1]/link#v=1&s=SECRET123",
      host: "2001:db8::1",
      hostHeader: "[2001:db8::1]",
    });
    expect(
      buildRemoteLinkInviteDeepLink("https://box.example.dev/link#v=1&s=SECRET123", "sshcode-dev"),
    ).toBe("sshcode-dev://link/box.example.dev#v=1&s=SECRET123");
  });

  it.each([
    // Secret in query string must always be rejected.
    "sshcode://link/box.example.dev?v=1&s=SECRET",
    "sshcode://link/box.example.dev?s=SECRET#v=1&s=SECRET",
    "https://box.example.dev/link?s=SECRET#v=1&s=SECRET",
    // Missing or malformed fragment.
    "sshcode://link/box.example.dev",
    "sshcode://link/box.example.dev#",
    "sshcode://link/box.example.dev#v=2&s=SECRET",
    "sshcode://link/box.example.dev#v=1&s=",
    "sshcode://link/box.example.dev#v=1&s=SECRET&extra=1",
    "sshcode://link/box.example.dev#v=1&s=bad%20space",
    // Bad schemes, routes, ports, userinfo, or extra path segments.
    "http://box.example.dev/link#v=1&s=SECRET",
    "javascript://link/box.example.dev#v=1&s=SECRET",
    "evil://link/box.example.dev#v=1&s=SECRET",
    "sshcode://app/box.example.dev#v=1&s=SECRET",
    "sshcode://new?prompt=hi#v=1&s=SECRET",
    "sshcode://threads/env-1/t-1#v=1&s=SECRET",
    "sshcode://link/box.example.dev:8443#v=1&s=SECRET",
    "sshcode://link/user@box.example.dev#v=1&s=SECRET",
    "sshcode://user@link/box.example.dev#v=1&s=SECRET",
    "sshcode://link/box.example.dev/extra#v=1&s=SECRET",
    "https://box.example.dev/link/#v=1&s=SECRET",
    "https://box.example.dev:8443/link#v=1&s=SECRET",
    "https://user@box.example.dev/link#v=1&s=SECRET",
    `sshcode://link/box.example.dev#v=1&s=${"a".repeat(513)}`,
  ])("rejects unsafe or invalid deep link: %s", (bad) => {
    expect(parseRemoteLinkInviteDeepLink(bad)).toBeNull();
    expect(isRemoteLinkInviteDeepLink(bad)).toBe(false);
  });

  it("redacts fragments without dropping host context", () => {
    expect(redactRemoteLinkInviteUrl("sshcode://link/box.example.dev#v=1&s=SUPERSECRET")).toBe(
      "sshcode://link/box.example.dev#<redacted>",
    );
    expect(redactRemoteLinkInviteUrl("https://box.example.dev/link")).toBe(
      "https://box.example.dev/link",
    );
  });
});
