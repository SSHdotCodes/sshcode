import * as NodeVM from "node:vm";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  buildStreamWebViewSecurityProps,
  isAllowedStreamBridgeSourceUrl,
  isAuthorizedStreamActionUrl,
  parseStreamAccessOrigins,
  shouldStartStreamWebViewLoad,
  streamWebViewBaseUrl,
} from "../../lib/streamWebViewSecurity";
import { previewStreamDocument, previewStreamMessage } from "./preview-stream-document";

describe("preview stream document security", () => {
  it("pins CSP connect-src and img-src to the authorized environment origin", () => {
    const configuration = JSON.stringify({
      access: {
        httpBase: "https://mac.tailnet.ts.net/api/preview-stream",
        wsBase: "wss://mac.tailnet.ts.net/api/preview-stream",
        query: { wsTicket: "synthetic-ticket" },
        credentials: false,
      },
      threadId: "thread-1",
      tabId: "tab-1",
      interactive: true,
      background: "#000",
    });
    const html = previewStreamDocument(configuration, "var T3PreviewStream={start(){}};");

    expect(html).toContain(
      `content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data: blob: https://mac.tailnet.ts.net; media-src blob: mediastream:; connect-src https://mac.tailnet.ts.net wss://mac.tailnet.ts.net; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"`,
    );
  });

  it("locks CSP network access to 'none' when access URLs are invalid or mismatched", () => {
    const mismatched = JSON.stringify({
      access: {
        httpBase: "https://mac.tailnet.ts.net/api/preview-stream",
        wsBase: "wss://attacker.example/api/preview-stream",
        query: {},
        credentials: false,
      },
    });
    const html = previewStreamDocument(mismatched, "var T3PreviewStream={start(){}};");

    const cspMeta = html.match(
      /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/,
    )?.[1];
    expect(cspMeta).toContain("connect-src 'none'");
    expect(cspMeta).not.toContain("attacker.example");
  });

  it("escapes script-breaking characters in serialized configuration", () => {
    const tabId = "</script><script>alert(1)</script>\u2028\u2029";
    const configuration = JSON.stringify({ tabId });
    const html = previewStreamDocument(
      configuration,
      "var T3PreviewStream={start(input){return input}};",
    );
    const script = html.match(/<script>([\s\S]*)<\/script>/)?.[1];
    expect(html.match(/<script>/g)).toHaveLength(1);
    const input: unknown = NodeVM.runInNewContext(script!, { window: { addEventListener() {} } });
    expect(input).toEqual({ tabId });
  });

  it("reports bootstrap failures to the native bridge", () => {
    const postMessage = vi.fn();
    const html = previewStreamDocument(
      "{}",
      'var T3PreviewStream={start(){throw new Error("boom")}};',
    );
    NodeVM.runInNewContext(html.match(/<script>([\s\S]*)<\/script>/)![1]!, {
      window: { addEventListener() {}, ReactNativeWebView: { postMessage } },
    });
    expect(JSON.parse(postMessage.mock.calls[0]![0] as string)).toEqual({
      type: "status",
      status: "error",
      detail: "Browser viewer stopped unexpectedly.",
    });
  });
});

describe("preview stream bridge validation", () => {
  it("accepts valid bridge messages", () => {
    expect(
      previewStreamMessage(
        JSON.stringify({
          type: "download",
          fileName: "report.pdf",
          sizeBytes: 128,
          url: "https://mac.tailnet.ts.net/api/preview-stream/download?id=1",
        }),
      ),
    ).toEqual({
      type: "download",
      fileName: "report.pdf",
      sizeBytes: 128,
      url: "https://mac.tailnet.ts.net/api/preview-stream/download?id=1",
    });
    expect(
      previewStreamMessage(
        JSON.stringify({
          type: "fileChooser",
          chooser: {
            multiple: true,
            accept: "image/*",
            uploadUrl: "https://mac.tailnet.ts.net/api/preview-stream/upload?chooser=1",
            credentials: false,
          },
        }),
      ),
    ).toMatchObject({
      type: "fileChooser",
      chooser: { multiple: true, credentials: false },
    });
    expect(previewStreamMessage(JSON.stringify({ type: "fileChooser", chooser: null }))).toEqual({
      type: "fileChooser",
      chooser: null,
    });
    expect(
      previewStreamMessage(
        JSON.stringify({
          type: "control",
          canOperate: true,
          controller: "you",
          generation: 1,
          dialog: null,
        }),
      ),
    ).toMatchObject({ type: "control", controller: "you" });
    expect(
      previewStreamMessage(JSON.stringify({ type: "popup", tabId: "tab-2", other: 1 })),
    ).toEqual({ type: "popup", tabId: "tab-2" });
  });

  it.each([
    "not json",
    "null",
    "{}",
    '{"type":"unknown"}',
    '{"type":"popup"}',
    '{"type":"clipboard","text":42}',
    '{"type":"download","fileName":"   ","sizeBytes":10,"url":"https://mac.tailnet.ts.net/api/preview-stream/download"}',
    '{"type":"download","fileName":"a.txt","sizeBytes":-1,"url":"https://mac.tailnet.ts.net/api/preview-stream/download"}',
    '{"type":"fileChooser","chooser":{"multiple":"yes","accept":"","uploadUrl":"https://x","credentials":false}}',
    '{"type":"hostSetup","need":"evil","command":"echo hi"}',
    '{"type":"viewport","width":0,"height":100}',
    '{"type":"control","canOperate":true,"controller":"attacker","generation":1,"dialog":null}',
    '{"type":"control","canOperate":true,"controller":"you","generation":1,"dialog":{"type":"prompt","dialogId":7,"message":"Next?","defaultValue":""}}',
    '{"type":"status","status":"streaming","detail":123}',
    '{"type":"pictureInPicture","supported":true,"active":"no"}',
  ])("rejects malformed bridge payload: %s", (payload) => {
    expect(previewStreamMessage(payload)).toBeNull();
  });
});

