/**
 * Deep-link helpers for SSHCode remote link invites.
 *
 * Invite URLs look like `https://<host>/link#v=1&s=<secret>` and their app deep-link
 * counterparts look like `sshcode://link/<host>#v=1&s=<secret>` (also `sshcode-dev://`
 * and `sshcode-preview://`).
 *
 * Security invariants:
 * - The invite secret stays strictly in the URL fragment (`#v=1&s=...`), never in query
 *   strings, paths, Referer headers, or server logs.
 * - Any query string, userinfo, non-443 port, path traversal, or extra fragment parameter
 *   is rejected.
 * - Deep links only pre-fill the app's "link this invite" flow; they never auto-accept.
 */

const APP_SCHEME_RE = /^sshcode(?:-(?:dev|preview))?:$/i;
const SECRET_WHITESPACE_RE = /\s/;
const MAX_SECRET_LENGTH = 512;

export interface ParsedRemoteLinkInviteDeepLink {
  /** Canonical `https://<host>/link#v=1&s=<secret>` ready to pre-fill the paste input. */
  readonly inviteUrl: string;
  /** Canonical `https://<host>` origin, safe to display without revealing the secret. */
  readonly origin: string;
  /** Bare hostname (or IPv4/IPv6 literal without brackets), safe to display. */
  readonly host: string;
  /** Exact URL host component (with brackets if IPv6), port 443 omitted. */
  readonly hostHeader: string;
  readonly version: 1;
  readonly secret: string;
}

const hasControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
};

const stripIpv6Brackets = (hostname: string) =>
  hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;

const parseStrictFragment = (rawFragment: string): string | null => {
  if (rawFragment.length === 0 || hasControlChar(rawFragment)) return null;
  let version: string | undefined;
  let secret: string | undefined;
  for (const part of rawFragment.split("&")) {
    const eq = part.indexOf("=");
    if (eq <= 0) return null;
    const key = part.slice(0, eq);
    const rawValue = part.slice(eq + 1);
    let value: string;
    try {
      value = decodeURIComponent(rawValue);
    } catch {
      return null;
    }
    if (key === "v") {
      if (version !== undefined) return null;
      version = value;
    } else if (key === "s") {
      if (secret !== undefined) return null;
      secret = value;
    } else {
      return null;
    }
  }
  if (version !== "1") return null;
  if (
    secret === undefined ||
    secret.length === 0 ||
    secret.length > MAX_SECRET_LENGTH ||
    hasControlChar(secret) ||
    SECRET_WHITESPACE_RE.test(secret)
  ) {
    return null;
  }
  return secret;
};

const parseStrictHttpsHost = (
  rawAuthority: string,
): { readonly hostHeader: string; readonly host: string } | null => {
  if (
    rawAuthority.length === 0 ||
    hasControlChar(rawAuthority) ||
    rawAuthority.includes("@") ||
    rawAuthority.includes("\\") ||
    rawAuthority.includes("/") ||
    rawAuthority.includes("?") ||
    rawAuthority.includes("#")
  ) {
    return null;
  }
  let rawPort: string | undefined;
  if (rawAuthority.startsWith("[")) {
    const closeBracket = rawAuthority.indexOf("]");
    if (closeBracket === -1) return null;
    const afterBracket = rawAuthority.slice(closeBracket + 1);
    if (afterBracket.length > 0) {
      if (!afterBracket.startsWith(":")) return null;
      rawPort = afterBracket.slice(1);
    }
  } else {
    const colon = rawAuthority.indexOf(":");
    if (colon !== -1) rawPort = rawAuthority.slice(colon + 1);
  }
  if (rawPort !== undefined && rawPort !== "443") return null;

  let url: URL;
  try {
    url = new URL(`https://${rawAuthority}/link`);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    url.pathname !== "/link" ||
    url.search !== "" ||
    url.hash !== "" ||
    url.hostname.length === 0
  ) {
    return null;
  }
  const hostHeader = url.hostname.toLowerCase();
  const host = stripIpv6Brackets(hostHeader);
  if (host.length === 0) return null;
  return { hostHeader, host };
};

