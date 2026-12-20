import { describe, expect, it } from "vite-plus/test";

import {
  buildAutocorrectHostWebViewSecurityProps,
  isAutocorrectHostPageUrl,
} from "./hostWebViewSecurity";

const hostPage = "http://192.168.1.20:3773/autocorrect-host.html";

describe("isAutocorrectHostPageUrl", () => {
  it("accepts the host page, however its address is spelled", () => {
    for (const url of [
      hostPage,
      "HTTP://192.168.1.20:3773/autocorrect-host.html",
      `${hostPage}#model`,
    ])
      expect(isAutocorrectHostPageUrl(url, hostPage)).toBe(true);
    expect(
      isAutocorrectHostPageUrl(
        "https://mac.tail1234.ts.net/autocorrect-host.html",
        "https://mac.tail1234.ts.net:443/autocorrect-host.html",
      ),
    ).toBe(true);
  });

  it("refuses every other address, including ones that share the page's prefix", () => {
    for (const url of [
      undefined,
      "",
      "about:blank",
      "http://192.168.1.20:37731/autocorrect-host.html",
      "http://192.168.1.20:3773@evil.example/autocorrect-host.html",
      "http://user:secret@192.168.1.20:3773/autocorrect-host.html",
      "http://192.168.1.20.evil.example:3773/autocorrect-host.html",
      "https://192.168.1.20:3773/autocorrect-host.html",
      "http://192.168.1.20:3773/",
      "http://192.168.1.20:3773/autocorrect-host.html/../index.html",
      "http://192.168.1.21:3773/autocorrect-host.html",
      "file:///autocorrect-host.html",
      "javascript:alert(1)",
      "data:text/html,<script>1</script>",
      "sshcode://autocorrect-host.html",
      "not a url",
    ])
      expect(isAutocorrectHostPageUrl(url, hostPage)).toBe(false);
  });
});

describe("buildAutocorrectHostWebViewSecurityProps", () => {
  it("lets only the host page load and reports when the page itself tries to leave", () => {
    let left = 0;
    const props = buildAutocorrectHostWebViewSecurityProps({
      hostPageUrl: hostPage,
      onLeftHostPage: () => left++,
    });
    expect(props.onShouldStartLoadWithRequest({ url: hostPage, isTopFrame: true })).toBe(true);
    expect(left).toBe(0);
    // A frame inside the page is refused quietly; the page keeps working.
    expect(
      props.onShouldStartLoadWithRequest({ url: "https://evil.example/", isTopFrame: false }),
    ).toBe(false);
    expect(left).toBe(0);
    expect(
      props.onShouldStartLoadWithRequest({ url: "https://evil.example/", isTopFrame: true }),
    ).toBe(false);
    expect(props.onShouldStartLoadWithRequest({ url: "tel:+15550100" })).toBe(false);
    expect(left).toBe(2);
    // Every address reaches the decision above; none is handed to another app.
    expect(props.originWhitelist).toEqual(["*"]);
  });
});
