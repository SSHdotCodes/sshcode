import { isLocalLoopbackHost, normalizeHostname } from "../../hostClassification.ts";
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

export function frameMessage1(message: Uint8Array, enroll: boolean): Uint8Array {
  if (message.length !== (enroll ? 48 : 32)) throw new Error("Invalid E2E message 1");
  const packet = new Uint8Array(6 + message.length);
  packet.set([0x54, 0x33, 0x45, 0x32, 1, enroll ? 2 : 1]);
  packet.set(message, 6);
  return packet;
}

export function message2Body(packet: Uint8Array): Uint8Array {
  if (packet[0] !== 2 || packet.length < 97 || packet.length > 1024) {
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

function validateVersion(value: Record<string, unknown>) {
  // This implementation supports only v1, so the higher common version can never exceed 1.
  if (
    value.v !== 1 ||
    typeof value.vmax !== "number" ||
    !Number.isSafeInteger(value.vmax) ||
    value.vmax < 1
  ) {
    throw new Error("Invalid E2E protocol version");
  }
}

export function checkMessage2Payload(codec: StreamTextCodec, payload: Uint8Array) {
  const value = object(decodeJson(codec, payload));
  validateVersion(value);
  if (Object.keys(value).length !== 2) throw new Error("Invalid E2E message 2 payload");
}

export interface E2eReady {
  readonly deviceId: string;
  readonly require: boolean;
  readonly mixed: boolean;
}

export type RemoteCloseReason =
  | "device-unknown"
  | "device-removed"
  | "protocol-incompatible"
  | "web-origin-not-allowed"
  | "server-error"
  | "shutdown";

export function parseRemoteClose(value: Record<string, unknown>) {
  const reason = value.reason;
  if (
    reason !== "device-unknown" &&
    reason !== "device-removed" &&
    reason !== "protocol-incompatible" &&
    reason !== "web-origin-not-allowed" &&
    reason !== "server-error" &&
    reason !== "shutdown"
  )
    throw new Error("Invalid E2E close");
  const message = value.message;
  if (message !== undefined && typeof message !== "string") throw new Error("Invalid E2E close");
  return { reason, message } as const;
}

export function parseFirstRecord(codec: StreamTextCodec, frame: RecordFrame) {
  checkRecordFlags(frame, "server");
  if (frame.kind !== Kind.CONTROL || frame.flags !== FIN) throw new Error("Expected E2E CONTROL");
  const value = object(decodeJson(codec, frame.data));
  if (value.t === "close") return { type: "close", ...parseRemoteClose(value) } as const;
  validateVersion(value);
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
