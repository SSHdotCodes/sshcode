/**
 * The end-to-end encrypted socket, `GET /api/e2e/ws` (design v3 §4.3-§4.6,
 * amendments A-E5). One socket runs one Noise handshake and then one record
 * session; RPC rides inside as records and runs on the existing RPC server
 * through an inner socket.
 *
 * Per socket: UPGRADE → AWAIT_M1 (3 s) → AWAIT_M3 (10 s) → AUTHORIZE →
 * SESSION (context, `ready`) → OPEN → CLOSED. Until `ready` the client may send
 * nothing after message 3; anything it sends early closes the socket.
 *
 * AUTHORIZE accepts an enrolled device key, or, in session mode, a client whose
 * key is unknown but whose message 3 carries the login `/ws` would accept. A
 * session-mode socket is that login with encrypted transport: its scopes, its
 * revocation, nothing stored. It is how clients encrypt by default; an enrolled
 * device is what require mode needs.
 *
 * Nothing here reads an address to grant anything: the peer address only picks
 * which half-open table a socket counts against (§9.1).
 *
 * @module E2eSocket
 */
import * as NodeZlib from "node:zlib";

import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import {
  AuthSessionId,
  AuthStandardClientScopes,
  ClientConnectionMethod,
  ClientSurface,
  ORCHESTRATION_PROTOCOL_VERSION,
  WS_MESSAGE_MAX_COMPRESSED_BYTES,
  WS_MESSAGE_MAX_DECOMPRESSED_BYTES,
  type AuthEnvironmentScope,
  type OrchestrationClientOrigin,
} from "@t3tools/contracts";
import { KEM_CIPHERTEXT_BYTES, KEM_PUBLIC_KEY_BYTES } from "@t3tools/shared/e2e/kem";
import { nodeNoisePrimitives } from "@t3tools/shared/e2e/node";
import {
  createNoiseHandshake,
  E2E_PROTOCOL_VERSION,
  sshCodeNoisePrologue,
  type NoiseHandshake,
  type NoiseTransport,
} from "@t3tools/shared/e2e/noise";
import {
  createStreamSession,
  type ControlMessage,
  type EncryptedStream,
  type RequestHead,
  type EncryptedStreamSession,
  type StreamClock,
  type StreamSessionEvent,
  type StreamSessionClose,
} from "@t3tools/shared/e2e/streams";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

import { E2eRequestSession } from "../auth/E2eRequestSession.ts";
import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as OutsideAgents from "../auth/OutsideAgents.ts";
import * as SessionInvalidation from "../auth/SessionInvalidation.ts";
import { noteOwnerPhoneEncryptedConnection } from "../auth/TrustedOwnerKeys.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Devices from "./E2eDeviceStore.ts";
import * as Enrollment from "./E2eEnrollment.ts";
import { makeInnerHttp, type InnerHttpOptions } from "./E2eHttp.ts";

export const E2E_SOCKET_PATH = "/api/e2e/ws";

/** Per table (loopback peers, everything else), amendments A-E5.6. */
export const HALF_OPEN_LIMIT = 64;
/** As long as the phone waits for its answer: on a slow line the first message takes seconds. */
const AWAIT_M1_MS = 10_000;
const AWAIT_M3_MS = 10_000;
/** AUTHORIZE does a store read or one durable write; bound it like AWAIT_M3. */
const AUTHORIZE_MS = 10_000;
const RECONNECT_M1_BYTES = 38;
const ENROLL_M1_BYTES = 54;
/**
 * Protocol version 2, the hybrid handshake: the header gains the client's offered version, and
 * message 1 an ML-KEM-768 key after the X25519 ephemeral. Reconnect and session sockets only;
 * enrollment stays on version 1.
 */
const HYBRID_M1_BYTES = 7 + 32 + KEM_PUBLIC_KEY_BYTES;
const MAX_M1_BYTES = Math.max(ENROLL_M1_BYTES, HYBRID_M1_BYTES);
const MAX_M2_BYTES = 1024;
/** Message 2 of version 2 also carries the sealed ML-KEM ciphertext. */
const HYBRID_MAX_M2_BYTES = MAX_M2_BYTES + KEM_CIPHERTEXT_BYTES + 16;
const MAX_M3_BYTES = 4096;
/** The server's local memory gate (amendments A-E3.1). */
const SOCKET_BUFFER_LIMIT = 1024 * 1024;
/**
 * Client-to-server RPC messages are at most 16 MiB (§5.4); the RPC server pulls
 * continuously, so a backlog of two whole messages means it is wedged.
 */
const INNER_RPC_BACKLOG_BYTES = 32 * 1024 * 1024;
const INNER_RPC_BACKLOG_MESSAGES = 4096;
/** Largest record ciphertext (§5.2); every data message after `ready` is one record. */
const MAX_OPEN_MESSAGE_BYTES = 16_432;
/** Pings, pongs and closes a relay may add before `ready` (RFC 6455 §5.5). */
const MAX_HANDSHAKE_CONTROL_FRAMES = 64;
/**
 * Raw bytes before `ready`: message 1 and 3 with any fragmentation into a few
 * hundred frames, plus the control frames above. Independent of frame parsing.
 */
const MAX_HANDSHAKE_WIRE_BYTES = 32 * 1024;
/** CONTROL ping interval on channel sockets; two missed pongs close one (A-E15a.6). */
export const CHANNEL_PING_MS = 30_000;
/** How long a CONTROL close may wait on a peer that stopped reading (M3). */
const REFUSE_MS = 1_000;
/** One macrotask: every `process.nextTick` queued before it has run. */
const nextTurn = Effect.callback<void>((resume) => {
  const handle = setImmediate(() => resume(Effect.void));
  return Effect.sync(() => clearImmediate(handle));
});
/** Client CONTROL messages waiting for the session's handler. */
const MAX_PENDING_CONTROL = 64;
const MIN_DEFLATE_BYTES = 1024;
/**
 * What message 2 says, sealed under this server's static key: the version in use and the
 * newest one this server runs. A client that could have run a newer one stops there and
 * starts again with it, so nobody on the path can hold two capable peers on an older version.
 */
const message2Payload = (version: number) =>
  new TextEncoder().encode(`{"v":${version},"vmax":${E2E_PROTOCOL_VERSION}}`);
const MESSAGE_2_PAYLOAD = { 1: message2Payload(1), 2: message2Payload(2) } as const;
const MAGIC = [0x54, 0x33, 0x45, 0x32] as const; // "T3E2"

type CloseReason =
  | "device-unknown"
  | "device-removed"
  | "protocol-incompatible"
  | "web-origin-not-allowed"
  | "server-error"
  | "shutdown"
  /** Session mode only: the login the socket carries was refused, revoked or expired. */
  | "session-invalid"
  /** Channels only (S2): the view grant was ended or expired. */
  | "grant-expired";

/** Fixed texts; nothing here depends on the key or on server state (§4.5). */
const CLOSE_MESSAGES: Record<CloseReason, string> = {
  "device-unknown": "This Mac doesn't know this device.",
  "device-removed": "This device was removed from this Mac.",
  "protocol-incompatible": `Update this client to one that supports orchestration protocol ${ORCHESTRATION_PROTOCOL_VERSION}.`,
  "web-origin-not-allowed": "This Mac doesn't allow web browsers from this origin.",
  "server-error": "The Mac couldn't open an encrypted session.",
  shutdown: "The Mac is shutting down.",
  "session-invalid": "This login is no longer valid.",
  "grant-expired": "This view ended.",
};

// --- Interfaces for pieces not built yet -----------------------------------

/**
 * E7a's switch (A-E7a.1): run on the first CONTROL `pinned` of a main session.
 * Not provided yet, so `pinned` changes nothing.
 */
export class E2eSwitch extends Context.Service<
  E2eSwitch,
  { readonly maybeRun: (deviceId: string) => Effect.Effect<void> }
>()("t3/e2e/E2eSocket/E2eSwitch") {}

