import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const INVALID_LINK_INVITE_MESSAGE = "This is not a SSHCode link invite.";

export class InvalidLinkInviteError extends Schema.TaggedError<InvalidLinkInviteError>()(
  "InvalidLinkInviteError",
  {
    message: Schema.String,
  },
) {}

export interface ParsedLinkOrigin {
  readonly origin: string;
  /** Bare hostname or IPv4/IPv6 literal (without IPv6 brackets) for DNS/SNI checks. */
  readonly host: string;
  /** Exact URL host component (with brackets if IPv6), port 443 omitted. */
  readonly hostHeader: string;
}

export interface ParsedLinkInvite extends ParsedLinkOrigin {
  readonly version: 1;
  readonly secret: string;
}

const SECRET_WHITESPACE_RE = /\s/;
const MAX_SECRET_LENGTH = 512;

const hasControlChar = (value: string): boolean => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
};

const stripIpv6Brackets = (hostname: string) =>
  hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;

/**
 * Validates the authority segment of an `https://` URL before WHATWG normalization
 * hides empty userinfo (`https://@host`) or explicit `:443` anomalies.
 */
const parseStrictHttpsAuthority = (
  trimmed: string,
): { readonly url: URL; readonly rest: string } | undefined => {
  if (hasControlChar(trimmed)) return undefined;
  if (!/^https:\/\//i.test(trimmed)) return undefined;
  const afterScheme = trimmed.slice("https://".length);
  const authorityEnd = afterScheme.search(/[/?#]/);
  const rawAuthority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  const rest = authorityEnd === -1 ? "" : afterScheme.slice(authorityEnd);
  if (rawAuthority.length === 0 || rawAuthority.includes("@") || rawAuthority.includes("\\")) {
    return undefined;
  }
  // Check raw port outside IPv6 brackets: only omitted or exact `:443` is allowed.
  let rawPort: string | undefined;
  if (rawAuthority.startsWith("[")) {
    const closeBracket = rawAuthority.indexOf("]");
    if (closeBracket === -1) return undefined;
    const afterBracket = rawAuthority.slice(closeBracket + 1);
    if (afterBracket.length > 0) {
      if (!afterBracket.startsWith(":")) return undefined;
      rawPort = afterBracket.slice(1);
    }
  } else {
    const colon = rawAuthority.indexOf(":");
    if (colon !== -1) rawPort = rawAuthority.slice(colon + 1);
  }
  if (rawPort !== undefined && rawPort !== "443") return undefined;

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:") return undefined;
  if (url.username !== "" || url.password !== "") return undefined;
  if (url.port !== "") return undefined;
  if (url.hostname.length === 0) return undefined;
  return { url, rest };
};

/**
 * Parses a canonical link origin (`https://<host>`) stored for dialing.
 * Enforces https-only, no userinfo, no port other than 443, and no path/query/fragment.
 */
export const parseLinkOrigin = (raw: string): ParsedLinkOrigin | undefined => {
  const trimmed = raw.trim();
  const parsed = parseStrictHttpsAuthority(trimmed);
  if (!parsed) return undefined;
  if (parsed.rest !== "" && parsed.rest !== "/") return undefined;
  if (parsed.url.pathname !== "/" || parsed.url.search !== "" || parsed.url.hash !== "") {
    return undefined;
  }
  const hostHeader = parsed.url.hostname.toLowerCase();
  const host = stripIpv6Brackets(hostHeader);
  if (host.length === 0) return undefined;
  return {
    origin: `https://${hostHeader}`,
    host,
    hostHeader,
  };
};

/**
 * Parses and validates an SSHCode remote link invite URL (§6.5):
 * - scheme `https` only
 * - no userinfo
 * - no port other than 443
 * - exact path `/link` (no query, no traversal, no trailing slash)
 * - fragment containing strictly `v=1` and non-empty `s=<secret>`
 */
export const parseLinkInviteUrl = (raw: string): ParsedLinkInvite | undefined => {
  const trimmed = raw.trim();
  const parsed = parseStrictHttpsAuthority(trimmed);
  if (!parsed) return undefined;
  const { url, rest } = parsed;

  const hashIndex = rest.indexOf("#");
  if (hashIndex === -1) return undefined;
  const rawPathAndQuery = rest.slice(0, hashIndex);
  const rawFragment = rest.slice(hashIndex + 1);

  // Exact path `/link` with no query string and no dot-segment normalization tricks.
  if (rawPathAndQuery !== "/link" || url.pathname !== "/link" || url.search !== "") {
    return undefined;
  }
  if (rawFragment.length === 0) return undefined;

  let version: string | undefined;
  let secret: string | undefined;
  for (const part of rawFragment.split("&")) {
    const eq = part.indexOf("=");
    if (eq <= 0) return undefined;
    const key = part.slice(0, eq);
    const rawValue = part.slice(eq + 1);
    let value: string;
    try {
      value = decodeURIComponent(rawValue);
    } catch {
      return undefined;
    }
    if (key === "v") {
      if (version !== undefined) return undefined;
      version = value;
    } else if (key === "s") {
      if (secret !== undefined) return undefined;
      secret = value;
    } else {
      return undefined;
    }
  }
  if (version !== "1") return undefined;
  if (
    secret === undefined ||
    secret.length === 0 ||
    secret.length > MAX_SECRET_LENGTH ||
    hasControlChar(secret) ||
    SECRET_WHITESPACE_RE.test(secret)
  ) {
    return undefined;
  }

  const hostHeader = url.hostname.toLowerCase();
  const host = stripIpv6Brackets(hostHeader);
  if (host.length === 0) return undefined;

  return {
    origin: `https://${hostHeader}`,
    host,
    hostHeader,
    version: 1,
    secret,
  };
};

export const parseLinkInviteUrlEffect = (
  raw: string,
): Effect.Effect<ParsedLinkInvite, InvalidLinkInviteError> => {
  const parsed = parseLinkInviteUrl(raw);
  return parsed
    ? Effect.succeed(parsed)
    : Effect.fail(new InvalidLinkInviteError({ message: INVALID_LINK_INVITE_MESSAGE }));
};