const canonicalResult = (
  hostHeader: string,
  host: string,
  secret: string,
): ParsedRemoteLinkInviteDeepLink => {
  const origin = `https://${hostHeader}`;
  return {
    inviteUrl: `${origin}/link#v=1&s=${encodeURIComponent(secret)}`,
    origin,
    host,
    hostHeader,
    version: 1,
    secret,
  };
};

/**
 * Parses either an HTTPS invite URL (`https://<host>/link#v=1&s=<secret>`) or an app deep link
 * (`sshcode://link/<host>#v=1&s=<secret>`, including `sshcode-dev://` and `sshcode-preview://`).
 */
export function parseRemoteLinkInviteDeepLink(raw: string): ParsedRemoteLinkInviteDeepLink | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || hasControlChar(trimmed)) return null;

  const hashIndex = trimmed.indexOf("#");
  if (hashIndex === -1) return null;
  const beforeHash = trimmed.slice(0, hashIndex);
  const rawFragment = trimmed.slice(hashIndex + 1);
  if (beforeHash.includes("?")) return null;

  const secret = parseStrictFragment(rawFragment);
  if (secret === null) return null;

  // Direct HTTPS invite URL (e.g. macOS default-browser handoff or manual paste).
  if (/^https:\/\//i.test(beforeHash)) {
    const afterScheme = beforeHash.slice("https://".length);
    const slashIndex = afterScheme.indexOf("/");
    if (slashIndex === -1) return null;
    const rawAuthority = afterScheme.slice(0, slashIndex);
    const rawPath = afterScheme.slice(slashIndex);
    if (rawPath !== "/link") return null;
    const hostInfo = parseStrictHttpsHost(rawAuthority);
    if (hostInfo === null) return null;
    return canonicalResult(hostInfo.hostHeader, hostInfo.host, secret);
  }

  // App custom-scheme deep link: `sshcode://link/<host>#v=1&s=<secret>`.
  const schemeEnd = beforeHash.indexOf("://");
  if (schemeEnd === -1) return null;
  const protocol = `${beforeHash.slice(0, schemeEnd + 1)}`;
  if (!APP_SCHEME_RE.test(protocol)) return null;
  const afterScheme = beforeHash.slice(schemeEnd + 3);
  const firstSlash = afterScheme.indexOf("/");
  if (firstSlash === -1) return null;
  const routeHost = afterScheme.slice(0, firstSlash);
  if (routeHost.toLowerCase() !== "link") return null;
  const rawHostSegment = afterScheme.slice(firstSlash + 1);
  if (rawHostSegment.length === 0 || rawHostSegment.includes("/")) return null;
  let decodedHost: string;
  try {
    decodedHost = decodeURIComponent(rawHostSegment);
  } catch {
    return null;
  }
  const hostInfo = parseStrictHttpsHost(decodedHost);
  if (hostInfo === null) return null;
  return canonicalResult(hostInfo.hostHeader, hostInfo.host, secret);
}

/** Whether `raw` is a valid `sshcode://link/<host>#v=1&s=<secret>` custom-scheme deep link. */
export function isRemoteLinkInviteDeepLink(raw: string): boolean {
  const trimmed = raw.trim();
  const schemeEnd = trimmed.indexOf("://");
  if (schemeEnd === -1) return false;
  if (!APP_SCHEME_RE.test(trimmed.slice(0, schemeEnd + 1))) return false;
  return parseRemoteLinkInviteDeepLink(trimmed) !== null;
}

/** Builds a `sshcode://link/<host>#v=1&s=<secret>` deep link from a valid HTTPS invite URL. */
export function buildRemoteLinkInviteDeepLink(
  inviteUrl: string,
  scheme: "sshcode" | "sshcode-dev" | "sshcode-preview" = "sshcode",
): string | null {
  const trimmed = inviteUrl.trim();
  if (!/^https:\/\//i.test(trimmed)) return null;
  const parsed = parseRemoteLinkInviteDeepLink(trimmed);
  if (parsed === null) return null;
  return `${scheme}://link/${parsed.hostHeader}#v=1&s=${encodeURIComponent(parsed.secret)}`;
}

/** Strips any `#fragment` from a URL so invite secrets never appear in logs or error toasts. */
export function redactRemoteLinkInviteUrl(raw: string): string {
  const hashIndex = raw.indexOf("#");
  return hashIndex === -1 ? raw : `${raw.slice(0, hashIndex)}#<redacted>`;
}