/** What a view grant covers (A-E15a.1). */
export type ChannelTarget =
  | {
      readonly kind: "preview";
      readonly threadId: string;
      readonly tabId: string;
      readonly interactive: boolean;
    }
  | {
      readonly kind: "device";
      /** The hub device id: the serial the device-hub routes bind. */
      readonly device: string;
      /** The device host; absent is this Mac, bound as absent (S4, registry). */
      readonly hostId?: string | undefined;
      readonly interactive: boolean;
    };

/** One live view grant, as a channel socket opened under it sees it. */
export interface ChannelGrant {
  /** Present only on a preview grant minted by an owner phone. */
  readonly login?: SessionLogin;
  readonly deviceId: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly channelTarget: "preview" | "device";
  /** Resolves when the grant is revoked (`channel-end`, device removal, reset, origin removal). */
  readonly revoked: Effect.Effect<void>;
  /** Whether stream 1's head is a request the grant's target allows (A-E15a.2). */
  readonly allows: (head: RequestHead) => Effect.Effect<boolean>;
}

export type ChannelOpen =
  | { readonly kind: "open"; readonly grant: ChannelGrant }
  | {
      readonly kind: "refused";
      readonly reason: "device-unknown" | "grant-expired" | "server-error";
    };

/**
 * E15a's view grants (A-E15a; `E2eChannels.ts`). Absent, no key is a grant, so
 * a `channel: true` handshake is always refused and CONTROL `channel` is
 * answered `channel-refused`.
 */
export class E2eChannelGrants extends Context.Service<
  E2eChannelGrants,
  {
    /** Whether `key` is a grant key (enrollment refuses such keys, A-E4.3). */
    readonly has: (key: Uint8Array) => boolean;
    /**
     * Opens one channel socket under the live grant for `key`. The socket counts
     * against the grant's limits until the scope closes.
     */
    readonly open: (key: Uint8Array) => Effect.Effect<ChannelOpen, never, Scope.Scope>;
    /** A main session's CONTROL `channel` or `channel-end`: the reply to send, if any. */
    readonly request: (
      context: E2eSessionContext,
      message: ControlMessage,
      login?: SessionLogin,
    ) => Effect.Effect<ControlMessage | undefined>;
    /** A main session ended; grants it minted stay usable for a while (A-E15a.4). */
    readonly sessionClosed: (socketId: string) => Effect.Effect<void>;
  }
>()("t3/e2e/E2eSocket/E2eChannelGrants") {}

const noGrants: E2eChannelGrants["Service"] = {
  has: () => false,
  open: () => Effect.succeed({ kind: "refused", reason: "device-unknown" }),
  request: (_context, message) =>
    Effect.succeed(
      message.t === "channel"
        ? {
            t: "channel-refused",
            ...(typeof message.key === "string" && message.key.length <= 64
              ? { key: message.key }
              : {}),
            reason: "target",
          }
        : undefined,
    ),
  sessionClosed: () => Effect.void,
};

// --- Session context ---------------------------------------------------------

const Client = Schema.Struct({
  surface: Schema.String.check(Schema.isMaxLength(64)),
  appVersion: Schema.String.check(Schema.isMaxLength(64)),
  deviceModel: Schema.optional(Schema.String.check(Schema.isMaxLength(80))),
  os: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
  connectionMethod: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
  codeOrigin: Schema.optional(Schema.String.check(Schema.isMaxLength(255))),
});
export type E2eClient = typeof Client.Type;
/**
 * Session mode: what a client with no enrolled key sends in message 3 to carry
 * the login it would have opened `/ws` with. Message 3 is encrypted to the key
 * that answered message 2, which the client may be seeing for the first time,
 * so the login's proof is made for this handshake alone (`E2eSessionLogin`).
 */
const SessionCredential = Schema.Struct({
  /** The `/ws` path and query: socket ticket and client parameters. */
  url: Schema.String.check(Schema.isMaxLength(3072)),
  /** The upgrade's `Authorization` header, where the platform sends its access token instead. */
  authorization: Schema.optional(Schema.String.check(Schema.isMaxLength(2048))),
  /** A DPoP proof naming the encrypted socket and this handshake's transcript hash. */
  dpop: Schema.String.check(Schema.isMaxLength(2048)),
});
export type SessionCredential = typeof SessionCredential.Type;
/** A login accepted in session mode: the session `/ws` would have run, and when it ends. */
export interface SessionLogin {
  readonly session: EnvironmentAuth.AuthenticatedSession;
  /** Resolves when the login is revoked or expires. */
  readonly invalidated: Effect.Effect<void>;
  /**
   * Whether a `cloud-connect` login was already trusted as the owner's phone at handshake time.
   * Binding trust to handshake time ensures `directOwner` and `invalidated` never disagree.
   */
  readonly trustedOwnerPhone?: boolean;
}
const ReconnectPayload = Schema.Struct({
  v: Schema.Literals([1, 2]),
  vmax: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  op: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  client: Client,
  channel: Schema.optional(Schema.Boolean),
  session: Schema.optional(SessionCredential),
});
const decodeReconnectPayload = Schema.decodeUnknownOption(ReconnectPayload);
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/**
 * In memory only, built at `ready` (§4.6). A device context has no
 * `auth_sessions` row. A session-mode context carries a login instead of an
 * enrolled device: `session` is set, `device` is absent, and `deviceId` and
 * `subject` are the login's.
 */
export interface E2eSessionContext {
  readonly deviceId: string;
  readonly devicePublicKey: Uint8Array;
  readonly device?: Devices.Device;
  /** Session mode: the login this socket carries, with its own scopes and revocation. */
  readonly session?: EnvironmentAuth.AuthenticatedSession;
  readonly trustedOwnerPhone?: boolean;
  readonly socketId: string;
  readonly subject: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly connectedAt: DateTime.Utc;
  readonly client: E2eClient;
  readonly channelTarget?: "preview" | "device";
}

/**
 * The context as the RPC handlers' session type. Every consumer reads only
 * `sessionId`, `subject` and `scopes` (listed in the E5 notes); `method` is
 * required by the type and read by no code on the RPC path, and E2E contexts
 * are never encoded on the wire, so no new method literal exists (§4.6). The
 * session id is per device, like one `auth_sessions` row shared by its sockets.
 */
export const toRpcSession = (context: E2eSessionContext): EnvironmentAuth.AuthenticatedSession =>
  context.session ?? {
    sessionId: AuthSessionId.make(context.subject),
    subject: context.subject,
    method: "bearer-access-token",
    scopes: context.scopes,
  };

const isClientSurface = Schema.is(ClientSurface);
const isClientConnectionMethod = Schema.is(ClientConnectionMethod);

/** Attribution from `payload3.client` (§4.6: nothing about the client is on the URL). */
export const clientOriginOf = (client: E2eClient): OrchestrationClientOrigin => ({
  ...(isClientSurface(client.surface) ? { surface: client.surface } : {}),
  ...(client.appVersion.trim() !== "" ? { appVersion: client.appVersion.trim() } : {}),
});

export const clientAnalyticsPropsOf = (client: E2eClient): Readonly<Record<string, unknown>> => ({
  ...clientOriginOf(client),
  ...(client.appVersion.trim() !== "" ? { clientAppVersion: client.appVersion.trim() } : {}),
  ...(isClientConnectionMethod(client.connectionMethod)
    ? { connectionMethod: client.connectionMethod }
    : {}),
  transport: "e2e",
});

// --- Half-open tables ------------------------------------------------------------

export type PeerKind = "loopback" | "remote";

/** The tunnel (`cloudflared`) and pages on this Mac connect from loopback. */
export const peerKindOf = (address: string | undefined): PeerKind =>
  address !== undefined &&
  (address.startsWith("127.") ||
    address === "::1" ||
    address.toLowerCase().startsWith("::ffff:127."))
    ? "loopback"
    : "remote";

interface HalfOpenEntry {
  phase: "m1" | "m3";
  readonly evict: () => void;
}

