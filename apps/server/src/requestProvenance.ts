import * as NodeOS from "node:os";
import * as Option from "effect/Option";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import {
  isPrivateNetworkHost,
  isSharedAddressSpaceHost,
  isTailnetHost,
} from "@t3tools/shared/hostClassification";

import { isOwnerSession } from "./auth/ownerAccess.ts";
import type { AuthenticatedSession } from "./auth/EnvironmentAuth.ts";
import { isTrustedOwnerKey, noteOwnerPhoneSession } from "./auth/TrustedOwnerKeys.ts";

const FORWARDING_HEADERS = new Set([
  "cf-connecting-ip",
  "cf-ray",
  "x-forwarded-for",
  "x-real-ip",
  "forwarded",
  "x-forwarded-host",
  "x-forwarded-proto",
  "via",
  "cdn-loop",
  "true-client-ip",
  "x-client-ip",
  "x-cluster-client-ip",
  "fastly-client-ip",
  "fly-client-ip",
  "x-envoy-external-address",
  "x-original-forwarded-for",
  "x-original-host",
  "x-original-url",
  "x-proxy-id",
]);

const FORWARDING_HEADER_PREFIXES = ["cf-", "x-forwarded-", "x-t3-relay-", "tailscale-"] as const;

function isForwardingHeaderName(lowerName: string): boolean {
  return (
    FORWARDING_HEADERS.has(lowerName) ||
    FORWARDING_HEADER_PREFIXES.some((prefix) => lowerName.startsWith(prefix))
  );
}

function readHeaderCaseInsensitive(
  headers: Readonly<Record<string, string | undefined>>,
  targetLowerName: string,
): string | undefined {
  const direct = headers[targetLowerName];
  if (direct !== undefined) return direct;
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined && name.toLowerCase() === targetLowerName) {
      return value;
    }
  }
  return undefined;
}

function hasForwardingHeader(headers: Readonly<Record<string, string | undefined>>): boolean {
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined && isForwardingHeaderName(name.toLowerCase())) {
      return true;
    }
  }
  return false;
}

function parseIpv4Octets(input: string): readonly [number, number, number, number] | undefined {
  const parts = input.split(".");
  if (parts.length !== 4) return undefined;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return undefined;
    const value = Number(part);
    if (value < 0 || value > 255) return undefined;
    octets.push(value);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!] as const;
}

function parseIpv6Groups(input: string): ReadonlyArray<number> | undefined {
  const zoneIndex = input.indexOf("%");
  const withoutZone = zoneIndex === -1 ? input : input.slice(0, zoneIndex);
  if (withoutZone.length === 0 || !withoutZone.includes(":")) return undefined;

  const halves = withoutZone.split("::");
  if (halves.length > 2) return undefined;

  const parseSide = (
    side: string,
    allowEmbeddedIpv4: boolean,
  ): ReadonlyArray<number> | undefined => {
    if (side.length === 0) return [];
    const tokens = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (allowEmbeddedIpv4 && i === tokens.length - 1 && token.includes(".")) {
        const ipv4 = parseIpv4Octets(token);
        if (ipv4 === undefined) return undefined;
        groups.push((ipv4[0] << 8) | ipv4[1], (ipv4[2] << 8) | ipv4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return undefined;
        groups.push(Number.parseInt(token, 16));
      }
    }
    return groups;
  };

  if (halves.length === 1) {
    const groups = parseSide(halves[0]!, true);
    return groups !== undefined && groups.length === 8 ? groups : undefined;
  }

  const left = parseSide(halves[0]!, false);
  const right = parseSide(halves[1]!, true);
  if (left === undefined || right === undefined) return undefined;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return undefined;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

/** Matches IPv4 127.0.0.0/8, IPv6 ::1 (any form), and IPv4-mapped IPv6 loopback addresses. */
export function isLoopbackIpAddress(address: string): boolean {
  const normalized = address
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1");
  if (normalized.length === 0) return false;

  const ipv4 = parseIpv4Octets(normalized);
  if (ipv4 !== undefined) return ipv4[0] === 127;

  const ipv6 = parseIpv6Groups(normalized);
  if (ipv6 === undefined) return false;

  if (
    ipv6[0] === 0 &&
    ipv6[1] === 0 &&
    ipv6[2] === 0 &&
    ipv6[3] === 0 &&
    ipv6[4] === 0 &&
    ipv6[5] === 0 &&
    ipv6[6] === 0 &&
    ipv6[7] === 1
  ) {
    return true;
  }

  return (
    ipv6[0] === 0 &&
    ipv6[1] === 0 &&
    ipv6[2] === 0 &&
    ipv6[3] === 0 &&
    ipv6[4] === 0 &&
    ipv6[5] === 0xffff &&
    ipv6[6]! >> 8 === 127
  );
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, "$1");
  return normalized === "localhost" || isLoopbackIpAddress(normalized);
}

