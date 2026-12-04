import * as Option from "effect/Option";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";

const FORWARDING_HEADERS = [
  "cf-connecting-ip",
  "cf-ray",
  "x-forwarded-for",
  "x-real-ip",
  "forwarded",
  "x-forwarded-host",
  "x-forwarded-proto",
];

export function isLoopbackHostname(hostname: string): boolean {
  return ["localhost", "127.0.0.1", "::1"].includes(
    hostname
      .trim()
      .toLowerCase()
      .replace(/^\[(.*)\]$/, "$1"),
  );
}

/** Forwarded requests can arrive from loopback. Socket locality never overrides proxy evidence. */
export function requestProvenance(input: {
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly hostname: string | undefined;
  readonly remoteAddress: string | undefined;
  readonly protocol?: string | undefined;
}) {
  const hostLocal = input.hostname !== undefined && isLoopbackHostname(input.hostname);
  return {
    socketLocal: ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(input.remoteAddress ?? ""),
    hostLocal,
    localhostHost: hostLocal || (input.hostname?.endsWith(".localhost") ?? false),
    proxied: FORWARDING_HEADERS.some((name) => input.headers[name] !== undefined),
    origin: input.headers.origin,
    protocol: input.protocol,
  };
}

function parseHostHeaderHostname(host: string | undefined): string | undefined {
  if (host === undefined) return undefined;
  const trimmed = host.trim();
  if (trimmed.length === 0 || /[/\\?#@\s]/.test(trimmed)) return undefined;
  try {
    const parsed = new URL(`http://${trimmed}`);
    return parsed.username || parsed.password || parsed.pathname !== "/"
      ? undefined
      : parsed.hostname;
  } catch {
    return undefined;
  }
}

function requestProtocol(request: HttpServerRequest.HttpServerRequest): string {
  if (
    request.headers["x-forwarded-proto"]?.toLowerCase() === "https" ||
    request.originalUrl.toLowerCase().startsWith("https://")
  ) {
    return "https:";
  }
  return "http:";
}

export function httpRequestProvenance(request: HttpServerRequest.HttpServerRequest) {
  return requestProvenance({
    headers: request.headers,
    hostname: parseHostHeaderHostname(request.headers.host),
    remoteAddress: Option.getOrUndefined(request.remoteAddress),
    protocol: requestProtocol(request),
  });
}

/** Host-only transport policy for cookies, including local development hostnames. */
export const hasDirectLocalHost = (request: ReturnType<typeof requestProvenance>) =>
  !request.proxied && request.localhostHost;

/** Local capabilities require both the original loopback host and a direct loopback socket. */
export const isDirectLocalRequest = (request: ReturnType<typeof requestProvenance>) =>
  !request.proxied && request.hostLocal && request.socketLocal;
