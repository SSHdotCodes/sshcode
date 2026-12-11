import {
  credentialConnectionId,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";

export const MAX_LAUNCH_HINT_BOOTSTRAP_FRAMES = 8;
export const MAX_LAUNCH_HINT_BOOTSTRAP_FRAME_BYTES = 64 * 1024;

/**
 * Marks a hint this build wrote. The native side opens an unmarked hint that uses a relay-minted
 * token (`remoteDpopTokens`) never: older builds wrote those for T3 Connect sockets, which now
 * connect encrypted only. Change it only together with `T3EarlySocket.hintFormat` in Swift.
 */
export const LAUNCH_HINT_FORMAT = "sshcode-early-socket/2";

const utf8Encoder = new TextEncoder();

/**
 * What the iOS app needs to open this socket at its next launch, before JS loads. It holds no
 * secret: `credential` names the connection catalog entry in the Keychain that holds the token.
 */
export interface LaunchHint {
  readonly format: typeof LAUNCH_HINT_FORMAT;
  /**
   * `relay` is a T3 Connect route. This build writes none, since a T3 Connect route tries the
   * encrypted socket first at every launch, and the native side opens only `direct` hints.
   */
  readonly route: "direct" | "relay";
  /** `hostname:port` of `url`; the native side opens the hint only when they match. */
  readonly address: string;
  readonly url: string;
  readonly protocols: ReadonlyArray<string>;
  readonly environmentId: string;
  readonly scheme: "Bearer" | "DPoP";
  readonly credential: {
    readonly store: "credentials" | "remoteDpopTokens";
    readonly key: string;
  };
  readonly bootstrapFrames?: ReadonlyArray<string>;
}

export interface LaunchHintOptions {
  readonly protocols?: ReadonlyArray<string>;
  readonly bootstrapFrames?: ReadonlyArray<string>;
}

/**
 * Whether an address proves its host across network changes (TLS or loopback), so sending a
 * credential or pipelined bootstrap frames before checking the descriptor is safe.
 */
export function addressKeepsItsHost(httpOrWsUrl: string): boolean {
  try {
    const url = new URL(httpOrWsUrl);
    if (url.protocol === "https:" || url.protocol === "wss:") return true;
    if (url.protocol === "http:" || url.protocol === "ws:") {
      return isLocalLoopbackHost(url.hostname);
    }
    return false;
  } catch {
    return false;
  }
}

function isSafeEarlySocketUrl(socketUrl: string): boolean {
  try {
    const url = new URL(socketUrl);
    if (url.protocol === "wss:") return true;
    if (url.protocol === "ws:") return isLocalLoopbackHost(url.hostname);
    return false;
  } catch {
    return false;
  }
}

/** `hostname:port` of a socket address, the form the native side compares. */
export function launchHintAddress(socketUrl: string): string | null {
  try {
    const url = new URL(socketUrl);
    const port = url.port !== "" ? url.port : url.protocol === "wss:" ? "443" : "80";
    const host = url.hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1");
    return host.length === 0 ? null : `${host}:${port}`;
  } catch {
    return null;
  }
}

function authorizationHeader(
  headers: Readonly<Record<string, string>> | undefined,
): string | undefined {
  if (headers === undefined) return undefined;
  if (headers.authorization !== undefined) return headers.authorization;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "authorization") return value;
  }
  return undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Validates optional Effect RPC `Request` bootstrap frames: JSON objects with
 * `_tag === "Request"` and non-empty string `id` and `tag`, bounded per-frame byte size,
 * capped at `MAX_LAUNCH_HINT_BOOTSTRAP_FRAMES`.
 */
export function validateBootstrapFrames(
  frames: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> {
  if (frames === undefined || frames.length === 0) return [];
  const valid: Array<string> = [];
  for (const frame of frames) {
    if (valid.length >= MAX_LAUNCH_HINT_BOOTSTRAP_FRAMES) break;
    if (typeof frame !== "string" || frame.trim().length === 0) continue;
    if (utf8Encoder.encode(frame).byteLength > MAX_LAUNCH_HINT_BOOTSTRAP_FRAME_BYTES) continue;
    try {
      const parsed: unknown = JSON.parse(frame);
      if (
        !isPlainRecord(parsed) ||
        parsed._tag !== "Request" ||
        !isNonEmptyString(parsed.id) ||
        !isNonEmptyString(parsed.tag)
      ) {
        continue;
      }
      valid.push(frame);
    } catch {
      // Skip malformed frames rather than sending broken JSON-RPC over the early socket.
    }
  }
  return valid;
}

/**
 * The launch hint for a validated header socket, or null when it must not open early:
 * - T3 Connect routes connect inside the encrypted socket, so their plaintext one never opens
 *   before JavaScript has tried that.
 * - E2E routes (`prepared.e2e === true`) run an encrypted Noise handshake, not header RPC auth.
 * - Only an address that proves its host (TLS or loopback) may receive credentials or bootstrap
 *   frames without a preflight `GET /.well-known/t3/environment` check.
 */
export function launchHintFor(
  prepared: PreparedConnection,
  socketUrl: string,
  options?: LaunchHintOptions,
): LaunchHint | null {
  const authorization = prepared.httpAuthorization;
  const address = launchHintAddress(socketUrl);
  if (
    prepared.e2e === true ||
    prepared.target._tag === "RelayConnectionTarget" ||
    address === null ||
    authorization === null ||
    !addressKeepsItsHost(prepared.httpBaseUrl) ||
    !isSafeEarlySocketUrl(socketUrl)
  ) {
    return null;
  }
  const scheme = authorization._tag === "Bearer" ? "Bearer" : "DPoP";
  const token = authorization._tag === "Bearer" ? authorization.token : authorization.accessToken;
  if (authorizationHeader(prepared.socketHeaders) !== `${scheme} ${token}`) return null;
  const credential =
    authorization._tag === "Dpop"
      ? { store: "remoteDpopTokens" as const, key: prepared.environmentId }
      : prepared.target._tag === "BearerConnectionTarget"
        ? {
            store: "credentials" as const,
            key: credentialConnectionId(prepared.target.connectionId),
          }
        : null;
  if (credential === null) return null;
  const bootstrapFrames = validateBootstrapFrames(options?.bootstrapFrames);
  return {
    format: LAUNCH_HINT_FORMAT,
    route: "direct",
    address,
    url: socketUrl,
    protocols: options?.protocols !== undefined ? [...options.protocols] : [],
    environmentId: prepared.environmentId,
    scheme,
    credential,
    ...(bootstrapFrames.length > 0 ? { bootstrapFrames } : {}),
  };
}

/** The hint as the native module stores it. */
export function launchHintJson(
  prepared: PreparedConnection,
  socketUrl: string,
  options?: LaunchHintOptions,
): string | null {
  const hint = launchHintFor(prepared, socketUrl, options);
  return hint === null ? null : JSON.stringify(hint);
}