/** Forwarded requests can arrive from loopback. Socket locality never overrides proxy evidence. */
export function requestProvenance(input: {
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly hostname: string | undefined;
  readonly remoteAddress: string | undefined;
  readonly protocol?: string | undefined;
}) {
  const normalizedHost = input.hostname?.trim().toLowerCase();
  const hasHost = normalizedHost !== undefined && normalizedHost.length > 0;
  const normalizedRemote = input.remoteAddress?.trim();
  const hasRemoteAddress = normalizedRemote !== undefined && normalizedRemote.length > 0;
  const hostLocal = hasHost && isLoopbackHostname(normalizedHost);
  return {
    socketLocal: hasRemoteAddress && isLoopbackIpAddress(normalizedRemote),
    hostLocal,
    hasHost,
    hasRemoteAddress,
    localhostHost:
      hostLocal ||
      (hasHost &&
        normalizedHost.length > ".localhost".length &&
        normalizedHost.endsWith(".localhost") &&
        !normalizedHost.startsWith(".")),
    proxied: hasForwardingHeader(input.headers),
    // A peer address that belongs to this machine (a local process, e.g. a tunnel the
    // relay repointed at this machine's own LAN or tailnet address) is not a remote peer.
    socketSelf:
      hasRemoteAddress &&
      !isLoopbackIpAddress(normalizedRemote) &&
      isThisMachinesAddress(normalizedRemote),
    origin: readHeaderCaseInsensitive(input.headers, "origin"),
    protocol: input.protocol,
  };
}

