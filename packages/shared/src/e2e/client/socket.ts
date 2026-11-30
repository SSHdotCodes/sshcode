import { deriveEnrollmentPsk, type EnrollmentSecret } from "../enrollment.ts";
import type { MacPin } from "../keyStores.ts";
import {
  createNoiseHandshake,
  NoiseIdentity,
  NoiseStaticKeyMismatch,
  sshCodeNoisePrologue,
  type NoiseHandshake,
  type NoiseHandshakeFinish,
} from "../noise.ts";
import { generateKeyPair, type NoisePrimitives } from "../primitives.ts";
import { checkPaddedCiphertext } from "../records.ts";
import { defaultTextCodec, type StreamTextCodec } from "../stream-protocol.ts";
import { MAX_SESSION_WINDOW } from "../stream-window.ts";
import {
  createStreamSession,
  type EncryptedStreamSession,
  type StreamClock,
  type StreamSessionEvent,
  type StreamSessionOptions,
} from "../streams.ts";
import {
  checkMessage2Payload,
  frameMessage1,
  frameMessage3,
  HANDSHAKE_TIMEOUT_MS,
  message2Body,
  parseDevicesChanged,
  parseFirstRecord,
  parseRemoteClose,
  resolveOwnerE2eRoute,
  type E2eDevicesChanged,
  type E2eReady,
  type RemoteCloseReason,
} from "./protocol.ts";
import { ClientTrustError, type ClientTrustStore, type PreparedEnrollment } from "./trustStore.ts";

export { resolveOwnerE2eRoute } from "./protocol.ts";

export interface E2eWireSocket {
  /** Subscribe immediately after construction, before the platform dispatches socket events. */
  readonly listen: (events: {
    readonly open: () => void;
    readonly message: (data: Uint8Array | string) => void;
    readonly close: () => void;
    readonly error: () => void;
  }) => () => void;
  readonly send: (bytes: Uint8Array) => void;
  readonly close: () => void;
}

type Enrollment = {
  /** Deadline in the same monotonic time base as clock.now(). */
  readonly expiresAt: number;
  readonly label: string;
  readonly kind: "ios" | "android" | "desktop" | "web" | "server";
} & (
  | {
      readonly secret: Extract<EnrollmentSecret, { kind: "token" }>;
      readonly expectedRemoteStaticKey: Uint8Array;
    }
  | {
      readonly secret: Extract<EnrollmentSecret, { kind: "code" }>;
      readonly expectedRemoteStaticKey?: never;
    }
);

export type E2eFailure =
  | {
      readonly state: "transient";
      readonly reason:
        | "unreachable"
        | "message-2"
        | "ready"
        | "session"
        | "store-unavailable"
        | "trust-changed"
        | "server-error"
        | "shutdown";
      readonly interference?: true;
    }
  | {
      readonly state: "blocked";
      readonly reason:
        | "enrollment-required"
        | "enrollment-expired"
        | "identity-changed"
        | "insecure-context"
        | "store-corrupt"
        | "client-metadata-invalid"
        | "device-unknown"
        | "device-removed"
        | "protocol-incompatible"
        | "web-origin-not-allowed";
      readonly message?: string;
      readonly trustUpdateFailed?: true;
    };

/** How one client run ended. `loopback`: the caller keeps today's plaintext loopback path. */
export type E2eOutcome = E2eFailure | { readonly state: "stopped" | "loopback" };
interface OpenSession {
  readonly openStream: EncryptedStreamSession["openStream"];
  readonly writeRpc: (message: string | Uint8Array) => Promise<void>;
}
type DataEvent = Exclude<StreamSessionEvent, { type: "control" | "session-close" }>;

export type E2eClientEvent =
  | { readonly type: "open"; readonly ready: E2eReady; readonly session: OpenSession }
  | { readonly type: "require-changed"; readonly require: boolean }
  | E2eDevicesChanged
  | DataEvent;