/**
 * Sockets before `ready`, in two tables of {@link HALF_OPEN_LIMIT} (A-E5.6). A
 * full table closes its oldest socket still awaiting message 1, else its
 * oldest awaiting message 3; the newest socket is never refused.
 */
export class HalfOpenTables {
  readonly #limit: number;
  readonly #tables: Record<PeerKind, Set<HalfOpenEntry>> = {
    loopback: new Set(),
    remote: new Set(),
  };

  constructor(limit = HALF_OPEN_LIMIT) {
    this.#limit = limit;
  }

  size(peer: PeerKind): number {
    return this.#tables[peer].size;
  }

  admit(peer: PeerKind, evict: () => void) {
    const table = this.#tables[peer];
    if (table.size >= this.#limit) {
      let victim: HalfOpenEntry | undefined;
      for (const entry of table) {
        if (entry.phase === "m1") {
          victim = entry;
          break;
        }
        victim ??= entry;
      }
      if (victim) {
        table.delete(victim);
        victim.evict();
      }
    }
    const entry: HalfOpenEntry = { phase: "m1", evict };
    table.add(entry);
    return {
      awaitingM3: () => {
        entry.phase = "m3";
      },
      release: () => {
        table.delete(entry);
      },
    };
  }
}

// --- One socket -------------------------------------------------------------

export interface PreviewChannel {
  readonly path: string;
  readonly stream: EncryptedStream;
  readonly messages: Queue.Dequeue<Extract<StreamSessionEvent, { type: "message" }>>;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
}

export interface E2eSocketOptions<R> {
  readonly servePreview?: (
    channel: PreviewChannel,
  ) => Effect.Effect<void, never, R | E2eRequestSession>;
  readonly tables: HalfOpenTables;
  /** Runs the RPC server over `socket` for an open main session; ends when it ends. */
  readonly serveRpc: (
    context: E2eSessionContext,
    socket: Socket.Socket,
  ) => Effect.Effect<void, never, R>;
  /** Tests only: classify a peer that is really loopback as remote. */
  readonly peerKind?: (address: string | undefined) => PeerKind;
  /**
   * The main router, for HTTP inside a main session (§8, E6); every route is
   * installed before a session opens. Absent: every request gets 404.
   */
  readonly router?: InnerHttpOptions["router"];
  /** The config `router` was built with (server: `ROUTER_CONFIG`). */
  readonly routerConfig?: InnerHttpOptions["routerConfig"];
  /** Tests only: the CONTROL ping interval on channel sockets (A-E15a.6). */
  readonly channelPingMs?: number;
  /**
   * Session mode: checks the login a client with no enrolled key sent inside
   * message 3, as `/ws` checks it, so require mode, revocation and scopes
   * apply unchanged, and checks that its proof names `handshake`, this
   * handshake's transcript hash after message 2 (base64url). `undefined`
   * refuses. Absent: every unknown key is `device-unknown`, as before session
   * mode.
   */
  readonly authenticateSession?: (
    credential: SessionCredential,
    handshake: string,
  ) => Effect.Effect<SessionLogin | undefined, never, R>;
}

type Message = Uint8Array | string;

class SocketClosed {
  readonly _tag = "SocketClosed";
}

/**
 * Reads RFC 6455 frame headers off the raw TCP stream, in step with `ws`, so a
 * data message's size is known from its first header, before `ws` buffers it
 * (the shared server allows 100 MiB). Payload bytes are skipped, not copied.
 *
 * Before `ready` the peer may send exactly two data messages (message 1, at
 * most 54 bytes, and message 3, at most 4096), in any fragmentation, plus a few
 * control frames; a third data message is a record sent before `ready`. After
 * `ready` each data message is one record. Pings, pongs and fragments are legal
 * in every state. `check` returns false when the peer broke a bound.
 */
export class WireFrames {
  readonly #header = new Uint8Array(14);
  #headerBytes = 0;
  #payloadLeft = 0;
  #inMessage = false;
  #messageBytes = 0;
  #controlFrames = 0;
  #failed = false;
  dataMessages = 0;
  received = 0;
  ready = false;
  /** A Close frame header was read: the peer is ending the socket. */
  peerClosed = false;