function extractRawHostPart(trimmedHost: string): string {
  if (trimmedHost.startsWith("[")) {
    const close = trimmedHost.indexOf("]");
    return close === -1 ? trimmedHost : trimmedHost.slice(0, close + 1);
  }
  const colon = trimmedHost.indexOf(":");
  return colon === -1 ? trimmedHost : trimmedHost.slice(0, colon);
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function parseHostHeaderHostname(host: string | undefined): string | undefined {
  if (host === undefined) return undefined;
  const trimmed = host.trim();
  if (trimmed.length === 0 || /[/\\?#@,\s]/.test(trimmed) || hasControlChar(trimmed)) {
    return undefined;
  }
  try {
    const parsed = new URL(`http://${trimmed}`);
    if (parsed.username || parsed.password || parsed.pathname !== "/") {
      return undefined;
    }
    // Reject obfuscated IPv4 literals (decimal, hex, octal, short forms like 127.1)
    // that WHATWG URL normalizes into dotted-quad loopback addresses.
    if (parseIpv4Octets(parsed.hostname) !== undefined) {
      if (extractRawHostPart(trimmed).toLowerCase() !== parsed.hostname) {
        return undefined;
      }
    }
    return parsed.hostname;
  } catch {
    return undefined;
  }
}

function requestProtocol(request: HttpServerRequest.HttpServerRequest): string {
  const forwardedProto = readHeaderCaseInsensitive(request.headers, "x-forwarded-proto")
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  const forwarded = readHeaderCaseInsensitive(request.headers, "forwarded");
  if (
    forwardedProto === "https" ||
    (forwarded !== undefined && /(?:^|[;,\s])proto\s*=\s*"?https"?(?:$|[;,\s])/i.test(forwarded)) ||
    request.originalUrl.toLowerCase().startsWith("https://")
  ) {
    return "https:";
  }
  return "http:";
}

export function httpRequestProvenance(request: HttpServerRequest.HttpServerRequest) {
  return requestProvenance({
    headers: request.headers,
    hostname: parseHostHeaderHostname(readHeaderCaseInsensitive(request.headers, "host")),
    remoteAddress: Option.getOrUndefined(request.remoteAddress),
    protocol: requestProtocol(request),
  });
}

/**
 * Whether a request comes straight from this machine, its LAN or its tailnet. A tunnel or proxy
 * reaches the server from a near address too, and only the headers it adds show it.
 */
export function isDirectNetworkRequest(request: HttpServerRequest.HttpServerRequest): boolean {
  const address = Option.getOrElse(request.remoteAddress, () => "").replace(/^::ffff:/i, "");
  return (
    address !== "" &&
    !httpRequestProvenance(request).proxied &&
    (isPrivateNetworkHost(address) || isSharedAddressSpaceHost(address) || isTailnetHost(address))
  );
}

/** Host-only transport policy for cookies, including local development hostnames. */
export const hasDirectLocalHost = (request: ReturnType<typeof requestProvenance>) =>
  !request.proxied && request.localhostHost;

/** Local capabilities require both the original loopback host and a direct loopback socket. */
export const isDirectLocalRequest = (request: ReturnType<typeof requestProvenance>) =>
  !request.proxied && request.hostLocal && request.socketLocal;

/**
 * Direct transport route with no proxy evidence, known peer and Host, and consistent
 * locality (direct loopback-to-loopback, or direct non-loopback peer to non-loopback Host).
 */
export const isDirectOwnerRoute = (request: ReturnType<typeof requestProvenance>) =>
  !request.proxied &&
  request.hasRemoteAddress &&
  request.hasHost &&
  request.socketLocal === request.hostLocal;

/**
 * Direct-owner proof combining an authenticated owner session with transport provenance.
 * Desktop bootstrap is local-machine only; direct T3 Connect owner phones arrive from a
 * non-loopback peer that is not this machine. T3 Connect phones count only through a key the
 * owner added on the Mac, and only inside the end-to-end encrypted socket (blocking loopback tunnel repoints even with stripped forwarding headers);
 * owner-paired grants require a direct route.
 */
export function isDirectOwnerProof(
  session: Pick<
    AuthenticatedSession,
    "subject" | "method" | "scopes" | "desktopBootstrap" | "proofKeyThumbprint"
  >,
  route: ReturnType<typeof requestProvenance>,
  transport: { readonly encrypted?: boolean } = {},
): boolean {
  if (!isOwnerSession(session)) return false;
  // A trusted phone key stands in for the route only inside the end-to-end encrypted
  // socket. On plaintext the relay could take the socket over after the phone signs in.
  if (transport.encrypted === true && isTrustedOwnerPhone(session)) return true;
  return isDirectOwnerRouteProof(session, route);
}

const isOwnerPhoneSession = (
  session: Pick<AuthenticatedSession, "subject" | "method" | "proofKeyThumbprint">,
) =>
  session.subject === "cloud-connect" &&
  session.method === "dpop-access-token" &&
  (session.proofKeyThumbprint?.trim().length ?? 0) > 0;

/** The owner's phone by its DPoP key, trusted on the Mac or on a direct route. */
function isTrustedOwnerPhone(
  session: Pick<AuthenticatedSession, "subject" | "method" | "proofKeyThumbprint">,
): boolean {
  return isOwnerPhoneSession(session) && isTrustedOwnerKey(session.proofKeyThumbprint);
}

/** Called when an owner phone connects, so adding or removing its key can end its sessions. */
export function noteOwnerPhone(
  session: Pick<
    AuthenticatedSession,
    "sessionId" | "subject" | "method" | "scopes" | "desktopBootstrap" | "proofKeyThumbprint"
  >,
): void {
  if (!isOwnerPhoneSession(session) || !isOwnerSession(session)) return;
  noteOwnerPhoneSession(session.proofKeyThumbprint, session.sessionId);
}

function isDirectOwnerRouteProof(
  session: Pick<
    AuthenticatedSession,
    "subject" | "method" | "scopes" | "desktopBootstrap" | "proofKeyThumbprint"
  >,
  route: ReturnType<typeof requestProvenance>,
): boolean {
  if (!isDirectOwnerRoute(route)) return false;
  if (session.desktopBootstrap === true) return route.socketLocal && route.hostLocal;
  // A local process reaching this machine's own LAN or tailnet address is not a remote peer.
  if (route.socketSelf) return false;
  // T3 Connect sessions are minted by the relay for any key it names, and the relay
  // can reach this server from another of the owner's machines through that machine's
  // tunnel. A phone gets owner rights only through a key the owner added, inside the
  // encrypted socket (above), never from the route.
  if (session.subject === "cloud-connect") return false;
  return true;
}

let ownAddresses: { readonly at: number; readonly set: ReadonlySet<string> } | undefined;
let ownAddressesOverride: ReadonlySet<string> | undefined;

/** Tests: pretend these are this machine's interface addresses. */
export function setThisMachinesAddressesForTest(addresses: ReadonlyArray<string> | undefined) {
  ownAddressesOverride = addresses === undefined ? undefined : new Set(addresses.map(plainAddress));
}

const plainAddress = (address: string) =>
  address
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/u, "$1")
    .replace(/%.*$/u, "")
    .replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/u, "$1");

function isThisMachinesAddress(address: string): boolean {
  const target = plainAddress(address);
  if (ownAddressesOverride !== undefined) return ownAddressesOverride.has(target);
  // @effect-diagnostics-next-line globalDate:off - a 5 s cache for a synchronous check
  const now = Date.now();
  if (ownAddresses === undefined || now - ownAddresses.at > 5_000) {
    const set = new Set<string>();
    for (const entries of Object.values(NodeOS.networkInterfaces())) {
      for (const entry of entries ?? []) set.add(plainAddress(entry.address));
    }
    ownAddresses = { at: now, set };
  }
  return ownAddresses.set.has(target);
}
