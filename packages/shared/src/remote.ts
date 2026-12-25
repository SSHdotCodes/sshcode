import * as Base64Url from "effect/encoding/Base64Url";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { isPrivateNetworkHost } from "./hostClassification.ts";

const PAIRING_TOKEN_PARAM = "token";
/**
 * The server's end-to-end static key, carried next to the token by a link the server itself
 * made. It lets the device check the first encrypted connection against something that did not
 * pass through T3 Connect. In the fragment, like the token, so no server ever receives it.
 */
const PAIRING_SERVER_KEY_PARAM = "sk";
/** Base64url of a 32-byte key, unpadded and canonical (its last character has no spare bits). */
const PAIRING_SERVER_KEY_PATTERN = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/;
/**
 * X25519 public keys no server makes: the canonical small-order points (zero, one, the two of
 * order eight, p - 1). A link naming one is damaged or forged, so it is refused before its code
 * is spent. Little-endian hex, as the key is encoded.
 */
const UNUSABLE_SERVER_KEYS = new Set([
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000000",
  "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
  "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
]);
const HOSTED_PAIRING_HOST_PARAM = "host";
const HOSTED_PAIRING_LABEL_PARAM = "label";
const SUPPORTED_REMOTE_BACKEND_PROTOCOLS = new Set(["http:", "https:", "ws:", "wss:"]);

export const readHashParams = (url: URL): URLSearchParams =>
  new URLSearchParams(url.hash.startsWith("#") ? url.hash.slice(1) : url.hash);

export class RemoteBackendUrlMissingError extends Schema.TaggedError<RemoteBackendUrlMissingError>()(
  "RemoteBackendUrlMissingError",
  {},
) {
  override get message(): string {
    return "Enter the address of the computer.";
  }
}

export class RemotePairingUrlInvalidError extends Schema.TaggedError<RemotePairingUrlInvalidError>()(
  "RemotePairingUrlInvalidError",
  {
    cause: Schema.optional(Schema.Defect()),
    protocol: Schema.optional(Schema.String),
    /** The link's server key (`sk`) is missing a part, repeated, misplaced or unusable. */
    serverKey: Schema.optional(Schema.Literal(true)),
  },
) {
  override get message(): string {
    return this.serverKey === true
      ? "This pairing link's encryption key is damaged. Show a new pairing code on the Mac and scan or copy it again."
      : "This is not a pairing link. Copy the whole link.";
  }
}

export class RemoteBackendUrlInvalidError extends Schema.TaggedError<RemoteBackendUrlInvalidError>()(
  "RemoteBackendUrlInvalidError",
  {
    source: Schema.Literals(["direct-host", "hosted-pairing-host"]),
    cause: Schema.optional(Schema.Defect()),
    protocol: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return "This is not an address SSHCode can use. Enter one like https://my-computer.example.";
  }
}

export class RemotePairingTokenMissingError extends Schema.TaggedError<RemotePairingTokenMissingError>()(
  "RemotePairingTokenMissingError",
  { host: Schema.String },
) {
  override get message(): string {
    return "This pairing link is not complete. Copy the whole link.";
  }
}

export class RemotePairingCodeMissingError extends Schema.TaggedError<RemotePairingCodeMissingError>()(
  "RemotePairingCodeMissingError",
  { host: Schema.String },
) {
  override get message(): string {
    return "Enter a pairing code.";
  }
}

export const RemotePairingTargetError = Schema.Union([
  RemoteBackendUrlMissingError,
  RemotePairingUrlInvalidError,
  RemoteBackendUrlInvalidError,
  RemotePairingTokenMissingError,
  RemotePairingCodeMissingError,
]);
export type RemotePairingTargetError = typeof RemotePairingTargetError.Type;

const hasSupportedRemoteBackendProtocol = (url: URL): boolean =>
  SUPPORTED_REMOTE_BACKEND_PROTOCOLS.has(url.protocol);