describe("stream WebView origin and action URL checks", () => {
  const httpBase = "https://mac.tailnet.ts.net/api/preview-stream";

  it("accepts matching HTTP/WS access on Tailscale, relay, and LAN hosts", () => {
    expect(
      parseStreamAccessOrigins({
        httpBase: "https://mac.tailnet.ts.net/api/preview-stream",
        wsBase: "wss://mac.tailnet.ts.net/api/preview-stream",
      }),
    ).toMatchObject({
      httpOrigin: "https://mac.tailnet.ts.net",
      wsOrigin: "wss://mac.tailnet.ts.net",
      isSecure: true,
    });
    expect(
      parseStreamAccessOrigins({
        httpBase: "http://192.168.1.20:3773/api/device-hub",
        wsBase: "ws://192.168.1.20:3773/api/device-hub",
      }),
    ).toMatchObject({
      httpOrigin: "http://192.168.1.20:3773",
      wsOrigin: "ws://192.168.1.20:3773",
      isSecure: false,
    });
  });

  it("rejects mismatched hosts, scheme downgrades, credentials, or query strings in access bases", () => {
    expect(
      parseStreamAccessOrigins({
        httpBase: "https://mac.tailnet.ts.net/api/preview-stream",
        wsBase: "ws://mac.tailnet.ts.net/api/preview-stream",
      }),
    ).toBeNull();
    expect(
      parseStreamAccessOrigins({
        httpBase: "https://mac.tailnet.ts.net/api/preview-stream",
        wsBase: "wss://other.example/api/preview-stream",
      }),
    ).toBeNull();
    expect(
      parseStreamAccessOrigins({
        httpBase: "https://user:pass@mac.tailnet.ts.net/api/preview-stream",
        wsBase: "wss://user:pass@mac.tailnet.ts.net/api/preview-stream",
      }),
    ).toBeNull();
    expect(
      parseStreamAccessOrigins({
        httpBase: "javascript://mac.tailnet.ts.net/api/preview-stream",
        wsBase: "wss://mac.tailnet.ts.net/api/preview-stream",
      }),
    ).toBeNull();
  });

  it("allows only exact same-origin /upload and /download stream endpoints", () => {
    expect(
      isAuthorizedStreamActionUrl(
        `${httpBase}/upload?threadId=t1&tabId=tab1&chooser=c1&wsTicket=synthetic`,
        httpBase,
        "upload",
      ),
    ).toBe(true);
    expect(
      isAuthorizedStreamActionUrl(
        `${httpBase}/download?threadId=t1&tabId=tab1&id=d1&wsTicket=synthetic`,
        httpBase,
        "download",
      ),
    ).toBe(true);

    // Cross-origin, scheme downgrade, traversal, wrong action, file://, and embedded creds fail.
    expect(
      isAuthorizedStreamActionUrl(
        "https://attacker.example/api/preview-stream/upload",
        httpBase,
        "upload",
      ),
    ).toBe(false);
    expect(
      isAuthorizedStreamActionUrl(
        "http://mac.tailnet.ts.net/api/preview-stream/upload",
        httpBase,
        "upload",
      ),
    ).toBe(false);
    expect(isAuthorizedStreamActionUrl(`${httpBase}/../other/upload`, httpBase, "upload")).toBe(
      false,
    );
    expect(isAuthorizedStreamActionUrl(`${httpBase}/download`, httpBase, "upload")).toBe(false);
    expect(isAuthorizedStreamActionUrl("file:///etc/passwd", httpBase, "download")).toBe(false);
    expect(
      isAuthorizedStreamActionUrl(
        "https://user@mac.tailnet.ts.net/api/preview-stream/download",
        httpBase,
        "download",
      ),
    ).toBe(false);
  });

  it("checks bridge event source URL against the bundled document base URL", () => {
    expect(isAllowedStreamBridgeSourceUrl("https://localhost/", "https://localhost/")).toBe(true);
    expect(isAllowedStreamBridgeSourceUrl("about:blank", "file:///")).toBe(true);
    expect(isAllowedStreamBridgeSourceUrl(undefined, "file:///")).toBe(true);
    expect(isAllowedStreamBridgeSourceUrl("https://attacker.example/", "https://localhost/")).toBe(
      false,
    );
  });

  it("configures iOS stream WebViews with wildcard originWhitelist, deny-by-default navigation, and non-credentialed incognito", () => {
    const origins = parseStreamAccessOrigins({
      httpBase: "https://mac.tailnet.ts.net/api/preview-stream",
      wsBase: "wss://mac.tailnet.ts.net/api/preview-stream",
    })!;
    const baseUrl = streamWebViewBaseUrl("ios");
    expect(baseUrl).toBe("file:///");

    const props = buildStreamWebViewSecurityProps({
      platform: "ios",
      baseUrl,
      origins,
      credentials: false,
    });
    // Wildcard originWhitelist avoids RNWebView's iOS `file:///` extractOrigin mismatch and
    // prevents RNWebView from passing denied URLs to Linking.openURL.
    expect(props.originWhitelist).toEqual(["*"]);
    expect(props.mixedContentMode).toBe("never");
    expect(props.allowFileAccess).toBe(false);
    expect(props.allowFileAccessFromFileURLs).toBe(false);
    expect(props.allowUniversalAccessFromFileURLs).toBe(true);
    expect(props.incognito).toBe(true);
    expect(props.javaScriptCanOpenWindowsAutomatically).toBe(false);
    expect(props.setSupportMultipleWindows).toBe(false);

    // Deny-by-default callback accepts ONLY exact bootstrap URL and about:blank.
    expect(props.onShouldStartLoadWithRequest({ url: "file:///" })).toBe(true);
    expect(props.onShouldStartLoadWithRequest({ url: "about:blank" })).toBe(true);
    for (const blocked of [
      "file://",
      "file:///etc/passwd",
      "https://localhost/",
      "https://mac.tailnet.ts.net/",
      "https://attacker.example/",
      "javascript:alert(1)",
      "com.t3tools.t3code://pair",
      "tel:+15555550100",
    ]) {
      expect(props.onShouldStartLoadWithRequest({ url: blocked })).toBe(false);
      expect(shouldStartStreamWebViewLoad(blocked, baseUrl)).toBe(false);
    }

    const credentialedIos = buildStreamWebViewSecurityProps({
      platform: "ios",
      baseUrl,
      origins,
      credentials: true,
    });
    expect(credentialedIos.incognito).toBe(false);
  });

  it("keeps Android stream WebViews non-incognito to preserve cookies in other WebViews", () => {
    const insecureLanOrigins = parseStreamAccessOrigins({
      httpBase: "http://192.168.1.20:3773/api/device-hub",
      wsBase: "ws://192.168.1.20:3773/api/device-hub",
    })!;
    const baseUrl = streamWebViewBaseUrl("android");
    expect(baseUrl).toBe("https://localhost/");

    const props = buildStreamWebViewSecurityProps({
      platform: "android",
      baseUrl,
      origins: insecureLanOrigins,
      credentials: false,
    });
    expect(props.originWhitelist).toEqual(["*"]);
    expect(props.mixedContentMode).toBe("always");
    expect(props.allowUniversalAccessFromFileURLs).toBe(false);
    // Android setIncognito(true) clears global CookieManager cookies across all WebViews.
    expect(props.incognito).toBe(false);
    expect(props.onShouldStartLoadWithRequest({ url: "https://localhost/" })).toBe(true);
    expect(props.onShouldStartLoadWithRequest({ url: "about:blank" })).toBe(true);
    expect(props.onShouldStartLoadWithRequest({ url: "https://localhost/other" })).toBe(false);
    expect(props.onShouldStartLoadWithRequest({ url: "file:///" })).toBe(false);
    expect(props.onShouldStartLoadWithRequest({ url: "https://attacker.example/" })).toBe(false);
  });
});
