import { sha256 } from "@noble/hashes/sha2";

const SUFFIX = ".e2e.invalid";

/**
 * The pseudo-origin label for an environment (§8.4): the id lowercased when that is a plain DNS
 * label (RFC 1123: letters, digits, inner hyphens, at most 63), else `e-` and 32 hex characters
 * of the SHA-256 of the id. Hyphens in positions 3-4 (`xn--`, RFC 5891) are hashed too: URL
 * parsers decode those as IDNA and refuse invalid ones. The server (E6, `E2eHttp.ts`) derives
 * the same label for the inner request's host.
 */
export function pseudoOriginLabel(environmentId: string): string {
  const lower = environmentId.toLowerCase();
  if (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(lower) && lower.slice(2, 4) !== "--") {
    return lower;
  }
  const digest = sha256(new TextEncoder().encode(environmentId));
  return `e-${Array.from(digest.subarray(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** `https://<label>.e2e.invalid`: the request origin of an encrypted connection. */
export function pseudoOrigin(environmentId: string): string {
  return `https://${pseudoOriginLabel(environmentId)}${SUFFIX}`;
}

/**
 * Whether `url` is on the pseudo-origin. Null for any other URL. `secure: false` (or a null
 * label) for a form that must be refused rather than sent anywhere: `http:`, `ws:`, a port,
 * credentials, a trailing dot, a host under `.e2e.invalid` that is not one label, or a URL that
 * does not parse but names `e2e.invalid` at all.
 */
const REFUSED = { label: null, secure: false } as const;

export function pseudoOriginTarget(
  url: string,
): { readonly label: string | null; readonly secure: boolean } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return /e2e\.invalid/i.test(url) ? REFUSED : null;
  }
  const host = parsed.hostname.toLowerCase();
  const bare = host.replace(/\.+$/, "");
  if (bare !== SUFFIX.slice(1) && !bare.endsWith(SUFFIX)) return null;
  const label = bare.slice(0, -SUFFIX.length);
  if (bare !== host || !label || label.includes(".") || parsed.username || parsed.password) {
    return REFUSED;
  }
  return { label, secure: parsed.protocol === "https:" && parsed.port === "" };
}