  /** Feed raw bytes; false once a bound is broken (and on every call after). */
  check(chunk: Uint8Array): boolean {
    if (this.#failed) return false;
    const ok = this.#check(chunk);
    if (!ok) this.#failed = true;
    return ok;
  }

  #check(chunk: Uint8Array): boolean {
    this.received += chunk.length;
    if (!this.ready && this.received > MAX_HANDSHAKE_WIRE_BYTES) return false;
    let offset = 0;
    while (offset < chunk.length) {
      if (this.#payloadLeft > 0) {
        const skip = Math.min(this.#payloadLeft, chunk.length - offset);
        this.#payloadLeft -= skip;
        offset += skip;
        continue;
      }
      this.#header[this.#headerBytes++] = chunk[offset++]!;
      if (this.#headerBytes < 2) continue;
      const short = this.#header[1]! & 0x7f;
      const size =
        2 + (short === 126 ? 2 : short === 127 ? 8 : 0) + (this.#header[1]! & 0x80 ? 4 : 0);
      if (this.#headerBytes < size) continue;
      const view = new DataView(this.#header.buffer, 0, size);
      let length = short;
      if (short === 126) length = view.getUint16(2);
      else if (short === 127) {
        // Anything at or above 2^32 is far past every bound.
        if (view.getUint32(2) !== 0) return false;
        length = view.getUint32(6);
      }
      this.#headerBytes = 0;
      if (!this.#frame(this.#header[0]!, this.#header[1]!, length)) return false;
      this.#payloadLeft = length;
    }
    return true;
  }

  /**
   * The header rules `ws` enforces for a client with no extensions (its
   * `Receiver`): reserved bits clear, a known opcode, masked, and control
   * frames unfragmented with a 7-bit length up to 125. Payload-level errors
   * (close codes, UTF-8) only `ws` sees; it is the authority, and any error it
   * raises drops the connection (see the `pull` loop).
   */
  #frame(first: number, second: number, length: number): boolean {
    const fin = (first & 0x80) !== 0;
    const opcode = first & 0x0f;
    if ((first & 0x70) !== 0 || (second & 0x80) === 0) return false;
    if (opcode >= 8) {
      if (opcode > 0x0a || !fin || (second & 0x7f) > 125) return false;
      if (opcode === 8) this.peerClosed = true;
      this.#controlFrames++;
      return this.ready || this.#controlFrames <= MAX_HANDSHAKE_CONTROL_FRAMES;
    }
    if (opcode > 2) return false;
    if (opcode === 0) {
      if (!this.#inMessage) return false;
      this.#messageBytes += length;
    } else {
      if (this.#inMessage) return false;
      this.dataMessages++;
      this.#messageBytes = length;
    }
    this.#inMessage = !fin;
    if (this.ready) return this.#messageBytes <= MAX_OPEN_MESSAGE_BYTES;
    // A third data message before `ready` was sent before the client saw it (§4.4).
    if (this.dataMessages > 2) return false;
    return this.#messageBytes <= (this.dataMessages === 1 ? MAX_M1_BYTES : MAX_M3_BYTES);
  }
}

const startsWithMagic = (bytes: Uint8Array) => MAGIC.every((byte, index) => bytes[index] === byte);

/**
 * The §12 origin rule for main sessions, the same predicate enrollment applies
 * (A-E5.4): a web device's `codeOrigin` must be allowed and be the one it
 * enrolled with; an `Origin` header must equal `codeOrigin` and be allowed
 * unless the device is the desktop app. A phone sends no `Origin` or exactly
 * the phone constant, which no other device may present (A-E10a ruling 2).
 */
const originAllowed = (
  device: Devices.Device,
  client: E2eClient,
  origin: string | undefined,
  allowedWebOrigins: ReadonlyArray<string>,
) =>
  Enrollment.originAllowedForKind(device.kind, origin, client.codeOrigin, allowedWebOrigins) &&
  (device.kind !== "web" || client.codeOrigin === device.codeOrigin);

type Authorized =
  | { readonly kind: "refuse"; readonly reason: CloseReason }
  /** An authenticated peer broke the version rules; the socket closes without a reason. */
  | { readonly kind: "violation" }
  | {
      readonly kind: "main";
      readonly device: Devices.Device;
      readonly client: E2eClient;
    }
  | ({
      readonly kind: "channel";
      readonly client: E2eClient;
      readonly grant: ChannelGrant;
    } & (
      | { readonly device: Devices.Device }
      | { readonly login: SessionLogin; readonly key: Uint8Array }
    ))
  | {
      readonly kind: "session";
      readonly login: SessionLogin;
      readonly client: E2eClient;
      /** The client's static key for this one socket; it is not enrolled. */
      readonly key: Uint8Array;
    };

/** Handles one upgrade request on `GET /api/e2e/ws` until the socket closes. */
export const serveE2eSocket = <R>(options: E2eSocketOptions<R>) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    // Upgrades only, as the registry entry says; anything else is not a route here.
    if (request.headers.upgrade?.toLowerCase() !== "websocket") {
      return HttpServerResponse.empty({ status: 404 });
    }
    const incoming = NodeHttpServerRequest.toIncomingMessage(request);
    // WebSocket compression never runs on ciphertext (§5.4).
    delete incoming.headers["sec-websocket-extensions"];
    const originHeader = incoming.headers.origin;
    const origin = typeof originHeader === "string" ? originHeader : undefined;
    const peer = (options.peerKind ?? peerKindOf)(incoming.socket.remoteAddress);
    const store = yield* Devices.E2eDeviceStore;
    const enrollment = yield* Enrollment.E2eEnrollment;
    const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
    const grants = Option.getOrElse(yield* Effect.serviceOption(E2eChannelGrants), () => noGrants);
    const switchHook = yield* Effect.serviceOption(E2eSwitch);
    const outsideAgents = yield* Effect.serviceOption(OutsideAgents.OutsideAgents);
    const clock = yield* Clock.Clock;

    let notUpgrade = false;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const upgraded = yield* request.upgrade.pipe(Effect.option);
        // Not an upgrade (`Upgrade` without `Connection: Upgrade`): not a route here.
        if (Option.isNone(upgraded)) {
          notUpgrade = true;
          return;
        }
        const outer = upgraded.value;
        const raw = incoming.socket;
        // `ws` raises a protocol error as an `error` on its WebSocket, which only
        // Effect's reader listens to; with no listener it would be an uncaught
        // exception. So `ws` gets bytes only while that listener is attached: the
        // scope's first finalizer waits one turn before the reader detaches
        // (errors for bytes `ws` already holds fire on the next tick), and this
        // one, registered before the reader so it runs after it, closes the TCP
        // socket. The server closes first (RFC 6455 §7.1.1), right after its close
        // frame, so no peer can hold a closed socket open (M4).
        yield* Effect.addFinalizer(() => Effect.sync(() => raw.destroy()));
        const { pull } = yield* outer.reader;
        const writer = yield* outer.writer;
        let dropped = false;
        const writeNow = (chunk: Uint8Array | Socket.CloseEvent) => {
          // A dropped socket sends nothing more, not even a close frame.
          if (dropped) return false;
          try {
            Effect.runSync(writer.write(chunk));
            return true;
          } catch {
            return false;
          }
        };
        let closed = false;
        let closeSent = false;
        const gone = yield* Deferred.make<void>();
        // Set once the session exists, so a drop stops it from decrypting what it
        // already holds.
        let endSession: (() => void) | undefined;
        // For peers that may not be honest: no close handshake, and a reset so a
        // peer holding its side half open sees the connection end. Everything but
        // the reset happens at once: nothing more is read, acted on or written.
        // The reset must reach the wire before any close frame. From the frame
        // reader (`now`), ahead of `ws`, it is immediate: `ws` has not seen the
        // chunk, and whatever it writes for it then finds a destroyed socket.
        // Anywhere else it waits one turn, and so does the end of this scope (its
        // first finalizer), so the close frames written as the scope ends
        // (Effect's, `ws`'s) come after it. In tests on macOS a reset made while
        // the session was decrypting a burst of records, or right after a small
        // write, never reached the peer; one a turn later did.
        const reset = () => {
          if (raw.destroyed) return;
          // A write side `ws` already ended cannot be reset (EINVAL).
          if (raw.writableEnded) raw.destroy();
          else raw.resetAndDestroy();
        };
        const dropSocket = (now = false) => {
          if (dropped) return;
          dropped = true;
          closed = true;
          // Queued before anything below can resume a fiber that ends the scope
          // (and queues the scope's own turn), so the reset always runs first.
          if (now) reset();
          else setImmediate(reset);
          endSession?.();
          Deferred.doneUnsafe(gone, Effect.void);
          // Only ever called once the read loop below exists.
          wake();
        };
        // Close codes carry nothing: the client treats every one as transient (§5.6).
        const closeSocket = (code: number) => {
          if (closed) return;
          closed = true;
          closeSent = true;
          Deferred.doneUnsafe(gone, Effect.void);
          writeNow(new Socket.CloseEvent(code));
        };
        // Registered after the reader, so it runs while `ws` is still attached
        // (finalizers run last-in, first-out): whatever ends this scope closes the
        // socket, then one turn passes (a pending reset goes out, `ws`'s next-tick
        // errors reach the reader) before the reader lets go.
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => closeSocket(1000)).pipe(Effect.andThen(nextTurn)),
        );

        // Inbound messages, buffered until OPEN routes them to the session.
        const wire = new WireFrames();
        const buffered: Message[] = [];
        let waiter: (() => void) | undefined;
        let ended = false;
        let deliver: ((message: Message) => void) | undefined;
        const wake = () => {
          const resume = waiter;
          waiter = undefined;
          resume?.();
        };
        // Ahead of `ws`, so nothing in a chunk that breaks a bound is acted on: by
        // the time `ws` parses it, the socket is closed and every frame is ignored.
        const onData = (chunk: Buffer) => {
          if (!wire.check(chunk)) return dropSocket(true);
          // A peer Close frame ends the socket now, with whatever it still has
          // running; answering our own close, the handshake is done.
          if (wire.peerClosed) {
            if (closeSent) raw.destroy();
            else dropSocket(true);
          }
        };
        // Stays attached until the TCP socket closes.
        raw.prependListener("data", onData);
        raw.once("close", () => {
          raw.off("data", onData);
          // A peer that went away needs nothing more from us; its session's
          // pending writes fail now (R1-H3).
          closed = true;
          endSession?.();
          Deferred.doneUnsafe(gone, Effect.void);
        });
        yield* Effect.forkScoped(
          Effect.forever(
            Effect.flatMap(pull, (frames) =>
              Effect.sync(() => {
                if (closed) return;
                for (const frame of frames) {
                  if (deliver) deliver(frame);
                  else buffered.push(frame);
                }
                wake();
              }),
            ),
          ).pipe(
            // The read side is done. A close from the peer ends the socket; any
            // other failure is a protocol error `ws` raised (it is the authority on
            // frames), and the connection is dropped at once instead of waiting for
            // `ws`'s 30 s close timer with the session still running.
            Effect.catchCause((cause) =>
              Effect.sync(() => {
                ended = true;
                const peerClosed = cause.reasons.some(
                  (reason) =>
                    reason._tag === "Fail" &&
                    Socket.isSocketError(reason.error) &&
                    reason.error.reason._tag === "SocketCloseError",
                );
                if (peerClosed) {
                  closed = true;
                  Deferred.doneUnsafe(gone, Effect.void);
                } else {
                  dropSocket();
                }
                wake();
              }),
            ),
          ),
        );
        const next = (ms: number) =>
          Effect.callback<Message, SocketClosed>((resume) => {
            const take = () => {
              // Nothing that arrived is acted on once the socket is closed.
              if (closed) return resume(Effect.fail(new SocketClosed()));
              const message = buffered.shift();
              if (message !== undefined) resume(Effect.succeed(message));
              else if (ended) resume(Effect.fail(new SocketClosed()));
              else waiter = take;
            };
            take();
            return Effect.sync(() => {
              if (waiter === take) waiter = undefined;
            });
          }).pipe(
            Effect.timeoutOrElse({
              duration: ms,
              orElse: () => Effect.fail(new SocketClosed()),
            }),
          );

        const self = yield* Effect.withFiber((fiber) => Effect.succeed(fiber));
        const slot = options.tables.admit(peer, () => {
          dropSocket();
          self.interruptUnsafe();
        });
        yield* Effect.addFinalizer(() => Effect.sync(slot.release));

        // --- AWAIT_M1 --------------------------------------------------------
        const m1 = yield* next(AWAIT_M1_MS);
        if (typeof m1 === "string" || m1.length < 6 || !startsWithMagic(m1)) {
          return closeSocket(1002);
        }
        const version = m1[4];
        const mode = m1[5];
        // Version 2's seventh byte is the newest version the client runs; it goes into the
        // prologue, so changing it on the way fails the handshake.
        const offer = version === 2 ? m1[6] : undefined;
        if (
          !(version === 1 && mode === 1 && m1.length === RECONNECT_M1_BYTES) &&
          !(version === 1 && mode === 2 && m1.length === ENROLL_M1_BYTES) &&
          !(
            version === 2 &&
            mode === 1 &&
            m1.length === HYBRID_M1_BYTES &&
            offer !== undefined &&
            offer >= 2
          )
        ) {
          return closeSocket(1002);
        }
        const message1 = m1.subarray(version === 2 ? 7 : 6);
        const sendHandshake = (prefix: number, message: Uint8Array) => {
          const bytes = new Uint8Array(1 + message.length);
          bytes[0] = prefix;
          bytes.set(message, 1);
          return (
            bytes.length <= (version === 2 ? HYBRID_MAX_M2_BYTES : MAX_M2_BYTES) && writeNow(bytes)
          );
        };
        /**
         * Message 3 must name this handshake's version, and a client that could have run a
         * newer one with this server never sends it: it saw `vmax` in message 2. Either way
         * the peer is not following the protocol.
         */
        const versionBroken = (payload: { readonly v: number; readonly vmax: number }) =>
          payload.v !== version || Math.min(payload.vmax, E2E_PROTOCOL_VERSION) > version;

        // AUTHORIZE for reconnect and channel sockets (§4.5, A-E5.1, A-E5.2). `transcript` is
        // the handshake hash after message 2, which a session-mode login must name.
        const authorizeReconnect = (key: Uint8Array, text: string, transcript: string) =>
          Effect.gen(function* (): Effect.fn.Return<Authorized, never, Scope.Scope | R> {
            const parsed = Option.getOrUndefined(decodeJson(text));
            const channel =
              typeof parsed === "object" &&
              parsed !== null &&
              (parsed as { readonly channel?: unknown }).channel === true;
            const state = yield* store.state;
            if (state.status === "locked") return { kind: "refuse", reason: "server-error" };
            // The key check runs before the version check (§4.5).
            if (channel) {
              // The socket counts against the grant's limits until it closes (A-E15a.7).
              const opened = yield* grants.open(key);
              if (opened.kind === "refused") return { kind: "refuse", reason: opened.reason };
              const grant = opened.grant;
              const device = grant.login
                ? undefined
                : state.document.devices.find((entry) => entry.id === grant.deviceId);
              const holder = grant.login
                ? { login: grant.login, key }
                : device
                  ? { device }
                  : undefined;
              if (!holder) return { kind: "refuse", reason: "device-unknown" };
              const decoded = Option.getOrUndefined(decodeReconnectPayload(parsed));
              if (!decoded || decoded.op !== ORCHESTRATION_PROTOCOL_VERSION) {
                return { kind: "refuse", reason: "protocol-incompatible" };
              }
              if (versionBroken(decoded)) return { kind: "violation" };
              return { kind: "channel", ...holder, client: decoded.client, grant };
            }
            const device = yield* store.findDevice(key).pipe(Effect.orElseSucceed(() => null));
            if (device === null) return { kind: "refuse", reason: "server-error" };
            if (device === undefined) {
              // Session mode. Only a payload that carries a login gets a different answer,
              // and the login is checked before the version, as the key is for a device.
              const offered = Option.getOrUndefined(decodeReconnectPayload(parsed));
              if (!offered?.session || !options.authenticateSession) {
                return { kind: "refuse", reason: "device-unknown" };
              }
              const login = yield* options.authenticateSession(offered.session, transcript);
              if (!login) return { kind: "refuse", reason: "session-invalid" };
              if (offered.op !== ORCHESTRATION_PROTOCOL_VERSION) {
                return { kind: "refuse", reason: "protocol-incompatible" };
              }
              if (versionBroken(offered)) return { kind: "violation" };
              return { kind: "session", login, client: offered.client, key };
            }
            const decoded = Option.getOrUndefined(decodeReconnectPayload(parsed));
            if (!decoded) return { kind: "refuse", reason: "protocol-incompatible" };
            if (!originAllowed(device, decoded.client, origin, state.document.allowedWebOrigins)) {
              return { kind: "refuse", reason: "web-origin-not-allowed" };
            }
            if (decoded.op !== ORCHESTRATION_PROTOCOL_VERSION) {
              return { kind: "refuse", reason: "protocol-incompatible" };
            }
            if (versionBroken(decoded)) return { kind: "violation" };
            return { kind: "main", device, client: decoded.client };
          });

        let finishM3: (
          message3: Uint8Array,
        ) => Effect.Effect<
          { readonly transport: NoiseTransport; readonly authorized: Authorized } | undefined,
          never,
          Scope.Scope | R
        >;
        if (mode === 2) {
          const begun = yield* enrollment
            .begin({
              message1,
              ...(origin === undefined ? {} : { origin }),
              peer,
              route: peer,
            })
            .pipe(Effect.option);
          if (Option.isNone(begun)) return closeSocket(1008);
          const handshake = begun.value;
          yield* Effect.addFinalizer(() => Effect.sync(handshake.close));
          if (!sendHandshake(2, handshake.message2)) return closeSocket(1011);
          finishM3 = (message3) =>
            handshake
              .finish(message3, {
                hasLiveGrant: grants.has,
                acceptsProtocol: (op) => op === ORCHESTRATION_PROTOCOL_VERSION,
              })
              .pipe(
                Effect.map((finished) => ({
                  transport: finished.noise.transport,
                  authorized:
                    finished.status === "accepted"
                      ? { kind: "main" as const, device: finished.device, client: finished.client }
                      : { kind: "refuse" as const, reason: finished.reason },
                })),
                Effect.orElseSucceed(() => undefined),
              );
        } else {
          // A locked store has no identity: nothing to answer with (A-E5.2).
          const identity = yield* store.withIdentity((local) => local).pipe(Effect.option);
          if (Option.isNone(identity)) return closeSocket(1011);
          const handshake: NoiseHandshake = createNoiseHandshake(nodeNoisePrimitives, {
            role: "responder",
            pattern: "XX",
            identity: identity.value,
            prologue: sshCodeNoisePrologue("XX", environmentId, offer),
            hybrid: version === 2,
          });
          yield* Effect.addFinalizer(() => Effect.sync(handshake.close));
          const message2 = yield* Effect.tryPromise(async () => {
            const payload = await handshake.readMessage(message1);
            const empty = payload.length === 0;
            payload.fill(0);
            if (!empty) throw new Error("Unexpected message 1 payload");
            return handshake.writeMessage(MESSAGE_2_PAYLOAD[version === 2 ? 2 : 1]);
          }).pipe(Effect.option);
          if (Option.isNone(message2) || !sendHandshake(2, message2.value)) {
            return closeSocket(1002);
          }
          // What both ends of this handshake, and nobody running one of their own, hold now.
          const transcript = Buffer.from(handshake.handshakeHash()).toString("base64url");
          finishM3 = (message3) => {
            // An interruption while the promise runs still closes what it opens.
            let abandoned = false;
            return Effect.tryPromise(async () => {
              const payload = await handshake.readMessage(message3);
              try {
                const finished = await handshake.finish();
                if (finished.state !== "ready") {
                  finished.close();
                  throw new Error("Unexpected responder state");
                }
                if (abandoned) {
                  finished.result.transport.close();
                  throw new Error("Abandoned");
                }
                let text = "";
                try {
                  text = new TextDecoder("utf-8", { fatal: true }).decode(payload);
                } catch {
                  // Not UTF-8: treated like any other undecodable payload.
                }
                return { result: finished.result, text };
              } finally {
                payload.fill(0);
              }
            }).pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  abandoned = true;
                }),
              ),
              Effect.flatMap(({ result, text }) =>
                authorizeReconnect(result.remoteStaticKey, text, transcript).pipe(
                  Effect.map((authorized) => ({ transport: result.transport, authorized })),
                  Effect.onInterrupt(() => Effect.sync(result.transport.close)),
                ),
              ),
              Effect.orElseSucceed(() => undefined),
            );
          };
        }

