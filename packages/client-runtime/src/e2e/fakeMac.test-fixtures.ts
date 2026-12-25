/**
 * A fake Mac for client-runtime E2E tests: the real Noise responder and the real E3 server
 * stream session over an in-memory wire. RPC is exposed the way session tests drive a
 * `TestWebSocket` (`rpcSent`, `serverMessage`), and HTTP streams through `onRequest`.
 */
import { deflateSync } from "fflate";
import type { E2eWireSocket } from "@t3tools/shared/e2e/client/socket";
import {
  createClientTrustStore,
  type ClientTrustStorage,
} from "@t3tools/shared/e2e/client/trustStore";
import { deriveEnrollmentPsk, type EnrollmentSecret } from "@t3tools/shared/e2e/enrollment";
import { webCryptoNoisePrimitives } from "@t3tools/shared/e2e/webCrypto";
import {
  createNoiseHandshake,
  NoiseIdentity,
  sshCodeNoisePrologue,
} from "@t3tools/shared/e2e/noise";
import { generateKeyPair } from "@t3tools/shared/e2e/primitives";
import {
  createStreamSession,
  type ControlMessage,
  type EncryptedStream,
  type EncryptedStreamSession,
  type RequestHead,
  type StreamSessionEvent,
} from "@t3tools/shared/e2e/streams";

const primitives = webCryptoNoisePrimitives();
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const FAKE_MAC_DEVICE_ID = "fake-device";
export const FAKE_ENROLLED_AT = "2026-11-29T00:00:00.000Z";

export const realClock = {
  now: () => performance.now(),
  schedule: (delay: number, run: () => void) => {
    // @effect-diagnostics-next-line globalTimers:off - The E2E state machine's clock is a plain callback API.
    const timer = setTimeout(run, delay);
    return () => clearTimeout(timer);
  },
};

/** An in-memory trust store; `seedPin` stores the fake Mac's pin and a device key. */
export function memoryTrust() {
  const items = new Map<string, string | Uint8Array>();
  const storage: ClientTrustStorage = {
    keyFormat: "bytes",
    transact: async (_keys, _mode, operation) =>
      operation({
        get: (key) => items.get(key),
        set: (key, value) => {
          items.set(key, typeof value === "string" ? value : value.slice());
        },
        delete: (key) => {
          items.delete(key);
        },
      }),
    announcePinChange: () => {},
    watchPin: () => () => {},
  };
  return { trust: createClientTrustStore(storage), items };
}

export interface FakeMacOptions {
  readonly environmentId: string;
  /** Answer message 3 with CONTROL close instead of ready. */
  readonly refuse?: string;
  /** Answer non-enrollment reconnects (`mode === 1`) with CONTROL close instead of ready. */
  readonly refuseReconnect?: string;
  /** Enrollment secret accepted on mode-2 (`XXpsk3`) handshakes. */
  readonly enrollmentSecret?: EnrollmentSecret;
  /** Whether this Mac accepts only encrypted connections, as its `ready` says. */
  readonly encryptedOnly?: boolean;
  /** Hold every client→Mac record until this resolves (slow network, slow decrypt on the Mac). */
  readonly onRequest?: (head: RequestHead, stream: EncryptedStream, fin: boolean) => void;
  readonly onBody?: (stream: EncryptedStream, bytes: Uint8Array, fin: boolean) => void;
}

interface Connection {
  readonly url: string;
  readonly session: () => EncryptedStreamSession | undefined;
  /** Close the outer socket as a relay or network would. */
  readonly drop: () => void;
  readonly controls: ControlMessage[];
  /** Message 3's payload as the Mac decrypted it; undefined until it arrives. */
  readonly message3: () => { readonly session?: unknown } | undefined;
  /** The handshake hash after message 2 as the Mac holds it, base64url. */
  readonly transcript: () => string | undefined;
  readonly rpcSent: string[];
  /** Resolves when the client sends its next message after those in `rpcSent`. */
  readonly nextRpc: () => Promise<void>;
  readonly serverMessage: (message: string, deflate?: boolean) => Promise<void>;
  readonly opened: Promise<void>;
}