function authorityHasUserinfo(urlWithScheme: string): boolean {
  const schemeEnd = urlWithScheme.indexOf("://");
  if (schemeEnd === -1) return false;
  const rest = urlWithScheme.slice(schemeEnd + 3);
  const authorityEnd = rest.search(/[/?#\\]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  return authority.includes("@");
}

export type HostedPairingHostValidation =
  | { readonly ok: true; readonly origin: string; readonly isPrivateNetwork: boolean }
  | { readonly ok: false; readonly reason: "credentials" | "insecure" | "invalid" };

/**
 * Normalizes a hosted pairing link's `host` parameter to an origin (`scheme://host[:port]`).
 * Refuses URLs carrying userinfo (`user@host`) and non-HTTPS addresses outside loopback or
 * private networks.
 */
export const normalizeHostedPairingHost = (rawValue: string): HostedPairingHostValidation => {
  const trimmed = rawValue.trim();
  if (!trimmed) {
    return { ok: false, reason: "invalid" };
  }

  const withoutLeadingSlashes = trimmed.replace(/^\/+/, "");
  const normalizedInput = /^[a-zA-Z][a-zA-Z\d+-]*:\/\//.test(withoutLeadingSlashes)
    ? withoutLeadingSlashes
    : `https://${withoutLeadingSlashes}`;
  if (authorityHasUserinfo(normalizedInput)) {
    return { ok: false, reason: "credentials" };
  }

  let url: URL;
  try {
    url = new URL(normalizedInput);
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (url.username.length > 0 || url.password.length > 0) {
    return { ok: false, reason: "credentials" };
  }
  if (!hasSupportedRemoteBackendProtocol(url)) {
    return { ok: false, reason: "invalid" };
  }
  if (url.protocol === "ws:") {
    url.protocol = "http:";
  } else if (url.protocol === "wss:") {
    url.protocol = "https:";
  }
  if (url.origin === "null") {
    return { ok: false, reason: "invalid" };
  }
  const privateNetwork = isPrivateNetworkHost(url.hostname);
  if (url.protocol !== "https:" && !privateNetwork) {
    return { ok: false, reason: "insecure" };
  }
  return { ok: true, origin: url.origin, isPrivateNetwork: privateNetwork };
};

const normalizeRemoteBaseUrl = (
  rawValue: string,
  source: RemoteBackendUrlInvalidError["source"],
): URL => {
  const trimmed = rawValue.trim();
  if (!trimmed) {
    throw new RemoteBackendUrlMissingError();
  }

  const withoutLeadingSlashes = trimmed.replace(/^\/+/, "");
  const normalizedInput = /^[a-zA-Z][a-zA-Z\d+-]*:\/\//.test(withoutLeadingSlashes)
    ? withoutLeadingSlashes
    : `https://${withoutLeadingSlashes}`;
  if (source === "hosted-pairing-host" && authorityHasUserinfo(normalizedInput)) {
    throw new RemoteBackendUrlInvalidError({ source });
  }
  let url: URL;
  try {
    url = new URL(normalizedInput);
  } catch (cause) {
    throw new RemoteBackendUrlInvalidError({ source, cause });
  }
  if (source === "hosted-pairing-host" && (url.username.length > 0 || url.password.length > 0)) {
    throw new RemoteBackendUrlInvalidError({ source });
  }
  if (!hasSupportedRemoteBackendProtocol(url)) {
    throw new RemoteBackendUrlInvalidError({
      source,
      protocol: url.protocol,
    });
  }
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url;
};

const toHttpBaseUrl = (url: URL): string => {
  const next = new URL(url.toString());
  if (next.protocol === "ws:") {
    next.protocol = "http:";
  } else if (next.protocol === "wss:") {
    next.protocol = "https:";
  }
  next.pathname = "/";
  next.search = "";
  next.hash = "";
  return next.toString();
};

const toWsBaseUrl = (url: URL): string => {
  const next = new URL(url.toString());
  if (next.protocol === "http:") {
    next.protocol = "ws:";
  } else if (next.protocol === "https:") {
    next.protocol = "wss:";
  }
  next.pathname = "/";
  next.search = "";
  next.hash = "";
  return next.toString();
};

export interface ResolvedRemotePairingTarget {
  readonly credential: string;
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
  /** The server's end-to-end key (base64url), when the link carries one. */
  readonly serverKey?: string;
}

export interface HostedPairingRequest {
  readonly host: string;
  readonly token: string;
  readonly label: string;
  readonly serverKey?: string;
}

export const getPairingTokenFromUrl = (url: URL): string | null => {
  const hashToken = readHashParams(url).get(PAIRING_TOKEN_PARAM)?.trim() ?? "";
  if (hashToken.length > 0) {
    return hashToken;
  }

  const searchToken = url.searchParams.get(PAIRING_TOKEN_PARAM)?.trim() ?? "";
  return searchToken.length > 0 ? searchToken : null;
};

/**
 * The 32 bytes of a pairing link's server key, or `RemotePairingUrlInvalidError` (`serverKey`)
 * for one that is malformed or that no server could hold (a small-order or non-canonical point).
 * The one check web, desktop and phone apply before a pairing code is spent.
 */
export const decodePairingServerKey = (value: string): Uint8Array => {
  const decoded = PAIRING_SERVER_KEY_PATTERN.test(value) ? Base64Url.decode(value) : undefined;
  if (decoded === undefined || Result.isFailure(decoded) || decoded.success.length !== 32) {
    throw new RemotePairingUrlInvalidError({ serverKey: true });
  }
  const key = decoded.success;
  const hex = Array.from(key, (byte) => byte.toString(16).padStart(2, "0")).join("");
  // The top bit is never set in a public key, and a value of p = 2^255 - 19 or more is not
  // canonical (p is ed ff .. ff 7f little-endian).
  const atLeastP =
    key[0]! >= 0xed && key[31] === 0x7f && key.subarray(1, 31).every((b) => b === 0xff);
  if ((key[31]! & 0x80) !== 0 || atLeastP || UNUSABLE_SERVER_KEYS.has(hex)) {
    throw new RemotePairingUrlInvalidError({ serverKey: true });
  }
  return key;
};

/**
 * The server key a pairing link carries, or undefined without one. A key that is there but is
 * not a usable one, more than one, or one in the query fails the link: dropping it would
 * quietly trust whoever answers first, and the server makes exactly one, in the fragment.
 */
export const getPairingServerKeyFromUrl = (url: URL): string | undefined => {
  if (url.searchParams.has(PAIRING_SERVER_KEY_PARAM)) {
    throw new RemotePairingUrlInvalidError({ serverKey: true });
  }
  const values = readHashParams(url).getAll(PAIRING_SERVER_KEY_PARAM);
  if (values.length === 0) return undefined;
  if (values.length > 1) throw new RemotePairingUrlInvalidError({ serverKey: true });
  decodePairingServerKey(values[0]!);
  return values[0]!;
};

/** The link without its code and key, for the address bar and history. */
export const stripPairingTokenFromUrl = (url: URL): URL => {
  const next = new URL(url.toString());
  const hashParams = readHashParams(next);
  if (hashParams.has(PAIRING_TOKEN_PARAM) || hashParams.has(PAIRING_SERVER_KEY_PARAM)) {
    hashParams.delete(PAIRING_TOKEN_PARAM);
    hashParams.delete(PAIRING_SERVER_KEY_PARAM);
    next.hash = hashParams.toString();
  }
  next.searchParams.delete(PAIRING_TOKEN_PARAM);
  next.searchParams.delete(PAIRING_SERVER_KEY_PARAM);
  return next;
};

export const setPairingTokenOnUrl = (url: URL, credential: string, serverKey?: string): URL => {
  const next = new URL(url.toString());
  next.searchParams.delete(PAIRING_TOKEN_PARAM);
  next.searchParams.delete(PAIRING_SERVER_KEY_PARAM);
  const hash = new URLSearchParams([[PAIRING_TOKEN_PARAM, credential]]);
  if (serverKey !== undefined) hash.set(PAIRING_SERVER_KEY_PARAM, serverKey);
  next.hash = hash.toString();
  return next;
};

export const readHostedPairingRequest = (url: URL): HostedPairingRequest | null => {
  const host = url.searchParams.get(HOSTED_PAIRING_HOST_PARAM)?.trim() ?? "";
  const token = getPairingTokenFromUrl(url)?.trim() ?? "";
  const label = url.searchParams.get(HOSTED_PAIRING_LABEL_PARAM)?.trim() ?? "";

  if (!host || !token) {
    return null;
  }
  const serverKey = getPairingServerKeyFromUrl(url);

  return {
    host,
    token,
    label,
    ...(serverKey === undefined ? {} : { serverKey }),
  };
};

export const resolveRemotePairingTarget = (input: {
  readonly pairingUrl?: string;
  readonly host?: string;
  readonly pairingCode?: string;
  /** With `host` and `pairingCode`: the key of a scanned link those fields came from. */
  readonly serverKey?: string;
}): ResolvedRemotePairingTarget => {
  const pairingUrl = input.pairingUrl?.trim() ?? "";
  if (pairingUrl.length > 0) {
    let url: URL;
    try {
      url = new URL(pairingUrl);
    } catch (cause) {
      throw new RemotePairingUrlInvalidError({ cause });
    }
    if (!hasSupportedRemoteBackendProtocol(url)) {
      throw new RemotePairingUrlInvalidError({
        protocol: url.protocol,
      });
    }
    const hostedPairingRequest = readHostedPairingRequest(url);
    if (hostedPairingRequest) {
      const hostedBackendUrl = normalizeRemoteBaseUrl(
        hostedPairingRequest.host,
        "hosted-pairing-host",
      );
      return {
        credential: hostedPairingRequest.token,
        httpBaseUrl: toHttpBaseUrl(hostedBackendUrl),
        wsBaseUrl: toWsBaseUrl(hostedBackendUrl),
        ...(hostedPairingRequest.serverKey === undefined
          ? {}
          : { serverKey: hostedPairingRequest.serverKey }),
      };
    }

    const credential = getPairingTokenFromUrl(url) ?? "";
    if (!credential) {
      throw new RemotePairingTokenMissingError({ host: url.host });
    }
    const serverKey = getPairingServerKeyFromUrl(url);
    return {
      credential,
      httpBaseUrl: toHttpBaseUrl(url),
      wsBaseUrl: toWsBaseUrl(url),
      ...(serverKey === undefined ? {} : { serverKey }),
    };
  }

  const host = input.host?.trim() ?? "";
  const pairingCode = input.pairingCode?.trim() ?? "";
  if (!host) {
    throw new RemoteBackendUrlMissingError();
  }
  const normalizedHost = normalizeRemoteBaseUrl(host, "direct-host");
  if (!pairingCode) {
    throw new RemotePairingCodeMissingError({ host: normalizedHost.host });
  }

  const serverKey = input.serverKey?.trim();
  if (serverKey !== undefined) decodePairingServerKey(serverKey);

  return {
    credential: pairingCode,
    httpBaseUrl: toHttpBaseUrl(normalizedHost),
    wsBaseUrl: toWsBaseUrl(normalizedHost),
    ...(serverKey === undefined ? {} : { serverKey }),
  };
};