        // --- AWAIT_M3 ----------------------------------------------------------
        slot.awaitingM3();
        const m3 = yield* next(AWAIT_M3_MS);
        if (typeof m3 === "string" || m3.length < 2 || m3.length > MAX_M3_BYTES || m3[0] !== 3) {
          return closeSocket(1002);
        }
        // The transport's finalizer is registered in the same uninterruptible step
        // that receives it, so no interruption can leak its keys.
        const finished = yield* Effect.uninterruptibleMask((restore) =>
          restore(
            finishM3(m3.subarray(1)).pipe(
              Effect.timeoutOption(AUTHORIZE_MS),
              Effect.map(Option.getOrUndefined),
            ),
          ).pipe(
            Effect.tap((result) =>
              result ? Effect.addFinalizer(() => Effect.sync(result.transport.close)) : Effect.void,
            ),
          ),
        );
        if (!finished) return closeSocket(1002);
        const { transport, authorized } = finished;
        if (authorized.kind === "violation") return closeSocket(1002);
        // The client sends nothing after message 3 until `ready` (§4.4); `wire`
        // drops a socket whose third data message starts before then.
        if (closed || buffered.length > 0) return closeSocket(1002);

        // --- SESSION ---------------------------------------------------------
        // Inner HTTP handlers (E6). Made before the session, so the session's
        // finalizer (registered after it) runs first: closing the session fails
        // every write a handler waits on, then this set interrupts what is left
        // (finalizers run last-in first-out; review R1-H3).
        const runInner =
          options.router || authorized.kind === "channel"
            ? yield* FiberSet.makeRuntime<never, void, never>()
            : undefined;
        const controls = yield* Queue.unbounded<ControlMessage>();
        let pendingControls = 0;
        const sessionClosed = yield* Deferred.make<StreamSessionClose>();
        const streamClock: StreamClock = {
          now: () => Number(clock.monotonicTimeNanosUnsafe() / 1_000n) / 1_000,
          schedule: (delay, run) => {
            // @effect-diagnostics-next-line globalTimers:off - the record layer's timers are plain callbacks with no fiber.
            const timer = setTimeout(run, delay);
            return () => clearTimeout(timer);
          },
        };
        let sendingReady = false;
        // A peer that floods the session is dropped like any other broken bound.
        const overloaded = dropSocket;
        let inner: ReturnType<typeof innerRpcSocket> | undefined;
        let innerHttp: ReturnType<typeof makeInnerHttp> | undefined;
        let acceptingInput = true;
        const stopInput = () => {
          acceptingInput = false;
          deliver = () => {};
        };
        const channelGrant = authorized.kind === "channel" ? authorized.grant : undefined;
        // Only the phone's preview channel has a viewer. Other grants retain their
        // existing behavior. Never route an upgrade through main-session HTTP.
        const preview =
          channelGrant?.login && channelGrant.channelTarget === "preview" && options.servePreview
            ? {
                request: yield* Deferred.make<PreviewChannel>(),
                messages:
                  yield* Queue.bounded<Extract<StreamSessionEvent, { type: "message" }>>(256),
                serve: options.servePreview,
              }
            : undefined;
        const checkChannelRequest = (stream: EncryptedStream, head: RequestHead) => {
          if (!channelGrant || !runInner) return;
          runInner(
            Effect.gen(function* () {
              if (!(yield* channelGrant.allows(head))) return session.close();
              if (preview && head.ws) {
                yield* Deferred.succeed(preview.request, {
                  stream,
                  path: head.p,
                  messages: preview.messages,
                  scopes: channelGrant.scopes,
                });
                return;
              }
              yield* Effect.promise(() => stream.respond({ s: 404 }, true).catch(() => undefined));
            }),
          );
        };
        const session: EncryptedStreamSession = createStreamSession({
          role: "server",
          channel: authorized.kind === "channel",
          transport,
          clock: streamClock,
          sendCiphertext: (bytes) => {
            if (closed) throw new Error("Socket closed");
            // From the moment `ready` is handed to the socket the client may send.
            if (sendingReady) wire.ready = true;
            if (!writeNow(bytes)) throw new Error("Socket closed");
          },
          canSendData: () => raw.writableLength <= SOCKET_BUFFER_LIMIT,
          // Synchronous, so every bound applies as records decrypt (H3): RPC goes
          // straight to the inner socket's bounded queue, requests are answered
          // per stream (at most 16 open), and CONTROL waits in a short queue.
          onEvent: (event) => {
            switch (event.type) {
              case "session-close":
                // A peer that broke the record protocol, flooded it or stopped reading
                // gets no close handshake.
                if (event.reason !== "closed") dropSocket();
                Deferred.doneUnsafe(sessionClosed, Effect.succeed(event.reason));
                return;
              case "rpc":
                if (!acceptingInput) return;
                if (inner && !inner.push(event.message)) overloaded();
                return;
              case "control":
                if (!acceptingInput) return;
                if (++pendingControls > MAX_PENDING_CONTROL) return overloaded();
                Queue.offerUnsafe(controls, event.message);
                return;
              case "request":
                if (!acceptingInput) return;
                // HTTP inside a main session (§8); a channel's one stream (A-E15a.2).
                if (channelGrant) checkChannelRequest(event.stream, event.head);
                else if (innerHttp) innerHttp.request(event.stream, event.head, event.fin);
                else void event.stream.respond({ s: 404 }, true).catch(() => undefined);
                return;
              case "body":
                if (!acceptingInput) return;
                innerHttp?.body(event.stream, event.bytes, event.fin);
                return;
              case "message":
                if (!acceptingInput) return;
                if (preview && !Queue.offerUnsafe(preview.messages, event)) overloaded();
                return;
              case "stream-end":
                if (preview) session.close();
                innerHttp?.end(event.stream, event.end);
                return;
              default:
                return;
            }
          },
        });
        endSession = session.close;
        const onDrain = () => session.resumeWrites();
        raw.on("drain", onDrain);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            raw.off("drain", onDrain);
            session.close();
          }),
        );
        const control = (message: ControlMessage) =>
          Effect.tryPromise(() => session.sendControl(message)).pipe(Effect.ignore);
        // Bounded: a peer that stopped reading must not hold a removal open (M3).
        const refuse = (reason: CloseReason) => {
          stopInput();
          if (raw.writableLength > SOCKET_BUFFER_LIMIT) {
            dropSocket();
            return Effect.void;
          }
          return control(closeMessage(reason)).pipe(
            Effect.timeoutOption(REFUSE_MS),
            Effect.andThen(
              Effect.sync(() => {
                if (raw.writableLength > SOCKET_BUFFER_LIMIT) dropSocket();
                else closeSocket(1000);
              }),
            ),
          );
        };
        if (authorized.kind === "refuse") return yield* refuse(authorized.reason);
        slot.release();

        const { client } = authorized;
        const login = "login" in authorized ? authorized.login : undefined;
        const device = "device" in authorized ? authorized.device : undefined;
        const socketId = Buffer.from(nodeNoisePrimitives.randomBytes(12)).toString("base64url");
        const connectedAt = yield* DateTime.now;
        const context: E2eSessionContext =
          "login" in authorized
            ? {
                deviceId: authorized.login.session.sessionId,
                devicePublicKey: authorized.key,
                session: authorized.login.session,
                ...(authorized.login.trustedOwnerPhone !== undefined
                  ? { trustedOwnerPhone: authorized.login.trustedOwnerPhone }
                  : {}),
                socketId,
                subject: authorized.login.session.subject,
                scopes: channelGrant?.scopes ?? authorized.login.session.scopes,
                ...(channelGrant ? { channelTarget: channelGrant.channelTarget } : {}),
                connectedAt,
                client,
              }
            : {
                deviceId: authorized.device.id,
                devicePublicKey: Buffer.from(authorized.device.publicKey, "base64url"),
                device: authorized.device,
                socketId,
                subject: `e2e-device:${authorized.device.id}`,
                scopes: channelGrant?.scopes ?? AuthStandardClientScopes,
                connectedAt,
                client,
                ...(channelGrant ? { channelTarget: channelGrant.channelTarget } : {}),
              };
        /** Carries RPC and inner HTTP: an enrolled device's main session, or a login's. */
        const carriesRpc = authorized.kind !== "channel";
        // Grants this session mints outlive it for a while (A-E15a.4).
        if (carriesRpc) {
          yield* Effect.addFinalizer(() => grants.sessionClosed(context.socketId));
        }
        // Subscribe before `ready`, so no change after it is missed. The stream subscribes only
        // once it runs, so it runs from here on, not from the loop below.
        const originRemoved = yield* Deferred.make<CloseReason>();
        const changes = yield* Queue.sliding<Devices.DeviceChange>(128);
        yield* Stream.runForEach(store.changes, (change) =>
          Effect.gen(function* () {
            // Act on origin removal before queueing so a slow peer or burst of notices cannot delay or drop it.
            if (
              change.change === "web-origin-removed" &&
              device?.kind === "web" &&
              device.codeOrigin === change.label
            ) {
              yield* Deferred.succeed(originRemoved, "web-origin-not-allowed");
            }
            yield* Queue.offer(changes, change);
          }),
        ).pipe(Effect.forkScoped({ startImmediately: true }));
        const checkWebDeviceAccess = Effect.gen(function* (): Effect.fn.Return<
          CloseReason | undefined
        > {
          if (device?.kind !== "web") return undefined;
          const now = yield* store.state;
          if (now.status === "locked") return "server-error";
          if (!now.document.allowedWebOrigins.includes(device.codeOrigin ?? "")) {
            return "web-origin-not-allowed";
          }
          return undefined;
        });
        // The origin may have been removed or the store locked after AUTHORIZE looked and before this heard of it.
        const refusedAfterSubscribe = yield* checkWebDeviceAccess;
        if (refusedAfterSubscribe !== undefined) return yield* refuse(refusedAfterSubscribe);
        const rpcSocket = innerRpcSocket(session, { deflate: true });
        inner = rpcSocket;
        yield* Effect.addFinalizer(() => Effect.sync(rpcSocket.end));
        // A login ends when `/ws` would have closed it; a device when it is removed.
        const invalidated: Effect.Effect<CloseReason> = login
          ? Effect.as(login.invalidated, "session-invalid" as const)
          : store.awaitInvalidation(context.deviceId);
        const invalidation: SessionInvalidation.SessionInvalidation["Service"] = {
          await: Effect.raceFirst(
            Effect.asVoid(invalidated),
            authorized.kind === "channel" ? authorized.grant.revoked : Effect.never,
          ),
        };
        if (carriesRpc && options.router && runInner) {
          // Handlers run in the session's scope with the server's services, and
          // stop when the session ends.
          innerHttp = makeInnerHttp({
            router: options.router,
            ...(options.routerConfig ? { routerConfig: options.routerConfig } : {}),
            environmentId,
            session: toRpcSession(context),
            invalidation,
            run: (effect) => runInner(effect),
          });
        }

        const requireState = yield* store.requireState;
        const mixed = Option.isSome(outsideAgents) ? yield* outsideAgents.value.enabled : false;
        if (closed) return;
        const refusedBeforeReady = (yield* Deferred.isDone(originRemoved))
          ? ("web-origin-not-allowed" as const)
          : yield* checkWebDeviceAccess;
        if (refusedBeforeReady !== undefined) return yield* refuse(refusedBeforeReady);
        deliver = (message) => {
          if (typeof message === "string") return closeSocket(1002);
          session.receiveCiphertext(message);
        };
        sendingReady = true;
        yield* control({
          t: "ready",
          v: version === 2 ? 2 : 1,
          vmax: E2E_PROTOCOL_VERSION,
          // A login has no device id to pin; the client in session mode does not read it.
          deviceId: device?.id ?? "session",
          require: requireState === "on",
          mixed,
        });
        sendingReady = false;
        // Never start the session for a socket dropped before or while `ready` left.
        if (closed || !wire.ready) return closeSocket(1002);

        // --- OPEN ------------------------------------------------------------
        if (authorized.kind === "session" && authorized.login.trustedOwnerPhone === true) {
          noteOwnerPhoneEncryptedConnection(authorized.login.session.proofKeyThumbprint);
        } else if (authorized.kind === "main") {
          // Beside the session: it writes to disk, and the client is waiting for its first answer.
          yield* Effect.forkScoped(
            Effect.uninterruptible(store.noteDeviceEncryptedConnection(authorized.device.id)),
          );
        }
        // The only record of which connections run encrypted, and how: a client that falls
        // back to the plain socket leaves no line here.
        const surface = authorized.client.surface;
        const clientSurface = isClientSurface(surface) ? surface : "other";
        yield* Effect.logInfo(
          `End-to-end session opened: ${authorized.kind}, protocol version ${version}, ${clientSurface} client`,
        );
        // The packaged app keeps traces, not log lines: this span is the record that stays.
        yield* Effect.void.pipe(
          Effect.withSpan("e2e.session.opened", {
            attributes: {
              "e2e.login": authorized.kind,
              "e2e.protocol_version": version,
              "e2e.client_surface": clientSurface,
            },
          }),
        );
        let pinned = false;
        // Channel liveness (A-E15a.6): a CONTROL ping every interval; the second
        // interval in a row without its pong closes the socket. WebSocket ping
        // frames prove nothing: an intermediary can answer them.
        const liveness = { n: 0, answered: true };
        const livenessLost = yield* Deferred.make<void>();
        if (authorized.kind === "channel") {
          const pingMs = options.channelPingMs ?? CHANNEL_PING_MS;
          yield* Effect.forkScoped(
            Effect.gen(function* () {
              let misses = 0;
              while (true) {
                liveness.answered = false;
                void session.sendControl({ t: "ping", n: liveness.n }).catch(() => undefined);
                yield* Effect.sleep(pingMs);
                misses = liveness.answered ? 0 : misses + 1;
                if (misses >= 2) return yield* Deferred.succeed(livenessLost, undefined);
                liveness.n = (liveness.n + 1) >>> 0;
              }
            }),
          );
        }
        yield* Effect.forkScoped(
          Effect.forever(
            Effect.flatMap(Queue.take(controls), (message) => {
              pendingControls--;
              if (!acceptingInput) return Effect.void;
              if (authorized.kind === "channel") {
                // The stream layer lets only ping and pong through on channels.
                if (message.t === "pong" && message.n === liveness.n) liveness.answered = true;
                if (message.t === "ping") return control({ t: "pong", n: message.n });
                return Effect.void;
              }
              if (message.t === "pinned") {
                // Nothing was pinned to a login, so it can never start the require switch.
                if (!device) return Effect.void;
                if (message.deviceId !== device.id) {
                  return Effect.sync(() => {
                    session.close();
                  });
                }
                if (pinned) return Effect.void;
                pinned = true;
                return Option.isSome(switchHook)
                  ? switchHook.value.maybeRun(device.id)
                  : Effect.void;
              }
              if (message.t === "channel" || message.t === "channel-end") {
                return grants
                  .request(context, message, login)
                  .pipe(Effect.flatMap((reply) => (reply ? control(reply) : Effect.void)));
              }
              return Effect.void;
            }),
          ),
        );
        yield* Effect.forkScoped(
          Effect.forever(
            Effect.flatMap(Queue.takeAll(changes), (batch) =>
              Effect.forEach(
                batch,
                (change) =>
                  Effect.gen(function* () {
                    if (authorized.kind === "main") {
                      yield* control({
                        t: "devices-changed",
                        change: change.change,
                        label: change.label,
                        at: change.at,
                      });
                      if (change.change === "require-on" || change.change === "require-off") {
                        yield* control({
                          t: "require-changed",
                          require: change.change === "require-on",
                        });
                      }
                    } else if (
                      authorized.kind === "session" &&
                      (change.change === "require-on" || change.change === "require-off")
                    ) {
                      // A login hears no names, but `ready` told it this too. Unreadable keys
                      // also say `require-on`, where they refuse nobody unless it was on.
                      const now = yield* store.state;
                      yield* control({
                        t: "require-changed",
                        require: now.status === "locked" ? now.requireWasOn : now.document.require,
                      });
                    }
                  }),
                { discard: true },
              ),
            ),
          ).pipe(Effect.ignore),
        );

        const work = carriesRpc
          ? options.serveRpc(context, rpcSocket.socket).pipe(
              Effect.provideService(SessionInvalidation.SessionInvalidation, invalidation),
              // URLs minted over RPC carry the session flag (§8.5).
              Effect.provideService(E2eRequestSession, {
                session: toRpcSession(context),
                devicePublicKey: context.devicePublicKey,
              }),
              Effect.as(undefined),
            )
          : preview
            ? Deferred.await(preview.request).pipe(
                Effect.flatMap(preview.serve),
                Effect.provideService(E2eRequestSession, { session: toRpcSession(context) }),
                Effect.as(undefined),
              )
            : Effect.never;
        const outcome = yield* Effect.raceAll([
          Deferred.await(sessionClosed).pipe(Effect.as(undefined)),
          Deferred.await(gone).pipe(Effect.as(undefined)),
          work,
          invalidated.pipe(Effect.tap(() => Effect.sync(stopInput))),
          Deferred.await(originRemoved).pipe(Effect.tap(() => Effect.sync(stopInput))),
          Deferred.await(livenessLost).pipe(
            Effect.tap(() => Effect.sync(stopInput)),
            Effect.as(undefined),
          ),
          authorized.kind === "channel"
            ? authorized.grant.revoked.pipe(
                Effect.tap(() => Effect.sync(stopInput)),
                Effect.as("grant-expired" as const),
              )
            : Effect.never,
        ]).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              stopInput();
              // Server shutdown: say so, best effort, before the socket goes.
              if (!closed) {
                if (raw.writableLength > SOCKET_BUFFER_LIMIT) dropSocket();
                else void session.sendControl(closeMessage("shutdown")).catch(() => undefined);
              }
            }),
          ),
        );
        stopInput();
        inner?.end();
        if (closed) return;
        // A handler may see the removal first and end the RPC session; still say why.
        // A login has no device to look up: its end arrives through `invalidated`.
        const reason =
          outcome ??
          (login
            ? undefined
            : yield* store.findDevice(context.devicePublicKey).pipe(
                Effect.map((found) => (found ? undefined : ("device-removed" as const))),
                Effect.orElseSucceed(() => "server-error" as const),
              ));
        if (reason !== undefined) return yield* refuse(reason);
        closeSocket(1000);
      }).pipe(Effect.catchTags({ SocketClosed: () => Effect.void })),
    ).pipe(Effect.catchCause(() => Effect.void));
    return notUpgrade ? HttpServerResponse.empty({ status: 404 }) : HttpServerResponse.empty();
  });