export interface E2eClientOptions {
  readonly address: string;
  readonly environmentId: string;
  /** Leave absent if the runtime lacks secure crypto. */
  readonly primitives?: NoisePrimitives | undefined;
  readonly trust: ClientTrustStore;
  readonly clock: StreamClock;
  readonly enrolledAt: () => string;
  readonly openSocket: (url: string) => E2eWireSocket;
  readonly orchestrationProtocol: number;
  readonly client: {
    readonly surface: string;
    readonly appVersion: string;
    readonly deviceModel?: string;
    readonly os?: string;
    readonly connectionMethod?: string;
    readonly codeOrigin?: string;
  };
  readonly enrollment?: Enrollment;
  readonly onEvent: (event: E2eClientEvent) => void;
  readonly onActivity?: () => void;
  readonly textCodec?: StreamTextCodec;
  readonly inflateRpc?: NonNullable<
    Extract<StreamSessionOptions, { role: "client" }>["inflateRpc"]
  >;
  readonly onRetry?: (failure: Extract<E2eFailure, { state: "transient" }>) => void;
  /** Return undefined to leave retry ownership with the caller. Defaults to bounded backoff. */
  readonly retryDelay?: (attempt: number) => number | undefined;
}

function storeFailure(error: unknown): E2eFailure {
  if (error instanceof ClientTrustError) {
    if (error.reason === "corrupt") return { state: "blocked", reason: "store-corrupt" };
    if (error.reason === "changed") return { state: "transient", reason: "trust-changed" };
  }
  return { state: "transient", reason: "store-unavailable" };
}

function transient(reason: Extract<E2eFailure, { state: "transient" }>["reason"]): E2eFailure {
  return { state: "transient", reason };
}

function defaultBackoff(attempt: number) {
  return Math.min(10_000, 250 * 2 ** Math.min(attempt - 1, 6));
}

/** Establish one authenticated session. After open, the caller owns reconnect and the watchdog. */
export function startE2eClient(options: E2eClientOptions) {
  let stopped = false;
  let interrupt: (() => void) | undefined;
  function close() {
    stopped = true;
    interrupt?.();
  }

  async function run(): Promise<E2eOutcome> {
    const { trust, clock, primitives, environmentId, enrollment } = options;
    let prepared: PreparedEnrollment | undefined;
    let psk: Uint8Array | undefined;
    let unwatch: (() => void) | undefined;
    let invalidated = false;
    let attempts = 0;
    let failedMessage2 = 0;
    try {
      let route: ReturnType<typeof resolveOwnerE2eRoute>;
      try {
        route = resolveOwnerE2eRoute(options.address);
      } catch {
        return transient("unreachable");
      }
      if (route.kind === "loopback") return { state: "loopback" };
      if (!primitives) return { state: "blocked", reason: "insecure-context" };
      const codec = options.textCodec ?? defaultTextCodec();
      if (enrollment) psk = deriveEnrollmentPsk(primitives, enrollment.secret, environmentId);
      const expectedEnrollmentKey = enrollment?.expectedRemoteStaticKey?.slice();
      unwatch = trust.watchPin(environmentId, () => {
        invalidated = true;
        interrupt?.();
      });

      for (;;) {
        if (stopped || invalidated) break;
        if (enrollment && clock.now() >= enrollment.expiresAt) {
          return { state: "blocked", reason: "enrollment-expired" };
        }
        let outcome: E2eOutcome = transient("store-unavailable");
        let opened = false;
        let pinned: MacPin | undefined;
        let identity: NoiseIdentity | undefined;
        try {
          if (enrollment) {
            prepared ??= await trust.prepareEnrollment(environmentId, () =>
              generateKeyPair(primitives),
            );
            pinned = prepared.pin;
            identity = new NoiseIdentity(primitives, prepared.key.privateKey);
          } else {
            pinned = await trust.readPin(environmentId);
            if (!pinned) return { state: "blocked", reason: "enrollment-required" };
            const key = await trust.readDeviceKey();
            if (!key) return { state: "blocked", reason: "enrollment-required" };
            try {
              identity = new NoiseIdentity(primitives, key.privateKey);
            } finally {
              key.privateKey.fill(0);
            }
          }
        } catch (error) {
          outcome = storeFailure(error);
        }
        if (identity) {
          try {
            if (stopped || invalidated) break;
            const attempt = connect({
              options,
              primitives,
              codec,
              url: route.url,
              identity,
              psk,
              pinned,
              prepared,
              expectedRemoteKey: enrollment ? expectedEnrollmentKey : pinned?.publicKey,
              onOpen: () => {
                opened = true;
                prepared?.key.privateKey.fill(0);
                psk?.fill(0);
              },
            });
            interrupt = attempt.stop;
            if (stopped || invalidated) attempt.stop();
            outcome = await attempt.done;
          } finally {
            identity.close();
          }
        }
        if (outcome.state === "blocked" && outcome.reason === "device-removed") return outcome;
        if (stopped || invalidated) break;
        interrupt = undefined;
        const result = outcome;

        if (opened || result.state !== "transient" || result.reason === "trust-changed")
          return result;
        failedMessage2 = result.reason === "message-2" ? failedMessage2 + 1 : 0;
        const retry = failedMessage2 >= 3 ? ({ ...result, interference: true } as const) : result;
        const delay = (options.retryDelay ?? defaultBackoff)(++attempts);
        if (delay === undefined) return retry;
        options.onRetry?.(retry);
        if (stopped || invalidated) break;
        await new Promise<void>((resolve) => {
          const wait = enrollment
            ? Math.min(delay, Math.max(0, enrollment.expiresAt - clock.now()))
            : delay;
          const cancel = clock.schedule(wait, resolve);
          interrupt = () => {
            cancel();
            resolve();
          };
        });
        interrupt = undefined;
      }
      return stopped ? { state: "stopped" } : transient("trust-changed");
    } catch {
      return stopped ? { state: "stopped" } : transient("session");
    } finally {
      interrupt = undefined;
      unwatch?.();
      prepared?.key.privateKey.fill(0);
      psk?.fill(0);
    }
  }
  const done = run();
  return { done, close };
}

