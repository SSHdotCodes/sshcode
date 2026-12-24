import * as Base64Url from "effect/encoding/Base64Url";

import { deriveEnrollmentPsk, type EnrollmentSecret } from "../enrollment.ts";
import type { MacPin } from "../keyStores.ts";
import {
  createNoiseHandshake,
  E2E_PROTOCOL_VERSION,
  NoiseIdentity,
  NoiseStaticKeyMismatch,
  sshCodeNoisePrologue,
  type NoiseHandshake,
  type NoiseHandshakeFinish,
} from "../noise.ts";
import { copyBytes, generateKeyPair, type NoisePrimitives } from "../primitives.ts";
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
  type SessionCredential,
  type SessionLogin,
} from "./protocol.ts";
import { ClientTrustError, type ClientTrustStore, type PreparedEnrollment } from "./trustStore.ts";

export { resolveOwnerE2eRoute } from "./protocol.ts";
export type { SessionCredential, SessionLogin } from "./protocol.ts";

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
        | "web-origin-not-allowed"
        | "session-invalid";
      readonly message?: string;
      readonly trustUpdateFailed?: true;
    };

/** How one client run ended. `loopback`: the caller keeps today's plaintext loopback path. */
export type E2eOutcome = E2eFailure | { readonly state: "stopped" | "loopback" };
export interface PreviewChannelTarget {
  readonly threadId: string;
  readonly tabId: string;
  readonly interactive: boolean;
}

/** The only key material the bundled viewer receives. No login, device key or RPC access. */
export interface PreviewChannelGrant {
  readonly environmentId: string;
  readonly url: string;
  readonly privateKey: readonly number[];
  readonly serverKey: readonly number[];
  readonly version: 1 | 2;
  readonly orchestrationProtocol: number;
  readonly appVersion: string;
}