export function fakeMac(options: FakeMacOptions) {
  const { privateKey, publicKey } = generateKeyPair(primitives);
  const identity = new NoiseIdentity(primitives, privateKey);
  privateKey.fill(0);
  const connections: Connection[] = [];
  const waiters: Array<(connection: Connection) => void> = [];

  const openSocket = (url: string): E2eWireSocket => {
    let events: Parameters<E2eWireSocket["listen"]>[0] | undefined;
    let closed = false;
    let session: EncryptedStreamSession | undefined;
    let handshake: ReturnType<typeof createNoiseHandshake> | undefined;
    let stage: "m1" | "m3" | "open" = "m1";
    const controls: ControlMessage[] = [];
    const rpcSent: string[] = [];
    const rpcWaiters: Array<() => void> = [];
    let message3: { readonly session?: unknown } | undefined;
    let transcript: string | undefined;
    let markOpened!: () => void;
    const opened = new Promise<void>((resolve) => {
      markOpened = resolve;
    });
    const toClient = (bytes: Uint8Array) => {
      if (closed) return;
      // Deliver asynchronously, as a socket would.
      queueMicrotask(() => {
        if (!closed) events?.message(bytes);
      });
    };
    const drop = () => {
      if (closed) return;
      closed = true;
      session?.close();
      handshake?.close();
      queueMicrotask(() => events?.close());
    };
    const onEvent = (event: StreamSessionEvent) => {
      switch (event.type) {
        case "control":
          controls.push(event.message);
          return;
        case "rpc":
          rpcSent.push(
            typeof event.message === "string" ? event.message : decoder.decode(event.message),
          );
          for (const wake of rpcWaiters.splice(0)) wake();
          return;
        case "request":
          options.onRequest?.(event.head, event.stream, event.fin);
          return;
        case "body":
          options.onBody?.(event.stream, event.bytes, event.fin);
          return;
        case "session-close":
          drop();
          return;
        default:
          return;
      }
    };
    let enrollMode = false;
    const receive = async (bytes: Uint8Array) => {
      if (stage === "open") {
        session!.receiveCiphertext(bytes);
        return;
      }
      if (stage === "m1") {
        stage = "m3";
        enrollMode = bytes[5] === 2;
        if (enrollMode && !options.enrollmentSecret) {
          throw new Error("Unexpected enrollment handshake");
        }
        const hybrid = !enrollMode && bytes[4] === 2;
        const offer = hybrid ? bytes[6] : undefined;
        const psk = enrollMode
          ? deriveEnrollmentPsk(primitives, options.enrollmentSecret!, options.environmentId)
          : undefined;
        handshake = createNoiseHandshake(primitives, {
          identity,
          role: "responder",
          hybrid,
          prologue: sshCodeNoisePrologue(
            enrollMode ? "XXpsk3" : "XX",
            options.environmentId,
            offer,
          ),
          ...(psk ? { pattern: "XXpsk3" as const, psk } : { pattern: "XX" as const }),
        });
        await handshake.readMessage(bytes.subarray(hybrid ? 7 : 6));
        const body = await handshake.writeMessage(
          encoder.encode(hybrid ? '{"v":2,"vmax":2}' : '{"v":1,"vmax":1}'),
        );
        transcript = btoa(String.fromCharCode(...handshake.handshakeHash()))
          .replaceAll("+", "-")
          .replaceAll("/", "_")
          .replaceAll("=", "");
        const packet = new Uint8Array(body.length + 1);
        packet[0] = 2;
        packet.set(body, 1);
        toClient(packet);
        return;
      }
      stage = "open";
      message3 = JSON.parse(decoder.decode(await handshake!.readMessage(bytes.subarray(1))));
      const finished = await handshake!.finish();
      if (finished.state !== "ready") throw new Error("Expected a ready handshake");
      session = createStreamSession({
        role: "server",
        transport: finished.result.transport,
        clock: realClock,
        sendCiphertext: (out) => toClient(out),
        onEvent,
      });
      const refusal = options.refuse ?? (!enrollMode ? options.refuseReconnect : undefined);
      await session.sendControl(
        refusal
          ? { t: "close", reason: refusal, message: "This Mac doesn't know this device." }
          : {
              t: "ready",
              v: 1,
              vmax: 1,
              deviceId: FAKE_MAC_DEVICE_ID,
              require: options.encryptedOnly ?? false,
              mixed: false,
            },
      );
      markOpened();
    };
    const connection: Connection = {
      url,
      session: () => session,
      drop,
      controls,
      message3: () => message3,
      transcript: () => transcript,
      rpcSent,
      nextRpc: () => new Promise((resolve) => rpcWaiters.push(resolve)),
      opened,
      serverMessage: async (message, deflate = false) => {
        if (!session) throw new Error("No open session");
        if (!deflate) return session.writeRpc(message);
        const bytes = encoder.encode(message);
        return session.writeRpc(deflateSync(bytes), {
          uncompressedBytes: bytes.length,
          text: true,
        });
      },
    };
    connections.push(connection);
    for (const wake of waiters.splice(0)) wake(connection);
    return {
      listen: (listeners) => {
        events = listeners;
        queueMicrotask(() => {
          if (!closed) listeners.open();
        });
        return () => {
          events = undefined;
        };
      },
      send: (bytes) => {
        if (closed) return;
        void receive(Uint8Array.from(bytes)).catch(drop);
      },
      close: drop,
    };
  };

  return {
    publicKey,
    openSocket,
    connections,
    nextConnection: (index: number) =>
      connections[index]
        ? Promise.resolve(connections[index])
        : new Promise<Connection>((resolve) => {
            const wait = (connection: Connection) => {
              if (connections.indexOf(connection) === index) resolve(connection);
              else waiters.push(wait);
            };
            waiters.push(wait);
          }),
    /** Store this Mac's pin and a fresh device key in `trust`. */
    seedPin: async (trust: ReturnType<typeof memoryTrust>["trust"]) => {
      const staged = await trust.prepareEnrollment(options.environmentId, () =>
        generateKeyPair(primitives),
      );
      await staged.commit({
        v: 1,
        publicKey,
        enrolledAt: FAKE_ENROLLED_AT,
        deviceId: FAKE_MAC_DEVICE_ID,
      });
      staged.key.privateKey.fill(0);
    },
    close: () => identity.close(),
  };
}

export { primitives as fakeMacPrimitives };
