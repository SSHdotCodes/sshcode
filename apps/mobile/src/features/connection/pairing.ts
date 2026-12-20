import { getPairingServerKeyFromUrl, readHostedPairingRequest } from "@t3tools/shared/remote";
import * as Schema from "effect/Schema";

const MOBILE_PAIRING_URL_PARAM = "pairingUrl";
const PAIRING_APP_SCHEMES = new Set([
  "sshcode:",
  "sshcode-dev:",
  "sshcode-preview:",
  "t3code:",
  "t3code-dev:",
  "t3code-preview:",
]);

function isSupportedPairingHttpUrl(url: URL): boolean {
  return (
    (url.protocol === "http:" || url.protocol === "https:") &&
    url.hostname.length > 0 &&
    url.username === "" &&
    url.password === ""
  );
}

function isIpLiteral(host: string): boolean {
  try {
    const hostname = new URL(`http://${host}`).hostname.replace(/^\[|\]$/g, "");
    if (hostname.includes(":")) return true;

    const octets = hostname.split(".");
    return (
      octets.length === 4 &&
      octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255)
    );
  } catch {
    return false;
  }
}

export class PairingQrPayloadEmptyError extends Schema.TaggedError<PairingQrPayloadEmptyError>()(
  "PairingQrPayloadEmptyError",
  {},
) {
  override get message(): string {
    return "Scanned QR code did not contain a pairing URL.";
  }
}

/**
 * The pairing URL the form submits. `serverKey` is the key of the scanned link the host and
 * code came from; it is dropped once either field is edited by hand.
 */
export function buildPairingUrl(host: string, code: string, serverKey?: string): string {
  const h = host.trim();
  const c = code.trim();
  if (!h) return "";
  // Text that carries a code or key of its own is submitted whole, whatever its spelling, so
  // pairing checks it or refuses it. Rebuilding it around a typed code would drop its key.
  if (!c || isPairingLink(h) || carriesPairingParameter(h)) return h;

  try {
    const url = new URL(h.includes("://") ? h : `${isIpLiteral(h) ? "http" : "https"}://${h}`);
    if (!isSupportedPairingHttpUrl(url)) {
      return h;
    }
    // A query cannot redirect a code entered for the address shown in the form.
    url.search = "";
    const hash = new URLSearchParams([["token", c]]);
    if (serverKey) hash.set("sk", serverKey);
    url.hash = hash.toString();
    return url.toString();
  } catch {
    return `${h}#token=${c}`;
  }
}

/**
 * A `token=` or `sk=` anywhere in typed text: in a fragment or a query, with or without a
 * scheme. Wider than `isPairingLink` on purpose: a link the form cannot read (no scheme, or
 * its key in the query) must still never lose its key to a typed code.
 */
function carriesPairingParameter(text: string): boolean {
  return /[#?&](?:token|sk)=/i.test(text);
}

/**
 * A pairing link left whole in the Address field (one with a damaged key cannot be split) is
 * submitted as it is, so pairing checks its key instead of a typed code replacing it.
 */
function isPairingLink(host: string): boolean {
  try {
    const hash = new URLSearchParams(new URL(host).hash.slice(1));
    return hash.has("token") || hash.has("sk");
  } catch {
    return false;
  }
}

/**
 * What the form's fields become when text is typed or pasted into Address: a pairing link's
 * host, code and key, or null for anything else, which stays as typed. A link with a damaged
 * key throws `RemotePairingUrlInvalidError`.
 */
export function readPastedAddress(
  value: string,
): { host: string; code: string; serverKey?: string } | null {
  if (!isPairingLink(value.trim())) return null;
  const parsed = parsePairingUrl(value);
  return parsed.code ? parsed : null;
}

/**
 * The host, code and server key of a pairing link, or the text as a host when it is no link.
 * A link whose server key is damaged, repeated or in the query throws
 * `RemotePairingUrlInvalidError`: pairing with its code but without its key would trust
 * whoever answers first.
 */
export function parsePairingUrl(url: string): { host: string; code: string; serverKey?: string } {
  const trimmed = url.trim();
  if (!trimmed) return { host: "", code: "" };

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { host: trimmed, code: "" };
  }
  if (!isSupportedPairingHttpUrl(parsed)) {
    return { host: trimmed, code: "" };
  }
  const hostedPairingRequest = readHostedPairingRequest(parsed);
  if (hostedPairingRequest) {
    return {
      host: hostedPairingRequest.host.replace(/\/$/, ""),
      code: hostedPairingRequest.token,
      ...(hostedPairingRequest.serverKey ? { serverKey: hostedPairingRequest.serverKey } : {}),
    };
  }

  const hashParams = new URLSearchParams(parsed.hash.slice(1));
  const hashToken = hashParams.get("token");
  const queryToken = parsed.searchParams.get("token");
  const code = hashToken || queryToken || "";
  const serverKey = getPairingServerKeyFromUrl(parsed);

  parsed.hash = "";
  parsed.search = "";
  parsed.pathname = "/";
  return {
    host: parsed.toString().replace(/\/$/, ""),
    code,
    ...(serverKey ? { serverKey } : {}),
  };
}

export function extractPairingUrlFromQrPayload(payload: string): string {
  const trimmed = payload.trim();
  if (!trimmed) {
    throw new PairingQrPayloadEmptyError({});
  }

  try {
    const url = new URL(trimmed);
    if (PAIRING_APP_SCHEMES.has(url.protocol) && url.hostname.toLowerCase() === "pair") {
      const pairingUrl = url.searchParams.get(MOBILE_PAIRING_URL_PARAM)?.trim() ?? "";
      if (pairingUrl.length > 0) {
        return pairingUrl;
      }
    }
  } catch {
    // Treat non-URL payloads as raw pairing-url text so the normal input validation can decide.
  }

  return trimmed;
}

/**
 * A scanned code pairs only when it names a host and carries a token. Any
 * other QR code (a website, a Wi-Fi code) is rejected here rather than
 * filling the Address field and stopping the camera.
 */
export function readScannedPairingQr(payload: string): {
  readonly pairingUrl: string;
  readonly host: string;
  readonly code: string;
  readonly serverKey?: string;
} {
  const pairingUrl = extractPairingUrlFromQrPayload(payload);
  const { host, code, serverKey } = parsePairingUrl(pairingUrl);
  if (!host || !code) throw new PairingQrPayloadEmptyError({});
  return { pairingUrl, host, code, ...(serverKey ? { serverKey } : {}) };
}
