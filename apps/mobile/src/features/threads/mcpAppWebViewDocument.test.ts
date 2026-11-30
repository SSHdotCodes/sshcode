// @vitest-environment jsdom
import * as NodeVM from "node:vm";
import { expect, it, vi } from "vite-plus/test";
import { mcpAppWebViewDocument } from "./mcpAppWebViewDocument";

function load(source: { uri: string } | { html: string }) {
  const mounts = new DOMParser().parseFromString(
    mcpAppWebViewDocument(source, "", "fixture-secret"),
    "text/html",
  );
  const frame = mounts.querySelector("iframe")!;
  const relay = vi.fn();
  const messages = vi.fn();
  const win = { ReactNativeWebView: { postMessage: relay }, addEventListener: messages };
  NodeVM.runInNewContext(mounts.scripts[0]!.textContent!, { document: mounts, window: win });
  return { frame, relay, messages };
}

it("keeps encrypted MCP bytes inside opaque srcdoc even when the capture contains a closing script", () => {
  const html =
    '<h1>fixture</h1><script>window.parent.postMessage({jsonrpc:"2.0",method:"ui/initialize"}, "*")</script>';
  const { frame } = load({ html });
  expect(frame.hasAttribute("src")).toBe(false);
  expect(frame.srcdoc).toContain(html);
  expect(
    frame.sandbox?.contains("allow-same-origin") ??
      frame.getAttribute("sandbox")!.includes("allow-same-origin"),
  ).toBe(false);
  expect(frame.srcdoc).toContain("securitypolicyviolation");
});

it("relays only the captured frame and retires the bridge after the app navigates", () => {
  const { frame, relay, messages } = load({ html: "<p>app</p>" });
  const message = messages.mock.calls.find(([type]) => type === "message")![1];
  const data = { jsonrpc: "2.0", method: "ui/initialize" };
  message({ source: {}, data });
  expect(relay).not.toHaveBeenCalled();
  message({ source: frame.contentWindow, data });
  expect(JSON.parse(relay.mock.calls[0]![0])).toEqual({ secret: "fixture-secret", message: data });
  frame.dispatchEvent(new Event("load"));
  frame.dispatchEvent(new Event("load"));
  message({ source: frame.contentWindow, data });
  expect(relay).toHaveBeenCalledTimes(2);
});

it("keeps an ordinary MCP connection on its original frame URL", () => {
  const uri = "https://server.example/api/assets/grant/app.html";
  const { frame } = load({ uri });
  expect(frame.getAttribute("src")).toBe(uri);
  expect(frame.hasAttribute("srcdoc")).toBe(false);
});
