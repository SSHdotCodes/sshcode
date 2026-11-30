import { pseudoOriginTarget } from "@t3tools/shared/e2e/client/pseudoOrigin";
import { directHtmlFileReferences, type HtmlFileReference } from "@t3tools/shared/htmlRender";

export const ANDROID_PREVIEW_NOTICE = "Encrypted file previews are unavailable on Android.";
export const LINKED_FILES_NOTICE =
  "Some files can’t load over an encrypted remote connection. This preview includes only files linked directly by the page.";

export function isEncryptedPreviewUrl(uri: string | null): boolean {
  if (!uri) return false;
  // Include invalid spellings: none may reach the WebView or the platform fetch fallback.
  try {
    return /(?:^|\.)e2e\.invalid\.*$/i.test(new URL(uri).hostname);
  } catch {
    return /\.e2e\.invalid\b/i.test(uri);
  }
}

/** Re-minting a signed URL for the same session must not reload a running page. */
export function retainedPreviewUri(previous: string | null, next: string) {
  if (previous === null || previous === next) return next;
  if (!isEncryptedPreviewUrl(previous) && !isEncryptedPreviewUrl(next)) return previous;
  try {
    return new URL(previous).origin === new URL(next).origin ? previous : next;
  } catch {
    return next;
  }
}

export type PreviewGet = (url: string, init: RequestInit) => Promise<Response>;

const MAX_PREVIEW_BYTES = 200 * 1024 * 1024;

export async function fetchPreviewAsset(
  uri: string,
  signal: AbortSignal,
  get: PreviewGet,
  budget = { remaining: MAX_PREVIEW_BYTES },
) {
  const target = pseudoOriginTarget(uri);
  if (
    !target?.secure ||
    !target.label ||
    !/^\/api\/assets\/[^/]+\/.+/.test(new URL(uri).pathname)
  ) {
    throw new Error("Invalid encrypted preview URL.");
  }
  const response = await get(uri, { signal, redirect: "error" });
  if (
    !response.ok ||
    !response.body ||
    /^attachment\b/i.test(response.headers.get("content-disposition") ?? "")
  ) {
    await response.body?.cancel();
    throw new Error("The encrypted preview is unavailable.");
  }
  if (Number(response.headers.get("content-length")) > budget.remaining) {
    await response.body.cancel();
    throw new Error("The preview exceeds the file cache limit.");
  }
  // Compressed session responses have no Content-Length. Charge actual bytes, including siblings.
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = await reader.read();
      if (chunk.done) {
        controller.close();
      } else if (chunk.value.byteLength > budget.remaining) {
        await reader.cancel();
        throw new Error("The preview exceeds the file cache limit.");
      } else {
        budget.remaining -= chunk.value.byteLength;
        controller.enqueue(chunk.value);
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return { headers: response.headers, body };
}

export async function previewHtml(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      parts.push(decoder.decode(chunk.value, { stream: true }));
    }
    parts.push(decoder.decode());
    return parts.join("");
  } finally {
    reader.releaseLock();
  }
}

export function allowsPreviewNavigation(
  request: { readonly url: string; readonly isTopFrame?: boolean },
  file: { readonly uri: string; readonly childUri: string | null },
) {
  const target = request.isTopFrame === false ? file.childUri : file.uri;
  return target !== null && request.url.split("#", 1)[0] === target;
}

