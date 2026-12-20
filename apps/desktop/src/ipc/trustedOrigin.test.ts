import { assert, describe, it } from "@effect/vitest";

import {
  isDesktopApplicationSchemeUrl,
  isDesktopApplicationUrl,
  isTrustedDesktopOriginUrl,
  isTrustedMainFrameSender,
  shouldBindMacPermissionPreload,
  shouldExposeDesktopPreloadApi,
} from "./trustedOrigin.ts";

describe("trustedOrigin", () => {
  it("matches exact desktop scheme, host, and port without falling for WHATWG opaque origins", () => {
    assert.isTrue(
      isTrustedDesktopOriginUrl({
        expectedOriginUrl: "t3code://app/",
        candidateUrl: "t3code://app/",
      }),
    );
    assert.isTrue(
      isTrustedDesktopOriginUrl({
        expectedOriginUrl: "t3code://app/",
        candidateUrl: "t3code://app/settings/connections?tab=ssh#top",
      }),
    );
    assert.isTrue(
      isTrustedDesktopOriginUrl({
        expectedOriginUrl: "t3code://app/",
        candidateUrl: "t3code://APP/threads",
      }),
    );
    assert.isTrue(
      isTrustedDesktopOriginUrl({
        expectedOriginUrl: "t3code-dev://app/",
        candidateUrl: "t3code-dev://app/chat",
      }),
    );

    for (const untrusted of [
      "",
      "not a url",
      "t3code-dev://app/",
      "t3code://evil/",
      "t3code://app:8080/",
      "t3code://user@app/",
      "t3code://:pass@app/",
      "t3code://evil\\@app/",
      "t3code://app\\@evil/",
      "t3code:app/",
      "file:///etc/passwd",
      "file://app/etc/passwd",
      "data:text/html,<p>untrusted</p>",
      "javascript:void(0)",
      "about:blank",
      "blob:t3code://app/1234",
      "https://app/",
      "https://example.com/",
    ]) {
      assert.isFalse(
        isTrustedDesktopOriginUrl({
          expectedOriginUrl: "t3code://app/",
          candidateUrl: untrusted,
        }),
        `expected ${JSON.stringify(untrusted)} to be rejected for t3code://app/`,
      );
    }
  });

  it("recognizes desktop application origins and internal schemes strictly", () => {
    assert.isTrue(isDesktopApplicationUrl("t3code://app/"));
    assert.isTrue(isDesktopApplicationUrl("t3code-dev://app/chat"));
    assert.isFalse(isDesktopApplicationUrl("t3code://evil/"));
    assert.isFalse(isDesktopApplicationUrl("file:///tmp/index.html"));
    assert.isFalse(isDesktopApplicationUrl("https://app.t3.codes/"));

    assert.isTrue(isDesktopApplicationSchemeUrl("t3code://app/"));
    assert.isTrue(isDesktopApplicationSchemeUrl("t3code-dev://other/"));
    assert.isFalse(isDesktopApplicationSchemeUrl("https://example.com/"));
    assert.isFalse(isDesktopApplicationSchemeUrl("about:blank"));
    assert.isFalse(isDesktopApplicationSchemeUrl(undefined));
  });

  it("validates sender webContents identity, mainFrame identity, liveness, and origin", () => {
    const frame = { url: "t3code://app/chat", isDestroyed: () => false };
    const webContents = {
      id: 7,
      mainFrame: frame,
      isDestroyed: () => false,
    };
    const window = {
      webContents,
      isDestroyed: () => false,
    };

    assert.isTrue(
      isTrustedMainFrameSender({
        event: { sender: webContents, senderFrame: frame },
        window,
        allowedOriginUrl: "t3code://app/",
      }),
    );

    // Cross-mode rejection: dev frame cannot call prod-registered handler.
    assert.isFalse(
      isTrustedMainFrameSender({
        event: { sender: webContents, senderFrame: frame },
        window,
        allowedOriginUrl: "t3code-dev://app/",
      }),
    );

    // Foreign webContents even with identical numeric id.
    assert.isFalse(
      isTrustedMainFrameSender({
        event: { sender: { id: 7 }, senderFrame: frame },
        window,
        allowedOriginUrl: "t3code://app/",
      }),
    );

    // Subframe with matching URL.
    assert.isFalse(
      isTrustedMainFrameSender({
        event: { sender: webContents, senderFrame: { url: "t3code://app/chat" } },
        window,
        allowedOriginUrl: "t3code://app/",
      }),
    );

    // Destroyed frame.
    const destroyedFrame = { url: "t3code://app/chat", isDestroyed: () => true };
    assert.isFalse(
      isTrustedMainFrameSender({
        event: { sender: webContents, senderFrame: destroyedFrame },
        window: {
          ...window,
          webContents: { ...webContents, mainFrame: destroyedFrame },
        },
        allowedOriginUrl: "t3code://app/",
      }),
    );

    // Untrusted frame URL on the main frame.
    const driftedFrame = { url: "file:///tmp/local.html", isDestroyed: () => false };
    assert.isFalse(
      isTrustedMainFrameSender({
        event: { sender: webContents, senderFrame: driftedFrame },
        window: {
          ...window,
          webContents: { ...webContents, mainFrame: driftedFrame },
        },
        allowedOriginUrl: "t3code://app/",
      }),
    );

    // Destroyed window / destroyed webContents.
    assert.isFalse(
      isTrustedMainFrameSender({
        event: { sender: webContents, senderFrame: frame },
        window: { ...window, isDestroyed: () => true },
        allowedOriginUrl: "t3code://app/",
      }),
    );
    assert.isFalse(
      isTrustedMainFrameSender({
        event: { sender: webContents, senderFrame: frame },
        window: {
          ...window,
          webContents: { ...webContents, isDestroyed: () => true },
        },
        allowedOriginUrl: "t3code://app/",
      }),
    );

    // First-load preload sync IPC: senderFrame.url can still be "" before DidCommitNavigation
    // arrives, while the main frame is actively loading the trusted applicationUrl.
    const initialFrame = { url: "", isDestroyed: () => false };
    const loadingWebContents = {
      id: 7,
      mainFrame: initialFrame,
      isDestroyed: () => false,
      isLoadingMainFrame: () => true,
      getURL: () => "t3code://app/",
    };
    assert.isTrue(
      isTrustedMainFrameSender({
        event: { sender: loadingWebContents, senderFrame: initialFrame },
        window: { webContents: loadingWebContents, isDestroyed: () => false },
        allowedOriginUrl: "t3code://app/",
      }),
    );
    // Reject cross-mode, non-loading, untrusted pending URL, or any non-empty untrusted frame URL.
    assert.isFalse(
      isTrustedMainFrameSender({
        event: { sender: loadingWebContents, senderFrame: initialFrame },
        window: { webContents: loadingWebContents, isDestroyed: () => false },
        allowedOriginUrl: "t3code-dev://app/",
      }),
    );
    const notLoadingWebContents = {
      ...loadingWebContents,
      isLoadingMainFrame: () => false,
    };
    assert.isFalse(
      isTrustedMainFrameSender({
        event: { sender: notLoadingWebContents, senderFrame: initialFrame },
        window: { webContents: notLoadingWebContents, isDestroyed: () => false },
        allowedOriginUrl: "t3code://app/",
      }),
    );
    const untrustedPendingWebContents = {
      ...loadingWebContents,
      getURL: () => "https://evil.example/",
    };
    assert.isFalse(
      isTrustedMainFrameSender({
        event: { sender: untrustedPendingWebContents, senderFrame: initialFrame },
        window: { webContents: untrustedPendingWebContents, isDestroyed: () => false },
        allowedOriginUrl: "t3code://app/",
      }),
    );
    // Non-empty frame URL (e.g. about:blank) never falls back to webContents.getURL().
    const aboutBlankFrame = { url: "about:blank", isDestroyed: () => false };
    const aboutBlankContents = {
      ...loadingWebContents,
      mainFrame: aboutBlankFrame,
    };
    assert.isFalse(
      isTrustedMainFrameSender({
        event: { sender: aboutBlankContents, senderFrame: aboutBlankFrame },
        window: { webContents: aboutBlankContents, isDestroyed: () => false },
        allowedOriginUrl: "t3code://app/",
      }),
    );
  });

  it("scopes desktop preload API exposure to isolated top-level desktop frames", () => {
    assert.isTrue(
      shouldExposeDesktopPreloadApi({
        contextIsolated: true,
        isMainFrame: true,
        hasWindow: true,
        isTopWindow: true,
        locationHref: "t3code://app/",
      }),
    );
    assert.isTrue(
      shouldExposeDesktopPreloadApi({
        contextIsolated: true,
        isMainFrame: true,
        hasWindow: true,
        isTopWindow: true,
        locationHref: "t3code-dev://app/settings",
      }),
    );
    // Offline preload bundle verifier executes in Node VM without a window global.
    assert.isTrue(
      shouldExposeDesktopPreloadApi({
        contextIsolated: true,
        isMainFrame: undefined,
        hasWindow: false,
      }),
    );

    assert.isFalse(
      shouldExposeDesktopPreloadApi({
        contextIsolated: false,
        isMainFrame: true,
        hasWindow: true,
        isTopWindow: true,
        locationHref: "t3code://app/",
      }),
    );
    assert.isFalse(
      shouldExposeDesktopPreloadApi({
        contextIsolated: true,
        isMainFrame: false,
        hasWindow: true,
        isTopWindow: true,
        locationHref: "t3code://app/",
      }),
    );
    assert.isFalse(
      shouldExposeDesktopPreloadApi({
        contextIsolated: true,
        isMainFrame: true,
        hasWindow: true,
        isTopWindow: false,
        locationHref: "t3code://app/",
      }),
    );
    for (const locationHref of [
      "https://example.com/",
      "file:///tmp/page.html",
      "data:text/html,hi",
      "about:blank",
      "t3code://evil/",
    ]) {
      assert.isFalse(
        shouldExposeDesktopPreloadApi({
          contextIsolated: true,
          isMainFrame: true,
          hasWindow: true,
          isTopWindow: true,
          locationHref,
        }),
      );
    }
  });

  it("scopes mac permission helper preload to isolated top-level HTML data frames", () => {
    assert.isTrue(
      shouldBindMacPermissionPreload({
        contextIsolated: true,
        isMainFrame: true,
        isTopWindow: true,
        locationHref: "data:text/html;charset=utf-8,%3Chtml%3E",
      }),
    );
    assert.isFalse(
      shouldBindMacPermissionPreload({
        contextIsolated: false,
        isMainFrame: true,
        isTopWindow: true,
        locationHref: "data:text/html;charset=utf-8,%3Chtml%3E",
      }),
    );
    assert.isFalse(
      shouldBindMacPermissionPreload({
        contextIsolated: true,
        isMainFrame: false,
        isTopWindow: true,
        locationHref: "data:text/html;charset=utf-8,%3Chtml%3E",
      }),
    );
    assert.isFalse(
      shouldBindMacPermissionPreload({
        contextIsolated: true,
        isMainFrame: true,
        isTopWindow: false,
        locationHref: "data:text/html;charset=utf-8,%3Chtml%3E",
      }),
    );
    assert.isFalse(
      shouldBindMacPermissionPreload({
        contextIsolated: true,
        isMainFrame: true,
        isTopWindow: true,
        locationHref: "https://example.com/",
      }),
    );
  });
});