interface AttemptInput {
  readonly options: E2eClientOptions;
  readonly primitives: NoisePrimitives;
  readonly codec: StreamTextCodec;
  readonly url: string;
  readonly identity: NoiseIdentity;
  readonly psk: Uint8Array | undefined;
  readonly pinned: MacPin | undefined;
  readonly prepared: PreparedEnrollment | undefined;
  readonly expectedRemoteKey: Uint8Array | undefined;
  readonly onOpen: () => void;
}

type Phase =
  | "opening"
  | "writing-1"
  | "message-2"
  | "checking-2"
  | "ready"
  | "checking-ready"
  | "open"
  | "closed";

function wireFailure(phase: Phase): Extract<E2eFailure, { state: "transient" }>["reason"] {
  switch (phase) {
    case "message-2":
    case "checking-2":
      return "message-2";
    case "ready":
    case "checking-ready":
      return "ready";
    case "open":
      return "session";
    default:
      return "unreachable";
  }
}

function connect(input: AttemptInput) {
  const { options, codec, primitives, identity, psk, prepared } = input;
  const { clock, environmentId, enrollment } = options;
  let phase: Phase = "opening";
  let socket: E2eWireSocket | undefined;
  let unlisten: (() => void) | undefined;
  let cancelTimer: (() => void) | undefined;
  let handshake: NoiseHandshake | undefined;
  let split: NoiseHandshakeFinish | undefined;
  let session: EncryptedStreamSession | undefined;
  let authenticatedPin = input.pinned;
  let peerStatic: Uint8Array | undefined;
  const waiting: Uint8Array[] = [];
  let waitingBytes = 0;
  let resolve!: (outcome: E2eOutcome | Promise<E2eOutcome>) => void;
  const done = new Promise<E2eOutcome>((pass) => {
    resolve = pass;
  });

  function terminate(outcome: E2eOutcome | Promise<E2eOutcome>) {
    if (phase === "closed") return;
    phase = "closed";
    cancelTimer?.();
    unlisten?.();
    handshake?.close();
    if (session) session.close();
    else if (split?.state === "ready") split.result.transport.close();
    else split?.close();
    identity.close();
    waiting.length = 0;
    try {
      socket?.close();
    } catch {
      // A failed outer close cannot change the authenticated outcome.
    } finally {
      resolve(outcome);
    }
  }

  function arm(reason: "unreachable" | "message-2" | "ready") {
    cancelTimer?.();
    const remaining = enrollment ? Math.max(0, enrollment.expiresAt - clock.now()) : Infinity;
    cancelTimer = clock.schedule(Math.min(HANDSHAKE_TIMEOUT_MS, remaining), () =>
      terminate(
        remaining > HANDSHAKE_TIMEOUT_MS
          ? transient(reason)
          : { state: "blocked", reason: "enrollment-expired" },
      ),
    );
  }

  async function writeFirst() {
    if (phase !== "opening") return;
    phase = "writing-1";
    try {
      const mode = psk ? { pattern: "XXpsk3" as const, psk } : { pattern: "XX" as const };
      handshake = createNoiseHandshake(primitives, {
        role: "initiator",
        identity,
        prologue: sshCodeNoisePrologue(mode.pattern, environmentId),
        ...(input.expectedRemoteKey ? { expectedRemoteStaticKey: input.expectedRemoteKey } : {}),
        ...mode,
      });
      const body = await handshake.writeMessage();
      if (isClosed()) return;
      phase = "message-2";
      arm("message-2");
      socket!.send(frameMessage1(body, psk !== undefined));
    } catch {
      terminate(transient("unreachable"));
    }
  }

  function isClosed() {
    return phase === "closed";
  }

  async function readSecond(packet: Uint8Array) {
    phase = "checking-2";
    let reason: "message-2" | "ready" = "message-2";
    try {
      const payload = await handshake!.readMessage(message2Body(packet));
      try {
        checkMessage2Payload(codec, payload);
      } finally {
        payload.fill(0);
      }
      if (isClosed()) return;
      reason = "ready";
      const { surface, appVersion, deviceModel, os, connectionMethod, codeOrigin } = options.client;
      const metadata = codec.encode(
        JSON.stringify({
          v: 1,
          vmax: 1,
          op: options.orchestrationProtocol,
          client: { surface, appVersion, deviceModel, os, connectionMethod, codeOrigin },
          ...(enrollment ? { enroll: { label: enrollment.label, kind: enrollment.kind } } : {}),
        }),
      );
      let message: Uint8Array;
      try {
        if (metadata.length > 4096 - 65) {
          terminate({ state: "blocked", reason: "client-metadata-invalid" });
          return;
        }
        message = frameMessage3(await handshake!.writeMessage(metadata));
      } finally {
        metadata.fill(0);
      }
      if (isClosed()) return;
      const result = await handshake!.finish();
      if (isClosed()) {
        if (result.state === "ready") result.result.transport.close();
        else result.close();
        return;
      }
      split = result;
      identity.close();
      phase = "ready";
      arm("ready");
      socket!.send(message);
    } catch (error) {
      if (error instanceof NoiseStaticKeyMismatch) {
        terminate({ state: "blocked", reason: "identity-changed" });
      } else terminate(transient(reason));
    }
  }

  function remoteClose(reason: RemoteCloseReason, message?: string) {
    if (reason === "server-error" || reason === "shutdown") {
      terminate(transient(reason));
      return;
    }
    const failure: E2eFailure = {
      state: "blocked",
      reason,
      ...(reason === "protocol-incompatible" && message ? { message } : {}),
    };
    const pin = authenticatedPin;
    if (
      reason === "device-removed" &&
      pin &&
      peerStatic &&
      primitives.equal(pin.publicKey, peerStatic)
    ) {
      terminate(
        options.trust.removePin(environmentId, pin).then(
          () => failure,
          () => ({ ...failure, trustUpdateFailed: true }),
        ),
      );
    } else terminate(failure);
  }

  function streamEvent(event: StreamSessionEvent) {
    if (event.type === "session-close") {
      terminate(transient("session"));
      return;
    }
    if (phase !== "open") return;
    if (event.type !== "control") {
      options.onEvent(event);
      return;
    }
    const control = event.message;
    switch (control.t) {
      case "close": {
        const { reason, message } = parseRemoteClose(control);
        remoteClose(reason, message);
        return;
      }
      case "devices-changed":
        options.onEvent(parseDevicesChanged(control));
        return;
      case "require-changed":
        if (typeof control.require !== "boolean") throw new Error("Invalid E2E require change");
        options.onEvent({ type: "require-changed", require: control.require });
        return;
      default:
        throw new Error("Unexpected E2E control");
    }
  }

  async function readReady(packet: Uint8Array) {
    phase = "checking-ready";
    try {
      const opening = split!;
      const { result, firstRecord } =
        opening.state === "awaiting-responder"
          ? await opening.confirm(packet)
          : {
              result: opening.result,
              firstRecord: await opening.result.transport.receiveRecord(packet),
            };
      let first: ReturnType<typeof parseFirstRecord>;
      try {
        if (isClosed()) return;
        peerStatic = result.remoteStaticKey;
        first = parseFirstRecord(codec, firstRecord);
      } finally {
        firstRecord.data.fill(0);
      }
      cancelTimer?.();
      if (first.type === "close") {
        remoteClose(first.reason, first.message);
        return;
      }
      if (prepared) {
        const pin: MacPin = {
          v: 1,
          publicKey: peerStatic,
          enrolledAt: options.enrolledAt(),
          deviceId: first.deviceId,
        };
        try {
          await prepared.commit(pin);
        } catch (error) {
          terminate(storeFailure(error));
          return;
        }
        authenticatedPin = pin;
      } else if (first.deviceId !== authenticatedPin?.deviceId) {
        terminate({ state: "blocked", reason: "device-unknown" });
        return;
      }
      if (isClosed()) return;
      const writer = createStreamSession({
        role: "client",
        transport: result.transport,
        clock,
        textCodec: codec,
        sendCiphertext: (bytes) => socket!.send(bytes),
        onEvent: streamEvent,
        ...(options.inflateRpc ? { inflateRpc: options.inflateRpc } : {}),
      });
      session = writer;
      await writer.sendControl({ t: "pinned", deviceId: first.deviceId });
      if (isClosed()) return;
      phase = "open";
      input.onOpen();
      options.onEvent({
        type: "open",
        ready: { deviceId: first.deviceId, require: first.require, mixed: first.mixed },
        session: {
          openStream: (head, config) => writer.openStream(head, config),
          writeRpc: (message) => writer.writeRpc(message),
        },
      });
      for (const record of waiting) writer.receiveCiphertext(record);
      waiting.length = 0;
    } catch {
      terminate(transient("ready"));
    }
  }

  function read(data: Uint8Array | string) {
    const stage = phase;
    if (stage === "closed") return;
    try {
      if (typeof data === "string") throw new Error("Expected E2E binary frame");
      switch (stage) {
        case "message-2":
          message2Body(data);
          void readSecond(Uint8Array.from(data));
          return;
        case "ready":
        case "checking-ready":
        case "open":
          checkPaddedCiphertext(data);
          options.onActivity?.();
          if (isClosed()) return;
          if (stage === "open") session!.receiveCiphertext(data);
          else if (stage === "ready") void readReady(Uint8Array.from(data));
          else {
            waitingBytes += data.length;
            if (waitingBytes > MAX_SESSION_WINDOW) throw new Error("E2E ready queue limit");
            waiting.push(Uint8Array.from(data));
          }
          return;
        default:
          throw new Error("Unexpected E2E handshake frame");
      }
    } catch {
      terminate(transient(wireFailure(stage)));
    }
  }

  function outerFailure() {
    terminate(transient(wireFailure(phase)));
  }

  try {
    socket = options.openSocket(input.url);
    arm("unreachable");
    unlisten = socket.listen({
      open: () => {
        void writeFirst();
      },
      message: read,
      close: outerFailure,
      error: outerFailure,
    });
    if (isClosed()) unlisten();
  } catch {
    terminate(transient("unreachable"));
  }
  return { done, stop: () => terminate({ state: "stopped" }) };
}
