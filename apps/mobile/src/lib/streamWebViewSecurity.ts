import type { DeviceHubAccess } from "@t3tools/client-runtime/device/hub-access";

export interface StreamAccessOrigins {
  readonly httpOrigin: string;
  readonly wsOrigin: string;
  readonly httpBasePath: string;
  readonly isSecure: boolean;
}

function normalizeBasePath(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed === "" ? "" : trimmed;
}

/**
 * Validates that a stream WebView's HTTP and WebSocket base URLs share one host, match transport
 * security (`https:` with `wss:`, `http:` with `ws:`), and carry no embedded credentials, query,
 * or fragment. Returns null for malformed or mismatched access.
 */
export function parseStreamAccessOrigins(
  access: Pick<DeviceHubAccess, "httpBase" | "wsBase"> | null | undefined,
): StreamAccessOrigins | null {
  if (!access || typeof access.httpBase !== "string" || typeof access.wsBase !== "string") {
    return null;
  }
  let httpUrl: URL;
  let wsUrl: URL;
  try {
    httpUrl = new URL(access.httpBase);
    wsUrl = new URL(access.wsBase);
  } catch {
    return null;
  }
  if (httpUrl.protocol !== "http:" && httpUrl.protocol !== "https:") return null;
  if (wsUrl.protocol !== "ws:" && wsUrl.protocol !== "wss:") return null;
  const isSecure = httpUrl.protocol === "https:";
  if (isSecure !== (wsUrl.protocol === "wss:")) return null;
  if (httpUrl.host !== wsUrl.host) return null;
  if (httpUrl.username !== "" || httpUrl.password !== "") return null;
  if (wsUrl.username !== "" || wsUrl.password !== "") return null;
  if (httpUrl.search !== "" || httpUrl.hash !== "") return null;
  if (wsUrl.search !== "" || wsUrl.hash !== "") return null;
  return {
    httpOrigin: httpUrl.origin,
    wsOrigin: wsUrl.origin,
    httpBasePath: normalizeBasePath(httpUrl.pathname),
    isSecure,
  };
}

/**
 * Extracts validated stream origins from the JSON-serialized WebView configuration string, or null
 * when missing or invalid (in which case CSP locks network access down to `'none'`).
 */
export function parseStreamConfigurationOrigins(configuration: string): StreamAccessOrigins | null {
  try {
    const parsed: unknown = JSON.parse(configuration);
    if (typeof parsed !== "object" || parsed === null || !("access" in parsed)) return null;
    const access = (parsed as { readonly access?: unknown }).access;
    if (typeof access !== "object" || access === null) return null;
    return parseStreamAccessOrigins(access as Pick<DeviceHubAccess, "httpBase" | "wsBase">);
  } catch {
    return null;
  }
}

/**
 * Builds a strict document CSP pinning all stream fetches, WebSockets, and media loads to the
 * authorized environment origin only.
 */
export function buildStreamDocumentCsp(
  origins: StreamAccessOrigins | null,
  options?: { readonly allowMediaStream?: boolean },
): string {
  const directives = [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    `img-src 'self' data: blob:${origins ? ` ${origins.httpOrigin}` : ""}`,
    ...(options?.allowMediaStream ? ["media-src blob: mediastream:"] : []),
    `connect-src ${origins ? `${origins.httpOrigin} ${origins.wsOrigin}` : "'none'"}`,
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ];
  return directives.join("; ");
}

/**
 * Verifies a WebView-reported upload or download URL stays on the authorized environment's exact
 * stream origin and action path (`<httpBase>/upload` or `<httpBase>/download`), with no embedded
 * credentials or scheme downgrade.
 */
export function isAuthorizedStreamActionUrl(
  candidateUrl: string,
  accessHttpBase: string,
  action: "upload" | "download",
): boolean {
  let base: URL;
  let candidate: URL;
  try {
    base = new URL(accessHttpBase);
    candidate = new URL(candidateUrl);
  } catch {
    return false;
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") return false;
  if (base.username !== "" || base.password !== "" || base.search !== "" || base.hash !== "") {
    return false;
  }
  if (candidate.protocol !== base.protocol) return false;
  if (candidate.username !== "" || candidate.password !== "") return false;
  if (candidate.origin !== base.origin) return false;
  const expectedPath = `${normalizeBasePath(base.pathname)}/${action}`;
  return candidate.pathname === expectedPath;
}

/**
 * Accepts only messages originating from the bundled stream document's base URL or `about:blank`
 * (when the native WebView reports a source URL).
 */
export function isAllowedStreamBridgeSourceUrl(
  eventUrl: string | undefined,
  expectedBaseUrl: string,
): boolean {
  if (eventUrl === undefined || eventUrl === "") return true;
  return eventUrl === expectedBaseUrl || eventUrl === "about:blank";
}

/** Returns the bundled stream HTML document's bootstrap base URL for the current platform. */
export function streamWebViewBaseUrl(platform: string): "https://localhost/" | "file:///" {
  // Android WebCodecs needs a secure document origin; iOS loads bundled HTML at `file:///`.
  return platform === "android" ? "https://localhost/" : "file:///";
}

/**
 * Deny-by-default navigation policy for bundled stream WebViews: allows only the exact trusted
 * bootstrap URL or `about:blank`, silently blocking all other navigations without external opening.
 */
export function shouldStartStreamWebViewLoad(requestUrl: string, expectedBaseUrl: string): boolean {
  return requestUrl === "about:blank" || requestUrl === expectedBaseUrl;
}

export interface StreamWebViewSecurityProps {
  readonly originWhitelist: string[];
  readonly mixedContentMode: "never" | "always";
  readonly allowFileAccess: false;
  readonly allowFileAccessFromFileURLs: false;
  readonly allowUniversalAccessFromFileURLs: boolean;
  readonly incognito: boolean;
  readonly javaScriptCanOpenWindowsAutomatically: false;
  readonly setSupportMultipleWindows: false;
  readonly onShouldStartLoadWithRequest: (request: { readonly url: string }) => boolean;
}

/**
 * Builds hardened WebView props shared by PreviewStreamWebView and DeviceStreamWebView.
 *
 * - Keeps `originWhitelist: ["*"]` so react-native-webview routes every navigation through
 *   `onShouldStartLoadWithRequest` instead of failing iOS `file:///` origin extraction
 *   (`extractOrigin("file:///") === "file://"`) or falling back to `Linking.openURL`.
 * - Limits `incognito` to iOS non-credentialed streams because Android's `setIncognito(true)`
 *   calls global `CookieManager.removeAllCookies()`, wiping cookies in other WebViews.
 */
export function buildStreamWebViewSecurityProps(input: {
  readonly platform: string;
  readonly baseUrl: string;
  readonly origins: StreamAccessOrigins;
  readonly credentials: boolean;
}): StreamWebViewSecurityProps {
  return {
    originWhitelist: ["*"],
    mixedContentMode: input.origins.isSecure ? "never" : "always",
    allowFileAccess: false,
    allowFileAccessFromFileURLs: false,
    allowUniversalAccessFromFileURLs: input.platform === "ios",
    incognito: input.platform === "ios" && !input.credentials,
    javaScriptCanOpenWindowsAutomatically: false,
    setSupportMultipleWindows: false,
    onShouldStartLoadWithRequest: (request) =>
      shouldStartStreamWebViewLoad(request.url, input.baseUrl),
  };
}

/** Escapes JSON for safe embedding inside an inline HTML `<script>` element. */
export function escapeInlineJsonForScript(json: string): string {
  return json
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}