interface OpenSession {
  /** The caller aborts on unmount, including while the server is answering. */
  readonly grantPreview?: (
    target: PreviewChannelTarget,
    signal: AbortSignal,
  ) => Promise<PreviewChannelGrant>;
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
  /**
   * Session mode. With no pin for the environment and no enrollment, the client carries this
   * login inside message 3 instead of stopping at `enrollment-required`. It uses a key made
   * for that one socket, expects the server key it remembered (none on first use) and
   * remembers the key of the first `ready`. A pin always wins: an enrolled device never
   * sends a login. The login is made per handshake and names it (`SessionLogin`). A ticket is
   * single use, so a caller whose login holds one owns the retries.
   */
  readonly session?: SessionLogin;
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

/**
 * Inside one run: this attempt stopped before message 3 because the other protocol version is
 * the right one, and the next attempt starts with it at once.
 */
interface VersionSwitch {
  readonly state: "switch-version";
  readonly version: 1 | 2;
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
        // Version 2 is the hybrid handshake. Enrollment has only version 1, as does a
        // runtime without ML-KEM.
        const newest = primitives.kem && !enrollment ? E2E_PROTOCOL_VERSION : 1;
        let version: 1 | 2 | undefined;
        let knownServerVersion: number | undefined;
        let switches = 0;
        let abandoned = false;
        // One pass per protocol version tried. A server that runs a newer version than the
        // one started with says so in message 2 (sealed under its key), and a server from
        // before version 2 closes on its first byte: either way the other version follows
        // at once, before anything of the login or the device has been sent.
        for (;;) {
          let pinned: MacPin | undefined;
          let identity: NoiseIdentity | undefined;
          let login: SessionLogin | undefined;
          let remembered: Uint8Array | undefined;
          try {
            if (enrollment) {
              if (version === undefined) {
                knownServerVersion = undefined;
                version = 1;
              }
              prepared ??= await trust.prepareEnrollment(environmentId, () =>
                generateKeyPair(primitives),
              );
              pinned = prepared.pin;
              identity = new NoiseIdentity(primitives, prepared.key.privateKey);
            } else {
              // Read the server version hint and pin concurrently to save a serial Keychain/storage hop.
              const [versionResult, pinResult] = await Promise.all([
                version === undefined && newest > 1
                  ? trust.readServerVersion(environmentId).catch(() => undefined)
                  : Promise.resolve(knownServerVersion),
                trust.readPin(environmentId),
              ]);
              if (version === undefined) {
                knownServerVersion = versionResult;
                version = newest > 1 && (knownServerVersion ?? 1) > 1 ? 2 : 1;
              }
              pinned = pinResult;
              if (!pinned && options.session) {
                // Session mode: nothing of this device is enrolled, so nothing of it is reused.
                remembered = await trust.readServerKey(environmentId);
                const key = generateKeyPair(primitives);
                try {
                  identity = new NoiseIdentity(primitives, key.privateKey);
                } finally {
                  key.privateKey.fill(0);
                }
                login = options.session;
              } else {
                if (!pinned) return { state: "blocked", reason: "enrollment-required" };
                const key = await trust.readDeviceKey();
                if (!key) return { state: "blocked", reason: "enrollment-required" };
                try {
                  identity = new NoiseIdentity(primitives, key.privateKey);
                } finally {
                  key.privateKey.fill(0);
                }
              }
            }
          } catch (error) {
            outcome = storeFailure(error);
          }
          if (!identity || version === undefined) break;
          let ended: E2eOutcome | VersionSwitch;
          try {
            if (stopped || invalidated) {
              abandoned = true;
              break;
            }
            const attempt = connect({
              options,
              primitives,
              codec,
              url: route.url,
              identity,
              psk,
              pinned,
              prepared,
              login,
              version,
              newest,
              knownServerVersion,
              expectedRemoteKey: enrollment
                ? expectedEnrollmentKey
                : login
                  ? remembered
                  : pinned?.publicKey,
              onOpen: () => {
                opened = true;
                prepared?.key.privateKey.fill(0);
                psk?.fill(0);
              },
            });
            interrupt = attempt.stop;
            if (stopped || invalidated) attempt.stop();
            ended = await attempt.done;
          } finally {
            identity.close();
          }
          if (ended.state !== "switch-version") {
            outcome = ended;
            break;
          }
          // Up, down and up again at most: a path that keeps cutting one version cannot spin.
          if (++switches > 2) {
            outcome = transient("message-2");
            break;
          }
          version = ended.version;
        }
        if (abandoned) break;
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
  /** A channel needs only its grant. It cannot read or change enrollment or pins. */
  readonly options:
    | E2eClientOptions
    | (Omit<E2eClientOptions, "trust" | "enrolledAt"> & {
        readonly trust?: never;
        readonly enrolledAt?: never;
      });
  readonly primitives: NoisePrimitives;
  readonly codec: StreamTextCodec;
  readonly url: string;
  readonly identity: NoiseIdentity;
  readonly psk: Uint8Array | undefined;
  readonly pinned: MacPin | undefined;
  readonly prepared: PreparedEnrollment | undefined;
  /** Session mode: makes the login for message 3. Its presence is what makes this attempt one. */
  readonly login: SessionLogin | undefined;
  /** The protocol version this attempt runs, and the newest this client runs. */
  readonly version: 1 | 2;
  readonly newest: number;
  /** What the store held for this server's newest version, to write only a change. */
  readonly knownServerVersion: number | undefined;
  readonly expectedRemoteKey: Uint8Array | undefined;
  readonly onOpen: () => void;
}

/** One channel handshake, pinned to the server authenticated on the main socket.
 * The view owns reconnects and reuses this grant across changes of frame size. */
export function startPreviewChannel(
  grant: PreviewChannelGrant,
  options: Pick<E2eClientOptions, "clock" | "openSocket" | "onEvent"> & {
    readonly primitives: NoisePrimitives;
  },
) {
  const { primitives } = options;
  const raw = Uint8Array.from(grant.privateKey);
  const identity = new NoiseIdentity(primitives, raw);
  raw.fill(0);
  const attempt = connect({
    options: {
      ...options,
      address: grant.url,
      environmentId: grant.environmentId,
      orchestrationProtocol: grant.orchestrationProtocol,
      client: { surface: "mobile", appVersion: grant.appVersion },
    },
    primitives,
    codec: defaultTextCodec(),
    url: grant.url,
    identity,
    psk: undefined,
    pinned: undefined,
    prepared: undefined,
    login: undefined,
    version: grant.version,
    newest: E2E_PROTOCOL_VERSION,
    knownServerVersion: grant.version,
    expectedRemoteKey: Uint8Array.from(grant.serverKey),
    onOpen: () => {},
  });
  return { done: attempt.done, close: attempt.stop };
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
  const { options, codec, primitives, identity, psk, prepared, login } = input;
  const { clock, environmentId, enrollment } = options;
  const channel = options.trust === undefined;
  const pendingGrants = new Map<string, (accepted: boolean) => void>();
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
  const hybrid = input.version === 2;
  let resolve!: (outcome: E2eOutcome | VersionSwitch | Promise<E2eOutcome>) => void;
  const done = new Promise<E2eOutcome | VersionSwitch>((pass) => {
    resolve = pass;
  });

  function terminate(outcome: E2eOutcome | VersionSwitch | Promise<E2eOutcome>) {
    if (phase === "closed") return;
    phase = "closed";
    cancelTimer?.();
    unlisten?.();
    for (const settle of pendingGrants.values()) settle(false);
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
      // Version 2 offers the newest version this client runs; the prologue binds the offer.
      const offer = hybrid ? input.newest : undefined;
      handshake = createNoiseHandshake(primitives, {
        role: "initiator",
        identity,
        prologue: sshCodeNoisePrologue(mode.pattern, environmentId, offer),
        hybrid,
        ...(input.expectedRemoteKey ? { expectedRemoteStaticKey: input.expectedRemoteKey } : {}),
        ...mode,
      });
      const body = await handshake.writeMessage();
      if (isClosed()) return;
      phase = "message-2";
      arm("message-2");
      socket!.send(frameMessage1(body, psk !== undefined, offer));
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
      const payload = await handshake!.readMessage(message2Body(packet, hybrid));
      let serverNewest: number;
      try {
        serverNewest = checkMessage2Payload(codec, payload, input.version);
      } finally {
        payload.fill(0);
      }
      if (isClosed()) return;
      // The server, speaking under its own static key, runs a newer version than this
      // handshake and so does this client. Stop here, before message 3 and whatever it
      // carries, and run that one. This is also what makes a forced downgrade visible: no
      // one on the path can produce this message.
      if (Math.min(serverNewest, input.newest) > input.version) {
        terminate({ state: "switch-version", version: 2 });
        return;
      }
      reason = "ready";
      // The login is made now, for this handshake: its proof names the transcript so far, so
      // a login read by anyone but the server it was meant for opens nothing.
      let session: SessionCredential | undefined;
      if (login) {
        const transcript = handshake!.handshakeHash();
        try {
          session = await login(Base64Url.encode(transcript));
        } catch {
          terminate({ state: "blocked", reason: "session-invalid" });
          return;
        } finally {
          transcript.fill(0);
        }
        if (isClosed()) return;
      }
      const { surface, appVersion, deviceModel, os, connectionMethod, codeOrigin } = options.client;
      const metadata = codec.encode(
        JSON.stringify({
          v: input.version,
          vmax: input.newest,
          op: options.orchestrationProtocol,
          client: { surface, appVersion, deviceModel, os, connectionMethod, codeOrigin },
          ...(enrollment ? { enroll: { label: enrollment.label, kind: enrollment.kind } } : {}),
          // Encrypted to the server's static key, checked against the remembered one above.
          ...(session ? { session } : {}),
          ...(channel ? { channel: true } : {}),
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
      options.trust &&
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
      case "ping":
        if (channel)
          void session!
            .sendControl({ t: "pong", n: control.n })
            .catch(() => terminate(transient("session")));
        return;
      case "channel-ok":
      case "channel-refused":
        if (typeof control.key === "string")
          pendingGrants.get(control.key)?.(control.t === "channel-ok");
        return;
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

  async function grantPreview(
    writer: EncryptedStreamSession,
    serverKey: Uint8Array,
    target: PreviewChannelTarget,
    signal: AbortSignal,
  ): Promise<PreviewChannelGrant> {
    if (signal.aborted || isClosed()) throw new Error("Browser session ended.");
    const keyPair = generateKeyPair(primitives);
    const key = Base64Url.encode(keyPair.publicKey);
    const end = () => {
      pendingGrants.get(key)?.(false);
      void writer.sendControl({ t: "channel-end", key }).catch(() => {});
    };
    signal.addEventListener("abort", end, { once: true });
    try {
      const accepted = await new Promise<boolean>((resolve) => {
        const cancelTimeout = clock.schedule(HANDSHAKE_TIMEOUT_MS, () =>
          pendingGrants.get(key)?.(false),
        );
        pendingGrants.set(key, (ok) => {
          pendingGrants.delete(key);
          cancelTimeout();
          resolve(ok);
        });
        void writer
          .sendControl({ t: "channel", key, target: { ...target, kind: "preview" } })
          .catch(() => pendingGrants.get(key)?.(false));
      });
      if (!accepted || signal.aborted || isClosed())
        throw new Error("This session can't open an encrypted browser stream.");
      return {
        environmentId,
        url: input.url,
        privateKey: Array.from(keyPair.privateKey),
        serverKey: Array.from(serverKey),
        version: input.version,
        orchestrationProtocol: options.orchestrationProtocol,
        appVersion: options.client.appVersion,
      };
    } catch (error) {
      signal.removeEventListener("abort", end);
      if (!signal.aborted) end();
      throw error;
    } finally {
      keyPair.privateKey.fill(0);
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
        first = parseFirstRecord(codec, firstRecord, input.version);
      } finally {
        firstRecord.data.fill(0);
      }
      cancelTimer?.();
      if (first.type === "close") {
        remoteClose(first.reason, first.message);
        return;
      }
      if (prepared && options.trust) {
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
      } else if (login && options.trust) {
        // The first `ready` fixes the key; a different one later is refused before message 3.
        if (!input.expectedRemoteKey) {
          try {
            await options.trust.rememberServerKey(environmentId, peerStatic, options.enrolledAt());
          } catch (error) {
            terminate(storeFailure(error));
            return;
          }
        }
      } else if (!channel && first.deviceId !== authenticatedPin?.deviceId) {
        terminate({ state: "blocked", reason: "device-unknown" });
        return;
      }
      if (isClosed()) return;
      if (options.trust && first.newest !== (input.knownServerVersion ?? 1) && primitives.kem) {
        // Next time starts with the right version, also after an enrollment, which itself
        // runs version 1. Losing this write costs one round trip. A server that runs only
        // version 1 and was never known otherwise writes nothing.
        void options.trust.rememberServerVersion(environmentId, first.newest).catch(() => {});
      }
      const writer = createStreamSession({
        role: "client",
        channel,
        transport: result.transport,
        clock,
        textCodec: codec,
        sendCiphertext: (bytes) => socket!.send(bytes),
        onEvent: streamEvent,
        ...(options.inflateRpc ? { inflateRpc: options.inflateRpc } : {}),
      });
      session = writer;
      // `pinned` reports a committed pin (S2); a login pins nothing.
      if (!login && !channel) await writer.sendControl({ t: "pinned", deviceId: first.deviceId });
      if (isClosed()) return;
      phase = "open";
      input.onOpen();
      options.onEvent({
        type: "open",
        ready: {
          deviceId: first.deviceId,
          require: first.require,
          mixed: first.mixed,
          version: input.version,
        },
        session: {
          ...(login
            ? {
                grantPreview: (target: PreviewChannelTarget, signal: AbortSignal) =>
                  grantPreview(writer, result.remoteStaticKey, target, signal),
              }
            : {}),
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
          message2Body(data, hybrid);
          void readSecond(copyBytes(data));
          return;
        case "ready":
        case "checking-ready":
        case "open":
          checkPaddedCiphertext(data);
          options.onActivity?.();
          if (isClosed()) return;
          if (stage === "open") session!.receiveCiphertext(data);
          else if (stage === "ready") void readReady(copyBytes(data));
          else {
            waitingBytes += data.length;
            if (waitingBytes > MAX_SESSION_WINDOW) throw new Error("E2E ready queue limit");
            waiting.push(copyBytes(data));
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
    // A server from before version 2 closes on message 1's version byte. Version 1 follows
    // at once; if the server does run version 2 after all, its message 2 will say so.
    if (hybrid && phase === "message-2") {
      terminate({ state: "switch-version", version: 1 });
      return;
    }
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