export interface PreviewDirectory {
  readonly uri: string;
  readonly readBase64: (path: string, maxBytes: number) => Promise<string | null>;
  readonly writeText: (path: string, text: string) => Promise<void>;
  readonly writeBody: (
    path: string,
    body: ReadableStream<Uint8Array>,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly dispose: () => void;
}

const escape = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

function checkAbort(signal: AbortSignal) {
  if (signal.aborted) throw signal.reason ?? new Error("Preview cancelled.");
}

function localSibling(reference: string, base: URL) {
  const relative = reference.trim();
  if (!relative || /^[#/?]|^[a-z][a-z\d+.-]*:/i.test(relative) || /[\\\p{Cc}]/u.test(relative))
    return null;
  try {
    const url = new URL(relative, base);
    if (!url.href.startsWith(base.href)) return null;
    const parts = url.pathname.slice(base.pathname.length).split("/").map(decodeURIComponent);
    // Never hand Expo a URL, dot segment, second escape or embedded separator as a filename.
    if (parts.some((p) => !p || p === "." || p === ".." || /[\\/%:?#\p{Cc}]/u.test(p))) return null;
    const hash = escape(url.hash);
    url.hash = "";
    return { path: parts.join("/"), url: url.href, hash };
  } catch {
    return null;
  }
}

const contentPolicy =
  "default-src 'none'; base-uri 'none'; connect-src 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; worker-src 'none'; script-src data: 'unsafe-inline'; style-src data: 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:";
const metaPolicy = (policy: string) =>
  `<meta http-equiv="Content-Security-Policy" content="${escape(policy)}">`;

function pageWithPolicy(html: string, serverPolicy: string) {
  // A meta sandbox has no effect. The local outer document supplies the sandbox attribute.
  return (
    '<!doctype html><meta charset="utf-8">' +
    metaPolicy(contentPolicy) +
    metaPolicy(serverPolicy) +
    '<meta http-equiv="x-dns-prefetch-control" content="off">' +
    html.replace(/^\uFEFF?\s*<!doctype[^>]*>/i, "")
  );
}

function fileFrame(src: string, scripts: boolean) {
  return `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">${metaPolicy("default-src 'none'; frame-src file:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'")}
<style>html,body,iframe{border:0;margin:0;width:100%;height:100%;display:block}</style><iframe sandbox="${scripts ? "allow-scripts" : ""}" src="${escape(src)}"></iframe>`;
}

// WebKit's opaque file frame cannot read even its own cached siblings. Count the encoded URLs
// inserted into the document (including every repeated use), separately from downloaded bytes.
const MAX_EMBEDDED_BYTES = 8 * 1024 * 1024;

async function embedLinkedFiles(
  html: string,
  uri: string,
  signal: AbortSignal,
  get: PreviewGet,
  directory: PreviewDirectory,
  budget: { remaining: number },
) {
  const base = new URL(".", uri);
  const groups = new Map<
    string,
    { url: string; uses: { ref: HtmlFileReference; hash: string }[] }
  >();
  const references = await directHtmlFileReferences(html);
  for (const ref of references) {
    const sibling = localSibling(ref.value, base);
    if (!sibling || sibling.url === uri) continue;
    const group = groups.get(sibling.path);
    const use = { ref, hash: sibling.hash };
    if (group) group.uses.push(use);
    else groups.set(sibling.path, { url: sibling.url, uses: [use] });
  }

  let remaining = MAX_EMBEDDED_BYTES;
  const replacements = new Map<HtmlFileReference, string>();
  for (const [path, { url, uses }] of groups) {
    checkAbort(signal);
    try {
      const asset = await fetchPreviewAsset(url, signal, get, budget);
      const file = "assets/" + path;
      await directory.writeBody(file, asset.body, signal);
      const type = asset.headers.get("content-type")?.split(";", 1)[0]?.trim();
      if (!type || !/^[\w.+-]+\/[\w.+-]+$/.test(type)) continue;
      const prefix = "data:" + type + ";base64,";
      const overhead = uses.reduce((total, use) => total + prefix.length + use.hash.length, 0);
      const limit = 3 * Math.floor((remaining - overhead) / (4 * uses.length));
      if (limit < 0) continue;
      const bytes = await directory.readBase64(file, limit);
      if (bytes === null || overhead + bytes.length * uses.length > remaining) continue;
      const data = prefix + bytes;
      remaining -= overhead + bytes.length * uses.length;
      for (const { ref, hash } of uses) replacements.set(ref, data + hash);
    } catch {
      // Missing, over-budget or unreadable siblings stay unavailable under the document CSP.
      checkAbort(signal);
    }
  }

  const parts: string[] = [];
  let offset = 0;
  for (const ref of references) {
    const data = replacements.get(ref);
    if (data === undefined) continue;
    parts.push(html.slice(offset, ref.start), '"', data, '"');
    offset = ref.end;
  }
  parts.push(html.slice(offset));
  return parts.join("");
}

/** A private directory for this view, published only after all directly linked assets are staged. */
export async function prepareFilePreview(
  uri: string,
  signal: AbortSignal,
  get: PreviewGet,
  create: () => PreviewDirectory,
  fragment = "",
) {
  const budget = { remaining: MAX_PREVIEW_BYTES };
  const directory = create();
  try {
    const response = await fetchPreviewAsset(uri, signal, get, budget);
    const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    let entry = "page.html";
    let child: string | null = null;
    if (type === "text/html") {
      const html = await previewHtml(response.body);
      const embedded = await embedLinkedFiles(html, uri, signal, get, directory, budget);
      const base = new URL(".", uri);
      const policy = response.headers.get("content-security-policy") ?? "";
      const scripts = /(?:^|;)\s*sandbox\b[^;]*\ballow-scripts\b/i.test(policy);
      // User-controlled filenames never share a directory with the trusted shell.
      const original = new URL(uri).pathname.split("/").pop()!;
      const documentName = localSibling(original, base);
      const keepName = documentName && /\.html?$/i.test(documentName.path);
      const name = keepName ? documentName.path : "_preview.html";
      await directory.writeText("assets/" + name, pageWithPolicy(embedded, policy));
      child = "assets/" + (keepName ? original : name);
      await directory.writeText(entry, fileFrame(child + fragment, scripts));
    } else if (type === "application/pdf") {
      entry = "preview.pdf";
      await directory.writeBody(entry, response.body, signal);
    } else if (type === "image/svg+xml") {
      await directory.writeBody("image.svg", response.body, signal);
      await directory.writeText(
        entry,
        "<!doctype html>" +
          metaPolicy("default-src 'none'; img-src file:; style-src 'unsafe-inline'") +
          '<meta name="viewport" content="width=device-width"><style>body{margin:0}img{max-width:100%}</style><img src="image.svg">',
      );
    } else {
      await response.body?.cancel();
      throw new Error("Unsupported encrypted preview type.");
    }
    checkAbort(signal);
    return {
      uri: new URL(entry, directory.uri).href,
      childUri: child && new URL(child, directory.uri).href,
      directory: directory.uri,
      html: type === "text/html",
      dispose: directory.dispose,
    };
  } catch (error) {
    directory.dispose();
    throw error;
  }
}
