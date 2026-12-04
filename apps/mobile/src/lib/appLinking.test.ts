import { createPendingRemoteLinkInviteStore } from "@t3tools/client-runtime/thread-links";
import { describe, expect, it } from "vite-plus/test";

import { isRemoteLinkInviteAppLink, shouldHandleAppLink, takeAppLink } from "./appLinking";

describe("shouldHandleAppLink", () => {
  it.each(["sshcode://", "sshcode:///", "sshcode-dev://", "sshcode-preview://"])(
    "ignores scheme-only URL %s",
    (url) => {
      expect(shouldHandleAppLink(url)).toBe(false);
    },
  );

  it.each([
    "sshcode://threads/env-1/thread-1",
    "sshcode://pair?pairingUrl=x",
    "sshcode-dev://settings/usage?tab=limits",
  ])("handles path-bearing URL %s", (url) => {
    expect(shouldHandleAppLink(url)).toBe(true);
  });

  it.each(["sshcode://expo-development-client/?url=x", "sshcode://expo-sharing/anything"])(
    "ignores lifecycle URL %s",
    (url) => {
      expect(shouldHandleAppLink(url)).toBe(false);
    },
  );

  it.each([
    "sshcode://link/mac.example.ts.net#v=1&s=SECRET123",
    "sshcode-dev://link/mac.example.ts.net#v=1&s=SECRET123",
    "sshcode-preview://link/mac.example.ts.net#v=1&s=SECRET123",
    "SSHCODE://LINK/mac.example.ts.net#v=1&s=SECRET123",
    "com.t3tools.sshcode://link/mac.example.ts.net#v=1&s=SECRET123",
    // Malformed invites still carry a secret, so they stay out of navigation too.
    "sshcode://link/mac.example.ts.net:8443#v=1&s=SECRET123",
    "sshcode://link#v=1&s=SECRET123",
  ])("keeps the invite link %s out of navigation", (url) => {
    expect(isRemoteLinkInviteAppLink(url)).toBe(true);
    expect(shouldHandleAppLink(url)).toBe(false);
  });

  it.each(["sshcode://linked-chats", "sshcode://threads/env-1/link", "https://example.com/link"])(
    "does not mistake %s for an invite",
    (url) => {
      expect(isRemoteLinkInviteAppLink(url)).toBe(false);
    },
  );
});

describe("takeAppLink", () => {
  const storeAt = () => createPendingRemoteLinkInviteStore({ now: () => 1_000, ttlMs: 60_000 });

  it("hands an invite to the invite store and gives navigation nothing", () => {
    const store = storeAt();
    expect(takeAppLink("sshcode://link/mac.example.ts.net#v=1&s=SECRET123", store)).toBeNull();
    expect(store.get()).toMatchObject({
      host: "mac.example.ts.net",
      inviteUrl: "https://mac.example.ts.net/link#v=1&s=SECRET123",
    });
    store.clear();
  });

  it("drops a malformed invite without reaching navigation or the store", () => {
    const store = storeAt();
    expect(takeAppLink("sshcode://link/mac.example.ts.net:8443#v=1&s=SECRET123", store)).toBeNull();
    expect(store.get()).toBeNull();
  });

  it("passes other app links to navigation and leaves the store alone", () => {
    const store = storeAt();
    expect(takeAppLink("sshcode://threads/env-1/thread-1", store)).toBe(
      "sshcode://threads/env-1/thread-1",
    );
    expect(takeAppLink("sshcode-dev://", store)).toBeNull();
    expect(takeAppLink(null, store)).toBeNull();
    expect(store.get()).toBeNull();
  });
});