const closeMessage = (reason: CloseReason): ControlMessage => ({
  t: "close",
  reason,
  message: CLOSE_MESSAGES[reason],
});

/**
 * The socket the RPC server reads: decrypted RPC messages in, `writeRpc` out
 * (the trick `withChunkedMessages` uses for the plaintext socket). Its write
 * waits while the session's RPC queue is above its bound (A-E3.5).
 */
export const innerRpcSocket = (
  session: Pick<EncryptedStreamSession, "writeRpc" | "close">,
  options: { readonly deflate?: boolean } = {},
) => {
  const queue: Message[] = [];
  let queuedBytes = 0;
  let ended = false;
  let waiter: (() => void) | undefined;
  const wake = () => {
    const resume = waiter;
    waiter = undefined;
    resume?.();
  };
  const closeError = () =>
    new Socket.SocketError({ reason: new Socket.SocketCloseError({ code: 1000 }) });
  const reader: Socket.Socket["reader"] = Effect.gen(function* () {
    const scope = yield* Effect.scope;
    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => {
        ended = true;
        wake();
      }),
    );
    return {
      pull: Effect.callback<readonly [Message, ...Message[]], Socket.SocketError>((resume) => {
        const take = () => {
          if (queue.length > 0) {
            const batch = queue.splice(0) as unknown as readonly [Message, ...Message[]];
            queuedBytes = 0;
            resume(Effect.succeed(batch));
          } else if (ended) {
            resume(Effect.fail(closeError()));
          } else {
            waiter = take;
          }
        };
        take();
        return Effect.sync(() => {
          if (waiter === take) waiter = undefined;
        });
      }),
      upgrade: () => Effect.fail(closeError()),
    } satisfies Socket.Reader;
  });
  const write = (chunk: Message | Socket.CloseEvent): Effect.Effect<void, Socket.SocketError> =>
    Socket.isCloseEvent(chunk)
      ? Effect.sync(() => {
          ended = true;
          wake();
          session.close();
        })
      : Effect.tryPromise({
          try: () => {
            // §5.4: record-layer DEFLATE, server to client, messages of 1024 bytes or more.
            if (!options.deflate) return session.writeRpc(chunk);
            const size = typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.byteLength;
            if (size < MIN_DEFLATE_BYTES || size > WS_MESSAGE_MAX_DECOMPRESSED_BYTES) {
              return session.writeRpc(chunk);
            }
            const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
            // Only when it shrinks and fits the compressed cap; otherwise send it as
            // is. zlib stops as soon as the output passes the cap (L2), so data that
            // does not compress costs at most that much output and time.
            let deflated: Buffer;
            try {
              deflated = NodeZlib.deflateRawSync(bytes, {
                maxOutputLength: Math.min(size - 1, WS_MESSAGE_MAX_COMPRESSED_BYTES),
              });
            } catch {
              return session.writeRpc(chunk);
            }
            return session.writeRpc(deflated, {
              uncompressedBytes: bytes.byteLength,
              text: typeof chunk === "string",
            });
          },
          catch: (cause) =>
            new Socket.SocketError({ reason: new Socket.SocketWriteError({ cause }) }),
        });
  const writer: Socket.Socket["writer"] = Effect.succeed({
    write,
    writeAll: (chunks) => Effect.forEach(chunks, write, { discard: true }),
  });
  return {
    socket: Socket.make({ reader, writer }),
    /** False when the backlog bound is exceeded; the caller closes the session. */
    push: (message: Message): boolean => {
      if (ended) return true;
      // Real UTF-8 bytes: the largest legal message (16 MiB) always fits an empty queue.
      queuedBytes += typeof message === "string" ? Buffer.byteLength(message) : message.byteLength;
      queue.push(message);
      wake();
      return queuedBytes <= INNER_RPC_BACKLOG_BYTES && queue.length <= INNER_RPC_BACKLOG_MESSAGES;
    },
    end: () => {
      ended = true;
      wake();
    },
  };
};
