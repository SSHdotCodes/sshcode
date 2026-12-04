import { isLocalLoopbackHost, normalizeHostname } from "../../hostClassification.ts";
import { KEM_CIPHERTEXT_BYTES, KEM_PUBLIC_KEY_BYTES } from "../kem.ts";
import type { RecordFrame } from "../records.ts";
import {
  checkRecordFlags,
  decodeJson,
  FIN,
  Kind,
  type StreamTextCodec,
} from "../stream-protocol.ts";

export const HANDSHAKE_TIMEOUT_MS = 10_000;

export function resolveOwnerE2eRoute(address: string) {
  const url = new URL(address);
  if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Invalid E2E route");
  }
  const hostname = normalizeHostname(url.hostname);
  if (
    !url.hostname.endsWith("..") &&
    (isLocalLoopbackHost(hostname) ||
      (hostname.endsWith(".localhost") && hostname.split(".").every(Boolean)))
  ) {
    return { kind: "loopback" } as const;
  }
  const scheme = url.protocol === "https:" || url.protocol === "wss:" ? "wss" : "ws";
  return { kind: "encrypted", url: `${scheme}://${url.host}/api/e2e/ws` } as const;
}

/** Message 2 of the hybrid handshake also carries the sealed ML-KEM ciphertext. */
const HYBRID_MESSAGE_2_EXTRA = KEM_CIPHERTEXT_BYTES + 16;

/**
 * `offer` frames protocol version 2, the hybrid handshake: the newest version this client
 * runs, which both sides hash into the prologue. Enrollment has no version 2.
 */
export function frameMessage1(message: Uint8Array, enroll: boolean, offer?: number): Uint8Array {
  if (offer !== undefined) {
    if (enroll || offer < 2 || offer > 0xff || message.length !== 32 + KEM_PUBLIC_KEY_BYTES) {
      throw new Error("Invalid E2E message 1");
    }
    const packet = new Uint8Array(7 + message.length);
    packet.set([0x54, 0x33, 0x45, 0x32, 2, 1, offer]);
    packet.set(message, 7);
    return packet;
  }
  if (message.length !== (enroll ? 48 : 32)) throw new Error("Invalid E2E message 1");
  const packet = new Uint8Array(6 + message.length);
  packet.set([0x54, 0x33, 0x45, 0x32, 1, enroll ? 2 : 1]);
  packet.set(message, 6);
  return packet;
}

export function message2Body(packet: Uint8Array, hybrid = false): Uint8Array {
  const extra = hybrid ? HYBRID_MESSAGE_2_EXTRA : 0;
  if (packet[0] !== 2 || packet.length < 97 + extra || packet.length > 1024 + extra) {
    throw new Error("Invalid E2E message 2");
  }
  return packet.subarray(1);
}

export function frameMessage3(message: Uint8Array): Uint8Array {
  if (message.length + 1 > 4096) throw new Error("Invalid E2E message 3");
  const packet = new Uint8Array(1 + message.length);
  packet[0] = 3;
  packet.set(message, 1);
  return packet;
}

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Invalid E2E message");
  }
  return value as Record<string, unknown>;
}

/** `v` must be the version this handshake runs. Returns `vmax`, the newest the server runs. */
function validateVersion(value: Record<string, unknown>, version: number): number {
  if (
    value.v !== version ||
    typeof value.vmax !== "number" ||
    !Number.isSafeInteger(value.vmax) ||
    value.vmax < version
  ) {
    throw new Error("Invalid E2E protocol version");
  }
  return value.vmax;
}

/** Returns the newest version the server says it runs, sealed under its static key. */
export function checkMessage2Payload(
  codec: StreamTextCodec,
  payload: Uint8Array,
  version = 1,
): number {
  const value = object(decodeJson(codec, payload));
  const newest = validateVersion(value, version);
  if (Object.keys(value).length !== 2) throw new Error("Invalid E2E message 2 payload");
  return newest;
}

export interface E2eReady {
  readonly deviceId: string;
  readonly require: boolean;
  readonly mixed: boolean;
  /** The protocol version this session runs: 2 is the hybrid handshake. */
  readonly version: number;
}

export type RemoteCloseReason =
  | "device-unknown"
  | "device-removed"
  | "protocol-incompatible"
  | "web-origin-not-allowed"
  | "server-error"
  | "shutdown"
  /** Session mode: the login this socket carried was refused, revoked or expired. */
  | "session-invalid";

/**
 * Session mode: the login a client with no pin carries inside message 3. `url` is the path and
 * query its `/ws` upgrade would have had, with its socket ticket; `authorization` is the header
 * of a platform that sends its access token instead. `dpop` is a proof of the login's key made
 * for this one handshake (`SessionLogin`): it names the encrypted socket and the handshake
 * hash, so it opens nothing anywhere else.
 */
export interface SessionCredential {
  readonly url: string;
  readonly authorization?: string;
  readonly dpop: string;
}

/**
 * Makes the login for one handshake. `handshake` is the transcript hash after message 2,
 * base64url, which the login's proof must name. Message 3 is encrypted to whoever answered
 * message 2; on first use that may be someone other than the server, and this is what keeps a
 * login they read from being any use to them.
 */
export type SessionLogin = (handshake: string) => Promise<SessionCredential>;

export function parseRemoteClose(value: Record<string, unknown>) {
  const reason = value.reason;
  if (
    reason !== "device-unknown" &&
    reason !== "device-removed" &&
    reason !== "protocol-incompatible" &&
    reason !== "web-origin-not-allowed" &&
    reason !== "server-error" &&
    reason !== "shutdown" &&
    reason !== "session-invalid"
  )
    throw new Error("Invalid E2E close");
  const message = value.message;
  if (message !== undefined && typeof message !== "string") throw new Error("Invalid E2E close");
  return { reason, message } as const;
}

export function parseFirstRecord(codec: StreamTextCodec, frame: RecordFrame, version = 1) {
  checkRecordFlags(frame, "server");
  if (frame.kind !== Kind.CONTROL || frame.flags !== FIN) throw new Error("Expected E2E CONTROL");
  const value = object(decodeJson(codec, frame.data));
  if (value.t === "close") return { type: "close", ...parseRemoteClose(value) } as const;
  const newest = validateVersion(value, version);
  if (
    value.t !== "ready" ||
    typeof value.deviceId !== "string" ||
    !value.deviceId.length ||
    typeof value.require !== "boolean" ||
    typeof value.mixed !== "boolean"
  ) {
    throw new Error("Invalid E2E ready");
  }
  return {
    type: "ready",
    deviceId: value.deviceId,
    require: value.require,
    mixed: value.mixed,
    newest,
  } as const;
}

const deviceChanges = [
  "added",
  "removed",
  "require-on",
  "require-off",
  "reset",
  "web-origin-added",
  "web-origin-removed",
  "guests-on",
  "outside-agents-on",
  "plaintext-allowed",
] as const;

export interface E2eDevicesChanged {
  readonly type: "devices-changed";
  readonly change: (typeof deviceChanges)[number];
  readonly label: string;
  readonly at: string;
}

export function parseDevicesChanged(value: Record<string, unknown>): E2eDevicesChanged {
  const change = deviceChanges.find((kind) => kind === value.change);
  if (!change || typeof value.label !== "string" || typeof value.at !== "string") {
    throw new Error("Invalid E2E device change");
  }
  return { type: "devices-changed", change, label: value.label, at: value.at };
}
