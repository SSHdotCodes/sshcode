import { expect, it, vi } from "vite-plus/test";
import {
  allowsPreviewNavigation,
  fetchPreviewAsset,
  previewHtml,
  retainedPreviewUri,
  isEncryptedPreviewUrl,
  prepareFilePreview,
  type PreviewDirectory,
} from "./encryptedWebPreview";

const uri = "https://mac.e2e.invalid/api/assets/grant/page.html";
const signal = new AbortController().signal;
const html = (body: string) =>
  new Response(body, {
    headers: { "content-type": "text/html", "content-security-policy": "sandbox allow-scripts" },
  });

function directory() {
  const contents = new Map<string, string>();
  const dir: PreviewDirectory = {
    uri: "file:///cache/individual/",
    writeText: async (name, value) => {
      contents.set(name, value);
    },
    writeBody: async (name, body) => {
      contents.set(name, await new Response(body).text());
    },
    readBase64: async (name, maxBytes) => {
      const bytes = Buffer.from(contents.get(name)!);
      return bytes.length > maxBytes ? null : bytes.toString("base64");
    },
    dispose: vi.fn(),
  };
  return { ...dir, contents };
}

it("fetches only direct signed siblings, never follows external, traversal or script-generated URLs", async () => {
  const dir = directory();
  const get = vi.fn(async (url: string) =>
    url === uri
      ? html(`<!doctype html>
  <!-- <img src="comment.png"> --><link rel="stylesheet" href="style.css">
  <script src="./js/app.js"></script><link rel="preload" href="fonts/font.woff2">
  <img SRC="a&amp;b.png"><img src="./a&amp;b.png#fragment">
  <script>const later = '<img src="later.png">'</script>
  <img src="../outside.png"><img src="/api/auth/status"><img src="//real.example/img.png">
  <img src="https://other.e2e.invalid/a"><img src="%252e%252e/secret"><base href="//real.example">
  `)
      : new Response("sibling"),
  );
  const preview = await prepareFilePreview(uri, signal, get, () => dir);
  expect(get.mock.calls.map(([url]) => url)).toEqual([
    uri,
    ...["style.css", "js/app.js", "fonts/font.woff2", "a&b.png"].map((p) => new URL(p, uri).href),
  ]);
  expect(preview.uri).toBe(dir.uri + "page.html");
  expect([...dir.contents.keys()].sort()).toEqual([
    "assets/a&b.png",
    "assets/fonts/font.woff2",
    "assets/js/app.js",
    "assets/page.html",
    "assets/style.css",
    "page.html",
  ]);
  expect(dir.contents.get("page.html")).toContain('sandbox="allow-scripts"');
  const page = dir.contents.get("assets/page.html")!;
  expect(page.indexOf("Content-Security-Policy")).toBeLessThan(page.indexOf("<link"));
  expect(page).toContain("connect-src 'none'");
  expect(page).toContain("base-uri 'none'");
  expect(page).toContain('src="data:text/plain;base64,c2libGluZw=="');
});

it("keeps a server-disabled script policy and never opens a download as an active document", async () => {
  const dir = directory();
  const response = (headers: Record<string, string>) => async () =>
    new Response("<script>test()</script>", {
      headers: { "content-type": "text/html", ...headers },
    });
  await prepareFilePreview(
    uri,
    signal,
    response({ "content-security-policy": "sandbox; script-src 'none'" }),
    () => dir,
  );
  expect(dir.contents.get("page.html")).toContain('sandbox=""');
  expect(dir.contents.get("assets/page.html")).toContain("script-src 'none'");
  await expect(
    prepareFilePreview(uri, signal, response({ "content-disposition": "attachment" }), () => dir),
  ).rejects.toThrow();
});

it("refuses a redirect without requesting its location and disposes interrupted staging", async () => {
  const dir = directory();
  const get = vi.fn(
    async () => new Response(null, { status: 302, headers: { location: "https://real.example/" } }),
  );
  await expect(prepareFilePreview(uri, signal, get, () => dir)).rejects.toThrow();
  expect(get).toHaveBeenCalledTimes(1);
  const controller = new AbortController();
  await expect(
    prepareFilePreview(
      uri,
      controller.signal,
      async (url) => {
        if (url === uri) return html('<img src="a.png">');
        controller.abort();
        throw new Error("cancel");
      },
      () => dir,
    ),
  ).rejects.toThrow();
  expect(dir.dispose).toHaveBeenCalled();
});

it("refuses pseudo-origin aliases, unsafe schemes and all navigation off the local document", async () => {
  for (const value of [
    "http://mac.e2e.invalid/p",
    "https://mac.e2e.invalid./p",
    "https://a.b.e2e.invalid/p",
  ]) {
    expect(isEncryptedPreviewUrl(value)).toBe(true);
    const get = vi.fn();
    await expect(prepareFilePreview(value, signal, get, directory)).rejects.toThrow();
    expect(get).not.toHaveBeenCalled();
  }
  const entry = "file:///cache/view/page.html";
  const file = { uri: entry, childUri: "file:///cache/view/assets/page.html" };
  expect(allowsPreviewNavigation({ url: entry + "#theme" }, file)).toBe(true);
  expect(allowsPreviewNavigation({ url: file.childUri, isTopFrame: false }, file)).toBe(true);
  expect(allowsPreviewNavigation({ url: file.childUri, isTopFrame: true }, file)).toBe(false);
  for (const value of [
    uri,
    "https://real.example/",
    "about:blank",
    "file:///cache/elsewhere",
    "file:///cache/view/other.html",
  ]) {
    for (const isTopFrame of [true, false])
      expect(allowsPreviewNavigation({ url: value, isTopFrame }, file)).toBe(false);
  }
});

it("does not publish a local WebView URL when an asynchronous HTML write fails", async () => {
  const dir = directory();
  const writeText = async () => {
    throw new Error("cache write failed");
  };
  await expect(
    prepareFilePreview(
      uri,
      signal,
      async () => html("fixture"),
      () => ({ ...dir, writeText }),
    ),
  ).rejects.toThrow("cache write failed");
  expect(dir.dispose).toHaveBeenCalled();
});

it("prohibits remounting the old environment's HTML when two encrypted origins share a component", () => {
  const next = uri.replace("mac.e2e.invalid", "other.e2e.invalid");
  expect(retainedPreviewUri(uri, next)).toBe(next);
  expect(retainedPreviewUri(uri, uri + "?new-grant")).toBe(uri);
});

it("charges compressed or chunked bytes even when the response has no Content-Length", async () => {
  const get = async () => new Response(new Uint8Array(10));
  const small = { remaining: 8 };
  const { body } = await fetchPreviewAsset(uri, signal, get, small);
  await expect(previewHtml(body)).rejects.toThrow("cache limit");
});

it("leaves over-budget linked assets out even with repeated references and still opens the page", async () => {
  const dir = directory();
  const large = "x".repeat(3 * 1024 * 1024);
  await prepareFilePreview(
    uri,
    signal,
    async (url) =>
      url === uri
        ? html('<img src="big.png"><img src="big.png"><link href="ok.css" rel="stylesheet">')
        : url.endsWith(".png")
          ? new Response(large, { headers: { "content-type": "image/png" } })
          : new Response("p{}", { headers: { "content-type": "text/css" } }),
    () => dir,
  );
  const page = dir.contents.get("assets/page.html")!;
  expect(page).not.toContain("data:image/png");
  expect(page).toContain("data:text/css;base64,");
  expect(dir.contents.get("assets/big.png")?.length).toBe(large.length);
  expect(dir.contents.get("page.html")).toContain('sandbox="allow-scripts"');
});
